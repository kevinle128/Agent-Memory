/** With the switch on, nothing Core does writes to the history file. */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { READ_ALL } from "./read-access.js";
import { AGENT, batch, DEV, exchanges, mark, rig, sha, STREAM, type Rig } from "./sessions-test-support.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

const blob = Buffer.from("patch of a file in the working tree");
const blobRef = { sha256: createHash("sha256").update(blob).digest("hex"), size: blob.length, total: 1 };
const git = { pane: AGENT, tree_hash: sha("tree"), changes: { repos: [{ path: ".", diff: blobRef, untracked: [] }] } };
const stage = (h: Rig, seq: number) => h.frame(2, { stream_id: STREAM, seq, upload_id: blobRef.sha256, sha256: blobRef.sha256, total: 1, index: 0, data: blob.toString("base64") });

const state = (file: string) => ({
  sha: createHash("sha256").update(readFileSync(file)).digest("hex"),
  size: statSync(file).size,
  mtime: statSync(file).mtimeMs,
  beside: ["-journal", "-wal", "-shm"].filter((end) => existsSync(file + end)),
});

describe("the history file while the switch is on", () => {
  it("is not changed by any kind of write or read", async () => {
    const h = make();
    h.identityDown = true;
    h.open(false);
    await stage(h, 3);
    await h.send(batch(exchanges(1).slice(0, 2), [{ ...mark("t1", 2), git }]));
    await h.send(batch(exchanges(3, 2), [mark("t3", 8)]));
    h.close();
    const before = state(h.old);

    h.identityDown = false;
    h.sender = { send: async () => ({ outcome: "sent" }) };
    h.open(true);
    // A late reply, a late mark, a waiting batch, and one that differs from what arrives before it.
    await h.send(batch([{ ...exchanges(1)[2]!, seq: 9 }]));
    await h.send(batch(exchanges(10), [mark("t2", 5)]));
    await h.send(batch(exchanges(16).map((r) => ({ ...r, d: sha(`other ${r.seq}`) }))));
    await h.send(batch(exchanges(13, 2), [mark("t4", 18)], { id: "fills" }));
    // A hole that is processed past, then filled.
    for (let i = 0; i < 10; i++) await h.send(batch(exchanges(22 + 3 * i), i === 9 ? [mark("t5", 51)] : []));
    await h.send(batch(exchanges(19)));
    await stage(h, 52);
    await h.send(batch([], [{ ...mark("t6", 51), git }], { id: "git-again", from: 52, to: 51 }));
    await h.drain();
    h.open(true);
    await h.drain();
    await h.read();
    h.service.gitBlobSlice(DEV.userId, READ_ALL, { turnId: "t1", sha256: blobRef.sha256, offset: 0 });
    h.store.teamIdsOf(DEV.userId);
    h.close();

    expect(h.notices.length).toBeGreaterThan(0);
    expect(state(h.old)).toEqual(before);
  });
});
