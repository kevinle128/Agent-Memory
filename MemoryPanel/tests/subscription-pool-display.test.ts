import { describe, expect, it } from 'vitest';
import {
  USAGE_FAIL_LIMIT,
  describeThresholds,
  isValidThreshold,
  isValidUserLimit,
  hasUserLimit,
  isServiceOnly,
  serviceOnlyBadge,
  userLimitCaption,
  userLimitMark,
  type UserLimitLike,
  poolPermissions,
  onlyMeBox,
  isOnlyMeAccount,
  onlyMeBadge,
  planBadge,
  canManageAccount,
  POOL_SOURCE_NAMES,
  addAccountKeyPrefix,
  supportsResetCredits,
  CREDIT_EXPIRING_SOON_MS,
  accountState,
  classifyRedeemOutcome,
  describeCreditExpiry,
  isExpiringSoon,
  nearestExpiringCredit,
  type PoolResetCredit,
  describeWindow,
  effectiveWindow,
  groupBuckets,
  groupWindows,
  quotaGroupColumns,
  remainingPct,
  windowColumns,
  meterLevel,
  oauthCompleteInput,
  parsePoolErrorCode,
  thresholdMark,
  usageCheckFailing,
  type PoolAccountLike,
  type PoolWindow,
} from '../web/src/lib/subscription-pool-display';

