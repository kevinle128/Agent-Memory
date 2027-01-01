import { DatabaseSync } from "node:sqlite";
import { sessionTurnsOfTeam } from "../device-capture/test-support.js";
/** What the judge stores for a use, when it calls, and when a use waits. */
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_LLM_CALL_LOG_CONFIG, keepModelCall, modelCallsWritten } from "../core/report/llm-call-recorder.js";
import type { ModelCallRecord } from "../core/report/llm-call-types.js";
import { readSkillSuggestions } from "../skill-suggestions/read.js";
import { splitByQuestion } from "../skill-suggestions/run-test-support.js";
import { skillJudge, type SkillJudgeDeps } from "./judge.js";
import { ACTIVE_PROMPT } from "./prompt.js";
import { createJudgeTable, FAULTY_VERSION, GUESSING_VERSION, JudgeStore, rowReader } from "./store.js";
import { bodyText, failed, judgement, judging, oneTask, oneUse, read, reply, skillCall, teamLangfuse, RUNTIME, type Answering } from "./test-support.js";
import { SkillJudgeWorker } from "./worker.js";
import { readFileSync } from "node:fs";

const MINUTE = 60_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");

/** A source that holds its answer until the test lets it go. */
function held(answer: Answering) {
  let release!: () => void;
  let asked!: () => void;
  const sent = new Promise<void>((resolve) => (asked = resolve));
  const answering: Answering = (r) => new Promise((resolve) => ((release = () => resolve(answer(r))), asked()));
  return { answering, sent, release: () => release() };
}

