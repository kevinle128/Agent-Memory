import { APICallError, NoOutputGeneratedError, RetryError } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginProviderCall,
  lastProviderLimitEndMs,
  MAX_PROVIDER_PAUSE_MS,
  maxProviderPauseRemainingMs,
  pauseProvider,
  PROBE_WAIT_MS,
  ProviderPausedError,
  providerPauseRemainingMs,
  providerResetAfterMs,
  resetProviderPauses,
  settleProviderCall,
} from "./provider-pause.js";

const generateText = vi.hoisted(() => vi.fn());
vi.mock("ai", async (importOriginal) => ({ ...(await importOriginal<typeof import("ai")>()), generateText }));

const { StandaloneLLMRunner } = await import("../../adapters/standalone/llm-runner.js");

/** The error the AI SDK gives when 9Router answers a used-up quota. */
function quotaError(body: string, headers?: Record<string, string>): Error {
  const apiError = new APICallError({
    message: "Service Unavailable",
    url: "https://router.example/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 503,
    responseHeaders: headers,
    responseBody: body,
  });
  // StandaloneLLMRunner throws this shape on the stream path: the SDK's
  // NoOutputGeneratedError with the stream error (the SDK RetryError) as cause.
  const retry = new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [apiError, apiError, apiError] });
  const err = new NoOutputGeneratedError();
  Object.defineProperty(err, "cause", { value: retry });
  return err;
}

const HOUR = 3_600_000;
const NINE_ROUTER_BODY = '{"error":{"message":"[antigravity/gemini-4-hydrogen-medium] Unavailable (reset after 20h 58m 26s)"}}';

afterEach(() => resetProviderPauses());

describe("providerResetAfterMs", () => {
  it("reads 'reset after 20h 58m 26s' from the response body under the cause link", () => {
    expect(providerResetAfterMs(quotaError(NINE_ROUTER_BODY))).toBe(20 * HOUR + 58 * 60_000 + 26_000);
  });

  it("reads a Retry-After header and keeps the larger of header and body", () => {
    expect(providerResetAfterMs(quotaError("{}", { "retry-after": "120" }))).toBe(120_000);
    expect(providerResetAfterMs(quotaError('{"error":{"message":"reset after 5m"}}', { "retry-after": "10" }))).toBe(300_000);
  });

  it("ignores reset headers and text on a response that is not 429, 503 or 529", () => {
    const badInput = new APICallError({
      message: "Bad Request",
      url: "https://router.example/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 400,
      responseHeaders: { "x-ratelimit-reset-tokens": "6m0s", "retry-after": "30" },
      responseBody: '{"error":{"message":"reset after 1h"}}',
    });
    expect(providerResetAfterMs(badInput)).toBe(0);
    expect(providerResetAfterMs(new Error("Unavailable (reset after 1h)"))).toBe(0);
  });

  it("reads the remaining pause of a ProviderPausedError and 0 for other errors", () => {
    expect(providerResetAfterMs(new ProviderPausedError("m", 42_000))).toBe(42_000);
    expect(providerResetAfterMs(quotaError('{"error":{"message":"Service Unavailable"}}'))).toBe(0);
    expect(providerResetAfterMs(new Error("fetch failed"))).toBe(0);
    expect(providerResetAfterMs(undefined)).toBe(0);
  });

  it("parses spaced durations, day units, and ignores non-matching unit words like months", () => {
    expect(providerResetAfterMs(quotaError('{"error":{"message":"reset after 30 s"}}'))).toBe(30_000);
    expect(providerResetAfterMs(quotaError('{"error":{"message":"reset in 60 seconds"}}'))).toBe(60_000);
    expect(providerResetAfterMs(quotaError('{"error":{"message":"reset after 2d 5h 10m"}}'))).toBe(
      2 * 86_400_000 + 5 * HOUR + 10 * 60_000,
    );
    expect(providerResetAfterMs(quotaError('{"error":{"message":"reset in 2 months"}}'))).toBe(0);
  });
});

describe("provider pause store", () => {
  it("caps a pause at 15 minutes, keeps a longer pause and ends it on time", () => {
    // A router can report a stale quota lock many hours away, so a long reset is not trusted.
    expect(MAX_PROVIDER_PAUSE_MS).toBe(15 * 60_000);
    const now = 1_000_000;
    expect(pauseProvider("u", "m", 21 * HOUR, now)).toBe(MAX_PROVIDER_PAUSE_MS);
    expect(pauseProvider("u", "m", 60_000, now)).toBe(MAX_PROVIDER_PAUSE_MS);
    expect(providerPauseRemainingMs("u", "m", now + 1_000)).toBe(MAX_PROVIDER_PAUSE_MS - 1_000);
    expect(providerPauseRemainingMs("u", "other", now)).toBe(0);
    expect(providerPauseRemainingMs("u", "m", now + MAX_PROVIDER_PAUSE_MS)).toBe(0);
  });
});