// 2026-10-19 11:30:00 in Asia/Saigon (UTC+7) = 04:30:00 UTC
const NOW = Date.UTC(2026, 9, 19, 4, 30, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FMT = { timeZone: 'Asia/Saigon', locale: 'en-US' };

function win(over: Partial<PoolWindow> = {}): PoolWindow {
  return {
    name: 'primary_window',
    model_scope: null,
    used_pct: 40,
    resets_at: NOW + HOUR,
    observed_at: NOW - MIN,
    source: 'usage_api',
    ...over,
  };
}

function account(over: Partial<PoolAccountLike> = {}): PoolAccountLike {
  return {
    enabled: true,
    status: 'active',
    exhausted_until: null,
    usage_fail_count: 0,
    usage: { windows: [win(), win({ name: 'secondary_window', used_pct: 20 })] },
    ...over,
  };
}

describe('effectiveWindow', () => {
  it('returns the stored percent while the window has not reset', () => {
    expect(effectiveWindow(win({ used_pct: 42 }), NOW)).toEqual({ pct: 42, reset: false });
  });

  it('shows 0 percent and reset when resets_at has passed', () => {
    expect(effectiveWindow(win({ used_pct: 97, resets_at: NOW - 1 }), NOW)).toEqual({ pct: 0, reset: true });
  });

  it('treats resets_at equal to now as reset', () => {
    expect(effectiveWindow(win({ used_pct: 97, resets_at: NOW }), NOW)).toEqual({ pct: 0, reset: true });
  });

  it('keeps the stored percent when the reset time is unknown', () => {
    expect(effectiveWindow(win({ used_pct: 55, resets_at: null }), NOW)).toEqual({ pct: 55, reset: false });
  });

  it('clamps out-of-range percents to 0-100', () => {
    expect(effectiveWindow(win({ used_pct: 130 }), NOW).pct).toBe(100);
    expect(effectiveWindow(win({ used_pct: -5 }), NOW).pct).toBe(0);
    expect(effectiveWindow(win({ used_pct: Number.NaN }), NOW).pct).toBe(0);
  });
});

describe('accountState', () => {
  const base = { now: NOW, threshold: 95, poolEnabled: true };

  it('is active below the threshold', () => {
    expect(accountState(account(), base)).toBe('active');
  });

  it('is ready_pool_off for an active account when the pool is off', () => {
    expect(accountState(account(), { ...base, poolEnabled: false })).toBe('ready_pool_off');
  });

  it('is near_limit when a shared window is at or above the threshold', () => {
    const a = account({ usage: { windows: [win({ used_pct: 95 })] } });
    expect(accountState(a, base)).toBe('near_limit');
    expect(accountState(a, { ...base, poolEnabled: false })).toBe('near_limit');
  });

  it.each(['primary_window', 'secondary_window', 'five_hour', 'seven_day'])('shows exhausted for a full %s even before the backend status changes', (name) => {
    const a = account({ usage: { windows: [win({ name, used_pct: 100 })] } });
    expect(accountState(a, base)).toBe('exhausted');
    expect(accountState(a, { ...base, poolEnabled: false })).toBe('exhausted');
  });

  it('shows near_limit at 99 percent and active after a full window resets', () => {
    expect(accountState(account({ usage: { windows: [win({ used_pct: 99 })] } }), base)).toBe('near_limit');
    expect(accountState(account({ usage: { windows: [win({ used_pct: 100, resets_at: NOW })] } }), base)).toBe('active');
  });

  it('keeps disabled and auth_error above a full window', () => {
    const usage = { windows: [win({ used_pct: 100 })] };
    expect(accountState(account({ usage, enabled: false }), base)).toBe('disabled');
    expect(accountState(account({ usage, status: 'auth_error' }), base)).toBe('auth_error');
  });

  it('ignores a window that has already reset when checking the threshold', () => {
    const a = account({ usage: { windows: [win({ used_pct: 99, resets_at: NOW - HOUR })] } });
    expect(accountState(a, base)).toBe('active');
  });

  it('ignores per-model windows for near_limit', () => {
    const a = account({ usage: { windows: [win({ name: 'opus_weekly', model_scope: 'opus', used_pct: 100 })] } });
    expect(accountState(a, base)).toBe('active');
  });

  it('is exhausted while exhausted_until is in the future', () => {
    const a = account({ status: 'exhausted', exhausted_until: NOW + HOUR });
    expect(accountState(a, base)).toBe('exhausted');
  });

  it('is exhausted when the status is exhausted and no release time is known', () => {
    expect(accountState(account({ status: 'exhausted', exhausted_until: null }), base)).toBe('exhausted');
  });

  it('is usable again once exhausted_until has passed even if the status is stale', () => {
    const a = account({ status: 'exhausted', exhausted_until: NOW - 1 });
    expect(accountState(a, base)).toBe('active');
  });

  it('is auth_error for a rejected login and plan_error for a missing plan', () => {
    expect(accountState(account({ status: 'auth_error' }), base)).toBe('auth_error');
    expect(accountState(account({ status: 'plan_error' }), base)).toBe('plan_error');
    expect(accountState(account({ status: 'plan_error', enabled: false }), base)).toBe('disabled');
  });

  it('is disabled when the admin switch is off or the status is disabled', () => {
    expect(accountState(account({ enabled: false }), base)).toBe('disabled');
    expect(accountState(account({ status: 'disabled' }), base)).toBe('disabled');
  });

  it('ranks disabled above auth_error above exhausted above near_limit', () => {
    const windows = [win({ used_pct: 99 })];
    const exhausted = { status: 'exhausted' as const, exhausted_until: NOW + HOUR, usage: { windows } };
    expect(accountState(account({ ...exhausted, status: 'auth_error' }), base)).toBe('auth_error');
    expect(accountState(account({ ...exhausted, enabled: false, status: 'auth_error' }), base)).toBe('disabled');
    expect(accountState(account(exhausted), base)).toBe('exhausted');
  });
});

describe('usageCheckFailing', () => {
  it('turns on at the failure limit', () => {
    expect(USAGE_FAIL_LIMIT).toBe(3);
    expect(usageCheckFailing({ usage_fail_count: 2 })).toBe(false);
    expect(usageCheckFailing({ usage_fail_count: 3 })).toBe(true);
    expect(usageCheckFailing({ usage_fail_count: 9 })).toBe(true);
  });
});

describe('meterLevel and thresholdMark', () => {
  it('maps percent to ok / warn / full', () => {
    expect(meterLevel(42, 95)).toBe('ok');
    expect(meterLevel(61, 95)).toBe('ok');
    expect(meterLevel(77, 95)).toBe('warn');
    expect(meterLevel(96, 95)).toBe('warn');
    expect(meterLevel(100, 95)).toBe('full');
  });

  it('starts warning at the threshold when the threshold is low', () => {
    expect(meterLevel(55, 50)).toBe('warn');
    expect(meterLevel(49, 50)).toBe('ok');
  });

  it('places the threshold mark within the bar', () => {
    expect(thresholdMark(95)).toBe(95);
    expect(thresholdMark(120)).toBe(100);
    expect(thresholdMark(-3)).toBe(0);
  });
});

describe('groupWindows', () => {
  it('splits shared primary and secondary windows from per-model rows', () => {
    const opus = win({ name: 'opus_weekly', model_scope: 'opus' });
    const secondary = win({ name: 'secondary_window' });
    const primary = win({ name: 'primary_window' });
    const g = groupWindows([opus, secondary, primary]);
    expect(g.primary).toBe(primary);
    expect(g.secondary).toBe(secondary);
    expect(g.extra).toEqual([opus]);
  });

  it('keeps unknown shared windows as extra rows', () => {
    const odd = win({ name: 'monthly' });
    expect(groupWindows([odd]).extra).toEqual([odd]);
  });

  it('returns empty slots when there are no windows', () => {
    expect(groupWindows([])).toEqual({ primary: null, secondary: null, extra: [] });
  });
});

describe('windowColumns', () => {
  it('hides the 5-hour and per-model columns when no account has those windows', () => {
    const weeklyOnly = { usage: { windows: [win({ name: 'secondary_window' })] } };
    expect(windowColumns([weeklyOnly])).toEqual({ primary: false, models: false });
  });

  it('shows a column as soon as one account has such a window', () => {
    const weeklyOnly = { usage: { windows: [win({ name: 'secondary_window' })] } };
    const full = { usage: { windows: [win({ name: 'five_hour' }), win({ name: 'weekly_scoped', model_scope: 'opus' })] } };
    expect(windowColumns([weeklyOnly, full])).toEqual({ primary: true, models: true });
  });
});

describe('describeWindow', () => {
  it('formats a same-day reset as a clock time with the time left (Asia/Saigon)', () => {
    // 11:30 now, reset in 3h40m = 15:10
    const d = describeWindow(win({ used_pct: 42, resets_at: NOW + 3 * HOUR + 40 * MIN }), NOW, 95, FMT);
    expect(d).toMatchObject({ pct: 42, level: 'ok', reset: false, resetAt: '15:10', remaining: '3h 40m' });
  });

  it('adds the weekday for a reset on another day', () => {
    // 2026-10-19 is a Monday; +2d 21h -> Thursday 08:30
    const d = describeWindow(win({ used_pct: 61, resets_at: NOW + 2 * DAY + 21 * HOUR }), NOW, 95, FMT);
    expect(d.resetAt).toBe('Thu 08:30');
    expect(d.remaining).toBe('2d 21h');
  });

  it('uses minutes only under one hour', () => {
    const d = describeWindow(win({ resets_at: NOW + 36 * MIN }), NOW, 95, FMT);
    expect(d.remaining).toBe('36m');
  });

  it('drops the hour part when it is zero', () => {
    const d = describeWindow(win({ resets_at: NOW + 2 * DAY }), NOW, 95, FMT);
    expect(d.remaining).toBe('2d');
  });

  it('shows 0 percent and the reset flag after the reset time', () => {
    const d = describeWindow(win({ used_pct: 99, resets_at: NOW - HOUR }), NOW, 95, FMT);
    expect(d).toMatchObject({ pct: 0, level: 'ok', reset: true, resetAt: null, remaining: null });
  });

  it('has no reset text when the provider gave no reset time', () => {
    const d = describeWindow(win({ resets_at: null }), NOW, 95, FMT);
    expect(d).toMatchObject({ reset: false, resetAt: null, remaining: null });
  });
});

describe('parsePoolErrorCode', () => {
  it('reads the leading code of a Core error message', () => {
    expect(parsePoolErrorCode('POOL_NOT_ENABLED: pool group does not exist')).toBe('POOL_NOT_ENABLED');
    expect(parsePoolErrorCode('account_not_found: nope')).toBe('account_not_found');
  });

  it('returns null when the message has no code prefix', () => {
    expect(parsePoolErrorCode('Request failed')).toBeNull();
    expect(parsePoolErrorCode(undefined)).toBeNull();
  });
});

describe('oauthCompleteInput', () => {
  it('sends a pasted URL as redirect_url', () => {
    const url = 'http://localhost:1455/auth/callback?code=abc&state=xyz';
    expect(oauthCompleteInput(`  ${url}\n`)).toEqual({ redirect_url: url });
  });

  it('sends anything else as code', () => {
    expect(oauthCompleteInput(' abc123 ')).toEqual({ code: 'abc123' });
  });

  it('returns null for empty input', () => {
    expect(oauthCompleteInput('   ')).toBeNull();
  });
});

describe('reset credits', () => {
  const credit = (over: Partial<PoolResetCredit>): PoolResetCredit => ({
    id: 'c',
    label: null,
    remaining: 1,
    total: null,
    expires_at: null,
    usable_now: null,
    unavailable_reason: null,
    ...over,
  });

  it.each([
    ['reset', 'success'],
    ['nothing_to_reset', 'info'],
    ['not_limited', 'info'],
    ['already_redeemed', 'already'],
    ['already_used', 'already'],
    ['cooldown', 'error'],
    ['', 'error'],
  ])('classifies outcome %s as %s', (outcome, kind) => {
    expect(classifyRedeemOutcome(outcome)).toBe(kind);
  });

  it('flags a credit that ends within 24 hours only', () => {
    expect(isExpiringSoon(NOW + HOUR, NOW)).toBe(true);
    expect(isExpiringSoon(NOW + CREDIT_EXPIRING_SOON_MS, NOW)).toBe(true);
    expect(isExpiringSoon(NOW + CREDIT_EXPIRING_SOON_MS + 1, NOW)).toBe(false);
    expect(isExpiringSoon(NOW - 1, NOW)).toBe(false);
    expect(isExpiringSoon(null, NOW)).toBe(false);
  });

  it('picks the nearest end among credits that are left and not ended', () => {
    const credits = [
      credit({ id: 'ended', expires_at: NOW - HOUR }),
      credit({ id: 'spent', remaining: 0, expires_at: NOW + HOUR }),
      credit({ id: 'none', expires_at: null }),
      credit({ id: 'late', expires_at: NOW + 5 * HOUR }),
      credit({ id: 'soon', expires_at: NOW + 2 * HOUR }),
    ];
    expect(nearestExpiringCredit(credits, NOW)?.id).toBe('soon');
    expect(nearestExpiringCredit([credit({ expires_at: null })], NOW)).toBeNull();
    expect(nearestExpiringCredit([], NOW)).toBeNull();
  });

  it('describes the expiry of a credit', () => {
    const fmt = { timeZone: 'Asia/Saigon', locale: 'en-US' };
    const view = describeCreditExpiry(NOW + 3 * HOUR + 40 * MIN, NOW, fmt);
    expect(view).toEqual({ at: '10/19, 15:10', remaining: '3h 40m', expired: false, soon: true });
    expect(describeCreditExpiry(NOW - MIN, NOW, fmt)).toMatchObject({ expired: true, remaining: null, soon: false });
    expect(describeCreditExpiry(null, NOW, fmt)).toEqual({ at: null, remaining: null, expired: false, soon: false });
  });
});

describe('antigravity provider', () => {
  it('has no reset credits, unlike claude and codex', () => {
    expect(supportsResetCredits('antigravity')).toBe(false);
    expect(supportsResetCredits('claude')).toBe(true);
    expect(supportsResetCredits('codex')).toBe(true);
  });

  it('gives each provider its own add-account copy prefix', () => {
    expect(addAccountKeyPrefix('claude')).toBe('subscriptionPool.add.claude');
    expect(addAccountKeyPrefix('antigravity')).toBe('subscriptionPool.add.antigravity');
    expect(addAccountKeyPrefix('codex')).toBe('subscriptionPool.add');
  });

  it('sends the pasted localhost:51121 callback URL as redirect_url', () => {
    const url = 'http://localhost:51121/oauth-callback?code=abc&state=xyz';
    expect(oauthCompleteInput(url)).toEqual({ redirect_url: url });
  });

  it('groups per-model windows into extra rows when no shared window exists', () => {
    const window = { name: 'quota', model_scope: 'claude-opus-5-5', used_pct: 10, resets_at: null, observed_at: 0, source: 'usage_api' };
    expect(groupWindows([window])).toEqual({ primary: null, secondary: null, extra: [window] });
  });
});

describe('team pool permissions', () => {
  it('a team admin can edit, a member only views, a global admin can edit any team', () => {
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'admin' }).canManage).toBe(true);
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'member' }).canManage).toBe(false);
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'reviewer' }).canManage).toBe(false);
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: null }).canManage).toBe(false);
    expect(poolPermissions({ isGlobalAdmin: true, teamRole: null }).canManage).toBe(true);
    expect(poolPermissions({ isGlobalAdmin: true, teamRole: 'member' }).canManage).toBe(true);
  });

  it('a team admin edits an account threshold; the start threshold control is for a global admin only', () => {
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'admin' })).toEqual({ canManage: true, canAddAccount: true, canSetStartThreshold: false });
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'member' })).toEqual({ canManage: false, canAddAccount: true, canSetStartThreshold: false });
    expect(poolPermissions({ isGlobalAdmin: true, teamRole: null })).toEqual({ canManage: true, canAddAccount: true, canSetStartThreshold: true });
  });
});

