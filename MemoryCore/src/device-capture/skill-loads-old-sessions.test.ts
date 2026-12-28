/** Which sessions began before skill loads were first on: they get no load, and finding them out does not walk the turns. */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceCaptureService, type CaptureRow } from "./service.js";
import { DeviceCaptureStore, captureDbPath } from "./store.js";
import type { SkillLoad } from "./skill-loads.js";
import { httpRequest, httpResponse } from "./test-support.js";

const T = Date.parse("2026-12-09T04:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Turn {
  turn: string;
  session: string;
  endedAt: number;
  user?: string;
  device?: string;
  stream?: string;
  agent?: string | null;
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-old-sessions-"));
  dirs.push(dir);
  const logs: string[] = [];
  let store!: DeviceCaptureStore;
  let service!: DeviceCaptureService;
  /** A start of Core: `loadsFrom` is the clock at which skill loads are turned on, or null while the setting is off. */
  const start = (sessionsFile: boolean, loadsFrom: number | null) => {
    store = new DeviceCaptureStore(captureDbPath(path.join(dir, "metadata.db")), { sessionsFile });
    store.init();
    if (loadsFrom !== null) store.enableSkillLoads(loadsFrom);
    service = new DeviceCaptureService({
      store,
      sink: { upsert: async () => undefined, deleteIds: async () => undefined },
      resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
      afterL0: async () => undefined,
      now: () => T + 10_000,
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    });
  };
  const restart = async (sessionsFile: boolean, loadsFrom: number | null) => {
    await service.stop();
    store.close();
    start(sessionsFile, loadsFrom);
  };
  /** A finished turn, stored as it is in the file that takes the writes. */
  const add = (t: Turn) =>
    store.connection()
      .prepare(
        `INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, end_seq, ended_at, complete, timeline_done, l0_done, langfuse_done, team_id, resolved)
         VALUES (?, ?, ?, ?, ?, 'claude', ?, 1, ?, 1, 1, 1, 1, 'team-1', 1)`,
      )
      .run(t.device ?? "dev-a", t.stream ?? "s1", t.turn, t.user ?? "user-a", t.session, t.agent === undefined ? "ag" : t.agent, t.endedAt);
  const addMany = (count: number, endedAt: (i: number) => number) => {
    const db = store.connection();
    db.exec("BEGIN");
    for (let i = 0; i < count; i++) add({ turn: `bulk-${i}`, session: `bulk-sess-${i}`, endedAt: endedAt(i) });
    db.exec("COMMIT");
  };
  const turnOf = (turnId: string, user = "user-a") => store.turnsOf(user, 1, 0, { turnId })[0]!;
  const load: SkillLoad = { itemKey: "s1.0", callId: null, how: "read", name: "alpha", path: null, partial: false, edited: false, sha256: null, ts: T };
  /** Stores a load for the turn, as the timeline step does, and says whether the store kept it. */
  const keepsLoad = async (turnId: string, user = "user-a") => {
    const turn = turnOf(turnId, user);
    await store.skillLoadsLookupReady();
    await store.prepareMoves([turn]);
    store.setTimeline(turn, [], undefined, [load]);
    return store.skillLoadsOfSession(user, "team-1", turn.sessionId).length > 0;
  };
  let batches = 0;
  const ends = new Map<string, number>();
  /** One finished turn that reads a skill, sent by a device as the next batch of its stream; the timeline is not waited for. */
  const ingest = async (o: { turn: string; session: string; endedAt: number }) => {
    const stream = "s-dev";
    const from = (ends.get(stream) ?? 0) + 1;
    const file = { file_path: "/home/u1/.claude/skills/alpha/SKILL.md" };
    const ask = { role: "user", content: [{ type: "text", text: `use alpha ${o.turn}` }] };
    const call = [{ type: "tool_use", id: `tu-${o.turn}`, name: "Read", input: file }];
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: `tu-${o.turn}`, content: "1\t# Text" }] };
    const rows: CaptureRow[] = [[[ask], call], [[ask, { role: "assistant", content: call }, result], [{ type: "text", text: "Done." }]]]
      .flatMap(([messages, reply], i) => [
        { seq: 0, t: T, kind: "req" as const, ex: `${o.turn}-${i}`, tool: "claude" as const, raw: httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 100, messages }).toString("base64") },
        { seq: 0, t: T, kind: "res" as const, ex: `${o.turn}-${i}`, tool: "claude" as const, status: 200, raw: httpResponse(200, JSON.stringify({ content: reply }), { type: "application/json" }).toString("base64") },
      ])
      .map((r, i) => ({ ...r, seq: from + i, agent: "ag", pid: null }));
    const end = from + rows.length - 1;
    ends.set(stream, end);
    await service.ingest({ deviceId: "dev-a", userId: "user-a" }, {
      batch_id: `b${++batches}`, stream_id: stream, from_seq: from, to_seq: end, rows,
      turns: [{ turn_id: o.turn, session_id: o.session, tool: "claude", key: { agent: "ag", pid: null }, end_seq: end, ended_at: o.endedAt, injected: null }],
    });
  };
  const loadsOf = (session: string) => store.skillLoadsOfSession("user-a", "team-1", session).map((l) => l.turn.turnId);
  const history = () => createHash("sha256").update(readFileSync(path.join(dir, "metadata.history.db"))).digest("hex");
  return {
    get store() { return store; },
    get service() { return service; },
    logs, start, restart, add, addMany, keepsLoad, ingest, loadsOf, history, turnOf,
  };
}

