/**
 * Git state of a turn: a checkpoint, the uncommitted changes or an error, stored raw next to the turn, and the large values
 * (patches, files) that go up as staged chunks and are streamed into the blob store.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceCaptureService, type CaptureBatch, type CaptureError, type L0Sink } from "./service.js";
import { gzipSync } from "node:zlib";
import { DeviceCaptureStore, GitBlobMissing, type GitBlobRef, type GitMark, type CaptureTurnMark } from "./store.js";
import { READ_ALL, type ReadScope } from "./read-access.js";
import { captureFrame, claudeExchangeRows } from "./test-support.js";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-09T04:00:00Z");
const A = { deviceId: "dev-a", userId: "user-a" };
const HEAD = "a".repeat(40);
const CHUNK = 192 * 1024;
const TREE = "d".repeat(64);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "dcg-"));
  dirs.push(dir);
  return path.join(dir, "metadata.db");
}

function setup(file = newFile()) {
  const store = new DeviceCaptureStore(file);
  store.init();
  const sink: L0Sink = { upsert: async () => undefined, deleteIds: async () => undefined };
  const clock = { now: T0 };
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    now: () => clock.now,
    log: { info: () => undefined, warn: () => undefined },
  });
  const count = (table: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    db.close();
    return n;
  };
  return { service, store, file, clock, count };
}
type H = ReturnType<typeof setup>;

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const withDigest = <T extends object>(o: T): T & { d: string } => ({ ...o, d: sha(JSON.stringify(o)) });

/** What the plugin does: the blob cut into chunks of base64 text, staged under its own hash. */
function stage(h: H, blob: Buffer, o: { skip?: number[]; twice?: boolean; reverse?: boolean; seq?: number; claim?: string } = {}): GitBlobRef {
  const total = Math.ceil(blob.length / CHUNK);
  const ref: GitBlobRef = { sha256: o.claim ?? sha(blob), size: blob.length, total };
  const order = [...Array(total).keys()];
  if (o.reverse) order.reverse();
  for (const index of order) {
    if (o.skip?.includes(index)) continue;
    const data = blob.subarray(index * CHUNK, (index + 1) * CHUNK).toString("base64");
    for (let i = 0; i < (o.twice ? 2 : 1); i++) h.service.ingestPart(A, { stream_id: "s1", seq: o.seq ?? 0, upload_id: ref.sha256, sha256: ref.sha256, total, index, data });
  }
  return ref;
}

const small = (text: string) => Buffer.from(text).toString("base64");

const checkpoint = (patch: GitMark["checkpoint"] extends infer C ? C extends { repos: infer R } ? R extends { patch: infer P }[] ? P : never : never : never) => ({
  taken_at: T0 - 5000,
  top_remote: "https://github.com/acme/master.git",
  repos: [{ path: ".", head: HEAD, anchor: "b".repeat(40), patch }],
  submodules: { "sub/app": "c".repeat(40) },
});

