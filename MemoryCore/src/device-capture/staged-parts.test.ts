/**
 * The staged parts of large values: what it costs to look them up and to clean them, and that a device whose batch is refused
 * for missing chunks can send them and have the batch stored.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceCaptureService, type CaptureBatch, type L0Sink } from "./service.js";
import { DeviceCaptureStore, type CaptureTurnMark, type GitBlobRef, type GitMark } from "./store.js";
import { READ_ALL } from "./read-access.js";
import { captureFrame, claudeExchangeRows } from "./test-support.js";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-09T04:00:00Z");
const A = { deviceId: "dev-a", userId: "user-a" };
const CALLER = { userKey: "k", serviceId: "default" };
const TREE = "d".repeat(64);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(file = newFile()) {
  const store = new DeviceCaptureStore(file);
  store.init();
  // A commit waits for the disk and its journal file; no test is about that, and many small writes take minutes on a slow disk.
  store.connection().exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF");
  const sink: L0Sink = { upsert: async () => undefined, deleteIds: async () => undefined };
  const clock = { now: T0 };
  const logs: { level: "info" | "warn"; text: string }[] = [];
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    now: () => clock.now,
    log: { info: (text) => logs.push({ level: "info", text }), warn: (text) => logs.push({ level: "warn", text }) },
  });
  const count = (table: string, where = "1 = 1") => (store.connection().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
  return { service, store, file, clock, logs, count };
}
type H = ReturnType<typeof setup>;

function newFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "dcs-"));
  dirs.push(dir);
  return path.join(dir, "metadata.db");
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** A blob and its chunks of `size` bytes, as the plugin cuts it. */
function cut(blob: Buffer, size: number) {
  const total = Math.ceil(blob.length / size);
  const ref: GitBlobRef = { sha256: sha(blob), size: blob.length, total };
  const data = (index: number) => blob.subarray(index * size, (index + 1) * size).toString("base64");
  return { ref, data };
}
type Cut = ReturnType<typeof cut>;

let requests = 0;
const requestId = () => String(++requests).padStart(32, "0");

const putChunk = async (h: H, c: Cut, index: number, o: { seq?: number; total?: number } = {}) => {
  const r = await h.service.receiveFrame(A, captureFrame(2, requestId(), { stream_id: "s1", seq: o.seq ?? 0, upload_id: c.ref.sha256, sha256: c.ref.sha256, total: o.total ?? c.ref.total, index, data: c.data(index) }), CALLER);
  expect(r).toMatchObject({ status: 200 });
};
const putChunks = async (h: H, c: Cut, indexes: number[] = [...Array(c.ref.total).keys()], o: { seq?: number; total?: number } = {}) => {
  for (const i of indexes) await putChunk(h, c, i, o);
};

