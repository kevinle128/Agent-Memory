/** A turn gets its skill loads when it ended at or after the start of skill loads, also in a session that is older. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceCaptureService, type CaptureRow } from "./service.js";
import { DeviceCaptureStore, captureDbPath } from "./store.js";
import type { SkillLoad } from "./skill-loads.js";
import { httpRequest, httpResponse, sessionTurnsOfTeam } from "./test-support.js";

const T = Date.parse("2026-12-09T04:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-by-turn-"));
  dirs.push(dir);
  let store!: DeviceCaptureStore;
  let service!: DeviceCaptureService;
  const start = () => {
    store = new DeviceCaptureStore(captureDbPath(path.join(dir, "metadata.db")), { sessionsFile: true });
    store.init();
    store.enableSkillLoads(T);
    service = new DeviceCaptureService({
      store,
      sink: { upsert: async () => undefined, deleteIds: async () => undefined },
      resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
      afterL0: async () => undefined,
      now: () => T + 10_000,
      log: { info: () => undefined, warn: () => undefined },
    });
  };
  start();
  const restart = async () => {
    await service.stop();
    store.close();
    start();
  };
  let batches = 0;
  let seq = 0;
  /** Sends the rows as the next batch of the one stream; `mark` ends a turn at the last row. */
  const send = async (rows: CaptureRow[], mark?: { turn: string; session: string; endedAt: number }) => {
    const from = seq + 1;
    const numbered = rows.map((r, i) => ({ ...r, seq: from + i, agent: "ag", pid: null }));
    seq += rows.length;
    await service.ingest({ deviceId: "dev-a", userId: "user-a" }, {
      batch_id: `b${++batches}`, stream_id: "s1", from_seq: from, to_seq: seq, rows: numbered,
      turns: mark ? [{ turn_id: mark.turn, session_id: mark.session, tool: "claude", key: { agent: "ag", pid: null }, end_seq: seq, ended_at: mark.endedAt, injected: null }] : [],
    });
    await service.settle();
  };
  const sql = (query: string) => store.connection().prepare(query).all() as Record<string, unknown>[];
  const loadsOf = async (session: string) => (store.skillLoadsOfSession("user-a", "team-1", session, await sessionTurnsOfTeam(store, "user-a", "team-1", session))).map((l) => [l.turn.turnId, l.load.name]).sort();
  const turnOf = (turnId: string) => store.turnsOf("user-a", 1, 0, { turnId })[0]!;
  return { get store() { return store; }, restart, send, sql, loadsOf, turnOf };
}

/** The two exchanges of a Claude turn that reads the SKILL.md of `name` and answers; the last row is the answer. */
function readTurn(name: string): CaptureRow[] {
  const file = { file_path: `/home/u1/.claude/skills/${name}/SKILL.md` };
  const ask = { role: "user", content: [{ type: "text", text: `use ${name}` }] };
  const call = [{ type: "tool_use", id: `tu-${name}`, name: "Read", input: file }];
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: `tu-${name}`, content: "1\t# Text" }] };
  return [[[ask], call], [[ask, { role: "assistant", content: call }, result], [{ type: "text", text: "Done." }]]].flatMap(([messages, reply], i) => [
    { seq: 0, t: T, kind: "req" as const, ex: `${name}-${i}`, tool: "claude" as const, raw: httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 100, messages }).toString("base64") },
    { seq: 0, t: T, kind: "res" as const, ex: `${name}-${i}`, tool: "claude" as const, status: 200, raw: httpResponse(200, JSON.stringify({ content: reply }), { type: "application/json" }).toString("base64") },
  ]);
}

const LOAD: SkillLoad = { itemKey: "s1.0", callId: null, how: "read", name: "alpha", path: null, partial: false, edited: false, sha256: null, ts: T };