let n = 0;
/** One turn: its exchange rows, and the mark with the git state. */
function turn(id: string, git0: GitMark | undefined, over: Partial<CaptureTurnMark> = {}, endedAt = T0 + 1000): CaptureBatch {
  // Every checkpoint or changes comes with the tree hash of the workspace; a test that wants none or a bad one sets its own.
  const git = git0 && (git0.checkpoint || git0.changes) && !("tree_hash" in git0) ? { ...git0, tree_hash: TREE } : git0;
  const seq = ++n * 3 - 2;
  const rows = claudeExchangeRows(seq, "ag1", `question ${id}`, `answer ${id}`, endedAt - 500) as CaptureBatch["rows"];
  const mark = withDigest<CaptureTurnMark>({ turn_id: id, session_id: "sess-ag1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: seq + 2, ended_at: endedAt, injected: null, ...(git ? { git } : {}), ...over });
  return { batch_id: `b-${id}`, stream_id: "s1", from_seq: seq, to_seq: seq + 2, rows, turns: [mark] };
}

const code = async (p: Promise<unknown>) => ((await p.then(() => null, (e: unknown) => e)) as CaptureError | null)?.code;
const failure = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as CaptureError;
const gitOf = async (h: H, id: string) => (await h.service.history("user-a", READ_ALL, { limit: 10, offset: 0, turnId: id })).turns[0] as unknown as { git?: { pane: string; tree_hash?: string; checkpoint?: Record<string, unknown>; changes?: Record<string, unknown>; error?: string } };

describe("git state stored with a turn", () => {
  it("a checkpoint and the changes are stored raw and read back with the turn, small values inline", async () => {
    const h = setup();
    const git: GitMark = {
      pane: "agent-1",
      checkpoint: checkpoint(small("diff --git a/x b/x\n")),
      changes: { repos: [{ path: ".", diff: small("tracked diff"), untracked: [{ path: "new.txt", mode: 0o100644, data: small("hello") }, { path: "link", mode: 0o120000, link: "new.txt" }] }] },
    };
    await h.service.ingest(A, turn("t1", git));
    const out = await gitOf(h, "t1");
    expect(out.git).toEqual({ pane: "agent-1", tree_hash: TREE, checkpoint: git.checkpoint, changes: git.changes });
  });

  it("a turn without git state has no git field, as before", async () => {
    const h = setup();
    await h.service.ingest(A, turn("t1", undefined));
    expect(await gitOf(h, "t1")).not.toHaveProperty("git");
  });

  it("a snapshot error is stored and returned alone", async () => {
    const h = setup();
    await h.service.ingest(A, turn("t1", { pane: "agent-1", error: "timeout" }));
    expect((await gitOf(h, "t1")).git).toEqual({ pane: "agent-1", error: "timeout" });
    expect(await code(h.service.ingest(A, turn("t2", { pane: "agent-1", error: "timeout", changes: { repos: [] } })))).toBe("bad_request");
  });

  it("the same batch sent twice, and the same mark in another batch, store nothing new", async () => {
    const h = setup();
    const b = turn("t1", { pane: "agent-1", checkpoint: checkpoint(small("p")) });
    await h.service.ingest(A, b);
    const again = await h.service.ingest(A, b);
    expect(again.duplicate).toBe(true);
    await h.service.ingest(A, { ...b, batch_id: "another-id" });
    expect(h.count("device_capture_git")).toBe(1);
    expect(h.count("device_capture_turns")).toBe(1);
  });

  it("over the device channel, the same turn id with another mark digest is a conflict and the stored git state stays", async () => {
    const h = setup();
    const rows = claudeExchangeRows(1, "ag1", "question", "answer", T0) as CaptureBatch["rows"];
    const mark = withDigest<CaptureTurnMark>({ turn_id: "t1", session_id: "sess-ag1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: 3, ended_at: T0 + 1000, injected: null, git: { pane: "p", tree_hash: TREE, checkpoint: checkpoint(small("one")) } });
    const batch = (id: string, m: CaptureTurnMark): CaptureBatch => ({ batch_id: id, stream_id: "s1", from_seq: 1, to_seq: 3, rows, turns: [m] });
    const send = (b: CaptureBatch, n: number) => h.service.receiveFrame(A, captureFrame(1, String(n).padStart(32, "0"), b), { userKey: "k", serviceId: "default" });
    expect(await send(batch("b1", mark), 1)).toMatchObject({ status: 200 });
    const other = withDigest<CaptureTurnMark>({ ...mark, git: { pane: "p", tree_hash: TREE, checkpoint: checkpoint(small("two")) }, d: undefined });
    expect(await send(batch("b2", other), 2)).toMatchObject({ status: 409, code: "conflict" });
    expect((await gitOf(h, "t1")).git!.checkpoint).toEqual(mark.git!.checkpoint);
    expect(h.count("device_capture_git")).toBe(1);
  });

  it("the tree hash is returned with the git state, and must be 64 hex characters whenever there is a checkpoint or changes", async () => {
    const h = setup();
    const cp = checkpoint(small("p"));
    await h.service.ingest(A, turn("t1", { pane: "p", checkpoint: cp, tree_hash: "0123456789abcdef".repeat(4) }));
    expect((await gitOf(h, "t1")).git).toMatchObject({ tree_hash: "0123456789abcdef".repeat(4), checkpoint: cp });
    await h.service.ingest(A, turn("t2", { pane: "p", changes: { repos: [] } }));
    expect((await gitOf(h, "t2")).git!.tree_hash).toBe(TREE);
    for (const bad of [undefined, "", "abc", "G".repeat(64), "A".repeat(64), "a".repeat(63), "a".repeat(65), 7]) {
      const git = { pane: "p", checkpoint: cp, ...(bad === undefined ? {} : { tree_hash: bad }) } as unknown as GitMark;
      expect(await code(h.service.ingest(A, turn(`bad-${n}`, bad === undefined ? { ...git, tree_hash: undefined } : git)))).toBe("bad_request");
      n--; // a refused batch takes no queue numbers
    }
    // A snapshot error needs none; one that is given is still checked.
    await h.service.ingest(A, turn("t3", { pane: "p", error: "timeout" }));
    expect((await gitOf(h, "t3")).git).toEqual({ pane: "p", error: "timeout" });
    expect(await code(h.service.ingest(A, turn("t4", { pane: "p", error: "x", tree_hash: "zz" })))).toBe("bad_request");
  });

  it("a mark with a malformed git state is refused", async () => {
    const h = setup();
    for (const bad of [{ pane: "" }, { pane: "p", checkpoint: { taken_at: -1, top_remote: "x", repos: [], submodules: {} } }, { pane: "p", checkpoint: { taken_at: 1, top_remote: "x", repos: [{ path: ".", head: "nothex", patch: "" }], submodules: {} } }, { pane: "p", changes: { repos: [{ path: ".", diff: { sha256: "x", size: 1, total: 1 }, untracked: [] }] } }]) {
      expect(await code(h.service.ingest(A, turn(`bad-${n}`, bad as unknown as GitMark)))).toBe("bad_request");
    }
  });
});

describe("git blobs that go up as chunks", () => {
  const gitWith = (ref: GitBlobRef, pane = "agent-1"): GitMark => ({ pane, changes: { repos: [{ path: ".", diff: "", untracked: [{ path: "big.bin", mode: 0o100644, data: ref }] }] } });
  /** All bytes of a stored blob, read back in slices of `step`. */
  const readAll = (h: H, blob: Buffer, turnId: string, step: number, scope: ReadScope = READ_ALL) => {
    const parts: Buffer[] = [];
    for (let offset = 0; offset < blob.length; ) {
      const s = h.service.gitBlobSlice("user-a", scope, { turnId, sha256: sha(blob), offset, length: step });
      if (!s) throw new Error("no slice");
      parts.push(Buffer.from(s.data, "base64"));
      offset += s.length;
    }
    return Buffer.concat(parts);
  };

  it("a blob of 20 MB is accepted through chunks and read back byte for byte, each chunk stored on its own", async () => {
    const h = setup();
    const blob = randomBytes(20 * 1024 * 1024 + 123);
    const ref = stage(h, blob);
    expect(ref.total).toBeGreaterThan(100);
    await h.service.ingest(A, turn("t1", gitWith(ref)));
    const stored = (await gitOf(h, "t1")).git!.changes as { repos: { untracked: { data: unknown }[] }[] };
    expect(stored.repos[0]!.untracked[0]!.data).toEqual({ sha256: ref.sha256, size: ref.size });
    expect(readAll(h, blob, "t1", 3_000_001).equals(blob)).toBe(true);
    const db = new DatabaseSync(h.file, { readOnly: true });
    expect((db.prepare("SELECT MAX(len) AS m, COUNT(*) AS n FROM device_capture_git_blob_chunks").get() as { m: number; n: number })).toEqual({ m: CHUNK, n: ref.total });
    db.close();
    expect(h.count("device_capture_parts")).toBe(0);
  }, 120_000);

  it("a slice names its own offset and size, and one past the end is empty", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK * 2 + 10);
    await h.service.ingest(A, turn("t1", gitWith(stage(h, blob))));
    const s = h.service.gitBlobSlice("user-a", READ_ALL, { turnId: "t1", sha256: sha(blob), offset: CHUNK - 5, length: 10 })!;
    expect(s).toMatchObject({ size: blob.length, offset: CHUNK - 5, length: 10 });
    expect(Buffer.from(s.data, "base64").equals(blob.subarray(CHUNK - 5, CHUNK + 5))).toBe(true);
    expect(h.service.gitBlobSlice("user-a", READ_ALL, { turnId: "t1", sha256: sha(blob), offset: blob.length + 5, length: 10 })).toMatchObject({ length: 0 });
  });

  it("chunks that arrive twice or out of order give the same blob", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK * 3 + 7);
    await h.service.ingest(A, turn("t1", gitWith(stage(h, blob, { twice: true, reverse: true }))));
    expect(readAll(h, blob, "t1", 1 << 20).equals(blob)).toBe(true);
  });

  it("a missing chunk is named, the batch stores nothing, and it goes through once the chunk is staged", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK * 4);
    const ref = stage(h, blob, { skip: [1, 3] });
    const b = turn("t1", gitWith(ref));
    const e = await failure(h.service.ingest(A, b));
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: ref.sha256, missing: [1, 3] }] });
    expect(h.count("device_capture_turns")).toBe(0);
    stage(h, blob, { skip: [0, 2] });
    await h.service.ingest(A, b);
    expect(readAll(h, blob, "t1", 1 << 20).equals(blob)).toBe(true);
  });

  it("chunks that do not add up to the hash are dropped and the batch stores nothing", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK * 2);
    const ref = stage(h, randomBytes(CHUNK * 2), { claim: sha(blob) });
    const e = await failure(h.service.ingest(A, turn("t1", gitWith(ref))));
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: ref.sha256, restart: true }] });
    expect(h.count("device_capture_turns")).toBe(0);
    expect(h.count("device_capture_git")).toBe(0);
    expect(h.count("device_capture_git_blob_chunks")).toBe(0);
    expect(h.count("device_capture_parts")).toBe(0);
  });

  it("a size that differs from the chunks is refused the same way", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK + 5);
    const ref = stage(h, blob);
    expect(await code(h.service.ingest(A, turn("t1", gitWith({ ...ref, size: ref.size + 1 }))))).toBe("parts_missing");
    expect(h.count("device_capture_turns")).toBe(0);
    expect(h.count("device_capture_git_blob_chunks")).toBe(0);
  });

  it("a retried batch after the blob is stored needs no chunks and stores nothing new", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK + 1);
    const b = turn("t1", gitWith(stage(h, blob)));
    await h.service.ingest(A, b);
    const rows = h.count("device_capture_git_blob_chunks");
    await h.service.ingest(A, { ...b, batch_id: "retry" });
    expect(h.count("device_capture_git_blob_chunks")).toBe(rows);
    expect(h.count("device_capture_turns")).toBe(1);
  });

  it("a file sent in two turns is stored once, and each turn names it", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK + 1);
    await h.service.ingest(A, turn("t1", gitWith(stage(h, blob))));
    // The second turn needs no chunks: the blob is stored already.
    await h.service.ingest(A, turn("t2", gitWith({ sha256: sha(blob), size: blob.length, total: 2 })));
    expect(h.count("device_capture_git_blobs")).toBe(1);
    expect(h.count("device_capture_git_blob_chunks")).toBe(2);
    expect(h.count("device_capture_git_blob_refs")).toBe(2);
    expect(readAll(h, blob, "t2", 1 << 20).equals(blob)).toBe(true);
  });

  it("history gives the stored size of a blob, even when a later reference to the same hash claims another size", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK + 1);
    const ref = stage(h, blob);
    const sizeIn = async (id: string) => ((await gitOf(h, id)).git!.changes as { repos: { untracked: { data: { size: number } }[] }[] }).repos[0]!.untracked[0]!.data.size;
    // Within one batch: two marks name the same hash, the second with a wrong size.
    const a = turn("t1", gitWith(ref));
    const b = turn("t2", gitWith({ ...ref, size: blob.length + 100 }));
    await h.service.ingest(A, { ...a, batch_id: "b-both", to_seq: b.to_seq, rows: [...a.rows, ...b.rows], turns: [...a.turns!, ...b.turns!] });
    // In a later turn, after the blob is stored.
    await h.service.ingest(A, turn("t3", gitWith({ ...ref, size: 7, total: 1 })));
    for (const id of ["t1", "t2", "t3"]) expect(await sizeIn(id)).toBe(blob.length);
  });

  it("a mark may name several blobs", async () => {
    const h = setup();
    const x = randomBytes(CHUNK + 1);
    const y = randomBytes(CHUNK * 2);
    const git: GitMark = { pane: "p", changes: { repos: [{ path: ".", diff: stage(h, x), untracked: [{ path: "y", mode: 0o100755, data: stage(h, y) }] }] } };
    await h.service.ingest(A, turn("t1", git));
    expect(readAll(h, x, "t1", 1 << 20).equals(x)).toBe(true);
    expect(readAll(h, y, "t1", 1 << 20).equals(y)).toBe(true);
  });
});

