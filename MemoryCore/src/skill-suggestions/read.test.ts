/** What `/v3/session-history/*` says about the tasks of a session, over a real capture database and the real steps. */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { makeSessionHistoryRouteTable } from "../gateway/session-history-handlers.js";
import { readSkillSuggestions, type SkillReader } from "./read.js";
import { cleanups, running, scripted } from "./run-test-support.js";
import { SkillSuggestionStore } from "./store.js";
import { USER } from "./test-support.js";

const JOB = "fix the failing build";

type Running = ReturnType<typeof running>;
const reader = (h: Running): SkillReader => ({ capture: h.store, store: new SkillSuggestionStore(h.store.connection()), team: h.p.team });
const read = (h: Running, team = "team-1", agent = "ag1") => readSkillSuggestions(reader(h), USER.userId, team, `sess-${agent}`);
const oneEach = async (h: Running, agents: string[]) => {
  for (const agent of agents) await h.turns([[JOB, 10]], agent);
  await h.due();
};

/** The memory store that the routes read beside the tasks, with the history rows that capture wrote. */
async function memory(rows: Running["l0Rows"]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-read-test-"));
  const store = new VectorStore(path.join(dir, "memory.db"), 0);
  store.init();
  for (const row of rows) store.upsertL0(row, undefined);
  const storage = new StorageAdapter(new LocalStorageBackend(path.join(dir, "files")));
  cleanups.push(() => {
    store.close();
    void fs.rm(dir, { recursive: true, force: true });
  });
  return { getStore: () => store, getStorage: () => storage };
}

/** `session` is a row of the list: `get` then asks for it by the ids that the list gave. */
async function call(route: "list" | "get", deps: object, session?: { user_id: string; agent_id: string; session_id: string }) {
  const body = {
    team_id: "team-1",
    ...(route === "get" ? { user_id: session!.user_id, agent_id: session!.agent_id, session_id: session!.session_id } : {}),
  };
  const answer = await makeSessionHistoryRouteTable()[`/v3/session-history/${route}`]!(body, { serviceId: "instance-1", apiKey: "key" }, "req-1", deps);
  return (answer as { data: any }).data;
}

