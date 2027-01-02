/** Packed rows: of a large value the plugin sends only the bytes that an earlier row does not hold, and Core stores the whole row. */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { unpackRow, type RowPack } from "./row-pack.js";
import { YIELD_BYTES } from "./row-pieces.js";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type L0Sink } from "./service.js";
import { rig } from "./sessions-test-support.js";
import { DeviceCaptureStore } from "./store.js";
import { captureFrame } from "./test-support.js";

const A = { deviceId: "dev-a", userId: "user-a" };
const CALLER = { userKey: "k", serviceId: "default" };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "dcp-"));
  dirs.push(dir);
  const store = new DeviceCaptureStore(path.join(dir, "metadata.db"));
  store.init();
  const sink: L0Sink = { upsert: async () => undefined, deleteIds: async () => undefined };
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    now: () => 1000,
    log: { info: () => undefined, warn: () => undefined },
  });
  const rows = () =>
    (store.connection().prepare("SELECT body FROM device_capture_rows ORDER BY seq").all() as { body: Uint8Array }[]).map((r) => JSON.parse(gunzipSync(r.body).toString("utf8")) as CaptureRow);
  return { service, store, rows };
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const seededBytes = (seed: number, length: number) => {
  let x = seed >>> 0;
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
};
const OLD = "POST /v1/messages HTTP/1.1\r\n\r\n" + "the conversation so far ".repeat(400);
const whole = (seq: number, text: string, tool: CaptureRow["tool"] = "claude"): CaptureRow => {
  const row = { seq, t: 900, kind: "req", ex: `e${seq}`, tool, raw: Buffer.from(text).toString("base64"), agent: "ag1", pid: null };
  return { ...row, d: sha(JSON.stringify(row)) };
};
/** `r` as it goes up packed: everything of `base` except its last byte is copied. */
function packed(r: CaptureRow, base?: CaptureRow, change: Partial<RowPack> = {}): CaptureRow {
  const { d, ...row } = r;
  const text = Buffer.from(r.raw!, "base64");
  const len = base ? Buffer.from(base.raw!, "base64").length - 1 : 0;
  const pack: RowPack = { row: { ...row, raw: "" }, ...(base ? { base: base.seq, ops: [[0, 0, len]] } : { ops: [] }), data: brotliCompressSync(text.subarray(len)).toString("base64"), ...change };
  return { seq: r.seq, d, pack } as unknown as CaptureRow;
}
const one = whole(1, OLD);
const two = whole(2, `${OLD.slice(0, -1)}and a new question`);
const three = whole(3, `${OLD.slice(0, -1)}and a new question, then an answer`);

const batch = (id: string, rows: CaptureRow[]): CaptureBatch => ({ batch_id: id, stream_id: "s1", from_seq: rows[0]!.seq, to_seq: rows.at(-1)!.seq, rows, turns: [] });
let requests = 0;
const frame = (kind: 1 | 2, body: unknown) => captureFrame(kind, String(++requests).padStart(32, "0"), body);
const send = (h: ReturnType<typeof setup>, b: CaptureBatch) => h.service.receiveFrame(A, frame(1, b), CALLER);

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

