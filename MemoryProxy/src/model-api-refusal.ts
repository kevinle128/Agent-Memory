/**
 * Refusal of every model request. When `modelApiDisabled` is on, the proxy forwards nothing to a
 * model provider, not from a pool account and not with the credential of a user. The Devices call
 * the providers directly. Memory, hook, setup, health, bridge and admin routes keep working.
 *
 * The HTTP guard is a middleware that `createApp` registers after the last non-model route and
 * before the first model route, so a request that reaches it is a model request (or the catch-all
 * that would send it to a provider). It runs before the identity lookup, the hooks, the injection
 * and any upstream call. The Codex WebSocket upgrade does not pass through the app and calls
 * `checkModelApiUpgrade` itself.
 */
import type { MiddlewareHandler } from "hono";
import { apiKeyToKeyId, extractBearerToken } from "./opik.js";
import {
  POOL_REFUSAL_STATUS,
  createRefusalLog,
  refusalBody,
  refusalResponse,
  type PoolRefusal,
  type PoolRefusalFormat,
} from "./subscription-pool/pool-refusal.js";
import type { ProxyConfig } from "./types.js";

export const MODEL_API_REFUSAL_MESSAGE =
  "Agent Memory: the proxy no longer serves model requests. "
  + "Update the Agent Memory plugin in Paseo (Plugins → Agent Memory → Update), then restart the tool.";

const refusalLog = createRefusalLog("[model-api-refusal] model request refused");

export function isModelApiDisabled(config: ProxyConfig): boolean {
  return config.modelApiDisabled === true;
}

/** What the log line and the error body need to know about a request, without any lookup. */
export interface ModelRequestInfo {
  format: PoolRefusalFormat;
  client: string;
  /** Key id (a hash prefix, never the key) or "unknown". */
  userId: string;
  /** Path for the log. The AntiGravity path carries the key of the user, so it is cut. */
  route: string;
}

const ANTHROPIC_PATH = /(^|\/)messages(\/count_tokens)?\/?$/;

export function describeModelRequest(
  path: string,
  header: (name: string) => string | undefined,
): ModelRequestInfo {
  const segments = path.split("/").filter(Boolean);
  const first = segments[0] ?? "";
  const isAgy = first === "antigravity";
  let key: string;
  if (isAgy) {
    // `/antigravity/<space>[/analyse]/<key>/...`
    key = (segments[2] === "analyse" ? segments[3] : segments[2]) ?? "";
  } else {
    key = header("x-tdai-user-key")?.trim()
      || extractBearerToken(header("authorization"))
      || header("x-api-key")?.trim()
      || "";
  }
  return {
    format: isAgy ? "google" : ANTHROPIC_PATH.test(path) ? "anthropic" : "openai",
    client: !first || first === "v1" ? "default" : first,
    userId: key ? apiKeyToKeyId(key) : "unknown",
    route: isAgy ? "/antigravity/*" : path,
  };
}

/** The refusal to send, or null when the model API is on. Writes one log line per user and client each minute. */
export function checkModelApiRefusal(
  config: ProxyConfig,
  info: ModelRequestInfo,
  method: string,
  now: number = Date.now(),
): PoolRefusal | null {
  if (!isModelApiDisabled(config)) return null;
  refusalLog.log(info.userId, info.client, now, ` route=${method} ${info.route}`);
  return { status: POOL_REFUSAL_STATUS, body: refusalBody(info.format, MODEL_API_REFUSAL_MESSAGE) };
}

/** Same check for the Codex WebSocket upgrade, from its raw request. */
export function checkModelApiUpgrade(
  config: ProxyConfig,
  path: string,
  headers: Record<string, string | string[] | undefined>,
): PoolRefusal | null {
  if (!isModelApiDisabled(config)) return null;
  const header = (name: string): string | undefined => {
    const v = headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  return checkModelApiRefusal(config, describeModelRequest(path, header), "GET(ws)");
}

/**
 * A request that reaches this guard and is a GET, HEAD or OPTIONS is answered locally (the model
 * list) or is a 404, so only a request that can send a prompt to a provider is refused. The
 * AntiGravity model list and the `/direct` passthrough call the provider with any method.
 */
function isLocalRead(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return false;
  return !path.startsWith("/antigravity/") && !path.startsWith("/direct/");
}

export function modelApiGuard(
  config: ProxyConfig,
  /** True for a request that the model list handlers answer without a provider call. */
  isLocalAnswer: (method: string, path: string) => boolean = () => false,
): MiddlewareHandler {
  return async (c, next) => {
    if (!isModelApiDisabled(config)) return next();
    const method = c.req.method;
    const path = c.req.path;
    if (isLocalRead(method, path) || isLocalAnswer(method, path)) return next();
    const refusal = checkModelApiRefusal(config, describeModelRequest(path, (n) => c.req.header(n)), method);
    return refusal ? refusalResponse(refusal) : next();
  };
}

/** Test hook: forget the rate-limit state. */
export function resetModelApiRefusalLogState(): void {
  refusalLog.reset();
}
