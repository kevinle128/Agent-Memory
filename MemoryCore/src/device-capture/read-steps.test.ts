/** A turn read in small steps gives the event loop a chance to serve other requests. */

import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT, DEV, mark, rig, STREAM, T0, type Rig } from "./sessions-test-support.js";
import type { CaptureRow, TurnRecord } from "./store.js";

const ROWS = 5_000;
const MAX_ROWS_PER_STEP = 64;
const STEP_MS = 50;

const rigs: Rig[] = [];
afterEach(() => {
  for (const h of rigs.splice(0)) h.remove();
  vi.restoreAllMocks();
});

function storedTurn(count: number): { h: Rig; turn: TurnRecord; expected: CaptureRow[] } {
  const h = rig();
  rigs.push(h);
  h.open(false);
  const rows = Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    t: T0 + i,
    kind: "req",
    tool: "claude" as const,
    agent: AGENT,
    pid: null,
    raw: Buffer.from(`row-${i + 1}`).toString("base64"),
  }));
  h.store.insertBatch({
    deviceId: DEV.deviceId,
    userId: DEV.userId,
    streamId: STREAM,
    batchId: `batch-${count}`,
    fromSeq: 1,
    toSeq: count,
    rows,
    bodies: rows.map((row) => gzipSync(JSON.stringify(row))),
    marks: [mark("turn-1", count)],
    now: T0,
    ordered: true,
  });
  const turn = h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId: "turn-1", agentKey: AGENT } as never)!;
  return { h, turn, expected: rows };
}

async function readBodyCounts(h: Rig, turn: TurnRecord, beforeBody?: () => void): Promise<{ counts: number[]; rows: CaptureRow[] }> {
  const db = h.store.connection();
  const prepare = db.prepare.bind(db);
  let round = 0;
  const counts = [0];
  let running = true;
  const tick = () => {
    if (!running) return;
    round += 1;
    counts[round] = 0;
    setImmediate(tick);
  };
  setImmediate(tick);
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (sql.startsWith("SELECT body FROM main.device_capture_rows")) {
      const get = statement.get.bind(statement);
      statement.get = ((...args: never[]) => {
        beforeBody?.();
        counts[round] = (counts[round] ?? 0) + 1;
        return get(...args);
      }) as typeof statement.get;
    }
    return statement;
  }) as typeof db.prepare;
  let rows: CaptureRow[];
  try {
    rows = await h.store.rowsOfTurn(turn, turn.startSeq);
  } finally {
    running = false;
  }
  return { counts: counts.filter((count) => count > 0), rows };
}

describe("small steps for turn reads", () => {
  it("reads no more than 64 row bodies between event-loop turns", async () => {
    const { h, turn, expected } = storedTurn(ROWS);
    const { counts, rows } = await readBodyCounts(h, turn);

    expect(Math.max(...counts)).toBeLessThanOrEqual(MAX_ROWS_PER_STEP);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(ROWS);
    expect(rows).toEqual(expected);
  });

  it("ends a step after 50 ms even when it has fewer than 64 rows", async () => {
    const { h, turn, expected } = storedTurn(100);
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { counts, rows } = await readBodyCounts(h, turn, () => {
      now += 1;
    });

    expect(Math.max(...counts)).toBeLessThanOrEqual(STEP_MS);
    expect(counts.every((count) => count > 0)).toBe(true);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(100);
    expect(rows).toEqual(expected);
  });

  it("keeps unpacked row bodies within one step", async () => {
    const h = rig();
    rigs.push(h);
    h.open(false);
    const raw = Buffer.alloc(1_000_000, "x").toString("base64");
    const rows = Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, t: T0 + i, kind: "req", tool: "claude" as const, agent: AGENT, pid: null, raw }));
    h.store.insertBatch({ deviceId: DEV.deviceId, userId: DEV.userId, streamId: STREAM, batchId: "unpacked-bodies", fromSeq: 1, toSeq: rows.length, rows, bodies: rows.map((row) => gzipSync(JSON.stringify(row))), marks: [mark("unpacked-turn", rows.length)], now: T0, ordered: true });
    const turn = h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId: "unpacked-turn", agentKey: AGENT } as never)!;
    const store = h.store as unknown as { open(row: { body: Uint8Array }): Promise<CaptureRow> };
    const open = store.open.bind(h.store);
    let held = 0;
    let peak = 0;
    store.open = async (row) => {
      const bytes = row.body;
      const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(bytes.byteLength - 4, true);
      held += size;
      peak = Math.max(peak, held);
      try {
        return await open(row);
      } finally {
        held -= size;
      }
    };

    const read = await h.store.rowsOfTurn(turn, turn.startSeq);
    expect(read).toEqual(rows);
    expect(peak).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});
