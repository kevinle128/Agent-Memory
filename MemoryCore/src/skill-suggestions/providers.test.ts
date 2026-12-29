/** What leaves the server, and what a run does when a provider is missing, out of quota or failing. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StandaloneHostAdapter } from "../adapters/standalone/host-adapter.js";
import { parseConfig } from "../config.js";
import { log } from "../core/report/log.js";
import { createEmbeddingService } from "../core/store/embedding.js";
import { TdaiCore } from "../core/tdai-core.js";
import type { DeviceCaptureService } from "../device-capture/service.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
import { TdaiGateway } from "../gateway/server.js";
import { GUIDE_QUESTION, SKILL_QUESTION, TASK_QUESTION } from "./check.js";
import { PAIR_QUESTION } from "./compare.js";
import { cleanups, nameAnswer, providers, records, running, scripted, splitByQuestion, SUMMARY, type Providers } from "./run-test-support.js";
import type { Task } from "./store.js";
import { setup, type ToolBlocks } from "./test-support.js";
import type { SkillSuggestionWorker } from "./worker.js";

/** A text that must reach no log, record or state row. */
const MARKER = "MARKER-7f3a";
const JOB = "fix the failing build";
const TEN_MINUTES = 600_000;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Running = ReturnType<typeof running>;
const sessions = async (h: Running, agents: string[]) => {
  for (const agent of agents) await h.turns([[JOB, 10]], agent);
  await h.due();
};
const stepOf = (task: Task, step: number) => [step, task.steps.get(step)!.status, task.steps.get(step)!.reason];

/** Everything that the logger of the decision runner and the console were given. */
function spied(): () => string {
  const spies = [log, console].flatMap((target) => (["debug", "info", "warn", "error"] as const).map((level) => vi.spyOn(target, level).mockImplementation(() => {})));
  return () => JSON.stringify(spies.flatMap((s) => s.mock.calls), (_key, value) => (value instanceof Error ? `${value.message} ${value.stack}` : value));
}

/** The embedding step through the real service, with the provider behind `fetch` scripted. */
function realEmbedding(h: Running, reply: (texts: number) => Response | undefined) {
  const logger = { debug: (m: string) => h.logs.push(m), info: (m: string) => h.logs.push(m), warn: (m: string) => h.logs.push(m), error: (m: string) => h.logs.push(m) };
  const service = createEmbeddingService({ provider: "openai", baseUrl: "https://embed.example.test/v1", apiKey: "test-key", model: "test-embed", dimensions: 2 }, logger);
  h.p.embedding = async () => ({ model: "test-embed:2", embed: (texts) => service.embedBatch(texts) });
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    const failed = reply(input.length);
    if (failed) return failed;
    return new Response(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }), { status: 200 });
  });
}

describe("what leaves the server", () => {
  it("sends the embedding and decision providers the kind of work and the summary only", async () => {
    const p = providers();
    p.catalog = async () => [{ name: "fix-build", description: "Fix a build. CATALOG-TEXT", byName: false }];
    const h = running(scripted(), p);
    const made: ToolBlocks = {
      tool_use: { type: "tool_use", id: "toolu_read", name: "Read", input: { file: "TOOL-ARGUMENT" } } as ToolBlocks["tool_use"],
      tool_result: { type: "tool_result", tool_use_id: "toolu_read", content: "TOOL-RESULT" },
    };
    for (const agent of ["ag1", "ag2", "ag3"]) await h.turns([[`${JOB} QUESTION-TEXT`, 10, undefined, [made]]], agent);
    await h.due();
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, skill: "fix-build" }]);

    const allowed = new Set(h.rows("tasks").flatMap((r) => [r.work_kind, r.summary]));
    const strings = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []);
    const sent = [...p.embedded.flat(), ...p.judged.flatMap((b) => strings(b.state))];
    expect(sent.length).toBeGreaterThan(12);
    expect(sent.filter((text) => !allowed.has(text))).toEqual([]);
    const fixed = new Set([GUIDE_QUESTION, SKILL_QUESTION("fix-build"), ...[0, 1, 2, 3, 4, 5].flatMap((n) => [PAIR_QUESTION(n), TASK_QUESTION(n)])]);
    const asked = p.judged.flatMap((b) => Object.values(b.questions).map((q) => q.instructions));
    expect(asked.filter((q) => !fixed.has(q))).toEqual([]);
    expect(JSON.stringify([p.embedded, p.judged])).not.toMatch(/QUESTION-TEXT|TOOL-ARGUMENT|TOOL-RESULT|CATALOG-TEXT/);
  });

  it("sends nothing of a task whose kind of work names a machine", async () => {
    const workKind = "Deploy the service from https://build.example.test/run: build, ship, verify; most effort: reading the logs of the run";
    const h = running(scripted({ split: (p) => splitByQuestion(p.prompt, { work_kind: workKind }) }));
    await sessions(h, ["ag1"]);
    expect(stepOf(h.task("ag1"), 3)).toEqual([3, "passed", ""]);
    expect(stepOf(h.task("ag1"), 4)).toEqual([4, "stopped", "internal_name"]);
    expect(h.p.embedded).toEqual([]);
  });

  it("keeps a skill whose name may not be sent as found and not checked", async () => {
    const name = "deploy https://build.example.test/run";
    const p = providers();
    p.catalog = async () => [{ name, description: "", byName: true }];
    const h = running(scripted({ name: () => nameAnswer(name) }), p);
    await sessions(h, ["ag1", "ag2", "ag3"]);
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, skill: name, skill_state: "not_checked", skill_reason: "internal_name", skill_by_name: 1 }]);
    expect(stepOf(h.task("ag1"), 7)).toEqual([7, "passed", ""]);
    expect(JSON.stringify(p.judged)).not.toContain("build.example.test");
    expect(p.judged.flatMap((b) => Object.keys(b.questions))).not.toContain("skill");
  });
});

