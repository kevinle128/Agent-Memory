/** The list of the rows of a turn is read in windows, and other work runs between two of them. What is stored and sent is as if the rows were all there at the start. */

import { afterEach, describe, expect, it, vi } from "vitest";
import { archiving, back, call, cleanUp, cut, prove, rowSeqs, sql, textOf } from "./archive-test-support.js";
import { turnTraceId } from "./langfuse-trace.js";
import { AGENT, batch, DEV, mark, rig, STREAM, T0, type Rig } from "./sessions-test-support.js";
import { RowsGone, type CaptureRow, type CaptureTurnMark, type ListedRow, type TurnRecord } from "./store.js";
import { wsMsgRow, wsOpenRow } from "./test-support.js";

/** What failed in a pause: the service can catch the error of a list. */
const failures: unknown[] = [];
afterEach(async () => {
  await cleanUp();
  expect(failures.splice(0)).toEqual([]);
});

type Reader = "buildTimelineOf" | "addTurnCalls" | "exchangesForTurn" | "exchangesWithCalls";

/**
 * Runs `act` in each pause of one list of rows: the next one, or the next one of `reader` for the turn `big`. The list waits for the end of `act`.
 * `windows` holds the rows that each window gave.
 */
function inPauses(h: Rig, act: (pause: number) => unknown, reader?: Reader) {
  const seen = { pauses: 0, windows: [] as ListedRow[][] };
  const service = h.service as unknown as Record<string, (...args: unknown[]) => unknown>;
  const store = h.store as unknown as { listed(...args: unknown[]): ListedRow[] };
  let armed = !reader;
  if (reader) {
    const read = service[reader]!.bind(service);
    service[reader] = (...args) => ((armed = (args[0] as TurnRecord).turnId === "big"), read(...args));
  }
  const list = h.store.listRowsOfTurn.bind(h.store);
  h.store.listRowsOfTurn = async (turn, startSeq) => {
    if (!armed) return list(turn, startSeq);
    armed = false;
    if (reader) delete service[reader];
    h.store.listRowsOfTurn = list;
    const [wait, clock, listed] = [globalThis.setImmediate, performance.now.bind(performance), store.listed.bind(store)];
    let acting = false;
    let now = 0;
    const spies = [
      vi.spyOn(performance, "now").mockImplementation(() => (acting ? clock() : (now += 50))),
      vi.spyOn(globalThis, "setImmediate").mockImplementation(((go: () => void) => {
        if (acting) return wait(go);
        acting = true;
        return wait(async () => {
          try {
            await act(++seen.pauses);
          } catch (e) {
            failures.push(e);
          }
          acting = false;
          go();
        });
      }) as never),
    ];
    store.listed = (...args) => {
      const rows = listed(...args);
      if (!acting) seen.windows.push(rows);
      return rows;
    };
    try {
      return await list(turn, startSeq);
    } finally {
      store.listed = listed;
      for (const s of spies) s.mockRestore();
    }
  };
  return seen;
}

/** Runs `act` in the first pause only. */
const inFirstPause = (h: Rig, act: () => unknown, reader?: Reader) => inPauses(h, (pause) => (pause === 1 ? act() : undefined), reader);

const END = 259;
/** The request and the reply of one exchange in two windows, and the reply of the last request, after the end of the turn. */
const LATE = [5, 202, END + 1];
/** The numbers of the request and the reply of each exchange of a turn of three windows. */
const PAIRS = [[5, 202], [END, END + 1]];
for (let seq = 1, ask = 0; seq < END; seq++) {
  if (LATE.includes(seq)) continue;
  if (ask) PAIRS.push([ask, seq]);
  ask = ask ? 0 : seq;
}

interface Turn {
  rows: CaptureRow[];
  late: CaptureRow[];
  mark: CaptureTurnMark;
}
const turnOfRows = (rows: CaptureRow[], late: number[], end: CaptureTurnMark): Turn => ({ rows: rows.filter((r) => !late.includes(r.seq)), late: rows.filter((r) => late.includes(r.seq)), mark: end });

