/** Skill loads through the capture service and its real SQLite store. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceCaptureService, type CaptureRow, type CaptureTurnMark } from "./service.js";
import { DeviceCaptureStore, captureDbPath } from "./store.js";
import { httpRequest, httpResponse, sse } from "./test-support.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A capture service on a new store; loads are on from `T0` unless `since` is null. */
function setup(since: number | null = T0) {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-loads-"));
  dirs.push(dir);
  const store = new DeviceCaptureStore(captureDbPath(path.join(dir, "metadata.db")));
  store.init();
  if (since !== null) store.enableSkillLoads(since);
  const logs: string[] = [];
  const service = new DeviceCaptureService({
    store,
    sink: { upsert: async () => undefined, deleteIds: async () => undefined },
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    afterL0: async () => undefined,
    now: () => T0 + 10_000,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  let batches = 0;
  const ends = new Map<string, number>();
  /** One finished turn, sent as the next batch of its stream. */
  const send = async (o: { turn: string; agent: string; rows: CaptureRow[]; stream?: string; tool?: CaptureTurnMark["tool"]; endedAt?: number }) => {
    const stream = o.stream ?? "s1";
    const from = (ends.get(stream) ?? 0) + 1;
    const rows = o.rows.map((r, i) => ({ ...r, seq: from + i, agent: o.agent, pid: null }));
    const end = from + rows.length - 1;
    ends.set(stream, end);
    await service.ingest({ deviceId: "dev-a", userId: "user-a" }, {
      batch_id: `b${++batches}`, stream_id: stream, from_seq: from, to_seq: end, rows,
      turns: [{ turn_id: o.turn, session_id: `sess-${o.agent}`, tool: o.tool ?? "claude", key: { agent: o.agent, pid: null }, end_seq: end, ended_at: o.endedAt ?? T0 + 1000, injected: null }],
    });
    await service.settle();
  };
  const loads = (agent = "ag1") => store.skillLoadsOfSession("user-a", "team-1", `sess-${agent}`);
  const rebuild = async (turn: string) => {
    store.connection().prepare("UPDATE device_capture_turns SET timeline_done = 0 WHERE turn_id = ?").run(turn);
    await service.buildTimelines();
  };
  return { service, store, logs, send, loads, rebuild };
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
    const [stored] = h.loads();
    expect(stored!.load).toMatchObject({ name: "alpha", how: "read", partial: false, edited: false, callId: "tu-alpha" });
    expect(stored!.turn).toMatchObject({ deviceId: "dev-a", streamId: "s1", turnId: "t1", userId: "user-a", teamId: "team-1", sessionId: "sess-ag1", tool: "claude" });
    expect(h.store.itemsOf(stored!.turn).map((i) => i.id)).toContain(stored!.load.itemKey);
  });

  it("are not written while the setting is off", async () => {
    const h = setup(null);
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    expect(h.loads()).toEqual([]);
    expect(h.store.skillLoadsStartedAt()).toBeNull();
  });

  it("keep the start time of the first switch-on", () => {
    const h = setup();
    h.store.enableSkillLoads(T0 + 5000);
    expect(h.store.skillLoadsStartedAt()).toBe(T0);
  });

  it("are not written for a session that began before the start, also when a turn of it is built again", async () => {
    const h = setup(T0 + 2000);
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha"), endedAt: T0 + 1000 });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta"), endedAt: T0 + 3000 });
    await h.send({ turn: "t3", agent: "ag2", rows: readTurn("gamma"), endedAt: T0 + 3000 });
    await h.rebuild("t2");
    expect(h.loads("ag1")).toEqual([]);
    expect(names(h.loads("ag2"))).toEqual(["gamma"]);
  });

  it("of a turn that is built again replace the earlier ones", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.rebuild("t1");
    await h.rebuild("t1");
    expect(names(h.loads())).toEqual(["alpha"]);
  });

  it("that cannot be written leave the timeline written and log why", async () => {
    const h = setup();
    h.store.connection().exec("CREATE TRIGGER no_loads BEFORE INSERT ON device_capture_skill_loads BEGIN SELECT RAISE(ABORT, 'no room for loads'); END");
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    const turn = h.store.turnsOf("user-a", 1, 0)[0]!;
    expect(h.store.itemsOf(turn).map((i) => i.type)).toEqual(["user_message", "tool_call", "assistant_message"]);
    expect(h.store.headTurns("timeline", 10)).toEqual([]);
    expect(h.loads()).toEqual([]);
    expect(h.logs.join("\n")).toContain("skill loads of a turn were not stored");
    expect(h.logs.join("\n")).toContain("no room for loads");
  });

  it("go with their turn when it is removed", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    h.store.deleteTurn(h.store.turnsOf("user-a", 1, 0, { turnId: "t1" })[0]!);
    expect(names(h.loads())).toEqual(["beta"]);
  });

  it("are not written for a turn that was removed while its timeline was built", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    const [first, second] = ["t1", "t2"].map((turnId) => h.store.turnsOf("user-a", 1, 0, { turnId })[0]!);
    const { load } = h.loads()[0]!;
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
    const stored = h.loads();
    expect(stored.map((l) => [l.turn.streamId, l.turn.turnId])).toEqual([["s1", "t1"], ["s2", "t1"]]);
    expect(stored[0]!.load.itemKey).toBe(stored[1]!.load.itemKey);
  });

  it("of one agent with two turns, and of the same text in two agents, are each counted once", async () => {
    const h = setup();
    await h.send({ turn: "t1", agent: "ag1", rows: readTurn("alpha") });
    await h.send({ turn: "t2", agent: "ag1", rows: readTurn("beta") });
    await h.send({ turn: "t3", agent: "ag2", rows: readTurn("alpha") });
    expect(names(h.loads("ag1"))).toEqual(["alpha", "beta"]);
    expect(names(h.loads("ag2"))).toEqual(["alpha"]);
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
    expect(h.loads()).toEqual([]);
    await h.send({ turn: "t2", agent: "ag1", tool: "agy", rows: exchange("b", [human("read it"), { role: "model", parts: [call] }, { role: "user", parts: [answered] }, human("thanks")], [{ text: "ok" }]) });
    expect(h.loads().map((l) => [l.turn.turnId, l.load.name])).toEqual([["t1", "alpha"]]);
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
      return (prepare(`EXPLAIN QUERY PLAN ${sql[0]}`).all(...Array(sql[0]!.split("?").length - 1).fill("x")) as { detail: string }[]).map((r) => r.detail).join("\n");
    };
    expect(planOf(() => h.store.skillLoadsByName("team-1", "alpha"))).toContain("USING INDEX device_capture_skill_loads_name");
    expect(planOf(() => h.store.skillLoadsOfSession("user-a", "team-1", "sess-ag1"))).toMatch(/USING INDEX device_capture_turns_user_team \(user_id=\? AND team_id=\?/);
    expect(planOf(() => h.store.firstSessionTurnEnd("user-a", "sess-ag1", T0))).toContain("device_capture_turns_user_ended (user_id=? AND ended_at<?)");
  });
});
