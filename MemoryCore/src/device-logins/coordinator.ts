/**
 * Refresh coordinator. Per account: fresh -> refreshing{device, lease} -> fresh | failed,
 * plus needs_login. Only the lease holder may call the provider; Core never does.
 *
 * - Trigger: the Redis key `refresh:<account>` expires (see refresh-keys.ts), or a pending
 *   record is found overdue at Core start, at a device connect or when the Redis subscriber
 *   reconnects. There is no periodic sweep. When Redis cannot guarantee the event, a one-shot
 *   in-process timer per pending record backs it up.
 * - Candidates: online devices of the account's owner that use the account (most recent first),
 *   then the owner's other online devices. A lease timeout moves to the next candidate.
 * - A lease is stored in SQLite (holder, base version, deadline), so a refresh result that a
 *   device replays from its journal after a Core restart is still accepted.
 * - A `refreshing` ping extends the lease by leaseMs, never past leaseMaxMs in total.
 */

import { randomUUID } from "node:crypto";
import type { DeviceLoginConfig } from "./config.js";
import type { RefreshKeys } from "./refresh-keys.js";
import type { DeviceRegistry } from "./registry.js";
import type { DeviceLoginStore, LeaseRow, LoginAccount, PutLoginResult } from "./store.js";

interface Attempt {
  lease: LeaseRow;
  timer: NodeJS.Timeout;
}