/** With `headers` that name no session, no request is in a conversation. */
const claudeTurn = (headers?: Record<string, string>) => turnOfRows(
  PAIRS.flatMap(([ask, reply]) => {
    const [request, response] = call(ask!, 1, headers);
    return [request!, { ...response!, seq: reply!, t: T0 + reply! }];
  }).sort((a, b) => a.seq - b.seq),
  LATE,
  mark("big", END),
);

/** One socket: its upgrade, then the same turn with a message for each row. */
function codexTurn(): Turn {
  const upgrade = Buffer.from("GET /backend-api/codex/responses HTTP/1.1\r\nsession-id: cx-1\r\n\r\n").toString("base64");
  const ask = (seq: number) => wsMsgRow(seq, "c2s", { type: "response.create", model: "gpt", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: `question ${seq}` }] }] });
  const reply = (seq: number) => wsMsgRow(seq, "s2c", { type: "response.completed", response: { id: `r${seq}` } });
  const rows = [{ ...wsOpenRow(1), req: upgrade }, ...PAIRS.flatMap(([a, b]) => [ask(a! + 1), reply(b! + 1)])].map((r) => ({ ...r, agent: AGENT, t: T0 + r.seq }) as CaptureRow);
  // A message after the end is of the next turn.
  return turnOfRows(rows.filter((r) => r.seq <= END + 1).sort((a, b) => a.seq - b.seq), [6, 203], { ...mark("big", END + 1), tool: "codex" });
}

// Without `settle`, which would wait for the list that waits for this batch.
const ingest = (h: Rig, rows: CaptureRow[], marks: CaptureTurnMark[] = []) =>
  h.service.ingest(DEV, batch(rows, marks, rows.length > 0 ? {} : { id: "mark", from: END + 2, to: END + 1 }), { userKey: "k", serviceId: "default" });
const turnNow = (h: Rig): TurnRecord => h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId: "big" } as TurnRecord)!;
const listNow = (h: Rig) => h.store.listRowsOfTurn(turnNow(h), 0);
const readNow = async (h: Rig) => (await h.store.rowsOfTurn(turnNow(h), 0)).map((r) => r.seq);
const allSeqs = (t: Turn) => [...t.rows, ...t.late].map((r) => r.seq).sort((a, b) => a - b);

type All = Awaited<ReturnType<typeof archiving>>;

