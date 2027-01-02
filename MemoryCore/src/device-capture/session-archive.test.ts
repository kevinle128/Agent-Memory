/** The text of a quiet session leaves Core for one object: what moves, what stays, and what every old turn does after it. */

import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCaptureArchive } from "../utils/env-config.js";
import { openSession, proofOfPieces } from "./archive-object.js";
import { READ_ALL } from "./read-access.js";
import { s3Call, s3Store } from "./s3-client.js";
import { ARCHIVE, DAY, MIN, SESSION, archived, archiving, back, bodies, call, cleanUp, conversations, count, day, openArchived, pieces, prove, quiet, rowSeqs, say, sql, textOf, weekLater } from "./archive-test-support.js";
import { AGENT, batch, DEV, mark, sha, STREAM, T0, type Rig } from "./sessions-test-support.js";
import type { CaptureRow } from "./store.js";
import { claudeSse, httpRequest, httpResponse, wsMsgRow, wsOpenRow } from "./test-support.js";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await cleanUp();
});

/** What a session that stayed in Core looks like. */
const untouched = (h: Rig, objects: { held: Map<string, Buffer> }) => {
  expect([pieces(h), rowSeqs(h), objects.held.size, archived(h)]).toEqual([2, [1, 2, 3, 4], 0, []]);
  expect(h.store.conversationPlace(1)).toBe("core");
};

