/**
 * The weekly usage that the User limit of a Subscription Account is measured on.
 *
 * Only the weekly window counts, because the User limit keeps a share of the weekly quota for service
 * members. The windows used are:
 * - Claude: the shared `seven_day` window. Per-model weekly windows (for example `seven_day_opus`) do not count.
 * - Codex: the `secondary_window` (the weekly one). The primary 5-hour window does not count.
 * - Antigravity: the highest usage of the Gemini windows (the per-model `quota` window of a Gemini model
 *   and the `weekly` bucket of the Gemini group). Third-party models and the 5-hour bucket do not count.
 *
 * A window whose reset time has passed counts as 0, like in `pool-usage.ts`.
 */

import { windowUsage, type UsageWindow } from "./pool-usage.js";

export type WeeklyWindow = UsageWindow & { name?: string };

export interface WeeklyUsageSource {
  /** The pool provider name: `claude`, `codex` or `antigravity`. */
  provider: string;
  usage: { windows: WeeklyWindow[] };
}

const isGemini = (scope: string | null | undefined): boolean => (scope ?? "").toLowerCase().includes("gemini");

/** True when the window is one of the weekly windows the User limit is measured on. */
function countsForUserLimit(provider: string, window: WeeklyWindow): boolean {
  switch (provider) {
    case "claude":
      return window.name === "seven_day" && !window.model_scope;
    case "codex":
      return window.name === "secondary_window" && !window.model_scope;
    case "antigravity":
      return (window.name === "quota" || window.name === "weekly") && isGemini(window.model_scope);
    default:
      return false;
  }
}

/** The window with the highest weekly usage, or null when the account reports no weekly window. */
function busiestWeeklyWindow(account: WeeklyUsageSource, now: number): { window: WeeklyWindow; pct: number } | null {
  let best: { window: WeeklyWindow; pct: number } | null = null;
  for (const window of account.usage.windows) {
    if (!countsForUserLimit(account.provider, window)) continue;
    const pct = windowUsage(window, now);
    if (best === null || pct > best.pct) best = { window, pct };
  }
  return best;
}

/** Weekly usage in percent, or null when the account has no weekly window yet. */
export function weeklyUserUsagePct(account: WeeklyUsageSource, now: number): number | null {
  return busiestWeeklyWindow(account, now)?.pct ?? null;
}

/** When the busiest weekly window resets (epoch ms), or null when unknown or already past. */
export function weeklyUserResetAt(account: WeeklyUsageSource, now: number): number | null {
  const resetsAt = busiestWeeklyWindow(account, now)?.window.resets_at ?? null;
  return resetsAt !== null && resetsAt > now ? resetsAt : null;
}

/**
 * True when users (not service members) may not use the account any more. A limit of 100 never blocks:
 * at 100 % the account is Exhausted, and the Exhausted rule already stops everybody.
 */
export function userLimitReached(usagePct: number | null, limitPct: number): boolean {
  return limitPct < 100 && usagePct !== null && usagePct >= limitPct;
}
