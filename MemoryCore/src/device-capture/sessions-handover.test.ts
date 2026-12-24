/**
 * The first write of a stream after the switch takes the stream over: its row, its pending gaps and its waiting batches move to
 * the file that takes the writes, so every answer is the one a single file would give.
 */

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { sessionsDbPath } from "./store.js";
import { AGENT, batch, DEV, exchanges, mark, rig, sha, STREAM, type Rig } from "./sessions-test-support.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

const markers = (h: Rig, file: string) => h.query<{ stream: string; gen: number }>(file, "SELECT batch_id AS stream, from_seq AS gen FROM device_capture_batches WHERE device_id = ? ORDER BY batch_id", `handover:${DEV.deviceId}`).map((r) => [r.stream, Number(r.gen)]);
const phaseRows = (file: string, h: Rig) => h.query(file, "SELECT * FROM device_capture_batches WHERE device_id LIKE 'copy-%'").length;

/** A stored turn, ten batches behind a hole (so the hole is processed past) and three that wait behind a second hole. */
async function upload(h: Rig) {
  const out: unknown[] = [];
  out.push(await h.send(batch(exchanges(1), [mark("t1", 3)])));
  for (let i = 0; i < 10; i++) out.push(await h.send(batch(exchanges(7 + 3 * i))));
  for (let i = 0; i < 3; i++) out.push(await h.send(batch(exchanges(40 + 3 * i), i === 2 ? [mark("t2", 48)] : [])));
  return out;
}

/** The hole is filled, a new batch arrives and the late rows of the first gap come in. */
async function goOn(h: Rig) {
  return [await h.send(batch(exchanges(37))), await h.send(batch(exchanges(49), [mark("t3", 51)])), await h.send(batch(exchanges(4)))];
}