/** One batch of one turn whose mark carries `git`. */
function batchOf(git: GitMark, turnId = "t1"): CaptureBatch {
  const rows = claudeExchangeRows(1, "ag1", "question", "answer", T0) as CaptureBatch["rows"];
  const mark: CaptureTurnMark = { turn_id: turnId, session_id: "sess-ag1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: 3, ended_at: T0 + 1000, injected: null, git };
  return { batch_id: `b-${turnId}`, stream_id: "s1", from_seq: 1, to_seq: 3, rows, turns: [{ ...mark, d: sha(JSON.stringify(mark)) }] };
}
const changes = (refs: GitBlobRef[]): GitMark => ({ pane: "p", tree_hash: TREE, changes: { repos: [{ path: ".", diff: "", untracked: refs.map((data, i) => ({ path: `f${i}`, mode: 0o100644, data })) }] } });

const send = async (h: H, b: CaptureBatch) => (await h.service.receiveFrame(A, captureFrame(1, requestId(), b), CALLER))!;

/** Runs `work` while a chain of immediates counts the turns of the event loop. */
async function ticking<T>(work: (tick: () => number) => Promise<T>): Promise<T> {
  let ticks = 0;
  let running = true;
  const next = () => {
    ticks++;
    if (running) setImmediate(next);
  };
  setImmediate(next);
  try {
    return await work(() => ticks);
  } finally {
    running = false;
  }
}

/** Old parts that no batch uses, written straight to the store. */
function oldParts(h: H, n: number, prefix = "old") {
  for (let i = 0; i < n; i++) h.store.putPart({ deviceId: A.deviceId, streamId: "s1", seq: 0, uploadId: `${prefix}-${i}`, idx: 0, sha256: "a".repeat(64), total: 1, data: "eA==", now: T0 - 2 * DAY });
}

describe("statements on the staged parts", () => {
  /** The columns a statement compares with `= ?`, and the columns its search of the parts table is narrowed by. */
  function planOf(db: DatabaseSync, sql: string) {
    const equal = [...new Set([...sql.slice(sql.indexOf(" WHERE ")).matchAll(/\b(\w+) = \?/g)].map((m) => m[1]!))];
    const steps = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.match(/\?/g)?.length ?? 0).fill(1)) as { detail: string }[]).map((s) => s.detail);
    const bound = new Set(steps.filter((s) => s.startsWith("SEARCH device_capture_parts ")).flatMap((s) => [...s.matchAll(/(\w+)=\?/g)].map((m) => m[1]!)));
    return { equal, bound, steps };
  }

  it("every statement that a batch, a part or the clean-up runs narrows its search by all the columns it compares", async () => {
    const h = setup();
    const db = h.store.connection();
    const seen = new Set<string>();
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (/\b(FROM|INTO) device_capture_parts\b/.test(sql) && /\bWHERE\b/.test(sql)) seen.add(sql);
      return prepare(sql);
    };

    // A row that went up as parts: a part missing, parts of another cut, then stored.
    const rows = claudeExchangeRows(1, "ag1", "q", "a", T0) as CaptureBatch["rows"];
    const text = JSON.stringify(rows[2]);
    const half = Math.ceil(text.length / 2);
    const parts = { upload_id: "up-1", sha256: sha(text), size: Buffer.byteLength(text), total: 2 };
    const rowBatch: CaptureBatch = { batch_id: "rows", stream_id: "s1", from_seq: 1, to_seq: 3, rows: [rows[0]!, rows[1]!, { seq: 3, parts } as unknown as CaptureBatch["rows"][number]], turns: [] };
    const part = (index: number, hash = parts.sha256) => h.service.ingestPart(A, { stream_id: "s1", seq: 3, upload_id: "up-1", sha256: hash, total: 2, index, data: text.slice(index * half, (index + 1) * half) });
    part(0, "b".repeat(64));
    expect((await send(h, rowBatch)).status).toBe(409);
    part(0);
    expect((await send(h, rowBatch)).status).toBe(409);
    part(1);
    expect((await send(h, rowBatch)).status).toBe(200);

    // Git blobs: a manifest, a blob with a missing chunk, one staged under another total, then all of them stored.
    const data = cut(randomBytes(30), 10);
    const bad = cut(randomBytes(20), 10);
    const manifest = cut(Buffer.from(JSON.stringify({ changes: changes([data.ref, bad.ref]).changes })), 100);
    await putChunks(h, manifest);
    await putChunks(h, data, [0, 2]);
    await putChunks(h, bad, [0], { total: 3 });
    const git: GitMark = { pane: "p", tree_hash: TREE, manifest: manifest.ref };
    const next = { ...batchOf(git), from_seq: 4, to_seq: 6, rows: claudeExchangeRows(4, "ag1", "q2", "a2", T0) as CaptureBatch["rows"] };
    next.turns![0]!.end_seq = 6;
    expect((await send(h, next)).status).toBe(409);
    await putChunks(h, data, [1]);
    await putChunks(h, bad);
    expect((await send(h, next)).status).toBe(200);

    oldParts(h, 3);
    await h.service.runRetention();

    db.prepare = prepare;
    expect(seen.size).toBeGreaterThanOrEqual(8);
    const wide = [...seen].map((sql) => {
      const { equal, bound, steps } = planOf(db, sql);
      return { sql, unused: equal.filter((c) => !bound.has(c)), steps };
    });
    expect(wide.filter((w) => w.unused.length > 0)).toEqual([]);
  });
});

