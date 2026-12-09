/**
 * Device login service: wires the store, registry, coordinator and the device channel
 * (`WSS /v1/devices/connect`). The gateway hands it the HTTP upgrade after it has
 * authenticated the device key; the service never calls a provider.
 *
 * This module imports `ws`, so it is loaded only when the feature flag is on (see index.ts).
 *
 * Every login has an owner user. A device may read, upload, refresh and receive only the
 * logins of its own user. Extension points for the assignment API: `store`, `registry`,
 * `pushUse` and `holdersOf`.
 */

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { DeviceLoginConfig } from "./config.js";
import { RefreshCoordinator } from "./coordinator.js";
import { clientMessageSchema, type ClientMessage, type ServerMessage } from "./messages.js";
import { DeviceRegistry, type DeviceConnection, type ToolName } from "./registry.js";
import type { RefreshKeys } from "./refresh-keys.js";
import { AccountAssigner, type AssignResult, type MoveResult } from "./assignment.js";
import type { DeviceLoginStore, LoginAccount, PutLoginResult } from "./store.js";

const SWEEP_MS = 15_000;
const MAX_FRAME_BYTES = 512 * 1024;
/** A graceful close that the peer does not answer is cut after this long. */
const CLOSE_GRACE_MS = 2_000;

/** Two quota reports closer than this are a tie: the clocks cannot order them, so `exhausted` wins over `ok`. */
const QUOTA_TIE_MS = 2_000;

/**
 * Whether a quota report changes the stored state. A report clearly newer than the newest one applies; one
 * clearly older does not. Within the tie window `exhausted` wins: it applies over a cleared or older state,
 * and an `ok` never clears an exhausted one. (An ok is the dangerous one to believe: a wrong ok hands out an
 * account that has no quota.)
 */
export function quotaReportApplies(state: "exhausted" | "ok", observed: number, stored: number, storedExhausted: boolean): boolean {
  if (observed > stored + QUOTA_TIE_MS) return true;
  if (observed < stored - QUOTA_TIE_MS) return false;
  if (state === "exhausted") return !storedExhausted || observed > stored;
  return !storedExhausted && observed > stored;
}

export interface DeviceIdentity {
  /** The id of the device key in Core. */
  deviceId: string;
  /** The user that owns the key. */
  userId: string;
  /** Checks the device key again. False revokes the device (key revoked or expired). */
  reverify: () => Promise<boolean>;
}

type Logger = { info(msg: string): void; warn(msg: string): void };

export class DeviceLoginService {
  readonly registry: DeviceRegistry;
  readonly coordinator: RefreshCoordinator;
  readonly assigner: AccountAssigner;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly identities = new Map<string, DeviceIdentity>();
  private sweep: NodeJS.Timeout | null = null;

  constructor(
    readonly store: DeviceLoginStore,
    private readonly keys: RefreshKeys,
    private readonly config: DeviceLoginConfig,
    private readonly log: Logger,
  ) {
    this.registry = new DeviceRegistry(config.heartbeatTimeoutMs);
    this.assigner = new AccountAssigner(store);
    this.coordinator = new RefreshCoordinator({
      store,
      registry: this.registry,
      keys,
      config,
      storeLogin: (input) => this.storeLogin(input),
      log,
    });
  }

  /** Resumes stored leases, re-arms every stored account and acts on refreshes that came due while Core was down. */
  async start(): Promise<void> {
    this.coordinator.restore();
    for (const account of this.store.listAccounts()) {
      const due = this.store.getPending(account.id);
      // A pending record that already exists keeps its time; a login without one gets a new one.
      if (due === null) await this.coordinator.schedule(account);
      else if (account.enabled) await this.coordinator.rearm(account.id);
    }
    await this.coordinator.reconcile();
    this.sweep = setInterval(() => void this.sweepChannels(), SWEEP_MS);
    this.sweep.unref?.();
  }

  async stop(): Promise<void> {
    if (this.sweep) clearInterval(this.sweep);
    this.coordinator.stop();
    this.registry.closeAll(1001, "core stopping");
    this.wss.close();
    await this.keys.close();
    this.store.close();
  }

  /** Takes over an authenticated upgrade request. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, identity: DeviceIdentity): void {
    if (this.store.isRevoked(identity.deviceId)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, identity));
  }

  /** The one cleanup path of a socket: only the registered socket of a device is removed, once. */
  private detach(conn: DeviceConnection): void {
    if (!this.registry.remove(conn)) return;
    this.identities.delete(conn.deviceId);
    this.coordinator.onDeviceGone(conn.deviceId);
  }

