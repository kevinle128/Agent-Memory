/**
 * Which Subscription Account a Device uses for a Client Type (the Device Binding).
 *
 * A Device Binding is sticky: it keeps its account until that account is Exhausted, disabled or
 * needs a login, or until an admin makes an Account Switch. The Threshold is ignored for a bound
 * Device; it only keeps a new Device Binding off an account that is full. A new Device Binding, and
 * one that moves off an Exhausted account, takes the not-Exhausted account of the pool with the
 * lowest usage (the highest used percentage over its Quota Windows, the same measure as the proxy).
 *
 * User limit: a shared account whose weekly usage reached its User limit is kept for service members. It is not
 * usable for any other user, bound or not: a bound Device moves off it, and an Account Switch to it is refused.
 * A service member uses any account of the pool until it is Exhausted, and takes accounts above the User limit
 * first, so the share of the users stays free.
 *
 * When a bound Device of a user loses its account to the User limit and no account under the limit is usable,
 * the Device is parked: Core pushes the Exhausted account with the earliest reset, so the provider itself
 * refuses the user. With no Exhausted account the Device keeps its account.
 *
 * An "Only me" account is served to its owner alone. For its owner it comes before every shared account:
 * the owner's Devices pick an own usable account first (the Threshold does not skip it), and only when none
 * is usable the shared accounts. A running session keeps its account; `preferOwn` moves an idle Device (no
 * live session of the tool) from a shared account to the owner's account. A choice made by hand stays until
 * its account runs out.
 *
 * What a device really uses (`getAssignments`) is kept apart from a move that was sent and is not
 * confirmed yet (`getPendingMoves`, one delivery id per move).
 */

import type { DeviceLoginProvider } from "./login-blob.js";
import type { NoneReason } from "./messages.js";
import { accountExhausted, accountUsage, accountUserLimitReached, accountWeeklyResetAt } from "./pool-accounts.js";
import type { DeviceLoginStore, LoginAccount } from "./store.js";

export type AssignResult =
  /** `deliveryId` is set when the device must move; the device confirms with it. Absent when it already uses the account. */
  | { kind: "use"; account: LoginAccount; deliveryId?: string }
  /** No account has quota; the earliest reset time among the pool's usable-but-exhausted accounts. */
  | { kind: "none"; earliestResetAt: number | null; reason: NoneReason };

/** How long an account the provider refused stays away from the device that reported it. A 401 refusal can end sooner: see `refuse`. */
export const REFUSAL_MS = 6 * 60 * 60 * 1000;

export type MoveFailure = "account_not_found" | "account_disabled" | "account_needs_login" | "no_permission" | "account_user_limit";

export type MoveResult =
  | { ok: true; account: LoginAccount; deliveryId?: string }
  | { ok: false; reason: MoveFailure };

export class AccountAssigner {
  constructor(
    private readonly store: DeviceLoginStore,
    private readonly now: () => number = Date.now,
    /** True while the Device has a live session of the Client Type. Without it no Device counts as busy. */
    private readonly hasLiveSession: (deviceId: string, tool: DeviceLoginProvider) => boolean = () => false,
  ) {}

  /** An account a device may stay on: enabled, with a working login, and not Exhausted. */
  private servable(a: LoginAccount, nowMs: number): boolean {
    return a.enabled && a.state !== "needs_login" && !accountExhausted(a, nowMs);
  }

  /** An account an automatic choice may hand out: servable, and not waiting for a refresh after the provider refused its token. */
  usable(a: LoginAccount, nowMs = this.now()): boolean {
    return this.servable(a, nowMs) && !a.tokenRejected;
  }

  /** `usable` for a given user: a user who is not a service member also needs the account to be below its User limit. */
  usableFor(a: LoginAccount, userId: string, nowMs = this.now()): boolean {
    return this.usable(a, nowMs) && (this.isService(userId) || !accountUserLimitReached(a, nowMs));
  }

  /**
   * Keeps the account away from this device alone. A report of one device never changes what another device may use.
   * `loginVersion` is the login the provider answered 401 to: the refusal ends when the account has a newer token.
   * Without it, or while such a refusal without it is active, only the end time or an admin ends the refusal.
   */
  refuse(deviceId: string, tool: DeviceLoginProvider, accountId: string, loginVersion: number | null = null): void {
    const nowMs = this.now();
    this.store.addRefusal(deviceId, tool, accountId, nowMs + REFUSAL_MS, nowMs, loginVersion);
  }

  /** The provider refused this account for this device and the refusal has not ended. */
  isRefused(deviceId: string, tool: DeviceLoginProvider, accountId: string): boolean {
    return this.store.refusedAccounts(deviceId, tool, this.now()).has(accountId);
  }

  isService(userId: string): boolean {
    return this.store.pool.isServiceMember(userId);
  }

  /** Why an admin may not move to this account, or null. An Exhausted account is allowed: the provider decides. */
  moveFailure(a: LoginAccount): MoveFailure | null {
    if (!a.enabled) return "account_disabled";
    if (a.state === "needs_login") return "account_needs_login";
    return null;
  }

