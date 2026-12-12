/**
 * api/subscription-pool.ts — Subscription Pool (meta/subscription-pool/*).
 *
 * Every pool belongs to one team. A call about a pool names the team with `team_id`; a call about an
 * account names the account, and Core finds the team from the account. A team member views the pool
 * and may add an "Only me" account; a team admin or a System Admin manages the shared accounts.
 * Core enforces these roles.
 * Account rows are the masked public view:
 * Core never returns login tokens, and this module has no field for them.
 */
import { metaPost } from './base';
import type { PoolSourceView } from './model-providers';
import type { PoolAccountStatus, PoolProvider, PoolResetCredits, PoolWindow } from '../subscription-pool-display';

export type { PoolProvider } from '../subscription-pool-display';

export interface SubscriptionAccount {
  account_id: string;
  group_id: string;
  provider: PoolProvider;
  display_name: string;
  /** E-mail and plan from the provider profile. */
  account_label: string;
  enabled: boolean;
  /** Stop new sessions on this account at this percent of either window (50-100). */
  threshold_pct: number;
  /** Weekly usage percent (50-100) above which only service members use the account. 100 means users may use it all. 100 for an "Only me" account. */
  user_limit_pct: number;
  /** Weekly usage that the user limit is measured on. Null when the provider gave none. */
  user_usage_pct: number | null;
  /** True when the weekly usage reached the user limit. Always false for an "Only me" account. */
  user_limit_reached: boolean;
  status: PoolAccountStatus;
  token_expires_at: number | null;
  provider_account_id: string;
  /** User id of the owner of an "Only me" account. Null for a shared account. Core lists an owned account to its owner and to a System Admin. */
  owner_user_id: string | null;
  /** Username of the owner. Null for a shared account. A System Admin also gets the owned accounts of other users. */
  owner_name: string | null;
  /** Google Cloud project of an AntiGravity account. Absent or null for other providers. */
  project_id?: string | null;
  usage: { windows: PoolWindow[] };
  usage_updated_at: number | null;
  /** Null until the first usage check reads the credits, or when the provider gives none. */
  reset_credits: PoolResetCredits | null;
  exhausted_until: number | null;
  usage_fail_count: number;
  refresh_fail_count: number;
  last_error: string | null;
  active_sessions: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface RedeemResetCreditResult {
  /** Provider outcome, for example "reset" or "nothing_to_reset". */
  outcome: string;
  reset_applied: boolean;
  message: string | null;
  account: SubscriptionAccount;
}

export interface SubscriptionPoolProviderStatus {
  provider: PoolProvider;
  /** True when the pool of the team is on. */
  enabled: boolean;
  /** Agent ids of the clients that use the pool of the team. */
  clients: string[];
  /** Null until the pool is turned on for the first time. */
  group_id: string | null;
  accounts: SubscriptionAccount[];
  summary: {
    total: number;
    available: number;
    active_sessions: number;
    earliest_reset: number | null;
  };
  /** Source part of the pool group. Null until the pool is turned on for the first time. */
  source: PoolSourceView | null;
}

export interface SubscriptionPoolStatus {
  team_id: string;
  /** Start value for new accounts. It does not change existing accounts. */
  default_threshold_pct: number;
  providers: SubscriptionPoolProviderStatus[];
}

export interface OAuthStart {
  state: string;
  authorize_url: string;
  /** Epoch ms. The login must finish before this time. */
  expires_at: number;
}

export const subscriptionPoolApi = {
  status: (teamId: string, provider?: PoolProvider) =>
    metaPost<SubscriptionPoolStatus>('subscription-pool/status', provider ? { team_id: teamId, provider } : { team_id: teamId }),

  enable: (teamId: string, provider: PoolProvider) =>
    metaPost<unknown>('subscription-pool/enable', { team_id: teamId, provider }),

  disable: (teamId: string, provider: PoolProvider) =>
    metaPost<unknown>('subscription-pool/disable', { team_id: teamId, provider }),

  /** Replaces the clients of the team pool. System Admin or team admin. */
  updateClients: (teamId: string, provider: PoolProvider, agents: string[]) =>
    metaPost<{ provider: PoolProvider; team_id: string; group_id: string | null; clients: string[] }>(
      'subscription-pool/clients/update',
      { team_id: teamId, provider, agents },
    ),

  /** Start value for new accounts. System Admin only. It does not change existing accounts. */
  updateThreshold: (thresholdPct: number) =>
    metaPost<unknown>('subscription-pool/settings/update', { threshold_pct: thresholdPct }),

  oauthStart: (teamId: string, provider: PoolProvider) =>
    metaPost<OAuthStart>('subscription-pool/account/oauth-start', { team_id: teamId, provider }),

  /** Give either `code` or `redirect_url`. A login of an existing provider account keeps its row and name. */
  oauthComplete: (teamId: string, input: {
    provider: PoolProvider;
    state: string;
    code?: string;
    redirect_url?: string;
    display_name?: string;
    /** Empty uses the start value. */
    threshold_pct?: number;
    /** Core forces true for a caller who is not a team admin or System Admin. */
    only_me?: boolean;
  }) =>
    metaPost<SubscriptionAccount & { created: boolean }>('subscription-pool/account/oauth-complete', {
      team_id: teamId,
      ...input,
    }),

  updateAccount: (input: {
    account_id: string;
    display_name?: string;
    enabled?: boolean;
    status?: 'active';
    threshold_pct?: number;
    /** Team admin or System Admin. Core refuses it on an "Only me" account (`invalid_user_limit` for a value outside 50-100). */
    user_limit_pct?: number;
    /** True on a shared account makes the caller the owner (manager only). False on an owned account makes it shared (owner who is a manager). */
    only_me?: boolean;
    expected_version?: number;
  }) => metaPost<SubscriptionAccount>('subscription-pool/account/update', input),

  deleteAccount: (accountId: string) =>
    metaPost<{ deleted: boolean }>('subscription-pool/account/delete', { account_id: accountId }),

  checkUsage: (accountId: string) =>
    metaPost<SubscriptionAccount>('subscription-pool/account/check-usage', { account_id: accountId }),

  /** `requestId` makes one click safe to retry: the provider spends the credit once per id. */
  redeemResetCredit: (input: { account_id: string; credit_id: string; request_id: string }) =>
    metaPost<RedeemResetCreditResult>('subscription-pool/account/redeem-reset-credit', input),

  checkAll: (teamId: string) =>
    metaPost<{ checked: number; failed: number }>('subscription-pool/check-all', { team_id: teamId }),
};
