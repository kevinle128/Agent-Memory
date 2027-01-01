/** The pair calls of one task, a group that changes while a call is open, and the pauses of the merges. */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { groupTask } from "./compare.js";
import type { Judge } from "./judge.js";
import { nameAnswer, providers, running, scripted, type JevBody } from "./run-test-support.js";
import { SkillSuggestionStore } from "./store.js";

/** What a test does in the pauses: `during` is told the number of each one, after its wait. */
const pauses = vi.hoisted(() => ({ count: 0, during: undefined as ((nth: number) => void) | undefined }));
vi.mock("./next-pass.js", async (actual) => {
  const { nextPass } = await actual<typeof import("./next-pass.js")>();
  return { nextPass: async () => (await nextPass(), void pauses.during?.(++pauses.count)) };
});
afterEach(() => {
  pauses.count = 0;
  pauses.during = undefined;
});

const JOB = "fix the failing build";
const NEW_AGENT = "ag1";
const NEW_SESSION = `sess-${NEW_AGENT}`;

type Running = ReturnType<typeof running>;

const idOf = (n: number) => `seeded-${n}`;

/** The number of a task that is in no group. */
const ALONE = 100;

/** A group of `size` tasks of other sessions, each confirmed with the others before, as the store keeps it. */
function seedGroup(h: Running, size: number, alone = false): void {
  const db = h.store.connection();
  const vector = Buffer.from(Float32Array.from([1, 0]).buffer);
  const task = db.prepare(`INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary, vector_work_kind, vector_summary)
    VALUES (?, 'team-1', 'user-a', ?, ?, 'seeded', '[]', 'done', 'kind', ?, ?, ?)`);
  const step = db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, ?, 'passed', '', 0, ?, '')");
  const member = db.prepare("INSERT INTO skill_suggestion_group_members (task_id, group_id, team_id) VALUES (?, 'group-seeded', 'team-1')");
  db.prepare("INSERT INTO skill_suggestion_groups (group_id, team_id, sessions) VALUES ('group-seeded', 'team-1', ?)").run(size);
  const add = (n: number) => {
    task.run(idOf(n), `old-${n}`, `old-${n}`, `Seeded task ${n}.`, vector, vector);
    for (const s of [1, 2, 3, 5, 6, 7]) step.run(idOf(n), s, "");
    step.run(idOf(n), 4, "test-embed:2");
  };
  // Stored first, so that it is one of the closest tasks of a new one.
  if (alone) add(ALONE);
  for (let n = 0; n < size; n++) {
    add(n);
    member.run(idOf(n));
  }
}

const isPairCall = (body?: JevBody) => !!body?.state.pairs;
/** The seeded task that a pair compares the new task with. */
const seededOf = (pair: NonNullable<JevBody["state"]["pairs"]>[number]) =>
  Number(/Seeded task (\d+)\./.exec(`${pair.task_a.detail} ${pair.task_b.detail}`)![1]);

/**
 * A new session beside a group of `size` tasks. Its task asks about its 8 closest tasks in two calls, and then about every other
 * member before it joins: with 26 members that is one wave of three calls.
 */
async function besideGroup(size: number, o: { alone?: boolean; fail?: (nth: number) => Response | undefined; answer?: (seeded: number) => number; onPairCall?: (nth: number, h: Running) => void; onName?: (nth: number, h: Running) => void; onCheck?: (nth: number, h: Running) => void } = {}) {
  const p = providers();
  let pairCalls = 0;
  let checks = 0;
  let h!: Running;
  /** The tries of the session when each pair call was made. */
  const triesAt: number[] = [];
  p.failTest = () => undefined;
  p.fail = (body) => {
    if (!isPairCall(body)) return undefined;
    const nth = ++pairCalls;
    triesAt.push(Number(h.state(NEW_SESSION)?.tries));
    o.onPairCall?.(nth, h);
    return o.fail?.(nth);
  };
  p.answer = (id, body) => {
    const pair = body.state.pairs?.[Number(id.split("_")[1])];
    if (id === "guide") o.onCheck?.(++checks, h);
    return pair && o.answer ? o.answer(seededOf(pair)) : 0.9;
  };
  const model = scripted({ name: (_params, nth) => (o.onName?.(nth, h), nameAnswer("fix-build")) });
  h = running(model, p);
  seedGroup(h, size, o.alone);
  await h.turns([[JOB, 10]], NEW_AGENT);
  await h.due();
  return { h, p, model, triesAt, pairCalls: () => pairCalls };
}

