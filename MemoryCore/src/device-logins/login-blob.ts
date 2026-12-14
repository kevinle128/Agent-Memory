/**
 * The login of a pool account in the shape of each Client Type's own store, and the read of a login
 * a Device sends back after a refresh.
 *
 * A login Core pushes never holds a refresh token: the CLIs must not refresh on their own, because
 * two refreshers would use a token the other one already rotated. Only the Device that Core picks
 * gets the refresh token, in a `refresh-now` message, for one refresh.
 */

import type { SubscriptionAccountPlan } from "../metadata/types.js";
import { CLAUDE_OAUTH } from "../subscription-pool/providers/claude.js";

export type DeviceLoginProvider = "claude" | "codex" | "agy";

export const DEVICE_LOGIN_PROVIDERS: readonly DeviceLoginProvider[] = ["claude", "codex", "agy"];

/** The pool provider names the Client Type `agy` "antigravity". */
export const POOL_PROVIDER_OF: Record<DeviceLoginProvider, string> = { claude: "claude", codex: "codex", agy: "antigravity" };

export function toolOfPoolProvider(provider: string): DeviceLoginProvider | null {
  return provider === "claude" ? "claude" : provider === "codex" ? "codex" : provider === "antigravity" ? "agy" : null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The claims of a JWT, or an empty object. The signature is not checked: the provider owns it. */
function jwtClaims(token: string): Obj {
  const part = token.split(".")[1];
  if (!part) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return isObj(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** exp claim of a JWT in ms, or 0. */
function jwtExpMs(token: string): number {
  const exp = jwtClaims(token).exp;
  return typeof exp === "number" ? exp * 1000 : 0;
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * Codex needs an `id_token`, and the pool stores none. The Codex CLI reads it only for the account
 * claims and does not check the signature, so an unsigned token built from the claims of the access
 * token is accepted.
 */
function codexIdToken(accessToken: string, email: string, providerAccountId: string): string {
  const claims = jwtClaims(accessToken);
  const profile = isObj(claims["https://api.openai.com/profile"]) ? (claims["https://api.openai.com/profile"] as Obj) : {};
  const auth = isObj(claims["https://api.openai.com/auth"]) ? (claims["https://api.openai.com/auth"] as Obj) : {};
  const payload = {
    email: str(profile.email) || email,
    // The Codex CLI reads the plan, the user and the workspace from this claim. The access token has
    // them; the pool account id only fills the workspace when the token has none.
    "https://api.openai.com/auth": !str(auth.chatgpt_account_id) && providerAccountId ? { ...auth, chatgpt_account_id: providerAccountId } : auth,
    exp: typeof claims.exp === "number" ? claims.exp : undefined,
  };
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.x`;
}

export interface PoolLoginSource {
  tool: DeviceLoginProvider;
  accessToken: string;
  /** Epoch ms; null when the pool does not know it. */
  expiresAtMs: number | null;
  providerAccountId: string;
  projectId: string | null;
  email: string;
  /** Plan values the pool read from the provider; null when it read none. */
  plan: SubscriptionAccountPlan | null;
}

/** The plan names Claude Code maps from `organization_type`; any other value gives no plan, as in Claude Code. */
const CLAUDE_SUBSCRIPTION_TYPES: Record<string, string> = {
  claude_max: "max",
  claude_pro: "pro",
  claude_enterprise: "enterprise",
  claude_team: "team",
};

/** The Claude Code scopes of a subscription login: what the pool asks for at login and refresh. */
const CLAUDE_SCOPES: readonly string[] = CLAUDE_OAUTH.SCOPE.split(" ");

/**
 * The plan fields a login of this Client Type carries, as the blob holds them. Empty when the pool knows no
 * plan, or when the Client Type shows none (Codex reads its plan from the token claims; agy takes none in a pushed login). The pool compares
 * this to tell when a login that Devices hold is out of date: a plan change that does not change these fields
 * changes no blob.
 */
export function planBlobFields(tool: DeviceLoginProvider, plan: SubscriptionAccountPlan | null): Record<string, string> {
  switch (tool) {
    case "claude": {
      const subscriptionType = CLAUDE_SUBSCRIPTION_TYPES[plan?.type ?? ""];
      return {
        ...(subscriptionType ? { subscriptionType } : {}),
        ...(plan?.rate_limit_tier ? { rateLimitTier: plan.rate_limit_tier } : {}),
      };
    }
    case "agy":
      // agy rejects a pushed user_tier when it fetches models; its own login has none.
      return {};
    case "codex":
      return {};
  }
}

/** The login blob for one Client Type, without a refresh token. */
export function buildLoginBlob(src: PoolLoginSource, nowMs: number): Obj {
  switch (src.tool) {
    case "claude": {
      return {
        claudeAiOauth: {
          accessToken: src.accessToken,
          refreshToken: "",
          expiresAt: src.expiresAtMs ?? nowMs + 30 * 60_000,
          scopes: [...CLAUDE_SCOPES],
          // Claude Code names the account plan in its header from these two; a missing value shows "Claude API".
          ...planBlobFields("claude", src.plan),
        },
      };
    }
    case "codex":
      return {
        OPENAI_API_KEY: null,
        auth_mode: "chatgpt",
        tokens: {
          access_token: src.accessToken,
          refresh_token: "",
          id_token: codexIdToken(src.accessToken, src.email, src.providerAccountId),
          account_id: src.providerAccountId,
        },
        last_refresh: new Date(nowMs).toISOString(),
      };
    case "agy": {
      const expiry = src.expiresAtMs ?? nowMs + 30 * 60_000;
      return {
        token: {
          access_token: src.accessToken,
          token_type: "Bearer",
          refresh_token: "",
          expiry: new Date(expiry).toISOString(),
          expires_in: Math.max(0, Math.round((expiry - nowMs) / 1000)),
        },
        auth_method: "consumer",
        ...(src.email ? { id_token_email: src.email } : {}),
        ...(src.projectId ? { project: src.projectId } : {}),
        ...planBlobFields("agy", src.plan),
      };
    }
  }
}

export type RefreshedLogin =
  | { ok: true; accessToken: string; /** Empty when the provider kept the old refresh token (Google). */ refreshToken: string; expiresAtMs: number }
  | { ok: false; reason: string };

const API_KEY_FIELD = /api[_-]?key|auth[_-]?token$/i;

/** True when any field (up to 3 levels deep) is named like an API key and holds a value. */
function hasApiKeyField(v: unknown, depth = 0): boolean {
  if (!isObj(v) || depth > 3) return false;
  return Object.entries(v).some(([k, val]) =>
    (API_KEY_FIELD.test(k) && val !== null && val !== undefined && val !== "") || hasApiKeyField(val, depth + 1));
}

/**
 * Reads the login a Device sends after a refresh: the new access token, its expiry and the new refresh
 * token. Only a subscription OAuth login passes; every other field is dropped.
 */
export function readRefreshedLogin(tool: DeviceLoginProvider, blob: unknown): RefreshedLogin {
  if (!isObj(blob)) return { ok: false, reason: "blob_not_object" };
  if (hasApiKeyField(blob)) return { ok: false, reason: `${tool}_api_key_rejected` };
  switch (tool) {
    case "claude": {
      const oauth = blob.claudeAiOauth;
      if (!isObj(oauth)) return { ok: false, reason: "claude_not_oauth_login" };
      const access = str(oauth.accessToken);
      // Console API keys start with sk-ant-api; a subscription login is an OAuth token.
      if (!access || access.startsWith("sk-ant-api")) return { ok: false, reason: "claude_api_key_rejected" };
      const exp = oauth.expiresAt;
      if (typeof exp !== "number" || !(exp > 0)) return { ok: false, reason: "claude_expiry_missing" };
      return { ok: true, accessToken: access, refreshToken: str(oauth.refreshToken), expiresAtMs: exp };
    }
    case "codex": {
      if (blob.auth_mode !== undefined && blob.auth_mode !== "chatgpt") return { ok: false, reason: "codex_not_chatgpt_mode" };
      const tokens = blob.tokens;
      if (!isObj(tokens)) return { ok: false, reason: "codex_not_chatgpt_mode" };
      const access = str(tokens.access_token);
      if (!access) return { ok: false, reason: "codex_tokens_missing" };
      const exp = jwtExpMs(access);
      if (!exp) return { ok: false, reason: "codex_expiry_unknown" };
      return { ok: true, accessToken: access, refreshToken: str(tokens.refresh_token), expiresAtMs: exp };
    }
    case "agy": {
      if (blob.auth_method !== "consumer") return { ok: false, reason: "agy_not_oauth_login" };
      const token = blob.token;
      if (!isObj(token)) return { ok: false, reason: "agy_not_oauth_login" };
      const access = str(token.access_token);
      // Google API keys start with AIza; an OAuth access token does not.
      if (!access || access.startsWith("AIza")) return { ok: false, reason: "agy_api_key_rejected" };
      const exp = Date.parse(str(token.expiry));
      if (!Number.isFinite(exp)) return { ok: false, reason: "agy_expiry_missing" };
      return { ok: true, accessToken: access, refreshToken: str(token.refresh_token), expiresAtMs: exp };
    }
  }
}
