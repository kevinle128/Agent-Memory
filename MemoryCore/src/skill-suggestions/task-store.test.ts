/**
 * How a task that a run goes on with is stored: an open task gets no result, the word of the person about a finished task
 * makes it a new one, and nothing else of the session changes.
 */

import { describe, expect, it } from "vitest";
import { judged, judging, read, type Step } from "../skill-judge/test-support.js";
import { captured, KIND, OTHER_SUMMARY, rebuildTurn, records, running, scripted, SUMMARY } from "./run-test-support.js";
import { PEER_WINDOW } from "./store.js";
import { USER } from "./test-support.js";

const DATABASE_KIND = "Tune a slow database query of a service: read the plan, change the index and measure again; most effort: finding the scan in a large plan";

/**
 * A split that gives each line to the task of the last question of a person or of an agent: the first capital letter that
 * stands alone in it. B, C and D work on a database, and D is work that A handed out.
 */
function byAsk(prompt: string): string {
  const known = new Map([...prompt.matchAll(/^\[(k\d+)\] (?:done|open): task (\w)/gm)].map((m) => [m[2]!, m[1]!]));
  const groups = new Map<string, { ids: string[]; open: boolean }>();
  let letter = "Z";
  for (const [, id, role, text] of prompt.matchAll(/^\[(t\d+)\] ([A-Z ]+): (.*)$/gm)) {
    if (role === "USER" || role === "AGENT") letter = /\b[A-Z]\b/.exec(text!)?.[0] ?? letter;
    const group = groups.get(letter) ?? { ids: [], open: false };
    group.ids.push(id!);
    if (text!.includes("(open)")) group.open = true;
    if (text!.includes("(done)")) group.open = false;
    groups.set(letter, group);
  }
  return JSON.stringify({ tasks: [...groups].map(([l, g]) => ({
    label: `task ${l} of the service`, segments: g.ids.map((id) => `${id}-${id}`), parent_task: l === "D" ? "task A of the service" : "",
    status: g.open ? "ongoing" : "done", pattern: "execution", work_kind: "BCD".includes(l) ? DATABASE_KIND : KIND, continues: known.get(l) ?? "",
  })) });
}

const summary = (prompt: string) => JSON.stringify({ summary: prompt.includes("database") ? OTHER_SUMMARY : SUMMARY });
/** Model calls that read nothing of a skill. */
const work = (id: string, calls = 9): Step[] => Array.from({ length: calls }, (_, i) => ({ id: `${id}-${i}`, name: "Bash", input: { command: "ls" } }));
const AGENT = '<paseo-message from="b" kind="agent-message"/>';

type Judged = ReturnType<typeof judged>;

/** The tasks of the first session, by their letter. */
const taskOf = (h: Judged, letter: string) => h.tasks().find((t) => t.label === `task ${letter} of the service`)!;
/** All that is stored about these tasks, byte for byte. */
function storedOf(h: Judged, ids: string[]): string {
  const of = (table: string) => h.store.connection().prepare(`SELECT * FROM ${table} WHERE task_id IN (${ids.map(() => "?").join(", ")}) ORDER BY rowid`).all(...ids);
  const groups = h.store.connection()
    .prepare(`SELECT * FROM skill_suggestion_groups WHERE group_id IN (SELECT group_id FROM skill_suggestion_group_members WHERE task_id IN (${ids.map(() => "?").join(", ")}))`)
    .all(...ids);
  return JSON.stringify([of("skill_suggestion_tasks"), of("skill_suggestion_steps"), of("skill_suggestion_group_members"), of("skill_use_judgements"), groups]);
}