const newTask = (h: Running) => h.task(NEW_AGENT);
const answeredBy = (h: Running, taskId: string) =>
  (new SkillSuggestionStore(h.store.connection()).step(taskId, 5)?.data.answers ?? []).map((a) => a.taskId);
/** The pairs that got an answer: one entry for each time a pair was asked. */
const askedPairs = (p: ReturnType<typeof providers>) => p.judged.flatMap((b) => (b.state.pairs ?? []).map(seededOf));
const ofGroup = (h: Running) => h.rows("group_members").filter((m) => m.group_id === "group-seeded").map((m) => m.task_id);

/** As a later split does when the person spoke about a finished task: it gets a new id and leaves its group. */
const renew = (h: Running, n: number) => (new SkillSuggestionStore(h.store.connection()) as unknown as { renew(a: string, b: string, at: number): void }).renew(idOf(n), `renewed-${n}`, 1);
/** The task now counts under the session of the new task, as a parent link does to it. */
const reroot = (h: Running, n: number) => h.store.connection().prepare("UPDATE skill_suggestion_tasks SET root_session = ? WHERE task_id = ?").run(NEW_SESSION, idOf(n));

const refused = () => new Response("", { status: 429 });
const timedOut = (): never => {
  throw new DOMException("no answer in time", "TimeoutError");
};

describe("the pair calls of one task", () => {
  it("keeps the two good answers of a wave and asks the third call again only", async () => {
    // Calls 1 and 2 ask about the closest tasks; 3 to 5 are the wave; the first of them is refused.
    const { h, p, pairCalls } = await besideGroup(26, { fail: (nth) => (nth === 3 ? refused() : undefined) });

    const own = newTask(h).taskId;
    expect(answeredBy(h, own)).toHaveLength(8 + 12);
    expect(h.rows("steps").filter((s) => String(s.task_id).startsWith("seeded-") && s.step === 5 && answeredBy(h, String(s.task_id)).includes(own))).toHaveLength(8 + 12);
    expect(h.state(NEW_SESSION)).toMatchObject({ status: "waiting", tries: 0 });

    await h.due();

    expect(pairCalls()).toBe(6);
    expect(new Set(askedPairs(p)).size).toBe(26);
    expect(askedPairs(p)).toHaveLength(26);
    expect(h.state(NEW_SESSION)).toMatchObject({ status: "done" });
    expect(ofGroup(h)).toContain(own);
  });

  it("waits for the provider without a lost try when a wave has a wait and another failure", async () => {
    const { h } = await besideGroup(26, { fail: (nth) => (nth === 3 ? new Response("", { status: 400 }) : nth === 4 ? refused() : undefined) });

    expect(h.state(NEW_SESSION)).toMatchObject({ status: "waiting", tries: 0, reason: "provider_quota status=429 provider=jev step=judge" });
  });

  it("keeps the fault of a call beside good ones, and counts it as one try when the provider answers again", async () => {
    const { h, triesAt } = await besideGroup(26, { fail: (nth) => (nth === 3 ? timedOut() : undefined) });
    expect(h.state(NEW_SESSION)).toMatchObject({ status: "waiting", tries: 0 });

    await h.due();

    // The call that is asked again finds one try noted.
    expect(triesAt[5]).toBe(1);
    expect(h.state(NEW_SESSION)).toMatchObject({ status: "done", tries: 0 });
  });

  it("fails the session after three waves with a lost call each, as with one call at a time", async () => {
    const { h, pairCalls } = await besideGroup(8 + 6 * 7, { fail: (nth) => (nth % 3 === 0 ? timedOut() : undefined) });
    for (let i = 0; i < 3; i++) await h.due();

    expect(h.state(NEW_SESSION)).toMatchObject({ status: "failed", tries: 3 });
    expect(pairCalls()).toBe(2 + 3 * 3);
  });
});