  private attach(ws: WebSocket, identity: DeviceIdentity): void {
    const conn: DeviceConnection = {
      deviceId: identity.deviceId,
      userId: identity.userId,
      send: (m) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); },
      close: (code, reason) => {
        ws.close(code, reason);
        setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref?.();
      },
      ping: () => { if (ws.readyState === WebSocket.OPEN) ws.ping(); },
    };
    // A second socket of the same device replaces the first; the first one's lease is handed over.
    const old = this.registry.get(identity.deviceId)?.conn;
    if (old) {
      this.detach(old);
      old.close(4000, "replaced");
    }
    const now = Date.now();
    this.registry.add(conn, now);
    this.identities.set(identity.deviceId, identity);
    this.store.upsertDevice(identity.deviceId, identity.userId, "", now);
    void this.keys.mirrorPresence(identity.deviceId, this.config.heartbeatTimeoutMs).catch(() => {});
    void this.coordinator.reconcile().catch(() => {});
    this.resendPendingMoves(conn.deviceId, conn.userId);

    ws.on("message", (data) => {
      // A frame from a socket that is no longer the registered one (revoked, replaced) is dropped.
      if (this.registry.get(conn.deviceId)?.conn !== conn) return;
      let parsed: ClientMessage;
      try {
        parsed = clientMessageSchema.parse(JSON.parse(data.toString()));
      } catch {
        conn.send({ type: "error", reason: "invalid_message" });
        return;
      }
      void this.dispatch(conn, parsed).catch((err) => {
        // The error text can come from decryption or the store; it never holds blob data.
        this.log.warn(`device-logins: handler failed device=${conn.deviceId} type=${parsed.type} err=${(err as Error).message}`);
        conn.send({ type: "error", reason: "internal_error" });
      });
    });
    ws.on("close", () => this.detach(conn));
    ws.on("error", () => ws.terminate());
  }

  /** The account, if the user owns it. Another user's account looks like a missing one. */
  private owned(accountId: string, userId: string): LoginAccount | null {
    const a = this.store.getAccount(accountId);
    return a && a.ownerUserId === userId ? a : null;
  }

  private async dispatch(conn: DeviceConnection, msg: ClientMessage): Promise<void> {
    const now = Date.now();
    switch (msg.type) {
      case "heartbeat": {
        this.registry.heartbeat(conn.deviceId, now, { os: msg.os, accounts: msg.accounts });
        if (msg.device_now) this.registry.noteClock(conn.deviceId, msg.device_now, now);
        if (msg.os) this.store.upsertDevice(conn.deviceId, conn.userId, msg.os, now);
        for (const id of Object.values(msg.accounts ?? {})) if (this.owned(id, conn.userId)) this.store.noteHolder(conn.deviceId, id);
        this.recordReportedUse(conn, msg.accounts, msg.applied_deliveries);
        void this.keys.mirrorPresence(conn.deviceId, this.config.heartbeatTimeoutMs).catch(() => {});
        return;
      }
      case "sync": {
        for (const [accountId, version] of Object.entries(msg.versions)) {
          if (!this.owned(accountId, conn.userId)) continue;
          const state = this.store.getAccount(accountId)?.state;
          if (state === "needs_login") {
            // No blob for an account that needs a new login: the plugin is told to ask for one.
            conn.send({ type: "account-state", account: accountId, state: "needs_login" });
            continue;
          }
          const stored = this.store.readLogin(accountId);
          if (stored && stored.account.enabled && stored.account.version > version) {
            this.store.noteHolder(conn.deviceId, accountId);
            conn.send({ type: "login", account: accountId, version: stored.account.version, blob: stored.blob });
          }
        }
        return;
      }
      case "upload": {
        const result = this.storeLogin({
          accountId: msg.account, ownerUserId: conn.userId, baseVersion: msg.base_version, blob: msg.blob,
          deviceId: conn.deviceId, provider: msg.provider, email: msg.email, label: msg.label,
        });
        this.reply(conn, msg.account, result);
        return;
      }
      case "refresh-done": {
        const result = this.coordinator.onRefreshDone(conn.deviceId, msg.lease_id, msg.base_version, msg.blob);
        if (result.accountId) this.reply(conn, result.accountId, result);
        else conn.send({ type: "error", reason: result.ok ? "internal_error" : result.reason });
        return;
      }
      case "refresh-failed":
        this.coordinator.onRefreshFailed(conn.deviceId, msg.lease_id, msg.reason);
        return;
      case "refreshing":
        this.coordinator.onRefreshing(conn.deviceId, msg.lease_id);
        return;
      case "ack":
        // The device holds this version: remember it as a holder of the account.
        if (msg.account && this.owned(msg.account, conn.userId)) {
          this.store.noteHolder(conn.deviceId, msg.account);
          // Only the delivery id of the pending move confirms a `use`: a stale ack or one without an id does not.
          if (msg.tool && msg.delivery_id) this.store.confirmMove(conn.deviceId, msg.delivery_id);
        }
        return;
      case "current":
        conn.send({ type: "current-result", accounts: this.currentOf(conn.deviceId), request_id: msg.request_id });
        return;
      case "assign": {
        const result = this.assign(conn.deviceId, conn.userId, msg.tool);
        if (result.kind === "none") conn.send({ type: "assign-none", tool: msg.tool, earliest_reset_at: result.earliestResetAt, request_id: msg.request_id });
        else this.sendUse(conn.deviceId, msg.tool, result.account, result.deliveryId, msg.request_id);
        return;
      }
      case "move": {
        const result = this.move(conn.deviceId, conn.userId, msg.tool, msg.email);
        if (result.ok) this.sendUse(conn.deviceId, msg.tool, result.account, result.deliveryId, msg.request_id);
        else conn.send({ type: "move-rejected", tool: msg.tool, reason: result.reason, request_id: msg.request_id });
        return;
      }
      case "quota":
        this.recordQuota(conn.deviceId, conn.userId, msg);
        return;
    }
  }

  private reply(conn: DeviceConnection, accountId: string, result: PutLoginResult): void {
    conn.send(result.ok
      ? { type: "ack", account: accountId, version: result.account.version }
      : { type: "rejected", account: accountId, reason: result.reason, current_version: result.currentVersion });
  }

  /**
   * Stores a login, ends a lease it makes moot, arms its next refresh and pushes it to the
   * owner's other online devices that hold the account. Used for uploads and for refresh results.
   */
  private storeLogin(input: {
    accountId: string; ownerUserId: string; baseVersion: number; blob: Record<string, unknown>; deviceId: string;
    provider?: ToolName; email?: string; label?: string;
  }): PutLoginResult {
    const result = this.store.putLogin({ ...input, nowMs: Date.now(), refreshLeadMs: this.config.refreshLeadMs });
    if (!result.ok) return result;
    const account = result.account;
    this.store.noteHolder(input.deviceId, account.id);
    this.coordinator.supersede(account);
    void this.coordinator.schedule(account).catch((err) => this.log.warn(`device-logins: schedule failed err=${(err as Error).message}`));
    const pushed = this.store.readLogin(account.id);
    if (pushed) {
      for (const deviceId of this.holdersOf(account)) {
        if (deviceId === input.deviceId) continue;
        // Recorded before the blob leaves, so a revoke at any moment after the push rotates this account.
        this.store.noteHolder(deviceId, account.id);
        this.registry.send(deviceId, { type: "login", account: account.id, version: account.version, blob: pushed.blob });
      }
    }
    return result;
  }

  /** The owner's online devices that hold the account's login: they use it now or received it before. */
  holdersOf(account: LoginAccount): string[] {
    const now = Date.now();
    const used = new Set(this.registry.usersOf(account.id, account.ownerUserId, now));
    return this.registry.online(now)
      .filter((d) => d.userId === account.ownerUserId && (used.has(d.deviceId) || this.store.isHolder(d.deviceId, account.id)))
      .map((d) => d.deviceId);
  }

  // ---- account assignment ----

  /** The assignment of a device for a tool, and the `use` message that delivers it. Offline devices get it at connect. */
  assign(deviceId: string, ownerUserId: string, tool: ToolName): AssignResult {
    return this.assigner.assign(deviceId, ownerUserId, tool);
  }

  move(deviceId: string, ownerUserId: string, tool: ToolName, email: string): MoveResult {
    return this.assigner.move(deviceId, ownerUserId, tool, email);
  }

  /** Sends `use` to a device if it is online. The pending move stays open until the device acks its delivery id. */
  sendUse(deviceId: string, tool: ToolName, account: LoginAccount, deliveryId?: string, requestId?: string): boolean {
    return this.registry.send(deviceId, {
      type: "use", tool, account: account.id, email: account.email, version: account.version, delivery_id: deliveryId, request_id: requestId,
    });
  }

  /**
   * At connect, the moves the device has not confirmed are sent again with the same delivery id, so a
   * move made while it was offline reaches it. The account is checked first: a manual move to an account
   * that was disabled or needs a login since is reported as a failed move; an automatic choice that is no
   * longer usable is chosen again (or answered with none).
   */
  private resendPendingMoves(deviceId: string, ownerUserId: string): void {
    for (const p of this.store.getPendingMoves(deviceId)) {
      const account = this.store.getAccount(p.accountId);
      const mine = account && account.ownerUserId === ownerUserId ? account : null;
      if (p.manual) {
        const failure = mine ? this.assigner.moveFailure(mine) : "account_not_found";
        if (failure || !mine) {
          this.store.clearPendingMove(deviceId, p.tool);
          this.registry.send(deviceId, { type: "move-rejected", tool: p.tool, reason: failure ?? "account_not_found" });
        } else this.sendUse(deviceId, p.tool, mine, p.deliveryId);
      } else if (mine && this.assigner.usable(mine)) {
        this.sendUse(deviceId, p.tool, mine, p.deliveryId);
      } else {
        const r = this.assigner.assign(deviceId, ownerUserId, p.tool);
        if (r.kind === "use") this.sendUse(deviceId, p.tool, r.account, r.deliveryId);
        else this.registry.send(deviceId, { type: "assign-none", tool: p.tool, earliest_reset_at: r.earliestResetAt });
      }
    }
  }

  /** The account per tool a device uses, with the current version. */
  currentOf(deviceId: string): Partial<Record<ToolName, { account: string; email: string; version: number }>> {
    const out: Partial<Record<ToolName, { account: string; email: string; version: number }>> = {};
    for (const row of this.store.getAssignments(deviceId)) {
      const a = this.store.getAccount(row.accountId);
      if (a) out[row.tool] = { account: a.id, email: a.email, version: a.version };
    }
    return out;
  }

  /**
   * What a device reports in its heartbeat is what it really uses, so it is recorded. That is all an account
   * report does: a pending move closes only on its own delivery id, through an ack or through
   * `applied_deliveries` (the device applied it and its ack was lost). A late report of an earlier move to
   * the same account therefore cannot close a newer one.
   */
  private recordReportedUse(
    conn: DeviceConnection,
    accounts: Partial<Record<ToolName, string>> | undefined,
    applied: Partial<Record<ToolName, string>> | undefined,
  ): void {
    for (const [tool, id] of Object.entries(accounts ?? {}) as Array<[ToolName, string]>) {
      const a = this.owned(id, conn.userId);
      if (a && a.provider === tool) this.store.setAssignment(conn.deviceId, tool, id, Date.now());
    }
    for (const deliveryId of Object.values(applied ?? {})) this.store.confirmMove(conn.deviceId, deliveryId);
  }

  /**
   * The provider's own reply about an account's quota. `exhausted` (with a reset time) records the state
   * and, on the change from usable to exhausted, tells every online device of the owner that uses the
   * account to ask `assign`. `ok` before the reset time clears it. Reports for accounts the owner does
   * not own, or for another tool, are ignored. A report is also ignored when it is not newer than the
   * newest one seen: `observed_at` is when the provider answered, so a late report cannot undo a newer one.
   */
  recordQuota(
    deviceId: string,
    ownerUserId: string,
    msg: { account: string; tool: ToolName; state: "exhausted" | "ok"; reset_at?: number; observed_at: number },
  ): void {
    const account = this.owned(msg.account, ownerUserId);
    if (!account || account.provider !== msg.tool) return;
    const now = Date.now();
    // The device's clock is read as Core time with the offset measured from its heartbeats, so devices whose
    // clocks differ compare fairly. A clock far ahead cannot pin the account against later reports.
    const observed = Math.min(msg.observed_at + this.registry.clockOffset(deviceId), now);
    const wasExhausted = account.exhaustedUntilMs > now;
    if (!quotaReportApplies(msg.state, observed, account.quotaObservedAtMs, wasExhausted)) return;
    // The newest observed time is kept even when an `exhausted` report that is a little older wins a tie.
    const stamp = Math.max(observed, account.quotaObservedAtMs);
    if (msg.state === "ok") {
      this.store.setExhausted(account.id, 0, stamp);
      return;
    }
    if (!msg.reset_at || msg.reset_at <= now) return;
    this.store.setExhausted(account.id, msg.reset_at, stamp);
    if (wasExhausted) return;
    const users = new Set([deviceId]);
    for (const r of this.store.listOwnerAssignments(ownerUserId)) if (r.accountId === account.id && r.tool === msg.tool) users.add(r.deviceId);
    for (const id of users) {
      if (this.registry.isOnline(id, now)) this.registry.send(id, { type: "reassign", tool: msg.tool, account: account.id, reset_at: msg.reset_at });
    }
  }

  /** Enables or disables an account of the owner. A disabled account is not assigned and is not refreshed. */
  setAccountEnabled(ownerUserId: string, accountId: string, enabled: boolean, reason: string): boolean {
    if (!this.owned(accountId, ownerUserId)) return false;
    this.store.setEnabled(accountId, enabled, reason);
    void this.coordinator.rearm(accountId).then(() => (enabled ? this.coordinator.refreshDue(accountId) : undefined)).catch(() => {});
    return true;
  }

  /** The owner's accounts and devices for the Panel. It carries state only: never a token or a blob. */
  overview(ownerUserId: string): {
    accounts: Array<Record<string, unknown>>;
    devices: Array<Record<string, unknown>>;
  } {
    const now = Date.now();
    const assignments = this.store.listOwnerAssignments(ownerUserId);
    const accounts = this.store.listAccountsOf(ownerUserId).map((a) => ({
      account: a.id,
      provider: a.provider,
      label: a.label,
      email: a.email,
      enabled: a.enabled,
      disabled_reason: a.disabledReason,
      version: a.version,
      access_expires_at: a.accessExpiresAtMs,
      state: a.state,
      needs_rotate: a.needsRotate,
      exhausted_until: a.exhaustedUntilMs > now ? a.exhaustedUntilMs : 0,
      devices: assignments.filter((r) => r.accountId === a.id).map((r) => ({ device_id: r.deviceId, tool: r.tool })),
    }));
    const devices = this.store.listDevicesOf(ownerUserId).map((d) => {
      const online = this.registry.isOnline(d.deviceId, now);
      const used: Record<string, string> = {};
      for (const r of assignments) if (r.deviceId === d.deviceId) used[r.tool] = r.accountId;
      const name = this.store.getKeyRecord(d.deviceId)?.name ?? "";
      return {
        device_id: d.deviceId,
        name: name.startsWith("paseo:") ? name.slice("paseo:".length) : name,
        os: d.os,
        last_seen_at: online ? (this.registry.get(d.deviceId)?.lastSeenMs ?? d.lastSeenAt) : d.lastSeenAt,
        online,
        accounts: used,
      };
    });
    return { accounts, devices };
  }

  /** Tells a device to apply an account (result of a move or an assign). */
  pushUse(deviceId: string, tool: ToolName, account: string, version: number): boolean {
    const a = this.store.getAccount(account);
    return this.registry.send(deviceId, { type: "use", tool, account, email: a?.email ?? "", version } satisfies ServerMessage);
  }

  /**
   * Revokes a device. In one transaction the device is marked revoked, and each account it held is
   * queued for an immediate rotation (Claude, Codex) or needs a new login (Google: its refresh token
   * does not rotate). The channel closes at once and another device takes over the rotations.
   */
  revokeDevice(deviceId: string): { rotating: string[]; needsLogin: string[] } {
    const result = this.store.revokeDevice(deviceId, Date.now());
    const conn = this.registry.get(deviceId)?.conn;
    if (conn) {
      this.detach(conn);
      conn.close(4403, "revoked");
    }
    for (const id of result.rotating) void this.coordinator.refreshDue(id).catch(() => {});
    return result;
  }

  /** Dead sockets, stale heartbeats and keys that stopped working close here. */
  async sweepChannels(): Promise<void> {
    const now = Date.now();
    for (const deviceId of this.registry.stale(now)) {
      const conn = this.registry.get(deviceId)?.conn;
      if (!conn) continue;
      this.detach(conn);
      conn.close(4408, "heartbeat timeout");
    }
    this.registry.pingAll();
    for (const [deviceId, identity] of [...this.identities]) {
      if (await identity.reverify().catch(() => true)) continue;
      // A key that only expired (and may still be renewed under the same id) closes the channel; only a key that is
      // gone, inactive, unmarked or moved to another user revokes the device and its logins.
      let key;
      try {
        key = this.store.getKeyRecord(deviceId);
      } catch {
        continue; // the key table could not be read: try again at the next sweep
      }
      if (!key || key.status !== "active" || !key.isDevice || key.userId !== identity.userId) {
        this.revokeDevice(deviceId);
        continue;
      }
      const conn = this.registry.get(deviceId)?.conn;
      if (conn) {
        this.detach(conn);
        conn.close(4401, "key expired");
      }
    }
  }
}