describe("moving a blob does not hold the event loop", () => {
  const gitWith = (ref: GitBlobRef): GitMark => ({ pane: "p", changes: { repos: [{ path: ".", diff: ref, untracked: [] }] } });

  it("a blob of 200 MB is moved while other requests and timers keep running with a small delay", async () => {
    const h = setup();
    const chunks = Array.from({ length: Math.ceil((200 * 1024 * 1024) / CHUNK) }, () => randomBytes(CHUNK));
    const hash = createHash("sha256");
    for (const c of chunks) hash.update(c);
    const size = chunks.length * CHUNK;
    const ref: GitBlobRef = { sha256: hash.digest("hex"), size, total: chunks.length };
    chunks.forEach((c, index) => h.service.ingestPart(A, { stream_id: "s1", seq: 0, upload_id: ref.sha256, sha256: ref.sha256, total: ref.total, index, data: c.toString("base64") }));
    // A turn of an earlier upload gives the reads something to answer.
    await h.service.ingest(A, turn("earlier", undefined));

    // Delay of a 10 ms timer, as the largest gap between ticks beyond 10 ms.
    const watch = async (ms: number, work?: () => Promise<void>) => {
      const lags: number[] = [];
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        lags.push(now - last - 10);
        last = now;
      }, 10);
      await (work ? work() : sleep(ms));
      clearInterval(timer);
      return lags;
    };
    // A quiet stretch first: on a busy machine (a full parallel test run) the timer itself is late, and that is not Core's doing.
    const quiet = Math.max(...(await watch(1500)));

    const answers: number[] = [];
    // The writes are timed one by one. The steps inside a group write are listed too, to count them.
    const writes: { name: string; ms: number }[] = [];
    const store = h.store as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ["putGitBlobGroup", "putGitBlobChunk", "finishGitBlob", "deleteGitBlobUploadStep", "insertBatch", "setTimeline", "setTaskAndTeam", "setL0"]) {
      const real = store[name]!.bind(h.store);
      store[name] = (...args) => {
        const t0 = performance.now();
        const out = real(...args);
        writes.push({ name, ms: performance.now() - t0 });
        return out;
      };
    }
    const lags = await watch(0, async () => {
      let done = false;
      const upload = h.service.ingest(A, turn("big", gitWith(ref))).finally(() => (done = true));
      while (!done) {
        const t0 = performance.now();
        await h.service.history("user-a", READ_ALL, { limit: 10, offset: 0 });
        answers.push(performance.now() - t0);
        await sleep(20);
      }
      await upload;
    });
    expect(answers.length).toBeGreaterThan(20);
    // A single write can stall for a while on a slow or busy disk. That stall is the size of one small write, not of the blob,
    // so the slowest one is taken out: everything else (hashing, compressing, the reads that ran meanwhile, the other writes)
    // must keep the loop free to within 200 ms beyond an idle timer.
    expect(writes.filter((w) => w.name === "putGitBlobChunk")).toHaveLength(ref.total);
    // The clean-up deletes at most 16 staged chunks in one step (CLEAR_STEP, not exported); one long delete must not pass as a single write.
    expect(writes.filter((w) => w.name === "deleteGitBlobUploadStep").length).toBeGreaterThanOrEqual(ref.total / 16);
    const slowest = writes.reduce((a, b) => (b.ms > a.ms ? b : a));
    const longest = Math.max(...lags, ...answers);
    expect(longest - slowest.ms - quiet, `longest delay ${longest} ms, idle ${quiet} ms, slowest write ${slowest.name} ${slowest.ms} ms`).toBeLessThan(200);
    expect(h.count("device_capture_git_blob_chunks")).toBe(ref.total);
    expect(h.count("device_capture_parts")).toBe(0);
    const tail = h.service.gitBlobSlice("user-a", READ_ALL, { turnId: "big", sha256: ref.sha256, offset: size - 100, length: 100 })!;
    expect(Buffer.from(tail.data, "base64").equals(chunks.at(-1)!.subarray(CHUNK - 100))).toBe(true);
  }, 900_000);

  it("chunks a crash left half moved are replaced when the batch is sent again, and the blob is stored right", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK * 4 + 9);
    const ref = stage(h, blob);
    // The first chunk is in, the second holds wrong bytes, and the blob is not marked stored: the state of a crash.
    h.store.putGitBlobChunk(ref.sha256, 0, 0, CHUNK, gzipSync(blob.subarray(0, CHUNK)));
    h.store.putGitBlobChunk(ref.sha256, 1, CHUNK, CHUNK, gzipSync(randomBytes(CHUNK)));
    expect(h.store.hasGitBlob(ref.sha256)).toBe(false);
    await h.service.ingest(A, turn("t1", gitWith(ref)));
    const got: Buffer[] = [];
    for (let offset = 0; offset < blob.length; ) {
      const s = h.service.gitBlobSlice("user-a", READ_ALL, { turnId: "t1", sha256: ref.sha256, offset, length: 1 << 20 })!;
      got.push(Buffer.from(s.data, "base64"));
      offset += s.length;
    }
    expect(Buffer.concat(got).equals(blob)).toBe(true);
    expect(h.count("device_capture_git_blob_chunks")).toBe(ref.total);
  });

  it("chunks of a blob that never finished are removed when the store opens", () => {
    const h = setup();
    h.store.putGitBlobChunk("f".repeat(64), 0, 0, 3, gzipSync(Buffer.from("abc")));
    expect(h.count("device_capture_git_blob_chunks")).toBe(1);
    h.store.close();
    const again = new DeviceCaptureStore(h.file);
    again.init();
    again.close();
    expect(h.count("device_capture_git_blob_chunks")).toBe(0);
  });

  it("a blob that the store loses between the move and the write is asked for again, and nothing is half stored", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK + 1);
    const ref = stage(h, blob);
    const real = h.store.insertBatch.bind(h.store);
    let calls = 0;
    h.store.insertBatch = (o) => {
      if (calls++ > 0) return real(o);
      // As if retention removed it after the move.
      const db = new DatabaseSync(h.file);
      db.exec("DELETE FROM device_capture_git_blobs; DELETE FROM device_capture_git_blob_chunks");
      db.close();
      throw new GitBlobMissing(ref.sha256);
    };
    const e = await failure(h.service.ingest(A, turn("t1", gitWith(ref))));
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: ref.sha256, missing: [0, 1] }] });
    expect(h.count("device_capture_turns")).toBe(0);
    stage(h, blob);
    await h.service.ingest(A, turn("t1", gitWith(ref)));
    expect(h.store.hasGitBlob(ref.sha256)).toBe(true);
  });
});