describe("a merge that one answer already refuses", () => {
  it("asks no further wave, and goes on with the next 'yes'", async () => {
    // Calls 1 and 2 ask about the closest tasks. The other 29 members need two waves; member 10 is in the first one.
    const { h, pairCalls } = await besideGroup(36, { alone: true, answer: (seeded) => (seeded === 10 ? 0.1 : seeded === ALONE ? 0.6 : 0.9) });

    expect(pairCalls()).toBe(2 + 3);
    expect(ofGroup(h)).not.toContain(newTask(h).taskId);
    const own = h.rows("group_members").find((m) => m.task_id === newTask(h).taskId)!;
    expect(h.rows("group_members").filter((m) => m.group_id === own.group_id).map((m) => m.task_id).sort()).toEqual([idOf(ALONE), newTask(h).taskId].sort());
  });

  it("asks nothing when the answer is stored before", async () => {
    // Member 3 is one of the closest tasks.
    const { h, pairCalls } = await besideGroup(26, { answer: (seeded) => (seeded === 3 ? 0.1 : 0.9) });

    expect(pairCalls()).toBe(2);
    expect(ofGroup(h)).not.toContain(newTask(h).taskId);
    expect(h.state(NEW_SESSION)).toMatchObject({ status: "done" });
  });

  it.each<[string, number, boolean]>([
    ["joins", 0.9, true],
    ["is kept out by the average", 0.25, false],
  ])("asks about every member when no answer is below the limit, and the task %s", async (_case, rest, joins) => {
    // One member answers exactly at the limit, which refuses nothing.
    const { h, p, pairCalls } = await besideGroup(26, { answer: (seeded) => (seeded === 20 ? 0.25 : seeded < 8 ? 0.9 : rest) });

    expect(pairCalls()).toBe(2 + 3);
    expect(askedPairs(p)).toHaveLength(26);
    expect(ofGroup(h).includes(newTask(h).taskId)).toBe(joins);
  });
});

/**
 * A store with the task `own` and the groups it may join. `answers`: what is stored on a task about others. The tasks that
 * `own` confirmed are looked at in the order of their answers.
 */
function merges(groups: Record<string, string[]>, answers: Record<string, Record<string, number>>) {
  const db = new DatabaseSync(":memory:");
  const store = new SkillSuggestionStore(db);
  store.init();
  const task = db.prepare(`INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary)
    VALUES (?, 'team-1', 'user-a', ?, ?, 'label', '[]', 'done', 'kind', 'summary')`);
  const member = db.prepare("INSERT INTO skill_suggestion_group_members (task_id, group_id, team_id) VALUES (?, ?, 'team-1')");
  const join = (id: string, group: string) => member.run(id, group);
  const add = (id: string) => task.run(id, id, id);
  add("own");
  for (const [group, ids] of Object.entries(groups)) {
    db.prepare("INSERT INTO skill_suggestion_groups (group_id, team_id, sessions) VALUES (?, 'team-1', ?)").run(group, ids.length);
    for (const id of ids) (add(id), join(id, group));
  }
  for (const [id, about] of Object.entries(answers)) {
    if (!store.ref(id)) add(id);
    const data = { answers: Object.entries(about).map(([taskId, probability]) => ({ taskId, probability })) };
    store.recordStep(id, 5, { status: "passed", reason: "", at: 0, model: "m", promptVersion: "v", data });
  }
  /** The pairs that a call asked about. */
  let calls = 0;
  const judge: Judge = async (_version, state) => {
    calls++;
    return { probabilities: (state.pairs as unknown[]).map(() => 0.9), model: "m", guideMin: 0.7 };
  };
  let current = true;
  const run = () => groupTask(store, judge, store.ref("own")!, () => ({ status: "passed", reason: "", at: 0, model: "m", promptVersion: "v" }), () => current, () => 0, () => {});
  /** The tasks in the group of `own`, without it. */
  const joined = () => {
    const group = store.groupOf("own");
    return group ? store.members(group).map((m) => m.taskId).filter((id) => id !== "own").sort() : [];
  };
  const leave = (id: string) => db.prepare("DELETE FROM skill_suggestion_group_members WHERE task_id = ?").run(id);
  return { store, run, joined, join, leave, calls: () => calls, lose: () => (current = false) };
}