describe("the check of a group", () => {
  const checked = async (agents: string[], answer: Providers["answer"], skill = "fix-build") => {
    const p = providers();
    p.answer = answer;
    const h = running(scripted({ name: () => nameAnswer(skill) }), p);
    await sessions(h, agents);
    return h;
  };
  const only = (id: string, value: number) => (asked: string) => (asked === id ? value : 0.9);

  it("passes at the limits", async () => {
    const h = await checked(["ag1", "ag2", "ag3"], (id) => (id === "guide" ? 0.7 : id.startsWith("pair") ? 0.9 : 0.5));
    expect(h.rows("groups")).toMatchObject([{ skill: "fix-build", skill_state: "checked" }]);
    expect(stepOf(h.task("ag1"), 7)).toEqual([7, "passed", ""]);
  });

  it.each<[string, string, number]>([
    ["too_general", "guide", 0.69],
    ["fewer_than_3_sessions", "task_2", 0.49],
  ])("stops a group as %s and gives it no skill", async (reason, id, value) => {
    const h = await checked(["ag1", "ag2", "ag3"], only(id, value));
    for (const agent of ["ag1", "ag2", "ag3"]) expect(stepOf(h.task(agent), 7)).toEqual([7, "stopped", reason]);
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, title: "Sửa build lỗi", skill: null, skill_state: null }]);
  });

  it("stops the one task that is not of the kind of a group that holds", async () => {
    const h = await checked(["ag1", "ag2", "ag3", "ag4"], only("task_3", 0.49));
    expect(["ag1", "ag2", "ag3", "ag4"].map((a) => stepOf(h.task(a), 7)[2]).sort()).toEqual(["", "", "", "not_same_kind"]);
    expect(h.rows("groups")).toMatchObject([{ sessions: 4, skill: "fix-build" }]);
  });

  it.each<[string, string, Providers["answer"]]>([
    ["the decision provider does not confirm the skill", "fix-build", only("skill", 0.49)],
    ["the model names a skill that is not in the catalog", "no-such-skill", () => 0.9],
  ])("gives no skill when %s", async (_case, skill, answer) => {
    const h = await checked(["ag1", "ag2", "ag3"], answer, skill);
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, title: "Sửa build lỗi", skill: null, skill_state: null }]);
    expect(stepOf(h.task("ag1"), 7)).toEqual([7, "passed", ""]);
  });
});

