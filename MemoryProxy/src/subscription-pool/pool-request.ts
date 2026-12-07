/**
 * One client request against a subscription pool: pick an account, run the upstream call,
 * and move to another account when the first one is out of quota.
 *
 *   - The caller supplies `doFetch(auth)` that performs the real upstream call with the headers
 *     of `auth`. All status handling happens before any byte goes to the client, so a retry is safe.
 *   - 429: retry the same account after 1/2/4/8 seconds, then Check now. Check now runs at once
 *     when Retry-After forbids every retry within the budget. Only confirmed full applicable
 *     quota permits switching; otherwise keep retrying within 30 seconds total.
 *   - 401: the token is refreshed through Core (`held_expires_at` makes concurrent 401s one
 *     provider refresh) and the request is retried once. If the refresh fails, the account is
 *     skipped and the request moves to another account. A failed refresh is not a quota state.
 *   - When no account is left: the client's own login if it sent `x-tdai-user-key`; else a 429
 *     with the earliest reset time only when every account is at its usage limit, and a 503 with
 *     a short Retry-After when an account below its limit was held back by a transient failure.
 *
 * Access tokens are only put into request headers. Logs carry the account id.
 */

import type { ProxyConfig } from "../types.js";
import type { InstanceUpstreamRow } from "../instance-upstream-cache.js";
import { getProxyStorage } from "../storage/factory.js";
import type { ProxyStorage } from "../storage/proxy-storage.js";
import {
  getPoolSnapshot, markAccountUnavailable, observeAccountWindows, replaceAccountToken, unavailableAccountIds,
} from "./account-cache.js";
import {
  BINDING_TTL_MS, bindSession, countSessionsByAccount, getBinding, getCursor, rebindSession, sessionBindingKey, advanceCursor, touchBinding,
  type SessionBinding,
} from "./binding-store.js";
import { callPoolCore, PoolCoreError, type PoolCoreConfig } from "./core-client.js";
import { buildPoolExhaustedResponse, buildPoolUnavailableResponse } from "./exhausted-response.js";
import {
  isAntigravityCapacityError, isAntigravityModelNotFoundError, parseAntigravityLimitBody, parseClaudeQuotaHeaders, parseCodexQuotaHeaders,
} from "./quota-signals.js";
import { reportAccount } from "./reporter.js";
import { recordPoolUpstreamError, sanitizeErrorText } from "./upstream-error.js";
import { POOL_RETRY_BUDGET_MS, POOL_RETRY_MAX_WAIT_MS, PoolRetryDeadline, withinRetryDeadline, waitForPoolRetry, notePoolRetryAfter, poolRetryBlockedUntil, originalRateLimitResponse, sharedPoolUsageCheck, readPoolErrorBody } from "./retry.js";
import { earliestReset, hasAccountBelowQuota, selectAccount, type Selection } from "./selector.js";
import { windowAppliesToModel, type PoolAccount, type PoolSnapshot } from "./types.js";

const TAG = "[subscription-pool]";

export const CODEX_CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const CLAUDE_API_BASE_URL = "https://api.anthropic.com";
/** Cloud Code host that AntiGravity uses. The prod host answers 429 for the same requests. */
export const ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
const OAUTH_BETA = "oauth-2025-04-20";

export type PoolProviderId = "claude" | "codex" | "antigravity";
/** After a failed token refresh the account is skipped for this long. It does not count as quota. */
const REFRESH_FAILURE_COOLDOWN_MS = 60 * 1000;
/** A binding is rewritten at most this often while its session keeps sending requests. */
const BINDING_TOUCH_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3;
/** Upper limit of sessions that the own-login marker remembers. */
const MAX_CLIENT_LOGIN_MARKERS = 10_000;

/**
 * Sessions whose last main turn went to the client's own login because no pool account was left:
 * binding key to the time of that turn. The marker lives in the memory of one Proxy, like the
 * binding store that supports one replica. After a restart the next main turn writes it again.
 */
const clientLoginMarkers = new Map<string, number>();

