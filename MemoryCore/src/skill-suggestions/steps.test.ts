/** The first three steps of a run, on captured turns, with a model that answers from a script. */

import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { StandaloneHostAdapter } from "../adapters/standalone/host-adapter.js";
import { parseConfig } from "../config.js";
import { TdaiCore } from "../core/tdai-core.js";
import type { DeviceCaptureService } from "../device-capture/service.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
import { TdaiGateway } from "../gateway/server.js";
import { quotaWaitMs, type ModelStep } from "./model.js";
import {
  captured, cleanups, KIND, records, rebuildTurn, running, scripted, splitByQuestion, SUMMARY,
  type SplitTaskReply,
} from "./run-test-support.js";
import { digestOf } from "./steps.js";
import type { Line } from "./split.js";
import { SkillSuggestionStore, type Task } from "./store.js";
import { batch, mark, setup, toolLoop, T0 } from "./test-support.js";
import { MIN_MODEL_CALLS, type SkillSuggestionWorker } from "./worker.js";

/** A text that must reach no log, record or state row. */
const MARKER = "MARKER-7f3a";

const digestLine = (key: string, text: string): Line => ({ id: key, role: "USER", text, item: { key } as Line["item"] });

describe("paced line digests", () => {
  it.each([
    [[] as Line[], false],
    [[digestLine("one", 'quote " and line\nbreak'),], true],
    [[digestLine("one", "first"), digestLine("two", "half\ud800"), digestLine("three", "last")], true],
  ])("keeps the exact digest bytes for %s", async (lines, shouldYield) => {
    const expected = createHash("sha256").update(JSON.stringify(lines.map((line) => [line.item.key, line.text]))).digest("hex");
    let now = 0;
    let turns = 0;
    let active = true;
    const tick = () => {
      if (!active) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);

    await expect(digestOf(lines, () => (now += 51))).resolves.toBe(expected);
    active = false;
    if (shouldYield) expect(turns).toBeGreaterThan(0);
  });
});

