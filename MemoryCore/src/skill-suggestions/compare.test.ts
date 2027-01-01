/** The pair calls of one task, a group that changes while a call is open, and the pauses of the merges. */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findSimilar, groupTask, MIN_SCORE } from "./compare.js";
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

const comparisonVectors = (same: boolean) => Float32Array.from(same ? [1, 0] : [0, 1]);
const testCosine = (a: Float32Array, b: Float32Array) => {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
};

function comparisonFixture(count: number, same: (index: number) => boolean = () => true) {
  const db = new DatabaseSync(":memory:");
  const store = new SkillSuggestionStore(db);
  store.init();
  const add = db.prepare(`INSERT INTO skill_suggestion_tasks
    (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary, vector_work_kind, vector_summary)
    VALUES (?, 'team-1', ?, ?, ?, 'job', '[]', 'done', 'kind', 'summary', ?, ?)`);
  const step = db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, 4, 'passed', '', 0, 'embed', '')");
  add.run("own", "own-user", "own-session", "own-root", null, null);
  for (let i = 0; i < count; i++) {
    const vectors = comparisonVectors(same(i));
    const id = `peer-${i}`;
    add.run(id, i === 0 ? "own-user" : `user-${i}`, `session-${i}`, `root-${i}`, Buffer.from(vectors.buffer), Buffer.from(vectors.buffer));
    step.run(id);
  }
  return { db, store, task: store.ref("own")! };
}

function addComparisonTask(db: DatabaseSync, taskId: string, teamId: string, vector: Float32Array, model = "embed"): void {
  db.prepare(`INSERT INTO skill_suggestion_tasks
    (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary, vector_work_kind, vector_summary)
    VALUES (?, ?, ?, ?, ?, 'job', '[]', 'done', 'kind', 'summary', ?, ?)`)
    .run(taskId, teamId, `${taskId}-user`, `${taskId}-session`, `${taskId}-root`, Buffer.from(vector.buffer), Buffer.from(vector.buffer));
  db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, 4, 'passed', '', 0, ?, '')").run(taskId, model);
}

const comparisonRecord = (status: "passed" | "stopped", reason: string, model: string) => ({ status, reason, at: 0, model, promptVersion: "" });

async function runComparison(
  fixture: ReturnType<typeof comparisonFixture>, during?: (pause: number, db: DatabaseSync) => void, current: () => boolean = () => true,
) {
  pauses.during = (pause) => during?.(pause, fixture.db);
  await findSimilar(fixture.store, async () => ({ model: "embed", vectors: [comparisonVectors(true), comparisonVectors(true)] }), fixture.task, comparisonRecord, current);
  return fixture.store.step("own", 4);
}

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

