import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MemoryTdaiConfig } from "../../config.js";

const mocks = vi.hoisted(() => ({
  createEmbeddingService: vi.fn((config: { provider: string; model: string }) => ({
    getProviderInfo: () => ({ provider: config.provider, model: config.model }),
    embed: async (_text: string) => new Float32Array(3),
  })),
  storeInit: vi.fn((_providerInfo?: unknown) => ({ needsReindex: false })),
  reindexAll: vi.fn(async (_embedFn: (text: string) => Promise<Float32Array>) => ({ l1Count: 0, l0Count: 0 })),
}));

vi.mock("./embedding.js", () => ({
  createEmbeddingService: mocks.createEmbeddingService,
  NoopEmbeddingService: class {},
}));
vi.mock("./bm25-local.js", () => ({ createBM25Encoder: () => undefined }));
vi.mock("./sqlite/memory-store.js", () => ({
  VectorStore: class {
    init(providerInfo?: unknown) { return mocks.storeInit(providerInfo); }
    reindexAll(embedFn: (text: string) => Promise<Float32Array>) { return mocks.reindexAll(embedFn); }
    async close(): Promise<void> {}
  },
}));
vi.mock("../report/kafka-metric-producer.js", () => ({
  metricProducer: { initialize: async () => undefined },
}));

import { StorePool } from "./store-pool.js";

const logger = { info() {}, warn() {}, error() {}, debug() {} };

function memoryCfg(sendDimensions: boolean): MemoryTdaiConfig {
  return {
    bm25: { enabled: false, language: "en" },
    embedding: {
      enabled: true,
      provider: "openai",
      baseUrl: "https://embeddings.example/v1",
      apiKey: "test-key",
      model: "text-embedding-3-small",
      dimensions: 1536,
      sendDimensions,
      maxInputChars: 8000,
    },
  } as unknown as MemoryTdaiConfig;
}