describe("the first three steps", () => {
  it("keeps apart ranges, times, omitted lines and missing stored ranges", async () => {
    const model = scripted({
      split: (params) => {
        const prompt = params.prompt;
        const answer = JSON.parse(splitByQuestion(prompt)) as { tasks: SplitTaskReply[] };
        if (!prompt.includes("[k")) {
          answer.tasks[0]!.status = "ongoing";
          answer.tasks[0]!.segments = ["t1-t1"];
          answer.tasks[1]!.status = "ongoing";
          answer.tasks[1]!.segments = ["t12-t12"];
          return JSON.stringify(answer);
        }

        const a = answer.tasks.filter((task) => task.label.startsWith("A "));
        const c = answer.tasks.find((task) => task.label === "C first")!;
        answer.tasks = [
          { ...a[0]!, label: "A first", segments: [a[0]!.segments[0]!, a[1]!.segments[0]!, a[1]!.segments[0]!], continues: "" },
          { ...c, label: "C first", segments: [c.segments[0]!.split("-", 1)[0]! + "-" + c.segments[0]!.split("-", 1)[0]!] },
        ];
        return JSON.stringify(answer);
      },
    });
    const h = running(model);
    await h.turns([["A first", 10], ["B first", 10]]);
    await h.due();

    const before = h.tasks();
    const oldB = before.find((task) => task.label === "B first")!;
    h.store.connection().prepare("UPDATE skill_suggestion_tasks SET item_ranges = ? WHERE task_id = ?")
      .run(JSON.stringify([["missing/item", "missing/item"]]), oldB.taskId);
    rebuildTurn(h, "t-1", (items) => [
      ...items.slice(0, 3),
      captured("new-a.0", "A inserted"),
      ...items.slice(3, 6),
      captured("new-a.1", "A after"),
      ...items.slice(6),
    ], T0 + 1_000);
    await h.turns([["C first", 10]]);
    await h.due();
    h.store.connection().prepare("UPDATE skill_suggestion_tasks SET status = 'done', item_ranges = ? WHERE task_id = ?")
      .run(JSON.stringify([[oldB.itemRanges[0]![0], "missing/item"]]), oldB.taskId);
    h.store.connection().prepare("DELETE FROM skill_suggestion_steps WHERE task_id = ?").run(oldB.taskId);
    h.store.connection().prepare("UPDATE skill_suggestion_sessions SET status = 'waiting', next_at = 0 WHERE session_id = ?").run("sess-ag1");
    await h.due();

    const now = h.tasks();
    const a = now.find((task) => task.label === "A first")!;
    const b = now.find((task) => task.taskId === oldB.taskId)!;
    const c = now.find((task) => task.label === "C first")!;
    expect(a.itemRanges).toEqual([
      ["dev-a/s1/s2.0", "dev-a/s1/s2.0"],
      ["dev-a/s1/new-a.0", "dev-a/s1/new-a.0"],
      ["dev-a/s1/new-a.1", "dev-a/s1/new-a.1"],
    ]);
    expect([a.firstAt, a.lastAt]).toEqual([T0 + 100, T0 + 1_000]);
    expect(b.itemRanges).toEqual([[oldB.itemRanges[0]![0], "missing/item"]]);
    expect(c.itemRanges).toEqual([["dev-a/s1/s62.0", "dev-a/s1/s62.0"]]);
    expect([c.firstAt, c.lastAt]).toEqual([T0 + 6_100, T0 + 6_100]);
    expect(h.model.of("summary")).toHaveLength(0);
  });

  it("gives each task of a session its early result, with the reason of each step", async () => {
    const h = running();
    await h.turns([["what changed?", 1], ["fix the failing build", 10], ["fix the leaky worker", 10], ["add a page", 9]]);
    await h.due();

    const [small, summarized, named, nine] = h.tasks();
    expect(h.tasks().map((t) => [t.label, t.modelCalls, t.status, t.workKind === KIND])).toEqual([
      ["what changed?", 1, "done", true], ["fix the failing build", 10, "done", true], ["fix the leaky worker", 10, "done", true], ["add a page", 9, "done", true],
    ]);
    expect(records(small!)).toEqual([[1, "passed", ""], [2, "stopped", "too_few_model_calls"]]);
    expect(records(nine!)).toEqual([[1, "passed", ""], [2, "stopped", "too_few_model_calls"]]);
    expect(records(summarized!)).toEqual([[1, "passed", ""], [2, "passed", ""], [3, "passed", ""], [4, "stopped", "no_similar_task"]]);
    expect(summarized).toMatchObject({ summary: SUMMARY, summaryTries: 1 });
    expect(records(named!)).toEqual([[1, "passed", ""], [2, "passed", ""], [3, "stopped", "internal_name"]]);
    expect(named!.summaryTries).toBe(3);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", reason: "" });

    // The runs of captured items of a task, from its first item to its last.
    expect(small!.itemRanges).toEqual([["dev-a/s1/s2.0", "dev-a/s1/s3.0"]]);
    expect(h.model.of("split")).toHaveLength(1);
    expect(h.model.of("summary")).toHaveLength(4);
    expect(h.model.of("summary")[3]!.systemPrompt).toContain("Your last answer had these forbidden names: ZZ-42. Describe them by role instead.");
    for (const call of h.model.calls) expect(call).toMatchObject({ enableTools: false, traceName: call.taskId });
    expect(h.model.of("summary")[0]!.prompt).toContain("USER: fix the failing build");
    expect(h.model.of("summary")[0]!.prompt).not.toContain("leaky");

    const step = (task: Task, number: number) => task.steps.get(number)!;
    expect(step(summarized!, 1)).toMatchObject({ model: "scripted-model", at: h.clock.now, promptVersion: expect.stringMatching(/^[0-9a-f]{12}$/) });
    expect(step(summarized!, 2)).toMatchObject({ model: "", promptVersion: "" });
    expect(step(summarized!, 3)).toMatchObject({ model: "scripted-model", promptVersion: expect.stringMatching(/^[0-9a-f]{12}$/) });
    expect(step(summarized!, 3).promptVersion).not.toBe(step(summarized!, 1).promptVersion);
  });

  it("does not split a done session again when the text of its lines changes", async () => {
    const h = running();
    await h.turns([["what changed?", 1]]);
    await h.due();
    // A digest of another form of the lines, as a Core that wrote the lines differently left it.
    h.store.connection().prepare("UPDATE skill_suggestion_work SET digest = 'other form'").run();
    h.clock.now += 24 * 60 * 60_000;
    await h.due();
    expect(h.model.of("split")).toHaveLength(1);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  });

  it("asks again with the errors of a split that fails its checks, and keeps the best answer", async () => {
    const model = scripted({ split: (p, nth) => splitByQuestion(p.prompt, { work_kind: nth < 3 ? "too short" : "Fix: it; most effort: it" }) });
    const h = running(model);
    await h.turns([["what changed?", 1]]);
    await h.due();
    expect(model.of("split")).toHaveLength(3);
    expect(model.of("split")[0]!.systemPrompt).not.toContain("Previous response errors");
    expect(model.of("split")[1]!.systemPrompt).toContain("Previous response errors to fix:\ntask 1: work_kind must contain 15-35 words, got 2");
    expect(h.tasks().map((t) => [t.workKind, records(t)[0]])).toEqual([["Fix: it; most effort: it", [1, "passed", "check_errors:work_kind_words"]]]);
  });

  it("fails the session when no answer of the split can be read", async () => {
    const model = scripted({ split: (_p, nth) => (nth === 2 ? '{"tasks": [' : "not json") });
    const h = running(model);
    await h.turns([["what changed?", 1]]);
    await h.due();
    expect(model.of("split")).toHaveLength(3);
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason: "model_output_invalid provider=openai step=split" });
    expect(h.tasks()).toEqual([]);
  });

  it.each<ModelStep>(["split", "summary"])("keeps the text of a failed %s call out of every log, record and state row", async (failing) => {
    const fail = () => {
      throw Object.assign(new Error(`rejected: ${MARKER}`), { statusCode: 500, responseBody: JSON.stringify({ error: MARKER }) });
    };
    const h = running(scripted({ [failing]: fail }));
    await h.turns([["fix the failing build", 10]]);
    for (let i = 0; i < 5; i++) await h.due();
    const reason = `model_call_failed status=500 provider=openai step=${failing}`;
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason });
    expect(h.stored()).not.toContain(MARKER);
    // Three waits for the provider, then the end.
    expect(h.logs.filter((l) => l.includes(reason))).toHaveLength(4);
    expect(h.logs.join("\n")).not.toContain(MARKER);
    if (failing === "summary") expect(records(h.tasks()[0]!)[2]).toEqual([3, "failed", reason]);
  });

  it("goes on from the first step without a record after a restart", async () => {
    let cut: (() => void) | undefined;
    const first = scripted({ summary: (p) => (p.prompt.includes("second") ? new Promise<string>((resolve) => (cut = () => resolve("late"))) : JSON.stringify({ summary: SUMMARY })) });
    const h = running(first);
    await h.turns([["first job", 10], ["second job", 10]]);
    const run = h.due();
    await expect.poll(() => cut).toBeDefined();
    h.worker.stop();
    cut!();
    await run;
    expect(h.tasks().map((t) => records(t).length)).toEqual([4, 2]);

    const second = scripted();
    h.use(second);
    const again = h.start();
    h.entry.worker = again;
    await h.due(again);
    expect(second.of("split")).toHaveLength(0);
    expect(second.of("summary")).toHaveLength(1);
    expect(second.of("summary")[0]!.prompt).toContain("second job");
    expect(h.tasks().map((t) => records(t)[2])).toEqual([[3, "passed", ""], [3, "passed", ""]]);
  });

  it("waits for a quota without counting a try, and gives the full result once the provider answers again", async () => {
    const quota = (retryAfter?: string): never => {
      throw Object.assign(new Error(`slow down ${MARKER}`), { statusCode: 429, responseHeaders: retryAfter ? { "retry-after": retryAfter } : {} });
    };
    const model = scripted({
      split: (p, nth) => (nth <= 6 ? quota() : splitByQuestion(p.prompt)),
      summary: (_p, nth) => (nth === 1 ? quota("3600") : JSON.stringify({ summary: SUMMARY })),
    });
    const h = running(model);
    await h.turns([["fix the failing build", 10]]);
    const waits = (step: string, ms: number) =>
      expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: `provider_quota kind=rate_limit status=429 provider=openai step=${step}`, next_at: h.clock.now + ms });
    for (let i = 0; i < 6; i++) {
      await h.due();
      waits("split", 600_000);
    }
    await h.due();
    waits("summary", 900_000);
    expect(records(h.tasks()[0]!)[2]).toEqual([3, "waiting", "provider_quota kind=rate_limit status=429 provider=openai step=summary"]);
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", tries: 0, reason: "" });
    expect(records(h.tasks()[0]!)).toEqual([[1, "passed", ""], [2, "passed", ""], [3, "passed", ""], [4, "stopped", "no_similar_task"]]);
    expect(h.stored() + h.logs.join("\n")).not.toContain(MARKER);
  });

  it.each<[string, Record<string, unknown>, number | undefined]>([
    ["a 429 with no wait", { statusCode: 429 }, 0],
    ["a 429 that names its wait", { statusCode: 429, responseHeaders: { "retry-after": "90" } }, 90_000],
    ["a used-up balance", { statusCode: 402 }, 0],
    ["a router that says when its quota resets", { statusCode: 503, responseBody: "Unavailable (reset after 2h)" }, 7_200_000],
    ["a paused provider", { name: "ProviderPausedError", retryAfterMs: 5_000 }, 5_000],
    ["a server error", { statusCode: 500 }, undefined],
    ["an overloaded provider", { statusCode: 503 }, undefined],
    ["a refused key", { statusCode: 401 }, undefined],
  ])("reads the wait that %s asks for", (_name, error, wait) => {
    expect(quotaWaitMs(Object.assign(new Error("x"), error))).toBe(wait);
  });

  it("keeps the tasks of the earlier run when the new split fails for good, and says so on the session", async () => {
    const model = scripted({
      split: (p, nth) => {
        if (nth > 1) throw Object.assign(new Error("down"), { statusCode: 500 });
        return splitByQuestion(p.prompt);
      },
    });
    const h = running(model);
    await h.turns([["first job", 1]]);
    await h.due();
    const before = h.tasks();
    await h.turns([["second job", 1]]);
    for (let i = 0; i < 5; i++) await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason: "model_call_failed status=500 provider=openai step=split", covered_turn_end: null });
    expect(h.tasks()).toEqual(before);
    expect(before[0]!.steps.get(1)!.at).toBeLessThan(h.clock.now);
  });

  it("stores which task a child task came from", async () => {
    const model = scripted({
      split: (p) => {
        const reply = JSON.parse(splitByQuestion(p.prompt)) as { tasks: SplitTaskReply[] };
        reply.tasks[1]!.parent_task = reply.tasks[0]!.label;
        return JSON.stringify(reply);
      },
    });
    const h = running(model);
    await h.turns([["first job", 1], ["a part of the first job", 1]]);
    await h.due();
    const [parent, child] = h.tasks();
    expect([parent!.parentTaskId, child!.parentTaskId]).toEqual([null, parent!.taskId]);
  });

  it("splits only the new turn of a session that goes on, and keeps its tasks", async () => {
    let during: string[] = [];
    let h!: ReturnType<typeof running>;
    const model = scripted({
      split: (p, nth) => {
        if (nth === 2) during = h.store.connection().prepare("SELECT label FROM skill_suggestion_tasks").all().map((r) => String(r.label));
        return splitByQuestion(p.prompt);
      },
    });
    h = running(model);
    await h.turns([["first job", 1]]);
    await h.due();
    const before = h.tasks().map((t) => t.taskId);
    await h.turns([["second job", 1]]);
    await h.due();
    expect(during).toEqual(["first job"]);
    expect(h.tasks().map((t) => t.label)).toEqual(["first job", "second job"]);
    expect(h.tasks().map((t) => t.taskId)).toContain(before[0]);
    expect(model.of("split")[1]!.prompt).not.toContain("USER: first job");
    expect(h.store.connection().prepare("SELECT COUNT(*) AS n FROM skill_suggestion_tasks").get()).toEqual({ n: 2 });
    expect(h.store.connection().prepare("SELECT COUNT(*) AS n FROM skill_suggestion_steps").get()).toEqual({ n: 4 });
  });

  it("finishes the run that a new turn arrives in, and reads that turn in the next one", async () => {
    let h!: ReturnType<typeof running>;
    const model = scripted({
      split: async (p, nth) => {
        if (nth === 1) await h.turns([["second job", 10]]);
        return splitByQuestion(p.prompt);
      },
    });
    h = running(model);
    await h.turns([["first job", 10]]);
    await h.due();
    expect(model.of("split")).toHaveLength(1);
    expect(h.tasks().map((t) => t.label)).toEqual(["first job"]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0 });
    await h.due();
    expect(h.tasks().map((t) => t.label)).toEqual(["first job", "second job"]);
  });

  it("splits the turns of each team apart", async () => {
    const h = running();
    await h.turns([["work of the first team", 10, "team-1/a"], ["work of the second team", 1, "team-2/b"]]);
    await h.due();
    expect(h.model.of("split").map((c) => [c.prompt.includes("first team"), c.prompt.includes("second team")])).toEqual([[true, false], [false, true]]);
    expect(h.tasks("team-1").map((t) => t.label)).toEqual(["work of the first team"]);
    expect(h.tasks("team-2").map((t) => t.label)).toEqual(["work of the second team"]);
  });

  it("holds no capture write while it waits for the model", async () => {
    let answer: (() => void) | undefined;
    const model = scripted({ split: (p) => new Promise<string>((resolve) => (answer = () => resolve(splitByQuestion(p.prompt)))) });
    const h = running(model);
    await h.turns([["first job", 1]]);
    const run = h.due();
    await expect.poll(() => answer).toBeDefined();
    h.notified.length = 0;
    await h.turns([["another session", 1]], "ag2");
    expect(h.l0).toContain("another session");
    expect(h.notified).toHaveLength(1);
    answer!();
    await run;
    expect(h.tasks().map((t) => t.label)).toEqual(["first job"]);
  });

  it("stops before digesting when the run row is lost while lines are prepared", async () => {
    const h = running();
    await h.turns([["first job", 10]]);
    const openWork = vi.spyOn(SkillSuggestionStore.prototype, "openWork");
    let clockCalls = 0;
    let lineCalls = 0;
    const runSteps = h.h.handler;
    h.h.handler = async (session) => {
      lineCalls = session.teams[0]!.items.length + 1;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => {
        clockCalls++;
        if (clockCalls === 1) h.worker.stop();
        return 0;
      });
      cleanups.push(() => clock.mockRestore());
      await runSteps(session);
    };
    cleanups.push(() => openWork.mockRestore());

    await h.due();

    expect(clockCalls).toBe(lineCalls);
    expect(openWork).not.toHaveBeenCalled();
  });

  it("stops before opening work when the run row is lost while the digest is prepared", async () => {
    const h = running();
    await h.turns([["first job", 10]]);
    const openWork = vi.spyOn(SkillSuggestionStore.prototype, "openWork");
    let clockCalls = 0;
    let stopAt = 0;
    let stopped = false;
    const runSteps = h.h.handler;
    h.h.handler = async (session) => {
      stopAt = session.teams[0]!.items.length + 2;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => {
        clockCalls++;
        if (clockCalls === stopAt) {
          stopped = true;
          h.worker.stop();
        }
        return 0;
      });
      cleanups.push(() => clock.mockRestore());
      await runSteps(session);
    };
    cleanups.push(() => openWork.mockRestore());

    await h.due();

    expect(stopped).toBe(true);
    expect(clockCalls).toBeGreaterThan(stopAt);
    expect(openWork).not.toHaveBeenCalled();
  });
});