describe("similar-task vector reads", () => {
  it("reads at most one part of 50 tasks before yielding", async () => {
    const fixture = comparisonFixture(101);
    let parts = 0;
    await runComparison(fixture, (pause) => {
      parts = pause;
    });

    expect(parts).toBe(3);
  });

  it("finds a small team after hundreds of rows and keeps each window to 50 row numbers", async () => {
    const fixture = comparisonFixture(0);
    const vector = comparisonVectors(false);
    for (let i = 0; i < 250; i++) addComparisonTask(fixture.db, `other-${i}`, "other-team", vector);
    addComparisonTask(fixture.db, "late", "team-1", comparisonVectors(true));
    const windows: number[] = [];
    const peerPart = fixture.store.peerPart.bind(fixture.store);
    fixture.store.peerPart = (task, model, after) => (windows.push(after), peerPart(task, model, after));

    await runComparison(fixture);

    expect(fixture.store.step("own", 4)?.data.candidates).toEqual([{ taskId: "late", score: 1 }]);
    expect(windows.every((after, i) => i === 0 || after - windows[i - 1]! === 50)).toBe(true);
  });

  it("continues after an empty row window", async () => {
    const fixture = comparisonFixture(0);
    const vector = comparisonVectors(false);
    for (let i = 0; i < 60; i++) addComparisonTask(fixture.db, `other-${i}`, "other-team", vector);
    addComparisonTask(fixture.db, "after-gap", "team-1", comparisonVectors(true));

    await runComparison(fixture);

    expect(fixture.store.step("own", 4)?.data.candidates).toEqual([{ taskId: "after-gap", score: 1 }]);
  });

  it("records no similar task when the model has no matching step", async () => {
    const fixture = comparisonFixture(1, () => true);
    fixture.db.prepare("UPDATE skill_suggestion_steps SET model = 'other' WHERE task_id = 'peer-0'").run();

    await runComparison(fixture);

    expect(fixture.store.step("own", 4)).toMatchObject({ status: "stopped", data: { candidates: [] } });
    expect((fixture.db.prepare("SELECT reason FROM skill_suggestion_steps WHERE task_id = 'own' AND step = 4").get() as { reason: string }).reason).toBe("no_similar_task");
  });

  it("writes nothing when the run is no longer current after a pause", async () => {
    const fixture = comparisonFixture(100);
    let current = true;
    await runComparison(fixture, (pause) => {
      if (pause === 1) current = false;
    }, () => current);

    expect(fixture.store.step("own", 4)).toBeUndefined();
  });

  it("removes an absent close task before taking the eight closest", async () => {
    const fixture = comparisonFixture(9);
    await runComparison(fixture, (pause, db) => {
      if (pause === 1) {
        db.prepare("DELETE FROM skill_suggestion_steps WHERE task_id = 'peer-0' AND step = 4").run();
        db.prepare("DELETE FROM skill_suggestion_tasks WHERE task_id = 'peer-0'").run();
      }
    });

    const candidates = fixture.store.step("own", 4)?.data.candidates ?? [];
    expect(candidates).toHaveLength(8);
    expect(candidates.some((candidate) => candidate.taskId === "peer-0")).toBe(false);
  });

  it("reads a new task before the reached row in the closing turn", async () => {
    const fixture = comparisonFixture(100, () => false);
    const readIds: string[][] = [];
    const peerVectors = fixture.store.peerVectors.bind(fixture.store);
    fixture.store.peerVectors = (task, model, ids) => (readIds.push([...ids]), peerVectors(task, model, ids));
    await runComparison(fixture, (pause, db) => {
      if (pause !== 1) return;
      db.prepare("DELETE FROM skill_suggestion_steps WHERE task_id = 'peer-24' AND step = 4").run();
      db.prepare("DELETE FROM skill_suggestion_tasks WHERE task_id = 'peer-24'").run();
      const vector = comparisonVectors(true);
      db.prepare(`INSERT INTO skill_suggestion_tasks
        (rowid, task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary, vector_work_kind, vector_summary)
        VALUES (26, 'added', 'team-1', 'added-user', 'added-session', 'added-root', 'job', '[]', 'done', 'kind', 'summary', ?, ?)`)
        .run(Buffer.from(vector.buffer), Buffer.from(vector.buffer));
      db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES ('added', 4, 'passed', '', 0, 'embed', '')").run();
    });

    expect(readIds).toEqual([["added"]]);
    expect(fixture.store.step("own", 4)?.data.candidates).toEqual([{ taskId: "added", score: 1 }]);
  });

  it("does not read vectors again when every score is low", async () => {
    const fixture = comparisonFixture(100, () => false);
    const readIds: string[][] = [];
    const peerVectors = fixture.store.peerVectors.bind(fixture.store);
    fixture.store.peerVectors = (task, model, ids) => (readIds.push([...ids]), peerVectors(task, model, ids));

    await runComparison(fixture);

    expect(readIds).toEqual([[]]);
  });

  it("drops a task moved under the own root during a pause", async () => {
    const fixture = comparisonFixture(100, (index) => index === 0);
    await runComparison(fixture, (pause, db) => {
      if (pause === 1) db.prepare("UPDATE skill_suggestion_tasks SET root_session = 'own-root' WHERE task_id = 'peer-0'").run();
    });

    expect(fixture.store.step("own", 4)).toMatchObject({ status: "stopped", data: { candidates: [] } });
  });

  it("uses the own root from the closing turn", async () => {
    const fixture = comparisonFixture(100, (index) => index === 0);
    await runComparison(fixture, (pause, db) => {
      if (pause !== 1) return;
      db.prepare("UPDATE skill_suggestion_tasks SET root_session = 'root-0' WHERE task_id = 'own'").run();
    });

    expect(fixture.store.step("own", 4)).toMatchObject({ status: "stopped", data: { candidates: [] } });
  });

  it("keeps a task when its group changes during a pause", async () => {
    const fixture = comparisonFixture(100, (index) => index === 0);
    fixture.db.prepare("INSERT INTO skill_suggestion_groups (group_id, team_id, sessions) VALUES ('group-a', 'team-1', 1), ('group-b', 'team-1', 1)").run();
    fixture.db.prepare("INSERT INTO skill_suggestion_group_members (task_id, group_id, team_id) VALUES ('peer-0', 'group-a', 'team-1')").run();
    await runComparison(fixture, (pause, db) => {
      if (pause === 1) db.prepare("UPDATE skill_suggestion_group_members SET group_id = 'group-b' WHERE task_id = 'peer-0'").run();
    });

    expect(fixture.store.step("own", 4)?.data.candidates).toEqual([{ taskId: "peer-0", score: 1 }]);
  });

  it("filters peers by team and embedding model", async () => {
    const fixture = comparisonFixture(1, () => true);
    const vector = comparisonVectors(true);
    for (const [id, team, model] of [["other-team", "team-2", "embed"], ["other-model", "team-1", "other"]]) {
      addComparisonTask(fixture.db, id, team, vector, model);
    }

    await runComparison(fixture);

    expect(fixture.store.step("own", 4)?.data.candidates).toEqual([{ taskId: "peer-0", score: 1 }]);
  });

  it.each(["removed", "renewed"])("drops a task that is %s during a pause", async (change) => {
    const fixture = comparisonFixture(100, (index) => index === 0);
    await runComparison(fixture, (pause, db) => {
      if (pause !== 1) return;
      if (change === "removed") {
        db.prepare("DELETE FROM skill_suggestion_steps WHERE task_id = 'peer-0' AND step = 4").run();
        db.prepare("DELETE FROM skill_suggestion_tasks WHERE task_id = 'peer-0'").run();
      } else {
        db.prepare("UPDATE skill_suggestion_tasks SET task_id = 'renewed', vector_work_kind = NULL, vector_summary = NULL WHERE task_id = 'peer-0'").run();
      }
    });

    expect(fixture.store.step("own", 4)).toMatchObject({ status: "stopped", data: { candidates: [] } });
  });

  it("reads a new task when SQLite reuses the last row number", async () => {
    const fixture = comparisonFixture(50, (index) => index === 49);
    await runComparison(fixture, (pause, db) => {
      if (pause !== 1) return;
      db.prepare("DELETE FROM skill_suggestion_steps WHERE task_id = 'peer-49' AND step = 4").run();
      db.prepare("DELETE FROM skill_suggestion_tasks WHERE task_id = 'peer-49'").run();
      const vector = comparisonVectors(true);
      db.prepare(`INSERT INTO skill_suggestion_tasks
        (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary, vector_work_kind, vector_summary)
        VALUES ('replacement', 'team-1', 'replacement-user', 'replacement-session', 'replacement-root', 'job', '[]', 'done', 'kind', 'summary', ?, ?)`)
        .run(Buffer.from(vector.buffer), Buffer.from(vector.buffer));
      db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES ('replacement', 4, 'passed', '', 0, 'embed', '')").run();
    });

    const ids = fixture.store.step("own", 4)?.data.candidates?.map((candidate) => candidate.taskId) ?? [];
    expect(ids).toContain("replacement");
    expect(ids).not.toContain("peer-49");
  });

  it("keeps step-record order for equal similarities", async () => {
    const fixture = comparisonFixture(3);
    fixture.db.prepare("DELETE FROM skill_suggestion_steps WHERE step = 4").run();
    const addStep = fixture.db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, 4, 'passed', '', 0, 'embed', '')");
    for (const id of ["peer-1", "peer-0", "peer-2"]) addStep.run(id);

    const step = await runComparison(fixture);

    expect(step?.data.candidates?.map((candidate) => candidate.taskId)).toEqual(["peer-1", "peer-0", "peer-2"]);
  });

  it("matches the reference query on mixed deterministic data", async () => {
    for (const seed of [1, 2, 3]) {
      const db = new DatabaseSync(":memory:");
      const store = new SkillSuggestionStore(db);
      store.init();
      const add = db.prepare(`INSERT INTO skill_suggestion_tasks
        (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary, vector_work_kind, vector_summary)
        VALUES (?, ?, ?, ?, ?, 'job', '[]', 'done', 'kind', 'summary', ?, ?)`);
      const step = db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, 4, 'passed', '', 0, ?, '')");
      const vectors = new Map<string, { workKind: Float32Array; summary: Float32Array }>();
      const vector = (i: number, channel: number) => Float32Array.from({ length: 6 }, (_, n) => Math.cos((i % 9 + seed + channel) * (n + 1)));
      for (let i = 0; i < 180; i++) {
        const id = `seed-${seed}-${i}`;
        const v = { workKind: vector(i, 0), summary: vector(i, 1) };
        vectors.set(id, v);
        add.run(id, `team-${i % 2}`, `user-${i % 12}`, `session-${i}`, `root-${i % 7}`, Buffer.from(v.workKind.buffer), Buffer.from(v.summary.buffer));
      }
      for (let i = 179; i >= 0; i--) step.run(`seed-${seed}-${i}`, i % 5 === 0 ? "other" : "embed");
      const oldQuery = db.prepare(`SELECT t.task_id, t.vector_work_kind, t.vector_summary
        FROM skill_suggestion_tasks t JOIN skill_suggestion_steps e ON e.task_id = t.task_id AND e.step = 4 AND e.model = ?
        WHERE t.team_id = ? AND t.vector_work_kind IS NOT NULL AND NOT (t.user_id = ? AND t.root_session = ?)`);
      for (const [taskId, ownVectors] of vectors) {
        const task = store.ref(taskId)!;
        const oldRows = oldQuery.all("embed", task.teamId, task.userId, task.root) as { task_id: string; vector_work_kind: Uint8Array; vector_summary: Uint8Array }[];
        const old = oldRows.map((row) => {
          const workKind = new Float32Array(Uint8Array.from(row.vector_work_kind).buffer);
          const summary = new Float32Array(Uint8Array.from(row.vector_summary).buffer);
          return { taskId: row.task_id, score: (testCosine(ownVectors.workKind, workKind) + testCosine(ownVectors.summary, summary)) / 2 };
        }).filter((candidate) => candidate.score >= MIN_SCORE).sort((a, b) => b.score - a.score).slice(0, 8);
        await findSimilar(store, async () => ({ model: "embed", vectors: [ownVectors.workKind, ownVectors.summary] }), task, comparisonRecord, () => true);
        expect(store.step(taskId, 4)?.data.candidates).toEqual(old);
      }
    }
  });

  it.each([["own", "other"], ["other", "own"]])("lets the later concurrent run see the earlier task (%s, %s)", async (firstId, secondId) => {
    const fixture = comparisonFixture(100, () => false);
    fixture.db.prepare(`INSERT INTO skill_suggestion_tasks
      (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary)
      VALUES ('other', 'team-1', 'other-user', 'other-session', 'other-root', 'job', '[]', 'done', 'kind', 'summary')`).run();
    const tasks = { own: fixture.task, other: fixture.store.ref("other")! };
    const run = (id: string) => findSimilar(fixture.store, async () => ({ model: "embed", vectors: [comparisonVectors(true), comparisonVectors(true)] }), tasks[id as keyof typeof tasks], comparisonRecord, () => true);

    await Promise.all([run(firstId), run(secondId)]);

    expect(fixture.store.step(secondId, 4)?.data.candidates).toContainEqual({ taskId: firstId, score: 1 });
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