describe("a judged use", () => {
  it("judges the task as it is now when a turn arrives while its turns are read", async () => {
    const h = judging();
    await oneUse(h);
    h.store.connection().prepare("UPDATE skill_use_judgements SET digest = 'stale'").run();
    const read = h.store.sessionTurns.bind(h.store);
    vi.spyOn(h.store, "sessionTurns").mockImplementation(async (...args) => {
      const turns = await read(...args);
      h.store.connection().prepare("UPDATE skill_suggestion_sessions SET covered_turn_end = NULL, status = 'waiting'").run();
      return turns;
    });
    await h.pass(0);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
  });

  it("leaves the use waiting without a write when Core stops while the turns are read", async () => {
    const h = judging();
    await oneUse(h);
    const read = h.store.sessionTurns.bind(h.store);
    vi.spyOn(h.store, "sessionTurns").mockImplementation(async (...args) => {
      const turns = await read(...args);
      h.judge.stop();
      return turns;
    });
    await h.pass(0);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", asked_at: null, goal: null, reason: "" })]);
  });

  it("holds the answer, the model and the prompt that gave it", async () => {
    const h = judging();
    h.source.answering = (r) =>
      reply(r, judgement({
        goal: "no", follow: "broken", note: "The build step was left out. password: Zq81kLm29xPw",
        problem: { step: "S1", text: "token=Zq81kLm29xPwRt5u was not rotated" }, correction: "t1", evidence: ["t1", "t2", "t9"],
      }));
    await oneUse(h);
    await h.pass(0);
    const [row] = h.rows();
    const [task] = h.tasks();
    const call = await h.loadKey("c1");
    expect(row).toMatchObject({
      status: "judged", reason: "", goal: "no", follow: "broken", tries: 0, asked_at: null, fault_at: null,
      source_name: "Test source", model: "model-a", thinking: "medium", prompt_version: ACTIVE_PROMPT.version, judged_at: h.clock.now,
      tokens_in: 100, tokens_out: 10,
    });
    expect(row!.note).toBe("The build step was left out. password: [redacted]");
    expect(row!.problem_text).toBe("token=[redacted] was not rotated");
    expect(JSON.parse(String(row!.problem_step))).toEqual({ id: "S1", line: "# notes" });
    const first = task!.itemRanges[0]![0];
    expect(row!.correction).toBe(first);
    const turn = { deviceId: "dev-a", streamId: "s1", turnId: "t-1" };
    expect(JSON.parse(String(row!.evidence))).toEqual([{ key: first, ...turn }, { key: `dev-a/s1/${call}`, ...turn }]);
    const [sent] = h.source.asked();
    expect(sent!.body.messages[0]).toEqual({ role: "system", content: readFileSync(ACTIVE_PROMPT.file, "utf8") });
    expect(sent!.body).toMatchObject({ model: "model-a", reasoning_effort: "medium", max_completion_tokens: 16_000 });
    expect(sent!.user).toContain('<skill name="notes">');
    expect(sent!.user).toContain("[t1] USER: write the notes");
  });

  it("holds the turn of each cited item, also for a stream whose id has a slash", async () => {
    const h = judging();
    const turnId = await h.turn("write the notes", [skillCall("c1", "notes")], { stream: "pane/1" });
    await h.due();
    await h.pass(0);
    expect(JSON.parse(String(h.rows()[0]!.evidence))).toEqual([expect.objectContaining({ deviceId: "dev-a", streamId: "pane/1", turnId })]);
  });

  it("puts a second stream skill in the same judge packet", async () => {
    const h = judging();
    h.split.answer = oneTask;
    await h.turn("work for notes", [], { slash: bodyText("notes"), stream: "s1" });
    await h.turn("continue for pages", [], { slash: bodyText("pages"), stream: "pane/1" });
    await h.due();
    await h.pass(0);
    expect(h.source.asked()[0]!.user).toContain('<skill name="notes">');
    expect(h.source.asked()[0]!.user).toContain("Base directory for this skill: /work/skills/pages");
  });

  it("stores the body that the evidence cites as the key of its load", async () => {
    const h = judging();
    h.source.answering = (r) => reply(r, judgement({ evidence: ["t2"] }));
    await h.turn("run it", [], { slash: bodyText("notes") });
    await h.due();
    await h.pass(0);
    const load = h.store.skillLoadsOfSession("user-a", "team-1", "sess-ag1", await sessionTurnsOfTeam(h.store, "user-a", "team-1", "sess-ag1"))[0]!.load;
    const [sent] = h.source.asked();
    expect(sent!.user).toContain("[t2] USER: Base directory for this skill:");
    expect(JSON.parse(String(h.rows()[0]!.evidence))).toEqual([{ key: `dev-a/s1/${load.itemKey}`, deviceId: "dev-a", streamId: "s1", turnId: "t-1" }]);
  });

  it("is unknown without evidence, and says so", async () => {
    const h = judging();
    h.source.answering = (r) => reply(r, judgement({ evidence: ["t99"] }));
    await oneUse(h);
    await h.pass(0);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", goal: "unknown", follow: "unknown", reason: "no_evidence" })]);
  });

  it.each([["the Anthropic format", "anthropic-messages", "vendor/model-x"], ["the chat format", "openai-chat", "other-model-y"]])(
    "gets the same result through a source in %s",
    async (_name, format, model) => {
      const h = judging();
      h.config.runtime = { ...RUNTIME, model, source: { ...RUNTIME.source, source_formats: [format] } };
      await oneUse(h);
      await h.pass(0);
      expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", goal: "yes", follow: "full", model, tokens_in: 100, tokens_out: 10 })]);
    },
  );

  it("sums the tokens of every call that reported them, a cut answer too", async () => {
    const h = judging();
    const replies: Parameters<typeof reply>[2][] = [{ stop: "cut", tokens: [1000, 20] }, { stop: "cut", tokens: [2000, 30] }, { tokens: [3000, 40] }];
    h.source.answering = (r) => reply(r, judgement(), replies.shift());
    await oneUse(h);
    for (let i = 0; i < 3; i++) await h.pass();
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", tokens_in: 6000, tokens_out: 90 })]);
  });

  it("leaves the token columns empty when the source reports none", async () => {
    const h = judging();
    h.source.answering = (r) => reply(r, judgement(), { tokens: null });
    await oneUse(h);
    await h.pass(0);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", tokens_in: null, tokens_out: null })]);
  });

  it("is stored once, also with two workers on one database", async () => {
    const h = judging();
    await oneUse(h);
    const other = new SkillJudgeWorker(h.options());
    await Promise.all([h.judge.runDue(), other.runDue()]);
    expect(h.source.requests).toHaveLength(1);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
  });

  it("is not written over an answer that another writer stored during the call", async () => {
    const h = judging();
    const call = held((r) => reply(r, judgement({ note: "late" })));
    h.source.answering = call.answering;
    await oneUse(h);
    const running = h.judge.runDue();
    await call.sent;
    h.store.connection().prepare("UPDATE skill_use_judgements SET status = 'judged', note = 'first'").run();
    call.release();
    await running;
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", note: "first", tokens_in: 100 })]);
  });

  it("is stored when the team goes off during the call, and no next use is sent", async () => {
    const h = judging();
    const call = held((r) => reply(r, judgement()));
    h.source.answering = call.answering;
    await h.turn("write the notes", [skillCall("c1", "notes"), skillCall("c2", "pages")]);
    await h.due();
    const running = h.judge.runDue();
    await call.sent;
    h.team.on = false;
    call.release();
    await running;
    expect(h.rows().map((r) => r.status)).toEqual(["judged", "waiting"]);
    expect(h.source.requests).toHaveLength(1);
  });

  it("is not stored when a turn of the task changes during the call", async () => {
    const h = judging();
    const call = held((r) => reply(r, judgement()));
    h.source.answering = call.answering;
    await oneUse(h);
    const running = h.judge.runDue();
    await call.sent;
    // A late reply opens the turn again: its revision goes up and the session waits for a new split.
    h.store.connection().exec("UPDATE device_capture_turns SET rev = rev + 1; UPDATE skill_suggestion_sessions SET covered_turn_end = NULL, status = 'waiting'");
    call.release();
    await running;
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", goal: null, asked_at: null, tries: 0, reason: "task_changed", tokens_in: 100 })]);
  });

  it("is stored when a split of a new turn comes during the call", async () => {
    const h = judging();
    const call = held((r) => reply(r, judgement()));
    h.source.answering = call.answering;
    await oneUse(h);
    const running = h.judge.runDue();
    await call.sent;
    const before = h.rows()[0]!.task_id;
    await h.turn("another job");
    await h.due();
    expect(h.tasks()).toHaveLength(2);
    expect(h.rows()[0]!.task_id).toBe(before);
    call.release();
    await running;
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
    expect(h.source.requests).toHaveLength(1);
  });

  it("is not made when the team goes off while the packet is built", async () => {
    const h = judging();
    await oneUse(h);
    const options = h.options();
    const off = new SkillJudgeWorker({ ...options, judge: async (use, runtime, current) => ((h.team.on = false), options.judge(use, runtime, current)) });
    await off.runDue();
    expect(h.source.requests).toEqual([]);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "waiting", tries: 0 })]);
  });
});

