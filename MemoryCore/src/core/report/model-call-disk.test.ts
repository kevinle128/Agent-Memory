/** The records stop on a nearly full disk, say it once, and go on when there is room again. */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../../config.js";
import { TdaiGateway } from "../../gateway/server.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { DEFAULT_LLM_CALL_LOG_CONFIG, LlmCallRecordingRunner, modelCallsWritten } from "./llm-call-recorder.js";
import { MODEL_CALLS_FILE } from "./model-call-store.js";
import { modelCall, queryModelCalls } from "./model-call-test-support.js";

const disk = vi.hoisted(() => ({ freeGb: 100, looks: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, statfsSync: () => (disk.looks++, { bsize: 4096, bavail: (disk.freeGb * 1024 ** 3) / 4096 }) };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-call-disk-"));
  disk.freeGb = 100;
  disk.looks = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(async () => {
  await modelCallsWritten();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

// The lines about the disk only: a busy machine also gives the line of a slow write.
const DISK_LINE = /^\[model-calls\] (no more calls|calls are kept)/;
const aMinuteLater = () => vi.setSystemTime(Date.now() + 60_001);
const count = () => Number(queryModelCalls(dir, "SELECT COUNT(*) AS n FROM model_calls")[0]!.n);

describe("the records on a nearly full disk", () => {
  it("stop below 20 GB with one warning and go on with one line, while every call gets its answer", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const store = new VectorStore(join(dir, "vectors.db"), 0, logger);
    store.init();
    const runner = new LlmCallRecordingRunner({ run: async () => "answer" }, {
      config: { ...DEFAULT_LLM_CALL_LOG_CONFIG, keepTextStages: ["memory.l1-extract"] },
      getStore: () => store, getInstanceId: () => "inst-1", logger,
    });
    const hundred = async () => {
      const calls = Array.from({ length: 100 }, () => runner.run({ taskId: "x", traceName: "memory.l1-extract", prompt: "p" }));
      expect(await Promise.all(calls)).toEqual(Array(100).fill("answer"));
      await modelCallsWritten();
    };
    const said = () => [logger.warn, logger.info].map((log) => log.mock.calls.flat().filter((m) => DISK_LINE.test(String(m))));
    logger.warn.mockClear();
    logger.info.mockClear();

    await hundred();
    expect(count()).toBe(100);
    expect(store.modelCallState()).toBe("on");
    expect(disk.looks).toBe(1);

    disk.freeGb = 19.5;
    aMinuteLater();
    await hundred();
    expect(count()).toBe(100);
    expect(store.modelCallState()).toBe("stopped_low_disk");
    expect(said()).toEqual([[expect.stringContaining("19.5 GB")], []]);

    disk.freeGb = 20;
    aMinuteLater();
    await hundred();
    expect(count()).toBe(200);
    expect(store.modelCallState()).toBe("on");
    expect(said()).toEqual([[expect.any(String)], [expect.stringContaining("20.0 GB")]]);
    store.close();
  }, 30_000);

  it("are said once when two stores keep into one file", () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const stores = [0, 1].map(() => new VectorStore(join(dir, "vectors.db"), 0, logger));
    stores.forEach((s) => s.init());
    logger.warn.mockClear();
    disk.freeGb = 1;
    expect(stores.map((s) => s.modelCallState())).toEqual(["stopped_low_disk", "stopped_low_disk"]);
    expect(logger.warn.mock.calls.flat().filter((m) => DISK_LINE.test(String(m)))).toHaveLength(1);
    stores.forEach((s) => s.close());
  });

  it("make no file, and leave a deletion working", async () => {
    disk.freeGb = 1;
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();
    store.keepModelCall(modelCall());
    expect(existsSync(join(dir, MODEL_CALLS_FILE))).toBe(false);
    disk.freeGb = 100;
    aMinuteLater();
    store.keepModelCall(modelCall());
    disk.freeGb = 1;
    aMinuteLater();
    await store.deleteModelCalls("team", ["team-1"], { create: true });
    expect(count()).toBe(0);
    store.close();
  });
});

describe("/health of the gateway", () => {
  const start = async (keepTextStages: string[]) => {
    vi.stubEnv("TDAI_METADATA_SQLITE_BASE_DIR", join(dir, "metadata"));
    const gateway = new TdaiGateway({
      deployMode: "standalone", instanceId: "default", server: { port: 0, host: "127.0.0.1" }, data: { baseDir: dir },
      memory: parseConfig({ llmCallLog: { keepTextStages } }),
    });
    await gateway.start();
    const state = async () => {
      const { port } = (gateway as unknown as { server: { address(): { port: number } } }).server.address();
      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { services: { modelCalls: string } };
      return health.services.modelCalls;
    };
    return { gateway, state };
  };

  it("shows whether the records are on or stopped", async () => {
    const { gateway, state } = await start(["memory.l1-extract"]);
    try {
      expect(await state()).toBe("on");
      disk.freeGb = 1;
      aMinuteLater();
      expect(await state()).toBe("stopped_low_disk");
    } finally {
      await gateway.stop();
      vi.unstubAllEnvs();
    }
  });

  it.each([["no stage", []], ["only a stage that is not accepted", ["memory.scene"]]])("shows off with %s", async (_name, stages) => {
    const { gateway, state } = await start(stages);
    try {
      expect(await state()).toBe("off");
    } finally {
      await gateway.stop();
      vi.unstubAllEnvs();
    }
  });
});