describe("the move of a quiet session", () => {
  it("puts its text and rows into one object, and keeps in Core what Core reads itself", async () => {
    const { h, objects } = await quiet();
    const before = { rows: await h.rows(), history: (await h.read()).history, text: await textOf(h) };
    await weekLater(h);
    expect([pieces(h), rowSeqs(h), count(h, "device_capture_turn_calls")]).toEqual([0, [], 2]);
    const [[path, body]] = [...objects.held] as [[string, Buffer]];
    expect(path).toMatch(/^area\/[0-9a-f]{64}$/);
    const object = await openSession(body, 2);
    expect(Buffer.concat(object.pieces.map((p) => p.text)).toString()).toBe(before.text);
    expect(await Promise.all(object.rows.map(async (r) => ({ seq: r.seq, hash: sha(JSON.stringify(await openArchived(object, r))) })))).toEqual(before.rows.map((r) => ({ seq: r.seq, hash: r.hash })));
    expect(archived(h)).toEqual([{ conversation: 1, path, hash: proofOfPieces(object.pieces), moved_at: h.now, delete_day: day(h.now + 30 * DAY) }]);
    expect(conversations(h)).toEqual([{ current_cursor: 2, langfuse_cursor: 2, delete_day: null }]);
    expect(h.store.conversationPlace(1)).toBe("s3");
    expect((await h.read()).history).toEqual(before.history);
  });

  it("waits until the day of the session has passed", async () => {
    const { h, objects } = await quiet();
    // The last call was on the first day, so the day of the session is the eighth.
    h.now = T0 + 7 * DAY;
    await h.service.runRetention();
    untouched(h, objects);
    h.now = T0 + 8 * DAY;
    await h.service.runRetention();
    expect(pieces(h)).toBe(0);
  });

  const notYet: [string, (h: Rig, all: Awaited<ReturnType<typeof quiet>>) => void][] = [
    ["a call that Langfuse is not proved to hold", (h) => sql(h, "UPDATE device_capture_conversations SET langfuse_cursor = 1")],
    ["a turn of its calls that waits for the step of the conversations", (h) => sql(h, `INSERT INTO device_capture_conversation_due VALUES ('${DEV.deviceId}', '${STREAM}', 't1')`)],
    ["a turn of its calls without a timeline", (h) => sql(h, "UPDATE device_capture_turns SET timeline_done = 0 WHERE turn_id = 't1'")],
    ["a team without Langfuse", (h) => ((h.connection = undefined), h.open(true, ARCHIVE))],
    ["no answer from Langfuse", (_h, { lf }) => void (lf.down = true)],
    ["a move that is switched off", (h) => ((h.archive!.move = false), h.open(true, ARCHIVE))],
  ];
  for (const [what, make] of notYet) {
    it(`leaves a session with ${what}`, async () => {
      const all = await quiet();
      make(all.h, all);
      const before = conversations(all.h);
      await weekLater(all.h);
      untouched(all.h, all.objects);
      expect(conversations(all.h)).toEqual(before);
    });
  }

  const unequal: [string, (lf: Awaited<ReturnType<typeof quiet>>["lf"]) => void][] = [
    ["a record without a proof", (lf) => delete lf.conversations()[0]!.metadata.proof],
    ["another text", (lf) => void (lf.conversations()[0]!.input = lf.conversations()[0]!.input!.replace("invented", "invented!"))],
    ["another answer of a call", (lf) => void (lf.calls()[0]!.output = "something else")],
    ["a call that is not there", (lf) => void lf.records.delete(lf.calls()[1]!.id)],
  ];
  for (const [what, spoil] of unequal) {
    it(`sends again when Langfuse holds ${what}, and moves at the next run`, async () => {
      const { h, lf, objects } = await quiet();
      spoil(lf);
      await weekLater(h);
      expect([pieces(h), objects.held.size]).toEqual([2, 0]);
      expect(conversations(h)).toMatchObject([{ current_cursor: 2, langfuse_cursor: 0 }]);
      // The export finds the lost proof at its next pass, and sends when the quiet time has passed.
      await prove(h);
      await prove(h);
      await h.service.runRetention();
      expect([pieces(h), objects.held.size]).toEqual([0, 1]);
    });
  }

  it("moves once Langfuse has merged two copies of a call, whichever of them it answered before", async () => {
    const { h, lf, objects } = await quiet();
    const call1 = lf.calls()[0]!;
    lf.unmerged.push({ ...call1, output: "an older answer", endTime: "2999-01-01" });
    await weekLater(h);
    expect([pieces(h), objects.held.size]).toEqual([2, 0]);
    await prove(h);
    await prove(h);
    lf.unmerged.length = 0;
    await h.service.runRetention();
    expect([pieces(h), objects.held.size]).toEqual([0, 1]);
  });

  it("keeps the text and sends nothing when the record differs and a row of a call is gone for good", async () => {
    const { h, lf, objects } = await quiet();
    // As after a way back from Langfuse, which brings no rows.
    sql(h, "DELETE FROM device_capture_rows WHERE seq IN (1, 2)");
    lf.conversations()[0]!.input = "{}";
    const sent = lf.bodies.length;
    await weekLater(h);
    await prove(h);
    expect([pieces(h), objects.held.size, lf.bodies.length]).toEqual([2, 0, sent]);
    expect(conversations(h)).toMatchObject([{ current_cursor: 2, langfuse_cursor: 2 }]);
    expect(h.logs.filter((l) => l.includes("Langfuse does not hold"))).toHaveLength(1);
  });

  it("changes nothing when the object cannot be written, or does not read back as it was made", async () => {
    const { h, objects } = await quiet();
    objects.before = (what) => {
      if (what === "put") throw new Error("S3 PUT: HTTP 503");
    };
    await weekLater(h);
    untouched(h, objects);
    objects.before = (what, key) => {
      if (what === "get") objects.held.get(key)![10]! ^= 1;
    };
    await h.service.runRetention();
    untouched(h, objects);
  });

  /** A chat of the session that is being moved, and one of another session. */
  const twoChats = async (h: Rig) => {
    await h.send(batch(call(5, 5), [mark("t3", 6)]));
    await h.send(batch(call(7, 1, { "x-claude-code-session-id": "s-2" }), [mark("t4", 8)]));
    expect([pieces(h), count(h, "device_capture_conversations")]).toEqual([4, 2]);
  };

  for (const who of ["the store", "Langfuse"] as const) {
    it(`holds no lock while ${who} answers: a chat of this and of another session goes in, and the move gives up`, async () => {
      const { h, lf, objects } = await quiet();
      const once = async () => {
        objects.before = lf.before = undefined;
        await twoChats(h);
      };
      if (who === "Langfuse") lf.before = once;
      else objects.before = (what) => (what === "put" ? once() : undefined);
      await weekLater(h);
      expect([pieces(h), rowSeqs(h).length, objects.held.size, archived(h)]).toEqual([4, 8, 0, []]);
    });
  }

  it("moves over the object that a stop before the transaction left", async () => {
    const { h, objects } = await quiet();
    vi.spyOn(h.store, "moveToArchive").mockImplementationOnce(() => {
      throw new Error("the process stops");
    });
    // A stopped process removes nothing.
    objects.before = (what) => {
      if (what === "delete") throw new Error("the process stops");
    };
    await weekLater(h);
    expect([pieces(h), objects.held.size, archived(h)]).toEqual([2, 1, []]);
    objects.before = undefined;
    await h.service.runRetention();
    expect([pieces(h), objects.held.size, archived(h).length]).toEqual([0, 1, 1]);
  });

  it("gives up when a reply arrives for an exchange that was to leave", async () => {
    const { h, objects } = await quiet();
    objects.before = async (what) => {
      if (what !== "get") return;
      objects.before = undefined;
      const late: CaptureRow = { seq: 5, t: T0 + 5, kind: "res", ex: "e1", tool: "claude", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, claudeSse("late")).toString("base64") };
      await h.send(batch([late]));
    };
    await weekLater(h);
    expect([pieces(h), rowSeqs(h), objects.held.size, archived(h)]).toEqual([2, [1, 2, 3, 4, 5], 0, []]);
  });

  it("gives up when an exchange that was to leave has another row than the object", async () => {
    const { h, objects } = await quiet();
    objects.before = (what) => {
      if (what !== "get") return;
      const columns = "device_id, stream_id, user_id, kind, tool, ex, agent_key, pid, t, body, digest";
      sql(h, `INSERT INTO device_capture_rows (seq, ${columns}) SELECT 5, ${columns} FROM device_capture_rows WHERE seq = 2`);
    };
    await weekLater(h);
    expect([pieces(h), rowSeqs(h), objects.held.size, archived(h)]).toEqual([2, [1, 2, 3, 4, 5], 0, []]);
  });

  it("gives up when a proof was lost and won again while it waited", async () => {
    const { h, objects } = await quiet();
    const answers = h.query<{ n: number; answer_sha256: string }>(h.sessions, "SELECT n, answer_sha256 FROM device_capture_conversation_pieces");
    objects.before = (what) => {
      if (what !== "get") return;
      h.store.unproveCall(DEV.deviceId, STREAM, 1);
      sql(h, "UPDATE device_capture_conversations SET langfuse_cursor = 2");
      for (const a of answers) sql(h, `UPDATE device_capture_conversation_pieces SET answer_sha256 = '${a.answer_sha256}' WHERE n = ${a.n}`);
    };
    await weekLater(h);
    untouched(h, objects);
  });

  it("puts a row in pieces into the object whole, and gives the pieces back", async () => {
    const { h, objects } = await inPieces();
    expect(bodies(h)[0]!.body[0]).toBe(2);
    expect(count(h, "device_capture_row_pieces")).toBeGreaterThan(0);
    const before = { rows: await h.rows(), text: await textOf(h) };
    await weekLater(h);
    expect([pieces(h), rowSeqs(h), count(h, "device_capture_row_pieces")]).toEqual([0, [], 0]);
    const object = await openSession([...objects.held.values()][0]!, 1);
    expect(object.rows[0]!.body[0]).not.toBe(2);
    expect(Buffer.concat(object.pieces.map((p) => p.text)).toString()).toBe(before.text);
    expect(sha(JSON.stringify(await openArchived(object, object.rows[0]!)))).toBe(before.rows[0]!.hash);
  });
});