describe("the content of a task", () => {
  const changed = async (change: (h: ReturnType<typeof judging>) => void | Promise<void>) => {
    const h = judging();
    await oneUse(h);
    await change(h);
    await h.pass(0);
    return h;
  };
  const rev = (h: ReturnType<typeof judging>) => h.store.connection().exec("UPDATE device_capture_turns SET rev = rev + 1");
  const onceJudged = (h: ReturnType<typeof judging>) => {
    expect(h.source.requests).toHaveLength(1);
    expect(h.rows().filter((r) => r.replaced_at == null)).toEqual([expect.objectContaining({ status: "judged" })]);
  };

  it("is judged as it is now when a turn was rebuilt with the same text and no split is to come", async () => {
    // The turn opens again, and the run that follows keeps the tasks: the text of the history did not change.
    const h = await changed(async (h) => {
      rev(h);
      h.store.connection().exec("UPDATE skill_suggestion_sessions SET covered_turn_end = NULL, status = 'waiting'");
      await h.due();
    });
    onceJudged(h);
  });

  it("is judged when a turn moved to the other capture file, which no run follows", async () => {
    onceJudged(await changed(rev));
  });

  it("is judged when the team was off at a later split and is on again with no new turn", async () => {
    const h = judging();
    h.split.answer = oneTask;
    await oneUse(h);
    h.team.on = false;
    await h.turn("and more");
    await h.due();
    await h.pass(0);
    expect(h.source.requests).toEqual([]);
    h.team.on = true;
    await h.pass(0);
    onceJudged(h);
  });

  it("is judged while a new turn of the session is not split yet", async () => {
    const h = await changed(async (h) => {
      rev(h);
      await h.turn("and more", [read("c9", "pages")]);
    });
    onceJudged(h);
  });
});