describe("StorePool sqlite embedding service", () => {
  const dirs: string[] = [];

  afterEach(() => {
    mocks.createEmbeddingService.mockClear();
    mocks.storeInit.mockClear();
    mocks.reindexAll.mockClear();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("forwards sendDimensions from the embedding config (#1343)", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
    dirs.push(dataDir);
    const pool = new StorePool({ mode: "sqlite", memoryCfg: memoryCfg(false), dataDir, logger });

    await pool.getStore("tenant-a", null);

    expect(mocks.createEmbeddingService).toHaveBeenCalledTimes(1);
    expect(mocks.createEmbeddingService.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      sendDimensions: false,
    });
  });

  it("uses the web-managed configuration and recreates on model changes", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
    dirs.push(dataDir);
    let model = "text-embedding-3-small";
    const pool = new StorePool({
      mode: "sqlite",
      memoryCfg: memoryCfg(true),
      dataDir,
      logger,
      resolveEmbeddingConfig: async () => ({
        provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "runtime-key",
        model, dimensions: 3,
      }),
    });

    await pool.getStore("tenant-runtime", null);
    expect(mocks.createEmbeddingService.mock.calls[0]?.[0]).toMatchObject({ apiKey: "runtime-key", dimensions: 3 });
    model = "text-embedding-3-large";
    await pool.getStore("tenant-runtime", null);
    expect(mocks.createEmbeddingService).toHaveBeenCalledTimes(2);
    expect(mocks.createEmbeddingService.mock.calls[1]?.[0]).toMatchObject({ model });
    expect(mocks.storeInit.mock.calls[0]?.[0]).toEqual({ provider: "openai", model: "text-embedding-3-small" });
    expect(mocks.storeInit.mock.calls[1]?.[0]).toEqual({ provider: "openai", model: "text-embedding-3-large" });
  });

  it("reindexes existing records when init resets the vectors", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
    dirs.push(dataDir);
    const pool = new StorePool({
      mode: "sqlite",
      memoryCfg: memoryCfg(true),
      dataDir,
      logger,
      resolveEmbeddingConfig: async () => ({
        provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "runtime-key",
        model: "text-embedding-3-small", dimensions: 3,
      }),
    });

    mocks.storeInit.mockReturnValueOnce({ needsReindex: true });
    await pool.getStore("tenant-reindex", null);
    expect(mocks.reindexAll).toHaveBeenCalledTimes(1);
    const embedFn = mocks.reindexAll.mock.calls[0]?.[0];
    expect(await embedFn?.("hello")).toBeInstanceOf(Float32Array);
    await pool.closeAll();
  });

  it("cancels a pending reindex when the embedding config changes", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
    dirs.push(dataDir);
    let model = "text-embedding-3-small";
    const pool = new StorePool({
      mode: "sqlite",
      memoryCfg: memoryCfg(true),
      dataDir,
      logger,
      resolveEmbeddingConfig: async () => ({
        provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "runtime-key",
        model, dimensions: 3,
      }),
    });
    pool.setGraceCloseDelay(0);

    // The old embedding request stays in flight until the config changed.
    let releaseOld!: () => void;
    const oldBlocked = new Promise<void>((resolve) => { releaseOld = resolve; });
    mocks.createEmbeddingService.mockImplementationOnce((config) => ({
      getProviderInfo: () => ({ provider: config.provider, model: config.model }),
      embed: async (_text: string) => { await oldBlocked; return new Float32Array(3); },
    }));
    const oldResults: string[] = [];
    mocks.reindexAll.mockImplementationOnce(async (embedFn) => {
      const pending = embedFn("in-flight");
      await oldBlocked;
      for (const p of [pending, embedFn("next")]) {
        await p.then(() => oldResults.push("written"), () => oldResults.push("cancelled"));
      }
      return { l1Count: 0, l0Count: 0 };
    });

    mocks.storeInit.mockReturnValueOnce({ needsReindex: true });
    await pool.getStore("tenant-race", null);
    model = "text-embedding-3-large";
    mocks.storeInit.mockReturnValueOnce({ needsReindex: true });
    await pool.getStore("tenant-race", null);
    releaseOld();
    await pool.closeAll();

    expect(mocks.reindexAll).toHaveBeenCalledTimes(2);
    expect(oldResults).toEqual(["cancelled", "cancelled"]);
    const newEmbedFn = mocks.reindexAll.mock.calls[1]?.[0];
    await expect(newEmbedFn?.("hello")).rejects.toThrow(/cancelled/);
  });

  it("does not reindex when init keeps the vectors", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
    dirs.push(dataDir);
    const pool = new StorePool({ mode: "sqlite", memoryCfg: memoryCfg(true), dataDir, logger });

    await pool.getStore("tenant-noreindex", null);
    expect(mocks.reindexAll).not.toHaveBeenCalled();
  });

  it("recreates the web-managed store when only the API key changes", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
    dirs.push(dataDir);
    let apiKey = "old-key";
    const pool = new StorePool({
      mode: "sqlite",
      memoryCfg: memoryCfg(true),
      dataDir,
      logger,
      resolveEmbeddingConfig: async () => ({
        provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey,
        model: "text-embedding-3-small", dimensions: 3,
      }),
    });

    await pool.getStore("tenant-key", null);
    await pool.getStore("tenant-key", null);
    expect(mocks.createEmbeddingService).toHaveBeenCalledTimes(1);
    apiKey = "new-key";
    await pool.getStore("tenant-key", null);
    expect(mocks.createEmbeddingService).toHaveBeenCalledTimes(2);
    expect(mocks.createEmbeddingService.mock.calls[1]?.[0]).toMatchObject({ apiKey: "new-key" });
  });

  it("keeps sendDimensions enabled when the config says so", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
    dirs.push(dataDir);
    const pool = new StorePool({ mode: "sqlite", memoryCfg: memoryCfg(true), dataDir, logger });

    await pool.getStore("tenant-b", null);

    expect(mocks.createEmbeddingService.mock.calls[0]?.[0]).toMatchObject({ sendDimensions: true });
  });
});