describe("a batch that is refused for missing chunks", () => {
  it("gives the event loop back between the blobs it looks at", async () => {
    const h = setup();
    const refs = Array.from({ length: 50 }, (_, i) => ({ sha256: sha(`blob ${i}`), size: 2, total: 2 }));
    await ticking(async (tick) => {
      const at: number[] = [];
      const real = h.store.gitBlobStaged.bind(h.store);
      h.store.gitBlobStaged = (...args) => {
        at.push(tick());
        return real(...args);
      };
      const r = await send(h, batchOf(changes(refs)));
      expect(r).toMatchObject({ status: 409, code: "parts_missing" });
      expect(at).toHaveLength(refs.length);
      expect(new Set(at).size).toBe(refs.length);
    });
  });

  it("names exactly what is missing, and is stored with its git state once the device has sent that", async () => {
    const h = setup();
    const plain = cut(randomBytes(35), 10);
    const twice = cut(randomBytes(30), 10);
    const wrongTotal = cut(randomBytes(20), 10);
    const long = cut(randomBytes(1100), 1);
    const inManifest = cut(randomBytes(40), 10);
    const content = { changes: changes([plain.ref, twice.ref, wrongTotal.ref, long.ref, inManifest.ref]).changes };
    const manifest = cut(Buffer.from(JSON.stringify(content)), 200);
    const batch = batchOf({ pane: "p", tree_hash: TREE, manifest: manifest.ref });
    const answer = (blobs: unknown[]) => JSON.stringify({ blobs });

    await putChunks(h, manifest, [...Array(manifest.ref.total).keys()].slice(1));
    await putChunks(h, plain, [1, 3]);
    await putChunks(h, twice, [0], { seq: 1 });
    await putChunks(h, twice, [0], { seq: 2 });
    await putChunks(h, wrongTotal, [0], { total: 5 });

    // The manifest comes first: the blobs it names are known only when it is whole.
    let r = await send(h, batch);
    expect(r).toMatchObject({ status: 409, code: "parts_missing" });
    expect(JSON.stringify(r.data)).toBe(answer([{ sha256: manifest.ref.sha256, missing: [0] }]));
    await putChunks(h, manifest, [0]);

    r = await send(h, batch);
    expect(r).toMatchObject({ status: 409, code: "parts_missing" });
    expect(JSON.stringify(r.data)).toBe(
      answer([
        { sha256: plain.ref.sha256, missing: [0, 2] },
        { sha256: twice.ref.sha256, missing: [1, 2] },
        { sha256: wrongTotal.ref.sha256, restart: true },
        { sha256: long.ref.sha256, missing: [...Array(1000).keys()] },
        { sha256: inManifest.ref.sha256, missing: [0, 1, 2, 3] },
      ]),
    );
    expect(h.count("device_capture_turns")).toBe(0);
    await putChunks(h, plain, [0, 2]);
    await putChunks(h, twice, [1, 2]);
    await putChunks(h, wrongTotal);
    await putChunks(h, long, [...Array(1000).keys()]);
    await putChunks(h, inManifest);

    // At most 1000 numbers are named for a blob: the rest follow in the next answer.
    r = await send(h, batch);
    expect(r).toMatchObject({ status: 409, code: "parts_missing" });
    expect(JSON.stringify(r.data)).toBe(answer([{ sha256: long.ref.sha256, missing: [...Array(100).keys()].map((i) => i + 1000) }]));
    await putChunks(h, long, [...Array(100).keys()].map((i) => i + 1000));

    r = await send(h, batch);
    expect(r).toMatchObject({ status: 200, data: { batch_id: "b-t1", duplicate: false } });
    const turn = (await h.service.history("user-a", READ_ALL, { limit: 10, offset: 0 })).turns[0] as unknown as { git: unknown };
    expect(turn.git).toEqual({ pane: "p", tree_hash: TREE, manifest: { sha256: manifest.ref.sha256, size: manifest.ref.size } });
    for (const c of [plain, twice, wrongTotal, long, inManifest, manifest]) expect(h.store.hasGitBlob(c.ref.sha256)).toBe(true);
    expect(h.count("device_capture_parts")).toBe(0);
  });

  it("the same batch sent again several times while the first one still moves its blobs is stored once, the others answered as duplicates", async () => {
    const h = setup();
    const blobs = Array.from({ length: 20 }, () => cut(randomBytes(30), 10));
    for (const b of blobs) await putChunks(h, b);
    const batch = batchOf(changes(blobs.map((b) => b.ref)));
    let again: Promise<Awaited<ReturnType<typeof send>>[]> | undefined;
    const real = h.store.putGitBlobChunk.bind(h.store);
    h.store.putGitBlobChunk = (...args) => {
      again ??= Promise.all([send(h, batch), send(h, batch), send(h, batch)]);
      return real(...args);
    };
    const first = await send(h, batch);
    expect(first).toMatchObject({ status: 200, data: { duplicate: false } });
    for (const r of await again!) expect(r).toMatchObject({ status: 200, data: { duplicate: true } });
    expect(h.count("device_capture_turns")).toBe(1);
    expect(h.count("device_capture_git")).toBe(1);
    expect(h.count("device_capture_git_blobs")).toBe(blobs.length);
  });

  it("chunks that the clean-up removes between two blobs cost one more round, and nothing is lost", async () => {
    const h = setup();
    const a = cut(randomBytes(20), 10);
    const b = cut(randomBytes(20), 10);
    h.clock.now = T0 - 2 * DAY;
    await putChunks(h, a);
    h.clock.now = T0;
    await putChunks(h, b, [0]);
    let cleaned: Promise<unknown> | undefined;
    const real = h.store.gitBlobStaged.bind(h.store);
    h.store.gitBlobStaged = (...args) => {
      const out = real(...args);
      cleaned ??= h.service.runRetention();
      return out;
    };
    const batch = batchOf(changes([a.ref, b.ref]));
    const first = await send(h, batch);
    await cleaned;
    expect(JSON.stringify(first.data)).toBe(JSON.stringify({ blobs: [{ sha256: b.ref.sha256, missing: [1] }] }));
    await putChunks(h, b, [1]);
    const second = await send(h, batch);
    expect(JSON.stringify(second.data)).toBe(JSON.stringify({ blobs: [{ sha256: a.ref.sha256, missing: [0, 1] }] }));
    await putChunks(h, a);
    expect((await send(h, batch)).status).toBe(200);
    expect(h.count("device_capture_turns")).toBe(1);
  });
});

