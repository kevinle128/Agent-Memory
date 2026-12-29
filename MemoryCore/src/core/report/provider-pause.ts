/**
 * Model-wide pause after a provider says when its quota resets.
 *
 * A provider that has used up its quota answers every call with the same
 * error until the reset (9Router: HTTP 503 with body text "Unavailable
 * (reset after 20h 58m 26s)"; others: 429 with Retry-After). Each session
 * and each worker fails on its own, so without one shared pause every
 * caller keeps calling the provider. The LLM runner records the pause here
 * and refuses calls until it ends; then one probe call checks the provider.
 */

import { parseDurationMs, parseRetryAfterMs } from "./llm-error-classifier.js";

/**
 * Longest pause. After it, one probe call checks the provider. Keep it
 * short: a router can report a stale quota lock (a reset many hours away)
 * while the upstream already serves the model again, so a long reset time
 * is not trusted.
 */
export const MAX_PROVIDER_PAUSE_MS = 15 * 60_000;

const RESET_AFTER_TEXT =
  /resets? (?:after|in)\s+((?:\d+(?:\.\d+)?\s*(?:ms|d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])\s*)+)/i;
const MAX_UNWRAP_DEPTH = 6;

/** Thrown instead of an LLM call while the model is paused. */
export class ProviderPausedError extends Error {
  constructor(readonly model: string, readonly retryAfterMs: number) {
    super(`LLM provider paused for model ${model}: quota resets in ${Math.ceil(retryAfterMs / 1000)}s; call skipped`);
    this.name = "ProviderPausedError";
  }
}

/**
 * Responses that mean "the provider cannot serve now". Only these, and 402,
 * start a pause: providers send rate-limit reset headers on every response, so a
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

/** HTTP status code carried by an error, unwrapping RetryError.lastError and cause links. */
export function providerErrorStatus(err: unknown): number | undefined {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH && cur && typeof cur === "object" && !seen.has(cur); depth++) {
    seen.add(cur);
    const e = cur as Record<string, unknown>;
    if (typeof e.statusCode === "number") return e.statusCode;
    cur = e.lastError ?? e.cause;
  }
  return undefined;
}

/**
 * When a pause ends, one call (the probe) checks the provider. The other
 * callers wait this long for its result, so they do not all call at once.
 */
export const PROBE_WAIT_MS = 60_000;

interface PauseState {
  until: number;
  /** Start time of the probe call, while it runs. */
  probeSince?: number;
}

const pauses = new Map<string, PauseState>();
/** When the last limit of a provider ended or will end; 0 before the first one. */
let lastLimitEndMs = 0;

export function lastProviderLimitEndMs(): number {
  return lastLimitEndMs;
}

function pauseKey(baseUrl: string | undefined, model: string): string {
  return `${baseUrl ?? ""} ${model}`;
}

/** Pause the model for `ms` (capped). An existing longer pause stays. */
export function pauseProvider(baseUrl: string | undefined, model: string, ms: number, nowMs: number = Date.now()): number {
  const pauseMs = Math.min(Math.max(0, ms), MAX_PROVIDER_PAUSE_MS);
  const key = pauseKey(baseUrl, model);
  const until = Math.max(pauses.get(key)?.until ?? 0, nowMs + pauseMs);
  pauses.set(key, { until });
  lastLimitEndMs = Math.max(lastLimitEndMs, until);
  return until - nowMs;
}

/**
 * Time in ms a caller must wait before it calls the model, or 0 when it
 * can call. While the probe runs, the wait is PROBE_WAIT_MS. A probe that
 * runs longer than the maximum pause is treated as lost.
 */
export function providerPauseRemainingMs(baseUrl: string | undefined, model: string, nowMs: number = Date.now()): number {
  const state = pauses.get(pauseKey(baseUrl, model));
  if (!state) return 0;
  if (state.until > nowMs) return state.until - nowMs;
  if (state.probeSince !== undefined && nowMs - state.probeSince < MAX_PROVIDER_PAUSE_MS) return PROBE_WAIT_MS;
  return 0;
}

/** Largest wait of all models (0 when no model is paused). */
export function maxProviderPauseRemainingMs(nowMs: number = Date.now()): number {
  let max = 0;
  for (const key of pauses.keys()) {
    const sep = key.indexOf(" ");
    max = Math.max(max, providerPauseRemainingMs(key.slice(0, sep), key.slice(sep + 1), nowMs));
  }
  return max;
}

/**
 * Ask to call the model. Returns the wait (> 0: do not call) and whether
 * this call is the probe after a pause. Settle every allowed call with
 * settleProviderCall.
 */
export function beginProviderCall(
  baseUrl: string | undefined,
  model: string,
  nowMs: number = Date.now(),
): { waitMs: number; probe: boolean } {
  const waitMs = providerPauseRemainingMs(baseUrl, model, nowMs);
  const state = pauses.get(pauseKey(baseUrl, model));
  if (waitMs > 0 || !state) return { waitMs, probe: false };
  state.probeSince = nowMs;
  return { waitMs: 0, probe: true };
}

/**
 * Record the result of an allowed call. A success ends the pause. A failure
 * with a provider wait, or a 402, starts a new pause. A failed probe without a wait
 * pauses the model for PROBE_WAIT_MS, so the waiting callers do not all try.
 * Returns the new pause in ms, or 0.
 */
export function settleProviderCall(
  baseUrl: string | undefined,
  model: string,
  result: { ok: true } | { ok: false; probe: boolean; resetMs: number; aborted?: boolean; httpStatus?: number },
  nowMs: number = Date.now(),
): number {
  const key = pauseKey(baseUrl, model);
  if (result.ok) {
    pauses.delete(key);
    return 0;
  }
  if (result.resetMs > 0) return pauseProvider(baseUrl, model, result.resetMs, nowMs);
  // A 429 that names no wait starts no pause here, yet it is a limit.
  if (result.httpStatus === 429) lastLimitEndMs = Math.max(lastLimitEndMs, nowMs);
  // 402 (no credit) is about payment, not about the input, and names no reset time.
  if (result.httpStatus === 402 && !(result.probe && result.aborted)) {
    return pauseProvider(baseUrl, model, MAX_PROVIDER_PAUSE_MS, nowMs);
  }
  if (result.probe) {
    if (result.aborted) {
      const state = pauses.get(key);
      if (state) delete state.probeSince;
      return 0;
    }
    if (result.httpStatus !== undefined && result.httpStatus >= 400 && result.httpStatus < 500 && result.httpStatus !== 429) {
      pauses.delete(key);
      return 0;
    }
    return pauseProvider(baseUrl, model, PROBE_WAIT_MS, nowMs);
  }
  return 0;
}

/** Clear all pauses. For tests. */
export function resetProviderPauses(): void {
  pauses.clear();
  lastLimitEndMs = 0;
}
