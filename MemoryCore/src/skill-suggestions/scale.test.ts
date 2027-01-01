/**
 * The worker on a capture database of realistic size: one heavy user with a long history, other users beside them. Each query
 * that start and a pass make is recorded with its time and its plan.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceCaptureStore } from "../device-capture/store.js";
import { readSkillSuggestions } from "./read.js";
import { PEER_WINDOW, SkillSuggestionStore } from "./store.js";
import { startSkillSuggestions, type DueSession } from "./worker.js";

const HEAVY_TURNS = 40_000;
const OTHER_TURNS = 60_000;
const ITEMS_PER_TURN = 8;
const START = Date.parse("2026-12-20T00:00:00Z");
/** A query that takes this long on a capture table holds every request of the agents. Wide, because a busy machine is slow. */
const QUERY_TIMEOUT_MS = 2_000;
const DAY = 86_400_000;
const TEAM_TASKS = 5_000;
const VECTOR_SIZE = 1536;

const dir = mkdtempSync(path.join(tmpdir(), "ss-scale-"));
const store = new DeviceCaptureStore(path.join(dir, "metadata.db"));

/** Turns written straight to the capture tables, as the drain leaves them: complete, resolved, with L0 and items. */
function addTurns(user: string, session: string, count: number, endedAt: (i: number) => number, prefix: string) {
  const db = store.connection();
  const turn = db.prepare(
    "INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, end_seq, ended_at, complete, l0_done, timeline_done, resolved, team_id) VALUES (?, 's1', ?, ?, ?, 'claude', ?, ?, ?, 1, 1, 1, 1, 'team-1')",
  );
  const item = db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES (?, 's1', ?, ?, ?)");
  for (let i = 0; i < count; i++) {
    const id = `${prefix}-${i}`;
    turn.run(`dev-${user}`, id, user, session, `ag-${session}`, i + 1, endedAt(i));
    for (let n = 0; n < ITEMS_PER_TURN; n++) item.run(`dev-${user}`, id, n, JSON.stringify({ id: `s${i * ITEMS_PER_TURN + n}.0`, type: "tool_call", ts: 0, call_id: `c${n}`, name: "Bash", args: {}, status: "ok" }));
  }
}

beforeAll(() => {
  store.init();
  store.connection().exec("BEGIN");
  // 40,000 earlier turns of the heavy user in 800 sessions, over 200 days.
  for (let s = 0; s < 800; s++) addTurns("heavy", `old-${s}`, HEAVY_TURNS / 800, (i) => START - (800 - s) * (DAY / 4) + i, `old-${s}`);
  for (let u = 0; u < 60; u++) addTurns(`user-${u}`, `s-${u}`, OTHER_TURNS / 60, (i) => START - 30 * DAY + i * 1000, `u${u}`);
  addTurns("heavy", "new", 300, (i) => START + 1000 + i * 1000, "new");
  store.connection().exec("COMMIT");
}, 300_000);

afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Records every statement that runs on the capture connection while `fn` runs. */
async function recorded<T>(fn: () => Promise<T> | T): Promise<{ out: T; ms: number; sql: Map<string, { runs: number; ms: number }> }> {
  const db = store.connection();
  const sql = new Map<string, { runs: number; ms: number }>();
  const note = (text: string, ms: number) => {
    const e = sql.get(text) ?? { runs: 0, ms: 0 };
    sql.set(text, { runs: e.runs + 1, ms: e.ms + ms });
  };
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  db.prepare = ((text: string) => {
    const statement = prepare(text);
    for (const method of ["run", "get", "all"] as const) {
      const call = statement[method].bind(statement) as (...a: unknown[]) => unknown;
      (statement as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        const t = performance.now();
        const out = call(...args);
        note(text, performance.now() - t);
        return out;
      };
    }
    return statement;
  }) as typeof db.prepare;
  db.exec = (text: string) => {
    const t = performance.now();
    exec(text);
    note(text, performance.now() - t);
  };
  try {
    const t = performance.now();
    const out = await fn();
    return { out, ms: performance.now() - t, sql };
  } finally {
    db.prepare = prepare;
    db.exec = exec;
  }
}

function plan(sql: string): string[] {
  const params = (sql.match(/\?/g) ?? []).length;
  return (store.connection().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array(params).fill(1)) as { detail: string }[]).map((r) => r.detail);
}