describe("chunks that change while their blob is moved", () => {
  /** Runs `between` after the first chunk of the move is read. */
  async function move(h: H, c: Cut, between: () => void) {
    await putChunks(h, c);
    const real = h.store.gitBlobReader.bind(h.store);
    let done = false;
    h.store.gitBlobReader = (...args) => {
      const read = real(...args);
      return (idx) => {
        const part = read(idx);
        if (!done) ((done = true), between());
        return part;
      };
    };
    return send(h, batchOf(changes([c.ref])));
  }
  const drop = (h: H, idx: number) => h.store.connection().prepare("DELETE FROM device_capture_parts WHERE idx = ?").run(idx);
  const stageAt = (h: H, c: Cut, index: number, seq: number) => h.service.ingestPart(A, { stream_id: "s1", seq, upload_id: c.ref.sha256, sha256: c.ref.sha256, total: c.ref.total, index, data: c.data(index) });

  it("a chunk staged again, under the same or another number, is still read", async () => {
    for (const seq of [0, 7]) {
      const h = setup();
      const c = cut(randomBytes(40), 10);
      const r = await move(h, c, () => {
        drop(h, 2);
        stageAt(h, c, 2, seq);
      });
      expect(r.status).toBe(200);
      expect(h.store.hasGitBlob(c.ref.sha256)).toBe(true);
    }
  });

  it("a chunk that is gone asks for the blob again", async () => {
    const h = setup();
    const c = cut(randomBytes(40), 10);
    const r = await move(h, c, () => drop(h, 2));
    expect(r).toMatchObject({ status: 409, code: "parts_missing", data: { blobs: [{ sha256: c.ref.sha256, restart: true }] } });
    expect(h.count("device_capture_git_blob_chunks")).toBe(0);
    expect(h.count("device_capture_parts")).toBe(0);
  });
});

describe("the clean-up of staged parts that no batch used", () => {
  it("removes many in steps with other work in between, keeps the new ones, and logs the total", async () => {
    const h = setup();
    oldParts(h, 200);
    h.store.putPart({ deviceId: A.deviceId, streamId: "s1", seq: 0, uploadId: "new", idx: 0, sha256: "a".repeat(64), total: 1, data: "eA==", now: T0 });
    const out = await ticking(async (tick) => ({ result: await h.service.runRetention(), ticks: tick() }));
    expect(out.result).toEqual({ parts: 200, ok: true });
    expect(out.ticks).toBeGreaterThanOrEqual(200 / 16);
    expect(h.count("device_capture_parts")).toBe(1);
    expect(h.logs.map((l) => l.text).filter((t) => t.includes("staged parts"))).toEqual(["device-capture: dropped 200 staged parts that no batch used"]);
  });

  it("stops with the service without touching the closed file, and finishes at the next start", async () => {
    const h = setup();
    oldParts(h, 200);
    const running = h.service.runRetention();
    await new Promise<void>((r) => setImmediate(r));
    h.service.stop();
    h.store.close();
    const stopped = await running;
    expect(stopped.ok).toBe(true);
    expect(h.logs.filter((l) => l.level === "warn")).toEqual([]);

    const again = setup(h.file);
    const left = again.count("device_capture_parts");
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(200);
    expect(stopped.parts).toBe(200 - left);
    expect(await again.service.runRetention()).toEqual({ parts: left, ok: true });
    expect(again.count("device_capture_parts")).toBe(0);
  });
});
