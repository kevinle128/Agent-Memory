/** The step that puts each judged problem into its group: when it calls, what a fault does, and what starts it. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ModelCallRecord } from "../core/report/llm-call-types.js";
import { cleanups, splitByQuestion } from "../skill-suggestions/run-test-support.js";
import { groupProblem, startSkillGroup, type SkillGroupDeps } from "./group-problem.js";
import { GroupStore, type LinkRow } from "./group-store.js";
import { createImproveTable, ImproveStore } from "./improve-store.js";
import type { Resolve } from "./group-uses.js";
import { GROUP_PROMPT } from "./group.js";
import { OTHER_USER } from "../skill-suggestions/test-support.js";
import { RUNTIME, type Answering, failed, judgement, judging, noNetwork, oneName, reply, skillCall, type SourceRequest, timedOut } from "./test-support.js";
import { SkillJudgeWorker, type JudgeRuntime, type SkillJudgeOptions } from "./worker.js";

const MINUTE = 60_000;
const SKILL = { kind: "core", skill_id: "skill-notes" };
const isGroup = (r: SourceRequest) => !r.test && r.user.startsWith("New problem:");
const isJudge = (r: SourceRequest) => !r.test && !r.user.startsWith("New problem:");

type Link = Record<string, unknown>;

/** The judge and the grouping on one capture, with one fake source that serves both. */
function grouping(o: { model?: string } = {}) {
  const h = judging();
  /** The problem that the judge names for the next use. */
  const texts: string[] = [];
  const g = {
    answer: ((r) => reply(r, '{"same": "new"}')) as Answering,
    runtime: { ...RUNTIME, model: o.model ?? "group-model" } as JudgeRuntime | null,
    missing: false,
    resolve: oneName(async () => ({ skill: SKILL, version: 1 })),
    team: undefined as SkillGroupDeps["team"] | undefined,
  };
  h.source.answering = (r) => {
    if (r.test) return reply(r, "OK");
    return isGroup(r) ? g.answer(r) : reply(r, judgement({ follow: "broken", problem: { step: "S2", text: texts.shift()! } }));
  };
  const logs: string[] = [];
  const deps = (): SkillGroupDeps => ({
    capture: h.store,
    team: (teamId, userId) => (g.team ?? (async (id, user) => ({ on: h.team.on && h.team.ids.has(id) && !h.team.out.has(user), wasOn: h.team.wasOn })))(teamId, userId),
    resolver: async () => g.resolve,
    fetch: h.source.fetch,
    now: () => h.clock.now,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    keep: (call) => kept.push(call),
  });
  const kept: ModelCallRecord[] = [];
  const options = (): Omit<SkillJudgeOptions<LinkRow>, "queue" | "stop"> => {
    const d = deps();
    return { ...d, models: async () => ({ group: { state: g.missing ? "missing" : "ready" } }), runtime: async () => g.runtime, judge: groupProblem(d) };
  };
  /** A start of Core. */
  const start = () => {
    const worker = startSkillGroup(true, options())!;
    cleanups.push(() => worker.stop());
    return worker;
  };
  const worker = start();
  /**
   * One judged use of the skill for each problem text, one call for each test: a later split of the session replaces the
   * earlier uses. The uses from `held` on wait for a later run of the judge.
   */
  const judge = async (problems: string[], held = problems.length, who?: typeof OTHER_USER) => {
    texts.push(...problems);
    // Questions that differ only in a digit would be one task.
    for (const [i] of problems.entries()) await h.turn(`${String.fromCharCode(97 + i).repeat(4)} work`, [skillCall(`c${i + 1}`, "notes")], { who });
    await h.due();
    h.store.connection().prepare("UPDATE skill_use_judgements SET next_at = ? WHERE id > ?").run(h.clock.now + 30 * MINUTE, held);
    await h.judge.runDue();
  };
  const pass = async (later = 60 * MINUTE) => {
    h.clock.now += later;
    await worker.runDue();
  };
  const db = () => h.store.connection();
  const links = () => db().prepare("SELECT * FROM skill_problem_links ORDER BY judgement_id").all() as Link[];
  const asked = () => h.source.requests.filter(isGroup);
  const tests = () => h.source.requests.filter((r) => r.test);
  const stopOf = (key: "judge" | "group") => h.search.stopOf(key);
  return { ...h, g, kept, logs, deps, options, judgeOptions: h.options, start, worker, judgeUses: judge, pass, db, links, asked, tests, stopOf };
}

