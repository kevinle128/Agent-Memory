/**
 * Pure display logic of the Subscription Pool page.
 *
 * No imports, so the Panel Vitest (node environment) can run it. Functions return
 * discriminants and plain values; the components map them to translated text.
 * Every time-dependent function takes `now` (epoch ms) so results are deterministic.
 */

export type PoolProvider = 'claude' | 'codex' | 'antigravity';
export type PoolAccountStatus = 'active' | 'exhausted' | 'auth_error' | 'plan_error' | 'disabled';

/** One quota window as Core returns it. Times are epoch milliseconds. */
export interface PoolWindow {
  name: string;
  model_scope?: string | null;
  used_pct: number;
  resets_at: number | null;
  observed_at: number;
  source: string;
  /** Display name of the quota group (AntiGravity). Set only on a group window. */
  group_label?: string;
  /** Model ids that the group window limits (AntiGravity). */
  shared_models?: string[];
}

/** Fixed source names of the team pools. Core reserves them, so no other group may use one. */
export const POOL_SOURCE_NAMES: readonly string[] = ['sub-claude', 'sub-openai', 'sub-antigravity'];

/** Wire format that the pool of each provider serves. A client needs this format to use the pool. */
export const POOL_FORMAT: Record<PoolProvider, string> = {
  claude: 'anthropic-messages',
  codex: 'openai-responses',
  antigravity: 'gemini',
};

/** Allowed range of the usage threshold, in percent. Core checks the same range. */
export const MIN_THRESHOLD_PCT = 50;
export const MAX_THRESHOLD_PCT = 100;

export function isValidThreshold(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_THRESHOLD_PCT && value <= MAX_THRESHOLD_PCT;
}

/** Allowed range of the user limit (weekly), in percent. Core checks the same range. */
export const MIN_USER_LIMIT_PCT = 50;
export const MAX_USER_LIMIT_PCT = 100;

export function isValidUserLimit(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_USER_LIMIT_PCT && value <= MAX_USER_LIMIT_PCT;
}

/**
 * What the signed-in user may do on the pool page of the active team. These rules only decide what
 * the page shows; Core checks the role again on every call.
 * A team admin and a System Admin manage the team pool. A team member only views it.
 * Only a System Admin sets the start threshold that new accounts get.
 */
export function poolPermissions(input: { isGlobalAdmin: boolean; teamRole: string | null }): {
  canManage: boolean;
  canAddAccount: boolean;
  canSetStartThreshold: boolean;
} {
  return {
    canManage: input.isGlobalAdmin || input.teamRole === 'admin',
    // Any member who can view the pool may add an account, and a plain member's account is always
    // "Only me". A service member never adds an account, even when the user is also a System Admin.
    canAddAccount: input.teamRole !== 'service' && (input.isGlobalAdmin || input.teamRole !== null),
    canSetStartThreshold: input.isGlobalAdmin,
  };
}

/**
 * Start state of the "Only me" box in the add-account dialog. A plain member always adds an
 * "Only me" account, so the box is ticked and locked. A manager chooses; it is off by default.
 */
export function onlyMeBox(canManage: boolean): { checked: boolean; locked: boolean } {
  return { checked: !canManage, locked: !canManage };
}

/** Whether the row is an "Only me" account (it has an owner). */
export function isOnlyMeAccount(account: { owner_user_id?: string | null }): boolean {
  return typeof account.owner_user_id === 'string' && account.owner_user_id !== '';
}

/**
 * Badge of an "Only me" account: "Only me" for the caller's own account, "Only <name>" for the
 * account of another user. Only a System Admin gets the account of another user from Core.
 * Null for a shared account.
 */
export function onlyMeBadge(
  account: { owner_user_id?: string | null; owner_name?: string | null },
  currentUserId: string,
): { kind: 'me' } | { kind: 'other'; name: string } | null {
  if (!isOnlyMeAccount(account)) return null;
  if (account.owner_user_id === currentUserId) return { kind: 'me' };
  return { kind: 'other', name: account.owner_name?.trim() || (account.owner_user_id as string) };
}

/** Plan of an account as Core stores it. */
export interface PoolAccountPlan {
  type: string | null;
  rate_limit_tier: string | null;
}

export type PlanBadgeTone = 'max' | 'pro' | 'ultra' | 'plus';

/**
 * Badge for the plan of an account, shown next to the name. Null when there is no plan or the value is unknown.
 * Claude: Max 20x, Max 5x, Pro. Antigravity: Ultra, Pro. Codex: the ChatGPT plan, so Plus and Pro
 * keep their colors and any other plan (Team, Enterprise, ...) shows its name in the Plus color.
 */