describe("who may read a blob", () => {
  const named = (ref: GitBlobRef): GitMark => ({ pane: "p", changes: { repos: [{ path: ".", diff: ref, untracked: [] }] } });

  it("a turn that does not name the blob opens nothing, even when the caller can read another turn that does", async () => {
    const h = setup();
    const secret = randomBytes(CHUNK + 1);
    await h.service.ingest(A, turn("with-blob", named(stage(h, secret))));
    await h.service.ingest(A, turn("without-blob", { pane: "p", error: "x" }));
    const q = { sha256: sha(secret), offset: 0, length: 10 };
    expect(h.service.gitBlobSlice("user-a", READ_ALL, { ...q, turnId: "with-blob" })).not.toBeNull();
    expect(h.service.gitBlobSlice("user-a", READ_ALL, { ...q, turnId: "without-blob" })).toBeNull();
    expect(h.service.gitBlobSlice("user-a", READ_ALL, { ...q, turnId: "missing" })).toBeNull();
  });

  it("a caller without read scope on the turn gets nothing, and another owner's turns are not found", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK + 1);
    await h.service.ingest(A, turn("t1", named(stage(h, blob))));
    const q = { turnId: "t1", sha256: sha(blob), offset: 0, length: 10 };
    expect(h.service.gitBlobSlice("user-a", { teams: [], task: null }, q)).toBeNull();
    expect(h.service.gitBlobSlice("user-b", READ_ALL, q)).toBeNull();
  });
});