describe("the take-over of a stream after the switch", () => {
  it("keeps the gaps, the waiting batches and the open marks, and answers as one file does", async () => {
    const one = make();
    one.open(false);
    const before = await upload(one);
    one.open(false);
    const after = await goOn(one);

    const two = make();
    two.open(false);
    expect(await upload(two)).toEqual(before);
    expect(two.store.pendingGaps(DEV.deviceId, STREAM)).toEqual([{ from: 4, to: 6 }]);
    expect(two.store.pieceState(DEV.deviceId, STREAM).count).toBeGreaterThanOrEqual(3);
    two.open(true);
    expect(await goOn(two)).toEqual(after);

    expect(markers(two, two.sessions)).toEqual([[STREAM, 1]]);
    expect(markers(two, two.old)).toEqual([]);
    expect(phaseRows(two.sessions, two)).toBe(0);
    const rows = await two.rows();
    expect(rows.map(({ seq, hash }) => [seq, hash])).toEqual((await one.rows()).map(({ seq, hash }) => [seq, hash]));
    expect(new Set(rows.map((r) => r.seq)).size).toBe(rows.length);
    expect(two.turns()).toEqual(one.turns());
  });

  it("is done once: a later batch does not copy the old state again", async () => {
    const h = make();
    h.open(false);
    await upload(h);
    h.open(true);
    // Until the first write, the answers still come from the file that held the stream.
    expect(h.store.pendingGaps(DEV.deviceId, STREAM)).toEqual([{ from: 4, to: 6 }]);
    expect(h.store.throughSeq(DEV.deviceId, STREAM)).toBe(36);
    await h.send(batch(exchanges(37)));
    await h.send(batch(exchanges(4)));
    expect(h.store.pendingGaps(DEV.deviceId, STREAM)).toEqual([]);
    await h.send(batch(exchanges(49)));
    expect(h.store.pendingGaps(DEV.deviceId, STREAM)).toEqual([]);
    expect(markers(h, h.sessions)).toEqual([[STREAM, 1]]);
  });

  it("publishes the generation in the file that becomes live at each change of the switch, over two full cycles", async () => {
    const script: [boolean, () => ReturnType<typeof batch>[]][] = [
      [true, () => [batch(exchanges(1), [mark("t1", 3)]), batch(exchanges(7)), batch(exchanges(1, 1, "quiet"), [], { stream: "stream-2" })]],
      [false, () => [batch(exchanges(4), [mark("t2", 9)]), batch(exchanges(13)), batch(exchanges(10))]],
      [true, () => [batch(exchanges(19)), batch(exchanges(4, 1, "quiet"), [], { stream: "stream-2" }), batch(exchanges(16), [mark("t3", 21)])]],
      [false, () => [batch(exchanges(22), [mark("t4", 24)])]],
    ];
    const one = make();
    const two = make();
    const live: unknown[] = [];
    for (const [on, batches] of script) {
      one.open(false);
      two.open(on);
      for (const b of batches()) expect(await two.send(b)).toEqual(await one.send(b));
      live.push([markers(two, two.old), markers(two, two.sessions)]);
    }
    expect(live).toEqual([
      // gen 1 writes the sessions file, gen 2 the old one, and so on; stream-2 has no write in gen 2 and keeps its marker.
      [[], [[STREAM, 1], ["stream-2", 1]]],
      [[[STREAM, 2]], [[STREAM, 1], ["stream-2", 1]]],
      [[[STREAM, 2]], [[STREAM, 3], ["stream-2", 1]]],
      [[[STREAM, 4]], [[STREAM, 3], ["stream-2", 1]]],
    ]);
    const rows = await two.rows();
    expect(rows.map(({ stream, seq, hash }) => [stream, seq, hash])).toEqual((await one.rows()).map(({ stream, seq, hash }) => [stream, seq, hash]));
    expect(two.turns()).toEqual(one.turns());
  });

  it("uses a marker that no real device and batch can name", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [], { id: "first" }));
    h.open(true);
    await h.send(batch(exchanges(4), [], { id: "second" }));
    expect(markers(h, h.sessions)).toEqual([[STREAM, 1]]);
    expect(h.store.batchSeen(DEV.deviceId, STREAM)).toBe(false);
    expect((await h.send(batch(exchanges(7), [], { id: STREAM }))).data).toMatchObject({ duplicate: false, through: 9 });
    expect(h.store.batchSeen(DEV.deviceId, STREAM)).toBe(true);
    // A batch that was stored before the switch is still known.
    expect(h.store.batchSeen(DEV.deviceId, "first")).toBe(true);
    expect((await h.send(batch(exchanges(1), [], { id: "first" }))).data).toMatchObject({ duplicate: true });
  });

  it("asks again for the parts and git chunks that only the old file holds, and stores the row and the blob once", async () => {
    const h = make();
    h.open(false);
    const [first, second, third] = exchanges(1) as [ReturnType<typeof exchanges>[number], ReturnType<typeof exchanges>[number], ReturnType<typeof exchanges>[number]];
    const text = JSON.stringify(second);
    const ref = { upload_id: "row-1", sha256: sha(text), size: Buffer.byteLength(text), total: 2 };
    const rowParts = [text.slice(0, 40), text.slice(40)].map((data, index) => ({ stream_id: STREAM, seq: second.seq, upload_id: ref.upload_id, sha256: ref.sha256, total: 2, index, data }));
    const blob = Buffer.from("patch of a file that is larger than one message");
    const blobRef = { sha256: createHash("sha256").update(blob).digest("hex"), size: blob.length, total: 2 };
    const blobParts = [blob.subarray(0, 10), blob.subarray(10)].map((b, index) => ({ stream_id: STREAM, seq: 3, upload_id: blobRef.sha256, sha256: blobRef.sha256, total: 2, index, data: b.toString("base64") }));
    for (const p of [...rowParts, ...blobParts]) expect((await h.frame(2, p)).status).toBe(200);
    const git = { pane: AGENT, tree_hash: sha("tree"), changes: { repos: [{ path: ".", diff: blobRef, untracked: [] }] } };
    const rowBatch = batch([first, { seq: second.seq, parts: ref } as never, third], [], { id: "with-parts", from: 1, to: 3 });
    const gitBatch = batch([], [{ ...mark("t1", 3), git }], { id: "with-blob", from: 4, to: 3 });

    h.open(true);
    expect(await h.send(rowBatch)).toMatchObject({ status: 409, code: "parts_missing", data: { missing: [0, 1] } });
    for (const p of rowParts) await h.frame(2, p);
    expect((await h.send(rowBatch)).status).toBe(200);
    expect(await h.send(gitBatch)).toMatchObject({ status: 409, code: "parts_missing", data: { blobs: [{ sha256: blobRef.sha256, missing: [0, 1] }] } });
    for (const p of blobParts) await h.frame(2, p);
    expect((await h.send(gitBatch)).status).toBe(200);

    expect((await h.rows()).map((r) => [r.file, r.seq])).toEqual([["sessions.db", 1], ["sessions.db", 2], ["sessions.db", 3]]);
    expect(h.query(sessionsDbPath(h.old), "SELECT sha256 FROM device_capture_git_blobs")).toHaveLength(1);
    expect(h.query(h.old, "SELECT sha256 FROM device_capture_git_blobs")).toHaveLength(0);
  });

  it("stores a row or a mark that is sent again after the switch once, and still refuses other content", async () => {
    const h = make();
    h.open(false);
    const marked = { ...mark("t1", 3), d: sha("mark one") };
    await h.send(batch(exchanges(1), [marked], { id: "before" }));
    h.open(true);
    expect((await h.send(batch(exchanges(1), [marked], { id: "again" }))).status).toBe(200);
    expect((await h.rows()).map((r) => [r.file, r.seq])).toEqual([["metadata.history.db", 1], ["metadata.history.db", 2], ["metadata.history.db", 3]]);
    expect(h.turns()).toEqual([{ turn: "t1", start: 0, end: 3, complete: 1, recorded: 1 }]);
    expect(h.query(h.sessions, "SELECT * FROM device_capture_turns")).toHaveLength(0);
    expect(markers(h, h.sessions)).toEqual([[STREAM, 1]]);
    const other = exchanges(1).map((r) => ({ ...r, d: sha(`other ${r.seq}`) }));
    expect(await h.send(batch(other, [], { id: "other-rows" }))).toMatchObject({ status: 409, code: "conflict", data: { seq: 1 } });
    expect(await h.send(batch([], [{ ...marked, d: sha("mark two") }], { id: "other-mark", from: 4, to: 3 }))).toMatchObject({ status: 409, code: "conflict", data: { turn_id: "t1" } });
  });
});
