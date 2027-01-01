/** A turn of a long conversation is read with each piece of the conversation unzipped once. */

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { packConversationRow } from "./conversation.js";
import { batch, DEV, mark, rig, type Rig } from "./sessions-test-support.js";
import type { CaptureRow, TurnRecord } from "./store.js";

const counted = vi.hoisted(() => ({ unzips: 0 }));
vi.mock("node:zlib", async (load) => {
  const zlib = await load<typeof import("node:zlib")>();
  const gunzip = (...args: unknown[]) => (counted.unzips++, (zlib.gunzip as (...a: unknown[]) => void)(...args));
  return { ...zlib, default: zlib, gunzip };
});

const CALLS = 4000;
const TURN = 200;
const HEAD = Buffer.from("POST /v1/messages HTTP/1.1\r\n\r\n");
/** The request rows of the turn hold the numbers 1, 3, 5 and so on; each reply stands behind its request. */
const seqOf = (i: number) => 2 * i + 1;

const rigs: Rig[] = [];
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

/**
 * Writes a conversation of `CALLS` calls whose numbers follow `after`, and stores the rows `from..TURN` of the turn as ranges
 * of it: they are its last calls. Returns the request that each of those rows must give back.
 */
function converse(h: Rig, word: string, after: number, from = 0): Map<number, string> {
  const db = h.store.connection();
  const expected = new Map<number, string>();
  db.exec("BEGIN");
  const piece = db.prepare("INSERT INTO device_capture_conversation_pieces (conversation, n, at, length, text, ranges, sha256) VALUES (1, ?, ?, ?, ?, ?, ?)");
  const call = db.prepare("INSERT OR REPLACE INTO device_capture_turn_calls (device_id, stream_id, seq, trace_id, conversation, n) VALUES (?, 'stream-1', ?, 't', 1, ?)");
  let text = "";
  for (let k = 1; k <= CALLS; k++) {
    const added = `${k > 1 ? "," : ""}"${word} ${k}"`;
    const at = Buffer.byteLength(text);
    text += added;
    const i = k - (CALLS - TURN) - 1;
    let ranges = "[]";
    let sha256 = "";
    if (i >= from) {
      const request = Buffer.from(`{"messages":[${text}]}`);
      ranges = JSON.stringify([`{"messages":[`, [0, Buffer.byteLength(text)], "]}"]);
      sha256 = createHash("sha256").update(request).digest("hex");
      expected.set(seqOf(i), Buffer.concat([HEAD, request]).toString("base64"));
      const row = { seq: seqOf(i), t: seqOf(i), kind: "req", ex: `e${seqOf(i)}`, tool: "claude" as const, agent: "agent-a", pid: null };
      db.prepare("UPDATE device_capture_rows SET body = ? WHERE seq = ?").run(packConversationRow({ row, head: HEAD, conversation: 1, n: after + k }, request.length), seqOf(i));
      call.run(DEV.deviceId, seqOf(i), after + k);
    }
    piece.run(after + k, at, Buffer.byteLength(added), gzipSync(added), gzipSync(ranges), sha256);
  }
  db.prepare("INSERT OR REPLACE INTO device_capture_conversations (id, user_id, team_id, tool, session_id, subagent_id, started_at, current_cursor, delete_day) VALUES (1, 'user-a', 'team-1', 'claude', 's-1', '', 1, ?, 0)").run(after + CALLS);
  db.exec("COMMIT");
  return expected;
}

/** A turn of `TURN` calls, the last ones of a conversation of `CALLS` calls. */
async function longTurn() {
  const h = rig();
  rigs.push(h);
  h.open(true);
  const rows: CaptureRow[] = [];
  for (let i = 0; i < TURN; i++) {
    const seq = seqOf(i);
    rows.push({ seq, t: seq, kind: "req", ex: `e${seq}`, tool: "claude", agent: "agent-a", pid: null, raw: HEAD.toString("base64") });
    rows.push({ seq: seq + 1, t: seq, kind: "res", ex: `e${seq}`, tool: "claude", agent: "agent-a", pid: null, status: 200, raw: HEAD.toString("base64") });
  }
  await h.service.ingest(DEV, batch(rows, [mark("t1", 2 * TURN)]));
  await h.service.settle();
  // A turn from before the switch is not cut, so the conversation is the one that is written here.
  h.open(true, { conversations: true });
  const expected = converse(h, "message", 0);
  const turn = h.store.turnsOf(DEV.userId, 1, 0)[0]!;
  const requests = async () => (await h.store.listRowsOfTurn(turn, turn.startSeq)).filter((r) => r.kind === "req");
  counted.unzips = 0;
  return { h, turn, requests, expected };
}

const byNumber = (rows: CaptureRow[]) => new Map(rows.filter((r) => r.kind === "req").map((r) => [r.seq, r.raw!]));

describe("a turn of a long conversation", () => {
  it("is read with each piece unzipped once", async () => {
    const { h, turn, requests, expected } = await longTurn();
    const rows: CaptureRow[] = [];
    for await (const row of h.store.readRows(turn, await requests())) rows.push(row);
    expect(byNumber(rows)).toEqual(expected);
    expect(counted.unzips).toBe(CALLS);
  });

  it("unzips each piece once also when each exchange is read by itself, as for the export", async () => {
    const { h, turn, expected } = await longTurn();
    const exchanges = await (h.service as unknown as { exchangesForTurn(t: TurnRecord): Promise<AsyncIterable<CaptureRow>[]> }).exchangesForTurn(turn);
    const rows: CaptureRow[] = [];
    for (const exchange of exchanges) for await (const row of exchange) rows.push(row);
    expect(byNumber(rows)).toEqual(expected);
    // The replies are stored whole, each with an unzip of its own.
    expect(counted.unzips).toBe(CALLS + TURN);
  });

  it("is taken apart with each piece unzipped once", async () => {
    const { h, turn, requests, expected } = await longTurn();
    expect(await h.store.takeApart(1)).toBe(true);
    expect(counted.unzips).toBe(CALLS);
    const rows: CaptureRow[] = [];
    for await (const row of h.store.readRows(turn, await requests())) rows.push(row);
    expect(byNumber(rows)).toEqual(expected);
  });

  it("gives the new text to the rows that are read after the conversation was built again", async () => {
    const { h, turn, requests, expected } = await longTurn();
    const read = h.store.readRows(turn, await requests());
    const rows = [(await read.next()).value!];
    // The first step is read. The conversation is built again with new numbers and a shorter text, so that the rows to come reach
    // no further than what was read before.
    h.store.connection().exec("DELETE FROM device_capture_conversation_pieces; DELETE FROM device_capture_turn_calls");
    const rebuilt = converse(h, "new", CALLS, 64);
    for await (const row of read) rows.push(row);
    expect(byNumber(rows)).toEqual(new Map([...expected].map(([seq, raw]) => [seq, rebuilt.get(seq) ?? raw])));
  });
});