describe("removal of git state", () => {
  const git = (...refs: GitBlobRef[]): GitMark => ({ pane: "p", changes: { repos: [{ path: ".", diff: "", untracked: refs.map((r, i) => ({ path: `f${i}`, mode: 0o100644, data: r })) }] } });

  it("the age cleanup keeps old turns, their git rows and their blobs", async () => {
    const h = setup();
    const blob = randomBytes(CHUNK + 1);
    await h.service.ingest(A, turn("old", git(stage(h, blob)), {}, T0 - 400 * DAY));
    expect(await h.service.runRetention()).toMatchObject({ ok: true });
    expect(h.count("device_capture_turns")).toBe(1);
    expect(h.count("device_capture_git")).toBe(1);
    expect(h.store.hasGitBlob(sha(blob))).toBe(true);
    expect(h.service.gitBlobSlice("user-a", READ_ALL, { turnId: "old", sha256: sha(blob), offset: 0, length: 4 })).not.toBeNull();
  });

  it("removing a turn deletes its git rows and the blobs no other turn names, and keeps a shared blob", () => {
    // The blobs and rows are written by hand: only the removal is under test.
    const h = setup();
    const shared = randomBytes(CHUNK + 1);
    const onlyOld = randomBytes(CHUNK + 2);
    return (async () => {
      await h.service.ingest(A, turn("old", git(stage(h, shared), stage(h, onlyOld)), {}, T0 - 130 * DAY));
      await h.service.ingest(A, turn("new", git({ sha256: sha(shared), size: shared.length, total: 2 }), {}, T0 - DAY));
      h.store.deleteTurn(h.store.turnsOf("user-a", 10, 0, { turnId: "old" })[0]!);
      expect(h.count("device_capture_git")).toBe(1);
      expect(h.count("device_capture_git_blob_refs")).toBe(1);
      expect(h.count("device_capture_git_blobs")).toBe(1);
      expect(h.service.gitBlobSlice("user-a", READ_ALL, { turnId: "new", sha256: sha(shared), offset: 0, length: 4 })).not.toBeNull();
      expect(h.store.hasGitBlob(sha(onlyOld))).toBe(false);
      h.store.deleteTurn(h.store.turnsOf("user-a", 10, 0, { turnId: "new" })[0]!);
      expect(h.count("device_capture_git_blobs") + h.count("device_capture_git_blob_chunks") + h.count("device_capture_git_blob_refs") + h.count("device_capture_git")).toBe(0);
    })();
  });
});

describe("git state sent as a manifest blob", () => {
  type Content = { checkpoint?: unknown; changes?: unknown };
  const asManifest = (h: H, content: unknown, o: Parameters<typeof stage>[2] = {}) => stage(h, Buffer.from(typeof content === "string" ? content : JSON.stringify(content)), o);
  const markOf = (ref: GitBlobRef, pane = "agent-1"): GitMark => ({ pane, tree_hash: TREE, manifest: ref });
  const changesWith = (untracked: unknown[], diff: unknown = ""): Content => ({ changes: { repos: [{ path: ".", diff, untracked }] } });
  const slice = (h: H, turnId: string, sha256: string, scope: ReadScope = READ_ALL, offset = 0, length = 1 << 20) => h.service.gitBlobSlice("user-a", scope, { turnId, sha256, offset, length });

  it("a state with 50,000 untracked files is stored, and the manifest and the blobs it names are read back through the blob route", async () => {
    const h = setup();
    const data = randomBytes(CHUNK + 7);
    const dataRef = stage(h, data);
    const untracked = Array.from({ length: 50_000 }, (_, i) => ({ path: `src/generated/file-${i}.txt`, mode: 0o100644, data: small(`content ${i}`) }));
    untracked.push({ path: "big.bin", mode: 0o100644, data: dataRef as unknown as string });
    const content = changesWith(untracked);
    const ref = asManifest(h, content);
    expect(ref.size).toBeGreaterThan(3_000_000);
    const started = performance.now();
    await h.service.ingest(A, turn("t1", markOf(ref)));
    console.info(`manifest of ${ref.size} bytes, ${ref.total} chunks, stored in ${Math.round(performance.now() - started)} ms`);
    // The history read returns the manifest reference and no merged list.
    expect((await gitOf(h, "t1")).git).toEqual({ pane: "agent-1", tree_hash: TREE, manifest: { sha256: ref.sha256, size: ref.size } });
    const parts: Buffer[] = [];
    for (let off = 0; off < ref.size; ) {
      const s = slice(h, "t1", ref.sha256, READ_ALL, off)!;
      parts.push(Buffer.from(s.data, "base64"));
      off += s.length;
    }
    const back = JSON.parse(Buffer.concat(parts).toString()) as { changes: { repos: { untracked: unknown[] }[] } };
    expect(back.changes.repos[0]!.untracked).toHaveLength(50_001);
    expect(Buffer.from(slice(h, "t1", dataRef.sha256)!.data, "base64").equals(data.subarray(0, 1 << 20))).toBe(true);
    expect(h.count("device_capture_git")).toBe(1);
    expect(h.count("device_capture_parts")).toBe(0);
  }, 120_000);

  it("a manifest that names blobs not staged yet is answered with the missing blobs, nothing is stored, and the batch goes through once they are supplied", async () => {
    const h = setup();
    const data = randomBytes(CHUNK * 3 + 1);
    const dataRef = stage(h, data, { skip: [1, 2] });
    const ref = asManifest(h, changesWith([{ path: "big.bin", mode: 0o100644, data: dataRef }]));
    const e = await failure(h.service.ingest(A, turn("t1", markOf(ref))));
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: dataRef.sha256, missing: [1, 2] }] });
    expect(h.count("device_capture_turns")).toBe(0);
    expect(h.store.hasGitBlob(dataRef.sha256)).toBe(false);
    stage(h, data);
    await h.service.ingest(A, turn("t1", markOf(ref)));
    expect(h.store.hasGitBlob(dataRef.sha256)).toBe(true);
    expect(slice(h, "t1", dataRef.sha256)).not.toBeNull();
  });

  it("a manifest with chunks missing is answered like any blob", async () => {
    const h = setup();
    const ref = asManifest(h, changesWith(Array.from({ length: 20_000 }, (_, i) => ({ path: `f${i}`, mode: 0o100644 }))), { skip: [0] });
    const e = await failure(h.service.ingest(A, turn("t1", markOf(ref))));
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: ref.sha256, missing: [0] }] });
  });

  it("a manifest staged under a hash that is not its own is refused with a restart, and nothing is stored", async () => {
    const h = setup();
    const claim = sha("another manifest");
    const ref = asManifest(h, changesWith([]), { claim });
    const e = await failure(h.service.ingest(A, turn("t1", markOf(ref))));
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: claim, restart: true }] });
    expect(h.count("device_capture_turns")).toBe(0);
    expect(h.count("device_capture_parts")).toBe(0);
  });

  it("a manifest whose content has a bad shape is refused, and its chunks are dropped", async () => {
    const h = setup();
    const badContents: unknown[] = [
      "not json",
      [],
      null,
      { other: 1 },
      { changes: { repos: [{ path: ".", diff: { sha256: "x", size: 1, total: 1 }, untracked: [] }] } },
      { changes: { repos: [{ path: ".", diff: "", untracked: [{ path: "a", mode: -1 }] }] } },
      { checkpoint: { taken_at: 1, top_remote: "x", repos: [{ path: ".", head: "nothex", patch: "" }], submodules: {} } },
    ];
    for (const content of badContents) {
      const ref = asManifest(h, content);
      expect(await code(h.service.ingest(A, turn(`bad-${n}`, markOf(ref))))).toBe("bad_request");
      n--; // a refused batch takes no queue numbers
    }
    expect(h.count("device_capture_turns")).toBe(0);
    expect(h.count("device_capture_parts")).toBe(0);
  });

  it("a mark that holds a manifest and an inline state at once, or a manifest without a tree hash, is refused", async () => {
    const h = setup();
    const ref = asManifest(h, changesWith([]));
    const inline = checkpoint(small("p"));
    for (const git of [{ ...markOf(ref), checkpoint: inline }, { pane: "p", manifest: ref }, { ...markOf(ref), error: "x" }, { ...markOf(ref), manifest: small("x") }] as unknown as GitMark[]) {
      expect(await code(h.service.ingest(A, turn(`bad-${n}`, git)))).toBe("bad_request");
      n--;
    }
  });

  it("a manifest stored for one turn serves a second turn that names it, with no chunks sent again", async () => {
    const h = setup();
    const data = randomBytes(CHUNK + 5);
    const content = changesWith([{ path: "big.bin", mode: 0o100644, data: stage(h, data) }]);
    const ref = asManifest(h, content);
    await h.service.ingest(A, turn("t1", markOf(ref)));
    await h.service.ingest(A, turn("t2", markOf(ref)));
    expect(h.count("device_capture_git")).toBe(2);
    expect(h.count("device_capture_git_blobs")).toBe(2);
    expect(slice(h, "t2", sha(data))).not.toBeNull();
    // Removing one turn keeps what the other still names.
    h.store.deleteTurn(h.store.turnsOf("user-a", 10, 0, { turnId: "t1" })[0]!);
    expect(slice(h, "t2", sha(data))).not.toBeNull();
    expect(slice(h, "t2", ref.sha256)).not.toBeNull();
  });

  it("a blob named only in the manifest is served under the read scope of its turn, and to nobody else", async () => {
    const h = setup();
    const secret = randomBytes(CHUNK + 1);
    const ref = asManifest(h, changesWith([{ path: "s.bin", mode: 0o100644, data: stage(h, secret) }]));
    await h.service.ingest(A, turn("with-manifest", markOf(ref)));
    await h.service.ingest(A, turn("without", { pane: "p", error: "x" }));
    expect(slice(h, "with-manifest", sha(secret))).not.toBeNull();
    expect(slice(h, "with-manifest", ref.sha256)).not.toBeNull();
    expect(slice(h, "without", sha(secret))).toBeNull();
    expect(slice(h, "with-manifest", sha(secret), { teams: [], task: null })).toBeNull();
    expect(h.service.gitBlobSlice("user-b", READ_ALL, { turnId: "with-manifest", sha256: sha(secret), offset: 0, length: 10 })).toBeNull();
  });

  it("the inline form is stored and returned as before, with no manifest field", async () => {
    const h = setup();
    const git: GitMark = { pane: "agent-1", checkpoint: checkpoint(small("p")), changes: { repos: [{ path: ".", diff: small("d"), untracked: [] }] } };
    await h.service.ingest(A, turn("t1", git));
    const out = (await gitOf(h, "t1")).git!;
    expect(out).toEqual({ pane: "agent-1", tree_hash: TREE, checkpoint: git.checkpoint, changes: git.changes });
    expect(out).not.toHaveProperty("manifest");
  });
});