describe("a use without its text", () => {
  /** Two skills in one task; the request that carried the body of `gone` can no longer be read for it. */
  const twoBodies = async (gone: string[]) => {
    const h = judging();
    await h.turn("write the notes", [skillCall("c1", "notes"), skillCall("c2", "pages")]);
    await h.due();
    for (const name of gone) h.store.connection().prepare("UPDATE device_capture_skill_loads SET sha256 = 'other' WHERE skill_name = ?").run(name);
    await h.pass(0);
    return h;
  };

  it("says that the text of another load is gone, without a call", async () => {
    const h = await twoBodies(["pages"]);
    expect(h.rows().map((r) => [r.status, r.follow, r.goal, r.reason])).toEqual([["judged", "unknown", "unknown", "other_load_no_text"], ["judged", "unknown", "unknown", "no_skill_text"]]);
    expect(h.source.requests).toEqual([]);
  });

  it("says that its own text is gone when both are", async () => {
    const h = await twoBodies(["notes", "pages"]);
    expect(h.rows().map((r) => r.reason)).toEqual(["no_skill_text", "no_skill_text"]);
    expect(h.source.requests).toEqual([]);
  });

  it("waits for the Langfuse of its team only, and is judged once the rows are read", async () => {
    const h = judging();
    h.team.ids.add("team-2");
    await h.turn("work for two", [skillCall("c1", "notes")], { task: "team-2/1" });
    await h.turn("another job", [skillCall("c2", "pages")]);
    await h.due();
    h.config.rowsGone.add("team-2");
    await h.pass(0);
    const of = (teamId: string) => h.rows().find((r) => r.team_id === teamId);
    expect(of("team-2")).toMatchObject({ status: "waiting", tries: 0, reason: "langfuse_not_connected", next_at: h.clock.now + 10 * MINUTE });
    expect(of("team-1")).toMatchObject({ status: "judged" });
    h.config.rowsGone.clear();
    await h.pass(10 * MINUTE);
    expect(of("team-2")).toMatchObject({ status: "judged", goal: "yes" });
  });

  it("does not hold a later use of the same team whose rows are there", async () => {
    const h = judging();
    await oneUse(h);
    await h.turn("another job", [skillCall("c2", "pages")]);
    await h.due();
    // The request of the first use is gone, that of the second one is not.
    h.store.connection().prepare("DELETE FROM device_capture_rows WHERE seq <= 6").run();
    for (let i = 0; i < 3; i++) await h.pass(10 * MINUTE);
    expect(h.rows().map((r) => [r.status, r.reason])).toEqual([["waiting", "langfuse_not_connected"], ["judged", ""]]);
  });

  /** Team 2 has three uses whose rows are deleted and a Langfuse that is down; team 1 has one use with its rows. */
  const deadLangfuse = async (withRows: string[] = []) => {
    const h = judging();
    h.team.ids.add("team-2");
    const gone: string[] = [];
    for (const [i, question] of ["work for two", "explain the release", "tune the query"].entries()) gone.push(await h.turn(question, [skillCall(`g${i}`, `skill-${i}`)], { task: "team-2/1" }));
    for (const question of withRows) await h.turn(question, [skillCall("c2", "pages")], { task: "team-2/1" });
    await h.turn("another job", [skillCall("c1", "notes")]);
    await h.due();
    for (const turnId of gone) h.config.rowsGone.add(turnId);
    const langfuse = await teamLangfuse(h);
    h.config.langfuse.set("team-2", langfuse.connection);
    const of = (teamId: string) => h.rows().filter((r) => r.team_id === teamId).map((r) => [r.status, r.tries, r.reason]);
    return { h, gone, langfuse, of };
  };

  it("asks a Langfuse that is down once, however many uses of its team wait, and judges the other team", async () => {
    const { h, langfuse, of } = await deadLangfuse();
    await h.pass(0);
    expect(langfuse.requests).toHaveLength(1);
    expect(of("team-1")).toEqual([["judged", 0, ""]]);
    expect(of("team-2")).toEqual(Array(3).fill(["waiting", 0, "langfuse_unreachable"]));
  });

  it("judges a use of that team whose rows are there while its Langfuse is left alone", async () => {
    const { h, langfuse, of } = await deadLangfuse(["a job with its rows"]);
    // It comes due a minute after the read that failed.
    h.store.connection().prepare("UPDATE skill_use_judgements SET next_at = ? WHERE id = (SELECT MAX(id) FROM skill_use_judgements WHERE team_id = 'team-2')").run(h.clock.now + MINUTE);
    await h.pass(0);
    expect(of("team-2").at(-1)).toEqual(["waiting", 0, ""]);
    await h.pass(MINUTE);
    expect(of("team-2").at(-1)).toEqual(["judged", 0, ""]);
    expect(langfuse.requests).toHaveLength(1);
  });

  it("judges the uses of that team after 10 minutes once its Langfuse answers, without a try", async () => {
    const { h, gone, langfuse, of } = await deadLangfuse();
    await h.pass(0);
    await langfuse.serve(gone);
    await h.pass(10 * MINUTE);
    expect(of("team-2")).toEqual(Array(3).fill(["judged", 0, ""]));
  });

  it("uses a changed connection of the team at the latest after those 10 minutes", async () => {
    const { h, gone, langfuse, of } = await deadLangfuse();
    await h.pass(0);
    const next = await teamLangfuse(h);
    await next.serve(gone);
    h.config.langfuse.set("team-2", next.connection);
    await h.pass(10 * MINUTE);
    expect(next.requests.length).toBeGreaterThan(0);
    expect(langfuse.requests).toHaveLength(1);
    expect(of("team-2")).toEqual(Array(3).fill(["judged", 0, ""]));
  });

  it("is judged by itself once the model of the judge is back", async () => {
    const h = judging();
    h.config.missing = true;
    await oneUse(h);
    await h.pass(0);
    expect(h.source.requests).toEqual([]);
    h.config.missing = false;
    await h.pass(0);
    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
  });
});

it("asks for no model or provider by name outside the call of a source", () => {
  for (const file of ["judge.ts", "worker.ts", "store.ts", "uses.ts", "read.ts"]) {
    expect(readFileSync(new URL(file, import.meta.url), "utf8")).not.toMatch(/claude|sonnet|haiku|opus|gpt|gemini|anthropic|openai/i);
  }
});

it("does not send a use while the source refuses it for the text of its quota", async () => {
  const h = judging();
  h.source.answering = () => failed(503, "insufficient_quota");
  await oneUse(h);
  await h.pass(0);
  await h.pass(MINUTE);
  expect(h.source.requests).toHaveLength(1);
});

