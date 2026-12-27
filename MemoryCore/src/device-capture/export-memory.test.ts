/**
 * The export of a turn that is several times larger than the heap of its process: it must not hold the turn, one exchange or
 * one joined text as a whole. The text is accented, which takes two bytes for each character in memory.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { constants, createDeflateRaw } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { CaptureRow } from "./store.js";
import { AGENT, DEV, batch, mark, rig, sha, type Rig } from "./sessions-test-support.js";
import { httpRequest, httpResponse, wsFrameRow, wsMsgRow, wsOpenRow } from "./test-support.js";

const CHILD = fileURLToPath(new URL("./export-memory-child.ts", import.meta.url));
const PACKAGE = fileURLToPath(new URL("../..", import.meta.url));
/**
 * The heap of the child. A passing export needs about 130 MB at most: some 70 MB of text that the limit of a body bounds, the
 * list of the rows, and the process itself. An export that holds a turn needs about 190 MB or more in each of these cases.
 */
const HEAP_MB = 160;
const T = 1_700_000_000_000;

const rigs: Rig[] = [];
afterEach(() => {
  for (const h of rigs.splice(0)) h.remove();
});

/** Words with accents in an order that does not repeat, from a fixed seed, so that the stored rows do not shrink to nothing. */
function textSource(seed: number) {
  const words = ["đường", "trường", "người", "nghiệp", "quyết", "định", "thuộc", "chuyển", "những", "cũng", "được", "phải", "tiếng", "Việt", "mở", "rộng"];
  let state = seed;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  return (chars: number) => {
    const out: string[] = [];
    for (let length = 0; length < chars; ) {
      const word = `${words[next() >>> 28]!}${next() % 997}`;
      out.push(word);
      length += word.length + 1;
    }
    return out.join(" ").slice(0, chars);
  };
}

const keyed = (rows: object[]): CaptureRow[] => rows.map((r) => ({ agent: AGENT, pid: null, ...r }) as CaptureRow);

/** A capture folder with one complete turn of team-1 that waits for its export. */
async function folderWith(rows: AsyncIterable<CaptureRow> | Iterable<CaptureRow>, perBatch: number): Promise<string> {
  const h = rig();
  rigs.push(h);
  h.open(false);
  // Only the upload: the timeline of a turn of this size is not the subject here.
  (h.service as unknown as { requestDrain(): void }).requestDrain = () => undefined;
  let pending: CaptureRow[] = [];
  let last = 0;
  const flush = async (turn: boolean) => {
    const b = batch(pending, turn ? [mark("t1", last)] : [], { id: `b${last}` });
    await h.service.ingest(DEV, b, { userKey: "k", serviceId: "default" });
    pending = [];
  };
  for await (const row of rows) {
    if (pending.length === perBatch) await flush(false);
    pending.push(row);
    last = row.seq;
  }
  await flush(true);
  h.store.setTaskAndTeam(h.store.turnsOf(DEV.userId, 10, 0)[0]!, null, "team-1");
  h.close();
  return h.dir;
}

/** One socket with a message each way, by turns. */
function* socketRows(messages: number, chars: number): Iterable<CaptureRow> {
  const text = textSource(1);
  yield* keyed([wsOpenRow(1)]);
  for (let i = 0; i < messages; i++) {
    const body = `{"model":"gpt-x","i":${i},"text":"${text(chars)}"}`;
    yield* keyed([wsMsgRow(2 + i, i % 2 ? "s2c" : "c2s", body)]);
  }
}

/** Frames that are read with one deflate context for each direction. */
async function* sharedDeflateRows(messages: number, chars: number): AsyncIterable<CaptureRow> {
  const text = textSource(2);
  const contexts = { c2s: createDeflateRaw(), s2c: createDeflateRaw() };
  yield* keyed([wsOpenRow(1, { deflate: true })]);
  for (let i = 0; i < messages; i++) {
    const dir = i % 2 ? "s2c" : "c2s";
    const z = contexts[dir];
    const out: Buffer[] = [];
    const on = (d: Buffer) => out.push(d);
    z.on("data", on);
    z.write(Buffer.from(text(chars)));
    await new Promise<void>((done) => z.flush(constants.Z_SYNC_FLUSH, () => done()));
    z.off("data", on);
    const payload = Buffer.concat(out).subarray(0, -4);
    const head = Buffer.alloc(10);
    head.set([0xc1, 127]);
    head.writeBigUInt64BE(BigInt(payload.length), 2);
    yield* keyed([wsFrameRow(2 + i, dir, Buffer.concat([head, payload]))]);
  }
}

function* httpRows(exchanges: number, chars: number): Iterable<CaptureRow> {
  const text = textSource(3);
  for (let i = 0; i < exchanges; i++) {
    const base = { ex: `e${i}`, tool: "claude" };
    const request = httpRequest("/v1/messages", { model: "claude-x", messages: [{ role: "user", content: text(chars) }] });
    yield* keyed([
      { ...base, seq: 1 + 2 * i, t: T + i, kind: "req", raw: request.toString("base64") },
      { ...base, seq: 2 + 2 * i, t: T + i + 1, kind: "res", status: 200, raw: httpResponse(200, `answer ${i} ${text(100)}`).toString("base64") },
    ]);
  }
}

interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  peakHeapMB: number;
  maxRssMB: number;
  ms: number;
  bodies: { bytes: number; sha: string }[];
}

