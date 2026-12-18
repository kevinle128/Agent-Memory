/**
 * The Subscription Accounts of a Team's pool, as the device logins see them. Reads are synchronous
 * on the metadata SQLite file (the same way the store reads `meta_user_keys`); every write goes
 * through the metadata service (see pool-port.ts), which holds the account lock and tells the
 * scheduler and the proxy.
 *
 * Two small tables of this module keep what the pool row cannot say:
 * - the login version a Device sees. The pool row version moves on every usage and quota write, so
 *   it cannot be the wire version. This one moves when the token pair changes (a refresh or a new login
 *   by an admin), found by a fingerprint of the tokens (a hash, never a token), and when the plan fields
 *   of the login blob change, so a Device accepts the new blob as newer. `tokenVersion` is the version at
 *   which the current token pair first appeared: every version from there on holds the same tokens, so
 *   a refresh that started from any of them is still a refresh of the stored login.
 * - when the newest quota report of a Device was observed, to order reports of several Devices.
 */

import type { DatabaseSync } from "node:sqlite";
import type { SubscriptionAccountPlan, SubscriptionAccountUsage } from "../metadata/types.js";
import { parseStoredPlan } from "../metadata/store/account-plan-codec.js";
import { accountUsagePct } from "../subscription-pool/pool-usage.js";
import { userLimitReached, weeklyUserResetAt, weeklyUserUsagePct } from "../subscription-pool/weekly-user-usage.js";
import { tokenFingerprint } from "../subscription-pool/token-fingerprint.js";
import { rejectedTag } from "../subscription-pool/usage-check.js";
import { POOL_PROVIDER_OF, buildLoginBlob, planBlobFields, toolOfPoolProvider, type DeviceLoginProvider } from "./login-blob.js";

export type RefreshState = "fresh" | "refreshing" | "failed" | "needs_login";

export interface LoginAccount {
  /** The pool account id. */
  id: string;
  teamId: string;
  provider: DeviceLoginProvider;
  label: string;
  email: string;
  /** The admin switch is on and the pool row can serve (active or exhausted). */
  enabled: boolean;
  disabledReason: string;
  /** The version a Device sees; it moves when the token pair or the plan fields of the login change. */
  version: number;
  /** The first version that holds the current token pair. A refresh from a version in `tokenVersion..version` is current. */
  tokenVersion: number;
  /** Epoch ms; 0 when the pool does not know the expiry. */
  accessExpiresAtMs: number;
  state: RefreshState;
  /** Epoch ms from the pool row; 0 when none. With `statusExhausted` it tells the Exhausted state (see `accountExhausted`). */
  exhaustedUntilMs: number;
  statusExhausted: boolean;
  /**
   * The provider refused the access token and one refresh has not decided yet. No automatic choice hands the account
   * out; a Device already bound to it keeps it until the refresh ends.
   */
  tokenRejected: boolean;
  /** The measure the proxy ranks by (see pool-usage.ts). */
  usage: SubscriptionAccountUsage;
  thresholdPct: number;
  /** Weekly usage percentage at which only service members may still use the account. 100 for an "Only me" account. */
  userLimitPct: number;
  /** The user who owns an "Only me" account, or null for a shared account of the Team. Only the owner is served by it. */
  ownerUserId: string | null;
  /** The newest quota report of a Device, observed at this time (ms). */
  quotaObservedAtMs: number;
}

/** The pool rule: with an `exhausted_until` the account is Exhausted until then; without one, the status says. */
export function accountExhausted(a: Pick<LoginAccount, "exhaustedUntilMs" | "statusExhausted">, nowMs: number): boolean {
  return a.exhaustedUntilMs > 0 ? nowMs < a.exhaustedUntilMs : a.statusExhausted;
}

/** True when the account is an "Only me" account of a user other than `userId`. */
export function ownedByOtherUser(a: Pick<LoginAccount, "ownerUserId">, userId: string): boolean {
  return a.ownerUserId !== null && a.ownerUserId !== userId;
}

/** The stored login still holds the token pair that version `base` held: no refresh or new login came in between. */
export function sameTokenPair(a: Pick<LoginAccount, "version" | "tokenVersion">, base: number): boolean {
  return base >= a.tokenVersion && base <= a.version;
}