describe("the kept input of a call of the judge", () => {
  /** The judge of this capture with a place that takes what it keeps. */
  async function kept(answering: Answering) {
    const h = judging();
    h.source.answering = answering;
    const calls: ModelCallRecord[] = [];
    const worker = new SkillJudgeWorker({ ...h.options(), judge: skillJudge({ ...(h.options() as unknown as SkillJudgeDeps), keep: (call) => calls.push(call) }) });
    await oneUse(h);
    h.clock.now += 60 * MINUTE;
    await worker.runDue();
    return { h, calls };
  }

  it("is what the source got and what it answered, with the team, the user and the session", async () => {
    const answer = judgement();
    const { h, calls } = await kept((r) => reply(r, r.test ? "OK" : answer));
    const [sent] = h.source.asked();
    expect(calls).toMatchObject([{
      stage: "skill_judge", model: "model-a", teamId: "team-1", userId: "user-a", answer, thinking: "medium", maxOutputTokens: 16_000,
      tokensIn: 100, tokensOut: 10, sessions: [{ userId: "user-a", sessionId: "sess-ag1" }],
    }]);
    expect(calls[0]!.system).toBe(readFileSync(ACTIVE_PROMPT.file, "utf8"));
    expect(calls[0]!.prompt).toBe(sent!.user);
  });

  it("is kept also for an answer that the step cannot read", async () => {
    const { calls, h } = await kept((r) => reply(r, "no JSON here"));
    expect(h.rows()[0]!.status).not.toBe("judged");
    expect(calls.map((c) => c.answer)).toEqual(["no JSON here"]);
  });

  it("leaves the row of the use as it is without it, when the store of the kept calls throws", async () => {
    const h = judging();
    const config = { ...DEFAULT_LLM_CALL_LOG_CONFIG, keepTextStages: ["skill_judge"] };
    const callLog = { config, getStore: () => { throw new Error("broken"); }, getInstanceId: () => "inst-1", logger: { warn: () => {} } };
    const worker = new SkillJudgeWorker({ ...h.options(), judge: skillJudge({ ...(h.options() as unknown as SkillJudgeDeps), keep: (call) => keepModelCall(callLog, call) }) });
    await oneUse(h);
    h.clock.now += 60 * MINUTE;
    await worker.runDue();
    await modelCallsWritten();
    expect(h.rows()[0]).toMatchObject({ status: "judged", tries: 0, reason: "" });
  });

  it.each([
    ["is cut", (r: Parameters<Answering>[0]) => reply(r, "half", { stop: "cut" })],
    ["is refused", (r: Parameters<Answering>[0]) => reply(r, "no", { stop: "refusal" })],
    ["is empty", (r: Parameters<Answering>[0]) => reply(r, "")],
    ["cannot be parsed", () => new Response("<html>")],
  ] as [string, Answering][])("is not kept when the reply %s", async (_name, answering) => {
    const { calls, h } = await kept(answering);
    expect(h.source.asked()).toHaveLength(1);
    expect(calls).toEqual([]);
  });
});

describe("the judgements of the faulty version at a start", () => {
  /** Five uses: two judged by the faulty version, one judged by a later one, one waiting and one stopped. */
  async function mixed() {
    const h = judging();
    await h.turn("write the notes", ["c1", "c2", "c3", "c4", "c5"].map((id, i) => skillCall(id, `skill-${i}`)));
    await h.due();
    const set = h.store.connection().prepare("UPDATE skill_use_judgements SET status = ?, prompt_version = ?, goal = ?, note = ?, judged_at = ? WHERE id = ?");
    const [a, b, c, , e] = h.rows().map((r) => r.id as number);
    set.run("judged", FAULTY_VERSION, "yes", "old a", T0, a!);
    set.run("judged", FAULTY_VERSION, "no", "old b", T0, b!);
    set.run("judged", "a1b2c3d4e5f6", "yes", "new c", T0, c!);
    set.run("stopped", FAULTY_VERSION, null, null, null, e!);
    return h;
  }
  const restart = (h: ReturnType<typeof judging>) => new SkillJudgeWorker(h.options()).recover();

  it("replaces each of them with one waiting row for the same load, and keeps every answer", async () => {
    const h = await mixed();
    const before = h.rows();
    restart(h);
    const after = h.rows();
    expect(after).toHaveLength(7);
    for (const old of before.slice(0, 2)) {
      expect(after.find((r) => r.id === old.id)).toEqual({ ...old, replaced_at: h.clock.now, task_id: null });
      const next = after.filter((r) => r.item_key === old.item_key && r.replaced_at == null);
      expect(next).toEqual([expect.objectContaining({ status: "waiting", tries: 0, next_at: h.clock.now, task_id: old.task_id, digest: old.digest, prompt_version: null, note: null })]);
      for (const column of ["team_id", "user_id", "session_id", "device_id", "stream_id", "turn_id"]) expect(next[0]![column]).toBe(old[column]);
    }
    expect(after.filter((r) => before.slice(2).some((old) => old.id === r.id))).toEqual(before.slice(2));
  });

  it("changes nothing at a second start", async () => {
    const h = await mixed();
    restart(h);
    const once = h.rows();
    h.clock.now += MINUTE;
    restart(h);
    expect(h.rows()).toEqual(once);
  });

  it("leaves all rows as they were when a new row cannot be stored", async () => {
    const h = await mixed();
    const before = h.rows();
    h.store.connection().exec("CREATE TRIGGER no_new_row BEFORE INSERT ON skill_use_judgements BEGIN SELECT RAISE(ABORT, 'no new row'); END");
    expect(() => restart(h)).toThrow("no new row");
    expect(h.rows()).toEqual(before);
  });

  it("does not judge the new row of a task that is not finished", async () => {
    const h = judging();
    await oneUse(h);
    // A database from before: a task that is still open could have a judged use.
    const db = h.store.connection();
    db.prepare("UPDATE skill_use_judgements SET status = 'judged', prompt_version = ?").run(FAULTY_VERSION);
    db.prepare("UPDATE skill_suggestion_tasks SET status = 'ongoing'").run();
    restart(h);
    await h.pass();
    expect(h.source.asked()).toEqual([]);
    expect(h.live()).toEqual([expect.objectContaining({ status: "waiting", prompt_version: null })]);
    db.prepare("UPDATE skill_suggestion_tasks SET status = 'done'").run();
    await h.pass();
    expect(h.live()).toEqual([expect.objectContaining({ status: "judged", prompt_version: ACTIVE_PROMPT.version })]);
  });

  it("judges the new row, which gets the version of now", async () => {
    const h = judging();
    await oneUse(h);
    h.store.connection().prepare("UPDATE skill_use_judgements SET status = 'judged', prompt_version = ?, goal = 'no'").run(FAULTY_VERSION);
    restart(h);
    await h.pass();
    expect(h.rows()).toEqual([
      expect.objectContaining({ prompt_version: FAULTY_VERSION, replaced_at: expect.any(Number) }),
      expect.objectContaining({ status: "judged", prompt_version: ACTIVE_PROMPT.version, goal: "yes", replaced_at: null }),
    ]);
  });
});