  /**
   * Opens a move to `chosen`. With nothing pending and the device already on `chosen`, no move is needed.
   * With a move pending, every choice is its own delivery, also one back to the recorded account: the
   * device may already have applied the pending move, so "recorded" no longer tells where it is.
   */
  private decide(deviceId: string, tool: DeviceLoginProvider, chosen: LoginAccount, manual: boolean): { deliveryId?: string } {
    const used = this.store.getAssignments(deviceId).find((r) => r.tool === tool);
    if (!this.store.getPendingMove(deviceId, tool) && used?.accountId === chosen.id) {
      // An Account Switch to the account the Device already uses still marks the choice as made by hand.
      if (manual && !used.manual) this.store.setAssignment(deviceId, tool, chosen.id, this.now(), true);
      return {};
    }
    return { deliveryId: this.store.setPendingMove(deviceId, tool, chosen.id, manual, this.now()).deliveryId };
  }

  /**
   * The account for a new Device Binding: the owner's own usable accounts first, else the shared ones. Inside
   * a group: not Exhausted, below its Threshold first, then the lowest usage, then the fewest bound devices,
   * then the id. When every usable account of the group is at its Threshold the lowest one still serves: a
   * Device is never left without an account while one has quota.
   */
  private lowestUsage(usable: LoginAccount[], nowMs: number, userId: string): LoginAccount {
    const own = usable.filter((a) => a.ownerUserId === userId);
    if (own.length > 0) return this.lowestUsageOf(own, nowMs);
    // A service member takes the accounts above the User limit first; the others are the user share.
    const aboveLimit = this.isService(userId) ? usable.filter((a) => accountUserLimitReached(a, nowMs)) : [];
    return this.lowestUsageOf(aboveLimit.length > 0 ? aboveLimit : usable, nowMs);
  }

  private lowestUsageOf(usable: LoginAccount[], nowMs: number): LoginAccount {
    const bound = this.store.bindingCounts();
    const rank = (a: LoginAccount) => ({ full: accountUsage(a, nowMs) >= a.thresholdPct ? 1 : 0, pct: accountUsage(a, nowMs), n: bound.get(a.id) ?? 0 });
    return [...usable].sort((x, y) => {
      const rx = rank(x);
      const ry = rank(y);
      return rx.full - ry.full || rx.pct - ry.pct || rx.n - ry.n || x.id.localeCompare(y.id);
    })[0]!;
  }

  /**
   * In order: the move already pending for this device if its target is still usable; the device's
   * current account while it is enabled and not Exhausted (the Threshold does not move a bound device); the
   * pool's lowest-usage account. With none, nothing moves and the earliest reset time is returned.
   */
  assign(deviceId: string, ownerUserId: string, tool: DeviceLoginProvider): AssignResult {
    const nowMs = this.now();
    const accounts = this.store.listAccountsOf(ownerUserId).filter((a) => a.provider === tool);
    const refused = this.store.refusedAccounts(deviceId, tool, nowMs);
    const usable = accounts.filter((a) => this.usableFor(a, ownerUserId, nowMs) && !refused.has(a.id));

    const pending = this.store.getPendingMove(deviceId, tool);
    // An admin's move may target an Exhausted account (the provider decides), so it is checked like `move`.
    const target = pending && (pending.manual
      ? accounts.find((a) => a.id === pending.accountId && !refused.has(a.id) && !this.moveFailure(a) && !this.blockedByUserLimit(a, ownerUserId, nowMs))
      : usable.find((a) => a.id === pending.accountId));
    if (target) return { kind: "use", account: target, ...this.decide(deviceId, tool, target, pending.manual) };

    const used = this.store.getAssignments(deviceId).find((r) => r.tool === tool);
    // A bound device keeps an account whose refresh is pending: moving it would not help if the refresh works.
    const keep = used && accounts.find((a) => a.id === used.accountId && !refused.has(a.id)
      && this.servable(a, nowMs) && (this.isService(ownerUserId) || !accountUserLimitReached(a, nowMs)));
    if (keep) return { kind: "use", account: keep, ...this.decide(deviceId, tool, keep, false) };

    if (usable.length > 0) {
      const chosen = this.lowestUsage(usable, nowMs, ownerUserId);
      return { kind: "use", account: chosen, ...this.decide(deviceId, tool, chosen, false) };
    }

    // Nothing usable: a pending automatic move has no valid target any more.
    if (pending) this.store.clearPendingMove(deviceId, tool);
    // An account kept for service members frees up when its weekly window resets.
    const live = accounts.filter((a) => a.enabled && a.state !== "needs_login");
    const resets = live.flatMap((a) => {
      if (accountExhausted(a, nowMs) && a.exhaustedUntilMs > nowMs) return [a.exhaustedUntilMs];
      const weeklyReset = this.blockedByUserLimit(a, ownerUserId, nowMs) ? accountWeeklyResetAt(a, nowMs) : null;
      return weeklyReset === null ? [] : [weeklyReset];
    });
    const earliestResetAt = resets.length > 0 ? Math.min(...resets) : null;
    // Quota or the User limit is the reason even when the reset time is unknown.
    const quotaBlocked = live.some((a) => accountExhausted(a, nowMs) || this.blockedByUserLimit(a, ownerUserId, nowMs));
    // An account that only the refusal keeps from this device is the reason when nothing else is left.
    const reason: NoneReason = accounts.some((a) => refused.has(a.id) && this.usableFor(a, ownerUserId, nowMs))
      ? "refused"
      : quotaBlocked ? "exhausted" : "none_usable";
    return { kind: "none", earliestResetAt, reason };
  }