describe("a provider that is missing or out of quota", () => {
  const waiting = (h: Running, reason: string, ms = TEN_MINUTES) =>
    expect(h.state("sess-ag2")).toMatchObject({ status: "waiting", tries: 0, reason, next_at: h.clock.now + ms });

  it("waits for a decision provider that is not configured, without a try", async () => {
    const p = providers();
    const config = p.config;
    p.config = null;
    const h = running(scripted(), p);
    await sessions(h, ["ag1", "ag2"]);
    for (let i = 0; i < 6; i++) await h.due();
    waiting(h, "provider_missing provider=jev step=judge");
    expect(stepOf(h.task("ag2"), 5)).toEqual([5, "waiting", "provider_missing provider=jev step=judge"]);
    expect(p.judged).toEqual([]);

    p.config = config;
    await h.due();
    expect(records(h.task("ag2")).slice(4)).toEqual([[5, "passed", ""], [6, "stopped", "fewer_than_3_sessions"]]);
    expect(h.state("sess-ag2")).toMatchObject({ status: "done", tries: 0, reason: "" });
  });

  it("waits for an embedding provider that is off", async () => {
    const h = running();
    h.p.embedding = async () => null;
    await sessions(h, ["ag2"]);
    waiting(h, "provider_missing provider=embedding step=embed");
    expect(stepOf(h.task("ag2"), 4)).toEqual([4, "waiting", "provider_missing provider=embedding step=embed"]);
  });

  it("waits while the skills of the team cannot be read", async () => {
    const h = running();
    const catalog = h.p.catalog;
    h.p.catalog = async () => null;
    await sessions(h, ["ag1", "ag2", "ag3"]);
    expect(h.state("sess-ag3")).toMatchObject({ status: "waiting", tries: 0, reason: "provider_missing provider=skill_catalog step=catalog" });
    expect(stepOf(h.task("ag3"), 7)).toEqual([7, "waiting", "provider_missing provider=skill_catalog step=catalog"]);
    h.p.catalog = catalog;
    await h.due();
    for (const agent of ["ag1", "ag2", "ag3"]) expect(stepOf(h.task(agent), 7)).toEqual([7, "passed", ""]);
  });

  it("waits for a quota of the decision provider as long as it lasts", async () => {
    let refused = 0;
    const p = providers();
    p.fail = () => (refused++ < 6 ? new Response(MARKER, { status: 429 }) : undefined);
    const h = running(scripted(), p);
    const said = spied();
    await sessions(h, ["ag1", "ag2"]);
    for (let i = 0; i < 5; i++) {
      waiting(h, "provider_quota status=429 provider=jev step=judge");
      await h.due();
    }
    waiting(h, "provider_quota status=429 provider=jev step=judge");
    await h.due();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done", tries: 0 });
    expect(stepOf(h.task("ag2"), 5)).toEqual([5, "passed", ""]);
    expect(h.stored() + JSON.stringify(p.audit) + h.logs.join("\n") + said()).not.toContain(MARKER);
  });

  it("waits as long as the embedding provider asks, at most 15 minutes", async () => {
    const h = running();
    let refuse = true;
    realEmbedding(h, () => (refuse ? new Response(MARKER, { status: 429, headers: { "retry-after": "3600" } }) : undefined));
    const said = spied();
    await sessions(h, ["ag2"]);
    waiting(h, "provider_quota status=429 provider=embedding step=embed", 900_000);
    refuse = false;
    await h.due();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done", tries: 0 });
    expect(h.stored() + h.logs.join("\n") + said()).not.toContain(MARKER);
  });
});

describe("a provider that fails", () => {
  const failedFor = async (h: Running, session: string, step: number, task: string, reason: string) => {
    for (let i = 0; i < 4; i++) await h.due();
    expect(h.state(session)).toMatchObject({ status: "failed", tries: 3, reason });
    expect(stepOf(h.task(task), step)).toEqual([step, "failed", reason]);
    expect(h.stored() + JSON.stringify(h.p.audit) + h.logs.join("\n")).not.toContain(MARKER);
  };
  const quoting = () => new Response(JSON.stringify({ error: { message: MARKER } }), { status: 500, statusText: MARKER });

  it("keeps the text of a failed embedding call out of every log and record", async () => {
    const h = running();
    // The one-word test call is answered, so each server error of the session counts.
    realEmbedding(h, (texts) => (texts > 1 ? quoting() : undefined));
    const said = spied();
    await sessions(h, ["ag1"]);
    await failedFor(h, "sess-ag1", 4, "ag1", "embedding_failed status=500 provider=embedding step=embed");
    expect(said()).not.toContain(MARKER);
  });

  it("keeps the text of a failed decision call out of every log, record and audit record", async () => {
    const p = providers();
    p.fail = quoting;
    p.failTest = () => undefined;
    const h = running(scripted(), p);
    const said = spied();
    await sessions(h, ["ag1", "ag2"]);
    await failedFor(h, "sess-ag2", 5, "ag2", "http_500 provider=jev step=judge");
    // Three calls of the session and three test calls.
    expect(p.audit).toHaveLength(6);
    expect(h.task("ag2").steps.get(5)!.model).toBe("jev-latest");
    expect(said()).not.toContain(MARKER);
  });

  it.each<[string, () => string, string]>([
    ["call", () => { throw Object.assign(new Error(MARKER), { statusCode: 500 }); }, "model_call_failed status=500 provider=openai step=name"],
    ["answer", () => `{"groups": [{"why": "${MARKER}"}]}`, "model_output_invalid provider=openai step=name"],
  ])("fails the naming of a group on a bad %s without its text", async (_case, name, reason) => {
    const h = running(scripted({ name }));
    const said = spied();
    await sessions(h, ["ag1", "ag2", "ag3"]);
    await failedFor(h, "sess-ag3", 7, "ag3", reason);
    expect(said()).not.toContain(MARKER);
  });
});