/** A session of one turn whose request is stored in pieces, proved. */
async function inPieces() {
  const all = await archiving({ ...ARCHIVE, rowPieces: true });
  // A compressed body is not the tail of its row, so the row is stored in pieces and not as ranges.
  const body = gzipSync(JSON.stringify({ model: "m", max_tokens: 100, messages: [{ role: "user", content: randomBytes(60_000).toString("base64") }] }));
  const request: CaptureRow = { ...call(1, 1)[0]!, raw: httpRequest("/v1/messages", null, { ...SESSION, "content-encoding": "gzip" }, body).toString("base64") };
  await all.h.send(batch([request, call(1, 1)[1]!], [mark("t1", 2)]));
  await prove(all.h);
  return all;
}

// ── Codex over a socket ──────────────────────────────────────────────────────────────────────────

const item = (text: string, role = "user") => ({ type: "message", role, content: [{ type: "input_text", text: `${text} `.repeat(100) }] });
const create = (text: string) => ({ type: "response.create", model: "m", input: [item(text)] });
const reply = (id: string) => [{ type: "response.created", response: { id } }, { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${id}` }] } }, { type: "response.completed", response: { id } }];
const upgrade = (): CaptureRow => ({ ...wsOpenRow(1, { deflate: true }), agent: AGENT, req: Buffer.from("GET /backend-api/codex/responses HTTP/1.1\r\nsession-id: s-1\r\n\r\n").toString("base64") });
const codexMark = (turnId: string, endSeq: number) => ({ ...mark(turnId, endSeq), tool: "codex" as const });
const socket = (from: number, messages: unknown[]): CaptureRow[] => messages.map((m, i) => ({ ...wsMsgRow(from + i, (m as { type: string }).type === "response.create" ? "c2s" : "s2c", m), agent: AGENT }));

/** Two turns on one socket, a chat call each: rows 2 and 6 are the requests. */
async function oneSocket(h: Rig, second: unknown = create("second"), between: () => void = () => {}) {
  await h.send(batch([upgrade(), ...socket(2, [create("first"), ...reply("r1")])], [codexMark("t1", 5)]));
  between();
  await h.send(batch(socket(6, [second, ...reply("r2")]), [codexMark("t2", 9)]));
  await prove(h);
}

describe("the move of a session that ran over a socket", () => {
  it("takes a socket whose requests are all calls of the session", async () => {
    const { h, objects } = await archiving();
    await oneSocket(h);
    await weekLater(h);
    expect([pieces(h), rowSeqs(h)]).toEqual([0, []]);
    const object = await openSession([...objects.held.values()][0]!, 2);
    expect(object.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("leaves a socket with a request that is in no conversation, with every row readable", async () => {
    const { h, objects } = await archiving();
    await oneSocket(h);
    await h.send(batch(socket(10, [{ type: "response.create", model: "m" }, ...reply("r3")]), [codexMark("t3", 13)]));
    await prove(h);
    const before = await h.rows();
    await weekLater(h);
    expect([pieces(h), rowSeqs(h).length]).toEqual([0, 13]);
    expect((await openSession([...objects.held.values()][0]!, 2)).rows).toEqual([]);
    expect(await h.rows()).toEqual(before);
    expect(bodies(h).filter((r) => r.body[0] === 3)).toEqual([]);

    // A late reply for a call of the moved conversation: its cursor stays, or the next chat would begin from zero.
    expect(h.store.unproveCall(DEV.deviceId, STREAM, 2)).toBe(false);
    expect(h.store.keepCall("another-trace", DEV.deviceId, STREAM, 2)).toBeDefined();
    expect(h.query(h.sessions, "SELECT COUNT(*) AS n FROM device_capture_turn_calls WHERE trace_id = 'another-trace'")).toEqual([{ n: 0 }]);
    expect(h.store.conversationPlace(1)).toBe("s3");

    // All its rows are there, so it can be taken apart and built again; the object then has no row and is left over.
    expect(await h.store.takeApart(1)).toBe(true);
    expect([archived(h), h.store.conversationPlace(1)]).toEqual([[], "core"]);
  });

  it("removes the object of a session that a late mark took apart and gave to another user", async () => {
    const { h, objects } = await archiving();
    // The request without input is in no conversation, so the socket stays in Core with every row.
    await h.send(batch([upgrade(), ...socket(2, [create("first"), ...reply("r1"), { type: "response.create", model: "m" }, ...reply("r3")])], [codexMark("later", 9)]));
    await prove(h);
    await weekLater(h);
    const [old] = archived(h);
    expect([pieces(h), rowSeqs(h).length, objects.held.has(old!.path)]).toEqual([0, 9, true]);

    await h.send(batch([], [codexMark("earlier", 5)], { id: "late", from: 10, to: 9 }), { deviceId: DEV.deviceId, userId: "user-b" });
    await h.drain();
    expect([archived(h), h.query(h.sessions, "SELECT user_id, langfuse_cursor FROM device_capture_conversations ORDER BY id")]).toEqual([[], [{ user_id: "user-a", langfuse_cursor: 0 }, { user_id: "user-b", langfuse_cursor: 0 }]]);
    await h.service.runRetention();
    expect(objects.held.has(old!.path)).toBe(false);
  });

  it("leaves a socket that began in the history file, with every row readable", async () => {
    const { h, objects } = await archiving();
    h.open(false, {});
    await h.send(batch([upgrade()]));
    h.open(true, ARCHIVE);
    await h.send(batch(socket(2, [create("first"), ...reply("r1")]), [codexMark("t1", 5)]));
    await h.send(batch(socket(6, [create("second"), ...reply("r2")]), [codexMark("t2", 9)]));
    await prove(h);
    const before = await h.rows();
    await weekLater(h);
    expect([pieces(h), rowSeqs(h).length]).toEqual([0, 8]);
    expect((await openSession([...objects.held.values()][0]!, 2)).rows).toEqual([]);
    expect(await h.rows()).toEqual(before);
  });

  it("leaves a socket that holds calls of two conversations when one of them moves", async () => {
    const { h, objects } = await archiving();
    // The second turn is of another team, which has no Langfuse: its conversation is never proved.
    await oneSocket(h, create("second"), () => (h.team = "team-2"));
    expect(count(h, "device_capture_conversations")).toBe(2);
    const before = await h.rows();
    await weekLater(h);
    expect([pieces(h), rowSeqs(h).length, objects.held.size]).toEqual([1, 9, 1]);
    expect(await h.rows()).toEqual(before);
    expect(bodies(h).filter((r) => r.body[0] === 3).map((r) => r.seq)).toEqual([6]);
  });
});

// ── a stop in the middle, and old turns ──────────────────────────────────────────────────────────

/** A move that stops after its transaction and after the first raw row. */
async function stopped(all: Awaited<ReturnType<typeof quiet>>) {
  const { h } = all;
  const remove = h.store.deleteArchivedRows.bind(h.store);
  vi.spyOn(h.store, "deleteArchivedRows").mockImplementationOnce((id, rows) => {
    remove(id, rows.slice(0, 1));
    throw new Error("the process stops");
  });
  await weekLater(h);
  expect([pieces(h), archived(h)]).toMatchObject([0, [{ moved_at: null }]]);
}

describe("a stop in the middle of a move", () => {
  for (const settings of ["on", "off"] as const) {
    it(`is ended by the next daily run, with the settings ${settings}`, async () => {
      const all = await quiet();
      const { h, objects } = all;
      await stopped(all);
      expect(rowSeqs(h)).toEqual([1, 2, 3]);
      vi.restoreAllMocks();
      h.archive!.move = settings === "on";
      h.open(true, { ...ARCHIVE, sessionArchive: settings === "on" });
      await h.service.runRetention();
      expect([rowSeqs(h), objects.held.size]).toEqual([[], 1]);
      expect(archived(h)).toMatchObject([{ moved_at: h.now }]);
    });
  }

  it("ends the move of a socket from the frames that are left", async () => {
    const { h } = await archiving();
    await oneSocket(h);
    await stopped({ h } as Awaited<ReturnType<typeof quiet>>);
    expect(rowSeqs(h)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    vi.restoreAllMocks();
    await h.service.runRetention();
    expect(rowSeqs(h)).toEqual([]);
  });

  it("does not let takeApart build from a request that can be opened and has lost its reply", async () => {
    const all = await inPieces();
    await stopped(all);
    expect(rowSeqs(all.h)).toEqual([1]);
    expect(await all.h.store.takeApart(1)).toBe(false);
    expect(archived(all.h)).toHaveLength(1);
  });

  it("gives the raw rows of its turns without the requests that cannot be opened", async () => {
    const all = await quiet();
    await stopped(all);
    const { lines } = await all.h.service.exportAll(DEV.userId, READ_ALL, { offset: 0 });
    const seqs = lines.flatMap((l) => (JSON.parse(l) as { rows: { seq: number }[] }).rows.map((r) => r.seq));
    // Rows 1 and 3 are requests stored as ranges of the text that left, and row 4 is removed.
    expect(seqs).toEqual([2]);
  });

  it("does not let takeApart open a request whose text left Core", async () => {
    const all = await quiet();
    const { h } = all;
    await stopped(all);
    const before = bodies(h);
    expect(before.filter((r) => r.body[0] === 3).length).toBeGreaterThan(0);
    expect(await h.store.takeApart(1)).toBe(false);
    expect(bodies(h)).toEqual(before);
    expect(archived(h)).toHaveLength(1);
  });
});

describe("an old turn after the move", () => {
  const late = (seq: number): CaptureRow => ({ seq, t: T0 + seq, kind: "res", ex: "e1", tool: "claude", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, claudeSse("late")).toString("base64") });
  const t1 = (h: Rig) => h.query<{ timeline_done: number; langfuse_done: number; rev: number }>(h.sessions, "SELECT timeline_done, langfuse_done, rev FROM device_capture_turns WHERE turn_id = 't1'")[0]!;

  /** A turn that ends before the first one arrives late, so the first one is built again. */
  const lateMark = (h: Rig, from = 5) => h.send(batch([], [mark("t0", 1)], { id: "late", from, to: from - 1 }));
  const oldTurns = async (h: Rig) => (await h.read()).history.turns.filter((t: { turn_id: string }) => t.turn_id !== "t0");

  it("keeps its items when a late mark opens it again", async () => {
    const { h } = await quiet();
    await weekLater(h);
    const before = { turns: await oldTurns(h), rev: t1(h).rev, l0: [...h.l0] };
    expect(before.l0.length).toBeGreaterThan(0);
    const read = vi.spyOn(h.service, "rowsForTurn");
    await lateMark(h);
    expect(read.mock.calls.map(([turn]) => turn.turnId)).not.toContain("t1");
    expect(t1(h).rev).toBeGreaterThan(before.rev);
    expect(t1(h).timeline_done).toBe(1);
    expect(await oldTurns(h)).toEqual(before.turns);
    expect([...h.l0]).toEqual(before.l0);
    expect(conversations(h)).toMatchObject([{ langfuse_cursor: 2 }]);
    expect(h.store.conversationPlace(1)).toBe("s3");
  });

  it("keeps its items when a move ends while its rows are read", async () => {
    const { h } = await quiet();
    const before = (await h.read()).history;
    const read = h.service.rowsForTurn.bind(h.service);
    vi.spyOn(h.service, "rowsForTurn").mockImplementationOnce(async (turn) => {
      const rows = await read(turn);
      // What a move does: the text goes, then the rows.
      sql(h, "DELETE FROM device_capture_conversation_pieces; DELETE FROM device_capture_rows");
      return rows.slice(0, 0);
    });
    await h.send(batch([late(5)]));
    expect((await h.read()).history).toEqual(before);
    expect(t1(h).timeline_done).toBe(1);
  });

  it("is not sent again the old way when the conversations are switched off after the move", async () => {
    const { h, lf } = await quiet();
    await weekLater(h);
    h.archive!.move = false;
    h.open(true, {});
    const sent = lf.bodies.length;
    await lateMark(h);
    h.now += 5 * MIN;
    await h.service.exportPass();
    expect([lf.bodies.length, t1(h).langfuse_done]).toEqual([sent, 1]);
  });

  // The conversations are then in the file that takes no writes.
  it("keeps its items and sends nothing with the sessions file and every capture setting switched off", async () => {
    const { h, lf } = await quiet();
    await weekLater(h);
    const before = await oldTurns(h);
    const sent = lf.bodies.length;
    h.archive!.move = false;
    h.open(false, {});
    await h.send(batch([late(5)]));
    await lateMark(h, 6);
    await h.drain();
    h.now += 5 * MIN;
    await h.service.exportPass();
    expect(await oldTurns(h)).toEqual(before);
    expect(lf.bodies.length).toBe(sent);
  });
});

describe("the settings of the archive", () => {
  const six = { ENDPOINT: "http://127.0.0.1:1", REGION: "r", BUCKET: "b", PREFIX: "p", ACCESS_KEY: "a", SECRET_KEY: "s" };
  const env = (o: Record<string, string>) => {
    for (const name of ["CAPTURE_SESSION_ARCHIVE", "CAPTURE_ARCHIVE_EXPIRY", ...Object.keys(six).map((k) => `CAPTURE_ARCHIVE_${k}`)]) vi.stubEnv(name, o[name] ?? "");
  };
  const values = (skip = "") => Object.fromEntries(Object.entries(six).filter(([k]) => k !== skip).map(([k, v]) => [`CAPTURE_ARCHIVE_${k}`, v]));

  it("is off with nothing set", () => {
    env({});
    expect(resolveCaptureArchive(false)).toEqual({ move: false, expiry: false });
  });

  it("gives the store whenever the six values are there, also with both settings off", () => {
    env(values());
    expect(resolveCaptureArchive(false)).toEqual({ move: false, expiry: false, store: { endpoint: six.ENDPOINT, region: "r", bucket: "b", prefix: "p", accessKey: "a", secretKey: "s" } });
    env({ ...values(), CAPTURE_SESSION_ARCHIVE: "on", CAPTURE_ARCHIVE_EXPIRY: "on" });
    expect(resolveCaptureArchive(true)).toMatchObject({ move: true, expiry: true });
  });

  it("refuses the start without what a setting needs, and names no value", () => {
    env({ ...values(), CAPTURE_SESSION_ARCHIVE: "on" });
    expect(() => resolveCaptureArchive(false)).toThrow("CAPTURE_SESSION_ARCHIVE=on needs CAPTURE_CONVERSATION_EXPORT=on");
    for (const missing of Object.keys(six)) {
      env({ ...values(missing), CAPTURE_SESSION_ARCHIVE: "on" });
      expect(() => resolveCaptureArchive(true)).toThrow(`CAPTURE_ARCHIVE_${missing}`);
    }
    env({ ...values(), CAPTURE_ARCHIVE_EXPIRY: "on" });
    expect(() => resolveCaptureArchive(true)).toThrow("CAPTURE_ARCHIVE_EXPIRY=on needs CAPTURE_SESSION_ARCHIVE=on");
  });

  it("makes no table when the archive is off", async () => {
    const { h, objects } = await quiet({ conversations: true, conversationExport: true });
    // As the server does with the setting off: no table and no move, with the values of the store still there.
    h.archive!.move = false;
    h.open(true, { conversations: true, conversationExport: true });
    let asked = 0;
    objects.before = () => void asked++;
    await weekLater(h);
    expect(asked).toBe(0);
    expect(h.query(h.sessions, "SELECT name FROM sqlite_master WHERE name LIKE 'device_capture_archived%'")).toEqual([]);
    expect(h.store.conversationPlace(1)).toBe("core");
  });
});

// As s3-real.test.ts: skipped unless TEST_S3_ENDPOINT, TEST_S3_ACCESS_KEY and TEST_S3_SECRET_KEY name a server.
const real = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? "",
  region: "us-east-1",
  bucket: `archive-move-${randomBytes(4).toString("hex")}`,
  accessKey: process.env.TEST_S3_ACCESS_KEY ?? "",
  secretKey: process.env.TEST_S3_SECRET_KEY ?? "",
};

describe.skipIf(!real.endpoint)("the move against a real S3 server", () => {
  it("writes the object, reads it back and only then gives the text up", async () => {
    const { h } = await quiet();
    expect((await s3Call(real, "PUT", "")).status).toBe(200);
    const store = s3Store(real);
    h.archive!.objects = store;
    h.open(true, ARCHIVE);
    const text = await textOf(h);
    await weekLater(h);
    const names = await store.list("area/");
    expect(names).toHaveLength(1);
    const object = await openSession((await store.get(names[0]!))!, 2);
    expect(Buffer.concat(object.pieces.map((p) => p.text)).toString()).toBe(text);
    expect([pieces(h), rowSeqs(h)]).toEqual([0, []]);
  });
});

describe("the questions about the records of the calls", () => {
  /** Of each question about call records: how many ids it names, and whether it names a time. */
  const callQuestions = (lf: Awaited<ReturnType<typeof quiet>>["lf"]) =>
    lf.requests.filter((r) => r.query.get("type") === "GENERATION").map((r) => [[JSON.parse(r.query.get("filter")!)[0].value].flat().length, r.query.has("fromStartTime")]);
  /** A session of `turns` turns that Langfuse is proved to hold, with no question counted yet. */
  async function proved(turns: number) {
    const all = await archiving();
    await say(all.h, turns);
    await prove(all.h);
    expect(conversations(all.h)).toMatchObject([{ current_cursor: turns, langfuse_cursor: turns }]);
    all.lf.requests.length = 0;
    return all;
  }
  const record = (all: Awaited<ReturnType<typeof quiet>>, n: number) => all.lf.calls().find((c) => c.metadata.call === String(n))!;

  it("asks for them in groups of 50, from a day before the first turn of a group to a day after its last", async () => {
    const all = await proved(60);
    await weekLater(all.h);
    expect([pieces(all.h), all.objects.held.size]).toEqual([0, 1]);
    expect(callQuestions(all.lf)).toEqual([[50, true], [10, true]]);
    const group = all.lf.requests.find((r) => r.query.get("type") === "GENERATION")!.query;
    // Turn k ends at T0 + 20 k.
    expect([group.get("fromStartTime"), group.get("toStartTime")]).toEqual([new Date(T0 + 20 - DAY).toISOString(), new Date(T0 + 1000 + DAY).toISOString()]);
  });

  it("asks alone for one that the second group did not give, and only then says that it is not there", async () => {
    const all = await proved(60);
    all.lf.records.delete(record(all, 56).id);
    await weekLater(all.h);
    expect([pieces(all.h), all.objects.held.size]).toEqual([60, 0]);
    expect(callQuestions(all.lf)).toEqual([[50, true], [10, true], [1, false]]);
    expect(conversations(all.h)).toMatchObject([{ langfuse_cursor: 0 }]);
  });

  it("stops at the first one that is not there", async () => {
    const all = await proved(60);
    all.lf.records.delete(record(all, 2).id);
    await weekLater(all.h);
    expect([pieces(all.h), all.objects.held.size]).toEqual([60, 0]);
    expect(callQuestions(all.lf)).toEqual([[50, true], [1, false]]);
  });

  it.each([
    ["one turn is not there", "turn_id = 't1'", [[1, true], [1, false]]],
    ["no turn is there", "1", [[1, false], [1, false]]],
  ])("leaves a call without a turn out of its group and asks alone for it, when %s", async (_name, where, questions) => {
    const all = await proved(2);
    await weekLater(all.h);
    // A move needs each turn: only the way back from Langfuse can meet a call without one.
    sql(all.h, `DELETE FROM device_capture_turns WHERE ${where}`);
    all.objects.held.clear();
    all.lf.requests.length = 0;
    await say(all.h, 3, 3);
    await back(all.h);
    expect(callQuestions(all.lf)).toEqual(questions);
    expect(pieces(all.h)).toBe(3);
  });

  it("finds one that starts far from the turns of its group", async () => {
    const all = await proved(2);
    record(all, 1).start = T0 - 30 * DAY;
    await weekLater(all.h);
    expect([pieces(all.h), all.objects.held.size]).toEqual([0, 1]);
    expect(callQuestions(all.lf)).toEqual([[2, true], [1, false]]);
  });
});