describe("the initialised submodules of a checkpoint", () => {
  const subs = { "sub/app": "c".repeat(40), "libs/other": "d".repeat(40) };
  const cp = (extra: Record<string, unknown>) => ({ taken_at: T0 - 5000, top_remote: "x", repos: [{ path: ".", head: HEAD, patch: "" }], submodules: subs, ...extra });
  const asManifest = (h: H, content: unknown) => stage(h, Buffer.from(JSON.stringify(content)));

  it("is stored and returned as sent, inline and in a manifest; a checkpoint without it stays valid", async () => {
    const h = setup();
    const inline = cp({ initialized: ["sub/app"] });
    await h.service.ingest(A, turn("inline", { pane: "p1", checkpoint: inline } as unknown as GitMark));
    expect((await gitOf(h, "inline")).git!.checkpoint).toEqual(inline);
    const ref = asManifest(h, { checkpoint: cp({ initialized: [] }) });
    await h.service.ingest(A, turn("manifest", { pane: "p2", tree_hash: TREE, manifest: ref }));
    const s = h.service.gitBlobSlice("user-a", READ_ALL, { turnId: "manifest", sha256: ref.sha256, offset: 0, length: 1 << 20 })!;
    expect(JSON.parse(Buffer.from(s.data, "base64").toString()).checkpoint.initialized).toEqual([]);
    await h.service.ingest(A, turn("old", { pane: "p3", checkpoint: cp({}) } as unknown as GitMark));
    expect((await gitOf(h, "old")).git!.checkpoint).not.toHaveProperty("initialized");
  });

  it("is refused when it is not a list of paths of this checkpoint's submodules, inline and in a manifest", async () => {
    const h = setup();
    for (const initialized of ["sub/app", [1], [""], ["not/a/submodule"], [["sub/app"]], null, { "sub/app": true }, ["x".repeat(5000)]]) {
      expect(await code(h.service.ingest(A, turn(`i-${n}`, { pane: "p", checkpoint: cp({ initialized }) } as unknown as GitMark))), JSON.stringify(initialized)).toBe("bad_request");
      n--;
      const ref = asManifest(h, { checkpoint: cp({ initialized }) });
      expect(await code(h.service.ingest(A, turn(`m-${n}`, { pane: "p", tree_hash: TREE, manifest: ref }))), JSON.stringify(initialized)).toBe("bad_request");
      n--;
    }
    expect(h.count("device_capture_turns")).toBe(0);
  });
});

