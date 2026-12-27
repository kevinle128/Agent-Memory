/**
 * The turns of a session go to Langfuse in batches: a batch ends with the turn in which it reaches 10 MB and has at most 50 MB,
 * a turn is marked when the body with its last span is taken, and a turn that fails does not take the others with it.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { LangfuseSender, SendOutcome } from "./langfuse-export.js";
import { turnTraceId } from "./langfuse-trace.js";
import { AGENT, DEV, T0, rig, type Rig } from "./sessions-test-support.js";
import { RowsGone, type CaptureRow, type TurnRecord } from "./store.js";
import { httpRequest, httpResponse, oneTeam } from "./test-support.js";

const MiB = 1024 * 1024;
const MIN = 60_000;
const rigs: Rig[] = [];
afterEach(() => {
  for (const h of rigs.splice(0)) h.remove();
});

interface Span {
  traceId: string;
  spanId: string;
}
interface Post {
  team: string;
  /** The turns of which the body holds a span, in order. */
  turns: string[];
  spans: Span[];
  bytes: number;
  /** The turns that were marked as sent when the body went up. */
  done: string[];
}
interface TurnSpec {
  id: string;
  /** Exchanges of about one MiB each, between a small first and a small last one. */
  mb?: number;
  session?: string;
  stream?: string;
  team?: string;
}