/** A result is still accepted this long after its lease ran out. */
export const LATE_RESULT_MS = 10 * 60_000;
/** How many accounts a reconcile pass works on at once. */
const RECONCILE_CONCURRENCY = 8;
/** The longest delay setTimeout accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class RefreshCoordinator {
  private readonly attempts = new Map<string, Attempt>();
  private readonly fallbacks = new Map<string, NodeJS.Timeout>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      store: DeviceLoginStore;
      registry: DeviceRegistry;
      keys: RefreshKeys;
      config: Pick<DeviceLoginConfig, "refreshLeadMs" | "leaseMs" | "leaseMaxMs" | "noRefreshGrace">;
      /** Stores a refreshed login and distributes it; returns the store result. */
      storeLogin: (input: { accountId: string; ownerUserId: string; baseVersion: number; blob: Record<string, unknown>; deviceId: string }) => PutLoginResult;
      log: { info(msg: string): void; warn(msg: string): void };
      /** Where the agy OAuth app is read from. Defaults to the process environment. */
      env?: NodeJS.ProcessEnv;
    },
  ) {
    deps.keys.onExpired((id) => void this.refreshDue(id).catch(() => {}));
    deps.keys.onReady(() => void this.onSubscriberReady().catch(() => {}));
  }

  /** Runs `fn` after every earlier task of the same account, so two arming passes never interleave. */
  private serialized<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(accountId) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    this.queues.set(accountId, tail);
    void tail.then(() => { if (this.queues.get(accountId) === tail) this.queues.delete(accountId); });
    return run;
  }

  /** Arms the next refresh for a login that was just stored (the due time was committed with the version). */
  schedule(account: LoginAccount): Promise<void> {
    return this.rearm(account.id);
  }

  /**
   * Sets the Redis key (and, when Redis is not enough, a timer) of one account from its committed
   * row. The row is read inside the per-account queue, right before the write, so a slow pass can
   * never overwrite a newer schedule with a stale due time.
   */
  rearm(accountId: string): Promise<void> {
    return this.serialized(accountId, () => this.armFromRow(accountId));
  }

  private async armFromRow(accountId: string): Promise<void> {
    const { store, keys, config } = this.deps;
    clearTimeout(this.fallbacks.get(accountId));
    this.fallbacks.delete(accountId);
    const account = store.getAccount(accountId);
    // An account that needs a new login is never refreshed, so it has no due time either.
    if (!account || !account.enabled || account.state === "needs_login") {
      if (account) store.clearPending(accountId);
      await keys.disarm(accountId).catch(() => {});
      return;
    }
    // A login stored before due times were committed with the version has none yet.
    let dueAt = store.getPending(accountId);
    if (dueAt === null) {
      dueAt = account.accessExpiresAtMs - config.refreshLeadMs;
      store.setPending(accountId, dueAt);
    }
    const delay = Math.max(1, dueAt - Date.now());
    let guaranteed = false;
    try {
      await keys.arm(accountId, delay);
      guaranteed = keys.eventsGuaranteed();
    } catch (err) {
      this.deps.log.warn(`device-logins: arming the refresh key failed err=${(err as Error).message}`);
    }
    if (guaranteed) return;
    const t = setTimeout(() => {
      this.fallbacks.delete(accountId);
      void this.refreshDue(accountId).catch(() => {});
    }, Math.min(delay, MAX_TIMER_MS));
    t.unref?.();
    this.fallbacks.set(accountId, t);
  }

  /**
   * One step per pending record, under the account's queue: the committed due time is compared with the
   * clock read now. Due: the refresh starts. Not due, and `rearmFuture`: the key is rewritten. So a
   * schedule that falls due while the pass is busy with another account is never skipped.
   */
  private processRecord(accountId: string, rearmFuture: boolean): Promise<void> {
    return this.serialized(accountId, async () => {
      const due = this.deps.store.getPending(accountId);
      if (due === null) return;
      // A key can fire a few ms early, so allow one second.
      if (due - 1000 <= Date.now()) await this.refreshDue(accountId);
      else if (rearmFuture) await this.armFromRow(accountId);
    });
  }

  /**
   * The expired-event subscription (re)connected: events sent while it was down are lost, and
   * Redis may have lost its keys. Act on what is due and rebuild the key of every future schedule.
   */
  private async onSubscriberReady(): Promise<void> {
    await this.processAll(true);
  }

  /** Resumes the leases that were running when Core stopped. Call once at start, before reconcile. */
  restore(): void {
    const { store } = this.deps;
    for (const lease of store.openLeases()) {
      const account = store.getAccount(lease.accountId);
      if (!account || account.version !== lease.baseVersion) {
        store.endLease(lease.leaseId, Date.now());
        continue;
      }
      this.track(lease);
    }
  }

  /** Called at Core start, at every device connect and when the Redis subscriber reconnects. Acts on overdue pending records only. */
  async reconcile(): Promise<void> {
    await this.processAll(false);
  }

  /**
   * Every pending record is processed under its own account queue, up to RECONCILE_CONCURRENCY at a
   * time, so one account whose Redis call is slow does not delay the due refresh of another.
   */
  private async processAll(rearmFuture: boolean): Promise<void> {
    const ids = this.deps.store.listPending().map((p) => p.accountId);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < ids.length) {
        const id = ids[next++]!;
        await this.processRecord(id, rearmFuture).catch((err: unknown) => {
          this.deps.log.warn(`device-logins: reconcile failed err=${(err as Error).message}`);
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, ids.length) }, worker));
  }

  /** The refresh of one account is due now (key expired, or reconcile found it overdue). */
  async refreshDue(accountId: string): Promise<void> {
    if (this.attempts.has(accountId)) return;
    const account = this.deps.store.getAccount(accountId);
    if (account) this.begin(account, new Set());
  }

  private candidates(account: LoginAccount, tried: Set<string>): string[] {
    const now = Date.now();
    const users = new Set(this.deps.registry.usersOf(account.id, account.ownerUserId, now));
    const online = this.deps.registry.online(now)
      .filter((d) => d.userId === account.ownerUserId && !tried.has(d.deviceId))
      .map((d) => d.deviceId);
    // online() is sorted by recency; users go first, keeping that order.
    return [...online.filter((id) => users.has(id)), ...online.filter((id) => !users.has(id))];
  }

  private track(lease: LeaseRow): void {
    const delay = Math.max(1, lease.leaseUntilMs - Date.now());
    const timer = setTimeout(() => this.onLeaseTimeout(lease.accountId, lease.leaseId), delay);
    timer.unref?.();
    this.attempts.set(lease.accountId, { lease, timer });
  }

  /**
   * Starts a refresh round with the next candidate. The account, its state and its due time are
   * read again here, so a lease that ended for another reason never moves a newer login on.
   */
  private begin(fromAccount: LoginAccount, tried: Set<string>): void {
    const { store, registry, config } = this.deps;
    const account = store.getAccount(fromAccount.id);
    if (!account || !account.enabled || account.state === "needs_login") return;
    const due = store.getPending(account.id);
    // A key can fire a few ms early, so allow one second.
    if (due === null || due - 1000 > Date.now()) {
      if (account.state === "refreshing") store.setState(account.id, "fresh");
      return;
    }
    const next = this.candidates(account, tried)[0];
    if (!next) {
      // Nobody online (or everyone tried): the pending record stays until the next connect.
      if (tried.size > 0) store.setState(account.id, config.noRefreshGrace ? "needs_login" : "failed");
      return;
    }
    tried.add(next);
    const now = Date.now();
    const lease: LeaseRow = {
      leaseId: randomUUID(), accountId: account.id, deviceId: next, baseVersion: account.version,
      startedMs: now, leaseUntilMs: now + config.leaseMs, endedMs: null, tried: [...tried],
    };
    store.insertLease(lease);
    this.track(lease);
    store.setState(account.id, "refreshing");
    registry.send(next, {
      type: "refresh-now", account: account.id, version: account.version, lease_id: lease.leaseId,
      ...this.oauthClientFor(account.provider),
    });
  }

  /**
   * Google's token call needs the Antigravity OAuth app, which only Core holds. It goes with the refresh command of an
   * agy account, for that one call; the device does not keep it. It is never logged.
   */
  private oauthClientFor(provider: string): { oauth_client?: { client_id: string; client_secret: string } } {
    if (provider !== "agy") return {};
    const source = this.deps.env ?? process.env;
    const clientId = source.ANTIGRAVITY_OAUTH_CLIENT_ID?.trim();
    const clientSecret = source.ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim();
    return clientId && clientSecret ? { oauth_client: { client_id: clientId, client_secret: clientSecret } } : {};
  }

  private onLeaseTimeout(accountId: string, leaseId: string): void {
    const attempt = this.attempts.get(accountId);
    if (!attempt || attempt.lease.leaseId !== leaseId) return;
    this.endAttempt(attempt);
    this.deps.log.warn(`device-logins: lease timeout account=${accountId}`);
    const account = this.deps.store.getAccount(accountId);
    if (account) this.begin(account, new Set(attempt.lease.tried));
  }

  private endAttempt(attempt: Attempt): void {
    clearTimeout(attempt.timer);
    this.attempts.delete(attempt.lease.accountId);
    this.deps.store.endLease(attempt.lease.leaseId, Date.now());
    this.deps.store.pruneLeases(Date.now() - 2 * LATE_RESULT_MS);
  }

  private attemptOf(leaseId: string): Attempt | undefined {
    for (const a of this.attempts.values()) if (a.lease.leaseId === leaseId) return a;
    return undefined;
  }

  /** A newer login was stored for the account (an upload or a result): the running lease is moot. */
  supersede(account: LoginAccount): void {
    const attempt = this.attempts.get(account.id);
    if (attempt && attempt.lease.baseVersion < account.version) this.endAttempt(attempt);
  }

  /** `refreshing` ping from the lease holder. Returns false when the lease is not current or already ran out. */
  onRefreshing(deviceId: string, leaseId: string): boolean {
    const attempt = this.attemptOf(leaseId);
    const now = Date.now();
    // The timer may not have run yet: a ping after the deadline does not revive the lease.
    if (!attempt || attempt.lease.deviceId !== deviceId || now >= attempt.lease.leaseUntilMs) return false;
    const { config, store } = this.deps;
    const until = Math.min(now + config.leaseMs, attempt.lease.startedMs + config.leaseMaxMs);
    if (until <= now) return false;
    attempt.lease.leaseUntilMs = until;
    store.setLeaseUntil(leaseId, until);
    clearTimeout(attempt.timer);
    attempt.timer = setTimeout(() => this.onLeaseTimeout(attempt.lease.accountId, leaseId), until - now);
    attempt.timer.unref?.();
    return true;
  }

  /**
   * `refresh-done`. Accepted only from the lease holder, for the lease's base version, and
   * before the late-result deadline (also after a restart, from the stored lease).
   */
  onRefreshDone(deviceId: string, leaseId: string, baseVersion: number, blob: Record<string, unknown>): PutLoginResult & { accountId?: string } {
    const { store } = this.deps;
    const lease = store.getLease(leaseId);
    if (!lease) return { ok: false, reason: "unknown_lease" };
    if (lease.deviceId !== deviceId) return { ok: false, reason: "not_lease_holder" };
    if (baseVersion !== lease.baseVersion) return { ok: false, reason: "base_version_mismatch", accountId: lease.accountId };
    if (Date.now() > lease.leaseUntilMs + LATE_RESULT_MS) return { ok: false, reason: "lease_expired", accountId: lease.accountId };
    const account = store.getAccount(lease.accountId);
    if (!account) return { ok: false, reason: "unknown_lease" };
    const result = this.deps.storeLogin({ accountId: account.id, ownerUserId: account.ownerUserId, baseVersion, blob, deviceId });
    if (result.ok) {
      const attempt = this.attempts.get(account.id);
      if (attempt && attempt.lease.leaseId === leaseId) this.endAttempt(attempt);
      else store.endLease(leaseId, Date.now());
    }
    return { ...result, accountId: lease.accountId };
  }

  /** `refresh-failed` from the holder. A stale lease changes nothing. */
  onRefreshFailed(deviceId: string, leaseId: string, reason: "invalid_grant" | "error"): void {
    const attempt = this.attemptOf(leaseId);
    if (!attempt || attempt.lease.deviceId !== deviceId) return;
    const { store } = this.deps;
    this.endAttempt(attempt);
    const account = store.getAccount(attempt.lease.accountId);
    // A newer login arrived while the holder worked: its refresh token is the old one, so its failure says nothing.
    if (!account || account.version !== attempt.lease.baseVersion) return;
    if (reason === "invalid_grant") {
      store.setState(account.id, "needs_login");
      store.clearPending(account.id);
      return;
    }
    this.begin(account, new Set(attempt.lease.tried));
  }

  /** A device left. If it held a lease, the next candidate takes over at once. */
  onDeviceGone(deviceId: string): void {
    for (const attempt of [...this.attempts.values()]) {
      if (attempt.lease.deviceId !== deviceId) continue;
      this.endAttempt(attempt);
      const account = this.deps.store.getAccount(attempt.lease.accountId);
      if (account) this.begin(account, new Set(attempt.lease.tried));
    }
  }

  /** The account has a lease running now. */
  isRefreshing(accountId: string): boolean {
    return this.attempts.has(accountId);
  }

  stop(): void {
    for (const a of this.attempts.values()) clearTimeout(a.timer);
    this.attempts.clear();
    for (const t of this.fallbacks.values()) clearTimeout(t);
    this.fallbacks.clear();
  }
}
