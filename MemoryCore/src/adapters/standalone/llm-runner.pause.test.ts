/**
 * The pause must start from the error the real AI SDK stream path gives for
 * a 9Router quota answer, not only from a hand-built error.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { StandaloneLLMRunner } from "./llm-runner.js";
import { MAX_PROVIDER_PAUSE_MS, ProviderPausedError, providerResetAfterMs, resetProviderPauses } from "../../core/report/provider-pause.js";

const BODY = '{"error":{"message":"[antigravity/gemini-4-hydrogen-medium] Unavailable (reset after 19h 5m 2s)"}}';

afterEach(() => resetProviderPauses());

describe("StandaloneLLMRunner stream path", () => {
  it("pauses the model after a 9Router 503 quota answer and then makes no call", async () => {
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 503, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const runner = new StandaloneLLMRunner({
      config: { baseUrl: "https://router.example/v1", apiKey: "test", model: "ag/gemini-4-hydrogen-medium", stream: true } as never,
    });

    const first = await runner.run({ prompt: "p", taskId: "l1" } as never).catch((e: unknown) => e);
    // The thrown error carries the provider answer, so callers see the wait.
    expect(providerResetAfterMs(first)).toBe(19 * 3_600_000 + 5 * 60_000 + 2_000);
    const callsAfterFirstRun = fetchMock.mock.calls.length;
    expect(callsAfterFirstRun).toBeGreaterThan(0);

    const skipped = await runner.run({ prompt: "p", taskId: "l1" } as never).catch((e: unknown) => e);
    expect(skipped).toBeInstanceOf(ProviderPausedError);
    expect((skipped as ProviderPausedError).retryAfterMs).toBeLessThanOrEqual(MAX_PROVIDER_PAUSE_MS);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirstRun);
  }, 60_000);
});