/** All that Core stored of the turn and all that Langfuse holds, when nothing is left to do. */
async function result({ h, lf }: All, tool: string) {
  for (let i = 0; i < 3; i++) {
    await h.service.settle();
    await h.drain();
    await prove(h);
  }
  const calls = h.query<{ seq: number; n: number }>(h.sessions, "SELECT seq, n FROM device_capture_turn_calls ORDER BY seq");
  return {
    items: h.store.itemsOf(turnNow(h)),
    l0: [...h.l0].sort(),
    rows: await h.rows(),
    done: h.query(h.sessions, "SELECT timeline_done, l0_done, langfuse_done FROM device_capture_turns"),
    due: h.query(h.sessions, "SELECT * FROM device_capture_conversation_due"),
    calls: calls.map((c) => c.seq),
    numbers: calls.map((c) => c.n).sort((a, b) => a - b),
    text: calls.length > 0 ? await textOf(h, "team-1", tool, tool === "codex" ? "cx-1" : "s-1") : "",
    // The number of a call follows the order in which the calls came.
    records: [...lf.records.values()].map(({ metadata: { call: _, proof: __, ...metadata }, ...r }) => ({ ...r, metadata })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** The result of a turn that had all its rows before its end came. */
async function whole(t: Turn) {
  const all = await archiving();
  await ingest(all.h, t.rows);
  await ingest(all.h, t.late);
  await ingest(all.h, [], [t.mark]);
  return result(all, t.mark.tool);
}

/** The result of a turn whose late rows came after its first calls had their numbers: a later call is added at the end of the text. */
async function numbered(t: Turn) {
  const all = await archiving();
  await ingest(all.h, t.rows, [t.mark]);
  await all.h.service.settle();
  await ingest(all.h, t.late);
  return result(all, t.mark.tool);
}

describe("rows that arrive between two windows", () => {
  for (const [form, turn, readers] of [
    ["with a conversation", claudeTurn(), ["buildTimelineOf", "addTurnCalls", "exchangesWithCalls"]],
    ["without a conversation", claudeTurn({}), ["buildTimelineOf", "addTurnCalls", "exchangesForTurn"]],
    ["whose first chat call comes late", { ...claudeTurn({}), late: claudeTurn().late }, ["exchangesForTurn"]],
    ["of a Codex socket", codexTurn(), ["buildTimelineOf", "addTurnCalls", "exchangesWithCalls"]],
  ] as [string, Turn, Reader[]][]) {
    it(`are stored and sent once, as if they were there at the start, in a turn ${form}`, async () => {
      const want = await whole(turn);
      expect(want.records.length).toBeGreaterThan(PAIRS.length - 2);
      const after = want.calls.length > 0 ? await numbered(turn) : want;
      expect({ ...after, text: "", records: after.records.map((r) => r.id) }).toEqual({ ...want, text: "", records: want.records.map((r) => r.id) });
      for (const reader of readers) {
        const all = await archiving();
        const at: number[] = [];
        const seen = inPauses(all.h, (pause) => (at.push(seen.windows.length), pause === 1 ? ingest(all.h, turn.late) : undefined), reader);
        await ingest(all.h, turn.rows, [turn.mark]);
        const got = await result(all, turn.mark.tool);
        expect(at, reader).toEqual([1, 2]);
        expect(seen.windows).toHaveLength(3);
        const expected = reader === "buildTimelineOf" ? want : after;
        for (const part of Object.keys(want) as (keyof typeof want)[]) expect(got[part], `${reader}: ${part}`).toEqual(expected[part]);
      }
    });
  }

  /** The turn `big` after an earlier turn of two rows, in one batch. */
  const withEarlier = (h: Rig, t: Turn) => ingest(h, t.rows, [mark("first", 2), t.mark]);

  it("leave the turn to the next pass, and the earlier turn of the same body goes up once", async () => {
    const { h, lf } = await archiving();
    const t = claudeTurn({});
    const seen = inFirstPause(h, () => ingest(h, t.late), "exchangesForTurn");
    await withEarlier(h, t);
    await h.service.settle();
    const names = new Map(h.store.turnsOf(DEV.userId, 10, 0).map((turn) => [turnTraceId(turn), turn.turnId]));
    expect(seen.pauses).toBe(1);
    expect(lf.bodies.map((body) => [...new Set(body.map((r) => names.get(r.traceId)))])).toEqual([["first"], ["big"]]);
    expect(h.query(h.sessions, "SELECT DISTINCT langfuse_done FROM device_capture_turns")).toEqual([{ langfuse_done: 1 }]);
  });

  it("do not hide that Langfuse took no body of the earlier turn", async () => {
    const { h, lf } = await archiving();
    const t = claudeTurn({});
    lf.sender.send = async () => ({ outcome: "down" });
    inFirstPause(h, () => ingest(h, t.late), "exchangesForTurn");
    await withEarlier(h, t);
    await h.service.settle();
    expect(h.store.blockCount()).toBe(1);
  });

  it("in three passes one after the other hold back no turn for good", async () => {
    const { h, lf } = await archiving();
    const t = claudeTurn({});
    const passes = vi.spyOn(h.service, "exportPass");
    const lists: [string, number][] = [];
    const service = Object.getPrototypeOf(h.service) as { exchangesForTurn(turn: TurnRecord): unknown };
    const list = service.exchangesForTurn;
    vi.spyOn(service, "exchangesForTurn").mockImplementation(function (this: unknown, turn) {
      lists.push([turn.turnId, passes.mock.calls.length]);
      return list.call(this as never, turn);
    });
    const late = [...t.late];
    const next = () => inFirstPause(h, async () => {
      await ingest(h, [late.shift()!]);
      if (late.length > 0) next();
    }, "exchangesForTurn");
    next();
    await ingest(h, [...t.rows, ...call(END + 2, 1, {})], [t.mark, mark("next", END + 3)]);
    await h.service.settle();
    expect(lists).toEqual([["big", 1], ["big", 2], ["big", 3], ["big", 4], ["next", 4]]);
    expect(h.query(h.sessions, "SELECT turn_id, langfuse_done, langfuse_tries FROM device_capture_turns ORDER BY turn_id")).toEqual(["big", "next"].map((turn_id) => ({ turn_id, langfuse_done: 1, langfuse_tries: 0 })));
    expect(lf.records.size).toBe(PAIRS.length + 3);
    expect(h.store.blockCount()).toBe(0);
  });

  it("do not make the list longer when one arrives in every pause", async () => {
    const { h } = await archiving();
    const t = claudeTurn();
    await ingest(h, t.rows, [t.mark]);
    await h.service.settle();
    const seen = inPauses(h, (pause) => (t.late[pause - 1] ? ingest(h, [t.late[pause - 1]!]) : undefined));
    await listNow(h);
    expect([seen.pauses, seen.windows.length]).toEqual([2, 3]);
  });

  it("are in the turn when they take the row ids of rows that were deleted", async () => {
    const t = claudeTurn();
    const want = await whole(t);
    const all = await archiving();
    const { h } = all;
    const rowid = (stream: string) => h.query<{ id: number }>(h.sessions, "SELECT MAX(rowid) AS id FROM device_capture_rows WHERE stream_id = ?", stream)[0]!.id;
    inFirstPause(h, async () => {
      await h.service.ingest(DEV, batch(call(1, 1, {}), [mark("other", 2)], { stream: "stream-2" }), { userKey: "k", serviceId: "default" });
      const newest = rowid("stream-2");
      h.store.deleteTurn(h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: "stream-2", turnId: "other" } as TurnRecord)!);
      await ingest(h, t.late);
      expect(h.query(h.sessions, "SELECT seq FROM device_capture_rows WHERE rowid = ?", newest)).toEqual([{ seq: t.late[1]!.seq }]);
    }, "buildTimelineOf");
    await ingest(h, t.rows, [t.mark]);
    const got = await result(all, "claude");
    expect(got.items).toEqual(want.items);
    expect(got.rows).toEqual(want.rows);
    expect(await readNow(h)).toEqual(allSeqs(t));
  });
});

describe("a turn that changes between two windows", () => {
  it("is not read on when the store is closed", async () => {
    const { h } = await archiving();
    const t = claudeTurn();
    await ingest(h, t.rows, [t.mark]);
    await h.service.settle();
    const { store } = h;
    const list = vi.spyOn(store, "listRowsOfTurn");
    const seen = inFirstPause(h, () => h.close());
    await expect(store.rowsOfTurn(turnNow(h), 0)).rejects.toThrow(/database is not open|statement has been finalized/);
    expect([list.mock.calls.length, seen.windows.length]).toEqual([1, 1]);
  });

  /** The calls of the turn are proved. The late exchange is the newest call, so a move takes its rows first. */
  async function proved(t: Turn, late: boolean) {
    const all = await archiving();
    await ingest(all.h, late ? t.rows : [...t.rows, ...t.late].sort((a, b) => a.seq - b.seq), [t.mark]);
    await all.h.service.settle();
    if (late) await ingest(all.h, t.late);
    await all.h.service.settle();
    await prove(all.h);
    return all;
  }
  /** A new chat of the session brings its text and its rows back. */
  async function chat(h: Rig) {
    await ingest(h, call(END + 2, 1), [mark("next", END + 3)]);
    await h.service.settle();
    await back(h);
  }

  it("is not taken for whole when rows of a later window go to the archive", async () => {
    const t = claudeTurn();
    for (const reader of [undefined, "buildTimelineOf", "exchangesForTurn"] as const) {
      const all = await proved(t, false);
      const { h, lf } = all;
      const items = h.store.itemsOf(turnNow(h));
      const sent = lf.bodies.length;
      const seen = inFirstPause(h, () => cut(all, 2), reader);
      if (!reader) await expect(listNow(h)).rejects.toThrow(RowsGone);
      // A session with a turn that waits for its timeline does not move, so the step is called for a turn that has one.
      else if (reader === "buildTimelineOf") await h.service["buildTimelineOf"](turnNow(h));
      else {
        sql(h, "UPDATE device_capture_turns SET langfuse_done = 0");
        await h.service.exportPass();
      }
      expect([reader, seen.pauses, rowSeqs(h).includes(END)]).toEqual([reader, 1, false]);
      expect(h.store.itemsOf(turnNow(h))).toEqual(items);
      expect(lf.bodies.length).toBe(sent);
      await chat(h);
      expect(await readNow(h)).toEqual(allSeqs(t));
    }
  });

  it("is read whole when rows of an earlier window come back from the archive", async () => {
    const t = claudeTurn();
    const all = await proved(t, true);
    const { h } = all;
    await cut(all, 2);
    expect(allSeqs(t).filter((seq) => !rowSeqs(h).includes(seq))).toEqual([5, 202]);
    const seen = inFirstPause(h, () => chat(h));
    expect(await readNow(h)).toEqual(allSeqs(t));
    expect(seen.windows[0]!.map((r) => r.seq)).not.toContain(5);
  });

  it("is gone for every reader when it is deleted", async () => {
    const t = claudeTurn({});
    for (const reader of [undefined, "rows", "buildTimelineOf", "addTurnCalls", "exchangesForTurn"] as const) {
      const { h, lf } = await archiving();
      const turn = () => h.store.deleteTurn(turnNow(h));
      const named = reader === "rows" ? undefined : reader;
      const seen = named ? inFirstPause(h, turn, named) : undefined;
      await ingest(h, t.rows, [t.mark]);
      const marked = vi.spyOn(h.store, "setLangfuseDone");
      await h.service.settle();
      if (!named) {
        const direct = inFirstPause(h, turn);
        if (reader) expect(await readNow(h)).toEqual([]);
        else await expect(listNow(h)).rejects.toThrow(RowsGone);
        expect(direct.pauses).toBeGreaterThan(0);
        continue;
      }
      await h.service.exportPass();
      expect(seen!.pauses).toBeGreaterThan(0);
      expect(h.query(h.sessions, "SELECT * FROM device_capture_items")).toEqual([]);
      expect([reader, marked.mock.calls.length, lf.bodies.length, rowSeqs(h), h.store.blockCount()]).toEqual([reader, 0, 0, [], 0]);
    }
  });
});

describe("the list of a whole socket", () => {
  afterEach(() => void vi.restoreAllMocks());

  const upgrade = Buffer.from("GET /backend-api/codex/responses HTTP/1.1\r\nsession-id: cx-1\r\n\r\n").toString("base64");
  const ofAgent = (r: CaptureRow) => ({ ...r, agent: AGENT, t: T0 + r.seq }) as CaptureRow;
  /** Rows `from`..`to`: two of each three are messages of the socket `sock`, the third is of another socket. */
  const mixed = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
    .map((seq) => ofAgent(wsMsgRow(seq, "s2c", { type: "response.output_text.delta", delta: `piece ${seq}` }, { ex: seq % 3 === 0 ? "other" : "sock" }) as CaptureRow));
  const ofSock = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i).filter((seq) => seq % 3 !== 0);
  /** The mark of a turn of the socket that ends at `end`. */
  const ends = (turnId: string, end: number) => ({ ...mark(turnId, end), tool: "codex" as const });
  const whole = (h: Rig) => h.store.listRowsOfExchange(turnNow(h), "sock");
  const read = async (h: Rig, list: ListedRow[]) => {
    const seqs: number[] = [];
    for await (const r of h.store.readRows(turnNow(h), list)) seqs.push(r.seq);
    return seqs;
  };

  /** A socket of some windows, its first rows in the history file and the rest in the sessions file. */
  async function inTwoFiles() {
    const h = rig();
    h.open(false);
    await h.send(batch([ofAgent({ ...wsOpenRow(1), req: upgrade }), ...mixed(2, 1600)]));
    h.open(true, { conversations: true });
    await h.send(batch(mixed(1601, 3400), [ends("big", 3400)]));
    return h;
  }

  /** Runs `act` in pause `at` of the next list, which then pauses after each window. */
  function inSocketPause(act: () => unknown, at = 1) {
    const wait = globalThis.setImmediate;
    const seen = { pauses: 0 };
    let now = 0;
    let acting = false;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 50));
    vi.spyOn(globalThis, "setImmediate").mockImplementation(((go: () => void) => wait(async () => {
      if (!acting && ++seen.pauses === at) {
        acting = true;
        try {
          await act();
        } catch (e) {
          failures.push(e);
        }
        acting = false;
      }
      go();
    })) as never);
    return seen;
  }

  it("has the rows of one list over both files in their order, and no row of another socket", async () => {
    const h = await inTwoFiles();
    try {
      const list = await whole(h);
      expect(list.map((r) => r.seq)).toEqual([1, ...ofSock(2, 3400)]);
      expect(list).toEqual(h.store.listRowsOfExchanges(turnNow(h), ["sock"], Number.MAX_SAFE_INTEGER));
      expect(new Set(list.map((r) => r.src))).toEqual(new Set(["main", "other"]));
    } finally {
      h.remove();
    }
  });

  it("fails, and gives no short list, when the second file goes between two windows", async () => {
    for (const [change, act] of [
      ["the store is closed", (h: Rig) => h.store.close()],
      ["the file is detached", (h: Rig) => h.store.connection().exec("DETACH DATABASE other")],
    ] as const) {
      const h = await inTwoFiles();
      try {
        const seen = inSocketPause(() => act(h));
        const outcome = await whole(h).then((list) => `${list.length} rows`, () => "error");
        vi.restoreAllMocks();
        expect([change, seen.pauses, outcome]).toEqual([change, 1, "error"]);
      } finally {
        h.remove();
      }
    }
  });

  it("is the list of its start, or gone, when the rows change between two windows", async () => {
    for (const [change, act] of [
      ["rows arrive", (h: Rig) => h.service.ingest(DEV, batch(mixed(3401, 3700)), { userKey: "k", serviceId: "default" })],
      ["rows are copied to the other file", (h: Rig) => h.store.connection().exec("INSERT OR IGNORE INTO main.device_capture_rows (device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, digest, body) SELECT device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, digest, body FROM other.device_capture_rows")],
    ] as const) {
      const h = await inTwoFiles();
      try {
        const before = await read(h, await whole(h));
        const seen = inSocketPause(() => act(h));
        const list = await whole(h);
        vi.restoreAllMocks();
        expect([change, seen.pauses > 0, await read(h, list)]).toEqual([change, true, before]);
      } finally {
        h.remove();
      }
    }
  });

  it("is gone when its turn is deleted between two windows", async () => {
    const h = await inTwoFiles();
    try {
      const turn = turnNow(h);
      const seen = inSocketPause(() => h.store.deleteTurn(turn));
      await expect(h.store.listRowsOfExchange(turn, "sock")).rejects.toThrow(RowsGone);
      expect(seen.pauses).toBe(1);
    } finally {
      h.remove();
    }
  });

  it("is not read short when a row that was listed goes in a later window", async () => {
    const h = await inTwoFiles();
    try {
      // Row 1700 is listed by the second window.
      inSocketPause(() => h.store.connection().exec("DELETE FROM main.device_capture_rows WHERE seq = 1700"), 2);
      const list = await whole(h);
      vi.restoreAllMocks();
      expect(list.map((r) => r.seq)).toContain(1700);
      await expect(read(h, list)).rejects.toThrow(RowsGone);
    } finally {
      h.remove();
    }
  });

  describe("has a call before a turn", () => {
    const create = { type: "response.create", model: "gpt", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "asked" }] }] };
    const title = { ...create, client_metadata: { thread_source: "thread_title" } };
    const open = (seq = 1) => ofAgent({ ...wsOpenRow(seq), req: upgrade });
    const sent = (seq: number, message: object) => ofAgent(wsMsgRow(seq, "c2s", message) as CaptureRow);
    const got = (seq: number) => ofAgent(wsMsgRow(seq, "s2c", { type: "response.completed", response: { id: `r${seq}` } }) as CaptureRow);
    const asks = (h: Rig) => (h.service as unknown as { hasEarlierCalls(t: TurnRecord, ex: string): boolean }).hasEarlierCalls(h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId: "next" } as TurnRecord)!, "sock");

    /** A turn with `first` on the socket, then a turn `next`. */
    async function twoTurns(first: object, o: { history?: boolean; waits?: boolean } = {}) {
      const h = rig();
      if (o.history) {
        // The request is stored before the sessions file is on, so its row stays in the history file.
        h.open(false);
        await h.send(batch([open(), sent(2, first)]));
      }
      h.open(true, { conversations: true });
      if (o.waits) vi.spyOn(h.store, "dueTurns").mockReturnValue([]);
      await h.send(batch([...(o.history ? [] : [open(), sent(2, first)]), got(3)], [ends("first", 3)]));
      await h.send(batch([sent(4, title), got(5)], [ends("next", 5)]));
      return h;
    }

    it("asks about the rows of its own process only, when two processes have a socket of the same name", async () => {
      const h = rig();
      try {
        h.open(true, { conversations: true });
        const of = (pid: number) => (r: CaptureRow) => ({ ...r, agent: null, pid }) as CaptureRow;
        const mine = (turnId: string, end: number, pid: number) => ({ ...ends(turnId, end), key: { pid } });
        const turn = (turnId: string) => h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId } as TurnRecord)!;
        const answer = (turnId: string, upTo: number) => {
          const listed = h.store.listRowsOfExchanges(turn(turnId), ["sock"], upTo).map((r) => r.seq);
          return [listed, h.store.exchangeStart(turn(turnId), "sock", upTo)];
        };
        // Process 8 asks for a chat; process 7 asks for a title, which is no call.
        await h.send(batch([of(8)(open(1)), of(7)(open(2)), of(8)(sent(3, create)), of(8)(got(4)), of(7)(sent(5, title)), of(7)(got(6))], [mine("other", 4, 8), mine("first", 6, 7)]));
        expect(answer("first", 6)).toEqual([[2, 5, 6], { first: 2, call: false }]);
        expect(answer("other", 6)).toEqual([[1, 3, 4], { first: 1, call: true }]);
        await h.send(batch([of(7)(sent(7, create)), of(7)(got(8))], [mine("next", 8, 7)]));
        expect(answer("next", 8)).toEqual([[2, 5, 6, 7, 8], { first: 2, call: true }]);
        expect((await h.store.listRowsOfExchange(turn("next"), "sock")).map((r) => r.seq)).toEqual([2, 5, 6, 7, 8]);
      } finally {
        h.remove();
      }
    });

    for (const [what, first, o, want] of [
      ["in the sessions file", create, {}, true],
      ["in the history file", create, { history: true }, true],
      ["when only a turn that waits for the step holds a row", title, { waits: true }, true],
      ["when no earlier request is one", title, {}, false],
    ] as const) {
      it(`${want ? "says yes" : "says no"}: ${what}`, async () => {
        const h = await twoTurns(first, o);
        try {
          if ("history" in o) expect(h.query(h.sessions, "SELECT seq FROM device_capture_rows WHERE seq = 2")).toEqual([]);
          expect(asks(h)).toBe(want);
        } finally {
          h.remove();
        }
      });
    }
  });
});
