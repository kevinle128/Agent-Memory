import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { cutPieces, isPieced, isWholeBase64, openPieces, packPieces, readPieces, YIELD_BYTES } from "./row-pieces.js";
import { READ_ALL } from "./read-access.js";
import { DeviceCaptureService, type CaptureTurnMark } from "./service.js";
import { DeviceCaptureStore, sessionsDbPath, type CaptureRow, type TurnRecord } from "./store.js";

const DEV = "dev-1";
const ST = "stream-1";
const AGENT = "agent-1";
const row = (seq: number, raw: Buffer, more: Partial<CaptureRow> = {}): CaptureRow => ({ seq, t: 1000 + seq, kind: "req", tool: "claude", ex: `ex-${seq}`, agent: AGENT, pid: null, raw: raw.toString("base64"), d: `d${seq}`, ...more }) as CaptureRow;

/** Bytes that look random and are the same in each run: the content decides where a piece is cut, and so the stored size. */
const seededBytes = (seed: number, length: number) => createCipheriv("aes-128-ctr", createHash("sha256").update(String(seed)).digest().subarray(0, 16), Buffer.alloc(16)).update(Buffer.alloc(length));

const open: (() => void)[] = [];
afterEach(() => open.splice(0).forEach((f) => f()));

function setup(rowPieces = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "pieces-"));
  const file = path.join(dir, "metadata.history.db");
  const h = {
    file,
    /** The file that takes new pieces. */
    pieceFile: file,
    store: new DeviceCaptureStore(file, { rowPieces }),
    reopen(on: boolean, sessionsFile = false) {
      h.store.close();
      h.pieceFile = sessionsFile ? sessionsDbPath(file) : file;
      h.store = new DeviceCaptureStore(file, { rowPieces: on, sessionsFile });
      h.store.init();
    },
    async put(rows: CaptureRow[], turn: string) {
      const bodies = await Promise.all(rows.map((r) => h.store.pack(r)));
      const end = rows.at(-1)!.seq;
      const mark = { turn_id: turn, session_id: "s", tool: "claude", key: { agent: AGENT }, end_seq: end, ended_at: end };
      return () => h.store.insertBatch({ deviceId: DEV, userId: "u", streamId: ST, batchId: `b-${turn}`, fromSeq: rows[0]!.seq, toSeq: end, rows, bodies, marks: [mark as never], now: 1, ordered: true });
    },
    all: <T>(sql: string): T[] => {
      const db = new DatabaseSync(h.pieceFile, { readOnly: true });
      try {
        return db.prepare(sql).all() as T[];
      } finally {
        db.close();
      }
    },
    pieces: () => h.all<{ refs: number; size: number }>("SELECT refs, length(data) AS size FROM device_capture_row_pieces"),
    raw: (seq: number) => h.store.rawOf(DEV, ST, seq),
    stored: () => h.all<{ sha: Uint8Array; data: Uint8Array }>("SELECT sha, data FROM device_capture_row_pieces ORDER BY sha"),
    /** Changes one stored piece on the disk, as a fault of the disk or a manual edit does. */
    overwrite(sha: Uint8Array, data: Uint8Array) {
      const db = new DatabaseSync(h.pieceFile);
      try {
        db.prepare("UPDATE device_capture_row_pieces SET data = ? WHERE sha = ?").run(data, sha);
      } finally {
        db.close();
      }
    },
  };
  h.store.init();
  open.push(() => (h.store.close(), rmSync(dir, { recursive: true, force: true })));
  return h;
}
const turnOf = (turnId: string, startSeq: number, endSeq: number) => ({ deviceId: DEV, streamId: ST, turnId, agentKey: AGENT, pid: null, startSeq, endSeq }) as unknown as TurnRecord;

async function ticking<T>(work: () => Promise<T>): Promise<{ value: T; ticks: number }> {
  let ticks = 0;
  let running = true;
  const next = () => {
    ticks++;
    if (running) setImmediate(next);
  };
  setImmediate(next);
  try {
    return { value: await work(), ticks };
  } finally {
    running = false;
  }
}