describe("merges that the stored answers decide", () => {
  /** Two confirmed tasks whose groups each hold a task that is far from `own`. */
  const refused = { "g-1": ["x1", "y1"], "g-2": ["x2", "y2"] };
  const firstAnswers = { x1: 0.95, y1: 0.1, x2: 0.9, y2: 0.1 };

  it("let other work in between two of them", async () => {
    const m = merges({ ...refused, "g-3": ["x3", "y3"] }, { own: { ...firstAnswers, x3: 0.8, y3: 0.1 } });
    let ran = "";
    let on = true;
    const other = () => {
      ran += "o";
      if (on) setImmediate(other);
    };
    const read = m.store.ref.bind(m.store);
    m.store.ref = (id) => (/^x/.test(id) && (ran += "R"), read(id));
    setImmediate(other);
    await m.run();
    on = false;

    expect(ran.replaceAll("o", "")).toBe("RRR");
    expect(ran).not.toContain("RR");
    expect([m.joined(), m.calls()]).toEqual([[], 0]);
  });

  it.each([1, 2, 3])("reads the group as it is after pause %i: a member that is far from the task keeps it out", async (nth) => {
    const m = merges({ ...refused, "g-3": ["x3"] }, { own: { ...firstAnswers, x3: 0.8, late: 0.1 }, late: {} });
    pauses.during = (pause) => void (pause === nth && m.join("late", "g-3"));
    await m.run();

    expect(m.joined()).toEqual([]);
  });

  it.each([1, 2, 3])("reads the group as it is after pause %i: a far member that left keeps it out no longer", async (nth) => {
    // Only `x3` of its group is confirmed, so the group gets one look: a second one would read it again.
    const m = merges({ ...refused, "g-3": ["x3", "z3", "far"] }, { own: { ...firstAnswers, x3: 0.8, z3: 0.4, far: 0.1 } });
    pauses.during = (pause) => void (pause === nth && m.leave("far"));
    await m.run();

    expect(m.joined()).toEqual(["x3", "z3"]);
  });

  it("write nothing and ask nothing when the run is not current after a pause", async () => {
    const m = merges({ "g-1": ["x1", "y1"] }, { own: { x1: 0.9 } });
    pauses.during = () => m.lose();
    await m.run();

    expect([m.joined(), m.calls()]).toEqual([[], 0]);
    expect(m.store.step("own", 6)).toBeUndefined();
  });

  it("ask a pair whose answer stands only on the task of the other group", async () => {
    const m = merges({ "g-1": ["x1", "y1"] }, { own: { x1: 0.9 }, y1: { own: 0.1 } });
    await m.run();

    expect([m.joined(), m.calls()]).toEqual([["x1", "y1"], 1]);
  });
});

describe("a group that changes while a call is open", () => {
  it.each<[string, (h: Running, n: number) => unknown]>([
    ["a member is renewed", renew],
    ["a member gets the root of the new task", reroot],
  ])("decides the merge on the group of now when %s", async (_case, change) => {
    // Only member 0 can lead the new task into the group: the other close ones are a weak "no". Member 20 is not the same
    // kind of work at all, so with that member in the group the task would not join.
    const { h } = await besideGroup(26, {
      answer: (seeded) => (seeded === 20 ? 0 : seeded > 0 && seeded < 8 ? 0.4 : 0.9),
      onPairCall: (nth, running) => void (nth === 3 && change(running, 20)),
    });

    expect(ofGroup(h)).toContain(newTask(h).taskId);
    // No row is written for the id that is gone.
    const gone = change === renew ? h.rows("steps").filter((s) => s.task_id === idOf(20)) : [];
    expect(gone).toEqual([]);
  });

  it("names and checks the members of now when one is renewed during the name call", async () => {
    const { h, p, model } = await besideGroup(8, { onName: (nth, running) => void (nth === 1 && renew(running, 3)) });

    expect(model.of("name")).toHaveLength(2);
    const checked = p.judged.filter((b) => b.state.tasks);
    expect(checked).toHaveLength(1);
    expect(checked[0]!.state.tasks).toHaveLength(ofGroup(h).length);
    expect(h.rows("steps").filter((s) => s.task_id === idOf(3))).toEqual([]);
    expect(h.state(NEW_SESSION)).toMatchObject({ status: "done" });
  });

  it("checks the members of now again when a root changes during the check call, with the name it paid", async () => {
    const { h, p, model } = await besideGroup(8, { onCheck: (nth, running) => void (nth === 1 && reroot(running, 3)) });

    expect(model.of("name")).toHaveLength(1);
    expect(p.judged.filter((b) => b.state.tasks)).toHaveLength(2);
    expect(h.state(NEW_SESSION)).toMatchObject({ status: "done" });
    // Every member of now has the result of the second check, with its session counted once.
    for (const taskId of ofGroup(h)) expect(h.rows("steps").find((s) => s.task_id === taskId && s.step === 7)).toMatchObject({ status: "passed" });
  });
});