function markSessionClientLogin(bindingKey: string, now: number): void {
  // Delete first so that a rewritten key moves to the newest position of the Map.
  clientLoginMarkers.delete(bindingKey);
  if (clientLoginMarkers.size >= MAX_CLIENT_LOGIN_MARKERS) {
    const oldestKey = clientLoginMarkers.keys().next().value as string | undefined;
    if (oldestKey !== undefined) clientLoginMarkers.delete(oldestKey);
  }
  clientLoginMarkers.set(bindingKey, now);
}

/** True when the last main turn of the session used the client's own login, not a pool account. */
export function isSessionOnClientLogin(bindingKey: string, now: number): boolean {
  const markedAt = clientLoginMarkers.get(bindingKey);
  if (markedAt === undefined) return false;
  if (now - markedAt > BINDING_TTL_MS) {
    clientLoginMarkers.delete(bindingKey);
    return false;
  }
  return true;
}

export function clearSessionClientLogin(bindingKey: string): void {
  clientLoginMarkers.delete(bindingKey);
}

export function resetClientLoginMarkersForTests(): void {
  clientLoginMarkers.clear();
}

/** Session key of a conversation in the binding store. The pool runner and the bridge must agree on it. */
export function poolSessionKey(sessionId: string): string {
  return `session:${sessionId}`;
}

/** Tell Core how many sessions the accounts have now. Runs in the background and never throws. */
export function reportPoolSessionCounts(
  config: PoolCoreConfig,
  storage: ProxyStorage,
  spaceId: string,
  provider: PoolProviderId,
  accountIds: Array<string | undefined>,
  now: number,
): void {
  const ids = [...new Set(accountIds.filter((id): id is string => Boolean(id)))];
  void countSessionsByAccount(storage, spaceId, provider, now)
    .then((counts) => {
      for (const id of ids) {
        reportAccount(config, spaceId, id, { active_sessions: counts.get(id) ?? 0 });
      }
    })
    .catch((err: unknown) => {
      console.warn(`${TAG} session count failed: ${err instanceof Error ? err.message : "unknown"}`);
    });
}

export type PoolAuth =
  | { kind: "account"; accountId: string; accessToken: string; providerAccountId: string; projectId?: string }
  | { kind: "client" };

export interface PoolRequestInput {
  config: ProxyConfig;
  spaceId: string;
  /** The pool group row. A non-empty `base_url` replaces the provider backend URL. */
  row: InstanceUpstreamRow;
  /** Which pool this request belongs to. Defaults to Codex. */
  provider?: PoolProviderId;
  /** Headers of the client request, as received. */
  clientHeaders: Headers;
  body: Record<string, unknown> | null;
  /** Value of the user key (header `x-tdai-user-key`, else the bearer token). */
  userKey: string;
  /** True for a dialogue turn: it may create or move the Session Binding. False reads only. */
  bindSession: boolean;
  /** Conversation id chosen by the caller. When set, it replaces the id read from headers and body. */
  sessionId?: string;
  now?: () => number;
  signal?: AbortSignal;
}

export interface PoolRequest {
  /** Base URL to join with the request path. */
  readonly upstreamBase: string;
  readonly provider: PoolProviderId;
  /** Pool group id (`row.group_id`) that this request targets. */
  readonly groupId: string;
  /** Account that served the request. Null before the call, or when the client's login was used. */
  readonly accountId: string | null;
  send(doFetch: (auth: PoolAuth, signal?: AbortSignal) => Promise<Response>): Promise<Response>;
  /** Current session-bound account id in storage, or null when unbound/unavailable. */
  boundAccountId(): Promise<string | null>;
  /**
   * A limit error that came in-band on a socket that this request opened (WebSocket carries no HTTP
   * status). Records it like a 429, and returns true when Check now confirmed the account is full, so
   * the next request is served by another account.
   */
  reportLimit(bodyText: string, headers: Headers, model?: string): Promise<boolean>;
}

/**
 * Session id of a Codex request. A subagent request carries its parent's id so it shares the
 * parent's account; otherwise `session-id`, `session_id`, then `client_metadata.session_id`.
 */
export function extractPoolSessionId(headers: Headers, body: Record<string, unknown> | null): string | null {
  const parent = headers.get("x-parent-conversation-id");
  if (parent) return parent;
  const fromHeader = headers.get("session-id") || headers.get("session_id") || headers.get("x-claude-code-session-id");
  if (fromHeader) return fromHeader;
  const meta = body?.client_metadata as { session_id?: unknown } | undefined;
  return typeof meta?.session_id === "string" && meta.session_id ? meta.session_id : null;
}