export function planBadge(
  provider: PoolProvider,
  plan: PoolAccountPlan | null | undefined,
): { label: string; tone: PlanBadgeTone } | null {
  const type = plan?.type?.trim().toLowerCase() ?? '';
  const tier = plan?.rate_limit_tier?.trim().toLowerCase() ?? '';
  if (provider === 'claude') {
    if (type === 'claude_max' && tier.includes('max_20x')) return { label: 'Max 20x', tone: 'max' };
    if (type === 'claude_max' && tier.includes('max_5x')) return { label: 'Max 5x', tone: 'max' };
    if (type === 'claude_pro') return { label: 'Pro', tone: 'pro' };
    return null;
  }
  if (provider === 'antigravity') {
    const value = `${type} ${tier}`;
    if (value.includes('ultra')) return { label: 'Ultra', tone: 'ultra' };
    if (value.includes('pro')) return { label: 'Pro', tone: 'pro' };
    return null;
  }
  if (!type) return null;
  if (type === 'plus') return { label: 'Plus', tone: 'plus' };
  if (type === 'pro') return { label: 'Pro', tone: 'pro' };
  const words = type.split(/[^a-z0-9]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1));
  return words.length > 0 ? { label: words.join(' '), tone: 'plus' } : null;
}

/**
 * Whether the signed-in user may manage one account row (threshold, enable, delete, check, credits).
 * A manager (team admin or System Admin) manages every row that Core lists. Any other user manages
 * only the "Only me" account that the user owns.
 */
export function canManageAccount(
  account: { owner_user_id?: string | null },
  canManage: boolean,
  currentUserId: string,
): boolean {
  return canManage || (isOnlyMeAccount(account) && account.owner_user_id === currentUserId);
}

/** The account fields of the user limit, as Core returns them. */
export interface UserLimitLike {
  provider: PoolProvider;
  owner_user_id?: string | null;
  user_limit_pct?: number;
  user_usage_pct?: number | null;
  user_limit_reached?: boolean;
  exhausted_until?: number | null;
  usage: { windows: PoolWindow[] };
}

/** Whether the row has a user limit. An "Only me" account has none, so its cell stays empty. */
export function hasUserLimit(account: { owner_user_id?: string | null }): boolean {
  return !isOnlyMeAccount(account);
}

/** Whether the account is above its user limit, so only service members may use it. */
export function isServiceOnly(account: UserLimitLike): boolean {
  return hasUserLimit(account) && account.user_limit_reached === true;
}

/**
 * Where the purple user limit mark sits on the weekly meter, in percent of the bar width.
 * Null when there is no mark: an "Only me" account, a limit of 100 (users may use it all), or
 * AntiGravity, which has no shared weekly bar (its limit reads the Gemini model windows).
 */
export function userLimitMark(account: UserLimitLike): number | null {
  if (!hasUserLimit(account) || account.provider === 'antigravity') return null;
  const limit = account.user_limit_pct;
  if (typeof limit !== 'number' || limit >= MAX_USER_LIMIT_PCT) return null;
  return clampPct(limit);
}

export type UserLimitCaption =
  | { kind: 'default' }
  | { kind: 'gemini' }
  | { kind: 'usage'; used: number; limit: number }
  | { kind: 'reached'; kept: number };

/**
 * Small text under the user limit input. Null for an "Only me" account, and for a limit under 100
 * before Core has a weekly reading.
 * "reached" says how much quota is kept for services; "usage" shows the weekly use that Core
 * measured against the limit; AntiGravity says that only Gemini models count.
 */
export function userLimitCaption(account: UserLimitLike): UserLimitCaption | null {
  if (!hasUserLimit(account)) return null;
  const limit = account.user_limit_pct ?? MAX_USER_LIMIT_PCT;
  if (account.user_limit_reached === true) return { kind: 'reached', kept: Math.max(0, MAX_USER_LIMIT_PCT - limit) };
  if (account.provider === 'antigravity') return { kind: 'gemini' };
  const used = account.user_usage_pct;
  if (limit >= MAX_USER_LIMIT_PCT) return { kind: 'default' };
  // A lower limit with no weekly reading yet: the limit applies, but there is no usage to show.
  return typeof used === 'number' ? { kind: 'usage', used: Math.round(clampPct(used)), limit } : null;
}

/**
 * The "Service only" badge replaces the active-like states. A cooldown, a login error and a
 * disabled account keep their own badge, because they stop service members too.
 * `resetsAt` is the reset of the weekly window; null when the provider has none (AntiGravity).
 */