type Harness = ReturnType<typeof grouping>;

/** A first problem that has its group and a second one that waits for its call. */
async function oneToAsk(h: Harness) {
  await h.judgeUses(["Lệnh build không còn", "Thiếu quyền ghi"]);
  return h;
}
const second = (h: Harness) => h.links()[1]!;
/** Takes over both links, and groups the first one; the second one stays for a later pass. */
async function firstGrouped(h: Harness) {
  new GroupStore(h.db()).takeOver(h.clock.now);
  h.db().prepare("UPDATE skill_problem_links SET next_at = ? WHERE judgement_id = 2").run(h.clock.now + 1);
  await h.pass(0);
  h.clock.now += 1;
}
const replace = (h: Harness, id: unknown) => h.db().prepare("UPDATE skill_use_judgements SET replaced_at = ? WHERE id = ?").run(h.clock.now, id as number);
/** A new judgement of the same use, as after a turn that changed. */
const judgeAgain = (h: Harness, id: unknown) => {
  replace(h, id);
  const columns = "team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, task_id, digest, next_at, status, follow, problem_step, problem_text, judged_at";
  return Number(h.db().prepare(`INSERT INTO skill_use_judgements (${columns}) SELECT ${columns} FROM skill_use_judgements WHERE id = ?`).run(id as number).lastInsertRowid);
};

describe("the step", () => {
  it("makes no call for a problem whose session is deleted while the worker pauses", async () => {
    const h = grouping();
    await h.judgeUses(["Lệnh build không còn", "Thiếu quyền ghi", "Không chạy test"]);
    const last = (h.db().prepare("SELECT turn_id FROM skill_use_judgements ORDER BY id DESC LIMIT 1").get() as { turn_id: string }).turn_id;
    const turns = h.store.turnsOf("user-a", 1, 0, { turnId: last });
    h.g.answer = (r) => {
      setImmediate(() => turns.forEach((turn) => h.store.deleteTurn(turn)));
      return reply(r, '{"same": "new"}');
    };
    await h.pass();
    expect(h.asked()).toHaveLength(1);
  });

  it("gives the first problem of a skill its own group without a call", async () => {
    const h = grouping();
    await h.judgeUses(["Lệnh build không còn"]);
    await h.pass();
    expect(h.asked()).toHaveLength(0);
    expect(h.links()).toEqual([expect.objectContaining({ group_id: h.links()[0]!.judgement_id, status: "grouped", model: "", source_name: "", prompt_version: "" })]);
  });

  it("puts an equal problem into the group, from an input with the line of the step and without its id", async () => {
    const h = await oneToAsk(grouping());
    h.g.answer = (r) => reply(r, '{"same": 1}');
    await h.pass();
    expect(h.asked().map((r) => r.user)).toEqual([
      "New problem:\nStep: - one\nProblem: Thiếu quyền ghi\n\nKnown problems:\n1. Step: - one\n   Problem: Lệnh build không còn",
    ]);
    expect(h.asked()[0]!.body).toMatchObject({ model: "group-model", max_completion_tokens: 2_000, reasoning_effort: "medium" });
    expect(second(h)).toMatchObject({ group_id: h.links()[0]!.judgement_id, status: "grouped", model: "group-model", source_name: "Test source", prompt_version: GROUP_PROMPT.version, asked_at: null });
  });

  it("gives a new problem its own group", async () => {
    const h = await oneToAsk(grouping());
    await h.pass();
    expect(second(h)).toMatchObject({ group_id: second(h).judgement_id, status: "grouped", model: "group-model" });
  });

  it("stores nothing for a use that is judged again during the call, and groups the new judgement", async () => {
    const h = await oneToAsk(grouping());
    const old = () => h.uses()[1]!.id;
    let again = 0;
    h.g.answer = (r) => {
      if (!again) again = judgeAgain(h, old());
      return reply(r, '{"same": 1}');
    };
    await h.pass();
    expect(h.links().find((l) => l.judgement_id === old())).toMatchObject({ group_id: null, status: "waiting", tries: 0 });
    await h.pass();
    expect(h.links().map((l) => [l.judgement_id, l.status])).toEqual([[h.links()[0]!.judgement_id, "grouped"], [again, "grouped"]]);
  });

  it.each([
    ["the load of the use is not there", "task_changed", (h: Harness) => h.db().exec("UPDATE skill_use_judgements SET item_key = 'gone' WHERE id = 2")],
    ["the skill store cannot be read", "skills_unread", (h: Harness) => (h.g.resolve = oneName(async () => Promise.reject(new TypeError("Thiếu quyền ghi"))))],
    ["the team is off directly before the call", "", (h: Harness) => {
      let reads = 0;
      h.g.team = async () => ({ on: ++reads === 1, wasOn: () => true });
    }],
    ["the switch cannot be read directly before the call", "team_switch_unread", (h: Harness) => {
      let reads = 0;
      h.g.team = async () => (++reads === 1 ? { on: true, wasOn: () => true } : Promise.reject(new TypeError("Thiếu quyền ghi")));
    }],
  ])("waits 10 minutes without a try and without a call when %s", async (_name, reason, broken) => {
    const h = await oneToAsk(grouping());
    await firstGrouped(h);
    broken(h);
    await h.pass(0);
    expect(h.asked()).toHaveLength(0);
    expect(second(h)).toMatchObject({ status: "waiting", tries: 0, reason, next_at: h.clock.now + 10 * MINUTE, asked_at: null });
    expect(h.logs.join()).not.toContain("Thiếu");
  });

  it("makes one call when two workers take the same link", async () => {
    const h = await oneToAsk(grouping());
    const other = h.start();
    h.g.answer = async (r) => {
      await new Promise((done) => setImmediate(done));
      return reply(r, '{"same": "new"}');
    };
    h.clock.now += MINUTE;
    await Promise.all([h.worker.runDue(), other.runDue()]);
    expect(h.asked()).toHaveLength(1);
    expect(h.links().map((l) => l.status)).toEqual(["grouped", "grouped"]);
  });
});

