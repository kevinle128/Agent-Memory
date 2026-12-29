import { afterEach, expect, it, vi } from "vitest";
import { TdaiCore } from "../../core/tdai-core.js";
import { StandaloneLLMRunner } from "./llm-runner.js";

afterEach(() => vi.unstubAllGlobals());

const llm = { baseUrl: "https://router.example/v1", apiKey: "test", model: "memory-extract" };

/** The bodies of the calls that `run` makes. The provider refuses them all, which is enough to see what was sent. */
async function sent(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{"error":{"message":"no"}}', { status: 400 }));
  vi.stubGlobal("fetch", fetchMock);
  await run().catch(() => undefined);
  expect(fetchMock).toHaveBeenCalled();
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

it.each([true, false])("sends the service tier for a model name that the SDK does not know (stream=%s)", async (stream) => {
  const run = (serviceTier?: string) => sent(() => new StandaloneLLMRunner({ config: { ...llm, stream, serviceTier } }).run({ prompt: "p", taskId: "l1" }));
  const [plain] = await run();
  const [flex] = await run("flex");
  expect(plain).not.toHaveProperty("service_tier");
  expect(flex).toEqual({ ...plain, service_tier: "flex" });
});

it("keeps the service tier in the settings that Core gives to its runners", () => {
  const resolve = (TdaiCore.prototype as unknown as { resolveRuntimeLlm(): unknown }).resolveRuntimeLlm;
  expect(resolve.call({ cfg: { llm: { ...llm, serviceTier: "flex" } } })).toMatchObject({ serviceTier: "flex" });
});