describe('account thresholds', () => {
  it('shows the threshold of each account', () => {
    expect(describeThresholds([])).toBeNull();
    expect(describeThresholds([{ threshold_pct: 95 }])).toBe('95%');
    expect(describeThresholds([{ threshold_pct: 95 }, { threshold_pct: 95 }])).toBe('95%');
    expect(describeThresholds([{ threshold_pct: 80 }, { threshold_pct: 95 }, { threshold_pct: 60 }])).toBe('60-95%');
  });

  it('judges each account by its own threshold', () => {
    const row = account({ usage: { windows: [win({ used_pct: 85 })] } });
    expect(accountState(row, { now: NOW, threshold: 80, poolEnabled: true })).toBe('near_limit');
    expect(accountState(row, { now: NOW, threshold: 95, poolEnabled: true })).toBe('active');
  });

  it('accepts whole numbers from 50 to 100 only', () => {
    expect([49, 50, 75, 100, 101, 80.5, Number.NaN].map(isValidThreshold)).toEqual([false, true, true, true, false, false, false]);
  });

  it('keeps the three fixed pool source names', () => {
    expect([...POOL_SOURCE_NAMES]).toEqual(['sub-claude', 'sub-openai', 'sub-antigravity']);
  });
});

describe('quota groups (AntiGravity)', () => {
  const bucket = (name: string, scope: string, label: string, used = 10) =>
    win({ name, model_scope: scope, group_label: label, used_pct: used });
  const account = {
    usage: { windows: [
      bucket('5h', 'gemini', 'Gemini Models'), bucket('weekly', 'gemini', 'Gemini Models'),
      bucket('weekly', '3p', 'Claude and GPT models'), bucket('5h', '3p', 'Claude and GPT models'),
    ] },
  };

  it('makes one column per group, named by the provider data, in order of appearance', () => {
    expect(quotaGroupColumns([account])).toEqual([
      { key: 'gemini', label: 'Gemini Models' },
      { key: '3p', label: 'Claude and GPT models' },
    ]);
  });

  it('ignores per-model windows that have no group label', () => {
    expect(quotaGroupColumns([{ usage: { windows: [win({ name: 'quota', model_scope: 'gemini-4-argon-high' })] } }])).toEqual([]);
  });

  it('lists the weekly bucket of a group before its 5h bucket', () => {
    expect(groupBuckets(account.usage.windows, 'gemini').map((w) => w.name)).toEqual(['weekly', '5h']);
    expect(groupBuckets(account.usage.windows, 'none')).toEqual([]);
  });

  it('keeps group windows out of the shared primary and weekly slots', () => {
    const g = groupWindows(account.usage.windows);
    expect(g.primary).toBeNull();
    expect(g.secondary).toBeNull();
    expect(g.extra).toHaveLength(4);
  });

  it('converts used percent to percent left', () => {
    expect(remainingPct(7.02)).toBe(93);
    expect(remainingPct(100)).toBe(0);
    expect(remainingPct(120)).toBe(0);
  });
});

