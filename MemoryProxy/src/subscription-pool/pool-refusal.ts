/**
 * Refusal of subscription pool traffic. When `subscriptionPool.poolViaProxyDisabled` is on, the
 * Devices call the providers directly with the logins that Core pushes to them, so the proxy must
 * not serve a request from a pool account. Each runner calls this check at the point where it
 * knows that the request is pool-served, before it picks an account or calls the upstream.
 */
import type { ProxyConfig } from "../types.js";

/** Wire format of the error body: the one the client of the route can show to the user. */
export type PoolRefusalFormat = "anthropic" | "openai" | "google";

export const POOL_REFUSAL_STATUS = 403;

export const POOL_REFUSAL_MESSAGE =
  "Agent Memory: the team subscription pool is no longer served through the proxy. "
  + "Update the Agent Memory plugin in Paseo (Plugins → Agent Memory → Update), then restart the tool.";

export interface PoolRefusalContext {
  format: PoolRefusalFormat;
  /** Identity of the caller for the log line: a user id or a key id, never a key. */
  userId: string | null | undefined;
  /** Client type for the log line, for example "claude-code", "codex", "antigravity". */
  client: string;
}

export interface PoolRefusal {
  status: typeof POOL_REFUSAL_STATUS;
  body: Record<string, unknown>;
}

export function isPoolViaProxyDisabled(config: ProxyConfig): boolean {
  return config.subscriptionPool?.poolViaProxyDisabled === true;
}

function refusalBody(format: PoolRefusalFormat): Record<string, unknown> {
  switch (format) {
    case "anthropic":
      return { type: "error", error: { type: "permission_error", message: POOL_REFUSAL_MESSAGE } };
    case "openai":
      return { error: { type: "permission_error", code: "plugin_update_required", message: POOL_REFUSAL_MESSAGE } };
    case "google":
      return { error: { code: POOL_REFUSAL_STATUS, status: "PERMISSION_DENIED", message: POOL_REFUSAL_MESSAGE } };
  }
}

// One log line per user and client in each window. The count of the refusals in between is on the next line.
const LOG_WINDOW_MS = 60_000;
const MAX_TRACKED = 1000;
const lastLogged = new Map<string, { at: number; suppressed: number }>();

function logRefusal(userId: string, client: string, now: number): void {
  const key = `${userId}\u0000${client}`;
  const entry = lastLogged.get(key);
  if (entry && now - entry.at < LOG_WINDOW_MS) {
    entry.suppressed += 1;
    return;
  }
  if (!entry && lastLogged.size >= MAX_TRACKED) {
    for (const [k, v] of lastLogged) if (now - v.at >= LOG_WINDOW_MS) lastLogged.delete(k);
    if (lastLogged.size >= MAX_TRACKED) lastLogged.clear();
  }
  const suppressed = entry?.suppressed ?? 0;
  lastLogged.set(key, { at: now, suppressed: 0 });
  console.warn(
    `[pool-refusal] pool request refused user=${userId} client=${client}`
    + (suppressed > 0 ? ` repeated=${suppressed}` : ""),
  );
}

/** The refusal to send, or null when pool traffic through the proxy is still allowed. */
export function checkPoolRefusal(config: ProxyConfig, ctx: PoolRefusalContext, now: number = Date.now()): PoolRefusal | null {
  if (!isPoolViaProxyDisabled(config)) return null;
  logRefusal(ctx.userId || "unknown", ctx.client, now);
  return { status: POOL_REFUSAL_STATUS, body: refusalBody(ctx.format) };
}

/** Same check, as a ready HTTP response. */
export function poolRefusalResponse(config: ProxyConfig, ctx: PoolRefusalContext): Response | null {
  const refusal = checkPoolRefusal(config, ctx);
  if (!refusal) return null;
  return new Response(JSON.stringify(refusal.body), {
    status: refusal.status,
    headers: { "content-type": "application/json" },
  });
}

/** Test hook: forget the rate-limit state. */
export function resetPoolRefusalLogState(): void {
  lastLogged.clear();
}
