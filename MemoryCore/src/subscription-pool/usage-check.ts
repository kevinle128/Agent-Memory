import { createHash } from "node:crypto";
import type { IMetadataStore } from "../metadata/store/interface.js";
import {
  SubscriptionAccountWriteConflictError,
  type SubscriptionAccountEntity,
  type SubscriptionAccountPlan,
  type SubscriptionQuotaWindow,
  type SubscriptionResetCredits,
  type UpdateSubscriptionAccountPatch,
} from "../metadata/types.js";
import { SubscriptionProviderError, type SubscriptionProviderAdapter } from "./providers/types.js";
import { mergeUsageWindows } from "./quota-merge.js";
import { sharedQuotaExhaustedUntil } from "./quota-exhaustion.js";
import { RELOGIN_NEEDED, withAccountLock } from "./token-refresher.js";

export const USAGE_CHECK_FAILED = "usage check failed";
/** Next check for a window at the threshold whose reset time is unknown or already past. */
export const RECHECK_MS = 15 * 60 * 1000;

/**
 * Written to `last_error` when the provider answers 401 to the stored access token. The provider refused
 * the token, so Core treats it as expired and lets one refresh decide. The marker names the refused token
 * by a short hash, so a later 401 can tell the same refusal seen twice from a refusal of the new token.
 */
export const TOKEN_REJECTED = "provider refused the access token";

/** First 12 hex characters of the SHA-256 of an access token. A hash only: the token never leaves the row. */
export function tokenTag(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest("hex").slice(0, 12);
}

export function rejectedMarker(accessToken: string): string {
  return `${TOKEN_REJECTED} ${tokenTag(accessToken)}`;
}

/** The tag of the refused token, or null when `lastError` is not a marker. */
export function rejectedTag(lastError: string | null | undefined): string | null {
  return lastError?.startsWith(`${TOKEN_REJECTED} `) ? lastError.slice(TOKEN_REJECTED.length + 1) : null;
}

/** True when a refresh left the refused access token in place: nothing can recover this account but a new login. */
export function refusedTokenKept(lastError: string | null | undefined, accessToken: string): boolean {
  const tag = rejectedTag(lastError);
  return tag !== null && tag === tokenTag(accessToken);
}

export interface UsageCheckResult {
  account: SubscriptionAccountEntity;
  failed: boolean;
  /**
   * A refresh stored a new token while this check ran and the provider refused the old one. The stored
   * token has not been checked yet, so the caller checks it once.
   */
  verifyStored?: boolean;
}

/** A window that is still at the limit after its reset time is checked again in 15 minutes. */
function withNextCheck(windows: SubscriptionQuotaWindow[], thresholdPct: number, now: number): SubscriptionQuotaWindow[] {
  return windows.map((window) => (
    window.used_pct >= thresholdPct && (window.resets_at === null || window.resets_at <= now)
      ? { ...window, resets_at: now + RECHECK_MS }
      : window
  ));
}

/**
 * Reads usage from the provider and stores it. A full shared window exhausts an active account
 * until all full shared windows reset. An exhausted account is released when no shared
 * window is full, even if usage is still above the new-session threshold.
 * When the provider call fails after the reset time, the account is
 * released by time.
 */