export function serviceOnlyBadge(
  account: UserLimitLike,
  state: AccountState,
  now: number,
): { limit: number; resetsAt: number | null } | null {
  if (!isServiceOnly(account)) return null;
  if (state !== 'active' && state !== 'ready_pool_off' && state !== 'near_limit') return null;
  const weekly = groupWindows(account.usage.windows).secondary;
  const resetsAt = weekly && weekly.resets_at !== null && weekly.resets_at > now ? weekly.resets_at : null;
  return { limit: account.user_limit_pct ?? MAX_USER_LIMIT_PCT, resetsAt };
}

/** Text of the thresholds of a pool: one value, a range, or null when there is no account. */
export function describeThresholds(accounts: ReadonlyArray<{ threshold_pct: number }>): string | null {
  if (accounts.length === 0) return null;
  const values = accounts.map((a) => a.threshold_pct);
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high ? `${low}%` : `${low}-${high}%`;
}

/** AntiGravity accounts have no reset credits, so the credits column and the redeem action are hidden for them. */
export function supportsResetCredits(provider: PoolProvider): boolean {
  return provider !== 'antigravity';
}

/**
 * i18n key prefix of the add-account dialog copy. Claude and AntiGravity each have their own
 * wording; Codex keeps the unprefixed keys. Naming every provider here stops a new provider
 * from silently showing Codex copy.
 */
export function addAccountKeyPrefix(provider: PoolProvider): string {
  switch (provider) {
    case 'claude':
      return 'subscriptionPool.add.claude';
    case 'antigravity':
      return 'subscriptionPool.add.antigravity';
    case 'codex':
      return 'subscriptionPool.add';
  }
}

/** The account fields the display rules read. */
export interface PoolAccountLike {
  enabled: boolean;
  status: PoolAccountStatus;
  exhausted_until: number | null;
  usage_fail_count: number;
  usage: { windows: PoolWindow[] };
}

export type AccountState =
  | 'active'
  | 'ready_pool_off'
  | 'near_limit'
  | 'exhausted'
  | 'auth_error'
  | 'plan_error'
  | 'disabled';

export type MeterLevel = 'ok' | 'warn' | 'full';

/** Consecutive usage API failures before the page shows "Usage check failing". */
export const USAGE_FAIL_LIMIT = 3;

/** A meter turns to the warning color from this percent (or from the threshold when it is lower). */
const METER_WARN_PCT = 70;

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** A window whose reset time has passed shows as reset (0 %), not its stored percent. */
export function effectiveWindow(window: PoolWindow, now: number): { pct: number; reset: boolean } {
  if (window.resets_at !== null && window.resets_at <= now) return { pct: 0, reset: true };
  return { pct: clampPct(window.used_pct), reset: false };
}

function isSharedWindow(window: PoolWindow): boolean {
  return !window.model_scope;
}

export function usageCheckFailing(account: { usage_fail_count: number }): boolean {
  return account.usage_fail_count >= USAGE_FAIL_LIMIT;
}

/**
 * Status of one account row. Order of precedence: disabled, re-login needed, exhausted,
 * near limit, then active (or ready while the pool is off).
 * A cooldown expires at `exhausted_until`, but an unreset full shared quota window still
 * makes the account exhausted even when its stored status has not caught up.
 */
export function accountState(
  account: PoolAccountLike,
  opts: { now: number; threshold: number; poolEnabled: boolean },
): AccountState {
  if (!account.enabled || account.status === 'disabled') return 'disabled';
  if (account.status === 'auth_error') return 'auth_error';
  if (account.status === 'plan_error') return 'plan_error';
  const until = account.exhausted_until;
  if (until !== null ? until > opts.now : account.status === 'exhausted') return 'exhausted';
  if (account.usage.windows.some((w) => isSharedWindow(w) && effectiveWindow(w, opts.now).pct >= 100)) {
    return 'exhausted';
  }
  const nearLimit = account.usage.windows.some(
    (w) => isSharedWindow(w) && effectiveWindow(w, opts.now).pct >= opts.threshold,
  );
  if (nearLimit) return 'near_limit';
  return opts.poolEnabled ? 'active' : 'ready_pool_off';
}

export function meterLevel(pct: number, threshold: number): MeterLevel {
  if (pct >= 100) return 'full';
  if (pct >= Math.min(METER_WARN_PCT, threshold)) return 'warn';
  return 'ok';
}

/** Position of the threshold mark on a meter, in percent of the bar width. */
export function thresholdMark(threshold: number): number {
  return clampPct(threshold);
}

