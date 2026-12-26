/**
 * API trace 日志脱敏与序列化（多模块复用）。
 */

import { redactLogText } from "../utils/redact-log-text.js";

export const API_TRACE_SENSITIVE_KEYS = new Set([
  "password",
  "initial_password",
  "default_user_key",
  "default_key_value",
  "user_key",
  "key_value",
  "key_prefix",
  "api_key_masked",
  "granted_by_key",
  "owner_user_key",
  "creator_user_key",
  "authorization",
  "api_key",
  "token",
  "access_token",
  "refresh_token",
  "secret",
  "secret_key",
  "bearer",
  "credential",
]);

/** One spelling of a field name: `api_key`, `apiKey` and `api-key` are the same field. */
const fieldName = (name: string): string => name.toLowerCase().replace(/[_-]/g, "");
const SENSITIVE_NAMES = new Set([...API_TRACE_SENSITIVE_KEYS].map(fieldName));

/** A `*_json` field is free text that can hold any field, also a secret. */
export function isApiSensitiveField(name: string): boolean {
  const field = fieldName(name);
  return SENSITIVE_NAMES.has(field) || field.endsWith("json");
}

/** One-time secrets of the request that completes a subscription sign-in. These names are no secret elsewhere. */
export function isSignInSecretField(name: string): boolean {
  return ["code", "redirecturl", "state"].includes(fieldName(name));
}

export function truncateApiString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}…[truncated ${value.length - maxChars} chars]`;
}

export function sanitizeApiPayload(value: unknown, maxFieldChars: number, depth = 0): unknown {
  if (depth > 8) return "[max_depth]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return truncateApiString(redactLogText(value), maxFieldChars);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeApiPayload(item, maxFieldChars, depth + 1));
  }
  if (typeof value !== "object") return String(value);

  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (isApiSensitiveField(key)) {
      out[key] = "[redacted]";
      continue;
    }
    out[key] = sanitizeApiPayload(raw, maxFieldChars, depth + 1);
  }
  return out;
}

export function serializeForApiLog(value: unknown, maxFieldChars: number, maxJsonChars: number): string {
  try {
    const json = JSON.stringify(sanitizeApiPayload(value, maxFieldChars));
    if (json.length <= maxJsonChars) return json;
    return `${json.slice(0, maxJsonChars)}…[truncated ${json.length - maxJsonChars} chars]`;
  } catch {
    return "[unserializable]";
  }
}

export function redactSqlParams(params: unknown[], maxFieldChars: number): unknown[] {
  return params.map((p) => {
    if (typeof p === "string") {
      if (p.length > 32 && /^uk_|sk_|sk-mem-|Bearer /i.test(p)) return "[redacted]";
      return truncateApiString(p, maxFieldChars);
    }
    return p;
  });
}