export async function checkAccountUsage(
  store: IMetadataStore,
  accountId: string,
  adapter: SubscriptionProviderAdapter,
  thresholdPct: number,
  now = Date.now(),
): Promise<UsageCheckResult> {
  const before = await store.getSubscriptionAccount(accountId);
  if (!before) throw new SubscriptionAccountWriteConflictError("account_not_found", `subscription account not found: ${accountId}`);

  let reading: SubscriptionQuotaWindow[] | null = null;
  let resetCredits: SubscriptionResetCredits | null = null;
  let accountLabel: string | undefined;
  let planError: string | null | undefined;
  let plan: SubscriptionAccountPlan | undefined;
  let refused = false;
  try {
    const usage = await adapter.fetchUsage(before.access_token, before.provider_account_id, {
      projectId: before.project_id,
      accountId,
      previousWindows: before.usage.windows,
    });
    reading = withNextCheck(usage.windows, thresholdPct, now);
    resetCredits = usage.resetCredits;
    accountLabel = usage.accountLabel;
    planError = usage.planError;
    plan = usage.plan;
  } catch (error) {
    reading = null;
    refused = error instanceof SubscriptionProviderError && error.status === 401;
  }

  return withAccountLock(accountId, async () => {
    const current = await store.getSubscriptionAccount(accountId);
    if (!current) throw new SubscriptionAccountWriteConflictError("account_not_found", `subscription account not found: ${accountId}`);
    const exhausted = current.status === "exhausted" || current.exhausted_until !== null;

    const marker = rejectedTag(current.last_error);
    const sameToken = current.access_token === before.access_token;

    if (reading === null) {
      const patch: UpdateSubscriptionAccountPatch = { usage_fail_count: current.usage_fail_count + 1 };
      let releaseExhausted = true;
      let verifyStored: true | undefined;
      if (refused && (current.status === "active" || current.status === "exhausted")) {
        if (sameToken && (!current.refresh_token || (marker !== null && marker !== tokenTag(current.access_token)))) {
          // Nothing can refresh the token, or the token a refresh stored is refused too.
          patch.status = "auth_error";
          patch.last_error = RELOGIN_NEEDED;
          patch.exhausted_until = null;
          releaseExhausted = false;
        } else if (sameToken && marker === null) {
          // Expiring the token starts the one refresh through the normal refresh paths.
          patch.last_error = rejectedMarker(current.access_token);
          patch.token_expires_at = Date.now();
        } else if (!sameToken && marker === null) {
          // A refresh stored a new token while this call ran, so the old one is the refused one.
          patch.last_error = rejectedMarker(before.access_token);
          verifyStored = true;
          releaseExhausted = false;
        }
      } else if (marker === null && current.status !== "auth_error" && !(current.status === "plan_error" && current.last_error)) {
        patch.last_error = USAGE_CHECK_FAILED;
      }
      if (releaseExhausted && exhausted && (current.exhausted_until === null || current.exhausted_until <= now)) {
        patch.exhausted_until = null;
        if (current.status === "exhausted") patch.status = "active";
      }
      return { account: await store.updateSubscriptionAccount(accountId, patch), failed: true, ...(verifyStored && { verifyStored }) };
    }

    // Drop expired windows and old synthetic 429 windows absent from this provider reading.
    // A newer 429 arriving while the check was in flight must still be retained.
    // An older usage API row absent from this reading is dropped too: the usage API is the
    // authority for its own rows, so a window it no longer sends (or now sends under another
    // name) must not stay until its old reset time.
    // A provider may carry stored windows over from `before` when its own call fails. A newer check
    // may have removed such a window since then; it must not come back from this older snapshot.
    // Such a carried-over reading is a fallback, not the authority: usage API rows that a newer check
    // stored since `before` stay.
    const keyOf = (window: SubscriptionQuotaWindow) => `${window.name}\0${window.model_scope ?? ""}`;
    const snapshotOf = (window: SubscriptionQuotaWindow) => `${keyOf(window)}\0${window.observed_at}`;
    const carried = new Set(before.usage.windows.map(snapshotOf));
    const carriedOver = reading.some((window) => carried.has(snapshotOf(window)));
    const currentKeys = new Set(current.usage.windows.map(keyOf));
    reading = reading.filter((window) => !carried.has(snapshotOf(window)) || currentKeys.has(keyOf(window)));
    const fresh = new Set(reading.map(keyOf));
    const windows = mergeUsageWindows(current.usage.windows, reading).filter((window) => (
      fresh.has(keyOf(window))
      || (carriedOver && window.source === "usage_api" && !carried.has(snapshotOf(window))
        && (window.resets_at === null || window.resets_at > now))
      || (window.source !== "usage_api"
        && (window.source !== "429" || window.observed_at > now)
        && (window.resets_at === null || window.resets_at > now))
    ));
    const patch: UpdateSubscriptionAccountPatch = {
      account_label: accountLabel || undefined,
      plan,
      usage: { windows },
      // A check without a credit reading clears the old one, so the Panel never shows a stale count.
      reset_credits: resetCredits,
      usage_updated_at: now,
      usage_fail_count: 0,
      // Only a reading of a stored token other than the refused one clears the marker.
      last_error: current.last_error === USAGE_CHECK_FAILED || current.status === "plan_error"
        || (marker !== null && sameToken && marker !== tokenTag(current.access_token))
        ? null
        : undefined,
    };
    if (planError) {
      if (current.status !== "disabled" && current.status !== "auth_error") {
        patch.status = "plan_error";
        patch.exhausted_until = null;
        patch.last_error = planError;
      }
      return { account: await store.updateSubscriptionAccount(accountId, patch), failed: false };
    }
    const quotaExhaustedUntil = sharedQuotaExhaustedUntil(windows, now);
    if (quotaExhaustedUntil !== null && (current.status === "active" || current.status === "exhausted" || current.status === "plan_error")) {
      patch.status = "exhausted";
      patch.exhausted_until = quotaExhaustedUntil;
    } else if (exhausted || current.status === "plan_error") {
      patch.exhausted_until = null;
      if (current.status === "exhausted" || current.status === "plan_error") patch.status = "active";
    }
    return { account: await store.updateSubscriptionAccount(accountId, patch), failed: false };
  });
}
