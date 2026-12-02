/**
 * Model-wide pause after a provider says when its quota resets.
 *
 * A provider that has used up its quota answers every call with the same
 * error until the reset (9Router: HTTP 503 with body text "Unavailable
 * (reset after 20h 58m 26s)"; others: 429 with Retry-After). Each session
 * and each worker fails on its own, so without one shared pause every
 * caller keeps calling the provider. The LLM runner records the pause here
 * and refuses calls until it ends.
 */

import { parseDurationMs, parseRetryAfterMs } from "./llm-error-classifier.js";

/**
 * Longest pause. After it, one call checks the provider again. Keep it
 * short: a router can report a stale quota lock (a reset many hours away)
 * while the upstream already serves the model again, so a long reset time
 * is not trusted.
 */
export const MAX_PROVIDER_PAUSE_MS = 15 * 60_000;

const RESET_AFTER_TEXT = /resets? (?:after|in)\s+((?:\d+(?:\.\d+)?\s*(?:ms|h|m|s)\s*)+)/i;
const MAX_UNWRAP_DEPTH = 6;

/** Thrown instead of an LLM call while the model is paused. */
export class ProviderPausedError extends Error {
  constructor(readonly model: string, readonly retryAfterMs: number) {
    super(`LLM provider paused for model ${model}: quota resets in ${Math.ceil(retryAfterMs / 1000)}s; call skipped`);
    this.name = "ProviderPausedError";
  }
}

/**
 * Responses that mean "the provider cannot serve now". Only these start a
 * pause: providers send rate-limit reset headers on every response, so a
 * 400 for one bad input must not pause the model for all callers.
 */
const PAUSE_STATUSES: ReadonlySet<number> = new Set([429, 503, 529]);

/**
 * Wait the provider asked for, in ms, or 0 when it gave none. Reads the
 * Retry-After family of headers and a "reset after 1h 2m 3s" text in the
 * response body of a 429/503/529 response, through RetryError.lastError and
 * cause links. A ProviderPausedError gives its remaining pause.
 */
export function providerResetAfterMs(err: unknown, nowMs: number = Date.now()): number {
  let best = 0;
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH && cur && typeof cur === "object" && !seen.has(cur); depth++) {
    seen.add(cur);
    const e = cur as Record<string, unknown>;
    if (e.name === "ProviderPausedError" && typeof e.retryAfterMs === "number") {
      best = Math.max(best, e.retryAfterMs);
    } else if (typeof e.statusCode === "number" && PAUSE_STATUSES.has(e.statusCode)) {
      best = Math.max(best, parseRetryAfterMs(e.responseHeaders, nowMs));
      const m = typeof e.responseBody === "string" ? RESET_AFTER_TEXT.exec(e.responseBody) : null;
      if (m) best = Math.max(best, parseDurationMs(m[1]!));
    }
    cur = e.lastError ?? e.cause;
  }
  return best;
}

const pausedUntil = new Map<string, number>();

function pauseKey(baseUrl: string | undefined, model: string): string {
  return `${baseUrl ?? ""} ${model}`;
}

/** Pause the model for `ms` (capped). An existing longer pause stays. */
export function pauseProvider(baseUrl: string | undefined, model: string, ms: number, nowMs: number = Date.now()): number {
  const pauseMs = Math.min(Math.max(0, ms), MAX_PROVIDER_PAUSE_MS);
  const key = pauseKey(baseUrl, model);
  const until = Math.max(pausedUntil.get(key) ?? 0, nowMs + pauseMs);
  pausedUntil.set(key, until);
  return until - nowMs;
}

/** Remaining pause of the model in ms, or 0 when it is not paused. */
export function providerPauseRemainingMs(baseUrl: string | undefined, model: string, nowMs: number = Date.now()): number {
  const key = pauseKey(baseUrl, model);
  const until = pausedUntil.get(key);
  if (until === undefined) return 0;
  if (until <= nowMs) {
    pausedUntil.delete(key);
    return 0;
  }
  return until - nowMs;
}

/** Clear all pauses. For tests. */
export function resetProviderPauses(): void {
  pausedUntil.clear();
}
