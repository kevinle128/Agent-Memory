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
import { cleanups, nameAnswer, providers, records, running, scripted, splitByQuestion, SUMMARY, words, type Providers } from "./run-test-support.js";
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
    // The limit of a text model is not the limit of JEV.
    ["too_general", "guide", 0.6],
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

describe("the choice of the model of the pair question", () => {
  /** A choice of a text model of a source, with what it answers. */
  function textChoice(answer: Parameters<typeof scripted>[0] = {}, modelName = "haiku-model") {
    const model = scripted(answer, modelName);
    return { model, choice: () => ({ llm: model.llm, provider: "anthropic", choice: `group-1:${modelName}:medium` }) };
  }
  const answersOf = (h: Running, agent: string) => h.task(agent).steps.get(5)!.data!.answers!;
  const checkOf = (h: Running, agent: string) => h.task(agent).steps.get(7)!;
  const stops = (h: Running) => h.rows("providers").filter((r) => r.next_at !== null).map((r) => [r.provider, r.reason]);

  it("answers with a text model and no call to JEV, also without a JEV card", async () => {
    const p = providers();
    const pair = textChoice();
    p.config = null;
    p.pair = pair.choice;
    const h = running(scripted(), p);
    await sessions(h, ["ag1", "ag2", "ag3"]);

    expect([p.judged, p.tests, p.audit, p.refused]).toEqual([[], [], [], 0]);
    expect(pair.model.of("judge").length).toBeGreaterThanOrEqual(2);
    expect(h.model.of("judge")).toEqual([]);
    for (const agent of ["ag1", "ag2", "ag3"]) {
      expect(stepOf(h.task(agent), 7)).toEqual([7, "passed", ""]);
      expect(h.task(agent).steps.get(5)).toMatchObject({ model: "haiku-model" });
      // A "rather yes" to the guide question holds the group.
      expect(checkOf(h, agent).data).toMatchObject({ guide: 0.6, fit: 0.6, skill: 0.6, judge: "haiku-model" });
      expect(answersOf(h, agent).map((a) => [a.probability, a.model])).toEqual([[0.6, "haiku-model"], [0.6, "haiku-model"]]);
    }
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, skill: "fix-build", skill_state: "checked" }]);
  });

  it("stops a group as too general when a text model only rather doubts it", async () => {
    const p = providers();
    p.pair = textChoice({ judge: words((id) => (id === "guide" ? "rather no" : "rather yes")) }).choice;
    const h = running(scripted(), p);
    await sessions(h, ["ag1", "ag2", "ag3"]);
    expect(stepOf(h.task("ag1"), 7)).toEqual([7, "stopped", "too_general"]);
  });

  it("asks a new choice only the pairs without an answer, and keeps the name of the model with each answer", async () => {
    const p = providers();
    const h = running(scripted(), p);
    await sessions(h, ["ag1", "ag2"]);
    expect(p.judged).toHaveLength(1);

    const pair = textChoice();
    p.pair = pair.choice;
    await sessions(h, ["ag3"]);
    expect(p.judged).toHaveLength(1);
    const asked = pair.model.of("judge").flatMap((c) => (JSON.parse(c.prompt) as { questions: { id: string }[] }).questions.map((q) => q.id));
    // The two pairs of the new task and the group of three.
    expect(asked).toEqual(["pair_0", "pair_1", "guide", "task_0", "task_1", "task_2", "skill"]);
    expect(answersOf(h, "ag1").map((a) => [a.taskId, a.probability, a.model])).toEqual([
      [h.task("ag2").taskId, 0.9, "jev-test"], [h.task("ag3").taskId, 0.6, "haiku-model"],
    ]);
    expect(checkOf(h, "ag1").data).toMatchObject({ judge: "haiku-model" });
  });

  it.each<["jev" | "text"]>([["text"], ["jev"]])(
    "takes the limit and the name of the model from the call that answered, when the choice changes during a call of %s",
    async (first) => {
      const p = providers();
      const pair = textChoice({ judge: words((id) => ((id === "guide" && (p.pair = () => "jev"), "rather yes"))) });
      if (first === "text") p.pair = pair.choice;
      // JEV answers the guide question with a value that would hold a group of a text model.
      p.answer = (id) => {
        if (id === "guide") p.pair = pair.choice;
        return id === "guide" ? 0.65 : 0.9;
      };
      const h = running(scripted(), p);
      await sessions(h, ["ag1", "ag2", "ag3"]);
      const [result, model] = first === "text" ? [[7, "passed", ""], "haiku-model"] : [[7, "stopped", "too_general"], "jev-test"];
      expect(stepOf(h.task("ag1"), 7)).toEqual(result);
      expect(checkOf(h, "ag1").data).toMatchObject({ judge: model });
    },
  );

  it("gives a session that failed new tries after another choice", async () => {
    const p = providers();
    p.pair = textChoice({ judge: () => "no idea" }).choice;
    const h = running(scripted(), p);
    await sessions(h, ["ag1", "ag2"]);
    expect(h.state("sess-ag2")).toMatchObject({ status: "failed", reason: "model_output_invalid provider=anthropic step=judge" });
    expect(h.task("ag2").steps.get(5)).toMatchObject({ status: "failed", model: "haiku-model" });

    p.pair = () => "jev";
    await h.due();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done", tries: 0 });
    expect(stepOf(h.task("ag2"), 5)).toEqual([5, "passed", ""]);
  });

  it("waits for a source that cannot be used, and never takes JEV for it", async () => {
    const p = providers();
    p.pair = () => ({ llm: undefined, provider: "model" });
    const h = running(scripted(), p);
    await sessions(h, ["ag1", "ag2"]);
    expect(h.state("sess-ag2")).toMatchObject({ status: "waiting", tries: 0, reason: "model_not_configured provider=model step=judge" });
    expect([p.judged, p.tests]).toEqual([[], []]);
    p.pair = textChoice().choice;
    await h.due();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done", tries: 0 });
  });

  it("stops the pair question and the split each for itself, and goes on by itself", async () => {
    const refused = () => {
      throw Object.assign(new Error(MARKER), { statusCode: 429 });
    };
    let pairDown = true;
    let splitDown = false;
    const p = providers();
    const pair = textChoice({ judge: (params, nth) => (pairDown ? refused() : words("rather yes")(params, nth)), test: () => (pairDown ? refused() : "OK") });
    p.config = null;
    p.pair = pair.choice;
    const h = running(scripted({ split: (params) => (splitDown ? refused() : splitByQuestion(params.prompt)), test: () => (splitDown ? refused() : "OK") }), p);
    await sessions(h, ["ag1", "ag2"]);
    // The split of the second session ran while the pair question was stopped.
    expect(h.model.of("split")).toHaveLength(2);
    expect(stops(h)).toEqual([["pair", "provider_quota kind=rate_limit status=429 provider=anthropic step=judge"]]);
    expect(h.task("ag2").steps.get(5)).toMatchObject({ status: "waiting", model: "haiku-model" });

    splitDown = true;
    pairDown = false;
    await h.turns([[JOB, 10]], "ag3");
    await h.due();
    // The stop of the split holds no pair question.
    expect(stops(h)).toEqual([["model", "provider_quota kind=rate_limit status=429 provider=openai step=split"]]);
    expect(stepOf(h.task("ag2"), 5)).toEqual([5, "passed", ""]);
    expect(pair.model.of("test").length).toBeGreaterThan(0);
    expect([p.judged, p.tests]).toEqual([[], []]);
    expect(h.stored()).not.toContain(MARKER);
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
  const SOURCE = "https://models.example.com";
  /** The setting of the model that splits, as the metadata service gives it to a run. */
  const setting = (model: string, key = "source-key-1") => ({
    source: { group_id: "group-1", base_url: SOURCE, api_key: key, source_provider: "other", source_formats: ["anthropic-messages"] },
    model,
    level: "medium",
  });

  /** A gateway with two captured sessions; the model source, the embedding provider and the server model are fakes. */
  async function onGateway() {
    const served = { embeddings: 0, chat: 0 };
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (!req.url!.endsWith("/embeddings")) {
          served.chat++;
          return void res.end("{}");
        }
        served.embeddings++;
        const { input } = JSON.parse(raw) as { input: string[] };
        res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    /** The calls to the model source, and what it answers with while a test sets it. */
    const calls: { key: string; model: string; split: boolean; timeoutMs: number | undefined }[] = [];
    const made = new WeakMap<AbortSignal, number>();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      const signal = timeout(ms);
      made.set(signal, ms);
      return signal;
    });
    const source: { refuse?: () => Response } = {};
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith(SOURCE)) return real(url, init);
      const body = JSON.parse(String(init!.body)) as { model: string; messages: { content: string }[] };
      const prompt = body.messages[0]!.content;
      const split = /^\[t1\] /m.test(prompt);
      calls.push({ key: (init!.headers as Record<string, string>)["x-api-key"]!, model: body.model, split, timeoutMs: made.get(init!.signal!) });
      const pair = prompt.startsWith('{"state":');
      const text = pair ? words("rather yes")({ prompt } as never, 1) : split ? splitByQuestion(prompt) : JSON.stringify({ summary: SUMMARY });
      return source.refuse?.() ?? new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 7, output_tokens: 3 } }));
    });

    const h = setup();
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const lines: string[] = [];
    const logger = { debug: () => {}, info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(m), error: (m: string) => void lines.push(m) };
    const llm = { enabled: true, baseUrl, apiKey: "test-key", model: "server-model", timeoutMs: 300_000 };
    const config = parseConfig({ llm, skillSuggestions: { enabled: true } });
    const core = new TdaiCore({ hostAdapter: new StandaloneHostAdapter({ dataDir: h.dir, llmConfig: llm, logger, platform: "gateway" }), config, instanceId: "instance-1" });
    const rows: unknown[] = [];
    (core as unknown as { vectorStore: unknown }).vectorStore = { insertLlmCall: async (row: unknown) => void rows.push(row) };
    const set: { split: ReturnType<typeof setting> | null; embedding: object | null; pair: ReturnType<typeof setting> | "jev" | null } = {
      split: null, embedding: null, pair: "jev",
    };
    const metadata = {
      skillModelRuntime: async (name: string) => (name === "skill_split" ? set.split : null),
      skillPairRuntime: async () => set.pair,
      getEmbeddingRuntimeConfig: async () => set.embedding,
      getDecisionProviderRuntime: async () => null,
      recordDecision: async () => {},
      disableDecisionProviderAfterAuthFailure: async () => {},
      teamAnalysis: async () => ({ on: true, wasOn: () => true }),
      // Nothing is missing: what each model does when it is not set is what these tests read.
      skillAnalysisModels: async () => ({}),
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

    const db = gateway.deviceCaptureStore.connection();
    /** One captured turn of ten model calls, as the capture history leaves it. */
    const captured = (session: string) => {
      const endedAt = Date.now();
      db.prepare(
        "INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, l0_done, timeline_done, resolved, team_id) VALUES ('dev-a', ?, 't1', 'user-a', ?, 'claude', 1, ?, 1, 1, 1, 1, 'team-1')",
      ).run(session, session, endedAt);
      const items = [{ id: "s1.0", ts: endedAt, type: "user_message", text: JOB }, ...Array.from({ length: 10 }, (_, n) => ({ id: `s${n + 2}.0`, ts: endedAt, type: "assistant_message", text: "Looked." }))];
      items.forEach((item, idx) => db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES ('dev-a', ?, 't1', ?, ?)").run(session, idx, JSON.stringify(item)));
      gateway.deviceCaptureStore.onTurnsChanged!([{ userId: "user-a", sessionId: session, agentKey: null, endedAt }]);
    };
    const states = () => db.prepare("SELECT session_id, status, tries, reason FROM skill_suggestion_sessions ORDER BY session_id").all();
    const due = async () => {
      db.exec("UPDATE skill_suggestion_sessions SET next_at = rowid WHERE status = 'waiting'");
      db.exec("UPDATE skill_suggestion_providers SET next_at = 0 WHERE next_at IS NOT NULL");
      await gateway.skillSuggestions.runDue();
    };
    return { db, baseUrl, set, served, source, calls, lines, rows, captured, states, due };
  }

  it("waits for the model that an admin has not set, never takes the server model, and goes on by itself", async () => {
    const g = await onGateway();
    g.captured("sess-a");
    g.captured("sess-b");
    await g.due();
    const noModel = { status: "waiting", tries: 0, reason: "model_not_configured provider=model step=split" };
    expect(g.states()).toEqual([{ session_id: "sess-a", ...noModel }, { session_id: "sess-b", ...noModel }]);
    expect([g.calls.length, g.served.chat, g.served.embeddings]).toEqual([0, 0, 0]);

    g.set.split = setting("model-a");
    await g.due();
    const noEmbedding = { status: "waiting", tries: 0, reason: "provider_missing provider=embedding step=embed" };
    expect(g.states()).toEqual([{ session_id: "sess-a", ...noEmbedding }, { session_id: "sess-b", ...noEmbedding }]);

    g.set.embedding = { provider: "openai", baseUrl: g.baseUrl, apiKey: "test-key", model: "test-embed", dimensions: 2, version: 1 };
    await g.due();
    expect(g.states()).toEqual([
      { session_id: "sess-a", status: "done", tries: 0, reason: "" },
      { session_id: "sess-b", status: "waiting", tries: 0, reason: "provider_missing provider=jev step=judge" },
    ]);
    // Split and summary of both sessions, all by the chosen model.
    expect(g.calls.filter((c) => c.split)).toHaveLength(2);
    expect(g.calls.filter((c) => !c.split).length).toBeGreaterThanOrEqual(2);
    expect(g.calls.every((c) => c.model === "model-a" && c.key === "source-key-1")).toBe(true);
    // The split has its own time; a summary gets the time of the server config.
    expect(g.calls.filter((c) => c.split).map((c) => c.timeoutMs)).toEqual([290_000, 290_000]);
    expect(g.calls.filter((c) => !c.split && c.timeoutMs !== 45_000).map((c) => c.timeoutMs)).toEqual([300_000, 300_000]);
    expect(g.served.chat).toBe(0);
    expect(g.db.prepare("SELECT DISTINCT model FROM skill_suggestion_steps WHERE step IN (1, 3) ORDER BY step").all()).toEqual([{ model: "model-a" }]);
    expect(g.lines.filter((line) => line.startsWith("[skill-suggestions] call=skill-suggestion-split model=model-a "))).toHaveLength(2);
  });

  it("keeps the vector of a finished task when the embedding provider gets another address", async () => {
    const g = await onGateway();
    g.set.split = setting("model-a");
    const embedding = { provider: "openai", baseUrl: g.baseUrl, apiKey: "test-key", model: "test-embed", dimensions: 2, version: 1 };
    g.set.embedding = embedding;
    g.captured("sess-a");
    await g.due();
    expect(g.served.embeddings).toBe(1);

    g.set.embedding = { ...embedding, baseUrl: `${g.baseUrl}/moved`, version: 2 };
    g.captured("sess-b");
    await g.due();
    // One call for the new task only, and the old vector still compares with the new one.
    expect(g.served.embeddings).toBe(2);
    expect(g.db.prepare("SELECT reason FROM skill_suggestion_sessions WHERE session_id = 'sess-b'").get()).toEqual({ reason: "provider_missing provider=jev step=judge" });
  });

  it("asks the pair question of the source that an admin chose for it", async () => {
    const g = await onGateway();
    g.set.split = setting("model-a");
    g.set.pair = setting("haiku-model", "source-key-pair");
    g.set.embedding = { provider: "openai", baseUrl: g.baseUrl, apiKey: "test-key", model: "test-embed", dimensions: 2, version: 1 };
    g.captured("sess-a");
    g.captured("sess-b");
    await g.due();
    expect(g.states()).toMatchObject([{ status: "done" }, { status: "done" }]);
    expect(g.calls.filter((c) => c.model === "haiku-model").map((c) => c.key)).toEqual(["source-key-pair"]);
    expect(g.db.prepare("SELECT DISTINCT model FROM skill_suggestion_steps WHERE step = 5").all()).toEqual([{ model: "haiku-model" }]);
    expect(g.lines.filter((line) => line.startsWith("[skill-suggestions] call=skill-suggestion-pair model=haiku-model "))).toHaveLength(1);
  });

  it("gives a failed session new tries after another choice of model, and takes a new key in the next run", async () => {
    const g = await onGateway();
    g.set.split = setting("model-a");
    g.source.refuse = () => new Response("bad request", { status: 400 });
    g.captured("sess-a");
    for (let i = 0; i < 3; i++) await g.due();
    expect(g.states()).toEqual([{ session_id: "sess-a", status: "failed", tries: 3, reason: "model_call_failed status=400 provider=other step=split" }]);
    expect(g.rows).toHaveLength(3);

    // A new key is no other model: the failed session stays, and the next run of a session uses the key.
    g.source.refuse = undefined;
    g.set.split = setting("model-a", "source-key-2");
    g.captured("sess-b");
    await g.due();
    expect(g.states()[0]).toMatchObject({ status: "failed" });
    expect(g.calls.at(-1)).toMatchObject({ key: "source-key-2" });

    g.set.split = setting("model-b", "source-key-2");
    await g.due();
    expect(g.states()[0]).toMatchObject({ session_id: "sess-a", status: "waiting", tries: 0 });
    expect(g.calls.at(-1)).toMatchObject({ model: "model-b" });
    expect(g.served.chat).toBe(0);
  });
});