/** Each step of the fill takes one turn, because the clock is past its time at once. */
const oneTurnPerStep = () => {
  let now = 0;
  return vi.spyOn(performance, "now").mockImplementation(() => (now += 1000));
};
/** Waits until the fill has taken this many turns, and checks that it is not done with `of` turns. */
const reached = async (store: DeviceCaptureStore, turns: number, of: number) => {
  const taken = () => Number(store.connection().prepare("SELECT COUNT(*) AS n FROM device_capture_skill_loads_old_sessions").get()!.n);
  while (taken() < turns) await new Promise<void>((r) => setTimeout(r, 1));
  expect(taken()).toBeLessThan(of);
};

describe("sessions that began before skill loads were first on", () => {
  it("are the ones whose first turn ended before the start, over both capture files, devices, streams and users", async () => {
    const h = setup();
    h.start(false, null);
    h.add({ turn: "h1", session: "old-in-history", endedAt: T - 5000, agent: null });
    h.add({ turn: "h2", session: "new-in-history", endedAt: T + 1 });
    h.add({ turn: "h3", session: "shared", endedAt: T - 4000 });
    h.add({ turn: "h4", session: "old-elsewhere", endedAt: T - 3000, device: "dev-b", stream: "s9" });
    await h.restart(true, null);
    h.add({ turn: "m1", session: "old-in-history", endedAt: T + 5000, device: "dev-b", stream: "s2" });
    h.add({ turn: "m2", session: "old-in-sessions", endedAt: T - 1, agent: null });
    h.add({ turn: "m3", session: "starts-at-the-start", endedAt: T });
    h.add({ turn: "m4", session: "shared", endedAt: T + 1000, user: "user-b" });
    h.add({ turn: "m5", session: "old-elsewhere", endedAt: T + 1000 });
    h.add({ turn: "m6", session: "new-in-sessions", endedAt: T + 1000, stream: "s3" });
    await h.restart(true, T);

    const cases: [string, string, string][] = [
      ["h1", "user-a", "old-in-history"], ["m1", "user-a", "old-in-history"], ["h2", "user-a", "new-in-history"], ["h3", "user-a", "shared"],
      ["m2", "user-a", "old-in-sessions"], ["m3", "user-a", "starts-at-the-start"], ["m4", "user-b", "shared"], ["m5", "user-a", "old-elsewhere"],
      ["m6", "user-a", "new-in-sessions"],
    ];
    const kept: Record<string, boolean> = {};
    const expected: Record<string, boolean> = {};
    for (const [turn, user, session] of cases) {
      kept[turn] = await h.keepsLoad(turn, user);
      expected[turn] = h.store.firstSessionTurnEnd(user, session, T) === null;
    }
    expect(kept).toEqual(expected);
    expect(Object.values(expected).filter(Boolean)).toHaveLength(4);
  });

  it("are found without a walk of the turns once the start of Core has prepared them", async () => {
    const h = setup();
    h.start(true, null);
    h.add({ turn: "t0", session: "old", endedAt: T - 1000 });
    await h.restart(true, T);
    await h.store.skillLoadsLookupReady();
    const walk = vi.spyOn(h.store, "firstSessionTurnEnd");
    await h.ingest({ turn: "t1", session: "old", endedAt: T + 1000 });
    await h.ingest({ turn: "t2", session: "new", endedAt: T + 1000 });
    await h.service.settle();
    expect(walk).not.toHaveBeenCalled();
    expect(h.loadsOf("old")).toEqual([]);
    expect(h.loadsOf("new")).toEqual(["t2"]);
  });

  it("are not waited for by the start of Core, and a turn with loads waits for them", async () => {
    const h = setup();
    h.start(true, null);
    h.addMany(100, (i) => T - 100 + i);
    await h.service.stop();
    h.store.close();
    oneTurnPerStep();
    h.start(true, T);
    let ready = false;
    const done = h.store.skillLoadsLookupReady().then(() => (ready = true));
    await h.ingest({ turn: "t1", session: "bulk-sess-99", endedAt: T + 1000 });
    expect(ready).toBe(false);
    await h.service.settle();
    await done;
    expect(h.loadsOf("bulk-sess-99")).toEqual([]);
  });

  it("include one whose old turn arrives during the preparation, behind the place it has reached", async () => {
    const h = setup();
    h.start(true, null);
    h.addMany(20, (i) => T - 100 + i);
    await h.service.stop();
    h.store.close();
    oneTurnPerStep();
    h.start(true, T);
    await reached(h.store, 5, 20);
    h.add({ turn: "late", session: "late", endedAt: T - 100_000 });
    h.add({ turn: "later", session: "late", endedAt: T + 1000 });
    await h.store.skillLoadsLookupReady();
    expect(await h.keepsLoad("later")).toBe(false);
  });

  it("are still all found after a stop of Core in the middle of the preparation", async () => {
    const h = setup();
    h.start(true, null);
    h.addMany(20, (i) => T - 100 + i);
    h.add({ turn: "n1", session: "new", endedAt: T + 1000 });
    await h.service.stop();
    h.store.close();
    const clock = oneTurnPerStep();
    h.start(true, T);
    await reached(h.store, 5, 20);
    const waited = h.store.skillLoadsLookupReady();
    await h.restart(true, T);
    expect(await waited).toBe(false);
    clock.mockRestore();
    for (let i = 0; i < 20; i++) {
      h.add({ turn: `again-${i}`, session: `bulk-sess-${i}`, endedAt: T + 2000 });
      expect(await h.keepsLoad(`again-${i}`), `bulk-sess-${i}`).toBe(false);
    }
    expect(await h.keepsLoad("n1")).toBe(true);
  });

  it("let a stop of Core end the wait of a turn, which stays pending and gets its loads at the next start", async () => {
    const h = setup();
    h.start(true, null);
    h.addMany(2000, (i) => T - 10_000 + i);
    await h.service.stop();
    h.store.close();
    const clock = oneTurnPerStep();
    h.start(true, T);
    await h.ingest({ turn: "t1", session: "new", endedAt: T + 1000 });
    await reached(h.store, 5, 2000);
    let prepared: boolean | undefined;
    void h.store.skillLoadsLookupReady().then((r) => (prepared = r));
    await h.service.stop();
    expect(prepared).toBe(false);
    expect(h.turnOf("t1")).toBeDefined();
    expect(h.store.headTurns("timeline", 10).map((t) => t.turnId)).toEqual(["t1"]);
    expect(h.loadsOf("new")).toEqual([]);
    clock.mockRestore();
    await h.restart(true, T);
    await h.service.retryPending();
    expect(h.loadsOf("new")).toEqual(["t1"]);
  });

  it("include one with an old turn that was written while the sessions file was off", async () => {
    const h = setup();
    h.start(true, T);
    await h.store.skillLoadsLookupReady();
    await h.restart(false, T);
    h.add({ turn: "h1", session: "old", endedAt: T - 1000 });
    await h.restart(true, T);
    h.add({ turn: "m1", session: "old", endedAt: T + 1000 });
    h.add({ turn: "m2", session: "new", endedAt: T + 1000 });
    expect(await h.keepsLoad("m1")).toBe(false);
    expect(await h.keepsLoad("m2")).toBe(true);
  });

  it("do not stop the timeline when they cannot be prepared, and are prepared at the next start", async () => {
    const h = setup();
    h.start(true, null);
    h.add({ turn: "t0", session: "old", endedAt: T - 1000 });
    h.store.connection().exec("CREATE TRIGGER no_fill BEFORE INSERT ON device_capture_skill_loads_old_sessions BEGIN SELECT RAISE(ABORT, 'no room for sessions'); END");
    h.store.enableSkillLoads(T);
    const walk = vi.spyOn(h.store, "firstSessionTurnEnd");
    await h.ingest({ turn: "t1", session: "new", endedAt: T + 1000 });
    await h.service.settle();
    expect(walk).not.toHaveBeenCalled();
    expect(h.store.itemsOf(h.turnOf("t1")).map((i) => i.type)).toEqual(["user_message", "tool_call", "assistant_message"]);
    expect(h.store.headTurns("timeline", 10)).toEqual([]);
    expect(h.loadsOf("new")).toEqual([]);
    expect(h.logs.join("\n")).toMatch(/skill loads of a turn were not stored.*no room for sessions/);
    h.store.connection().exec("DROP TRIGGER no_fill");
    await h.restart(true, T);
    h.add({ turn: "m1", session: "old", endedAt: T + 1000 });
    await h.ingest({ turn: "t2", session: "new", endedAt: T + 2000 });
    await h.service.settle();
    expect(await h.keepsLoad("m1")).toBe(false);
    expect(h.loadsOf("new")).toEqual(["t2"]);
  });

  it("are found in a sessions file from before this preparation existed, and the history file stays as it was", async () => {
    const h = setup();
    h.start(false, null);
    h.add({ turn: "h1", session: "old-in-history", endedAt: T - 1000 });
    await h.restart(true, T);
    await h.store.skillLoadsLookupReady();
    // The sessions file as a Core without the preparation made it, with the loads on and turns in it.
    h.store.connection().exec(`
      DROP TRIGGER device_capture_skill_loads_old_session;
      DROP TABLE device_capture_skill_loads_old_sessions;
      DROP TABLE device_capture_skill_loads_fill;
    `);
    h.add({ turn: "m1", session: "old-in-sessions", endedAt: T - 500 });
    const before = h.history();
    await h.restart(true, T + 50_000);
    h.add({ turn: "m2", session: "old-in-history", endedAt: T + 1000 });
    h.add({ turn: "m3", session: "old-in-sessions", endedAt: T + 1000 });
    h.add({ turn: "m4", session: "new", endedAt: T + 1000 });
    expect(await h.keepsLoad("m2")).toBe(false);
    expect(await h.keepsLoad("m3")).toBe(false);
    expect(await h.keepsLoad("m4")).toBe(true);
    expect(h.history()).toBe(before);
  });
});