describe("probe after a pause", () => {
  const now = 1_000_000;
  const after = now + 60_001;

  it("lets one caller through when the pause ends and keeps the others waiting until it settles", () => {
    pauseProvider("u", "m", 60_000, now);
    expect(beginProviderCall("u", "m", now + 1_000)).toEqual({ waitMs: 59_000, probe: false });

    expect(beginProviderCall("u", "m", after)).toEqual({ waitMs: 0, probe: true });
    expect(beginProviderCall("u", "m", after)).toEqual({ waitMs: PROBE_WAIT_MS, probe: false });
    expect(maxProviderPauseRemainingMs(after)).toBe(PROBE_WAIT_MS);

    settleProviderCall("u", "m", { ok: true }, after + 10);
    expect(beginProviderCall("u", "m", after + 20)).toEqual({ waitMs: 0, probe: false });
    expect(maxProviderPauseRemainingMs(after + 20)).toBe(0);
  });

  it("starts a new pause when the probe fails, with the provider wait or the probe wait", () => {
    pauseProvider("u", "m", 60_000, now);
    expect(beginProviderCall("u", "m", after).probe).toBe(true);
    expect(settleProviderCall("u", "m", { ok: false, probe: true, resetMs: 0 }, after)).toBe(PROBE_WAIT_MS);
    expect(beginProviderCall("u", "m", after + 1).waitMs).toBe(PROBE_WAIT_MS - 1);

    const later = after + PROBE_WAIT_MS + 1;
    expect(beginProviderCall("u", "m", later).probe).toBe(true);
    expect(settleProviderCall("u", "m", { ok: false, probe: true, resetMs: 5 * 60_000 }, later)).toBe(5 * 60_000);
  });

  it("does not pause on a failure without a wait when no probe runs", () => {
    expect(settleProviderCall("u", "m", { ok: false, probe: false, resetMs: 0 }, now)).toBe(0);
    expect(beginProviderCall("u", "m", now)).toEqual({ waitMs: 0, probe: false });
  });

  it("lets a new probe through when the old probe never settles", () => {
    pauseProvider("u", "m", 60_000, now);
    expect(beginProviderCall("u", "m", after).probe).toBe(true);
    expect(beginProviderCall("u", "m", after + MAX_PROVIDER_PAUSE_MS).probe).toBe(true);
  });

  it("releases the probe without re-pausing when the caller aborts, and clears the pause on non-429 4xx", () => {
    pauseProvider("u", "m", 60_000, now);
    expect(beginProviderCall("u", "m", after)).toEqual({ waitMs: 0, probe: true });
    expect(settleProviderCall("u", "m", { ok: false, probe: true, resetMs: 0, aborted: true }, after + 10)).toBe(0);
    // Next caller immediately becomes the probe instead of waiting PROBE_WAIT_MS.
    expect(beginProviderCall("u", "m", after + 20)).toEqual({ waitMs: 0, probe: true });
    // A 400 bad-input error proves the provider is serving again, so the pause clears.
    expect(settleProviderCall("u", "m", { ok: false, probe: true, resetMs: 0, httpStatus: 400 }, after + 30)).toBe(0);
    expect(beginProviderCall("u", "m", after + 40)).toEqual({ waitMs: 0, probe: false });
  });
});

describe("a provider without credit (HTTP 402)", () => {
  const now = 1_000_000;
  const after = now + 60_001;
  const refused = { ok: false, resetMs: 0, httpStatus: 402 } as const;

  it("pauses the model for the maximum time after a normal call", () => {
    expect(settleProviderCall("u", "m", { ...refused, probe: false }, now)).toBe(MAX_PROVIDER_PAUSE_MS);
    expect(providerPauseRemainingMs("u", "m", now + 1)).toBe(MAX_PROVIDER_PAUSE_MS - 1);
  });

  it("pauses the model for the maximum time after a probe", () => {
    pauseProvider("u", "m", 60_000, now);
    expect(beginProviderCall("u", "m", after).probe).toBe(true);
    expect(settleProviderCall("u", "m", { ...refused, probe: true }, after)).toBe(MAX_PROVIDER_PAUSE_MS);
    expect(beginProviderCall("u", "m", after + 1).waitMs).toBe(MAX_PROVIDER_PAUSE_MS - 1);
  });

  it("ends the pause when a later call succeeds", () => {
    settleProviderCall("u", "m", { ...refused, probe: false }, now);
    const end = now + MAX_PROVIDER_PAUSE_MS + 1;
    expect(beginProviderCall("u", "m", end)).toEqual({ waitMs: 0, probe: true });
    settleProviderCall("u", "m", { ok: true }, end);
    expect(beginProviderCall("u", "m", end + 1)).toEqual({ waitMs: 0, probe: false });
  });

  it("does not pause when the caller aborted the probe", () => {
    pauseProvider("u", "m", 60_000, now);
    expect(beginProviderCall("u", "m", after).probe).toBe(true);
    expect(settleProviderCall("u", "m", { ...refused, probe: true, aborted: true }, after)).toBe(0);
    expect(beginProviderCall("u", "m", after + 1)).toEqual({ waitMs: 0, probe: true });
  });

  it.each([400, 404])("does not pause on status %i", (httpStatus) => {
    expect(settleProviderCall("u", "m", { ok: false, probe: false, resetMs: 0, httpStatus }, now)).toBe(0);
    pauseProvider("u", "m", 60_000, now);
    expect(beginProviderCall("u", "m", after).probe).toBe(true);
    expect(settleProviderCall("u", "m", { ok: false, probe: true, resetMs: 0, httpStatus }, after)).toBe(0);
    expect(beginProviderCall("u", "m", after + 1)).toEqual({ waitMs: 0, probe: false });
  });
});

