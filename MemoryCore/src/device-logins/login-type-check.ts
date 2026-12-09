/**
 * Strict per-provider check on upload. Only a subscription OAuth login is accepted, and only
 * the fields needed to restore that login are kept: every other field is dropped, so nothing
 * extra (an API key, an MCP token) reaches the store or another machine.
 */

import { createHash } from "node:crypto";

export type DeviceLoginProvider = "claude" | "codex" | "agy";

export const DEVICE_LOGIN_PROVIDERS: readonly DeviceLoginProvider[] = ["claude", "codex", "agy"];

export type LoginCheck =
  | {
      ok: true;
      accessExpiresAtMs: number;
      /** SHA-256 of the refresh token: tells a new login from a copy of the old one. */
      refreshHash: string;
      /** The blob to store: the allowed fields only. */
      login: Record<string, unknown>;
    }
  | { ok: false; reason: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const hash = (s: string): string => createHash("sha256").update(s).digest("hex");

const API_KEY_FIELD = /api[_-]?key|auth[_-]?token$/i;

/** True when any field (up to 3 levels deep) is named like an API key and holds a value. */
function hasApiKeyField(v: unknown, depth = 0): boolean {
  if (!isObj(v) || depth > 3) return false;
  return Object.entries(v).some(([k, val]) =>
    (API_KEY_FIELD.test(k) && val !== null && val !== undefined && val !== "") || hasApiKeyField(val, depth + 1));
}

/** exp claim of a JWT in ms, or 0. The signature is not checked: the provider owns it. */
function jwtExpMs(token: string): number {
  const part = token.split(".")[1];
  if (!part) return 0;
  try {
    const exp = (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function checkClaude(blob: Obj): LoginCheck {
  if (hasApiKeyField(blob)) return { ok: false, reason: "claude_api_key_rejected" };
  const oauth = blob.claudeAiOauth;
  if (!isObj(oauth)) return { ok: false, reason: "claude_not_oauth_login" };
  const access = str(oauth.accessToken);
  // Console API keys start with sk-ant-api; a subscription login is an OAuth token.
  if (!access || access.startsWith("sk-ant-api")) return { ok: false, reason: "claude_api_key_rejected" };
  const refresh = str(oauth.refreshToken);
  if (!refresh) return { ok: false, reason: "claude_refresh_token_missing" };
  const exp = oauth.expiresAt;
  if (typeof exp !== "number" || !(exp > 0)) return { ok: false, reason: "claude_expiry_missing" };
  const scopes = Array.isArray(oauth.scopes) ? oauth.scopes.filter((s): s is string => typeof s === "string") : [];
  const login: Obj = {
    claudeAiOauth: {
      accessToken: access,
      refreshToken: refresh,
      expiresAt: exp,
      scopes,
      ...(str(oauth.subscriptionType) ? { subscriptionType: str(oauth.subscriptionType) } : {}),
    },
  };
  return { ok: true, accessExpiresAtMs: exp, refreshHash: hash(refresh), login };
}

function checkCodex(blob: Obj): LoginCheck {
  const key = blob.OPENAI_API_KEY;
  if ((key !== null && key !== undefined && key !== "") || hasApiKeyField(blob)) {
    return { ok: false, reason: "codex_api_key_rejected" };
  }
  if (blob.auth_mode !== undefined && blob.auth_mode !== "chatgpt") return { ok: false, reason: "codex_not_chatgpt_mode" };
  const tokens = blob.tokens;
  if (!isObj(tokens)) return { ok: false, reason: "codex_not_chatgpt_mode" };
  const access = str(tokens.access_token);
  const refresh = str(tokens.refresh_token);
  const idToken = str(tokens.id_token);
  const accountId = str(tokens.account_id);
  if (!access || !refresh || !idToken || !accountId) return { ok: false, reason: "codex_tokens_missing" };
  const exp = jwtExpMs(access);
  if (!exp) return { ok: false, reason: "codex_expiry_unknown" };
  const login: Obj = {
    OPENAI_API_KEY: null,
    ...(blob.auth_mode === "chatgpt" ? { auth_mode: "chatgpt" } : {}),
    tokens: { access_token: access, refresh_token: refresh, id_token: idToken, account_id: accountId },
    ...(str(blob.last_refresh) ? { last_refresh: str(blob.last_refresh) } : {}),
  };
  return { ok: true, accessExpiresAtMs: exp, refreshHash: hash(refresh), login };
}

function checkAgy(blob: Obj): LoginCheck {
  if (hasApiKeyField(blob)) return { ok: false, reason: "agy_api_key_rejected" };
  if (blob.auth_method !== "consumer") return { ok: false, reason: "agy_not_oauth_login" };
  const token = blob.token;
  if (!isObj(token)) return { ok: false, reason: "agy_not_oauth_login" };
  const access = str(token.access_token);
  // Google API keys start with AIza; an OAuth access token does not.
  if (!access || access.startsWith("AIza")) return { ok: false, reason: "agy_api_key_rejected" };
  const refresh = str(token.refresh_token);
  if (!refresh) return { ok: false, reason: "agy_refresh_token_missing" };
  const exp = Date.parse(str(token.expiry));
  if (!Number.isFinite(exp)) return { ok: false, reason: "agy_expiry_missing" };
  const login: Obj = {
    token: {
      access_token: access,
      token_type: str(token.token_type) || "Bearer",
      refresh_token: refresh,
      expiry: str(token.expiry),
      ...(typeof token.expires_in === "number" ? { expires_in: token.expires_in } : {}),
    },
    auth_method: "consumer",
    ...(str(blob.id_token_email) ? { id_token_email: str(blob.id_token_email) } : {}),
    ...(str(blob.project) ? { project: str(blob.project) } : {}),
  };
  return { ok: true, accessExpiresAtMs: exp, refreshHash: hash(refresh), login };
}

export function checkLoginType(provider: DeviceLoginProvider, blob: unknown): LoginCheck {
  if (!isObj(blob)) return { ok: false, reason: "blob_not_object" };
  switch (provider) {
    case "claude": return checkClaude(blob);
    case "codex": return checkCodex(blob);
    case "agy": return checkAgy(blob);
  }
}

/** Google refresh tokens stay the same across refreshes; Claude and Codex rotate theirs. */
export const REFRESH_TOKEN_ROTATES: Record<DeviceLoginProvider, boolean> = { claude: true, codex: true, agy: false };
