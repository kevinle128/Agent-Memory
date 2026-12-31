import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../../config.js";
import { ask } from "../../skill-suggestions/model.js";
import { sourceRunner } from "../../skill-suggestions/source-runner.js";
import { extractL1Memories } from "../record/l1-extractor.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { LLMRunner, LLMRunParams } from "../types.js";
import {
  DEFAULT_LLM_CALL_LOG_CONFIG, keepModelCall, LlmCallRecordingRunner, modelCallsWritten, waitForModelCalls, warnUnknownModelCallStages,
  type LlmCallRecorderOptions,
} from "./llm-call-recorder.js";
import type { LlmCallStore } from "./llm-call-types.js";
import { MODEL_CALLS_FILE } from "./model-call-store.js";
import { modelCall, queryModelCalls, storedCalls } from "./model-call-test-support.js";

// Whether a record is written depends on the free space, so no test may depend on the disk of its machine.
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ bsize: 4096, bavail: 1e9 }) }));

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const HEX40 = "0123456789abcdef".repeat(3).slice(0, 40);

let dir: string;
let store: VectorStore;
type Log = ReturnType<typeof vi.fn<(message: string) => void>>;
let logger: { warn: Log; debug: Log };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-call-recorder-"));
  store = new VectorStore(join(dir, "vectors.db"), 0);
  store.init();
  logger = { warn: vi.fn<(message: string) => void>(), debug: vi.fn<(message: string) => void>() };
});
afterEach(async () => {
  await modelCallsWritten();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const callLog = (over: Partial<typeof DEFAULT_LLM_CALL_LOG_CONFIG> = {}, getStore: LlmCallRecorderOptions["getStore"] = () => store): LlmCallRecorderOptions => ({
  config: { ...DEFAULT_LLM_CALL_LOG_CONFIG, keepTextStages: ["memory.l1-extract"], ...over }, getStore, getInstanceId: () => "inst-1", logger,
});

const runnerOf = (answer: (p: LLMRunParams) => Promise<string> | string): LLMRunner => ({ modelName: "model-x", run: async (p) => answer(p) });

const params = (over: Partial<LLMRunParams> = {}): LLMRunParams => ({
  taskId: "l1-extraction", traceName: "memory.l1-extract", systemPrompt: "SYSTEM RULES", prompt: "the question",
  userId: "user-1", sessionId: "sess-1", tags: ["team:team-1", "agent:agent-1"], ...over,
});

const records = async () => {
  await modelCallsWritten();
  return existsSync(join(dir, MODEL_CALLS_FILE)) ? storedCalls(dir) : [];
};

describe("the stages whose calls are kept", () => {
  it("reads the list from the settings, empty without it", () => {
    expect(parseConfig({}).llmCallLog.keepTextStages).toEqual([]);
    expect(parseConfig({ llmCallLog: { keepTextStages: ["skill_judge"] } }).llmCallLog.keepTextStages).toEqual(["skill_judge"]);
  });

  it("keeps nothing and makes no file with an empty list", async () => {
    await new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog({ keepTextStages: [] })).run(params());
    expect(await records()).toEqual([]);
    expect(existsSync(join(dir, MODEL_CALLS_FILE))).toBe(false);
  });

  it("keeps nothing when the call log is off", async () => {
    await new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog({ enabled: false })).run(params());
    expect(await records()).toEqual([]);
  });

  it.each(["memory.l1-dedup", "scene-extract", "persona-generation", "persona-scope-check", "skill-suggestion-test", "no-such-stage"])(
    "warns once by name about %s and keeps no call of it, while the other stages of the list are kept", async (stage) => {
      const options = callLog({ keepTextStages: [stage, "memory.l1-extract"] });
      warnUnknownModelCallStages(options.config, logger);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]![0]).toContain(stage);
      const runner = new LlmCallRecordingRunner(runnerOf(() => "ok"), options);
      await runner.run(params({ traceName: stage }));
      await runner.run(params());
      expect((await records()).map((r) => r.stage)).toEqual(["memory.l1-extract"]);
    });

  it("warns about no name that it knows", () => {
    warnUnknownModelCallStages({
      ...DEFAULT_LLM_CALL_LOG_CONFIG,
      keepTextStages: ["skill-suggestion-split", "skill-suggestion-work-kind", "skill-suggestion-summary", "skill-suggestion-pair", "skill-suggestion-name", "skill_judge", "skill_group", "skill_author", "memory.l1-extract"],
    }, logger);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("a call of a kept stage", () => {
  it("is one record with what the runner says of the call, and no row of the failure log", async () => {
    const inner = runnerOf((p) => {
      p.llmCall?.sent?.({ maxOutputTokens: 4096, thinking: "high", tokensIn: 11, tokensOut: 22, tokensThinking: 3 });
      return "the answer";
    });
    expect(await new LlmCallRecordingRunner(inner, callLog()).run(params())).toBe("the answer");

    expect(await records()).toMatchObject([{
      stage: "memory.l1-extract", model: "model-x", team_id: "team-1", user_id: "user-1", system: "SYSTEM RULES", prompt: "the question",
      answer: "the answer", max_output_tokens: 4096, thinking: "high", tokens_in: 11, tokens_out: 22, tokens_thinking: 3, sessions: ["user-1/sess-1"],
    }]);
    expect(store.listLlmCalls({ startTimeMs: 0, endTimeMs: Date.now() + 1, limit: 10 })).toEqual([]);
  });

  it("keeps no record of a failed call, which stands in the failure log as before", async () => {
    const failed = new Error("boom");
    const runner = new LlmCallRecordingRunner(runnerOf(() => Promise.reject(failed)), callLog());
    await expect(runner.run(params())).rejects.toBe(failed);
    expect(await records()).toEqual([]);
    expect(store.listLlmCalls({ startTimeMs: 0, endTimeMs: Date.now() + 1, limit: 10 })).toHaveLength(1);
  });

  it.each(["", "  \n"])("keeps no record of an empty answer %j", async (answer) => {
    await new LlmCallRecordingRunner(runnerOf(() => answer), callLog()).run(params());
    expect(await records()).toEqual([]);
  });

  it("gives its answer before the store is asked", async () => {
    let asked = false;
    const runner = new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog({}, () => ((asked = true), store)));
    await runner.run(params());
    expect(asked).toBe(false);
    await modelCallsWritten();
    expect(asked).toBe(true);
  });

  it("gives its answer at once when the store lookup never ends, and the stop says what was not kept", async () => {
    let end!: (none: undefined) => void;
    const held = new Promise<undefined>((r) => (end = r));
    const runner = new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog({}, () => held));
    expect(await runner.run(params())).toBe("ok");
    expect(await runner.run(params())).toBe("ok");
    const from = Date.now();
    expect(await waitForModelCalls(50)).toBe(2);
    expect(Date.now() - from).toBeLessThan(1_000);
    end(undefined);
  });

  it("is written before a stop that follows its answer directly", async () => {
    await new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog()).run(params());
    expect(await waitForModelCalls(1_000)).toBe(0);
    expect(storedCalls(dir)).toHaveLength(1);
  });

  it.each([
    ["the lookup throws", () => { throw new Error("PRIVATE lookup detail"); }],
    ["the lookup rejects", () => Promise.reject(new Error("PRIVATE lookup detail"))],
    ["the write throws", () => ({ keepModelCall: () => { throw Object.assign(new Error("PRIVATE write detail"), { code: "ERR_SQLITE_ERROR", errstr: "database or disk is full" }); } })],
  ] as [string, LlmCallRecorderOptions["getStore"]][])("gives the same answer and warns once, without the text of the error, when %s", async (_name, getStore) => {
    expect(await new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog({}, getStore)).run(params())).toBe("ok");
    await modelCallsWritten();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain("memory.l1-extract");
    expect(logger.warn.mock.calls[0]![0]).not.toContain("PRIVATE");
  });

  it("gives its answer when the file is locked, and warns once", async () => {
    store.keepModelCall(modelCall());
    const other = new DatabaseSync(join(dir, MODEL_CALLS_FILE));
    other.exec("BEGIN IMMEDIATE");
    try {
      expect(await new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog()).run(params())).toBe("ok");
      await modelCallsWritten();
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain("database is locked");
  });

  it("warns once after the store was closed", async () => {
    store.close();
    await new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog()).run(params());
    await modelCallsWritten();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain("store_closed");
  });

  it("gives each of 60 calls at the same time its own answer and counts", async () => {
    const inner = runnerOf(async (p) => {
      const n = Number(p.prompt);
      await new Promise((r) => setTimeout(r, (n * 7) % 13));
      p.llmCall?.sent?.({ tokensIn: n, tokensOut: n * 2 });
      return `answer ${n}`;
    });
    const runner = new LlmCallRecordingRunner(inner, callLog());
    await Promise.all(Array.from({ length: 60 }, (_, n) => runner.run(params({ prompt: String(n) }))));
    const rows = await records();
    expect(rows).toHaveLength(60);
    for (const r of rows) expect(r).toMatchObject({ answer: `answer ${r.prompt}`, tokens_in: Number(r.prompt), tokens_out: Number(r.prompt) * 2 });
  });

  it("says once that a store without the function keeps nothing", async () => {
    const other: LlmCallStore = { insertLlmCall: () => {} };
    const runner = new LlmCallRecordingRunner(runnerOf(() => "ok"), callLog({}, () => other));
    await runner.run(params());
    await runner.run(params());
    await modelCallsWritten();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![0]).toContain("cannot keep model calls");
  });

  it("is kept through the function that the steps without a runner call", async () => {
    keepModelCall(callLog({ keepTextStages: ["skill_judge"] }), modelCall({ stage: "skill_judge" }));
    expect((await records()).map((r) => r.stage)).toEqual(["skill_judge"]);
  });
});