describe("packed rows", () => {
  it("takes the digest over rows with every key order and text shape", async () => {
    const raw = Buffer.from('quotes "raw":" and escapes \\ and đường 😀');
    const cases = [
      { seq: 1, t: 1000, kind: "open", ex: 'text "raw":"', raw: "", agent: "ag1" },
      { seq: 2, t: 1001, kind: "req", before: "\"raw\":", raw: "", after: "đường", agent: "ag1" },
      { seq: 3, t: 1002, kind: "res", raw: "", after: "\\escaped", agent: "ag1" },
      { seq: 4, t: 1003, kind: "ws-frame", before: "😀", agent: "ag1" },
      { seq: 5, t: 1004, kind: "req", raw: 7, agent: "ag1" },
    ] as unknown as CaptureRow[];
    for (const source of cases) {
      const expected = { ...source, raw: raw.toString("base64") };
      const pack: RowPack = { row: source, ops: [], data: brotliCompressSync(raw).toString("base64") };
      const digest = sha(JSON.stringify(expected));
      expect(await unpackRow(pack, digest, undefined, raw.length + 1)).toEqual({ row: { ...expected, d: digest }, raw });
    }
    const randomRows = Array.from({ length: 12 }, (_, i) => {
      const marker = [
        'quotes "raw":"',
        "escapes \\\\ and newline\n",
        "outside ASCII đường 😀",
      ][i % 3]!;
      const raw = seededBytes(0x51f15e + i, 20 + i);
      return i % 2 === 0
        ? { seq: 10 + i, t: 2000 + i, kind: "req", before: marker, raw: "", after: `${marker}-${i}`, agent: "ag1" as const, bytes: raw.toString("hex") }
        : { seq: 10 + i, t: 2000 + i, kind: "req", raw: "", before: marker, after: `${marker}-${i}`, agent: "ag1" as const, bytes: raw.toString("base64") };
    }) as unknown as CaptureRow[];
    for (const source of randomRows) {
      const raw = seededBytes(0x51f15e + source.seq - 10, 20 + source.seq - 10);
      const expected = { ...source, raw: raw.toString("base64") };
      const pack: RowPack = { row: source, ops: [], data: brotliCompressSync(raw).toString("base64") };
      const digest = sha(JSON.stringify(expected));
      expect(await unpackRow(pack, digest, undefined, raw.length + 1)).toEqual({ row: { ...expected, d: digest }, raw });
    }
  });

  it("takes the digest at every base64 slice edge", async () => {
    const edge = YIELD_BYTES - (YIELD_BYTES % 3);
    for (const size of [0, 1, 2, 3, edge - 1, edge, edge + 1]) {
      const raw = seededBytes(0x7a11 + size, size);
      const source = { seq: 1, t: 1000, kind: "req", raw: "", agent: "ag1" } as unknown as CaptureRow;
      const pack: RowPack = { row: source, ops: [], data: brotliCompressSync(raw).toString("base64") };
      const expected = { ...source, raw: raw.toString("base64") };
      expect(await unpackRow(pack, sha(JSON.stringify(expected)), undefined, raw.length + 1)).toEqual({ row: { ...expected, d: sha(JSON.stringify(expected)) }, raw });
    }
  });

  it("refuses a changed base byte and a wrong digest", async () => {
    const base = Buffer.from("the base request");
    const source = { seq: 1, t: 1000, kind: "req", raw: "", agent: "ag1" } as unknown as CaptureRow;
    const pack: RowPack = { row: source, base: 1, ops: [[0, 0, base.length]], data: brotliCompressSync(Buffer.alloc(0)).toString("base64") };
    const digest = sha(JSON.stringify({ ...source, raw: base.toString("base64") }));
    for (const at of [0, Math.floor(base.length / 2), base.length - 1]) {
      const changed = Buffer.from(base);
      changed[at]! ^= 1;
      expect(await unpackRow(pack, digest, changed, base.length + 1)).toBeNull();
    }
    expect(await unpackRow(pack, "0".repeat(64), base, base.length + 1)).toBeNull();
  });

  it("gives the event loop turns while hashing a large packed row", async () => {
    const raw = randomBytes(6 * 1024 * 1024);
    const source = { seq: 1, t: 1000, kind: "req", raw: "", agent: "ag1" } as unknown as CaptureRow;
    const pack: RowPack = { row: source, base: 1, ops: [[0, 0, raw.length]], data: brotliCompressSync(Buffer.alloc(0)).toString("base64") };
    const digest = sha(JSON.stringify({ ...source, raw: raw.toString("base64") }));
    const out = await ticking(() => unpackRow(pack, digest, raw, raw.length + 1));
    expect(out.value?.raw.equals(raw)).toBe(true);
    expect(out.ticks).toBeGreaterThanOrEqual(Math.floor(raw.length / YIELD_BYTES));
  }, 60_000);

  it("says that it takes them, and stores each exactly as if it came whole", async () => {
    const h = setup();
    expect(await send(h, batch("b1", [packed(one)]))).toMatchObject({ status: 200, data: { packs: true, stored_through: 1 } });
    // The base of row 2 is stored, the base of row 3 is in the same batch.
    expect(await send(h, batch("b2", [packed(two, one), packed(three, two)]))).toMatchObject({ status: 200, data: { stored_through: 3 } });
    expect(h.rows()).toEqual([one, two, three]);
    expect(h.rows().map((r) => JSON.stringify(r))).toEqual([one, two, three].map((r) => JSON.stringify(r)));
  });

  it("takes one that went up as parts", async () => {
    const h = setup();
    await send(h, batch("b1", [one]));
    const text = JSON.stringify(packed(two, one));
    const parts = { upload_id: "up-1", sha256: sha(text), size: Buffer.byteLength(text), total: 1 };
    await h.service.receiveFrame(A, frame(2, { stream_id: "s1", seq: 2, upload_id: "up-1", sha256: parts.sha256, total: 1, index: 0, data: text }), CALLER);
    expect(await send(h, batch("b2", [{ seq: 2, d: two.d, parts } as unknown as CaptureRow]))).toMatchObject({ status: 200, data: { stored_through: 2 } });
    expect(h.rows()).toEqual([one, two]);
  });

  it("keeps one that waits behind a hole, and stores it when the hole is filled", async () => {
    const h = setup();
    await send(h, batch("b1", [one]));
    expect(await send(h, batch("b3", [packed(three, one, { ops: [[0, 0, OLD.length - 1]] })]))).toMatchObject({ status: 202 });
    expect(await send(h, batch("b2", [two]))).toMatchObject({ status: 200, data: { stored_through: 3 } });
    expect(h.rows()).toEqual([one, two, three]);
  });

  it("refuses one that does not give its row, stores nothing of the batch, and takes the whole row after it", async () => {
    const h = setup();
    await send(h, batch("b1", [one]));
    const bad: CaptureRow[] = [
      packed(two, whole(1, `${OLD}x`)),
      packed(two, one, { ops: [[0, 1, OLD.length - 1]] }),
      packed(two, one, { ops: [[0, 0, OLD.length + 1]] }),
      packed(two, one, { ops: [[1e6, 0, 5]] }),
      packed(two, one, { ops: [[0, 0, -1]] }),
      packed(two, one, { ops: Array.from({ length: 50_000 }, () => [0, 0, OLD.length - 1] as [number, number, number]) }),
      packed(two, one, { base: 2 }),
      packed(two, one, { base: undefined }),
      packed(two, one, { data: "AAAA" }),
      packed(two, one, { row: { ...two, seq: 9 } }),
      { ...packed(two, one), d: undefined },
      { ...packed(two, one), d: one.d },
      // Transport fields inside the row: the digest is then taken over a row that holds them, which a whole row never does.
      ...[{ d: "x" }, { pack: {} }, { parts: {} }].map((extra) => {
        const { d: _, ...row } = two;
        const p = packed(two, one);
        const inner = { ...p.pack!.row, ...extra };
        return { ...p, d: sha(JSON.stringify({ ...inner, raw: row.raw })), pack: { ...p.pack!, row: inner } } as CaptureRow;
      }),
    ];
    for (const [i, r] of bad.entries()) expect(await send(h, batch(`bad-${i}`, [r]))).toMatchObject({ status: 400, code: "invalid_param" });
    h.store.connection().exec("DELETE FROM device_capture_rows WHERE seq = 1");
    expect(await send(h, batch("gone", [packed(two, one)]))).toMatchObject({ status: 400, code: "invalid_param" });
    expect(h.rows()).toEqual([]);
    expect(await send(h, batch("b2", [two]))).toMatchObject({ status: 200, data: { stored_through: 2 } });
    expect(h.rows()).toEqual([two]);
  });

  it("finds the base in the sessions file and in the history file", async () => {
    const h = rig();
    try {
      const store = (id: string, rows: CaptureRow[]) => h.service.receiveFrame(A, frame(1, batch(id, rows)), CALLER);
      h.open(false);
      expect(await store("b1", [one])).toMatchObject({ status: 200 });
      h.open(true);
      expect(await store("b2", [packed(two, one)])).toMatchObject({ status: 200, data: { stored_through: 2 } });
      expect(await store("b3", [packed(three, two)])).toMatchObject({ status: 200, data: { stored_through: 3 } });
      for (const r of [one, two, three]) expect((await h.store.rawOf(A.deviceId, "s1", r.seq))?.toString("base64")).toBe(r.raw);
    } finally {
      h.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });
});

describe("a model request of Codex that is packed against a usage report", () => {
  const head = (path: string) => `POST ${path} HTTP/1.1\r\n\r\n`;
  const REPORT = head("/backend-api/codex/analytics-events/events");
  const CALL = head("/backend-api/codex/responses");
  const SHARED = "text that both requests carry ".repeat(400);
  const report = whole(1, REPORT + SHARED, "codex");
  const call = whole(2, `${CALL}${SHARED}and a new question`, "codex");
  // It keeps its own request line and copies the shared text out of the report.
  const copied = packed(call, report, { ops: [[CALL.length, REPORT.length, SHARED.length]], data: brotliCompressSync(`${CALL}and a new question`).toString("base64") });
  const small = { seq: 1, t: 900, kind: "dropped", ex: "e1", tool: "codex", agent: "ag1", pid: null, d: report.d, reason: "telemetry", of: "req" };

  it("is stored whole when both are in one batch, and the report is not", async () => {
    const h = setup();
    expect(await send(h, batch("b1", [report, copied]))).toMatchObject({ status: 200, data: { stored_through: 2 } });
    expect(h.rows()).toEqual([small, call]);
  });

  it("is refused when the report came in an earlier batch, and is taken when it comes whole", async () => {
    const h = setup();
    await send(h, batch("b1", [report]));
    expect(await send(h, batch("b2", [copied]))).toMatchObject({ status: 400, code: "invalid_param" });
    expect(h.rows()).toEqual([small]);
    expect(await send(h, batch("b3", [call]))).toMatchObject({ status: 200, data: { stored_through: 2 } });
    expect(h.rows()).toEqual([small, call]);
  });
});