describe("a fault of the call", () => {
  const status = (code: number, text = "no") => (): Response => failed(code, text);

  it.each([
    ["a refused key", status(401), "auth status=401"],
    ["a used-up quota", status(429, "Your credit balance is too low"), "quota_exhausted status=429"],
    ["a rate limit", status(429), "rate_limit status=429"],
    ["a model that is not there", status(404), "bad_request status=404"],
    ["a level that is refused", status(400, "reasoning_effort is not supported"), "level_refused status=400"],
  ])("stops the source for %s, without a try", async (_name, answer, reason) => {
    const h = await oneToAsk(grouping());
    h.g.answer = answer;
    await h.pass();
    expect(h.stopOf("group")).toMatchObject({ step: "skill_group", reason });
    expect(second(h)).toMatchObject({ status: "waiting", tries: 0, fault_at: null });
    expect(h.asked()).toHaveLength(1);
  });

  it.each([
    ["a server error", status(500)],
    ["an overloaded source", status(529)],
    ["a time limit", () => timedOut()],
    ["a network fault", () => noNetwork()],
  ])("counts a try for %s only after a good answer of the source", async (_name, answer) => {
    const h = await oneToAsk(grouping());
    h.g.answer = answer;
    await h.pass();
    expect(second(h)).toMatchObject({ status: "waiting", tries: 0, fault_at: h.clock.now });
    expect(h.stopOf("group")).toBeDefined();
    h.g.answer = (r) => reply(r, '{"same": 1}');
    await h.pass();
    expect(second(h)).toMatchObject({ status: "grouped", tries: 1 });
    expect(h.asked()).toHaveLength(2);
  });

  it.each([
    ["another 4xx", status(400), "bad_request"],
    ["a cut answer", (r: SourceRequest) => reply(r, "{", { stop: "cut" }), "cut"],
    ["a refusal", (r: SourceRequest) => reply(r, "", { stop: "refusal" }), "refusal"],
    ["an answer that cannot be read", (r: SourceRequest) => reply(r, '{"same": 7}'), "unparseable"],
  ])("ends a link after 3 calls of its own for %s", async (_name, answer, reason) => {
    const h = await oneToAsk(grouping());
    h.g.answer = answer;
    for (let i = 0; i < 6; i++) await h.pass();
    expect(h.asked()).toHaveLength(3);
    expect(second(h)).toMatchObject({ status: "stopped", tries: 3, reason, model: "group-model" });
    expect(h.stopOf("group")).toBeUndefined();
  });

  it("ends a link that always fails after 3 calls of its own, between good ones", async () => {
    const h = grouping();
    await h.judgeUses(["first", "bad", "good one", "good two"]);
    h.g.answer = (r) => (r.user.includes("Problem: bad\n\nKnown") ? failed(500) : reply(r, '{"same": "new"}'));
    for (let i = 0; i < 20; i++) await h.pass();
    expect(h.asked().filter((r) => r.user.includes("Problem: bad\n\nKnown"))).toHaveLength(3);
    expect(h.links().map((l) => l.status)).toEqual(["grouped", "stopped", "grouped", "grouped"]);
  });

  it("loses no link while a source hangs for 10 hours", async () => {
    const h = await oneToAsk(grouping());
    h.g.answer = () => timedOut();
    const hang = h.source.answering;
    h.source.answering = (r) => (r.test ? timedOut() : hang(r));
    for (let i = 0; i < 60; i++) await h.pass(10 * MINUTE);
    expect(second(h)).toMatchObject({ status: "waiting", tries: 0 });
    h.source.answering = hang;
    h.g.answer = (r) => reply(r, '{"same": 1}');
    await h.pass();
    expect(second(h).status).toBe("grouped");
  });

  it("sends one test call in a period for 20 waiting links of a stopped source, without a problem", async () => {
    const h = grouping();
    await h.judgeUses(Array.from({ length: 21 }, (_, i) => `vấn đề ${i}`));
    h.g.answer = () => failed(401);
    const fails = h.source.answering;
    h.source.answering = (r) => (r.test ? failed(401) : fails(r));
    await h.pass();
    const before = h.source.requests.length;
    for (let i = 0; i < 4; i++) {
      await h.pass(MINUTE);
      await h.pass(10 * MINUTE);
    }
    const sent = h.source.requests.slice(before);
    expect(sent).toHaveLength(4);
    expect(sent.map((r) => r.user)).toEqual(Array(4).fill("answer OK"));
    expect(h.links().filter((l) => l.status === "waiting" && l.tries === 0)).toHaveLength(20);
  });

  it("leaves the judge running while the grouping is stopped", async () => {
    const h = grouping();
    await h.judgeUses(["Lệnh build không còn", "Thiếu quyền ghi", "Chạy sai thư mục"], 2);
    h.g.answer = () => failed(401);
    await h.pass(0);
    expect(h.stopOf("group")).toBeDefined();
    h.clock.now += 60 * MINUTE;
    await h.judge.runDue();
    expect(h.uses().map((r) => r.status)).toEqual(["judged", "judged", "judged"]);
    expect(h.stopOf("judge")).toBeUndefined();
  });

  it("leaves the grouping running while the judge is stopped", async () => {
    const h = await oneToAsk(grouping());
    h.search.stopProvider("judge", "skill_judge", "auth status=401", h.clock.now, h.clock.now + 24 * 60 * MINUTE);
    await h.pass();
    expect(second(h).status).toBe("grouped");
    expect(h.stopOf("judge")).toBeDefined();
  });

  it("counts one try for a call that a stop of Core cut off, and asks again", async () => {
    const h = await oneToAsk(grouping());
    h.g.answer = (r) => {
      h.worker.stop();
      return reply(r, '{"same": 1}');
    };
    await h.pass();
    expect(second(h)).toMatchObject({ status: "waiting", tries: 0, asked_at: expect.any(Number) });
    h.g.answer = (r) => reply(r, '{"same": 1}');
    const next = h.start();
    expect(second(h)).toMatchObject({ tries: 1, reason: "core_stopped", asked_at: null });
    h.clock.now += 60 * MINUTE;
    await next.runDue();
    expect(second(h).status).toBe("grouped");
    expect(h.asked()).toHaveLength(2);
  });

  it("asks a stopped link again for another model, and keeps the finished ones", async () => {
    const h = await oneToAsk(grouping());
    h.g.answer = () => failed(400);
    for (let i = 0; i < 4; i++) await h.pass();
    const done = h.links()[0];
    await h.pass();
    expect(second(h).status).toBe("stopped");
    h.g.runtime = { ...h.g.runtime!, model: "other-model" };
    h.g.answer = (r) => reply(r, '{"same": 1}');
    await h.pass();
    expect(second(h)).toMatchObject({ status: "grouped", tries: 0, model: "other-model" });
    expect(h.links()[0]).toEqual(done);
  });

  it("keeps a link with a fault of our own code stopped, and names no text", async () => {
    const h = await oneToAsk(grouping());
    h.db().exec("UPDATE skill_use_judgements SET problem_step = 'Thiếu quyền' WHERE id = 2");
    for (let i = 0; i < 8; i++) await h.pass();
    expect(second(h)).toMatchObject({ status: "stopped", tries: 3, model: "group-model", source_name: "Test source" });
    expect(second(h).reason).toMatch(/^internal_error SyntaxError/);
    expect(h.asked()).toHaveLength(0);
    expect([second(h).reason, ...h.logs].join()).not.toContain("Thiếu");
  });

  it("keeps the work of a team that is off, and goes on when it is on", async () => {
    const h = await oneToAsk(grouping());
    h.team.on = false;
    await h.pass();
    expect(h.asked()).toHaveLength(0);
    h.team.on = true;
    await h.pass();
    expect(h.links().map((l) => l.status)).toEqual(["grouped", "grouped"]);
  });

  it("makes no call while a needed model is missing, and goes on by itself", async () => {
    const h = await oneToAsk(grouping());
    h.g.missing = true;
    await h.pass();
    expect(h.asked()).toHaveLength(0);
    expect(h.links().map((l) => l.status)).toEqual(["waiting", "waiting"]);
    h.g.missing = false;
    await h.pass();
    expect(h.links().map((l) => l.status)).toEqual(["grouped", "grouped"]);
  });

  it("holds both steps while the model that groups is missing, and both go on once it is set", async () => {
    const h = grouping();
    await h.judgeUses(["Lệnh build không còn", "Thiếu quyền ghi", "Chạy sai thư mục"], 2);
    let state = "missing";
    const models = async () => ({ group: { state } });
    const judge = new SkillJudgeWorker({ ...h.judgeOptions(), models });
    const group = startSkillGroup(true, { ...h.options(), models })!;
    cleanups.push(() => group.stop());
    h.clock.now += 60 * MINUTE;
    const before = h.source.requests.length;
    await judge.runDue();
    await group.runDue();
    expect(h.source.requests).toHaveLength(before);
    state = "ready";
    await judge.runDue();
    await group.runDue();
    expect(h.uses().map((r) => r.status)).toEqual(["judged", "judged", "judged"]);
    expect(h.links().map((l) => l.status)).toEqual(["grouped", "grouped", "grouped"]);
  });

  it("writes one line for each paid call, and no text, key or address in a line or a reason", async () => {
    const h = await oneToAsk(grouping());
    h.g.answer = () => failed(500, "Thiếu quyền ghi sk-test-key https://source.example.test");
    await h.pass();
    h.g.answer = (r) => reply(r, '{"same": 1}');
    await h.pass();
    expect(h.logs).toEqual([
      expect.stringMatching(/^skill-group: call model=group-model ms=\d+ fault=server_error$/),
      expect.stringMatching(/^skill-group: call model=group-model ms=\d+ tokens_in=100 tokens_out=10$/),
    ]);
    const stored = JSON.stringify([h.links(), h.db().prepare("SELECT * FROM skill_suggestion_providers").all()]);
    for (const secret of ["Thiếu", "sk-test-key", "example.test"]) expect([stored, ...h.logs].join()).not.toContain(secret);
  });

  it("writes the counts of a cut answer beside the fault, since that call is paid for", async () => {
    const h = await oneToAsk(grouping());
    h.g.answer = (r) => reply(r, "{", { stop: "cut" });
    await h.pass();
    expect(h.logs).toEqual([expect.stringMatching(/^skill-group: call model=group-model ms=\d+ tokens_in=100 tokens_out=10 fault=cut$/)]);
  });

  it("gives the same rows with another model name, apart from the source, the model and the times", async () => {
    const run = async (model: string) => {
      const h = await oneToAsk(grouping({ model }));
      h.g.answer = () => failed(400);
      await h.pass();
      h.g.answer = (r) => reply(r, '{"same": 1}');
      await h.pass();
      return h.links().map(({ source_name: _s, model: _m, at: _a, next_at: _n, ...rest }) => rest);
    };
    expect(await run("model-b")).toEqual(await run("model-c"));
  });
});