/** Headers for one attempt: the base headers with the credentials of `auth` applied. */
function withOAuthBeta(existing: string | undefined): string {
  if (!existing) return OAUTH_BETA;
  const parts = existing.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.includes(OAUTH_BETA)) return existing;
  return `${existing},${OAUTH_BETA}`;
}

export function applyPoolAuth(
  base: Record<string, string>,
  clientHeaders: Headers,
  auth: PoolAuth,
  provider: PoolProviderId = "codex",
): Record<string, string> {
  const headers = { ...base };
  delete headers["authorization"];
  delete headers["x-api-key"];
  delete headers["chatgpt-account-id"];
  if (auth.kind === "account") {
    headers["authorization"] = `Bearer ${auth.accessToken}`;
    if (provider === "codex") headers["chatgpt-account-id"] = auth.providerAccountId;
    if (provider === "claude") headers["anthropic-beta"] = withOAuthBeta(headers["anthropic-beta"]);
    return headers;
  }
  const authorization = clientHeaders.get("authorization");
  const chatgptAccountId = clientHeaders.get("chatgpt-account-id");
  if (authorization) headers["authorization"] = authorization;
  if (provider === "codex" && chatgptAccountId) headers["chatgpt-account-id"] = chatgptAccountId;
  if (provider === "claude") {
    const beta = clientHeaders.get("anthropic-beta");
    if (beta) headers["anthropic-beta"] = beta;
  }
  return headers;
}

function accountAuth(account: PoolAccount): PoolAuth {
  return {
    kind: "account", accountId: account.account_id, accessToken: account.access_token,
    providerAccountId: account.provider_account_id,
    ...(account.project_id ? { projectId: account.project_id } : {}),
  };
}

const DEFAULT_BASE_URLS: Record<PoolProviderId, string> = {
  codex: CODEX_CHATGPT_BASE_URL,
  claude: CLAUDE_API_BASE_URL,
  antigravity: ANTIGRAVITY_BASE_URL,
};

/** Headers that carry the rate-limit hint of a 429: AntiGravity puts it in the body, not in a header. */
function limitHeaders(provider: PoolProviderId, headers: Headers, body: string, now: number): Headers {
  if (provider !== "antigravity" || headers.has("retry-after")) return headers;
  const info = parseAntigravityLimitBody(body, headers, now);
  if (info.retryAfterSec === null) return headers;
  const out = new Headers(headers);
  out.set("retry-after", String(info.retryAfterSec));
  return out;
}

function coreConfig(config: ProxyConfig): PoolCoreConfig {
  return config.coreSkill;
}

class PoolRequestImpl implements PoolRequest {
  accountId: string | null = null;
  private account: PoolAccount | null = null;
  readonly upstreamBase: string;
  readonly provider: PoolProviderId;
  readonly groupId: string;
  private readonly now: () => number;
  private readonly model: string;
  private readonly clientLoginAllowed: boolean;
  private readonly sessionKey: string | null;
  private storage: ProxyStorage | null = null;