describe("an open task", () => {
  it("has its split only, and no use", async () => {
    const h = judged();
    h.split.answer = byAsk;
    await h.turn("A ask (open)", [read("c1", "notes"), ...work("a")]);

    await h.due();

    expect(taskOf(h, "A")).toMatchObject({ status: "ongoing" });
    expect(records(taskOf(h, "A"))).toEqual([[1, "passed", ""]]);
    expect(h.uses()).toEqual([]);
    expect(h.model.of("summary")).toHaveLength(0);
  });

  it.each([["(open)", 0], ["(done)", 1]] as const)("is judged only when it is finished: a waiting use of a task that goes on %s", async (mark, asked) => {
    const h = judging();
    h.split.answer = byAsk;
    await h.turn("A ask", [read("c1", "notes"), ...work("a")]);
    await h.due();
    expect(h.live().map((r) => r.status)).toEqual(["waiting"]);
    await h.turn(`A more ${mark}`, work("b", 9));
    await h.due();

    await h.pass();

    expect(h.source.asked()).toHaveLength(asked);
  });

  it("is one task, with one summary, when a later part gives it again by its name and does not say that it goes on", async () => {
    const h = judged();
    h.split.answer = (prompt) => JSON.stringify({ tasks: (JSON.parse(byAsk(prompt)) as { tasks: object[] }).tasks.map((t) => ({ ...t, continues: "" })) });
    await h.turn("A ask (open)", work("a", 10));
    await h.due();
    const before = taskOf(h, "A");

    await h.turn("A more (done)", work("b", 10));
    await h.due();

    expect(h.tasks()).toEqual([expect.objectContaining({ taskId: before.taskId, status: "done" })]);
    expect(h.model.of("summary")).toHaveLength(1);
  });
});

describe("the word of the person about a finished task", () => {
  it("makes that task a new one, and leaves every other task as it was", async () => {
    const h = judged();
    h.split.answer = byAsk;
    const on = { stream: "s2" };
    await h.turn("A ask", [read("c1", "notes"), read("c2", "pages"), ...work("a", 8)], on);
    await h.turn("B tune the database", work("b"), on);
    await h.turn("C index the database", work("c"), on);
    await h.turn("D read the database", work("d"), on);
    // Two more sessions, from another device: each has the one task that makes a group with A.
    const other = { ...USER, deviceId: "dev-b" };
    await h.turns([["A fix the failing build", 10]], "ag2", other);
    await h.turns([["A fix the failing build", 10]], "ag3", other);
    await h.due();
    const before = taskOf(h, "A").taskId;
    const c1Key = await h.loadKey("c1");
    const [judgedRow] = h.live().filter((r) => r.item_key === c1Key);
    h.answer(judgedRow!.id);
    const others = () => storedOf(h, [taskOf(h, "B").taskId, taskOf(h, "C").taskId]);
    const othersBefore = others();
    const groupOfA = () => h.rows("groups").find((g) => h.rows("group_members").some((m) => m.group_id === g.group_id && h.tasks("team-1", "sess-ag2")[0]!.taskId === m.task_id))!;
    expect(groupOfA()).toMatchObject({ sessions: 3, skill: "fix-build" });
    expect(taskOf(h, "D").parentTaskId).toBe(before);
    const audited = h.p.audit.length;

    /** The group at the time of the first step of the corrected task: what the store of the split left. */
    let left: Record<string, unknown> | undefined;
    const model = scripted({
      split: (p) => byAsk(p.prompt),
      summary: (p) => {
        left = { ...groupOfA() };
        return summary(p.prompt);
      },
    });
    h.use(model);
    await h.turn("A no, that is wrong, read the log", work("e", 10), on);
    await h.due();

    const after = taskOf(h, "A").taskId;
    expect(after).not.toBe(before);
    expect(model.of("summary")).toHaveLength(1);
    expect(left).toMatchObject({ sessions: 2, skill: null, skill_state: null });
    expect(taskOf(h, "D").parentTaskId).toBe(after);
    expect(others()).toBe(othersBefore);
    expect(h.uses().find((r) => r.id === judgedRow!.id)).toMatchObject({ status: "judged", replaced_at: expect.any(Number) });
    const [c1AfterKey, c2AfterKey] = await Promise.all([h.loadKey("c1"), h.loadKey("c2")]);
    expect(h.live().filter((r) => r.item_key === c1AfterKey)).toEqual([expect.objectContaining({ task_id: after, status: "waiting" })]);
    expect(h.live().filter((r) => r.item_key === c2AfterKey)).toEqual([expect.objectContaining({ task_id: after, status: "waiting" })]);
    expect(h.astray()).toEqual([]);
    const asked = h.p.audit.slice(audited).map((r) => [r.evidence.task_id, r.evidence.other_task_id]);
    expect(asked.flat()).toContain(after);
    expect(asked.flat()).not.toContain(before);
    expect(groupOfA()).toMatchObject({ sessions: 3 });
  });

  it("is not given by a message of an agent: the finished task keeps its result", async () => {
    const h = judged();
    h.split.answer = byAsk;
    await h.turn("A ask", [read("c1", "notes"), ...work("a")]);
    await h.due();
    const task = taskOf(h, "A");
    h.answer(h.live()[0]!.id);
    const uses = h.uses();
    const summaries = h.model.of("summary").length;

    await h.turn(`A is done ${AGENT}`, work("b", 10));
    await h.due();

    const now = taskOf(h, "A");
    expect(now.taskId).toBe(task.taskId);
    expect(now.itemRanges).not.toEqual(task.itemRanges);
    expect(records(now)).toEqual(records(task));
    expect(h.model.of("summary")).toHaveLength(summaries);
    expect(h.uses()).toEqual(uses);
  });

  it("starts the second judgement also when it arrives in the middle of a turn that was read", async () => {
    const h = judged();
    h.split.answer = byAsk;
    const id = await h.turn("A ask", [read("c1", "notes"), ...work("a")]);
    await h.due();
    const before = taskOf(h, "A").taskId;
    const [row] = h.live();
    h.answer(row!.id);

    rebuildTurn(h, id, (items) => [...items.slice(0, 3), captured("n1.0", "A no, not like that"), ...items.slice(3)], h.clock.now);
    await h.due();
    await h.due();

    expect(taskOf(h, "A").taskId).not.toBe(before);
    expect(h.uses().find((r) => r.id === row!.id)).toMatchObject({ replaced_at: expect.any(Number) });
    expect(h.live()).toEqual([expect.objectContaining({ task_id: taskOf(h, "A").taskId, status: "waiting" })]);
  });
});