describe('"Only me" accounts', () => {
  it('lets every member who can view the pool add an account', () => {
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'member' }).canAddAccount).toBe(true);
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'reviewer' }).canAddAccount).toBe(true);
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'admin' }).canAddAccount).toBe(true);
    expect(poolPermissions({ isGlobalAdmin: true, teamRole: null }).canAddAccount).toBe(true);
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: null }).canAddAccount).toBe(false);
  });

  it('ticks and locks the box for a plain member, and leaves it off and free for a manager', () => {
    expect(onlyMeBox(false)).toEqual({ checked: true, locked: true });
    expect(onlyMeBox(true)).toEqual({ checked: false, locked: false });
  });

  it('marks an account with an owner as "Only me"', () => {
    expect(isOnlyMeAccount({ owner_user_id: 'usr-1' })).toBe(true);
    expect(isOnlyMeAccount({ owner_user_id: null })).toBe(false);
    expect(isOnlyMeAccount({})).toBe(false);
  });

  it('shows "Only me" on the own account and the owner name on the account of another user', () => {
    expect(onlyMeBadge({ owner_user_id: 'usr-1', owner_name: 'kevin' }, 'usr-1')).toEqual({ kind: 'me' });
    expect(onlyMeBadge({ owner_user_id: 'usr-9', owner_name: 'minh.nguyen' }, 'usr-1')).toEqual({ kind: 'other', name: 'minh.nguyen' });
    expect(onlyMeBadge({ owner_user_id: 'usr-9', owner_name: null }, 'usr-1')).toEqual({ kind: 'other', name: 'usr-9' });
    expect(onlyMeBadge({ owner_user_id: null, owner_name: null }, 'usr-1')).toBeNull();
  });

  it('lets a non-manager manage only the account that the user owns', () => {
    expect(canManageAccount({ owner_user_id: 'usr-1' }, false, 'usr-1')).toBe(true);
    expect(canManageAccount({ owner_user_id: 'usr-9' }, false, 'usr-1')).toBe(false);
    expect(canManageAccount({ owner_user_id: null }, false, 'usr-1')).toBe(false);
  });

  it('lets a System Admin manage the owned account of another user', () => {
    expect(canManageAccount({ owner_user_id: 'usr-9' }, true, 'usr-1')).toBe(true);
    expect(canManageAccount({ owner_user_id: null }, true, 'usr-1')).toBe(true);
  });
});