/** The weekly usage the User limit is measured on (see `weeklyUserUsagePct`), or null when there is none. */
export function accountWeeklyUsage(a: Pick<LoginAccount, "provider" | "usage">, nowMs: number): number | null {
  return weeklyUserUsagePct({ provider: POOL_PROVIDER_OF[a.provider], usage: a.usage }, nowMs);
}

/** True when users may not use the account any more, only service members. An "Only me" account has no User limit. */
export function accountUserLimitReached(a: Pick<LoginAccount, "provider" | "usage" | "userLimitPct" | "ownerUserId">, nowMs: number): boolean {
  return a.ownerUserId === null && userLimitReached(accountWeeklyUsage(a, nowMs), a.userLimitPct);
}

/** When the weekly window behind the User limit resets (epoch ms), or null when unknown. */
export function accountWeeklyResetAt(a: Pick<LoginAccount, "provider" | "usage">, nowMs: number): number | null {
  return weeklyUserResetAt({ provider: POOL_PROVIDER_OF[a.provider], usage: a.usage }, nowMs);
}

export function accountUsage(a: Pick<LoginAccount, "usage">, nowMs: number): number {
  return accountUsagePct(a, nowMs, "");
}

type Row = Record<string, unknown>;

const num = (v: unknown): number => (typeof v === "number" ? v : 0);

/** First token of the label that looks like an address; the pool label is "email plan" or "email (plan)". */
function emailOf(label: string, providerAccountId: string): string {
  const token = label.split(/\s+/).find((t) => t.includes("@"));
  if (token) return token.toLowerCase();
  return providerAccountId.includes("@") ? providerAccountId.toLowerCase() : "";
}

/** The plan of the pool row; null when none is stored or the stored JSON is damaged. */
function storedPlanOf(r: Row): SubscriptionAccountPlan | null {
  if (r.plan_json == null) return null;
  try {
    return parseStoredPlan(JSON.parse(String(r.plan_json)));
  } catch {
    return null;
  }
}

export class PoolAccounts {
  /** `refreshing` and `failed` are about the running round only; `needs_login` comes from the pool row. */
  private readonly roundState = new Map<string, RefreshState>();

  constructor(private readonly db: DatabaseSync) {}