describe("the parent of a task that goes on", () => {
  /** The split of byAsk, with D under the known task A when `under` is set, and under no task otherwise. */
  const parentOfD = (under: () => boolean) => (prompt: string) => {
    const known = /^\[(k\d+)\] (?:done|open): task A /m.exec(prompt)?.[1] ?? "";
    const answer = JSON.parse(byAsk(prompt)) as { tasks: { label: string; parent_task: string }[] };
    for (const t of answer.tasks) t.parent_task = t.label === "task D of the service" && under() ? known : "";
    return JSON.stringify(answer);
  };

  it("changes when the new lines put it under another task, and stays when they name none", async () => {
    let under = false;
    const h = judged();
    h.split.answer = parentOfD(() => under);
    await h.turn("A ask (open)", work("a", 10));
    await h.turn("D read the database (open)", work("d", 10));
    await h.due();
    expect(taskOf(h, "D").parentTaskId).toBeNull();

    under = true;
    await h.turn("D more of the database (open)", work("e", 10));
    await h.due();
    expect(taskOf(h, "D").parentTaskId).toBe(taskOf(h, "A").taskId);

    under = false;
    await h.turn("D still more of the database (open)", work("f", 10));
    await h.due();
    expect(taskOf(h, "D").parentTaskId).toBe(taskOf(h, "A").taskId);
  });
});