describe('user limit', () => {
  it('accepts a whole number from 50 to 100 only', () => {
    expect(isValidUserLimit(50)).toBe(true);
    expect(isValidUserLimit(100)).toBe(true);
    expect(isValidUserLimit(49)).toBe(false);
    expect(isValidUserLimit(101)).toBe(false);
    expect(isValidUserLimit(80.5)).toBe(false);
    expect(isValidUserLimit(Number.NaN)).toBe(false);
  });

  const weekly = win({ name: 'seven_day', used_pct: 84, resets_at: NOW + 2 * DAY });
  function limited(over: Partial<UserLimitLike> = {}): UserLimitLike {
    return {
      provider: 'claude',
      owner_user_id: null,
      user_limit_pct: 80,
      user_usage_pct: 52,
      user_limit_reached: false,
      usage: { windows: [weekly] },
      ...over,
    };
  }

  it('has no user limit on an "Only me" account', () => {
    expect(hasUserLimit({ owner_user_id: 'usr-1' })).toBe(false);
    expect(hasUserLimit({ owner_user_id: null })).toBe(true);
    expect(userLimitCaption(limited({ owner_user_id: 'usr-1' }))).toBeNull();
    expect(userLimitMark(limited({ owner_user_id: 'usr-1' }))).toBeNull();
    expect(isServiceOnly(limited({ owner_user_id: 'usr-1', user_limit_reached: true }))).toBe(false);
  });

  it('puts the mark on the weekly bar only for a limit below 100 and not for AntiGravity', () => {
    expect(userLimitMark(limited())).toBe(80);
    expect(userLimitMark(limited({ user_limit_pct: 100 }))).toBeNull();
    expect(userLimitMark(limited({ provider: 'antigravity' }))).toBeNull();
  });

  it('describes the note under the input', () => {
    expect(userLimitCaption(limited({ user_limit_pct: 100, user_usage_pct: 17 }))).toEqual({ kind: 'default' });
    expect(userLimitCaption(limited())).toEqual({ kind: 'usage', used: 52, limit: 80 });
    expect(userLimitCaption(limited({ user_usage_pct: null }))).toBeNull();
    expect(userLimitCaption(limited({ user_limit_pct: 100, user_usage_pct: null }))).toEqual({ kind: 'default' });
    expect(userLimitCaption(limited({ provider: 'antigravity', user_limit_pct: 100 }))).toEqual({ kind: 'gemini' });
    expect(userLimitCaption(limited({ user_limit_reached: true }))).toEqual({ kind: 'reached', kept: 20 });
  });

  it('shows "Service only" while the account is otherwise usable, with the weekly reset', () => {
    const reached = limited({ user_limit_reached: true });
    expect(serviceOnlyBadge(reached, 'active', NOW)).toEqual({ limit: 80, resetsAt: NOW + 2 * DAY });
    expect(serviceOnlyBadge(reached, 'ready_pool_off', NOW)).not.toBeNull();
    expect(serviceOnlyBadge(reached, 'near_limit', NOW)).not.toBeNull();
    expect(serviceOnlyBadge(reached, 'exhausted', NOW)).toBeNull();
    expect(serviceOnlyBadge(reached, 'auth_error', NOW)).toBeNull();
    expect(serviceOnlyBadge(reached, 'disabled', NOW)).toBeNull();
    expect(serviceOnlyBadge(limited(), 'active', NOW)).toBeNull();
  });

  it('gives no reset time when the weekly window is missing or has reset', () => {
    const noWeekly = limited({ user_limit_reached: true, usage: { windows: [] } });
    expect(serviceOnlyBadge(noWeekly, 'active', NOW)?.resetsAt).toBeNull();
    const past = limited({ user_limit_reached: true, usage: { windows: [{ ...weekly, resets_at: NOW - MIN }] } });
    expect(serviceOnlyBadge(past, 'active', NOW)?.resetsAt).toBeNull();
  });

  it('keeps a service member from adding an account', () => {
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'service' })).toMatchObject({ canAddAccount: false, canManage: false });
    expect(poolPermissions({ isGlobalAdmin: true, teamRole: 'service' }).canAddAccount).toBe(false);
    expect(poolPermissions({ isGlobalAdmin: false, teamRole: 'member' }).canAddAccount).toBe(true);
    expect(poolPermissions({ isGlobalAdmin: true, teamRole: null }).canAddAccount).toBe(true);
  });
});

