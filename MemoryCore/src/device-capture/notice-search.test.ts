/** Which notice goes to the pipeline next: the first unsent one of each stream, found from the unsent notices, over both capture files. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceCaptureService } from "./service.js";
import { DeviceCaptureStore, captureDbPath, type NoticeRecord, type StreamRef } from "./store.js";

const dirs: string[] = [];
const open: DeviceCaptureStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Turn {
  turn: string;
  device?: string;
  stream?: string;
  endSeq: number;
  endedAt: number;
  rev?: number;
  /** One notice for each entry: its round total, and whether the pipeline has it. */
  notices: [round: number, sent: 0 | 1][];
}

/** The capture files of one folder; `add` writes into the file that takes the writes. */
function files() {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-notices-"));
  dirs.push(dir);
  let store!: DeviceCaptureStore;
  const start = (sessionsFile: boolean) => {
    store = new DeviceCaptureStore(captureDbPath(path.join(dir, "metadata.db")), { sessionsFile });
    store.init();
    open.push(store);
    return store;
  };
  const restart = (sessionsFile: boolean) => {
    open.splice(open.indexOf(store), 1)[0]!.close();
    return start(sessionsFile);
  };
  const add = (t: Turn) => {
    const db = store.connection();
    const [device, stream] = [t.device ?? "dev-a", t.stream ?? "s1"];
    db.prepare(
      `INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, end_seq, ended_at, complete, timeline_done, l0_done, langfuse_done, team_id, resolved, rev)
       VALUES (?, ?, ?, 'user-a', ?, 'claude', 'ag', ?, ?, 1, 1, 1, 1, 'team-1', 1, ?)`,
    ).run(device, stream, t.turn, `sess-${t.turn}`, t.endSeq, t.endedAt, t.rev ?? 0);
    const notice = db.prepare("INSERT INTO device_capture_l1_outbox (device_id, stream_id, turn_id, round_total, rounds, team_id, agent_id, sent) VALUES (?, ?, ?, ?, 1, 'team-1', 'agent-1', ?)");
    for (const [round, sent] of t.notices) notice.run(device, stream, t.turn, round, sent);
  };
  const sent: string[] = [];
  /** A service whose pipeline takes each notice, except those of a stream in `down`. */
  const service = (down: string[] = [], taken: () => void = () => undefined) =>
    new DeviceCaptureService({
      store,
      sink: { upsert: async () => undefined, deleteIds: async () => undefined },
      resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
      afterL0: async (n) => {
        const [, device, stream, turn, round] = n.key.split(":");
        if (down.includes(`${device}/${stream}`)) throw new Error("the pipeline does not take it");
        sent.push(`${device}/${stream}/${turn}/${round}`);
        taken();
      },
      now: () => 0,
      log: { info: () => undefined, warn: () => undefined },
    });
  return { start, restart, add, service, sent, get store() { return store; } };
}

const unsent = (turn: string, endSeq: number, o: Partial<Turn> = {}): Turn => ({ turn, endSeq, endedAt: endSeq, notices: [[1, 0]], ...o });

/** The search as it was before it started from the unsent notices; its rows are what the new one must give. */
function earlierSearch(store: DeviceCaptureStore, limit: number, o: { after?: StreamRef; stream?: StreamRef } = {}) {
  const db = store.connection();
  const attached = db.prepare("PRAGMA database_list").all().some((r) => r.name === "other");
  const both = attached ? ["main", "other"] : ["main"];
  const current = (f: string, t: string) =>
    attached ? ` AND NOT EXISTS (SELECT 1 FROM ${f === "main" ? "other" : "main"}.device_capture_turns c WHERE c.device_id = ${t}.device_id AND c.stream_id = ${t}.stream_id AND c.turn_id = ${t}.turn_id AND c.rev ${f === "main" ? ">" : ">="} ${t}.rev)` : "";
  const join = (f: string, a: string, t: string) => `${f}.device_capture_l1_outbox ${a} JOIN ${f}.device_capture_turns ${t} ON ${t}.device_id = ${a}.device_id AND ${t}.stream_id = ${a}.stream_id AND ${t}.turn_id = ${a}.turn_id`;
  const args: string[] = [];
  let scope = "";
  if (o.after) (scope += " AND (o.device_id, o.stream_id) > (?, ?)", args.push(o.after.deviceId, o.after.streamId));
  if (o.stream) (scope += " AND o.device_id = ? AND o.stream_id = ?", args.push(o.stream.deviceId, o.stream.streamId));
  const earlier = both
    .map((f) => ` AND NOT EXISTS (SELECT 1 FROM ${join(f, "q", "u")} WHERE q.device_id = o.device_id AND q.stream_id = o.stream_id AND q.sent = 0${current(f, "u")}
      AND (u.end_seq, u.ended_at, u.turn_id, q.round_total) < (t.end_seq, t.ended_at, t.turn_id, o.round_total))`)
    .join("");
  const sql = `${both
    .map((f) => `SELECT o.device_id AS device_id, o.stream_id AS stream_id, o.turn_id AS turn_id, o.round_total AS round_total, o.rounds, o.team_id, o.agent_id, t.session_id, t.user_id, t.end_seq AS end_seq, t.ended_at AS ended_at FROM ${join(f, "o", "t")} WHERE o.sent = 0${scope}${current(f, "t")}${earlier}`)
    .join(" UNION ALL ")} ORDER BY device_id, stream_id, end_seq, ended_at, turn_id, round_total LIMIT ?`;
  return db.prepare(sql).all(...both.flatMap(() => args), o.stream ? 1 : limit).map((r) => ({
    deviceId: String(r.device_id), streamId: String(r.stream_id), turnId: String(r.turn_id), sessionId: String(r.session_id), userId: String(r.user_id),
    teamId: String(r.team_id), agentId: String(r.agent_id), roundTotal: Number(r.round_total), rounds: Number(r.rounds),
  })) as NoticeRecord[];
}