describe("the calls of the callers", () => {
  it("of a source model hold the team, the user, the session, the limit, the level and the counts", async () => {
    const reply = {
      content: [{ type: "text", text: "the split" }], stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 7, output_tokens_details: { thinking_tokens: 3 } },
    };
    const llm = sourceRunner(
      { source: { source_formats: ["anthropic-messages"], base_url: "https://api.example.com", api_key: ["in", "vented"].join("") } as never, model: "model-s", level: "high" },
      { info: () => {} }, callLog({ keepTextStages: ["skill-suggestion-split"] }), 30_000,
      async () => new Response(JSON.stringify(reply)),
    );
    await ask({ llm, provider: "p", owner: { userId: "user-1", sessionId: "sess-1", llmCall: { teamId: "team-1" } } }, "split", { systemPrompt: "rules", prompt: "window" });

    expect(await records()).toMatchObject([{
      stage: "skill-suggestion-split", model: "model-s", team_id: "team-1", user_id: "user-1", max_output_tokens: 32_768, thinking: "high",
      tokens_in: 5, tokens_out: 7, tokens_thinking: 3, sessions: ["user-1/sess-1"],
    }]);
  });

  it("of the extraction keep the ids of the messages and no key of their text, and name the session and its key", async () => {
    const captured = `l0-${HEX40}`;
    const hooked = `l0_agent:main:sess-1_1790000000000_0_ab12cd`;
    const key = ["gl", "pat-", "a1B2c3D4".repeat(3)].join("");
    await extractL1Memories({
      messages: [
        { id: captured, role: "user", content: `the token is ${key}`, timestamp: 1_790_000_000_000 },
        { id: hooked, role: "assistant", content: "noted", timestamp: 1_790_000_000_001 },
      ],
      sessionKey: "key-1", sessionId: "sess-1", teamId: "team-1", userId: "user-1", agentId: "agent-1",
      baseDir: dir, config: {}, options: { llmRunner: new LlmCallRecordingRunner(runnerOf(() => "[]"), callLog()), enableDedup: false },
    });

    const [row] = await records();
    expect(row!.prompt).toContain(captured);
    expect(row!.prompt).toContain(hooked);
    expect(row!.prompt).not.toContain(key);
    expect(row!.sessions.sort()).toEqual(["user-1/key-1", "user-1/sess-1"]);
  });

  it.each([["the same", "sess-1"], ["empty", ""]])("of an extraction whose key is %s as the session name it once", async (_name, sessionKey) => {
    await extractL1Memories({
      messages: [{ id: `l0-${HEX40}`, role: "user", content: "hello there, this is a question", timestamp: 1_790_000_000_000 }],
      sessionKey, sessionId: "sess-1", teamId: "team-1", userId: "user-1", agentId: "agent-1",
      baseDir: dir, config: {}, options: { llmRunner: new LlmCallRecordingRunner(runnerOf(() => "[]"), callLog()), enableDedup: false },
    });
    expect((await records()).map((r) => r.sessions)).toEqual([["user-1/sess-1"]]);
  });
});

