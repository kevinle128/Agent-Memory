/**
 * Which account a device uses for a tool. The choice is sticky: a device keeps its account while that
 * account has quota. It moves when the account is exhausted, disabled or needs a login, or when the
 * owner asks for another one by email. The provider's own reply decides whether an account is
 * exhausted (see service.recordQuota), not a usage percentage.
 */

import type { DeviceLoginProvider } from "./login-type-check.js";
import type { DeviceLoginStore, LoginAccount } from "./store.js";

export type AssignResult =
  | { kind: "use"; account: LoginAccount }
  /** No account has quota; the earliest reset time among the owner's usable-but-exhausted accounts. */
  | { kind: "none"; earliestResetAt: number | null };

export type MoveResult =
  | { ok: true; account: LoginAccount }
  | { ok: false; reason: "account_not_found" | "account_disabled" | "account_needs_login" };

export class AccountAssigner {
  constructor(
    private readonly store: DeviceLoginStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** An account a device may be handed: enabled, with a working login, and not exhausted. */
  private usable(a: LoginAccount, nowMs: number): boolean {
    return a.enabled && a.state !== "needs_login" && a.exhaustedUntilMs <= nowMs;
  }

  /**
   * In order: the device's current account if it still has quota; an account another device of the
   * same owner already uses (the one most devices use); any other usable account of the owner.
   * With none, the device is not moved and the earliest reset time is returned.
   */
  assign(deviceId: string, ownerUserId: string, tool: DeviceLoginProvider): AssignResult {
    const nowMs = this.now();
    const accounts = this.store.listAccountsOf(ownerUserId).filter((a) => a.provider === tool);
    const usable = accounts.filter((a) => this.usable(a, nowMs));

    const current = this.store.getAssignments(deviceId).find((r) => r.tool === tool);
    const keep = current && usable.find((a) => a.id === current.accountId);
    if (keep) return { kind: "use", account: keep };

    if (usable.length > 0) {
      const used = new Map<string, number>();
      for (const r of this.store.listOwnerAssignments(ownerUserId)) {
        if (r.tool === tool && r.deviceId !== deviceId) used.set(r.accountId, (used.get(r.accountId) ?? 0) + 1);
      }
      const byUse = usable.filter((a) => used.has(a.id)).sort((x, y) => used.get(y.id)! - used.get(x.id)! || x.id.localeCompare(y.id));
      const fresh = (a: LoginAccount) => (a.state === "fresh" ? 0 : 1);
      const chosen = byUse[0] ?? [...usable].sort((x, y) => fresh(x) - fresh(y) || x.id.localeCompare(y.id))[0]!;
      this.store.setAssignment(deviceId, tool, chosen.id, nowMs);
      return { kind: "use", account: chosen };
    }

    const resets = accounts
      .filter((a) => a.enabled && a.state !== "needs_login" && a.exhaustedUntilMs > nowMs)
      .map((a) => a.exhaustedUntilMs);
    return { kind: "none", earliestResetAt: resets.length > 0 ? Math.min(...resets) : null };
  }

  /**
   * The manual switch: the email must name an enabled account of the same owner for that tool.
   * An exhausted account is allowed: the provider's reply, not the record, decides.
   */
  move(deviceId: string, ownerUserId: string, tool: DeviceLoginProvider, email: string): MoveResult {
    const wanted = email.trim().toLowerCase();
    const account = this.store.listAccountsOf(ownerUserId).find((a) => a.provider === tool && a.email === wanted);
    if (!account) return { ok: false, reason: "account_not_found" };
    if (!account.enabled) return { ok: false, reason: "account_disabled" };
    if (account.state === "needs_login") return { ok: false, reason: "account_needs_login" };
    this.store.setAssignment(deviceId, tool, account.id, this.now());
    return { ok: true, account };
  }
}