describe("skill loads by the end of their turn", () => {
  it("in an older session are stored for the turns that ended at or after the start, and for no turn before it", async () => {
    const h = setup();
    await h.send(readTurn("alpha"), { turn: "t1", session: "s", endedAt: T - 1 });
    await h.send(readTurn("beta"), { turn: "t2", session: "s", endedAt: T });
    await h.send(readTurn("gamma"), { turn: "t3", session: "s", endedAt: T + 1000 });
    expect(await h.loadsOf("s")).toEqual([["t2", "beta"], ["t3", "gamma"]]);
  });

  it("are not stored for a turn from before the start that a late reply builds again", async () => {
    const h = setup();
    const rows = readTurn("alpha");
    await h.send(rows.slice(0, 3), { turn: "t1", session: "s", endedAt: T - 1000 });
    const rev = h.turnOf("t1").rev;
    await h.send(rows.slice(3));
    expect(h.turnOf("t1").rev).toBeGreaterThan(rev);
    expect(h.store.itemsOf(h.turnOf("t1")).map((i) => i.type)).toContain("assistant_message");
    expect(await h.loadsOf("s")).toEqual([]);
  });

  it("go by the end of each turn when one write builds a turn and the turn before it", async () => {
    const h = setup();
    await h.send(readTurn("alpha"), { turn: "t1", session: "s", endedAt: T - 1000 });
    await h.send(readTurn("beta"), { turn: "t2", session: "s", endedAt: T + 1000 });
    await h.send(readTurn("gamma"), { turn: "t3", session: "s", endedAt: T + 2000 });
    const write = (turn: string, previous: string) =>
      h.store.setTimeline(h.turnOf(turn), [], { turn: h.turnOf(previous), items: [], loads: [{ ...LOAD, name: `of-${previous}` }] }, [{ ...LOAD, name: `of-${turn}` }]);
    expect(write("t2", "t1")).toBeUndefined();
    expect(await h.loadsOf("s")).toEqual([["t2", "of-t2"], ["t3", "gamma"]]);
    expect(write("t3", "t2")).toBeUndefined();
    expect(await h.loadsOf("s")).toEqual([["t2", "of-t2"], ["t3", "of-t3"]]);
  });

  it("go by the turn on a database that has the old list of sessions, which keeps its rows", async () => {
    const h = setup();
    // The list of sessions that began before the start, as an earlier Core made and filled it.
    h.store.connection().exec(`
      CREATE TABLE device_capture_skill_loads_old_sessions (user_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (user_id, session_id)) WITHOUT ROWID;
      CREATE TABLE device_capture_skill_loads_fill (id INTEGER PRIMARY KEY CHECK (id = 1), gen INTEGER NOT NULL, file TEXT NOT NULL, ended_at INTEGER NOT NULL, turn_row INTEGER NOT NULL, done INTEGER NOT NULL);
      CREATE TRIGGER device_capture_skill_loads_old_session AFTER INSERT ON device_capture_turns
        WHEN new.ended_at < (SELECT started_at FROM device_capture_skill_loads_start WHERE id = 1)
        BEGIN INSERT OR IGNORE INTO device_capture_skill_loads_old_sessions (user_id, session_id) VALUES (new.user_id, new.session_id); END;
      INSERT INTO device_capture_skill_loads_old_sessions (user_id, session_id) VALUES ('user-a', 's');
      INSERT INTO device_capture_skill_loads_fill (id, gen, file, ended_at, turn_row, done) VALUES (1, 1, 'main', 0, 0, 1);
    `);
    await h.restart();
    await h.send(readTurn("alpha"), { turn: "t1", session: "s", endedAt: T - 1000 });
    await h.send(readTurn("beta"), { turn: "t2", session: "s", endedAt: T + 1000 });
    await h.send(readTurn("gamma"), { turn: "t3", session: "other", endedAt: T - 1000 });
    expect(await h.loadsOf("s")).toEqual([["t2", "beta"]]);
    expect(h.sql("SELECT session_id FROM device_capture_skill_loads_old_sessions ORDER BY session_id").map((r) => r.session_id)).toEqual(["other", "s"]);
    expect(h.sql("SELECT gen, done FROM device_capture_skill_loads_fill")).toEqual([{ gen: 1, done: 1 }]);
    expect(h.sql("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'device_capture_skill_loads_old_session'")).toHaveLength(1);
  });

  it("need no list of sessions, so a new database gets none", () => {
    const h = setup();
    expect(h.sql("SELECT name FROM sqlite_master WHERE name LIKE 'device_capture_skill_loads%' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name)).toEqual([
      "device_capture_skill_loads",
      "device_capture_skill_loads_name",
      "device_capture_skill_loads_start",
    ]);
  });
});