describe("the start of the grouping", () => {
  const made = (h: ReturnType<typeof judging>) => h.store.connection().prepare("SELECT name FROM sqlite_master WHERE name LIKE 'skill_problem_links%' OR name = 'skill_use_judgements_problem'").all();
  const options = (h: ReturnType<typeof judging>, logs: string[]) => {
    const deps: SkillGroupDeps = { capture: h.store, team: async () => ({ on: true, wasOn: () => true }), resolver: async () => oneName(async () => ({ skill: SKILL, version: 1 })), now: () => 0, log: { info: () => {}, warn: (m) => logs.push(m) } };
    return { ...deps, models: async () => ({}), runtime: async () => null, judge: groupProblem(deps) };
  };

  it("makes no table, no index and no worker while the main switch is off", () => {
    const h = judging();
    const logs: string[] = [];
    expect(startSkillGroup(false, options(h, logs))).toBeNull();
    expect(made(h)).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("makes nothing when the capture may not keep the table, and says so", () => {
    const h = judging();
    const logs: string[] = [];
    const capture = { mayKeep: (table: string) => table !== "skill_problem_links", connection: () => h.store.connection() } as never;
    expect(startSkillGroup(true, { ...options(h, logs), capture })).toBeNull();
    expect(made(h)).toEqual([]);
    expect(logs).toEqual(["skill-group: not started: the capture sessions file is off and the history file has no table of the problem links"]);
  });
});

describe("the query plans of the queue", () => {
  it("uses an index for each statement of the step and its worker", async () => {
    const h = await oneToAsk(grouping());
    const db = h.db();
    const seen = new Set<string>();
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => (seen.add(sql), prepare(sql))) as typeof db.prepare;
    const store = new GroupStore(db);
    store.hasStopped();
    store.recover(1);
    store.reopen({ sourceName: "a", model: "b" }, 1);
    store.dueMembers(1);
    store.nextDue([{ teamId: "team-1", userId: "user-a" }], 1);
    store.read(1);
    store.note(1, { sourceName: "a", model: "b" });
    store.claim(1, { sourceName: "a", model: "b", promptVersion: "c" }, 1);
    store.later(1, "x", 1);
    store.faulted(1, "x", 1, 1);
    store.tried({ id: 1, tries: 0 }, "x", 1);
    db.prepare = prepare;
    expect(seen.size).toBe(11);
    for (const sql of seen) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array((sql.match(/\?/g) ?? []).length).fill(1)) as { detail: string }[]).map((r) => r.detail);
      expect(plan.filter((p) => /^SCAN (?!.*USING)/.test(p)), sql).toEqual([]);
    }
  });
});