  init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_login_versions (
        account_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        plan_fields TEXT,
        token_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS device_login_quota (
        account_id TEXT PRIMARY KEY,
        observed_at INTEGER NOT NULL
      );
    `);
    // A table made before the plan travelled in the login has neither column. A row that predates them has
    // `plan_fields` NULL (read as "not recorded yet") and `token_version` 0 (read as the row's own version).
    const columns = new Set(this.db.prepare("PRAGMA table_info(device_login_versions)").all().map((c) => String(c.name)));
    if (!columns.has("plan_fields")) this.db.exec("ALTER TABLE device_login_versions ADD COLUMN plan_fields TEXT");
    if (!columns.has("token_version")) this.db.exec("ALTER TABLE device_login_versions ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0");
    this.db.exec("UPDATE device_login_versions SET token_version = version WHERE token_version = 0");
  }

  /**
   * The version of the login in the row and the version that first held its token pair. It moves when the token
   * pair changed since the last read (`tokenVersion` moves with it) or when the plan fields of the blob changed
   * (`tokenVersion` stays, so a refresh that began before the change is still current). A row that has no record
   * of the plan fields yet takes the current ones without a move when there are none, because the blob built so
   * far had none either; with a plan it moves once, so Devices that hold the older blob get the plan.
   */
  private versionOf(accountId: string, fingerprint: string, planFields: string): { version: number; tokenVersion: number } {
    const read = () => this.db.prepare("SELECT version, fingerprint, plan_fields, token_version FROM device_login_versions WHERE account_id=?").get(accountId);
    let r = read();
    if (!r) {
      this.db.prepare("INSERT OR IGNORE INTO device_login_versions (account_id, version, fingerprint, plan_fields, token_version) VALUES (?,?,?,?,?)")
        .run(accountId, 1, fingerprint, planFields, 1);
      r = read();
    }
    if (r) {
      const tokenChanged = r.fingerprint !== fingerprint;
      const planChanged = r.plan_fields === null ? planFields !== "" : r.plan_fields !== planFields;
      if (tokenChanged || planChanged) {
        // Compared on the version read, so two writers never move it twice for one change.
        this.db.prepare(
          `UPDATE device_login_versions SET version = version + 1, fingerprint = ?, plan_fields = ?,
             token_version = CASE WHEN ? THEN version + 1 ELSE token_version END
           WHERE account_id = ? AND version = ?`,
        ).run(fingerprint, planFields, tokenChanged ? 1 : 0, accountId, r.version as number);
        r = read();
      } else if (r.plan_fields === null) {
        this.db.prepare("UPDATE device_login_versions SET plan_fields = ? WHERE account_id = ? AND plan_fields IS NULL").run(planFields, accountId);
      }
    }
    const version = num(r?.version) || 1;
    return { version, tokenVersion: num(r?.token_version) || version };
  }

  private toAccount(r: Row, teamId: string): LoginAccount | null {
    const tool = toolOfPoolProvider(String(r.provider));
    if (!tool) return null;
    const id = String(r.account_id);
    const status = String(r.status);
    const label = String(r.account_label ?? "");
    const providerAccountId = String(r.provider_account_id ?? "");
    let usage: SubscriptionAccountUsage = { windows: [] };
    try {
      const parsed = JSON.parse(String(r.usage_json ?? "{}")) as Partial<SubscriptionAccountUsage>;
      if (Array.isArray(parsed.windows)) usage = { windows: parsed.windows };
    } catch { /* an unreadable usage reads as no usage, like the proxy view */ }
    const observed = this.db.prepare("SELECT observed_at FROM device_login_quota WHERE account_id=?").get(id);
    const plan = storedPlanOf(r);
    const planFields = planBlobFields(tool, plan);
    const { version, tokenVersion } = this.versionOf(
      id,
      tokenFingerprint(String(r.access_token ?? ""), String(r.refresh_token ?? "")),
      Object.keys(planFields).length > 0 ? JSON.stringify(planFields) : "",
    );
    const serving = status === "active" || status === "exhausted" || status === "auth_error";
    const needsLogin = status === "auth_error";
    return {
      id,
      teamId,
      provider: tool,
      label: String(r.display_name ?? ""),
      email: emailOf(label, providerAccountId),
      enabled: Number(r.enabled) === 1 && serving,
      disabledReason: status === "disabled" ? "disabled" : status === "plan_error" ? String(r.last_error ?? "plan_error") : "",
      version,
      tokenVersion,
      accessExpiresAtMs: typeof r.token_expires_at === "number" ? r.token_expires_at : 0,
      state: needsLogin ? "needs_login" : (this.roundState.get(id) ?? "fresh"),
      exhaustedUntilMs: typeof r.exhausted_until === "number" ? r.exhausted_until : 0,
      statusExhausted: status === "exhausted",
      tokenRejected: (status === "active" || status === "exhausted") && rejectedTag(String(r.last_error ?? "")) !== null,
      usage,
      thresholdPct: typeof r.threshold_pct === "number" ? r.threshold_pct : 100,
      userLimitPct: r.owner_user_id == null && typeof r.user_limit_pct === "number" ? r.user_limit_pct : 100,
      ownerUserId: r.owner_user_id == null ? null : String(r.owner_user_id),
      quotaObservedAtMs: num(observed?.observed_at),
    };
  }

  private static readonly ACCOUNT_SQL = `
    SELECT a.*, g.team_id AS pool_team_id FROM meta_upstream_subscription_account a
    JOIN meta_instance_upstream_config g ON g.group_id = a.group_id
    WHERE g.mode = 'subscription_pool' AND g.group_type = 'custom' AND g.enabled = 1`;

  getAccount(id: string): LoginAccount | null {
    const r = this.db.prepare(`${PoolAccounts.ACCOUNT_SQL} AND a.account_id = ?`).get(id);
    return r ? this.toAccount(r, String(r.pool_team_id)) : null;
  }

  /** Every account of every enabled pool of the instance. */
  listAccounts(): LoginAccount[] {
    return this.db.prepare(`${PoolAccounts.ACCOUNT_SQL} ORDER BY a.created_at, a.account_id`).all()
      .map((r) => this.toAccount(r, String(r.pool_team_id))).filter((a): a is LoginAccount => a !== null);
  }

  listTeamAccounts(teamId: string): LoginAccount[] {
    return this.db.prepare(`${PoolAccounts.ACCOUNT_SQL} AND g.team_id = ? ORDER BY a.created_at, a.account_id`).all(teamId)
      .map((r) => this.toAccount(r, teamId)).filter((a): a is LoginAccount => a !== null);
  }

  /**
   * The Team whose pool serves a Member: the first active membership (oldest first) whose team has an
   * enabled pool. A Member is in one Team, so this is that Team.
   */
  teamOf(userId: string): string | null {
    const teams = this.db.prepare(
      "SELECT team_id FROM meta_team_members WHERE user_id = ? AND status = 'active' ORDER BY joined_at, team_id",
    ).all(userId).map((r) => String(r.team_id));
    for (const teamId of teams) {
      const pool = this.db.prepare(
        "SELECT 1 AS x FROM meta_instance_upstream_config WHERE mode = 'subscription_pool' AND group_type = 'custom' AND enabled = 1 AND team_id = ? LIMIT 1",
      ).get(teamId);
      if (pool) return teamId;
    }
    return null;
  }

  /** The accounts of the pool that serves the Member: the shared ones and the Member's own "Only me" accounts. */
  listAccountsOf(userId: string): LoginAccount[] {
    const teamId = this.teamOf(userId);
    return teamId ? this.listTeamAccounts(teamId).filter((a) => ownedByOtherUser(a, userId) === false) : [];
  }

  /**
   * The pool serves the Member with this account: the Member belongs to the account's Team, and the account is
   * shared or the Member's own. Selection, login push and refresh candidates all ask this, so an "Only me" account
   * never goes to another Member, not even to an admin of the Team or the System Admin.
   */
  serves(userId: string, account: LoginAccount): boolean {
    return !ownedByOtherUser(account, userId) && this.teamOf(userId) === account.teamId;
  }

  /** The active role of the user in the team, or null when the user is not an active member. */
  roleOf(userId: string, teamId: string): string | null {
    const member = this.db.prepare("SELECT role, status FROM meta_team_members WHERE team_id = ? AND user_id = ?").get(teamId, userId);
    return member?.status === "active" ? String(member.role) : null;
  }

  /** True when the user is a service member of the Team that serves the user. */
  isServiceMember(userId: string): boolean {
    const teamId = this.teamOf(userId);
    return teamId !== null && this.roleOf(userId, teamId) === "service";
  }

  /** The Account Switch permission: a system admin, or an active admin of the account's pool Team. A service member never switches. */
  canSwitchAccounts(userId: string, teamId: string): boolean {
    if (this.roleOf(userId, teamId) === "service") return false;
    const user = this.db.prepare("SELECT user_type FROM meta_users WHERE user_id = ?").get(userId);
    if (user?.user_type === "system_admin") return true;
    const member = this.db.prepare("SELECT role, status FROM meta_team_members WHERE team_id = ? AND user_id = ?").get(teamId, userId);
    return member?.role === "admin" && member?.status === "active";
  }

  /** The login as the Client Type stores it, without a refresh token, and its version. */
  readLogin(id: string, nowMs: number): { account: LoginAccount; blob: Record<string, unknown> } | null {
    const r = this.db.prepare(`${PoolAccounts.ACCOUNT_SQL} AND a.account_id = ?`).get(id);
    if (!r) return null;
    const account = this.toAccount(r, String(r.pool_team_id));
    if (!account || !String(r.access_token ?? "")) return null;
    const blob = buildLoginBlob({
      tool: account.provider,
      accessToken: String(r.access_token),
      expiresAtMs: account.accessExpiresAtMs || null,
      providerAccountId: String(r.provider_account_id ?? ""),
      projectId: r.project_id == null ? null : String(r.project_id),
      email: account.email,
      plan: storedPlanOf(r),
    }, nowMs);
    return { account, blob };
  }

  /** The refresh token and the fingerprint of the pair, for one `refresh-now`. The token is never logged. */
  readRefreshSecret(id: string): { refreshToken: string; fingerprint: string } | null {
    const r = this.db.prepare("SELECT access_token, refresh_token FROM meta_upstream_subscription_account WHERE account_id = ?").get(id);
    if (!r) return null;
    return { refreshToken: String(r.refresh_token ?? ""), fingerprint: tokenFingerprint(String(r.access_token ?? ""), String(r.refresh_token ?? "")) };
  }

  /** `refreshing` and `failed` live for the running round only. */
  setRoundState(id: string, state: RefreshState): void {
    if (state === "fresh") this.roundState.delete(id);
    else this.roundState.set(id, state);
  }

  setQuotaObserved(accountId: string, observedAtMs: number): void {
    this.db.prepare(
      "INSERT INTO device_login_quota (account_id, observed_at) VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET observed_at=excluded.observed_at",
    ).run(accountId, observedAtMs);
  }
}