describe("the negative judgements of the version that guessed at a start", () => {
  /** `follow`, `reason` and whether the load of the use read only a part; all are judged by one version, the last without a call. */
  const ROWS = [
    ["broken", "", 0],
    ["unknown", "", 0],
    ["unknown", "no_evidence", 0],
    ["full", "", 1],
    ["full", "", 0],
    ["not_used", "", 0],
    ["not_used", "", 1],
    [null, "no_skill_text", 0],
  ] as const;

  /** A judge database with these rows; the table of the loads is in `loads`, or nowhere. */
  function seeded(loads: "main" | "other" | null) {
    const db = new DatabaseSync(":memory:");
    createJudgeTable(db);
    if (loads === "other") db.exec("ATTACH DATABASE ':memory:' AS other");
    if (loads) db.exec(`CREATE TABLE ${loads}.device_capture_skill_loads (device_id TEXT, stream_id TEXT, turn_id TEXT, item_key TEXT, partial INTEGER)`);
    ROWS.forEach(([follow, reason, partial], i) => {
      db.prepare(`INSERT INTO skill_use_judgements (team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, task_id, digest, status, reason, next_at, follow, prompt_version)
        VALUES ('team', 'user', 'session', 'dev', 'stream', 'turn', ?, ?, 'digest', 'judged', ?, 0, ?, ?)`)
        .run(`k${i}`, `task-${i}`, reason, follow, follow ? GUESSING_VERSION : null);
      if (loads) db.prepare(`INSERT INTO ${loads}.device_capture_skill_loads VALUES ('dev', 'stream', 'turn', ?, ?)`).run(`k${i}`, partial);
    });
    return db;
  }
  const waiting = (db: DatabaseSync) => db.prepare("SELECT item_key, task_id FROM skill_use_judgements WHERE status = 'waiting' AND replaced_at IS NULL ORDER BY id").all();
  const all = (db: DatabaseSync) => db.prepare("SELECT * FROM skill_use_judgements ORDER BY id").all();
  const rows = (...n: number[]) => n.map((i) => ({ item_key: `k${i}`, task_id: `task-${i}` }));

  it.each([["main"], ["other"]] as const)("judges again broken, unknown and the full of a partial load, found in %s", (file) => {
    const db = seeded(file);
    new JudgeStore(db).recover(T0);
    expect(waiting(db)).toEqual(rows(0, 1, 2, 3));
    expect(db.prepare("SELECT COUNT(*) AS n FROM skill_use_judgements").get()).toEqual({ n: ROWS.length + 4 });
  });

  it("changes only broken and unknown when no file has the loads", () => {
    const db = seeded(null);
    new JudgeStore(db).recover(T0);
    expect(waiting(db)).toEqual(rows(0, 1, 2));
  });

  it("changes nothing at a second start", () => {
    const db = seeded("main");
    new JudgeStore(db).recover(T0);
    const once = all(db);
    new JudgeStore(db).recover(T0 + MINUTE);
    expect(all(db)).toEqual(once);
  });

  it("leaves all rows as they were when a new row cannot be stored", () => {
    const db = seeded("main");
    const before = all(db);
    db.exec("CREATE TRIGGER no_new_row BEFORE INSERT ON skill_use_judgements BEGIN SELECT RAISE(ABORT, 'no new row'); END");
    expect(() => new JudgeStore(db).recover(T0)).toThrow("no new row");
    expect(all(db)).toEqual(before);
  });
});

