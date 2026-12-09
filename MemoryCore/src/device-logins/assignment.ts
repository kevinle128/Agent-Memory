/**
 * Which account a device uses for a tool. The choice is sticky: a device keeps its account while that
 * account has quota. It moves when the account is exhausted, disabled or needs a login, or when the
 * owner asks for another one by email. The provider's own reply decides whether an account is
 * exhausted (see service.recordQuota), not a usage percentage.
 *
 * What a device really uses (`getAssignments`) is kept apart from a move that was sent and is not
 * confirmed yet (`getPendingMoves`, one delivery id per move).
 */

import type { DeviceLoginProvider } from "./login-type-check.js";
import type { DeviceLoginStore, LoginAccount } from "./store.js";

export type AssignResult =
  /** `deliveryId` is set when the device must move; the device confirms with it. Absent when it already uses the account. */
  | { kind: "use"; account: LoginAccount; deliveryId?: string }
  /** No account has quota; the earliest reset time among the owner's usable-but-exhausted accounts. */
  | { kind: "none"; earliestResetAt: number | null };

export type MoveFailure = "account_not_found" | "account_disabled" | "account_needs_login";

export type MoveResult =
  | { ok: true; account: LoginAccount; deliveryId?: string }
  | { ok: false; reason: MoveFailure };

export class AccountAssigner {
  constructor(
    private readonly store: DeviceLoginStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** An account an automatic choice may hand out: enabled, with a working login, and not exhausted. */
  usable(a: LoginAccount, nowMs = this.now()): boolean {
    return a.enabled && a.state !== "needs_login" && a.exhaustedUntilMs <= nowMs;
  }

  /** Why the owner may not move to this account, or null. An exhausted account is allowed: the provider decides. */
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
    if (!this.store.getPendingMove(deviceId, tool) && used?.accountId === chosen.id) return {};
    return { deliveryId: this.store.setPendingMove(deviceId, tool, chosen.id, manual, this.now()).deliveryId };
  }

  /**
   * In order: the move already pending for this device if its target is still usable; the device's
   * current account if it still has quota; an account another device of the same owner uses (the one
   * most devices use); any other usable account of the owner. With none, nothing moves and the
   * earliest reset time is returned.
   */
  assign(deviceId: string, ownerUserId: string, tool: DeviceLoginProvider): AssignResult {
    const nowMs = this.now();
    const accounts = this.store.listAccountsOf(ownerUserId).filter((a) => a.provider === tool);
    const usable = accounts.filter((a) => this.usable(a, nowMs));

    const pending = this.store.getPendingMove(deviceId, tool);
    // The owner's manual move may target an exhausted account (the provider decides), so it is checked like `move`.
    const target = pending && (pending.manual
      ? accounts.find((a) => a.id === pending.accountId && !this.moveFailure(a))
      : usable.find((a) => a.id === pending.accountId));
    if (target) return { kind: "use", account: target, ...this.decide(deviceId, tool, target, pending.manual) };

    const used = this.store.getAssignments(deviceId).find((r) => r.tool === tool);
    const keep = used && usable.find((a) => a.id === used.accountId);
    if (keep) return { kind: "use", account: keep, ...this.decide(deviceId, tool, keep, false) };

    if (usable.length > 0) {
      const counts = new Map<string, number>();
      for (const r of this.store.listOwnerAssignments(ownerUserId)) {
        if (r.tool === tool && r.deviceId !== deviceId) counts.set(r.accountId, (counts.get(r.accountId) ?? 0) + 1);
      }
      const byUse = usable.filter((a) => counts.has(a.id)).sort((x, y) => counts.get(y.id)! - counts.get(x.id)! || x.id.localeCompare(y.id));
      const fresh = (a: LoginAccount) => (a.state === "fresh" ? 0 : 1);
      const chosen = byUse[0] ?? [...usable].sort((x, y) => fresh(x) - fresh(y) || x.id.localeCompare(y.id))[0]!;
      return { kind: "use", account: chosen, ...this.decide(deviceId, tool, chosen, false) };
    }

    // Nothing usable: a pending automatic move has no valid target any more.
    if (pending) this.store.clearPendingMove(deviceId, tool);
    const resets = accounts
      .filter((a) => a.enabled && a.state !== "needs_login" && a.exhaustedUntilMs > nowMs)
      .map((a) => a.exhaustedUntilMs);
    return { kind: "none", earliestResetAt: resets.length > 0 ? Math.min(...resets) : null };
  }

  /** The manual switch: the email must name an enabled account of the same owner for that tool. */
  move(deviceId: string, ownerUserId: string, tool: DeviceLoginProvider, email: string): MoveResult {
    const wanted = email.trim().toLowerCase();
    if (!wanted) return { ok: false, reason: "account_not_found" };
    const account = this.store.listAccountsOf(ownerUserId).find((a) => a.provider === tool && a.email === wanted);
    if (!account) return { ok: false, reason: "account_not_found" };
    const failure = this.moveFailure(account);
    if (failure) return { ok: false, reason: failure };
    return { ok: true, account, ...this.decide(deviceId, tool, account, true) };
  }
}
