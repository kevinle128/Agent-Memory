/**
 * How full a Subscription Account is: the highest used percentage over the Quota Windows that
 * apply to a model. The proxy picks accounts with it, and Memory Core picks the account of a new
 * Device Binding with it, so both rank accounts the same way.
 *
 * MemoryProxy imports this file; MemoryCore keeps the same file in
 * src/subscription-pool/pool-usage.ts (its npm package cannot hold ../shared, and a test keeps
 * the two equal). It has no dependency, because it is copied as it is.
 */

export interface UsageWindow {
  /** Model the window applies to. Null or absent means the window is shared by all models. */
  model_scope?: string | null;
  used_pct: number;
  /** Reset time of the window (epoch ms). Null when the provider did not tell it. */
  resets_at: number | null;
  /** Model ids that this window stops when it is full (AntiGravity). When set, they replace `model_scope`. */
  shared_models?: string[];
}

/**
 * True when the window limits a request for `model`: a shared window, the model's own, or a group
 * that covers it. A group lists only the models this account reported, so a model it does not list
 * (offered by another account, released after the last sweep, or filtered out) still falls under
 * the AntiGravity rule: an id with `gemini` belongs to the Gemini group, any other id to `3p`.
 */
export function windowAppliesToModel(window: Pick<UsageWindow, "model_scope" | "shared_models">, model: string): boolean {
  if (window.shared_models) {
    if (!model) return false;
    if (window.shared_models.includes(model)) return true;
    const scope = (window.model_scope ?? "").toLowerCase();
    if (scope.includes("gemini") || scope === "3p") {
      return model.toLowerCase().includes("gemini") === scope.includes("gemini");
    }
    return false;
  }
  return !window.model_scope || window.model_scope === model;
}

/** A window whose reset time has passed counts as reset, whatever percentage was stored. */
export function windowUsage(window: UsageWindow, now: number): number {
  if (window.resets_at !== null && window.resets_at <= now) return 0;
  return window.used_pct;
}

/** Windows that limit a request for `requestedModel`: the shared ones and the model's own. */
export function applicableWindows<W extends UsageWindow>(account: { usage: { windows: W[] } }, requestedModel: string): W[] {
  return account.usage.windows.filter((window) => windowAppliesToModel(window, requestedModel));
}

/** Highest usage over the windows that apply to the request. 0 when the account has no window. */
export function accountUsagePct(account: { usage: { windows: UsageWindow[] } }, now: number, requestedModel: string): number {
  let max = 0;
  for (const window of applicableWindows(account, requestedModel)) max = Math.max(max, windowUsage(window, now));
  return max;
}