describe("the judgements of guide 3.4 at a start", () => {
  const GUIDE_3_4 = "f308cea25b05";
  /** `follow`, `reason`, version, whether the load read only a part, task, and the time a row became history. */
  const ROWS = [
    ["broken", "", GUIDE_3_4, 0, "task-0", null],
    ["unknown", "", GUIDE_3_4, 0, "task-1", null],
    ["unknown", "no_evidence", GUIDE_3_4, 0, "task-2", null],
    ["full", "", GUIDE_3_4, 1, "task-3", null],
    ["full", "", GUIDE_3_4, 0, "task-4", null],
    ["not_used", "", GUIDE_3_4, 0, "task-5", null],
    ["broken", "", ACTIVE_PROMPT.version, 0, "task-6", null],
    ["broken", "", GUIDE_3_4, 0, null, null],
    ["broken", "", GUIDE_3_4, 0, null, 5],
  ] as const;

  function seeded() {
    const db = new DatabaseSync(":memory:");
    createJudgeTable(db);
    db.exec("CREATE TABLE device_capture_skill_loads (device_id TEXT, stream_id TEXT, turn_id TEXT, item_key TEXT, partial INTEGER)");
    ROWS.forEach(([follow, reason, version, partial, task, replaced], i) => {
      db.prepare(`INSERT INTO skill_use_judgements (team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, task_id, digest, status, reason, next_at, follow, prompt_version, replaced_at)
        VALUES ('team', 'user', 'session', 'dev', 'stream', 'turn', ?, ?, 'digest', 'judged', ?, 0, ?, ?, ?)`)
        .run(`k${i}`, task, reason, follow, version, replaced);
      db.prepare("INSERT INTO device_capture_skill_loads VALUES ('dev', 'stream', 'turn', ?, ?)").run(`k${i}`, partial);
    });
    return db;
  }
  const all = (db: DatabaseSync) => db.prepare("SELECT * FROM skill_use_judgements ORDER BY id").all() as Record<string, unknown>[];
  const waiting = (db: DatabaseSync) => all(db).filter((r) => r.status === "waiting");
  const started = () => {
    const db = seeded();
    const before = all(db);
    new JudgeStore(db).recover(T0);
    return { db, before };
  };

  it("makes a broken one history, and one new row waits for its use with the same task", () => {
    const { db, before } = started();
    expect(all(db)[0]).toEqual({ ...before[0], replaced_at: T0, task_id: null });
    expect(waiting(db)).toEqual([expect.objectContaining({ item_key: "k0", task_id: "task-0", replaced_at: null, follow: null, prompt_version: null })]);
    expect(all(db)).toHaveLength(ROWS.length + 1);
  });

  it("makes a broken one without a task history, and no row waits for it", () => {
    const { db, before } = started();
    expect(all(db)[7]).toEqual({ ...before[7], replaced_at: T0 });
    expect(waiting(db).filter((r) => r.item_key === "k7")).toEqual([]);
  });

  it("keeps all other rows as they were, also a broken one that is history already", () => {
    const { db, before } = started();
    for (const i of [1, 2, 3, 4, 5, 6, 8]) expect(all(db)[i]).toEqual(before[i]);
    expect(all(db).filter((r) => r.item_key === "k8")).toHaveLength(1);
  });

  it("changes nothing at a second start, before and after the new row is judged broken", () => {
    const { db } = started();
    const once = all(db);
    new JudgeStore(db).recover(T0 + MINUTE);
    expect(all(db)).toEqual(once);
    db.prepare("UPDATE skill_use_judgements SET status = 'judged', follow = 'broken', prompt_version = ? WHERE status = 'waiting'").run(ACTIVE_PROMPT.version);
    const judged = all(db);
    new JudgeStore(db).recover(T0 + 2 * MINUTE);
    expect(all(db)).toEqual(judged);
  });
});