describe("the kept input of a call of the grouping", () => {
  it("is what the source got and what it answered, with the team, the user and the session", async () => {
    const h = await oneToAsk(grouping());
    await firstGrouped(h);
    await h.pass(0);
    const [sent] = h.asked();
    expect(h.kept).toMatchObject([{
      stage: "skill_group", model: "group-model", teamId: "team-1", userId: "user-a", answer: '{"same": "new"}', thinking: "medium",
      maxOutputTokens: 2_000, tokensIn: 100, tokensOut: 10, prompt: sent!.user, system: readFileSync(GROUP_PROMPT.file, "utf8"),
    }]);
    expect(h.kept[0]!.sessions[0]).toEqual({ userId: "user-a", sessionId: "sess-ag1" });
  });

  it("is kept for an answer that cannot be read, and not for one that is cut", async () => {
    const h = await oneToAsk(grouping());
    h.g.answer = (r) => reply(r, "no JSON here");
    await firstGrouped(h);
    await h.pass(0);
    expect(h.kept.map((c) => c.answer)).toEqual(["no JSON here"]);
    h.g.answer = (r) => reply(r, "half", { stop: "cut" });
    await h.pass();
    expect(h.kept).toHaveLength(1);
    expect(h.asked()).toHaveLength(2);
  });
});