  constructor(private readonly input: PoolRequestInput) {
    this.now = input.now ?? Date.now;
    this.provider = input.provider ?? "codex";
    this.groupId = input.row.group_id;
    this.upstreamBase = input.row.base_url || DEFAULT_BASE_URLS[this.provider];
    this.model = typeof input.body?.model === "string" ? input.body.model : "";
    // The client's own login is used only when the user key came in its own header and the
    // bearer is something else; otherwise the bearer is the proxy user key and must not go upstream.
    const userKeyHeader = input.clientHeaders.get("x-tdai-user-key")?.trim() ?? "";
    const bearer = (input.clientHeaders.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    this.clientLoginAllowed = Boolean(userKeyHeader) && Boolean(bearer) && bearer !== userKeyHeader
      && bearer !== (input.userKey ?? "");
    const sessionId = input.sessionId || extractPoolSessionId(input.clientHeaders, input.body);
    this.sessionKey = sessionId ? poolSessionKey(sessionId) : input.userKey ? `user:${input.userKey}` : null;
    try {
      this.storage = getProxyStorage(input.config.storage);
    } catch (err) {
      console.warn(`${TAG} storage unavailable, bindings are off: ${err instanceof Error ? err.message : "unknown"}`);
    }
  }

  async send(doFetch: (auth: PoolAuth, signal?: AbortSignal) => Promise<Response>): Promise<Response> {
    const excluded = new Set<string>();
    // Accounts that Check now confirmed at their usage limit during this request.
    const quotaReached = new Set<string>();
    let switches = 0;
    let refreshes = 0;
    let poolRechecked = false;
    let pinned: PoolAccount | null = null;
    let deadline: number | undefined;
    let last429: Response | null = null;
    // The last transient 503 of an AntiGravity account. It is returned as is when no other account is left.
    let lastCapacity503: Response | null = null;
    const bounded = <T>(run: (signal?: AbortSignal) => Promise<T>): Promise<T> => deadline === undefined
      ? run(this.input.signal) : withinRetryDeadline(run, deadline, this.input.signal);

    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        this.input.signal?.throwIfAborted();
        if (deadline !== undefined && Date.now() >= deadline && last429) return last429;
        let account: PoolAccount | null = pinned;
        pinned = null;
        let snapshot: PoolSnapshot | null = null;
        if (!account) {
          snapshot = await bounded(() => this.snapshot());
          account = await bounded(() => this.pick(snapshot!, excluded));
          // A Panel Check now may have released the pool while this snapshot was cached.
          // Re-read Core once before rejecting the request, without waiting for the cache TTL.
          if (!account && !poolRechecked && !snapshot.unavailable) {
            poolRechecked = true;
            snapshot = await bounded(() => this.snapshot(true));
            account = await bounded(() => this.pick(snapshot!, excluded));
          }
        }
        if (!account && lastCapacity503) return lastCapacity503;
        if (!account) return await bounded(async (signal) => this.noAccountLeft(snapshot ?? await this.snapshot(), quotaReached, (auth) => doFetch(auth, signal)));

        const auth = accountAuth(account);
        this.accountId = account.account_id;
        this.account = account;
        let resp: Response;
        try {
          resp = deadline === undefined ? await doFetch(auth, this.input.signal)
            : await withinRetryDeadline((signal) => doFetch(auth, signal), deadline, this.input.signal);
        } catch (error) {
          if (error instanceof PoolRetryDeadline && last429) return last429;
          throw error;
        }

        if (resp.status === 429) {
          deadline ??= Date.now() + POOL_RETRY_BUDGET_MS;
          const result = await this.retryRateLimitedAccount(account, resp, doFetch, deadline);
          if (result.response.status === 429) last429 = result.response.clone();
          if (result.quotaConfirmed) {
            excluded.add(account.account_id);
            quotaReached.add(account.account_id);
            if (switches++ >= 1) break;
            continue;
          }
          resp = result.response;
          if (resp.status === 429) return resp;
        }

        if (resp.status === 401) {
          const text = await bounded(() => resp.text());
          if (refreshes++ === 0) {
            const refreshed: PoolAccount | null = await bounded(() => this.refreshToken(account!));
            if (refreshed) {
              pinned = refreshed;
              continue;
            }
            excluded.add(account.account_id);
            if (switches++ >= 1) break;
            continue;
          }
          return new Response(text, { status: resp.status, headers: resp.headers });
        }

        // A capacity 503 is a shortage on the server side: try the next account and leave this one
        // as it is (not exhausted, not on cooldown), because the shortage is gone a moment later.
        if (this.provider === "antigravity" && resp.status === 503) {
          const text = await bounded(() => resp.text());
          if (isAntigravityCapacityError(resp.status, text)) {
            console.warn(`${TAG} account_id=${account.account_id} team=${this.input.row.team_id ?? ""} got a transient capacity 503; trying another account`);
            excluded.add(account.account_id);
            lastCapacity503 = new Response(text, { status: resp.status, headers: resp.headers });
            continue;
          }
          return new Response(text, { status: resp.status, headers: resp.headers });
        }

        // Cloud Code returns 404 NOT_FOUND when an AntiGravity account lost its Ultra subscription.
        // Internal agy monitor models also return 404 on healthy accounts, so check Core only for
        // catalog or Ultra models, and switch only when Core confirms the account is no longer servable.
        if (this.provider === "antigravity" && resp.status === 404) {
          const text = await bounded(() => resp.text());
          if (isAntigravityModelNotFoundError(resp.status, text) && this.mayBeCatalogOrUltraModel()) {
            deadline ??= Date.now() + POOL_RETRY_BUDGET_MS;
            if (await this.confirmPlanLost(account, text, resp.headers, deadline)) {
              excluded.add(account.account_id);
              continue;
            }
          }
          return new Response(text, { status: resp.status, headers: resp.headers });
        }

        if (resp.status < 400) this.onSuccess(account, resp.headers);
        return resp;
      }

      if (lastCapacity503) return lastCapacity503;

      // Out of attempts after a limit: the client's login, or the 429 with the earliest reset.
      return await bounded(async (signal) => this.noAccountLeft(await this.snapshot(), quotaReached, (auth) => doFetch(auth, signal)));
    } catch (error) {
      if (error instanceof PoolRetryDeadline && last429) return last429;
      throw error;
    }
  }

  async boundAccountId(): Promise<string | null> {
    const key = this.bindingKey();
    if (!this.storage || !key) return null;
    try {
      const binding = await getBinding(this.storage, key, this.now());
      return binding?.account_id ?? null;
    } catch {
      return null;
    }
  }

  async reportLimit(bodyText: string, headers: Headers, model?: string): Promise<boolean> {
    const account = this.account;
    if (!account || !this.accountId) return false;
    const key = `${this.input.spaceId}\0${account.account_id}`;
    this.onLimitReached(account, bodyText, headers);
    notePoolRetryAfter(key, limitHeaders(this.provider, headers, bodyText, this.now()));
    try {
      return await this.checkNow(account, key, Date.now() + POOL_RETRY_BUDGET_MS, model || this.model);
    } catch {
      return false;
    }
  }

  // ── selection ────────────────────────────────────────────────────────────

  /** Preserve session/cache on unclassified 429s; only Check now can authorize switching. */
  private async retryRateLimitedAccount(
    account: PoolAccount, initial: Response,
    doFetch: (auth: PoolAuth, signal?: AbortSignal) => Promise<Response>, deadline: number,
  ): Promise<{ response: Response; quotaConfirmed: boolean }> {
    const key = `${this.input.spaceId}\0${account.account_id}`;
    let response = initial;
    let body = "";
    let lastHeaders = initial.headers;
    let retries = 0;
    let checked = false;
    const originalError = () => originalRateLimitResponse(sanitizeErrorText(body, [
      account.access_token, this.input.userKey, coreConfig(this.input.config).serviceToken,
      this.input.clientHeaders.get("authorization") ?? "", this.input.clientHeaders.get("x-api-key") ?? "",
    ]), lastHeaders, key);
    const auth = accountAuth(account);
    try {
      body = await readPoolErrorBody(initial, deadline, this.input.signal);
      lastHeaders = limitHeaders(this.provider, initial.headers, body, this.now());
      this.onLimitReached(account, body, response.headers);
      notePoolRetryAfter(key, lastHeaders);
      while (Date.now() < deadline) {
        // Check now after four retries, or at once when Retry-After forbids every retry in
        // this request's budget: waiting could never reach the check, so the session would
        // stay on an account whose quota is gone.
        const blocked = poolRetryBlockedUntil(key, deadline);
        if (!checked && (retries >= 4 || blocked)) {
          checked = true;
          console.info(`${TAG} Check now ${blocked ? "because Retry-After exceeds the request budget" : "after retries"} account_id=${account.account_id} team=${this.input.row.team_id ?? ""}`);
          if (await this.checkNow(account, key, deadline)) return { response: originalError(), quotaConfirmed: true };
        }
        const delay = Math.min(1000 * 2 ** retries, POOL_RETRY_MAX_WAIT_MS);
        await waitForPoolRetry(key, delay, deadline, this.input.signal);
        console.info(`${TAG} retry account_id=${account.account_id} team=${this.input.row.team_id ?? ""} attempt=${retries + 1} remaining_ms=${Math.max(0, deadline - Date.now())}`);
        response = await withinRetryDeadline((signal) => doFetch(auth, signal), deadline, this.input.signal);
        if (response.status !== 429) return { response, quotaConfirmed: false };
        body = await readPoolErrorBody(response, deadline, this.input.signal);
        lastHeaders = limitHeaders(this.provider, response.headers, body, this.now());
        this.onLimitReached(account, body, response.headers);
        notePoolRetryAfter(key, lastHeaders);
        retries++;
      }
    } catch (error) {
      if (!(error instanceof PoolRetryDeadline)) throw error;
    }
    return { response: originalError(), quotaConfirmed: false };
  }

  /** True only when Core's usage API reports a full applicable window, fresh from this check. */
  private async checkNow(account: PoolAccount, key: string, deadline: number, model: string = this.model): Promise<boolean> {
    try {
      const result = await withinRetryDeadline(() => sharedPoolUsageCheck(key, () => callPoolCore<{
        failed: boolean; account: Pick<PoolAccount, "usage" | "status" | "exhausted_until"> & { usage_updated_at?: number | null };
      }>(coreConfig(this.input.config), this.input.spaceId, "check-usage", { account_id: account.account_id })), deadline, this.input.signal);
      if (result.failed !== false || !Array.isArray(result.account?.usage?.windows)) return false;
      observeAccountWindows(this.input.spaceId, account.account_id, result.account.usage.windows);
      const full = result.account.usage.windows.some((window) => (
        windowAppliesToModel(window, model)
        && window.source === "usage_api"
        && typeof result.account.usage_updated_at === "number"
        && window.observed_at >= result.account.usage_updated_at
        && window.used_pct >= 100 && (window.resets_at === null || window.resets_at > this.now())
      ));
      if (!full) return false;
      console.info(`${TAG} Check now confirmed full quota account_id=${account.account_id} team=${this.input.row.team_id ?? ""}; switching allowed`);
      // Fetch the checked state before selecting another account; never fabricate 100%.
      await withinRetryDeadline(() => this.snapshot(true), deadline, this.input.signal);
      return true;
    } catch (error) {
      if (error instanceof PoolRetryDeadline || this.input.signal?.aborted) throw error;
      console.warn(`${TAG} Check now unavailable account_id=${account.account_id} team=${this.input.row.team_id ?? ""}; retaining session account`);
      return false;
    }
  }

  private mayBeCatalogOrUltraModel(): boolean {
    if (!this.model) return false;
    if (/(?:^|-)(?:carbon|hydrogen|neon)(?:-|$)/i.test(this.model)) return true;
    const catalog = this.input.row.source_models;
    return Array.isArray(catalog) && catalog.some((entry) => entry.available !== false && entry.id === this.model);
  }

  /** True when Core's check-usage confirms the account is no longer servable (e.g. `plan_error`). */
  private async confirmPlanLost(account: PoolAccount, bodyText: string, headers: Headers, deadline: number): Promise<boolean> {
    const key = `${this.input.spaceId}\0${account.account_id}`;
    try {
      const result = await withinRetryDeadline(() => sharedPoolUsageCheck(key, () => callPoolCore<{
        failed: boolean; account: Pick<PoolAccount, "usage" | "status" | "exhausted_until"> & { usage_updated_at?: number | null };
      }>(coreConfig(this.input.config), this.input.spaceId, "check-usage", { account_id: account.account_id })), deadline, this.input.signal);
      if (result.failed !== false) return false;
      const status = result.account?.status;
      if (!status || status === "active" || status === "exhausted") return false;
      void recordPoolUpstreamError({
        storage: this.storage, spaceId: this.input.spaceId, accountId: account.account_id,
        provider: this.provider, model: this.model, status: 404, body: bodyText, headers, now: this.now(),
        requestId: this.input.clientHeaders.get("x-request-id") ?? this.input.clientHeaders.get("x-tdai-request-id"),
        secrets: [account.access_token, this.input.userKey, coreConfig(this.input.config).serviceToken,
          this.input.clientHeaders.get("authorization") ?? "", this.input.clientHeaders.get("x-api-key") ?? ""],
      }).catch(() => { /* Diagnostics must never interrupt forwarding. */ });
      console.warn(`${TAG} account_id=${account.account_id} team=${this.input.row.team_id ?? ""} marked ${status} after 404 on model=${this.model}; switching account`);
      await withinRetryDeadline(() => this.snapshot(true), deadline, this.input.signal);
      return true;
    } catch (error) {
      if (error instanceof PoolRetryDeadline || this.input.signal?.aborted) throw error;
      console.warn(`${TAG} plan check unavailable account_id=${account.account_id} team=${this.input.row.team_id ?? ""}`);
      return false;
    }
  }

  private async snapshot(forceRefresh = false): Promise<PoolSnapshot> {
    const snapshot = await getPoolSnapshot(coreConfig(this.input.config), this.input.spaceId, this.input.config.instanceUpstream, this.now(), forceRefresh);
    return {
      ...snapshot,
      // Core may return accounts for more than one pool group. This request is tied to one
      // group row, so never send another group's or provider's token to ChatGPT.
      accounts: snapshot.accounts.filter((account) => account.group_id === this.input.row.group_id && account.provider === this.provider),
    };
  }

  private bindingKey(): string | null {
    if (!this.storage || !this.sessionKey) return null;
    try {
      return sessionBindingKey(this.input.spaceId, this.provider, this.sessionKey);
    } catch (err) {
      console.warn(`${TAG} no binding for this request: ${err instanceof Error ? err.message : "unknown"}`);
      return null;
    }
  }

  private async pick(snapshot: PoolSnapshot, excluded: Set<string>): Promise<PoolAccount | null> {
    const now = this.now();
    const key = this.bindingKey();
    const storage = this.storage;
    let binding: SessionBinding | null = null;
    let cursor = 0;
    if (storage) {
      try {
        if (key) binding = await getBinding(storage, key, now);
        cursor = await getCursor(storage, this.input.spaceId, this.provider, this.input.row.group_id);
      } catch (err) {
        console.warn(`${TAG} binding read failed: ${err instanceof Error ? err.message : "unknown"}`);
      }
    }

    // Accounts in a refresh cooldown are skipped like the ones this request already left.
    const skipped = new Set([...excluded, ...unavailableAccountIds(this.input.spaceId, now)]);
    const selection = selectAccount(snapshot.accounts, binding?.account_id ?? null, now, snapshot.thresholdPct, this.model, cursor, skipped);
    if (!selection) return null;
    if (this.input.bindSession && storage && key) {
      await this.persist(storage, key, selection, binding, snapshot, now, cursor);
    }
    return selection.account;
  }

  /** Write the binding and cursor a main-turn selection implies, then refresh session counts. */
  private async persist(
    storage: ProxyStorage,
    key: string,
    selection: Selection,
    binding: SessionBinding | null,
    snapshot: PoolSnapshot,
    now: number,
    cursor: number,
  ): Promise<void> {
    const accountId = selection.account.account_id;
    try {
      if (selection.kind === "bound") {
        if (binding && now - binding.last_used_at > BINDING_TOUCH_MS) await touchBinding(storage, key, now);
        return;
      }
      if (selection.kind === "round_robin") await advanceCursor(storage, this.input.spaceId, this.provider, this.input.row.group_id, cursor, selection.nextCursor);

      let changed = false;
      if (binding) {
        await rebindSession(storage, key, accountId, now);
        changed = true;
      } else {
        const bound = await bindSession(storage, key, accountId, now);
        changed = bound.created;
        if (!bound.created && bound.accountId !== accountId) {
          // A concurrent first request bound this session already; the bound account is the one in use.
          const winner = snapshot.accounts.find((a) => a.account_id === bound.accountId);
          if (winner) selection.account = winner;
        }
      }
      if (changed) {
        this.reportSessionCounts(storage, [accountId, binding?.account_id], now);
      }
    } catch (err) {
      console.warn(`${TAG} binding write failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
  }

  private reportSessionCounts(storage: ProxyStorage, accountIds: Array<string | undefined>, now: number): void {
    reportPoolSessionCounts(coreConfig(this.input.config), storage, this.input.spaceId, this.provider, accountIds, now);
  }

  // ── outcomes ─────────────────────────────────────────────────────────────

  private onSuccess(account: PoolAccount, headers: Headers): void {
    if (this.input.bindSession) {
      const key = this.bindingKey();
      if (key) clearSessionClientLogin(key);
    }
    // AntiGravity answers send no quota headers; Core reads the usage of its accounts itself.
    const windows = this.provider === "claude"
      ? parseClaudeQuotaHeaders(headers, this.now())
      : this.provider === "antigravity"
        ? []
        : parseCodexQuotaHeaders(headers, this.now());
    if (windows.length === 0) return;
    observeAccountWindows(this.input.spaceId, account.account_id, windows);
    reportAccount(coreConfig(this.input.config), this.input.spaceId, account.account_id, { windows });
  }

  private onLimitReached(account: PoolAccount, bodyText: string, headers: Headers): void {
    const now = this.now();
    void recordPoolUpstreamError({
      storage: this.storage, spaceId: this.input.spaceId, accountId: account.account_id,
      provider: this.provider, model: this.model, status: 429, body: bodyText, headers, now,
      requestId: this.input.clientHeaders.get("x-request-id") ?? this.input.clientHeaders.get("x-tdai-request-id"),
      secrets: [account.access_token, this.input.userKey, coreConfig(this.input.config).serviceToken,
        this.input.clientHeaders.get("authorization") ?? "", this.input.clientHeaders.get("x-api-key") ?? ""],
    }).catch(() => { /* Diagnostics must never interrupt forwarding. */ });
    console.warn(`${TAG} account_id=${account.account_id} team=${this.input.row.team_id ?? ""} received 429; quota not yet confirmed`);
  }

  /** Returns the account with a fresh token, or null when Core could not refresh it. */
  private async refreshToken(account: PoolAccount): Promise<PoolAccount | null> {
    reportAccount(coreConfig(this.input.config), this.input.spaceId, account.account_id, { status_code: 401 });
    try {
      const result = await callPoolCore<{ access_token: string; provider_account_id?: string; token_expires_at: number | null }>(
        coreConfig(this.input.config), this.input.spaceId, "refresh",
        { account_id: account.account_id, held_expires_at: account.token_expires_at },
      );
      replaceAccountToken(this.input.spaceId, account.account_id, result.access_token, result.token_expires_at);
      return {
        ...account,
        access_token: result.access_token,
        token_expires_at: result.token_expires_at,
        provider_account_id: result.provider_account_id || account.provider_account_id,
      };
    } catch (err) {
      const reason = err instanceof PoolCoreError ? `${err.httpStatus} ${err.errorCode ?? ""}`.trim() : "unreachable";
      console.warn(`${TAG} token refresh failed for account_id=${account.account_id} team=${this.input.row.team_id ?? ""} (${reason})`);
      markAccountUnavailable(this.input.spaceId, account.account_id, this.now() + REFRESH_FAILURE_COOLDOWN_MS);
      return null;
    }
  }

  private async noAccountLeft(
    snapshot: PoolSnapshot,
    quotaReached: ReadonlySet<string>,
    doFetch: (auth: PoolAuth) => Promise<Response>,
  ): Promise<Response> {
    if (this.clientLoginAllowed) {
      this.accountId = null;
      this.account = null;
      if (this.input.bindSession) {
        const key = this.bindingKey();
        if (key) markSessionClientLogin(key, this.now());
      }
      return doFetch({ kind: "client" });
    }
    if (snapshot.unavailable) return buildPoolUnavailableResponse();
    const now = this.now();
    // No account was selected, but one is below its usage limit: a transient failure held it
    // back. A quota answer would make the client wait for a reset that does not apply.
    if (hasAccountBelowQuota(snapshot.accounts, now, this.model, quotaReached)) {
      console.warn(`${TAG} no account selectable but one is below its usage limit; answering unavailable`);
      return buildPoolUnavailableResponse();
    }
    return buildPoolExhaustedResponse(earliestReset(snapshot.accounts, now, snapshot.thresholdPct, this.model), now);
  }
}

export function openPoolRequest(input: PoolRequestInput): PoolRequest {
  return new PoolRequestImpl(input);
}