/**
 * Counts, at the store connection, the write transactions that change the tables a blob is moved through: a statement on its own,
 * or one transaction. `after` runs when such a transaction has ended. No disk flush: only the number of writes is under test.
 */
function moveWrites(h: H, after: (n: number) => void = () => undefined) {
  const db = h.store.connection();
  db.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF");
  const writes = { n: 0 };
  let open = false;
  let dirty = false;
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    exec(sql);
    if (sql.startsWith("BEGIN")) [open, dirty] = [true, false];
    else if (sql === "ROLLBACK") open = false;
    else if (sql === "COMMIT") {
      open = false;
      if (dirty) after(++writes.n);
    }
  };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!/^\s*(INSERT|DELETE|UPDATE)\b/.test(sql) || !/\bdevice_capture_(git_blobs|git_blob_chunks|parts)\b/.test(sql)) return statement;
    const run = statement.run.bind(statement);
    statement.run = ((...args: SQLInputValue[]) => {
      const out = run(...args);
      if (Number(out.changes) > 0) {
        if (open) dirty = true;
        else after(++writes.n);
      }
      return out;
    }) as typeof statement.run;
    return statement;
  };
  return writes;
}

describe("the files of a turn are written in groups", () => {
  const files = (count: number, size = 40) => Array.from({ length: count }, () => randomBytes(size));
  const untracked = (refs: GitBlobRef[]): GitMark => ({ pane: "p", changes: { repos: [{ path: ".", diff: "", untracked: refs.map((data, i) => ({ path: `f${i}`, mode: 0o100644, data })) }] } });
  const whole = (h: H, blob: Buffer) => h.store.gitBlobSlice(sha(blob), 0, blob.length)?.data.equals(blob) ?? false;
  const stored = (h: H, blobs: Buffer[]) => blobs.map((b) => h.store.hasGitBlob(sha(b)));
  const rowsOf = (h: H, table: "device_capture_parts" | "device_capture_git_blob_chunks", hash: string) =>
    Number((h.store.connection().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "device_capture_parts" ? "upload_id" : "sha256"} = ?`).get(hash) as { n: number }).n);
  /** Ten small files, one of 40 chunks, ten small: the first group ends inside the large one. */
  const mixed = () => [...files(10), randomBytes(40 * CHUNK), ...files(10)];

  it("300 small files of one mark are moved in a few write transactions", async () => {
    const h = setup();
    const blobs = files(300);
    const refs = blobs.map((b) => stage(h, b));
    const writes = moveWrites(h);
    await h.service.ingest(A, turn("t1", untracked(refs)));
    expect(writes.n).toBeLessThanOrEqual(6);
    expect(blobs.every((b) => whole(h, b))).toBe(true);
    expect(h.count("device_capture_parts")).toBe(0);
  }, 120_000);

  // A file of more than 16 staged chunks has the rest deleted in further steps: the 20 MB file has 5 groups and 6 such steps, the
  // large file among small ones 2 groups and 2 steps.
  it.each([
    ["64 small files", () => files(64), 1],
    ["65 small files", () => files(65), 2],
    ["files that reach 4 MB before there are 64", () => files(30, CHUNK), 2],
    ["one file of 20 MB", () => files(1, 20 * 1024 * 1024 + 123), 11],
    ["small files and one large file", mixed, 4],
  ])("%s: the number of write transactions, and every file reads back with no staged chunk left", async (_name, make, expected) => {
    const h = setup();
    const blobs = make();
    const refs = blobs.map((b) => stage(h, b));
    // Staged a second time under another number.
    for (const b of blobs.slice(0, 3)) if (b.length <= CHUNK) stage(h, b, { seq: 1 });
    const writes = moveWrites(h);
    await h.service.ingest(A, turn("t1", untracked(refs)));
    expect(blobs.every((b) => whole(h, b))).toBe(true);
    expect(h.count("device_capture_parts")).toBe(0);
    expect(writes.n).toBe(expected);
  }, 120_000);

  it.each([
    ["between two files", () => files(70), 64],
    ["in the middle of a large file", mixed, 10],
  ])("a process that dies after the first write %s keeps the first group whole, and the batch sent again stores all", async (_name, make, first) => {
    const h = setup();
    const blobs = make();
    const b = turn("t1", untracked(blobs.map((x) => stage(h, x))));
    // Nothing reaches the file after the first write of the move.
    moveWrites(h, (n) => n === 1 && h.store.connection().close());
    await expect(h.service.ingest(A, b)).rejects.toThrow();
    const again = setup(h.file);
    expect(stored(again, blobs)).toEqual(blobs.map((_, i) => i < first));
    expect(blobs.slice(0, first).every((x) => whole(again, x))).toBe(true);
    await again.service.ingest(A, b);
    expect(blobs.every((x) => whole(again, x))).toBe(true);
    expect(again.count("device_capture_parts")).toBe(0);
  }, 120_000);

  it.each([
    ["first", 10, 0, 40],
    ["a middle", 10, 5, 40],
    ["last", 10, 9, 40],
    ["a large, over two groups,", 11, 5, 40 * CHUNK],
  ])("a wrong hash in %s file of a group stores the files before it, and only that file is asked for again", async (_name, count, at, size) => {
    const h = setup();
    const blobs = Array.from({ length: count }, (_, i) => randomBytes(i === at ? size : 40));
    const wrong = blobs[at]!;
    const refs = blobs.map((b, i) => (i === at ? stage(h, randomBytes(size), { claim: sha(b) }) : stage(h, b)));
    const b = turn("t1", untracked(refs));
    const e = await failure(h.service.ingest(A, b));
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: sha(wrong), restart: true }] });
    expect(stored(h, blobs)).toEqual(blobs.map((_, i) => i < at));
    expect(blobs.map((x) => rowsOf(h, "device_capture_parts", sha(x)))).toEqual(blobs.map((_, i) => (i > at ? 1 : 0)));
    expect(rowsOf(h, "device_capture_git_blob_chunks", sha(wrong))).toBe(0);
    stage(h, wrong);
    await h.service.ingest(A, b);
    expect(blobs.every((x) => whole(h, x))).toBe(true);
    expect(h.count("device_capture_parts")).toBe(0);
  }, 120_000);

  it.each([
    ["the first file", 1],
    ["the third file", 3],
  ])("a write that fails at %s of a group stores nothing of it, and the batch sent again stores all", async (_name, failAt) => {
    const h = setup();
    const blobs = files(10);
    const b = turn("t1", untracked(blobs.map((x) => stage(h, x))));
    const real = h.store.finishGitBlob.bind(h.store);
    let calls = 0;
    h.store.finishGitBlob = (ref) => {
      if (++calls === failAt) throw new Error("database is locked");
      real(ref);
    };
    await expect(h.service.ingest(A, b)).rejects.toThrow("database is locked");
    expect(h.count("device_capture_git_blobs")).toBe(0);
    expect(h.count("device_capture_parts")).toBe(10);
    await h.service.ingest(A, b);
    expect(blobs.every((x) => whole(h, x))).toBe(true);
    expect(h.count("device_capture_parts")).toBe(0);
  });

  it("chunks that the clean-up removes between two groups ask for that file again, and the first group stays", async () => {
    const h = setup();
    const blobs = files(70);
    h.clock.now = T0 - 2 * DAY;
    const b = turn("t1", untracked(blobs.map((x) => stage(h, x))));
    h.clock.now = T0;
    let cleaned: Promise<unknown> | undefined;
    moveWrites(h, () => (cleaned ??= h.service.runRetention()));
    const e = await failure(h.service.ingest(A, b));
    await cleaned;
    expect(e.code).toBe("parts_missing");
    expect(e.data).toEqual({ blobs: [{ sha256: sha(blobs[64]!), restart: true }] });
    expect(stored(h, blobs)).toEqual(blobs.map((_, i) => i < 64));
    expect(blobs.slice(0, 64).every((x) => whole(h, x))).toBe(true);
    expect(rowsOf(h, "device_capture_git_blob_chunks", sha(blobs[64]!))).toBe(0);
    for (const x of blobs.slice(64)) stage(h, x);
    await h.service.ingest(A, b);
    expect(blobs.every((x) => whole(h, x))).toBe(true);
    expect(h.count("device_capture_parts")).toBe(0);
  }, 120_000);

  describe("two streams that name the same files", () => {
    /** The same files staged by a second stream, and its batch. */
    const second = (h: H, blobs: Buffer[], refs: GitBlobRef[]): CaptureBatch => {
      for (const b of blobs) h.service.ingestPart(A, { stream_id: "s2", seq: 0, upload_id: sha(b), sha256: sha(b), total: 1, index: 0, data: b.toString("base64") });
      return { ...turn("t2", untracked(refs)), stream_id: "s2" };
    };

    it.each([
      ["the same order", false],
      ["the opposite order", true],
    ])("in %s, sent at the same time: both end and each file is stored once", async (_name, reversed) => {
      const h = setup();
      // No disk flush: the time limit is there for a wait without end, not for a slow disk.
      h.store.connection().exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF");
      const blobs = files(150);
      const refs = blobs.map((b) => stage(h, b));
      const one = turn("t1", untracked(refs));
      const two = second(h, blobs, reversed ? [...refs].reverse() : refs);
      await Promise.all([h.service.ingest(A, one), h.service.ingest(A, two)]);
      expect(blobs.every((b) => whole(h, b))).toBe(true);
      expect(h.count("device_capture_git_blob_chunks")).toBe(blobs.length);
      expect(h.count("device_capture_turns")).toBe(2);
      expect(h.count("device_capture_parts")).toBe(0);
    }, 20_000);

    it("the one that moves fails: the other moves the file from its own staged chunks", async () => {
      const h = setup();
      const blobs = files(5);
      const refs = blobs.map((b) => stage(h, b));
      const one = turn("t1", untracked(refs));
      const two = second(h, blobs, refs);
      const real = h.store.finishGitBlob.bind(h.store);
      let calls = 0;
      h.store.finishGitBlob = (ref) => {
        if (++calls === 1) throw new Error("database is locked");
        real(ref);
      };
      const out = await Promise.allSettled([h.service.ingest(A, one), h.service.ingest(A, two)]);
      expect(out.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(blobs.every((b) => whole(h, b))).toBe(true);
      expect(h.count("device_capture_turns")).toBe(1);
    }, 20_000);
  });

  it("2,000 small files are moved while other requests and timers keep running with a small delay", async () => {
    const h = setup();
    h.store.connection().exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF");
    const refs = files(2000).map((b) => stage(h, b));
    await h.service.ingest(A, turn("earlier", undefined));
    // Wall time counts waits for the disk and for a free CPU, so it fails on a slow or busy host. The test counts the files
    // written in one turn of the event loop, and compares the CPU time of one stop with the CPU time of the whole upload.
    const filesPerTurn: number[] = [];
    let ended = false;
    let answers = 0;
    let inTurn = 0;
    const putGroup = h.store.putGitBlobGroup.bind(h.store);
    h.store.putGitBlobGroup = (id, stream, chunks, done, clearStep) => {
      if (inTurn === 0)
        setImmediate(() => {
          filesPerTurn.push(inTurn);
          inTurn = 0;
          // One request after each turn that writes. It counts when its answer comes before the upload ends.
          void h.service.history("user-a", READ_ALL, { limit: 10, offset: 0 }).then(() => ended || answers++);
        });
      inTurn += chunks.length;
      return putGroup(id, stream, chunks, done, clearStep);
    };
    const cpuSince = (since: NodeJS.CpuUsage) => {
      const { user, system } = process.cpuUsage(since);
      return (user + system) / 1000;
    };
    const start = process.cpuUsage();
    let last = start;
    let longest = 0;
    let total = 0;
    const note = () => {
      longest = Math.max(longest, cpuSince(last));
      last = process.cpuUsage();
    };
    const timer = setInterval(note, 10);
    await h.service.ingest(A, turn("big", untracked(refs))).finally(() => {
      note();
      total = cpuSince(start);
      clearInterval(timer);
      ended = true;
    });
    // The count of the last turn closes in this turn.
    await new Promise<void>((r) => setImmediate(r));
    expect(answers).toBeGreaterThan(5);
    expect(Math.max(...filesPerTurn)).toBeLessThanOrEqual(64);
    expect(filesPerTurn.reduce((a, b) => a + b, 0)).toBe(2000);
    expect(longest / total, `longest stop ${Math.round(longest)} ms of ${Math.round(total)} ms CPU time`).toBeLessThan(0.25);
    expect(h.count("device_capture_git_blobs")).toBe(2000);
  }, 120_000);
});