describe("the time of the last limit", () => {
  const now = 1_000_000;
  const failed = { ok: false, probe: false, resetMs: 0 } as const;

  it("is the end of the latest pause, and stays after a good call ends the pause", () => {
    expect(lastProviderLimitEndMs()).toBe(0);
    expect(pauseProvider("u", "m", 5 * 60_000, now)).toBe(5 * 60_000);
    pauseProvider("u", "other", 60_000, now);
    expect(lastProviderLimitEndMs()).toBe(now + 5 * 60_000);
    settleProviderCall("u", "m", { ok: true }, now + 5 * 60_000 + 1);
    expect(lastProviderLimitEndMs()).toBe(now + 5 * 60_000);
    resetProviderPauses();
    expect(lastProviderLimitEndMs()).toBe(0);
  });

  it("is the moment of a 429 that names no wait", () => {
    expect(settleProviderCall("u", "m", { ...failed, httpStatus: 429 }, now)).toBe(0);
    expect(lastProviderLimitEndMs()).toBe(now);
    expect(beginProviderCall("u", "m", now)).toEqual({ waitMs: 0, probe: false });
  });

  it.each([400, 500, 503, undefined])("is not set by status %s without a wait", (httpStatus) => {
    expect(settleProviderCall("u", "m", { ...failed, httpStatus }, now)).toBe(0);
    expect(lastProviderLimitEndMs()).toBe(0);
  });

  it("is the end of the pause that a 429 with a wait or a 402 starts", () => {
    expect(settleProviderCall("u", "m", { ...failed, resetMs: 30_000, httpStatus: 429 }, now)).toBe(30_000);
    expect(lastProviderLimitEndMs()).toBe(now + 30_000);
    expect(settleProviderCall("u", "m", { ...failed, httpStatus: 402 }, now)).toBe(MAX_PROVIDER_PAUSE_MS);
    expect(lastProviderLimitEndMs()).toBe(now + MAX_PROVIDER_PAUSE_MS);
  });
});

describe("StandaloneLLMRunner provider pause", () => {
  const config = { baseUrl: "https://router.example/v1", apiKey: "test", model: "ag/gemini-4-hydrogen-medium" };

  it("skips the call while the model is paused after a quota reset error", async () => {
    generateText.mockRejectedValueOnce(quotaError(NINE_ROUTER_BODY));
    const runner = new StandaloneLLMRunner({ config: config as never });
    const other = new StandaloneLLMRunner({ config: config as never });

    await expect(runner.run({ prompt: "p", taskId: "l1" } as never)).rejects.toThrow("No output generated");
    // Another runner of the same model (for example the skill extractor) is paused too.
    const skipped = await other.run({ prompt: "p", taskId: "skill" } as never).catch((e: unknown) => e);
    expect(skipped).toBeInstanceOf(ProviderPausedError);
    // The provider said 20h 58m 26s; the pause is capped.
    expect((skipped as ProviderPausedError).retryAfterMs).toBeGreaterThan(MAX_PROVIDER_PAUSE_MS - 5_000);
    expect((skipped as ProviderPausedError).retryAfterMs).toBeLessThanOrEqual(MAX_PROVIDER_PAUSE_MS);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("skips the call while the model is paused after a 402", async () => {
    generateText.mockRejectedValueOnce(new APICallError({
      message: "Payment Required", url: `${config.baseUrl}/chat/completions`, requestBodyValues: {}, statusCode: 402,
    }));
    const runner = new StandaloneLLMRunner({ config: config as never });
    await expect(runner.run({ prompt: "p", taskId: "l1" } as never)).rejects.toThrow("Payment Required");
    await expect(runner.run({ prompt: "p", taskId: "l1" } as never)).rejects.toBeInstanceOf(ProviderPausedError);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("keeps calling when the error gives no reset time", async () => {
    generateText.mockRejectedValueOnce(quotaError('{"error":{"message":"Service Unavailable"}}'));
    generateText.mockResolvedValueOnce({ text: "ok", totalUsage: undefined, steps: [] });
    const runner = new StandaloneLLMRunner({ config: config as never });
    await expect(runner.run({ prompt: "p", taskId: "l1" } as never)).rejects.toThrow();
    await expect(runner.run({ prompt: "p", taskId: "l1" } as never)).resolves.toBe("ok");
    expect(generateText).toHaveBeenCalledTimes(2);
  });
});