describe("the link of a person who is off", () => {
  const statuses = (h: ReturnType<typeof grouping>) => h.links().map((l) => [l.status, l.tries]);

  it("is left alone while the link of a person who is on is taken, and is taken once they are on", async () => {
    const h = grouping();
    await h.judgeUses(["The step S2 fails for B."], 99, OTHER_USER);
    await h.judgeUses(["The step S2 fails for A."], 99);
    h.team.out.add(OTHER_USER.userId);
    await h.pass();
    expect(statuses(h)).toEqual([["waiting", 0], ["grouped", 0]]);
    expect(h.links()[0]).toMatchObject({ reason: "", asked_at: null, next_at: h.clock.now });
    h.team.out.clear();
    await h.pass();
    expect(statuses(h)).toEqual([["grouped", 0], ["grouped", 0]]);
  });

  it.each([["off", 0], ["on", 1]])("makes no call and no test call of a stopped source: the person is %s", async (state, calls) => {
    for (const stopped of [false, true]) {
      const h = grouping();
      await h.judgeUses(["The step S2 fails for A."], 99);
      await h.pass();
      await h.judgeUses(["The step S2 fails for B."], 99, OTHER_USER);
      if (state === "off") h.team.out.add(OTHER_USER.userId);
      if (stopped) h.search.stopProvider("group", "skill_group", "rate_limit status=429 provider=other step=skill_group", 0, 0);
      const before = h.source.requests.length;
      await h.pass();
      const made = h.source.requests.slice(before);
      expect(made.filter((r) => r.test)).toHaveLength(stopped ? calls : 0);
      expect(made.filter(isGroup)).toHaveLength(calls);
    }
  });
});

