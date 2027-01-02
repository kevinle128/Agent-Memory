/** Skill loads through the capture service and its real SQLite store. */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceCaptureService, type CaptureRow, type CaptureTurnMark } from "./service.js";
import { DeviceCaptureStore, captureDbPath } from "./store.js";
import { httpRequest, httpResponse, oldSkillLoadsOfSession, sessionTurnsOfTeam, sse } from "./test-support.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A capture service on a new store; loads are on from `T0` unless `since` is null. The sessions file takes the writes
 * unless it is switched off, here or by a restart over the same folder.
 */
function setup(since: number | null = T0, sessionsFile = true, { loadTables = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-loads-"));
  dirs.push(dir);
  const logs: string[] = [];
  let store!: DeviceCaptureStore;
  let service!: DeviceCaptureService;
  const start = (on: boolean, from: number | null) => {
    store = new DeviceCaptureStore(captureDbPath(path.join(dir, "metadata.db")), { sessionsFile: on });
    // Without the hook the sessions file is as a Core without skill loads made it.
    if (!loadTables) store.sessionsSchema = undefined;
    store.init();
    if (from !== null) store.enableSkillLoads(from);
    service = new DeviceCaptureService({
      store,
      sink: { upsert: async () => undefined, deleteIds: async () => undefined },
      resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
      afterL0: async () => undefined,
      now: () => T0 + 10_000,
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    });
  };
  start(sessionsFile, since);
  const restart = (on: boolean, from: number | null = since) => {
    store.close();
    start(on, from);
  };
  /** The load tables that a capture file holds. */
  const loadTablesOf = (file: string) => {
    const db = new DatabaseSync(path.join(dir, file), { readOnly: true });
    try {
      return db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'device_capture_skill%' ORDER BY name").all().map((r) => String(r.name));
    } finally {
      db.close();
    }
  };
  const turnOf = (turnId: string) => store.turnsOf("user-a", 1, 0, { turnId })[0]!;
  let batches = 0;
  const ends = new Map<string, number>();
  /** One finished turn, sent as the next batch of its stream. */
  const send = async (o: { turn: string; agent: string; rows: CaptureRow[]; stream?: string; tool?: CaptureTurnMark["tool"]; endedAt?: number; session?: string }) => {
    const stream = o.stream ?? "s1";
    const from = (ends.get(stream) ?? 0) + 1;
    const rows = o.rows.map((r, i) => ({ ...r, seq: from + i, agent: o.agent, pid: null }));
    const end = from + rows.length - 1;
    ends.set(stream, end);
    await service.ingest({ deviceId: "dev-a", userId: "user-a" }, {
      batch_id: `b${++batches}`, stream_id: stream, from_seq: from, to_seq: end, rows,
      turns: [{ turn_id: o.turn, session_id: o.session ?? `sess-${o.agent}`, tool: o.tool ?? "claude", key: { agent: o.agent, pid: null }, end_seq: end, ended_at: o.endedAt ?? T0 + 1000, injected: null }],
    });
    await service.settle();
  };
  const loads = async (agent = "ag1") => {
    const session = `sess-${agent}`;
    return store.skillLoadsOfSession("user-a", "team-1", session, await sessionTurnsOfTeam(store, "user-a", "team-1", session));
  };
  const rebuild = async (turn: string) => {
    store.connection().prepare("UPDATE device_capture_turns SET timeline_done = 0 WHERE turn_id = ?").run(turn);
    await service.buildTimelines();
  };
  return {
    get store() { return store; },
    get service() { return service; },
    dir, logs, send, loads, rebuild, restart, loadTablesOf, turnOf,
  };
}

/** A Claude turn that reads the SKILL.md of `name` and answers. */
function readTurn(name: string, t = T0, tool = "claude" as const): CaptureRow[] {
  const file = { file_path: `/home/u1/.claude/skills/${name}/SKILL.md` };
  const ask = { role: "user", content: [{ type: "text", text: `use ${name}` }] };
  const call = [{ type: "tool_use", id: `tu-${name}`, name: "Read", input: file }];
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: `tu-${name}`, content: "1\t# Text" }] };
  return [[[ask], call], [[ask, { role: "assistant", content: call }, result], [{ type: "text", text: "Done." }]]].flatMap(([messages, reply], i) => [
    { seq: 0, t, kind: "req", ex: `${name}-${i}`, tool, raw: httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 100, messages }).toString("base64") },
    { seq: 0, t, kind: "res", ex: `${name}-${i}`, tool, status: 200, raw: httpResponse(200, JSON.stringify({ content: reply }), { type: "application/json" }).toString("base64") },
  ]);
}

