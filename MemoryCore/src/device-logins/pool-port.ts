/**
 * What the device logins write to the pool. The metadata service does the writes, so they run under
 * the account lock and reach the scheduler and the proxy like any other pool change.
 */

import type { MetadataService } from "../metadata/service/metadata-service.js";
import type { SubscriptionQuotaReport } from "../metadata/subscription-pool/quota-report.js";
import type { SubscriptionQuotaWindow } from "../metadata/types.js";

export type StoreTokensResult = { ok: true } | { ok: false; reason: "account_not_found" | "login_changed" };

/** A usage check: `ok` with the quota windows the provider's usage reading left on the account, or not `ok` when the check failed. */
export type CheckUsageResult = { ok: true; account: { windows: SubscriptionQuotaWindow[] } } | { ok: false };

export interface PoolPort {
  /** Stores the token pair a Device got from a refresh. Refused when the stored pair is no longer `heldFingerprint`. */
  storeTokens(
    accountId: string,
    next: { accessToken: string; refreshToken: string; expiresAtMs: number },
    heldFingerprint: string,
  ): Promise<StoreTokensResult>;
  /** The provider refused the refresh token: the pool account needs a new login. */
  markNeedsLogin(accountId: string): Promise<void>;
  /** A quota report, the same call as the proxy makes. */
  reportQuota(accountId: string, report: SubscriptionQuotaReport): Promise<void>;
  /** Reads the account's usage from the provider (it joins a running check, never a finished one). A thrown error is the same as a failed check. */
  checkUsage(accountId: string): Promise<CheckUsageResult>;
  /** A device reports a 401 for the account: Core checks the stored token itself (throttled), and the check decides. */
  reportRefusal(accountId: string): Promise<void>;
  /** The provider answered normally before the reset time. */
  clearExhausted(accountId: string): Promise<void>;
}

export function poolPortOf(meta: Pick<MetadataService,
  "storeDeviceRefreshedTokens" | "markSubscriptionAccountNeedsLogin" | "reportSubscriptionAccount" | "clearSubscriptionAccountExhaustion" | "sharedSubscriptionUsageCheck" | "checkAfterReportedRefusal">): PoolPort {
  return {
    storeTokens: (accountId, next, heldFingerprint) => meta.storeDeviceRefreshedTokens(
      accountId,
      { access_token: next.accessToken, refresh_token: next.refreshToken, token_expires_at: next.expiresAtMs },
      heldFingerprint,
    ),
    markNeedsLogin: (accountId) => meta.markSubscriptionAccountNeedsLogin(accountId),
    reportQuota: async (accountId, report) => { await meta.reportSubscriptionAccount(accountId, report); },
    checkUsage: async (accountId) => {
      try {
        const result = await meta.sharedSubscriptionUsageCheck(accountId, { reuseFinished: false });
        return result.failed ? { ok: false } : { ok: true, account: { windows: result.account.usage.windows } };
      } catch {
        return { ok: false };
      }
    },
    reportRefusal: (accountId) => meta.checkAfterReportedRefusal(accountId),
    clearExhausted: (accountId) => meta.clearSubscriptionAccountExhaustion(accountId),
  };
}