describe("the tasks of a session", () => {
  it("does not show a task stored while the turns are being read without its lines", async () => {
    const h = running();
    await oneEach(h, ["ag1"]);
    const original = h.store.sessionTurns.bind(h.store);
    let splitStored = false;
    h.store.sessionTurns = async (...args) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const turn = (await original(...args))[0]!;
      const item = h.store.itemsOf(turn)[0]!.id;
      h.store.connection().prepare(`INSERT INTO skill_suggestion_tasks
        (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind, model_calls)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'done', ?, 1)`).run(
        "late-task", "team-1", USER.userId, "sess-ag1", "sess-ag1", "stored during read", JSON.stringify([[item, item]]), "work",
      );
      splitStored = true;
      return [turn];
    };

    const found = await read(h);

    expect(splitStored).toBe(true);
    expect(found.tasks.map((task) => task.label)).toEqual([JOB]);
    expect(found.tasks.map((task) => task.items)).toEqual([[[1, expect.any(Number)]]]);
  });

  it("lets the event loop run between windows of a route read", async () => {
    const h = running();
    const db = h.store.connection();
    const insert = db.prepare(`INSERT INTO device_capture_turns
      (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, team_id, resolved)
      VALUES (?, ?, ?, ?, ?, 'claude', ?, ?, 1, 'team-1', 1)`);
    db.exec("BEGIN");
    for (let i = 0; i < 1_024; i++) insert.run("dev-a", "paced", `paced-${i}`, USER.userId, "paced", i + 1, i + 1);
    db.exec("COMMIT");
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 50));
    let fired = false;
    setImmediate(() => { fired = true; });

    try {
      const found = await readSkillSuggestions(reader(h), USER.userId, "team-1", "paced");

      expect(fired).toBe(true);
      expect(found.tools).toEqual(["claude"]);
      expect(found.tasks).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the earlier run state when a split ends while turns are read", async () => {
    const h = running();
    h.p.team = async () => { throw new Error("switch unavailable"); };
    await h.turns([[JOB, 10]]);
    await h.due();

    const original = h.store.sessionTurns.bind(h.store);
    let entered!: () => void;
    const enteredRead = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const releaseRead = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    h.store.sessionTurns = async (...args) => {
      if (first) {
        first = false;
        entered();
        await releaseRead;
      }
      return original(...args);
    };
    h.p.team = async () => ({ on: true, wasOn: () => true });
    const pending = read(h);
    await enteredRead;
    const update = h.due();
    await update;
    release();

    const found = await pending;
    expect(found.tasks).toEqual([]);
    expect(found.run).toMatchObject({ status: "waiting", covered: false });
    expect((await read(h)).tasks.map((task) => task.label)).toEqual([JOB]);
    expect((await read(h)).run).toMatchObject({ status: "done", covered: true });
  });

  it("keeps the earlier run state when a split ends while the team is read", async () => {
    const h = running();
    h.p.team = async () => { throw new Error("switch unavailable"); };
    await h.turns([[JOB, 10]]);
    await h.due();

    let entered!: () => void;
    const enteredRead = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const releaseRead = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    h.p.team = async () => {
      if (first) {
        first = false;
        entered();
        await releaseRead;
      }
      return { on: true, wasOn: () => true };
    };
    const pending = read(h);
    await enteredRead;
    const update = h.due();
    await update;
    release();

    const found = await pending;
    expect(found.tasks).toEqual([]);
    expect(found.run).toMatchObject({ status: "waiting", covered: false });
    expect((await read(h)).tasks.map((task) => task.label)).toEqual([JOB]);
    expect((await read(h)).run).toMatchObject({ status: "done", covered: true });
  });

  it("falls back when a session starts while its turns are read", async () => {
    const h = running();
    const original = h.store.sessionTurns.bind(h.store);
    let entered!: () => void;
    const enteredRead = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const releaseRead = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    h.store.sessionTurns = async (...args) => {
      if (first) {
        first = false;
        entered();
        await releaseRead;
      }
      return original(...args);
    };
    const pending = read(h);
    await enteredRead;
    await h.turns([[JOB, 10]]);
    await h.due();
    release();
    const found = await pending;
    expect(found.tasks.map((task) => task.label)).toEqual([JOB]);
    expect(found.run).toMatchObject({ status: "done", covered: true });
  });

  it("come with their seven steps, their scores, their places and the group as it is now", async () => {
    const h = running();
    await oneEach(h, ["ag1", "ag2", "ag3"]);

    const found = await read(h);
    expect(found).toMatchObject({ tools: ["claude"], run: { status: "done", reason: "", covered: true } });
    expect(Date.parse(found.started_at!)).not.toBeNaN();
    const [task] = found.tasks;
    expect(task!.steps.map((s) => [s.step, s.status])).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => [n, "passed"]));
    expect(task!.steps[3]!.scores).toEqual([1, 1]);
    expect(task!.steps[4]!.probabilities).toEqual([0.9, 0.9]);
    expect(task!.steps[6]).toMatchObject({ guide: 0.9, fit: 0.9, skill: 0.9 });
    expect(task!.model_calls).toBe(10);
    // One task holds the whole history, from its first item on.
    expect(task!.items).toEqual([[1, expect.any(Number)]]);
    expect(task!.items[0]![1]).toBeGreaterThan(10);
    expect(task!.group).toMatchObject({ sessions: 3, skill: "fix-build", skill_state: "checked", skill_by_name: false });
    // The ids of the tasks of other sessions stay on the server.
    expect(JSON.stringify(found).match(/skill-task-/g)).toHaveLength(1);

    await oneEach(h, ["ag4"]);
    expect((await read(h)).tasks[0]!.group!.sessions).toBe(4);
  });

  it("are those of the team that asks, numbered in the history of that team", async () => {
    const h = running();
    // The split joins tasks with alike names, so each question is clearly another job.
    await h.turns([["fix the failing build", 10, "team-1/a"], ["rename every customer column", 10, "team-2/b"], ["write release notes", 10, "team-1/a"]], "ag1");
    await h.due();

    const first = await read(h, "team-1");
    const second = await read(h, "team-2");
    expect(first.tasks.map((t) => t.label)).toEqual(["fix the failing build", "write release notes"]);
    expect(second.tasks.map((t) => t.label)).toEqual(["rename every customer column"]);
    expect(second.tasks[0]!.items[0]![0]).toBe(1);
    // The history of the first team goes on where its own turns go on: the other team leaves no gap.
    expect(first.tasks[1]!.items[0]![0]).toBe(first.tasks[0]!.items[0]![1] + 1);
    expect(JSON.stringify(first)).not.toContain("customer column");
    // A team with no turn in the session learns nothing, not even that a run exists.
    expect(await read(h, "team-3")).toMatchObject({ tools: [], run: null, tasks: [] });
  });

  it("say which provider a waiting step waits for", async () => {
    const model = scripted({ summary: () => { throw Object.assign(new Error("slow down at line 12"), { statusCode: 429 }); } });
    const h = running(model);
    await oneEach(h, ["ag1"]);

    const found = await read(h);
    expect(found.run).toMatchObject({ status: "waiting", reason: "provider_quota", provider: "openai", covered: true });
    expect(found.tasks[0]!.steps.at(-1)).toMatchObject({ step: 3, status: "waiting", reason: "provider_quota", provider: "openai" });
    expect(JSON.stringify(found)).not.toContain("line 12");
  });
});