describe("the judge while a session runs", () => {
  const rev = (h: ReturnType<typeof judging>, turnId: string) => h.store.connection().prepare("UPDATE device_capture_turns SET rev = rev + 1 WHERE turn_id = ?").run(turnId);
  const sent = (h: ReturnType<typeof judging>) => h.source.asked().map((r) => r.user);
  const page = async (h: ReturnType<typeof judging>) =>
    (await readSkillSuggestions({ capture: h.store, store: h.search, team: async () => ({ wasOn: h.team.wasOn }) }, "user-a", "team-1", "sess-ag1")).tasks;

  it("judges a finished task while its session has turns that no split read", async () => {
    const h = judging();
    await oneUse(h);
    await h.turn("another job");
    rev(h, "t-1");

    await h.pass(0);

    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
  });

  it("finds the own load when its turn is outside the task time range", async () => {
    const h = judging();
    await h.turn("before");
    await oneUse(h);
    const taskId = h.uses()[0]!.task_id;
    h.store.connection().prepare("UPDATE skill_suggestion_tasks SET first_at = ?, last_at = ? WHERE task_id = ?").run(T0 + 100, T0 + 100, taskId);

    await h.pass(0);

    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
  });

  it("leaves the digest of a task that did not change as the split wrote it", async () => {
    const h = judging();
    await oneUse(h);
    await h.turn("another job");
    await h.due();
    const split = h.rows()[0]!.digest;

    await h.pass(0);

    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged", digest: split })]);
  });

  it("reads no turn outside the span of the task, and takes no skill body of a later one", async () => {
    const h = judging();
    await h.turn("another job");
    const own = await h.turn("write the notes", [skillCall("c1", "notes")]);
    await h.turn("run it", [], { slash: bodyText("pages") });
    await h.due();
    h.store.connection().prepare("UPDATE skill_use_judgements SET status = 'judged' WHERE task_id <> ?").run(h.taskOf("write the notes"));
    const items = vi.spyOn(h.store, "itemsOf");

    await h.pass(0);

    expect([...new Set(items.mock.calls.map(([turn]) => turn.turnId))]).toEqual([own]);
    expect(sent(h)).toEqual([expect.stringContaining('<skill name="notes">')]);
    expect(sent(h)[0]).not.toContain("# pages");
  });

  it("gives an open task its state, abandoned after 3 days without a new line, and judges it once when it is finished", async () => {
    const h = judging();
    const say = (status: string, continues = "k1") => (h.split.answer = (body) => splitByQuestion(body, { status, ...(body.includes("[k1] ") ? { continues } : {}) }));
    const DAY = 24 * 60 * MINUTE;
    say("ongoing");
    const last = h.clock.now;
    await h.turn("write the notes", [skillCall("c1", "notes")], { endedAt: last });
    await h.due();
    const today = vi.spyOn(Date, "now");

    today.mockReturnValue(last + 3 * DAY - MINUTE);
    expect((await page(h)).map((t) => t.status)).toEqual(["ongoing"]);
    today.mockReturnValue(last + 3 * DAY + MINUTE);
    expect((await page(h)).map((t) => t.status)).toEqual(["abandoned"]);
    await h.pass();
    expect(h.source.asked()).toEqual([]);

    h.clock.now = last + 4 * DAY;
    today.mockImplementation(() => h.clock.now);
    await h.turn("and more", [], { endedAt: h.clock.now });
    await h.due();
    expect((await page(h)).map((t) => t.status)).toEqual(["ongoing"]);

    say("done");
    await h.turn("finish it", [], { endedAt: h.clock.now });
    await h.due();
    expect((await page(h)).map((t) => t.status)).toEqual(["done"]);
    await h.pass();
    await h.pass();
    expect(h.source.asked()).toHaveLength(1);
  });

  it("shows no turn of a time when the team was off", async () => {
    const h = judging();
    const off = h.clock.now + 5_000_000;
    h.team.wasOn = (time) => time !== off;
    h.split.answer = oneTask;
    await h.turn("write the notes", [], { endedAt: off - 1 });
    await h.turn("said while off", [], { endedAt: off });
    await h.turn("and the rest", [], { endedAt: off + 1 });
    h.clock.now = off + 1;
    await h.due();

    // Two lines of each counting turn, and none of the other: the places go on without a gap.
    expect((await page(h)).map((t) => t.items)).toEqual([[[1, 4]]]);
  });

  it("keeps the label of its task on the page after later parts", async () => {
    const h = judging();
    await oneUse(h);
    await h.pass(0);
    const [row] = h.rows();
    const shown = () =>
      rowReader(h.store.connection())(
        { userId: "user-a", sessionId: "sess-ag1", teamId: "team-1" },
        { deviceId: "dev-a", streamId: "s1", turnId: "t-1", itemKey: String(row!.item_key) },
      );

    await h.turn("another job");
    await h.due();

    expect(shown()).toMatchObject({ status: "judged", taskLabel: "write the notes" });
  });

  /** The tasks of the earlier version have no time of their first and last turn. */
  const forgetTimes = (h: ReturnType<typeof judging>) => h.store.connection().prepare("UPDATE skill_suggestion_tasks SET first_at = NULL, last_at = NULL").run();

  it("judges a finished task of the earlier version, which has no times, on all its turns", async () => {
    const h = judging();
    h.split.answer = oneTask;
    await h.turn("write the notes");
    await h.turn("use them now", [skillCall("c1", "notes")]);
    await h.turn("check the result");
    await h.due();
    forgetTimes(h);

    await h.pass(0);

    expect(h.rows()).toEqual([expect.objectContaining({ status: "judged" })]);
    expect(sent(h)).toEqual([expect.stringContaining("write the notes")]);
    expect(sent(h)[0]).toContain("use them now");
    expect(sent(h)[0]).toContain("check the result");
  });

  it("shows an open task of the earlier version as ongoing until the session had no turn for 3 days", async () => {
    const h = judging();
    h.split.answer = (body) => splitByQuestion(body, { status: "ongoing" });
    const DAY = 24 * 60 * MINUTE;
    const first = h.clock.now;
    await h.turn("write the notes", [], { endedAt: first });
    await h.due();
    h.clock.now = first + 2 * DAY;
    await h.turn("another job", [], { endedAt: h.clock.now });
    await h.due();
    forgetTimes(h);
    const last = first + 2 * DAY;
    const today = vi.spyOn(Date, "now");

    today.mockReturnValue(last + 3 * DAY - MINUTE);
    expect((await page(h)).map((t) => t.status)).toEqual(["ongoing", "ongoing"]);
    today.mockReturnValue(last + 3 * DAY + MINUTE);
    expect((await page(h)).map((t) => t.status)).toEqual(["abandoned", "abandoned"]);
  });
});