describe("a step that failed for good", () => {
  it("is tried again when the failed session gets a turn, and its task keeps its split", async () => {
    let broken = true;
    const model = scripted({
      split: (p) => byAsk(p.prompt),
      summary: (p) => {
        if (broken) throw new Error("a fault");
        return summary(p.prompt);
      },
    });
    const h = judged();
    h.use(model);
    await h.turn("A ask", work("a", 10));
    for (let i = 0; i < 3; i++) await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3 });
    const failed = taskOf(h, "A");
    expect(failed.steps.get(3)).toMatchObject({ status: "failed" });
    const read = h.rows("read_turns");
    broken = false;

    await h.turn("B tune the database", work("b", 10));
    await h.due();

    const now = taskOf(h, "A");
    expect(model.of("summary").filter((c) => c.prompt.includes("A ask"))).toHaveLength(4);
    expect(now.steps.get(3)).toMatchObject({ status: "passed" });
    expect(now).toMatchObject({ taskId: failed.taskId, itemRanges: failed.itemRanges, firstAt: failed.firstAt, lastAt: failed.lastAt });
    expect(now.steps.get(1)).toEqual(failed.steps.get(1));
    expect(h.rows("read_turns").slice(0, read.length)).toEqual(read);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  });
});

/** How many statements the next run takes, when its session has that many finished tasks beside an open one and nothing new. */
async function statementsOfARun(finished: number): Promise<{ statements: number; windowReads: number; expectedWindowReads: number }> {
  const h = judged();
  h.split.answer = byAsk;
  await h.turn("A ask", work("a", 10));
  await h.due();
  const { taskId } = taskOf(h, "A");
  const db = h.store.connection();
  const copy = db.prepare(`INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind)
    SELECT ?, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind FROM skill_suggestion_tasks WHERE task_id = ?`);
  const stop = db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, 2, 'stopped', 'too_few_model_calls', 0, '', '')");
  for (let i = 0; i < finished; i++) {
    copy.run(`finished-${i}`, taskId);
    stop.run(`finished-${i}`);
  }
  db.prepare("DELETE FROM skill_suggestion_steps WHERE task_id = ? AND step > 1").run(taskId);
  db.exec("UPDATE skill_suggestion_sessions SET status = 'waiting', unread_from = first_turn_end, next_at = 0");
  const highestRowid = Number((db.prepare("SELECT MAX(rowid) AS rowid FROM skill_suggestion_tasks").get() as { rowid: number }).rowid);

  let statements = 0;
  let windowReads = 0;
  let skipPauseCheck = false;
  // Each window has one current-session check, so neither is session-task work.
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    for (const method of ["run", "get", "all"] as const) {
      const call = statement[method].bind(statement) as (...args: unknown[]) => unknown;
      Object.assign(statement, {
        [method]: (...args: unknown[]) => {
          const windowRead = sql.includes("t.rowid > ?");
          const pauseCheck = sql.includes("SELECT 1 FROM skill_suggestion_sessions WHERE user_id = ? AND session_id = ? AND status = 'running'");
          if (windowRead) {
            windowReads++;
            skipPauseCheck = true;
          } else if (skipPauseCheck && pauseCheck) skipPauseCheck = false;
          else statements++;
          return call(...args);
        },
      });
    }
    return statement;
  }) as typeof db.prepare;
  await h.due();
  db.prepare = prepare;

  // The open task ran its steps again.
  expect(db.prepare("SELECT COUNT(*) AS n FROM skill_suggestion_steps WHERE task_id = ? AND step > 1").get(taskId)).not.toEqual({ n: 0 });
  return { statements, windowReads, expectedWindowReads: Math.ceil(highestRowid / PEER_WINDOW) };
}

describe("a run of a session with many finished tasks", () => {
  it("reads none of them again: its work grows with the open tasks only", async () => {
    // Window reads cover the task table by row number, so compare them separately from session work.
    const many = await statementsOfARun(500);
    const few = await statementsOfARun(5);
    expect(many.statements).toBe(few.statements);
    expect(many.windowReads).toBe(many.expectedWindowReads);
    expect(few.windowReads).toBe(few.expectedWindowReads);
  });

  it("still checks a group when a task of another session joins it", async () => {
    const h = running();
    for (const agent of ["ag1", "ag2", "ag3", "ag4"]) {
      await h.turns([["fix the failing build", 10]], agent);
      await h.due();
    }

    expect(h.task("ag4").steps.get(7)).toMatchObject({ status: "passed" });
    expect(h.rows("groups")).toEqual([expect.objectContaining({ sessions: 4 })]);
  });
});