describe("a task that the person corrects", () => {
  it("takes its old judgement out of the group of problems, and leaves the groups of the others", async () => {
    const h = grouping();
    h.g.answer = (r) => reply(r, '{"same": 1}');
    await h.judgeUses(["Lệnh build không còn", "Thiếu quyền ghi", "Sai tên nhánh"]);
    await h.pass();
    const live = () => h.db().prepare("SELECT l.* FROM skill_problem_links l JOIN skill_use_judgements j ON j.id = l.judgement_id AND j.replaced_at IS NULL ORDER BY l.judgement_id").all() as Link[];
    const before = live();
    expect(before.map((l) => l.status)).toEqual(["grouped", "grouped", "grouped"]);

    h.split.answer = (body) => splitByQuestion(body, { continues: "k1" });
    await h.turn("no, not like that");
    await h.due();
    await h.pass();

    expect(live()).toEqual(before.slice(1));
    expect(h.uses().find((r) => r.id === before[0]!.judgement_id)).toMatchObject({ replaced_at: expect.any(Number) });
    expect(h.live().map((r) => r.status)).toEqual(["judged", "judged", "waiting"]);
  });
});

describe("a task that is not finished", () => {
  it("holds no row in the queue of the judge, of the groups or of the suggestions", async () => {
    const h = grouping();
    createImproveTable(h.db());
    const queues = async () => {
      await h.pass();
      new ImproveStore(h.db()).takeOver(h.clock.now);
      return [h.uses().length, h.links().length, h.db().prepare("SELECT * FROM skill_improvements").all().length];
    };

    h.split.answer = (body) => splitByQuestion(body, { status: "ongoing" });
    await h.judgeUses(["Lệnh build không còn"]);
    expect(await queues()).toEqual([0, 0, 0]);

    h.split.answer = (body) => splitByQuestion(body, { continues: "k1" });
    await h.turn("finish it");
    await h.due();
    await h.judge.runDue();
    expect(await queues()).toEqual([1, 1, 1]);
  });
});