describe("rows in pieces", () => {
  it("gives the event loop turns while checking a large base64 value", async () => {
    const raw = randomBytes(6 * 1024 * 1024);
    const out = await ticking(() => isWholeBase64(raw.toString("base64"), raw));
    expect(out.value).toBe(true);
    expect(out.ticks).toBeGreaterThanOrEqual(Math.floor(raw.length / YIELD_BYTES));
  }, 60_000);

  it("checks base64 values at empty, short and slice-edge lengths", async () => {
    const edge = YIELD_BYTES - (YIELD_BYTES % 3);
    for (const size of [0, 1, 2, 3, edge - 1, edge, edge + 1]) {
      const raw = seededBytes(size, size);
      expect(await isWholeBase64(raw.toString("base64"), raw)).toBe(true);
    }
    const raw = seededBytes(9, edge + 1);
    const text = raw.toString("base64");
    expect(await isWholeBase64(`${text.slice(0, -1)}${text.at(-1) === "A" ? "B" : "A"}`, raw)).toBe(false);
  });

  it("rejects a packed row whose final base64 slice has a changed character", async () => {
    const edge = YIELD_BYTES - (YIELD_BYTES % 3);
    const raw = seededBytes(17, edge + 1);
    const text = raw.toString("base64");
    const bad = `${text.slice(0, -1)}${text.at(-1) === "A" ? "B" : "A"}`;
    expect(await packPieces(row(1, Buffer.from(bad, "base64"), { raw: bad }), () => undefined)).toBeNull();
  });

  it("a conversation that grows is stored once: each request adds only its new part", async () => {
    const h = setup();
    const data = seededBytes(1, 1_200_000);
    const parts = Array.from({ length: 12 }, (_, i) => data.subarray(i * 100_000, (i + 1) * 100_000));
    const requests = parts.map((_, i) => Buffer.concat([Buffer.from(`{"n":${i}}`), ...parts.slice(0, i + 1)]));
    for (const [i, raw] of requests.entries()) (await h.put([row(i + 1, raw)], `t${i + 1}`))();
    const stored = h.pieces().reduce((n, p) => n + p.size, 0);
    // 1.2 MB of content went up as 7.8 MB of requests. Each request may store one or two pieces again around its changes.
    expect(requests.reduce((n, r) => n + r.length, 0)).toBeGreaterThan(7_500_000);
    expect(stored).toBeLessThan(2_500_000);
    for (const [i, raw] of requests.entries()) expect((await h.raw(i + 1))!.equals(raw)).toBe(true);
  });

  it("gives back the exact row, with its fields in their order, and leaves small rows and replies whole", async () => {
    const store = new Map<string, Buffer>();
    for (const raw of [randomBytes(16_384), Buffer.alloc(700_000, "a"), Buffer.from("đường ".repeat(9_000)), randomBytes(3_000_001)]) {
      const r = row(1, raw, { truncated: true } as never);
      const packed = (await packPieces(r, () => undefined))!;
      expect(isPieced(packed.body)).toBe(true);
      for (const p of packed.pieces) store.set(p.sha.toString("hex"), p.packed!);
      expect(JSON.stringify(await openPieces(readPieces(packed.body, () => (sha) => store.get(sha.toString("hex")))))).toBe(JSON.stringify(r));
    }
    expect(await packPieces(row(1, randomBytes(9_000)), () => undefined)).toBeNull();
    expect(await packPieces(row(1, randomBytes(90_000), { kind: "res" }), () => undefined)).toBeNull();
    expect(await packPieces({ ...row(1, randomBytes(90_000)), raw: `${randomBytes(90_000).toString("base64")}\n` }, () => undefined)).toBeNull();
  });

  it("an insert near the start changes only the pieces around it", async () => {
    const raw = randomBytes(2_000_000);
    const before = new Set((await cutPieces(raw)).map((p) => p.toString("base64")));
    const after = await cutPieces(Buffer.concat([raw.subarray(0, 5_000), Buffer.from("new"), raw.subarray(5_000)]));
    expect(after.filter((p) => !before.has(p.toString("base64"))).length).toBeLessThanOrEqual(3);
  });

  it("deleting a turn keeps the pieces that another turn names, and the last turn takes them all", async () => {
    const h = setup();
    const first = randomBytes(300_000);
    const second = Buffer.concat([first, randomBytes(200_000)]);
    (await h.put([row(1, first), row(2, first)], "t1"))();
    (await h.put([row(3, second)], "t2"))();
    h.store.deleteTurn(turnOf("t1", 0, 2));
    expect(await h.raw(1)).toBeNull();
    expect((await h.raw(3))!.equals(second)).toBe(true);
    expect(h.pieces().every((p) => p.refs === 1)).toBe(true);
    h.store.deleteTurn(turnOf("t2", 2, 3));
    expect(h.pieces()).toEqual([]);
  });

  it("a piece that is deleted between the packing and the write is stored again, and a batch sent twice counts once", async () => {
    const h = setup();
    const raw = randomBytes(300_000);
    (await h.put([row(1, raw)], "t1"))();
    const write = await h.put([row(2, raw)], "t2");
    h.store.deleteTurn(turnOf("t1", 0, 1));
    expect(h.pieces()).toEqual([]);
    write();
    write();
    expect((await h.raw(2))!.equals(raw)).toBe(true);
    expect(h.pieces().every((p) => p.refs === 1)).toBe(true);
  });

  it("rows of both forms are read with the switch on or off", async () => {
    const h = setup(false);
    const raw = randomBytes(200_000);
    (await h.put([row(1, raw)], "t1"))();
    expect(h.pieces()).toEqual([]);
    h.reopen(true);
    (await h.put([row(2, raw)], "t2"))();
    expect(h.pieces().length).toBeGreaterThan(1);
    h.reopen(false);
    for (const seq of [1, 2]) expect((await h.raw(seq))!.equals(raw)).toBe(true);
    h.store.deleteTurn(turnOf("t2", 1, 2));
    expect(h.pieces()).toEqual([]);
  });

  it("a turn that is deleted while its rows are read still gives the rows that were read", async () => {
    const h = setup();
    const raw = randomBytes(300_000);
    (await h.put([row(1, raw)], "t1"))();
    const reading = h.raw(1);
    h.store.deleteTurn(turnOf("t1", 0, 1));
    expect((await reading)!.equals(raw)).toBe(true);
    expect(await h.raw(1)).toBeNull();
  });

  it("a damaged or missing piece is an error, never a wrong row", async () => {
    const packed = (await packPieces(row(1, seededBytes(1, 200_000)), () => undefined))!;
    expect(packed.pieces.length).toBeGreaterThan(1);
    await expect(openPieces(readPieces(packed.body, () => () => undefined))).rejects.toThrow("missing");
    await expect(openPieces(readPieces(packed.body, () => () => packed.pieces[0]!.packed))).rejects.toThrow("damaged");
  });

  const damages: [string, Buffer][] = [
    ["is no gzip", Buffer.from("not a gzip")],
    ["is a gzip of other content", gzipSync("other content")],
    ["unpacks to more than the piece", gzipSync(Buffer.alloc(8_000_000))],
  ];

  it.each(damages)("the next row with the same content repairs a shared piece that %s", async (_, damaged) => {
    const h = setup();
    const raw = randomBytes(300_000);
    (await h.put([row(1, raw)], "t1"))();
    h.overwrite(h.stored()[0]!.sha, damaged);
    await expect(h.raw(1)).rejects.toThrow();
    (await h.put([row(2, raw)], "t2"))();
    for (const seq of [1, 2]) expect((await h.raw(seq))!.equals(raw)).toBe(true);
    expect(h.pieces().every((p) => p.refs === 2)).toBe(true);
  });

  it("a batch that is sent again does not count a damaged piece twice; the next new row repairs it", async () => {
    const h = setup();
    const raw = randomBytes(300_000);
    (await h.put([row(1, raw)], "t1"))();
    h.overwrite(h.stored()[0]!.sha, Buffer.from("not a gzip"));
    (await h.put([row(1, raw)], "t1"))();
    expect(h.pieces().every((p) => p.refs === 1)).toBe(true);
    (await h.put([row(2, raw)], "t2"))();
    for (const seq of [1, 2]) expect((await h.raw(seq))!.equals(raw)).toBe(true);
    expect(h.pieces().every((p) => p.refs === 2)).toBe(true);
  });

  it("a good piece is not written again", async () => {
    const h = setup();
    // Text that compresses, so that another level gives other bytes for the same content.
    const raw = Buffer.from(randomBytes(150_000).toString("hex"));
    (await h.put([row(1, raw)], "t1"))();
    const [first] = h.stored();
    const marker = gzipSync(gunzipSync(first!.data), { level: 1 });
    expect(marker.equals(Buffer.from(first!.data))).toBe(false);
    h.overwrite(first!.sha, marker);
    (await h.put([row(2, raw)], "t2"))();
    expect(Buffer.from(h.stored()[0]!.data).equals(marker)).toBe(true);
    expect(h.pieces().every((p) => p.refs === 2)).toBe(true);
    expect((await h.raw(2))!.equals(raw)).toBe(true);
  });

  it("a turn that begins in the old file and ends in pieces in sessions.db reads complete, and a damaged piece is repaired", async () => {
    const h = setup(false);
    const raw = randomBytes(300_000);
    const send = async (rows: CaptureRow[], marks: { turn_id: string; end_seq: number }[] = []) => {
      const service = new DeviceCaptureService({ store: h.store, sink: { upsert: async () => {}, deleteIds: async () => {} }, resolveIdentity: async () => ({ teamId: "t", identity: { teamId: "t", agentId: "a", taskId: "default" }, reason: null }), now: () => 1, log: { info: () => {}, warn: () => {} } });
      const turns = marks.map((m): CaptureTurnMark => ({ ...m, session_id: "s", tool: "claude", key: { agent: AGENT }, ended_at: m.end_seq }));
      await service.ingest({ deviceId: DEV, userId: "u" }, { batch_id: `b-${rows[0]!.seq}`, stream_id: ST, from_seq: rows[0]!.seq, to_seq: rows.at(-1)!.seq, rows, turns });
      await service.settle();
      service.stop();
    };
    const turnRows = [1, 2, 3].map((seq) => row(seq, raw, { d: undefined }));
    await send(turnRows.slice(0, 2));
    h.reopen(true, true);
    const old = statSync(h.file);
    await send(turnRows.slice(2), [{ turn_id: "t1", end_seq: 3 }]);
    expect(h.pieces().every((p) => p.refs === 1)).toBe(true);
    // The first rows stay whole in the old file; only the last one is in sessions.db, in pieces.
    const seqs = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare("SELECT seq, body FROM device_capture_rows ORDER BY seq").all().map((r) => [Number(r.seq), isPieced(r.body as Uint8Array)]);
      } finally {
        db.close();
      }
    };
    expect(seqs(h.file)).toEqual([[1, false], [2, false]]);
    expect(seqs(h.pieceFile)).toEqual([[3, true]]);

    const [turn] = h.store.turnsOf("u", 10, 0, { scope: READ_ALL } as never);
    const read = async () => (await h.store.rowsOfTurn(turn!, turn!.startSeq)).map((r) => [r.seq, r.raw]);
    const wanted = turnRows.map((r) => [r.seq, r.raw]);
    expect(await read()).toEqual(wanted);

    h.overwrite(h.stored()[0]!.sha, Buffer.from("not a gzip"));
    await send([row(4, raw, { d: undefined })], [{ turn_id: "t2", end_seq: 4 }]);
    expect(await read()).toEqual(wanted);
    expect((await h.raw(4))!.equals(raw)).toBe(true);
    expect(h.pieces().every((p) => p.refs === 2)).toBe(true);
    expect([statSync(h.file).size, statSync(h.file).mtimeMs]).toEqual([old.size, old.mtimeMs]);
  });
});