function harness() {
  const h = rig();
  rigs.push(h);
  h.open(false);
  const names = new Map<string, string>();
  const seqs = new Map<string, number>();
  const posts: Post[] = [];
  const connected = new Map<string, (post: Post) => SendOutcome | Promise<SendOutcome>>();

  const state = (turn: string) => {
    const r = h.query<Record<string, number>>(h.old, "SELECT langfuse_done AS done, langfuse_tries AS tries, langfuse_failed AS failed, langfuse_next_at AS nextAt FROM device_capture_turns WHERE turn_id = ?", turn)[0]!;
    return { done: Number(r.done), tries: Number(r.tries), failed: Number(r.failed), wait: Math.max(0, Number(r.nextAt) - h.now) / MIN };
  };
  const marked = () => h.query<{ turn_id: string }>(h.old, "SELECT turn_id FROM device_capture_turns WHERE langfuse_done = 1 ORDER BY stream_id, end_seq").map((r) => r.turn_id);
  const turnOf = (id: string): TurnRecord => h.store.turnsOf(DEV.userId, 10_000, 0).find((t) => t.turnId === id)!;

  const senderOf = (team: string): LangfuseSender => ({
    send: async (json) => {
      const spans = (JSON.parse(json) as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans;
      const post = { team, turns: [...new Set(spans.map((s) => names.get(s.traceId)!))], spans, bytes: Buffer.byteLength(json), done: marked() };
      posts.push(post);
      return connected.get(team)!(post);
    },
  });
  /** Turns the export on for these teams; without this nothing is sent. */
  const connect = () => {
    const deps = (h.service as unknown as { d: { langfuseTeams?: unknown } }).d;
    deps.langfuseTeams = async () => [...connected.keys()].sort().map((teamId) => ({ teamId, sender: senderOf(teamId) }));
  };
  const answer = (f: (post: Post) => SendOutcome | Promise<SendOutcome>, team = "team-1") => {
    connected.set(team, f);
    connect();
  };

  /** Uploads the turns in their order. Call it before the export is on. */
  async function add(...turns: TurnSpec[]): Promise<void> {
    for (const { id, mb = 0, session = "session-1", stream = "stream-1", team } of turns) {
      const from = seqs.get(stream) ?? 1;
      const sizes = [0, ...Array<number>(mb).fill(MiB - 700), 0];
      const rows = sizes.flatMap((size, i) => {
        const seq = from + 2 * i;
        const head = { ex: `${id}-${i}`, tool: "claude", agent: AGENT, pid: null };
        return [
          { ...head, seq, t: T0 + seq, kind: "req", raw: httpRequest("/v1/messages", { model: "m", text: "x".repeat(size) }).toString("base64") },
          { ...head, seq: seq + 1, t: T0 + seq + 1, kind: "res", status: 200, raw: httpResponse(200, `reply ${i}`).toString("base64") },
        ];
      }) as CaptureRow[];
      const to = rows.at(-1)!.seq;
      seqs.set(stream, to + 1);
      names.set(turnTraceId({ deviceId: DEV.deviceId, streamId: stream, sessionId: session, turnId: id }), id);
      for (let i = 0; i < rows.length; i += 16) {
        const part = rows.slice(i, i + 16);
        const marks = i + 16 >= rows.length ? [{ turn_id: id, session_id: session, tool: "claude" as const, key: { agent: AGENT }, end_seq: to, ended_at: T0 + to }] : [];
        await h.service.ingest(DEV, { batch_id: `${stream}-${id}-${i}`, stream_id: stream, from_seq: part[0]!.seq, to_seq: part.at(-1)!.seq, rows: part, turns: marks }, { userKey: "k", serviceId: "default" });
        await h.service.settle();
      }
      if (team) h.store.setTaskAndTeam(turnOf(id), null, team);
    }
  }
  /** One pass after `minutes`; the turns of each of its POSTs, as `A,B`. */
  const pass = async (minutes = 0) => {
    h.now += minutes * MIN;
    const from = posts.length;
    await h.service.exportPass();
    return posts.slice(from).map((p) => p.turns.join());
  };
  return { h, add, answer, connect, connected, pass, posts, state, marked, turnOf };
}

const sent = (): SendOutcome => ({ outcome: "sent" });
const spanIds = (posts: Post[], turn: string) => posts.flatMap((p) => p.spans).filter((s) => s.traceId === turnTraceId({ deviceId: DEV.deviceId, streamId: "stream-1", sessionId: "session-1", turnId: turn })).map((s) => s.spanId);
const ids = (posts: Post[]) => posts.flatMap((p) => p.spans.map((s) => s.spanId));

describe("a batch of turns", () => {
  it("ends after the turn that reaches 10 MB, and the next one starts at the following turn", async () => {
    const t = harness();
    await t.add(...Array.from({ length: 12 }, (_, i) => ({ id: `t${i + 1}`, mb: 1 })));
    t.answer(sent);
    const posts = await t.pass();
    // The tenth turn closes the first batch: its last body goes up with no span of the eleventh, although it has room.
    expect(posts).toEqual(["t1,t2,t3,t4", "t4,t5,t6,t7", "t7,t8,t9,t10", "t10", "t11,t12"]);
    expect(t.marked()).toHaveLength(12);
  });

  it("takes the turn in which the mark is reached up to its end", async () => {
    const t = harness();
    await t.add({ id: "four", mb: 4 }, { id: "five", mb: 5 }, { id: "six", mb: 6 }, { id: "next" });
    t.answer(sent);
    await t.pass();
    const last = t.posts.map((p) => p.turns.includes("six")).lastIndexOf(true);
    expect(t.posts.slice(0, last + 1).reduce((n, p) => n + p.bytes, 0)).toBeGreaterThan(15 * MiB);
    expect(t.posts[last]!.turns).not.toContain("next");
    expect(t.posts[last + 1]!.turns).toEqual(["next"]);
  });

  it("divides a turn over batches of at most 50 MB, and marks it after its last body", { timeout: 300_000 }, async () => {
    const t = harness();
    await t.add({ id: "large", mb: 120 }, { id: "other", team: "team-2", stream: "stream-2" });
    t.answer(sent);
    t.answer(sent, "team-2");
    await t.pass();
    const large = t.posts.filter((p) => p.team === "team-1");
    // The other team is served after the first batch of the large turn.
    const at = t.posts.findIndex((p) => p.team === "team-2");
    const before = t.posts.slice(0, at).reduce((n, p) => n + p.bytes, 0);
    expect(at).toBeGreaterThan(0);
    expect(before).toBeLessThanOrEqual(50 * MiB);
    expect(before).toBeGreaterThan(45 * MiB);
    expect(large.reduce((n, p) => n + p.bytes, 0)).toBeGreaterThan(120 * MiB);
    // Every call once, in one trace, and the root with them.
    const all = ids(large);
    expect(all).toHaveLength(123);
    expect(new Set(all).size).toBe(123);
    expect(new Set(large.flatMap((p) => p.spans.map((s) => s.traceId))).size).toBe(1);
    expect(large.every((p) => !p.done.includes("large"))).toBe(true);
    expect(t.state("large")).toMatchObject({ done: 1, tries: 0 });
  });

  it("marks a small turn when its last body is taken, before the large turn behind it is finished", { timeout: 300_000 }, async () => {
    const t = harness();
    await t.add({ id: "small" }, { id: "large", mb: 60 });
    t.answer(sent);
    await t.pass();
    expect(t.posts[0]!.turns).toEqual(["small", "large"]);
    expect(t.posts[1]!.done).toEqual(["small"]);
    expect(t.marked()).toEqual(["small", "large"]);
  });

  it("holds one session only", async () => {
    const t = harness();
    await t.add({ id: "a", session: "s-a" }, { id: "b", session: "s-b" }, { id: "c", session: "s-b" });
    t.answer(sent);
    expect(await t.pass()).toEqual(["a", "b,c"]);
  });

  it("holds the turns of the connected team only, in their order", async () => {
    const t = harness();
    await t.add({ id: "a1" }, { id: "b1", team: "team-2" }, { id: "a2" });
    t.answer(sent);
    expect(await t.pass()).toEqual(["a1,a2"]);
    expect(t.marked()).toEqual(["a1", "a2"]);
  });

  it("takes the turns of both capture files, the ones of the history file first", async () => {
    const t = harness();
    await t.add({ id: "a" });
    t.h.open(true);
    await t.add({ id: "b" });
    t.answer(sent);
    expect(await t.pass()).toEqual(["a,b"]);
    expect(await t.pass()).toEqual([]);
  });

  it("gives the next team its turn after each batch", async () => {
    const t = harness();
    await t.add({ id: "a", session: "s-a" }, { id: "b", session: "s-b" }, { id: "c", team: "team-2", stream: "stream-2" }, { id: "d", team: "team-2", stream: "stream-2", session: "s-d" });
    t.answer(sent);
    t.answer(sent, "team-2");
    expect(await t.pass()).toEqual(["a", "c", "b", "d"]);
  });

  it("starts again after a restart of Core with the turns that are not marked, under the same ids", async () => {
    const t = harness();
    await t.add({ id: "a", mb: 3 }, { id: "b", mb: 3 }, { id: "c", mb: 3 });
    let reached!: () => void;
    const atSecond = new Promise<void>((r) => (reached = r));
    // The first Core never gets past its second body.
    t.answer(() => (t.posts.length < 2 ? sent() : (reached(), new Promise<SendOutcome>(() => undefined))));
    void t.h.service.exportPass();
    await atSecond;
    expect(t.marked()).toEqual(["a"]);
    const first = [...t.posts];
    t.h.open(false);
    t.answer(sent);
    await t.pass();
    const again = t.posts.slice(first.length);
    expect(again.flatMap((p) => p.turns)).not.toContain("a");
    expect(spanIds(again, "b")).toEqual(expect.arrayContaining(spanIds(first, "b")));
    expect(t.marked()).toEqual(["a", "b", "c"]);
  });
});

describe("a batch in which something goes wrong", () => {
  const three = async () => {
    const t = harness();
    await t.add({ id: "A" }, { id: "B" }, { id: "C" });
    return t;
  };

  it.each([400, 413, 422])("a refusal (%i) of a body with several turns counts no try: they go up one by one, and the turn at fault counts its own", async (status) => {
    const t = await three();
    t.answer((p) => (p.turns.includes("B") ? { outcome: "permanent", status } : sent()));
    expect(await t.pass()).toEqual(["A,B,C", "A", "B"]);
    expect([t.state("A"), t.state("B"), t.state("C")]).toMatchObject([{ done: 1, tries: 0 }, { done: 0, tries: 1 }, { done: 0, tries: 0 }]);
    for (const tries of [2, 3, 4]) {
      expect(await t.pass()).toEqual(["B"]);
      expect(t.state("B")).toMatchObject({ tries, failed: 0 });
    }
    expect(await t.pass()).toEqual(["B", "C"]);
    expect([t.state("A"), t.state("B"), t.state("C")]).toMatchObject([{ done: 1, tries: 0 }, { done: 0, tries: 5, failed: 1 }, { done: 1, tries: 0 }]);
    expect(t.posts.map((p) => p.turns.join())).toEqual(["A,B,C", "A", "B", "B", "B", "B", "B", "C"]);
  });

  it("a broken connection with several turns counts no try and waits; then they go up one by one", async () => {
    const t = await three();
    t.answer((p) => (p.turns.includes("B") ? { outcome: "broken", error: "TypeError" } : sent()));
    expect(await t.pass()).toEqual(["A,B,C"]);
    expect([t.state("A"), t.state("B"), t.state("C")]).toMatchObject([{ done: 0, tries: 0 }, { done: 0, tries: 0 }, { done: 0, tries: 0 }]);
    expect(await t.pass(1)).toEqual([]);
    expect(await t.pass(1)).toEqual(["A", "B"]);
    expect(t.state("B")).toMatchObject({ tries: 1, wait: 4 });
    for (const [tries, minutes] of [4, 8, 16, 32].entries()) {
      expect(await t.pass(minutes - 1)).toEqual([]);
      expect(await t.pass(1)).toEqual(["B"]);
      expect(t.state("B")).toMatchObject({ tries: tries + 2 });
    }
    expect(t.state("B")).toMatchObject({ done: 0, tries: 5, failed: 1 });
    expect(await t.pass(2)).toEqual(["C"]);
    expect([t.state("A"), t.state("C")]).toMatchObject([{ done: 1, tries: 0 }, { done: 1, tries: 0 }]);
    expect(t.posts.map((p) => p.turns.join())).toEqual(["A,B,C", "A", "B", "B", "B", "B", "B", "C"]);
  });

  it.each([
    ["Langfuse is down", { outcome: "down", status: 503 } as SendOutcome],
    ["Langfuse answers 503", { outcome: "transient", status: 503 } as SendOutcome],
  ])("%s: the first turn that is not marked waits, and the stream with it", async (_name, outcome) => {
    const t = await three();
    t.answer(() => outcome);
    await t.pass();
    expect([t.state("A"), t.state("B"), t.state("C")]).toMatchObject([{ done: 0, tries: 0, wait: 2 }, { done: 0, tries: 0, wait: 0 }, { done: 0, tries: 0, wait: 0 }]);
    t.answer(sent);
    expect(await t.pass(1)).toEqual([]);
    expect(await t.pass(1)).toEqual(["A,B,C"]);
  });

  it("a turn deleted before its first body leaves no span, and the others go on", async () => {
    const t = await three();
    t.answer(sent);
    const read = t.h.store.readRows.bind(t.h.store);
    let gone = false;
    t.h.store.readRows = (turn, listed) => {
      if (turn.turnId === "C" && !gone) (gone = true, t.h.store.deleteTurn(t.turnOf("B")));
      return read(turn, listed);
    };
    expect(await t.pass()).toEqual(["A,C"]);
    expect(t.marked()).toEqual(["A", "C"]);
  });

  it("a turn reopened during the batch is not marked, and goes up again", async () => {
    const t = await three();
    let once = false;
    t.answer(async () => {
      if (!once) {
        once = true;
        const late = { seq: 90, t: T0 + 90, kind: "res", ex: "A-0", tool: "claude", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, "late").toString("base64") } as CaptureRow;
        // A reply row of the first exchange of A, which reopens A.
        await t.h.service.ingest(DEV, { batch_id: "late", stream_id: "stream-1", from_seq: 90, to_seq: 90, rows: [late], turns: [] }, { userKey: "k", serviceId: "default" });
      }
      return sent();
    });
    await t.pass();
    await t.h.service.settle();
    await t.pass();
    expect(t.posts.flatMap((p) => p.turns).filter((id) => id === "A").length).toBeGreaterThan(1);
    expect(t.marked()).toEqual(["A", "B", "C"]);
  });

  it("a listed row that is gone takes the unsent spans of its turn out, and only that turn starts again", async () => {
    const t = await three();
    t.answer(sent);
    const read = t.h.store.readRows.bind(t.h.store);
    let failed = false;
    const reads: string[] = [];
    t.h.store.readRows = async function* (turn, listed) {
      reads.push(turn.turnId);
      let n = 0;
      for await (const row of read(turn, listed)) {
        yield row;
        if (turn.turnId === "B" && !failed && ++n === 2) {
          failed = true;
          throw new RowsGone();
        }
      }
    };
    expect(await t.pass()).toEqual(["A,B,C"]);
    expect(ids(t.posts)).toHaveLength(9);
    expect(new Set(ids(t.posts)).size).toBe(9);
    expect(reads.filter((id) => id === "A")).toHaveLength(2);
    expect(reads.filter((id) => id === "B").length).toBeGreaterThan(2);
    expect(t.marked()).toEqual(["A", "B", "C"]);
  });

  it("rows that cannot be opened count a try for their turn, after the body with the other turns went up", async () => {
    const t = await three();
    t.answer(sent);
    const read = t.h.store.readRows.bind(t.h.store);
    t.h.store.readRows = (turn, listed) => {
      if (turn.turnId === "B") throw new SyntaxError("bad row");
      return read(turn, listed);
    };
    expect(await t.pass()).toEqual(["A"]);
    expect([t.state("A"), t.state("B"), t.state("C")]).toMatchObject([{ done: 1, tries: 0 }, { done: 0, tries: 1 }, { done: 0, tries: 0 }]);
  });

  it("a team that is switched off gets no further body, and its turns that are not marked wait", async () => {
    const t = harness();
    await t.add({ id: "A", mb: 3 }, { id: "B", mb: 3 }, { id: "C", mb: 3 });
    t.answer(() => (t.connected.clear(), sent()));
    await t.pass();
    expect(t.posts).toHaveLength(1);
    expect(t.marked()).toEqual(["A"]);
    expect(t.state("B")).toMatchObject({ done: 0, tries: 0, wait: 0 });
  });
});

describe("the read of the next turn of a batch", () => {
  it("goes through the index of the waiting turns of a team", async () => {
    const t = harness();
    await t.add({ id: "a" }, { id: "b" });
    const a = t.turnOf("a");
    const db = t.h.store.connection();
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => (seen.push(sql), prepare(sql));
    const next = t.h.store.nextWaiting(a, "team-1", t.h.now);
    db.prepare = prepare;
    expect(next?.turnId).toBe("b");
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...Array(seen[0]!.match(/\?/g)!.length).fill("x")) as { detail: string }[]).map((r) => r.detail);
    const reads = plan.filter((d) => /^(SCAN|SEARCH)/.test(d) && d.includes(" t "));
    expect(reads.length).toBeGreaterThan(0);
    for (const d of reads) expect(d).toContain("device_capture_turns_waiting_langfuse_team");
  });
});