  /**
   * The owner's Device is idle (no live session of the tool) on an account that is not the owner's: move it to
   * the owner's best usable "Only me" account. Nothing moves when the Device is on an own account already, when
   * its account was chosen by hand, when a move is pending, when a session is running, or when no own account
   * is usable. A running session keeps its account.
   */
  preferOwn(deviceId: string, userId: string, tool: DeviceLoginProvider): AssignResult | null {
    const nowMs = this.now();
    const used = this.store.getAssignments(deviceId).find((r) => r.tool === tool);
    if (!used || used.manual || this.store.getPendingMove(deviceId, tool)) return null;
    // The accounts are read before the refusals: a 401 refusal ends by the token version this read records.
    const accounts = this.store.listAccountsOf(userId);
    const refused = this.store.refusedAccounts(deviceId, tool, nowMs);
    const own = accounts.filter((a) => a.provider === tool && a.ownerUserId === userId && this.usable(a, nowMs) && !refused.has(a.id));
    if (own.length === 0 || own.some((a) => a.id === used.accountId)) return null;
    // A Device bound to an account that left the pool is the business of `assign`, not of this preference.
    const current = this.store.getAccount(used.accountId);
    if (!current || current.ownerUserId === userId) return null;
    if (this.hasLiveSession(deviceId, tool)) return null;
    const chosen = this.lowestUsageOf(own, nowMs);
    return { kind: "use", account: chosen, ...this.decide(deviceId, tool, chosen, false) };
  }

  /**
   * The accounts an automatic choice may give this user for the Client Type now. With a device, the accounts
   * the provider refused for that device are left out; without one the shared list is returned.
   */
  usableAccountsFor(userId: string, tool: DeviceLoginProvider, deviceId?: string): LoginAccount[] {
    const nowMs = this.now();
    const accounts = this.store.listAccountsOf(userId);
    const refused = deviceId === undefined ? new Set<string>() : this.store.refusedAccounts(deviceId, tool, nowMs);
    return accounts.filter((a) => a.provider === tool && this.usableFor(a, userId, nowMs) && !refused.has(a.id));
  }

  /**
   * The Exhausted account that serves the user for the Client Type and frees up first, or null. Pushing it to a
   * Device makes the provider refuse the user.
   */
  exhaustedFallbackFor(userId: string, tool: DeviceLoginProvider, deviceId: string): LoginAccount | null {
    const nowMs = this.now();
    const accounts = this.store.listAccountsOf(userId);
    const refused = this.store.refusedAccounts(deviceId, tool, nowMs);
    const exhausted = accounts
      .filter((a) => a.provider === tool && !this.moveFailure(a) && !a.tokenRejected && !refused.has(a.id) && accountExhausted(a, nowMs));
    const resetOf = (a: LoginAccount) => (a.exhaustedUntilMs > 0 ? a.exhaustedUntilMs : Number.POSITIVE_INFINITY);
    return exhausted.sort((x, y) => resetOf(x) - resetOf(y) || x.id.localeCompare(y.id))[0] ?? null;
  }

  /** Opens an automatic move of the Device to `account`, whatever its state. */
  moveTo(deviceId: string, tool: DeviceLoginProvider, account: LoginAccount): { deliveryId?: string } {
    return this.decide(deviceId, tool, account, false);
  }

  /** The account is above its User limit and the user is not a service member. */
  blockedByUserLimit(a: LoginAccount, userId: string, nowMs = this.now()): boolean {
    return accountUserLimitReached(a, nowMs) && !this.isService(userId);
  }

  /**
   * The Account Switch: the email must name an enabled account of the Member's pool for that tool, and the
   * caller must be a system admin or an admin of the account's pool Team (the proxy's rule).
   */
  move(deviceId: string, userId: string, tool: DeviceLoginProvider, email: string): MoveResult {
    const wanted = email.trim().toLowerCase();
    if (!wanted) return { ok: false, reason: "account_not_found" };
    const account = this.store.listAccountsOf(userId).find((a) => a.provider === tool && a.email === wanted);
    if (!account) return { ok: false, reason: "account_not_found" };
    if (!this.store.pool.canSwitchAccounts(userId, account.teamId)) return { ok: false, reason: "no_permission" };
    const failure = this.moveFailure(account);
    if (failure) return { ok: false, reason: failure };
    // An account above its User limit is kept for service members, who cannot switch by hand.
    if (this.blockedByUserLimit(account, userId, this.now())) return { ok: false, reason: "account_user_limit" };
    // An admin's own choice ends the refusal of this account for this device.
    this.store.clearRefusals(account.id, { deviceId, tool });
    return { ok: true, account, ...this.decide(deviceId, tool, account, true) };
  }
}