describe("the session history routes", () => {
  it("answer as before while the feature is off", async () => {
    const h = running();
    await h.turns([[JOB, 10]], "ag1");
    const deps = await memory(h.l0Rows);
    const [row] = (await call("list", deps)).sessions;
    expect(row).not.toHaveProperty("task_count");
    expect(await call("get", deps, row)).not.toHaveProperty("skill_suggestions");
    expect(await call("get", { ...deps, getSkillReader: () => null }, row)).not.toHaveProperty("skill_suggestions");
  });

  it("find the tasks of a captured session by the ids of its history rows", async () => {
    const h = running();
    await oneEach(h, ["ag1"]);
    const deps = { ...(await memory(h.l0Rows)), getSkillReader: () => reader(h) };

    const { sessions } = await call("list", deps);
    expect(sessions).toMatchObject([{ session_id: "sess-ag1", user_id: USER.userId, task_count: 1 }]);
    const { skill_suggestions: found } = await call("get", deps, sessions[0]);
    expect(found.tools).toEqual(["claude"]);
    expect(found.tasks).toHaveLength(1);
  });

  it("keep the list when the tasks cannot be counted", async () => {
    const h = running();
    await h.turns([[JOB, 10]], "ag1");
    const warnings: string[] = [];
    const broken = { ...reader(h), store: { taskCount: () => { throw new Error("broken near the word secret"); } } as unknown as SkillSuggestionStore };
    const data = await call("list", { ...(await memory(h.l0Rows)), getSkillReader: () => broken, logger: { warn: (m: string) => void warnings.push(m) } });

    expect(data.sessions).toMatchObject([{ session_id: "sess-ag1" }]);
    expect(data.sessions[0]).not.toHaveProperty("task_count");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("secret");
  });

  it("keep the rest of the answer when the tasks cannot be read", async () => {
    const h = running();
    const warnings: string[] = [];
    const broken = { ...reader(h), store: { tasks: () => { throw new Error("broken near the word secret"); } } as unknown as SkillSuggestionStore };
    await h.turns([[JOB, 10]], "ag1");
    const deps = { ...(await memory(h.l0Rows)), getSkillReader: () => broken, logger: { warn: (m: string) => void warnings.push(m) } };
    const [row] = (await call("list", { ...deps, getSkillReader: () => null })).sessions;
    const data = await call("get", deps, row);

    expect(data).toMatchObject({ skill_suggestions_error: "read_failed", l1_records: [] });
    expect(data).not.toHaveProperty("skill_suggestions");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("secret");
  });
});