const report = (title: string, ms: number, sql: Map<string, { runs: number; ms: number }>) => {
  console.log(`\n== ${title}: ${ms.toFixed(1)} ms`);
  for (const [text, e] of sql) {
    const plans = /^\s*(SELECT|INSERT|UPDATE|DELETE)/i.test(text) ? plan(text) : [];
    console.log(`  ${e.runs}x ${e.ms.toFixed(1)} ms | ${text.replace(/\s+/g, " ").trim().slice(0, 150)}${plans.length ? `\n      plan: ${plans.join(" | ")}` : ""}`);
  }
};

describe("on a capture database of realistic size", () => {
  const runs: DueSession[] = [];
  const clock = { now: START };
  let worker: ReturnType<typeof startSkillSuggestions>;

  it("starts without reading the capture tables", async () => {
    new SkillSuggestionStore(store.connection()).init();
    const r = await recorded(() => (worker = startSkillSuggestions(true, { capture: store, run: async (s) => void runs.push(s), team: async () => ({ on: true, wasOn: () => true }), analysisModels: async () => ({}), now: () => clock.now, log: { warn: (m) => console.log(m) } })));
    report("start", r.ms, r.sql);
    expect([...r.sql.keys()].filter((s) => /device_capture/i.test(s))).toEqual([]);
    expect(r.ms).toBeLessThan(QUERY_TIMEOUT_MS);
  });

  it("runs a session of a heavy user with queries that use an index on the capture tables", async () => {
    store.onTurnsChanged!([{ userId: "heavy", sessionId: "new", agentKey: "ag-new", endedAt: START + 1000 }, { userId: "heavy", sessionId: "new", agentKey: "ag-new", endedAt: START + 300_000 }]);
    clock.now = START + 4 * 3_600_000;
    const r = await recorded(() => worker!.runDue());
    report("one pass over one due session of 300 turns", r.ms, r.sql);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.teams[0]!.items).toHaveLength(300 * ITEMS_PER_TURN);
    const captureReads = [...r.sql.keys()].filter((s) => /device_capture/i.test(s));
    expect(captureReads.length).toBeGreaterThanOrEqual(3);
    for (const sql of captureReads) {
      for (const step of plan(sql).filter((p) => /device_capture_(turns|items)/.test(p))) expect(step).toMatch(/^SEARCH .* USING /);
    }
    for (const sql of captureReads) expect(r.sql.get(sql)!.ms / r.sql.get(sql)!.runs).toBeLessThan(QUERY_TIMEOUT_MS);
  });

  it("skips an old session that is told of an old turn", async () => {
    const { at } = store.connection().prepare("SELECT MAX(ended_at) AS at FROM device_capture_turns WHERE session_id = 'old-799'").get() as { at: number };
    store.onTurnsChanged!([{ userId: "heavy", sessionId: "old-799", agentKey: "ag-old-799", endedAt: at }]);
    clock.now = START + 8 * 3_600_000;
    const r = await recorded(() => worker!.runDue());
    report("one pass over one old session", r.ms, r.sql);
    expect(runs).toHaveLength(1);
    expect(store.connection().prepare("SELECT reason FROM skill_suggestion_sessions WHERE session_id = 'old-799'").get()).toEqual({ reason: "before_start" });
  });

  it("reads the due state row and the tasks of a session through their indexes", async () => {
    const r = await recorded(() => {
      const own = new SkillSuggestionStore(store.connection());
      own.takeDue(clock.now);
      own.tasks("team-1", "heavy", "new");
    });
    report("the reads of the search's own tables", r.ms, r.sql);
    const plans = (table: string) => [...r.sql.keys()].filter((s) => s.includes(table)).flatMap(plan).join(" | ");
    expect(plans("skill_suggestion_sessions")).toContain("skill_suggestion_sessions_due");
    expect(plans("skill_suggestion_tasks")).toContain("skill_suggestion_tasks_session");
  });

  it("reads the tasks of a session for the page through bounded user windows", async () => {
    const own = new SkillSuggestionStore(store.connection());
    store.connection()
      .prepare("INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind) VALUES ('page-task', 'team-1', 'heavy', 'new', 'new', 'job', ?, 'done', 'kind')")
      .run(JSON.stringify([["dev-heavy/s1/s0.0", "dev-heavy/s1/s2399.0"]]));
    const r = await recorded(() => readSkillSuggestions({ capture: store, store: own, team: async () => ({ wasOn: () => true }) }, "heavy", "team-1", "new"));
    report(`the page read of a session of 300 turns, ${HEAVY_TURNS} other turns of its user`, r.ms, r.sql);
    expect(r.out.tasks[0]!.items).toEqual([[1, 300 * ITEMS_PER_TURN]]);
    const captureReads = [...r.sql.keys()].filter((q) => /device_capture/i.test(q));
    const turnReads = captureReads.filter((sql) => sql.includes("device_capture_turns"));
    expect(turnReads.length).toBeGreaterThan(0);
    expect(turnReads.flatMap(plan).join(" | ")).toContain("device_capture_turns_user_ended");
    for (const sql of turnReads) {
      expect(sql).toContain("ended_at >= ?");
      expect(sql).not.toContain("device_capture_turns_user_team");
    }
    for (const sql of captureReads) {
      for (const step of plan(sql).filter((p) => /device_capture_(turns|items)/.test(p))) expect(step.startsWith("SEARCH ")).toBe(true);
      expect(r.sql.get(sql)!.ms / r.sql.get(sql)!.runs).toBeLessThan(QUERY_TIMEOUT_MS);
    }
    store.connection().exec("DELETE FROM skill_suggestion_tasks WHERE task_id = 'page-task'");
  });

  it("compares, groups and links through the search's own tables, at the size of a real vector", () => {
    const db = store.connection();
    const own = new SkillSuggestionStore(db);
    const vector = new Uint8Array(Float32Array.from({ length: VECTOR_SIZE }, (_, i) => 1 / (i + 1)).buffer);
    const add = db.prepare(
      "INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, summary, vector_work_kind, vector_summary) VALUES (?, ?, ?, ?, ?, 'job', '[]', 'done', 'kind', 'summary', ?, ?)",
    );
    const searched = db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, 4, 'passed', '', 1, 'model', '')");
    db.exec("BEGIN");
    for (const team of ["team-1", "team-2"]) {
      for (let i = 0; i < TEAM_TASKS; i++) {
        add.run(`${team}-${i}`, team, `user-${i % 60}`, `s-${i}`, `s-${i}`, vector, vector);
        searched.run(`${team}-${i}`);
      }
    }
    db.exec("COMMIT");

    const task = own.ref("team-1-0")!;
    const readParts = () => {
      let after = 0;
      const end = own.peerEndRowid();
      let count = 0;
      while (after < end) {
        const part = own.peerPart(task, "model", after);
        count += part.length;
        after += PEER_WINDOW;
      }
      return count;
    };
    const first = readParts();
    expect(first).toBe(TEAM_TASKS - 1);
    expect(own.peerIds(task, "model")).toHaveLength(TEAM_TASKS - 1);

    return recorded(() => {
      readParts();
      own.peerIds(task, "model");
      own.recordSimilar("team-1-0", { workKind: new Float32Array(VECTOR_SIZE), summary: new Float32Array(VECTOR_SIZE) }, { status: "passed", reason: "", at: 1, model: "model", promptVersion: "" }, [{ taskId: "team-1-1", score: 1 }]);
      own.recordAnswers([{ a: "team-1-0", b: "team-1-1", probability: 0.9 }], { status: "passed", reason: "", at: 1, model: "", promptVersion: "" });
      own.join("team-1", "team-1-0", "team-1-1", 1);
      own.settleGrouping("team-1-0", 1);
      own.members(own.groupOf("team-1-0")!);
      own.storeLinks({ userId: "heavy", sessionId: "new", agentKey: "ag-new" }, "team-1", ["ag-old-1"], 1);
      own.setRoot({ userId: "heavy", sessionId: "new" }, ["team-1"], 1);
    }).then((r) => {
      report("one comparison, group and link", r.ms, r.sql);
      expect([...r.sql.keys()].filter((s) => /device_capture/i.test(s))).toEqual([]);
      const vectorReads = [...r.sql.keys()].filter((s) => s.includes("skill_suggestion_steps") && s.includes("vector_work_kind"));
      const windowPlans = vectorReads.filter((s) => s.includes("t.rowid >")).flatMap(plan);
      expect(windowPlans.some((p) => p.includes("SEARCH t USING INTEGER PRIMARY KEY") && p.includes("rowid>? AND rowid<?"))).toBe(true);
      const closingSql = vectorReads.find((s) => s.includes("SELECT e.task_id"))!;
      const closingPlans = plan(closingSql);
      expect(closingPlans[0]).toMatch(/^(SCAN|SEARCH) t/);
      expect(closingPlans[1]).toContain("SEARCH e USING INDEX sqlite_autoindex_skill_suggestion_steps_1 (task_id=? AND step=?)");
      const endSql = [...r.sql.keys()].find((s) => s.includes("MAX(rowid)"))!;
      expect(endSql).not.toContain("JOIN");
      expect(endSql).not.toContain("skill_suggestion_steps");
      expect(plan(endSql)).toEqual(["SEARCH skill_suggestion_tasks"]);
      expect(r.ms).toBeLessThan(QUERY_TIMEOUT_MS);
    });
  });

  it("reads and writes unfinished work, faults, stops and model names through indexes", async () => {
    const db = store.connection();
    const own = new SkillSuggestionStore(db);
    const session = { userId: "heavy", sessionId: "new" };
    const running = () => db.exec("UPDATE skill_suggestion_sessions SET status = 'running' WHERE user_id = 'heavy' AND session_id = 'new'");
    running();
    const r = await recorded(() => {
      own.openWork(session, "team-1", "digest", "prompt");
      own.keepWindow(session, "team-1", "prompt", 0, { tasks: [], errors: [], covered: 0 });
      own.noteFault(session, "team-1", "model_timeout provider=openai step=split", 1);
      own.stopProvider("model", "split", "model_timeout provider=openai step=split", 1, 2);
      own.stopOf("model");
      own.answered("model", 2);
      own.countFaults(session);
      own.fail({ ...session, agentKey: "ag-new", tries: 0 } as Parameters<typeof own.fail>[0], "reason", 1, 1, true);
      own.noteModels({ model: "one" }, 1);
      own.noteModels({ model: "two" }, 2);
      running();
      own.recover(3, 1);
    });
    report("unfinished work, faults, stops and a changed model", r.ms, r.sql);
    // The restart walks the state rows: once for the runs whose new turn needs a larger part, once for all others. The last
    // left-out statement is the setup of this test.
    const isRead = (s: string) => /^\s*(SELECT|INSERT|UPDATE|DELETE)/i.test(s) && !s.includes("status = 'running' AND tries + 1 >= ?") && !s.includes("'core_stopped'")
      && !s.includes("SET status = 'running' WHERE user_id");
    const steps = [...r.sql.keys()].filter(isRead).flatMap(plan);
    // The index of failed sessions holds only those, so to walk it is to read what is wanted.
    for (const step of steps.filter((s) => /^SCAN/.test(s))) expect(step).toContain("skill_suggestion_sessions_failed");
  });

  it("adds little to a capture write that completes 500 turns", () => {
    const db = store.connection();
    const stateRows = () => Number((db.prepare("SELECT COUNT(*) AS n FROM skill_suggestion_sessions WHERE session_id LIKE 'batch-%'").get() as { n: number }).n);
    const write = (round: number) => {
      db.exec("DELETE FROM skill_suggestion_sessions WHERE session_id LIKE 'batch-%'");
      const rows = Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, t: START, kind: "frame", ex: `e${i}`, agent: "ag-batch", tool: "claude" as const }));
      const marks = rows.map((row, i) => ({ turn_id: `b${round}-${i}`, session_id: `batch-${i % 50}`, tool: "claude" as const, key: { agent: "ag-batch" }, end_seq: row.seq, ended_at: START + i }));
      const t = performance.now();
      const out = store.insertBatch({ deviceId: `dev-batch-${round}`, userId: "batch-user", streamId: "s1", batchId: "b", fromSeq: 1, toSeq: 500, rows, bodies: rows.map(() => Buffer.from("x")), marks, now: START });
      const ms = performance.now() - t;
      // All 500 turns hold rows, so each is complete with something to read.
      expect(out.completed).toHaveLength(500);
      return ms;
    };
    const follow = store.onTurnsChanged!;
    const inHook: number[] = [];
    const hook: typeof follow = (turns) => {
      const t = performance.now();
      follow(turns);
      inHook.push(performance.now() - t);
    };
    const on: number[] = [];
    const off: number[] = [];
    for (let i = 0; i < 5; i++) {
      store.onTurnsChanged = undefined;
      off.push(write(i * 2));
      expect(stateRows()).toBe(0);
      store.onTurnsChanged = hook;
      on.push(write(i * 2 + 1));
      expect(stateRows()).toBe(50);
    }
    const median = (v: number[]) => [...v].sort((a, b) => a - b)[2]!;
    console.log(`\n== insertBatch with 500 marks, median of 5: switch off ${median(off).toFixed(1)} ms, switch on ${median(on).toFixed(1)} ms, of which in the state rows ${median(inHook).toFixed(1)} ms`);
    worker!.stop();
    // The write as a whole moves with the load of the machine; what the feature adds inside it does not.
    expect(median(inHook)).toBeLessThan(QUERY_TIMEOUT_MS);
  });
});