describe("on the gateway", () => {
  it("waits for the providers that an admin has not set up, and uses the embedding provider once it is there", async () => {
    let embeddingCalls = 0;
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw) as { input: string[]; messages: { content: string | { text: string }[] }[] };
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url!.endsWith("/embeddings")) {
          embeddingCalls++;
          return void res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }));
        }
        const content = body.messages.at(-1)!.content;
        const prompt = typeof content === "string" ? content : content.map((c) => c.text).join("");
        const answer = /^\[t1\] /m.test(prompt) ? splitByQuestion(prompt) : JSON.stringify({ summary: SUMMARY });
        res.end(JSON.stringify({
          id: "c", object: "chat.completion", created: 1, model: "test-model",
          choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const h = setup();
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const llm = { enabled: true, baseUrl, apiKey: "test-key", model: "test-model" };
    const config = parseConfig({ llm, skillSuggestions: { enabled: true }, pipeline: { l1IdleTimeoutSeconds: 0 } });
    const core = new TdaiCore({ hostAdapter: new StandaloneHostAdapter({ dataDir: h.dir, llmConfig: llm, logger, platform: "gateway" }), config, instanceId: "instance-1" });
    (core as unknown as { vectorStore: unknown }).vectorStore = { insertLlmCall: async () => {} };
    let embeddingConfig: object | null = null;
    const metadata = {
      getEmbeddingRuntimeConfig: async () => embeddingConfig,
      getDecisionProviderRuntime: async () => null,
      recordDecision: async () => {},
      disableDecisionProviderAfterAuthFailure: async () => {},
    };
    const gateway = { config: { memory: config, observability: {} }, logger, core, ensureMetadataService: async () => metadata } as unknown as {
      deviceCaptureStore: DeviceCaptureStore;
      skillSuggestions: SkillSuggestionWorker;
    };
    const start = (TdaiGateway.prototype as unknown as { startDeviceCapture(this: unknown, dbPath: string, instanceId: string): DeviceCaptureService }).startDeviceCapture;
    // Only with the second capture file on may a new file get the tables of the search.
    vi.stubEnv("CAPTURE_SESSIONS_FILE", "on");
    const capture = start.call(gateway, `${h.dir}/gateway.db`, "instance-1");
    vi.unstubAllEnvs();
    cleanups.push(h.cleanup, () => {
      server.close();
      gateway.skillSuggestions.stop();
      capture.stop();
      gateway.deviceCaptureStore.close();
    });

    // One captured turn of ten model calls in each of two sessions, as the capture history leaves them.
    const db = gateway.deviceCaptureStore.connection();
    const endedAt = Date.now();
    for (const [stream, session] of [["s1", "sess-a"], ["s2", "sess-b"]]) {
      db.prepare(
        "INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, l0_done, timeline_done, resolved, team_id) VALUES ('dev-a', ?, 't1', 'user-a', ?, 'claude', 1, ?, 1, 1, 1, 1, 'team-1')",
      ).run(stream!, session!, endedAt);
      const items = [{ id: "s1.0", ts: endedAt, type: "user_message", text: JOB }, ...Array.from({ length: 10 }, (_, n) => ({ id: `s${n + 2}.0`, ts: endedAt, type: "assistant_message", text: "Looked." }))];
      items.forEach((item, idx) => db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES ('dev-a', ?, 't1', ?, ?)").run(stream!, idx, JSON.stringify(item)));
      gateway.deviceCaptureStore.onTurnsChanged!([{ userId: "user-a", sessionId: session!, agentKey: null, endedAt }]);
    }
    const states = () => db.prepare("SELECT session_id, status, tries, reason FROM skill_suggestion_sessions ORDER BY session_id").all();
    const due = async () => {
      db.exec("UPDATE skill_suggestion_sessions SET next_at = rowid WHERE status = 'waiting'");
      db.exec("UPDATE skill_suggestion_providers SET next_at = 0 WHERE next_at IS NOT NULL");
      await gateway.skillSuggestions.runDue();
    };

    await due();
    const missing = { status: "waiting", tries: 0, reason: "provider_missing provider=embedding step=embed" };
    expect(states()).toEqual([{ session_id: "sess-a", ...missing }, { session_id: "sess-b", ...missing }]);
    expect(embeddingCalls).toBe(0);

    embeddingConfig = { provider: "openai", baseUrl, apiKey: "test-key", model: "test-embed", dimensions: 2, version: 1 };
    await due();
    expect(states()).toEqual([
      { session_id: "sess-a", status: "done", tries: 0, reason: "" },
      { session_id: "sess-b", status: "waiting", tries: 0, reason: "provider_missing provider=jev step=judge" },
    ]);
    expect(db.prepare("SELECT DISTINCT model FROM skill_suggestion_steps WHERE step = 4").all()).toEqual([{ model: "test-embed:2" }]);
  });
});
