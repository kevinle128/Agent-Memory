/** Shared builders for the device login tests. Tokens here are fake and carry no secret. */

import { randomBytes } from "node:crypto";
import type { DeviceLoginConfig } from "./config.js";

export const testConfig = (over: Partial<DeviceLoginConfig> = {}): DeviceLoginConfig => ({
  enabled: true,
  keyring: { activeId: "k1", keys: new Map([["k1", randomBytes(32)]]) },
  redisPrefix: "test:dl:",
  refreshLeadMs: 10 * 60_000,
  leaseMs: 30_000,
  leaseMaxMs: 120_000,
  heartbeatTimeoutMs: 45_000,
  noRefreshGrace: false,
  ...over,
});

export const claudeBlob = (expiresAt: number, tag = "a"): Record<string, unknown> => ({
  claudeAiOauth: { accessToken: `sk-ant-oat01-${tag}`, refreshToken: `sk-ant-ort01-${tag}`, expiresAt, scopes: ["user:inference"], subscriptionType: "max" },
});

const jwt = (exp: number): string =>
  `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;

export const codexBlob = (expMs: number): Record<string, unknown> => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: jwt(Math.floor(expMs / 1000)), refresh_token: "rt", id_token: jwt(1), account_id: "acc" },
});

export const agyBlob = (expMs: number): Record<string, unknown> => ({
  token: { access_token: "ya29.fake", token_type: "Bearer", refresh_token: "1//fake", expiry: new Date(expMs).toISOString(), expires_in: 3600 },
  auth_method: "consumer",
  id_token_email: "a@example.com",
});