const STREAMS: StreamRef[] = ["dev-a", "dev-b"].flatMap((deviceId) => ["s1", "s2", "s3"].map((streamId) => ({ deviceId, streamId })));

/** Turns in one file or in both, with few different ends, so that many are equal in `end_seq` and in `ended_at`. */
function mixed(seed: number) {
  let state = seed;
  const pick = (n: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % n;
  };
  const history: Turn[] = [];
  const sessions: Turn[] = [];
  for (const { deviceId, streamId } of STREAMS) {
    for (let i = 0; i < 10; i++) {
      const at = { device: deviceId, stream: streamId, turn: `t${pick(1000)}-${i}`, endSeq: 1 + pick(4), endedAt: 1 + pick(3) };
      const notices = (): Turn["notices"] => ([1, 2] as const).filter(() => pick(3) > 0).map((round) => [round, pick(3) === 0 ? 1 : 0]);
      const where = pick(3);
      if (where !== 1) history.push({ ...at, rev: pick(3), notices: notices() });
      if (where !== 0) sessions.push({ ...at, rev: pick(3), notices: notices() });
    }
  }
  return { history, sessions };
}

describe("the next notice of each stream", () => {
  it("is the same as from the earlier search, and each is sent one time in turn order", async () => {
    let total = 0;
    for (const seed of [7, 11, 13, 17]) {
      for (const writeTo of [true, false]) {
        const f = files();
        const { history, sessions } = mixed(seed);
        f.start(false);
        history.forEach(f.add);
        f.restart(true);
        sessions.forEach(f.add);
        const store = writeTo ? f.store : f.restart(false);
        for (const limit of [2, 200]) {
          expect(store.nextNotices(limit)).toEqual(earlierSearch(store, limit));
          for (const at of STREAMS) {
            expect(store.nextNotices(limit, { after: at })).toEqual(earlierSearch(store, limit, { after: at }));
            expect(store.nextNotices(limit, { stream: at })).toEqual(earlierSearch(store, limit, { stream: at }));
          }
        }
        const taken = new Map<string, [number, number, string, number]>();
        const orderOf = new Map<string, [number, number, string, number]>();
        const ends = new Map([...history, ...sessions].map((t) => [`${t.device}/${t.stream}/${t.turn}`, t]));
        for (let heads = store.nextNotices(200); heads.length > 0; heads = store.nextNotices(200)) {
          expect(heads).toEqual(earlierSearch(store, 200));
          for (const n of heads) {
            const stream = `${n.deviceId}/${n.streamId}`;
            const t = ends.get(`${stream}/${n.turnId}`)!;
            const place: [number, number, string, number] = [t.endSeq, t.endedAt, t.turn, n.roundTotal];
            const before = orderOf.get(stream);
            if (before) expect([before, place].sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : a[3] - b[3]))[0]).toEqual(before);
            orderOf.set(stream, place);
            const key = `${stream}/${n.turnId}/${n.roundTotal}`;
            expect(taken.has(key), key).toBe(false);
            taken.set(key, place);
            await store.prepareMoves([n]);
            store.markNoticeSent(n);
          }
        }
        expect(earlierSearch(store, 200)).toEqual([]);
        total += taken.size;
      }
    }
    expect(total).toBeGreaterThan(300);
  });

  it("is found from the unsent notices and not from the turns, in both switch states", () => {
    const f = files();
    f.start(false);
    f.add(unsent("t1", 1));
    f.restart(true);
    f.add(unsent("t2", 2));
    for (const on of [true, false]) {
      const store = on ? f.store : f.restart(false);
      const db = store.connection();
      const prepare = db.prepare.bind(db);
      const sql: string[] = [];
      vi.spyOn(db, "prepare").mockImplementation((s) => (sql.push(s), prepare(s)));
      expect(store.nextNotices(10).map((n) => n.turnId)).toEqual(["t1"]);
      vi.restoreAllMocks();
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql.at(-1)!}`).all(...Array(sql.at(-1)!.split("?").length - 1).fill("x")).map((r) => String(r.detail)).join("\n");
      expect(plan).toContain("device_capture_l1_outbox_unsent");
      expect(plan).not.toContain("device_capture_turns_stream_end");
    }
  });

  it("of a stream that the pipeline does not take holds back only that stream, over both capture files", async () => {
    const f = files();
    f.start(false);
    f.add(unsent("a1", 1));
    f.add(unsent("b1", 1, { stream: "s2" }));
    f.restart(true);
    f.add(unsent("a2", 2, { notices: [[1, 0], [2, 0]] }));
    f.add(unsent("b2", 2, { stream: "s2" }));
    await f.service(["dev-a/s2"]).retryPending();
    expect(f.sent).toEqual(["dev-a/s1/a1/1", "dev-a/s1/a2/1", "dev-a/s1/a2/2"]);
    await f.service().retryPending();
    expect(f.sent).toEqual(["dev-a/s1/a1/1", "dev-a/s1/a2/1", "dev-a/s1/a2/2", "dev-a/s2/b1/1", "dev-a/s2/b2/1"]);
  });
});

/** Each step of the read takes one notice, because the clock is past its time at once. */
const oneNoticePerStep = () => {
  let now = 0;
  return vi.spyOn(performance, "now").mockImplementation(() => (now += 1000));
};

describe("the read of the unsent notices before the search", () => {
  const waiting = (count: number) => {
    const f = files();
    f.start(true);
    const db = f.store.connection();
    db.exec("BEGIN");
    for (let i = 0; i < count; i++) f.add(unsent(`t${String(i).padStart(5, "0")}`, i + 1));
    db.exec("COMMIT");
    return f;
  };

  it("lets other work run between its steps, and every notice is sent after it", async () => {
    const f = waiting(10);
    oneNoticePerStep();
    let ran = 0;
    const other = setInterval(() => ran++, 1);
    let ranBeforeFirstSend: number | undefined;
    const service = f.service();
    const push = f.sent.push.bind(f.sent);
    vi.spyOn(f.sent, "push").mockImplementation((...keys) => {
      ranBeforeFirstSend ??= ran;
      return push(...keys);
    });
    await service.retryPending();
    clearInterval(other);
    expect(ranBeforeFirstSend).toBeGreaterThan(5);
    expect(f.sent).toHaveLength(10);
  });

  it("pauses between two sends when the search for the next notice is slow", async () => {
    const f = waiting(5);
    oneNoticePerStep();
    const at: bigint[] = [];
    const push = f.sent.push.bind(f.sent);
    vi.spyOn(f.sent, "push").mockImplementation((...keys) => (at.push(process.hrtime.bigint()), push(...keys)));
    await f.service().retryPending();
    expect(at).toHaveLength(5);
    for (let i = 1; i < at.length; i++) expect(Number(at[i]! - at[i - 1]!) / 1e6).toBeGreaterThan(4);
  });

  /** Runs `during` in the pause that follows the first notice the pipeline takes. */
  const inFirstPause = (during: () => void) => {
    let first = true;
    return () => {
      if (first) setTimeout(during, 2);
      first = false;
    };
  };

  it("sends no notice after a stop that comes in the pause, and the next start sends the rest one time", async () => {
    const f = waiting(3);
    const clock = oneNoticePerStep();
    let sentAtStop: number | undefined;
    let stopping: Promise<void> | undefined;
    const service = f.service([], inFirstPause(() => {
      sentAtStop = f.sent.length;
      stopping = service.stop();
    }));
    await service.retryPending();
    await stopping;
    expect(sentAtStop).toBe(1);
    expect(f.sent).toHaveLength(1);
    clock.mockRestore();
    await f.service().retryPending();
    expect(f.sent).toEqual(["dev-a/s1/t00000/1", "dev-a/s1/t00001/1", "dev-a/s1/t00002/1"]);
  });

  it("sends a notice of an earlier turn that arrives in the pause before the later one", async () => {
    const f = waiting(3);
    oneNoticePerStep();
    await f.service([], inFirstPause(() => f.add(unsent("late", 1)))).retryPending();
    expect(f.sent).toEqual(["dev-a/s1/t00000/1", "dev-a/s1/late/1", "dev-a/s1/t00001/1", "dev-a/s1/t00002/1"]);
  });

  it("ends at once when Core stops, with nothing sent, and the next start sends all", async () => {
    const f = waiting(500);
    const clock = oneNoticePerStep();
    const service = f.service();
    const pass = service.retryPending();
    await new Promise<void>((r) => setTimeout(r, 100));
    const stepsAtStop = clock.mock.calls.length;
    await service.stop();
    await pass;
    // Each step of the read asks the time: a read that goes on after the stop asks some hundred times more.
    expect(clock.mock.calls.length - stepsAtStop).toBeLessThan(10);
    expect(f.sent).toEqual([]);
    clock.mockRestore();
    await f.service().retryPending();
    expect(f.sent).toHaveLength(500);
  });
});