const names = (loads: { load: { name: string } }[]) => loads.map((l) => l.load.name);

describe("stored skill loads", () => {
  it("are written with the turn, and read with the user, team, session and tool of the turn", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    const [stored] = await h.loads();
    expect(stored!.load).toMatchObject({ name: "alpha", how: "read", partial: false, edited: false, callId: "tu-alpha" });
    expect(stored!.turn).toMatchObject({ deviceId: "dev-a", streamId: "s1", turnId: "t1", userId: "user-a", teamId: "team-1", sessionId: "sess-ag1", tool: "claude" });
    expect(h.store.itemsOf(stored!.turn).map((i) => i.id)).toContain(stored!.load.itemKey);
  });

  it("are not written while the setting is off", async () => {
    const h = setup(null);
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    expect(await h.loads()).toEqual([]);
    expect(h.store.skillLoadsStartedAt()).toBeNull();
  });

  it("keep the start time of the first switch-on", () => {
    const h = setup();
    h.store.enableSkillLoads(T0 + 5000);
    expect(h.store.skillLoadsStartedAt()).toBe(T0);
  });

  it("are not written for a turn that ended before the start, also when it is built again", async () => {
    const h = setup(T0 + 2000);
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha"), endedAt: T0 + 1000 });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta"), endedAt: T0 + 3000 });
    await h.send({ turn: "t3", agent: "ag2", rows: readTurn("gamma"), endedAt: T0 + 3000 });
    await h.rebuild("t1");
    expect(names(await h.loads("ag1"))).toEqual(["beta"]);
    expect(names(await h.loads("ag2"))).toEqual(["gamma"]);
  });

  it("of a turn that is built again replace the earlier ones", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.rebuild("t1");
    await h.rebuild("t1");
    expect(names(await h.loads())).toEqual(["alpha"]);
  });

  it("that cannot be written leave the timeline written and log why", async () => {
    const h = setup();
    h.store.connection().exec("CREATE TRIGGER no_loads BEFORE INSERT ON device_capture_skill_loads BEGIN SELECT RAISE(ABORT, 'no room for loads'); END");
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    const turn = h.store.turnsOf("user-a", 1, 0)[0]!;
    expect(h.store.itemsOf(turn).map((i) => i.type)).toEqual(["user_message", "tool_call", "assistant_message"]);
    expect(h.store.headTurns("timeline", 10)).toEqual([]);
    expect(await h.loads()).toEqual([]);
    expect(h.logs.join("\n")).toContain("skill loads of a turn were not stored");
    expect(h.logs.join("\n")).toContain("no room for loads");
  });

  it("go with their turn when it is removed", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    h.store.deleteTurn(h.store.turnsOf("user-a", 1, 0, { turnId: "t1" })[0]!);
    expect(names(await h.loads())).toEqual(["beta"]);
  });

  it("are not written for a turn that was removed while its timeline was built", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    const [first, second] = ["t1", "t2"].map((turnId) => h.store.turnsOf("user-a", 1, 0, { turnId })[0]!);
    const { load } = (await h.loads())[0]!;
    h.store.deleteTurn(first!);
    const stored = () => h.store.connection().prepare("SELECT turn_id, skill_name FROM device_capture_skill_loads ORDER BY turn_id").all().map((r) => `${r.turn_id}:${r.skill_name}`);
    expect(h.store.setTimeline(first!, [], undefined, [load])).toBeUndefined();
    expect(h.store.setTimeline(second!, [], { turn: first!, items: [], loads: [load] }, [load])).toBeUndefined();
    expect(stored()).toEqual(["t2:alpha"]);
  });

  it("of two streams with the same agent, turn id and item key stay two, and the session shows both", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha"), stream: "s2" });
    const stored = await h.loads();
    expect(stored.map((l) => [l.turn.streamId, l.turn.turnId])).toEqual([["s1", "t1"], ["s2", "t1"]]);
    expect(stored[0]!.load.itemKey).toBe(stored[1]!.load.itemKey);
  });

  it("of one agent with two turns, and of the same text in two agents, are each counted once", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    await h.send({ turn: "t3", agent: "ag2", rows: readTurn("alpha") });
    expect(names(await h.loads("ag1"))).toEqual(["alpha", "beta"]);
    expect(names(await h.loads("ag2"))).toEqual(["alpha"]);
  });

  it("of an agy read whose result comes with the next turn are added to the turn that made the call", async () => {
    const h = setup();
    const human = (text: string) => ({ role: "user", parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] });
    const call = { functionCall: { name: "read_file", args: { Path: "/home/u1/.gemini/skills/alpha/SKILL.md" } } };
    const answered = { functionResponse: { name: "read_file", response: { output: "Showing lines 1-1 of 1\n1: # Text" } } };
    const exchange = (ex: string, contents: unknown[], parts: unknown[]): CaptureRow[] => [
      { seq: 0, t: T0, kind: "req", ex, tool: "agy", raw: httpRequest("/v1internal:streamGenerateContent?alt=sse", null, { "content-encoding": "gzip" }, gzipSync(Buffer.from(JSON.stringify({ request: { contents } })))).toString("base64") },
      { seq: 0, t: T0, kind: "res", ex, tool: "agy", raw: httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts } }] } })).toString("base64") },
    ];
    await h.send({ turn: "t1", agent: "ag1", tool: "agy", rows: exchange("a", [human("read it")], [call]) });
    expect(await h.loads()).toEqual([]);
    await h.send({ turn: "t2", agent: "ag1", tool: "agy", rows: exchange("b", [human("read it"), { role: "model", parts: [call] }, { role: "user", parts: [answered] }, human("thanks")], [{ text: "ok" }]) });
    expect((await h.loads()).map((l) => [l.turn.turnId, l.load.name])).toEqual([["t1", "alpha"]]);
  });

  it("of an agy read are added from all rows when a request of the next turn arrives while that turn is built", async () => {
    const h = setup();
    const q = (text: string) => ({ role: "user", parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] });
    const call = { functionCall: { name: "read_file", args: { Path: "/home/u1/.gemini/skills/alpha/SKILL.md" } } };
    const answered = (response: Record<string, unknown>) => [{ role: "model", parts: [call] }, { role: "user", parts: [{ functionResponse: { name: "read_file", response } }] }];
    const output = "Showing lines 1-1 of 1\n1: # Text";
    // The same call is run again, so only a request that ends with the first result gives the result of the turn before.
    const first = [q("read it"), ...answered({ output }), q("go on")];
    const again = [...first, ...answered({ error: "no such file" })];
    const exchange = (seq: number, ex: string, contents: unknown[], parts: unknown[]): CaptureRow[] => [
      { seq, t: T0, kind: "req", ex, tool: "agy", agent: "ag1", pid: null, raw: httpRequest("/v1internal:streamGenerateContent", null, { "content-encoding": "zstd" }, zstdCompressSync(JSON.stringify({ request: { contents } }))).toString("base64") },
      { seq: seq + 1, t: T0, kind: "res", ex, tool: "agy", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts } }] } })).toString("base64") },
    ];
    await h.send({ turn: "t1", agent: "ag1", tool: "agy", rows: exchange(0, "a1", [q("read it")], [call]) });

    const late = exchange(3, "a2", first, [call]);
    let stored = 0;
    const read = h.store.itemsOf.bind(h.store);
    // The rows arrive at the first pause of the build of the second turn, after the items of the first turn were read.
    vi.spyOn(h.store, "itemsOf").mockImplementationOnce((t) => {
      setImmediate(() => (stored = h.store.insertBatch({ deviceId: "dev-a", userId: "user-a", streamId: "s1", batchId: "late", fromSeq: 3, toSeq: 4, rows: late, bodies: late.map((r) => gzipSync(JSON.stringify(r))), marks: [], now: T0 }).stored));
      return read(t);
    });
    const gap: CaptureRow = { seq: 3, t: T0, kind: "gap", gap_to: 4, reason: "not_in_queue" };
    await h.service.ingest({ deviceId: "dev-a", userId: "user-a" }, {
      batch_id: "second", stream_id: "s1", from_seq: 3, to_seq: 8, rows: [gap, ...exchange(5, "a3", again, [{ text: "ok" }]), ...exchange(7, "a4", again, [{ text: "ok" }])],
      turns: [{ turn_id: "t2", session_id: "sess-ag1", tool: "agy", key: { agent: "ag1", pid: null }, end_seq: 8, ended_at: T0 + 1000, injected: null }],
    });
    await h.service.settle();
    await h.service.buildTimelines();

    expect(stored).toBe(2);
    expect({ call: h.store.itemsOf(h.turnOf("t1")).find((i) => i.type === "tool_call"), loads: (await h.loads()).map((l) => [l.turn.turnId, l.load.name]) })
      .toMatchObject({ call: { status: "ok", result: output }, loads: [["t1", "alpha"]] });
  });

  it("are written without a read of another turn, and are looked up by their indexes", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    const db = h.store.connection();
    const inWrite: string[] = [];
    let open = false;
    const exec = db.exec.bind(db);
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql.startsWith("BEGIN")) open = true;
      if (sql === "COMMIT") open = false;
      return exec(sql);
    });
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (open) inWrite.push(sql);
      return prepare(sql);
    });
    await h.rebuild("t1");
    vi.restoreAllMocks();
    expect(inWrite.some((sql) => sql.includes("device_capture_skill_loads"))).toBe(true);
    // The only read of the turns is the check, by primary key, that the written turn is still there.
    expect(inWrite.filter((sql) => /SELECT[\s\S]*device_capture_turns/.test(sql))).toEqual(["SELECT 1 FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND turn_id = ?"]);

    const planOf = (read: () => unknown) => {
      const sql: string[] = [];
      vi.spyOn(db, "prepare").mockImplementation((s) => (sql.push(s), prepare(s)));
      read();
      vi.restoreAllMocks();
      // The statement of the read itself is the last one prepared.
      const last = sql.at(-1)!;
      return (prepare(`EXPLAIN QUERY PLAN ${last}`).all(...Array(last.split("?").length - 1).fill("x")) as { detail: string }[]).map((r) => r.detail).join("\n");
    };
    expect(planOf(() => h.store.skillLoadsByName("team-1", "alpha"))).toContain("USING INDEX device_capture_skill_loads_name");
  });

  it("are not written, and no load table is made, while the sessions file is off", async () => {
    const h = setup(T0, false);
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    expect(await h.loads()).toEqual([]);
    expect(h.store.skillLoadsByName("team-1", "alpha")).toEqual([]);
    expect(h.store.skillLoadsStartedAt()).toBeNull();
    expect(h.loadTablesOf("metadata.history.db")).toEqual([]);
    expect(existsSync(path.join(h.dir, "sessions.db"))).toBe(false);
    h.store.deleteTurn(h.turnOf("t1"));
    expect(h.store.turnsOf("user-a", 10, 0)).toEqual([]);
  });

  it("are still read from the sessions file, and none is added, after the switch is turned off", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    h.restart(false);
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    expect(names(await h.loads())).toEqual(["alpha"]);
    expect(names(h.store.skillLoadsByName("team-1", "alpha"))).toEqual(["alpha"]);
    expect(h.store.skillLoadsByName("team-1", "beta")).toEqual([]);
    expect(h.store.skillLoadsStartedAt()).toBe(T0);
    expect(h.loadTablesOf("metadata.history.db")).toEqual([]);
    // The loads are in a file that is read only now; a removal does not try to write it.
    expect(() => h.store.deleteTurn(h.turnOf("t1"))).not.toThrow();
  });

  it("give nothing, and no error, when the sessions file has no load tables", async () => {
    const h = setup(null, true, { loadTables: false });
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    h.restart(false);
    expect(await h.loads()).toEqual([]);
    expect(h.store.skillLoadsByName("team-1", "alpha")).toEqual([]);
    expect(h.store.skillLoadsStartedAt()).toBeNull();
  });

  it("are joined with the newest copy of their turn, in whichever file it is", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    h.restart(false);
    const turn = h.turnOf("t1");
    await h.store.prepareMoves([turn]);
    // Moves the turn into the history file, which now takes the writes, with a higher rev and another team.
    h.store.setTaskAndTeam(turn, null, "team-2");
    expect(await h.loads()).toEqual([]);
    expect(h.store.skillLoadsByName("team-1", "alpha")).toEqual([]);
    expect(names(h.store.skillLoadsOfSession("user-a", "team-2", "sess-ag1", await sessionTurnsOfTeam(h.store, "user-a", "team-2", "sess-ag1")))).toEqual(["alpha"]);
    expect(names(h.store.skillLoadsByName("team-2", "alpha"))).toEqual(["alpha"]);
  });

  it("of a turn and the turn before it are written after both move into the sessions file", async () => {
    const h = setup(T0, false);
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    h.restart(true);
    const [first, second] = ["t1", "t2"].map(h.turnOf);
    await h.store.prepareMoves([first!, second!]);
    const load = { itemKey: "s1.0", callId: null, how: "read", name: "alpha", path: null, partial: false, edited: false, sha256: null, ts: T0 } as const;
    expect(h.store.setTimeline(second!, [], { turn: first!, items: [], loads: [load] }, [{ ...load, name: "beta", ts: T0 + 1 }])).toBeUndefined();
    expect((await h.loads()).map((l) => [l.turn.turnId, l.load.name])).toEqual([["t1", "alpha"], ["t2", "beta"]]);
  });

  it("are written only for the turns after the start of a session that began in the other capture file", async () => {
    const h = setup(null, false);
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha"), endedAt: T0 + 1000 });
    h.restart(true, T0 + 2000);
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta"), endedAt: T0 + 3000 });
    await h.send({ turn: "t3", agent: "ag2", rows: readTurn("gamma"), endedAt: T0 + 3000 });
    expect(names(await h.loads("ag1"))).toEqual(["beta"]);
    expect(names(await h.loads("ag2"))).toEqual(["gamma"]);
  });

  it("are looked up by the key of their turn in both capture files", () => {
    const h = setup(T0, false);
    h.restart(true);
    const db = h.store.connection();
    const prepare = db.prepare.bind(db);
    const sql: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((s) => (sql.push(s), prepare(s)));
    h.store.skillLoadsByName("team-1", "alpha");
    vi.restoreAllMocks();
    const plan = (prepare(`EXPLAIN QUERY PLAN ${sql.at(-1)!}`).all(...Array(sql.at(-1)!.split("?").length - 1).fill("x")) as { detail: string }[]).map((r) => r.detail).join("\n");
    expect(plan.match(/SEARCH t USING INDEX sqlite_autoindex_device_capture_turns_1 \(device_id=\? AND stream_id=\? AND turn_id=\?\)/g)).toHaveLength(2);
    expect(plan).toContain("USING INDEX device_capture_skill_loads_name");
    expect(plan).not.toContain("SCAN t");
  });

  it("matches the earlier session query when every session turn is known", async () => {
    const h = setup();
    const first = `sess-equal:${T0}:00000001`;
    const second = `sess-equal:${T0}:00000002`;
    await h.send({ turn: first, agent: "ag1", stream: "s1", session: "sess-equal", rows: readTurn("alpha") });
    await h.send({ turn: second, agent: "ag1", stream: "s1", session: "sess-equal", rows: readTurn("beta") });
    await h.send({ turn: `sess-equal:${T0}:00000003`, agent: "ag1", stream: "s1", session: "sess-equal", rows: readTurn("gamma") });
    await h.send({ turn: `sess-equal:${T0}:00000004`, agent: "ag1", stream: "s1", session: "sess-equal", rows: readTurn("delta") });
    await h.send({ turn: `sess-other:${T0}:00000001`, agent: "ag1", stream: "s1", session: "sess-other", rows: readTurn("epsilon") });
    let db = h.store.connection();
    db.prepare("UPDATE main.device_capture_turns SET user_id = 'user-b' WHERE turn_id = ?").run(`sess-equal:${T0}:00000003`);
    h.store.setTaskAndTeam(h.turnOf(`sess-equal:${T0}:00000004`), null, "team-2");
    h.restart(false);
    await h.store.prepareMoves([h.turnOf(first), h.turnOf(second)]);
    h.restart(true);
    await h.store.prepareMoves([h.turnOf(second)]);
    h.store.setTaskAndTeam(h.turnOf(second), null, "team-1");
    const old = oldSkillLoadsOfSession(h.store, "user-a", "team-1", "sess-equal").map(({ turn, load }) => ({
      device_id: turn.deviceId, stream_id: turn.streamId, turn_id: turn.turnId, item_key: load.itemKey, call_id: load.callId, loaded_at: load.ts,
    }));
    expect(old).toHaveLength(2);
    const got = h.store.skillLoadsOfSession("user-a", "team-1", "sess-equal", [
      { deviceId: "dev-a", streamId: "s1", turnId: first },
      { deviceId: "dev-a", streamId: "s1", turnId: second },
    ]).map(({ turn, load }) => ({
      device_id: turn.deviceId, stream_id: turn.streamId, turn_id: turn.turnId, item_key: load.itemKey, call_id: load.callId, loaded_at: load.ts,
    }));
    expect(got).toEqual(old);
  });

  it("reads each known turn once, including stream ranges and an unknown-form id", async () => {
    const h = setup();
    const longA = `${"a".repeat(70)}A`;
    const longB = `${"a".repeat(70)}B`;
    const prefix = `${"a".repeat(70)}:`;
    await h.send({ turn: `${prefix}abc`, agent: "ag1", session: longA, rows: readTurn("alpha") });
    await h.send({ turn: `${prefix}2:bbbbbbbb`, agent: "ag1", session: longA, rows: readTurn("delta") });
    await h.send({ turn: `${prefix}3:cccccccc`, agent: "ag1", session: longB, rows: readTurn("beta") });
    await h.send({ turn: "unusual-turn-id", agent: "ag1", session: longA, rows: readTurn("gamma") });
    const known = await sessionTurnsOfTeam(h.store, "user-a", "team-1", longA);
    const loads = h.store.skillLoadsOfSession("user-a", "team-1", longA, [known[0]!, known[0]!, known.at(-1)!]);
    expect(loads.map((l) => l.load.name).sort()).toEqual(["alpha", "delta", "gamma"]);
    expect(h.store.skillLoadsOfSession("user-a", "team-1", longA, [])).toEqual([]);
  });

  it("uses the load and turn primary keys for known ranges", async () => {
    const h = setup();
    await h.send({ turn: "sess-ag1:1:aaaaaaaa", agent: "ag1", rows: readTurn("alpha") });
    h.restart(false);
    h.restart(true);
    const db = h.store.connection();
    const prepare = db.prepare.bind(db);
    const sql: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((s) => (sql.push(s), prepare(s)));
    h.store.skillLoadsOfSession("user-a", "team-1", "sess-ag1", [{ deviceId: "dev-a", streamId: "s1", turnId: "sess-ag1:1:aaaaaaaa" }]);
    vi.restoreAllMocks();
    const statement = sql.at(-1)!;
    const plan = (prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...Array(statement.split("?").length - 1).fill("x")) as { detail: string }[]).map((r) => r.detail).join("\n");
    expect(plan).not.toMatch(/SCAN (t|l)/);
    expect(plan).toMatch(/SEARCH l USING (COVERING )?INDEX sqlite_autoindex_device_capture_skill_loads_1/);
    expect(plan.match(/SEARCH t USING (COVERING )?INDEX sqlite_autoindex_device_capture_turns_1/g)).toHaveLength(2);
  });
});