function exportIn(dir: string, heapMB: number): Promise<Result> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${heapMB}`, "--trace-gc", "--import", "tsx", CHILD, dir], { cwd: PACKAGE, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let stderr = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      // The size of the heap before each collection, as `--trace-gc` prints it.
      const peakHeapMB = Math.round(Math.max(0, ...[...out.matchAll(/ (\d+\.\d+) \(\d+\.\d+\) -> /g)].map((m) => Number(m[1]))));
      const found = /^result=(.*)$/m.exec(out);
      const result = found ? (JSON.parse(found[1]!) as Pick<Result, "bodies" | "ms" | "maxRssMB">) : { bodies: [], ms: 0, maxRssMB: 0 };
      done({ code, signal, stderr: stderr.slice(-6000), peakHeapMB, ...result });
    });
  });
}

/** The count of the bodies and one hash over their hashes. */
const digest = (r: Result) => [r.bodies.length, sha(r.bodies.map((b) => b.sha).join())];

/** A capture folder with many small turns of one session that wait for their export. */
async function folderOfTurns(turns: number, chars: number): Promise<string> {
  const h = rig();
  rigs.push(h);
  h.open(false);
  (h.service as unknown as { requestDrain(): void }).requestDrain = () => undefined;
  const text = textSource(4);
  for (let from = 0; from < turns; from += 100) {
    const rows: CaptureRow[] = [];
    const marks = [];
    for (let i = from; i < Math.min(turns, from + 100); i++) {
      const seq = 1 + 2 * i;
      const head = { ex: `e${i}`, tool: "claude" };
      rows.push(...keyed([
        { ...head, seq, t: T + i, kind: "req", raw: httpRequest("/v1/messages", { model: "claude-x", text: text(chars) }).toString("base64") },
        { ...head, seq: seq + 1, t: T + i, kind: "res", status: 200, raw: httpResponse(200, "ok").toString("base64") },
      ]));
      marks.push(mark(`t${i}`, seq + 1));
    }
    await h.service.ingest(DEV, batch(rows, marks, { id: `b${from}` }), { userKey: "k", serviceId: "default" });
  }
  for (const t of h.store.turnsOf(DEV.userId, turns, 0)) h.store.setTaskAndTeam(t, null, "team-1");
  h.close();
  return h.dir;
}

async function check(name: string, rows: AsyncIterable<CaptureRow> | Iterable<CaptureRow>, perBatch: number, expected: (string | number)[]) {
  const dir = await folderWith(rows, perBatch);
  const r = await exportIn(dir, HEAP_MB);
  console.log(`${name}: code=${r.code} signal=${r.signal} peakHeapMB=${r.peakHeapMB} maxRssMB=${r.maxRssMB} exportMs=${r.ms} bodies=${r.bodies.length}`);
  expect({ code: r.code, signal: r.signal }, r.stderr).toEqual({ code: 0, signal: null });
  expect(digest(r)).toEqual(expected);
  return r;
}

const total = (r: Result) => r.bodies.reduce((n, b) => n + b.bytes, 0);

describe("the export of a turn takes a bounded memory", () => {
  // The control of the harness: the same process passes with a turn that is small.
  it("a small turn", async () => {
    await check("small", socketRows(3, 1000), 100, [1, "ee5154d6b7a70b7b0afc41341db87ad56b87da36eaef9b355f939e3e51b0d9d0"]);
  });

  it("one socket exchange of many messages", async () => {
    await check("socket", socketRows(240, 400_000), 8, [2, "5121432a57b979a0b79a0b42c28ccc619e6ec6d1ca9a2fd1b42fea982f9f67b5"]);
  });

  it("one socket with a shared deflate context", async () => {
    await check("deflate", sharedDeflateRows(240, 400_000), 8, [2, "79eedc6c14bc05beaa73fa3c4dae6841bfd53562c2d3e3d763ebe385a6313c27"]);
  });

  // The turn is larger than the most that one batch holds.
  it("many HTTP exchanges of a turn that is divided over batches", async () => {
    const r = await check("http", httpRows(240, 400_000), 16, [31, "c90b4cea11c69c40cab309357ec4bbce2b4b5bbcf5ac29e4bde372788e2c023e"]);
    expect(total(r)).toBeGreaterThan(50 * 1024 * 1024);
  });

  it("200,000 small messages in one exchange", async () => {
    await check("small messages", socketRows(200_000, 60), 5000, [2, "6b70bdaf0202ada2d23e789f50050a9b805a931c003458f20dac580ac08b413e"]);
  });

  it("a batch of many small turns of one session", async () => {
    const dir = await folderOfTurns(2500, 2000);
    const r = await exportIn(dir, HEAP_MB);
    console.log(`turns: code=${r.code} signal=${r.signal} peakHeapMB=${r.peakHeapMB} maxRssMB=${r.maxRssMB} exportMs=${r.ms} bodies=${r.bodies.length}`);
    expect({ code: r.code, signal: r.signal }, r.stderr).toEqual({ code: 0, signal: null });
    // One batch: it ends after the turn that reaches 10 MB, in few bodies.
    expect(total(r)).toBeGreaterThanOrEqual(10 * 1024 * 1024);
    expect(total(r)).toBeLessThan(11 * 1024 * 1024);
    expect(r.bodies.length).toBeLessThanOrEqual(3);
  });
});