describe("on the gateway", () => {
  it("logs a failed split under its own stage name, and its text in no server log line or state row", async () => {
    // The model source of the split setting, which refuses the request and quotes it.
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: `bad request ${MARKER}`, type: "invalid_request_error" } }), { status: 400 }));
    cleanups.push(() => vi.unstubAllGlobals());
    const setting = {
      source: { group_id: "group-1", base_url: "https://models.example.com", api_key: "source-key", source_provider: "other", source_formats: ["anthropic-messages"] },
      model: "model-a",
      level: "medium",
    };
    const h = setup();
    const lines: string[] = [];
    const logger = { debug: (m: string) => lines.push(m), info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    const llm = { enabled: true, baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key", model: "server-model" };
    const config = parseConfig({ llm, skillSuggestions: { enabled: true }, pipeline: { l1IdleTimeoutSeconds: 0 } });
    const core = new TdaiCore({ hostAdapter: new StandaloneHostAdapter({ dataDir: h.dir, llmConfig: llm, logger, platform: "gateway" }), config, instanceId: "instance-1" });
    const calls: { stage: string; trace_name: string; outcome: string }[] = [];
    (core as unknown as { vectorStore: unknown }).vectorStore = { insertLlmCall: async (r: (typeof calls)[number]) => void calls.push(r) };
    const metadata = {
      skillModelRuntime: async () => setting, getEmbeddingRuntimeConfig: async () => null, getDecisionProviderRuntime: async () => null,
      teamAnalysis: async () => ({ on: true, wasOn: () => true }), skillAnalysisModels: async () => ({}),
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
      gateway.skillSuggestions.stop();
      capture.stop();
      gateway.deviceCaptureStore.close();
    });

    // One captured turn, as the capture history leaves it.
    const db = gateway.deviceCaptureStore.connection();
    const endedAt = Date.now();
    db.prepare(
      "INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, l0_done, timeline_done, resolved, team_id) VALUES ('dev-a', 's1', 't1', 'user-a', 'sess-a', 'claude', 1, ?, 1, 1, 1, 1, 'team-1')",
    ).run(endedAt);
    const item = db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES ('dev-a', 's1', 't1', ?, ?)");
    item.run(0, JSON.stringify({ id: "s1.0", ts: endedAt, type: "user_message", text: "fix the failing build" }));
    // Enough model calls that the turn is split while its session is not at rest.
    for (let i = 1; i <= MIN_MODEL_CALLS; i++) item.run(i, JSON.stringify({ id: `s${i + 1}.0`, ts: endedAt, type: "assistant_message", text: "looked" }));
    gateway.deviceCaptureStore.onTurnsChanged!([{ userId: "user-a", sessionId: "sess-a", agentKey: null, endedAt }]);
    // The first run is one hour after the first turn ended, whatever the idle time of the memory pipeline is.
    expect((db.prepare("SELECT next_at FROM skill_suggestion_sessions").get() as { next_at: number }).next_at).toBe(endedAt + 60 * 60_000);
    db.exec("UPDATE skill_suggestion_sessions SET next_at = 0");
    await gateway.skillSuggestions.runDue();

    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toMatchObject({ stage: "skill-suggestion-split", trace_name: "skill-suggestion-split", outcome: "error" });
    expect(db.prepare("SELECT reason, status FROM skill_suggestion_sessions").get()).toEqual({ reason: "model_call_failed status=400 provider=other step=split", status: "waiting" });
    expect(lines.filter((l) => l.includes("step=split"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(MARKER);
  });
});