const PRIMARY_NAMES = new Set(['primary_window', 'five_hour']);
const SECONDARY_NAMES = new Set(['secondary_window', 'seven_day']);

/**
 * Splits windows into the two meter columns and the extra rows.
 * Per-model windows and shared windows with an unknown name become extra rows.
 */
export function groupWindows(windows: PoolWindow[]): {
  primary: PoolWindow | null;
  secondary: PoolWindow | null;
  extra: PoolWindow[];
} {
  let primary: PoolWindow | null = null;
  let secondary: PoolWindow | null = null;
  const extra: PoolWindow[] = [];
  for (const w of windows) {
    if (isSharedWindow(w) && !primary && PRIMARY_NAMES.has(w.name)) primary = w;
    else if (isSharedWindow(w) && !secondary && SECONDARY_NAMES.has(w.name)) secondary = w;
    else extra.push(w);
  }
  return { primary, secondary, extra };
}

export interface QuotaGroupColumn {
  /** Group key: the `model_scope` that the windows of the group share. */
  key: string;
  label: string;
}

/**
 * Quota groups of the accounts (AntiGravity), one column each, in the order they first appear.
 * The names come from the provider data, so a new group needs no code change.
 */
export function quotaGroupColumns(accounts: Array<{ usage: { windows: PoolWindow[] } }>): QuotaGroupColumn[] {
  const columns: QuotaGroupColumn[] = [];
  for (const account of accounts) {
    for (const w of account.usage.windows) {
      if (!w.group_label || !w.model_scope) continue;
      if (!columns.some((c) => c.key === w.model_scope)) columns.push({ key: w.model_scope, label: w.group_label });
    }
  }
  return columns;
}

const BUCKET_ORDER = ['weekly', '5h'];

/** Windows of one quota group, weekly first, then 5h, then any other bucket. */
export function groupBuckets(windows: PoolWindow[], key: string): PoolWindow[] {
  const rank = (w: PoolWindow) => {
    const i = BUCKET_ORDER.indexOf(w.name);
    return i === -1 ? BUCKET_ORDER.length : i;
  };
  return windows
    .filter((w) => w.group_label && w.model_scope === key)
    .sort((a, b) => rank(a) - rank(b));
}

/** Percent left of a window, the number the AntiGravity app shows. */
export function remainingPct(usedPct: number): number {
  return Math.round(100 - clampPct(usedPct));
}

/**
 * Which optional window columns the account table shows. A plan without a 5-hour window
 * (for example Codex `prolite`) or without per-model limits leaves those columns empty for every
 * row, so they are hidden. A column comes back as soon as one account has such a window.
 * The weekly column always shows, because it is the main limit of every plan.
 */
export function windowColumns(accounts: Array<{ usage: { windows: PoolWindow[] } }>): {
  primary: boolean;
  models: boolean;
} {
  let primary = false;
  let models = false;
  for (const account of accounts) {
    const grouped = groupWindows(account.usage.windows);
    if (grouped.primary) primary = true;
    if (grouped.extra.length > 0) models = true;
  }
  return { primary, models };
}

export interface TimeFormatOptions {
  /** IANA time zone. Defaults to the browser time zone. */
  timeZone?: string;
  locale?: string;
}

function dayKey(ms: number, fmt: TimeFormatOptions): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: fmt.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

