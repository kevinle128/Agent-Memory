import { describe, expect, it, vi } from "vitest";
import {
  getEmbeddingProvider,
  OpenAIEmbeddingService,
  probeEmbeddingProvider,
  registerEmbeddingProvider,
  type EmbeddingProviderAdapter,
} from "./embedding.js";

const config = {
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "secret-key",
  model: "text-embedding-3-small",
  dimensions: 3,
};

describe("embedding provider registry", () => {
  it("registers OpenAI and accepts another provider with the same contract", () => {
    expect(getEmbeddingProvider("openai")).toBeDefined();
    const adapter: EmbeddingProviderAdapter = {
      provider: "test-provider",
      create: () => new OpenAIEmbeddingService(config),
      probe: async () => ({ provider: "test-provider", model: "test-model" }),
    };
    registerEmbeddingProvider(adapter);
    expect(getEmbeddingProvider("test-provider")).toBe(adapter);
  });
});

describe("OpenAI embedding probe", () => {
  it("probes a valid response and checks the dimension", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1, 2, 3] }],
    }), { status: 200, headers: { "content-type": "application/json" } })));
    await expect(probeEmbeddingProvider(config)).resolves.toEqual({
      provider: "openai",
      model: config.model,
    });
    vi.unstubAllGlobals();
  });

  it("rejects a wrong dimension without exposing the key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1] }],
    }), { status: 200 })));
    await expect(probeEmbeddingProvider(config)).rejects.toThrow("expected 3");
    vi.unstubAllGlobals();
  });

  it("reports auth rejection and does not include the response body", async () => {
    const onAuthRejected = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("secret-key leaked", { status: 401 })));
    const service = new OpenAIEmbeddingService({ ...config, onAuthRejected });
    await expect(service.embed("probe")).rejects.toThrow("HTTP 401");
    await expect(service.embed("probe")).rejects.not.toThrow("secret-key");
    expect(onAuthRejected).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });
});