describe('planBadge', () => {
  it('maps the Claude plan and rate limit tier', () => {
    expect(planBadge('claude', { type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' })).toEqual({ label: 'Max 20x', tone: 'max' });
    expect(planBadge('claude', { type: 'claude_max', rate_limit_tier: 'default_claude_max_5x' })).toEqual({ label: 'Max 5x', tone: 'max' });
    expect(planBadge('claude', { type: 'claude_pro', rate_limit_tier: 'default_claude_ai' })).toEqual({ label: 'Pro', tone: 'pro' });
  });

  it('gives no badge for an unknown Claude plan, a Max plan with an unknown tier, or no plan', () => {
    expect(planBadge('claude', { type: 'claude_max', rate_limit_tier: 'default_claude_max' })).toBeNull();
    expect(planBadge('claude', { type: 'claude_team', rate_limit_tier: null })).toBeNull();
    expect(planBadge('claude', null)).toBeNull();
    expect(planBadge('claude', undefined)).toBeNull();
    expect(planBadge('claude', { type: null, rate_limit_tier: null })).toBeNull();
  });

  it('maps the Antigravity tier', () => {
    expect(planBadge('antigravity', { type: 'g1-ultra-tier', rate_limit_tier: null })).toEqual({ label: 'Ultra', tone: 'ultra' });
    expect(planBadge('antigravity', { type: 'Ultra', rate_limit_tier: null })).toEqual({ label: 'Ultra', tone: 'ultra' });
    expect(planBadge('antigravity', { type: 'g1-pro-tier', rate_limit_tier: null })).toEqual({ label: 'Pro', tone: 'pro' });
    expect(planBadge('antigravity', { type: 'free-tier', rate_limit_tier: null })).toBeNull();
  });

  it('maps the Codex plan, and names any other plan in the Plus color', () => {
    expect(planBadge('codex', { type: 'plus', rate_limit_tier: null })).toEqual({ label: 'Plus', tone: 'plus' });
    expect(planBadge('codex', { type: 'pro', rate_limit_tier: null })).toEqual({ label: 'Pro', tone: 'pro' });
    expect(planBadge('codex', { type: 'team', rate_limit_tier: null })).toEqual({ label: 'Team', tone: 'plus' });
    expect(planBadge('codex', { type: 'enterprise_plus', rate_limit_tier: null })).toEqual({ label: 'Enterprise Plus', tone: 'plus' });
    expect(planBadge('codex', { type: null, rate_limit_tier: null })).toBeNull();
    expect(planBadge('codex', null)).toBeNull();
  });
});