describe("the form of a record", () => {
  const replies = {
    "anthropic-messages": { content: [{ type: "text", text: "the split" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 7 } },
    "openai-chat": { choices: [{ message: { content: "the split" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 7 } },
  };

  it("does not depend on the format of the provider: the same texts give records that differ only in the model and the settings", async () => {
    const options = callLog({ keepTextStages: ["skill-suggestion-split"] });
    for (const [n, [format, body]] of Object.entries(replies).entries()) {
      const llm = sourceRunner(
        { source: { source_formats: [format], base_url: "https://api.example.com", api_key: ["in", "vented"].join("") } as never, model: `model-${n}`, level: n ? "low" : "high" },
        { info: () => {} }, options, 30_000, async () => new Response(JSON.stringify(body)),
      );
      await ask({ llm, provider: "p", owner: { userId: "user-1", sessionId: "sess-1", llmCall: { teamId: "team-1" } } }, "split", { systemPrompt: "rules", prompt: "window" });
    }
    const [anthropic, openai] = (await records()).map(({ id: _id, created_at_ms: _at, duration_ms: _ms, model: _m, thinking: _t, ...rest }) => rest);
    expect(openai).toEqual(anthropic);
    expect(anthropic).toMatchObject({ system: "rules", prompt: "window", answer: "the split", tokens_in: 5, tokens_out: 7 });
  });
});