/** "15:10" for a time on the same day as `now`, "Thu 08:30" for another day. */
export function formatResetAt(resetsAt: number, now: number, fmt: TimeFormatOptions = {}): string {
  const clock = new Intl.DateTimeFormat(fmt.locale, {
    timeZone: fmt.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(resetsAt);
  if (dayKey(resetsAt, fmt) === dayKey(now, fmt)) return clock;
  const weekday = new Intl.DateTimeFormat(fmt.locale, { timeZone: fmt.timeZone, weekday: 'short' }).format(resetsAt);
  return `${weekday} ${clock}`;
}

/** "2d 21h", "3h 40m", "36m". Days drop a zero hour part. */
export function formatRemaining(resetsAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((resetsAt - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export interface WindowView {
  pct: number;
  level: MeterLevel;
  /** True when the stored reset time has passed. */
  reset: boolean;
  /** Reset time in local time. Null when the window has reset or the provider gave no time. */
  resetAt: string | null;
  /** Time left until the reset. Null when `resetAt` is null. */
  remaining: string | null;
}

export function describeWindow(
  window: PoolWindow,
  now: number,
  threshold: number,
  fmt: TimeFormatOptions = {},
): WindowView {
  const { pct, reset } = effectiveWindow(window, now);
  const upcoming = !reset && window.resets_at !== null;
  return {
    pct,
    level: meterLevel(pct, threshold),
    reset,
    resetAt: upcoming ? formatResetAt(window.resets_at as number, now, fmt) : null,
    remaining: upcoming ? formatRemaining(window.resets_at as number, now) : null,
  };
}

/** Time of the newest observation across windows, with where it came from. */
export function latestObservation(windows: PoolWindow[]): { source: string; observedAt: number } | null {
  let best: PoolWindow | null = null;
  for (const w of windows) if (!best || w.observed_at > best.observed_at) best = w;
  return best ? { source: best.source, observedAt: best.observed_at } : null;
}

/** "HH:mm" in local time. */
export function formatClock(ms: number, fmt: TimeFormatOptions = {}): string {
  return new Intl.DateTimeFormat(fmt.locale, {
    timeZone: fmt.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(ms);
}

/**
 * Core puts its error identifier at the start of the message ("POOL_NOT_ENABLED: ...").
 * The envelope code is only the HTTP status, so callers branch on this value.
 */
export function parsePoolErrorCode(message: string | undefined | null): string | null {
  const match = /^([A-Za-z][A-Za-z0-9_]*):/.exec(message ?? '');
  return match ? (match[1] as string) : null;
}

/** Body fields for the login completion call: a pasted URL or a bare code. Null when empty. */
export function oauthCompleteInput(raw: string): { redirect_url: string } | { code: string } | null {
  const value = raw.trim();
  if (!value) return null;
  return /^https?:\/\//i.test(value) ? { redirect_url: value } : { code: value };
}

/** One reset credit as Core returns it. Times are epoch milliseconds. */
export interface PoolResetCredit {
  id: string;
  label: string | null;
  remaining: number;
  total: number | null;
  expires_at: number | null;
  usable_now: boolean | null;
  unavailable_reason: string | null;
}

export interface PoolResetCredits {
  available: number;
  usable_now: number | null;
  note: string | null;
  observed_at: number;
  credits: PoolResetCredit[];
}

/** A credit that ends within this time shows in the warning color. */
export const CREDIT_EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;

export type RedeemOutcomeKind = 'success' | 'info' | 'already' | 'error';

/**
 * Groups the provider outcome of a redeem call.
 * "reset" spent a credit. "nothing_to_reset" and "not_limited" spent nothing.
 * "already_redeemed" and "already_used" mean an earlier call did the work.
 * Any other value is an error.
 */
export function classifyRedeemOutcome(outcome: string): RedeemOutcomeKind {
  switch (outcome) {
    case 'reset':
      return 'success';
    case 'nothing_to_reset':
    case 'not_limited':
      return 'info';
    case 'already_redeemed':
    case 'already_used':
      return 'already';
    default:
      return 'error';
  }
}

/** True when the credit ends in the future but within 24 hours. */
export function isExpiringSoon(expiresAt: number | null, now: number): boolean {
  if (expiresAt === null) return false;
  const left = expiresAt - now;
  return left > 0 && left <= CREDIT_EXPIRING_SOON_MS;
}

/** The credit that ends first among credits that are left and have not ended. Null when none. */
export function nearestExpiringCredit(credits: PoolResetCredit[], now: number): PoolResetCredit | null {
  let best: PoolResetCredit | null = null;
  for (const credit of credits) {
    if (credit.remaining <= 0 || credit.expires_at === null || credit.expires_at <= now) continue;
    if (!best || credit.expires_at < (best.expires_at as number)) best = credit;
  }
  return best;
}

/** "10-24 08:30" in local time. */
export function formatDateTime(ms: number, fmt: TimeFormatOptions = {}): string {
  return new Intl.DateTimeFormat(fmt.locale, {
    timeZone: fmt.timeZone,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(ms);
}

export interface CreditExpiryView {
  /** Absolute end time in local time. Null when the provider gave no time. */
  at: string | null;
  /** Time left. Null when there is no time or the credit has ended. */
  remaining: string | null;
  expired: boolean;
  /** Ends within 24 hours. */
  soon: boolean;
}

export function describeCreditExpiry(
  expiresAt: number | null,
  now: number,
  fmt: TimeFormatOptions = {},
): CreditExpiryView {
  if (expiresAt === null) return { at: null, remaining: null, expired: false, soon: false };
  const expired = expiresAt <= now;
  return {
    at: formatDateTime(expiresAt, fmt),
    remaining: expired ? null : formatRemaining(expiresAt, now),
    expired,
    soon: isExpiringSoon(expiresAt, now),
  };
}
