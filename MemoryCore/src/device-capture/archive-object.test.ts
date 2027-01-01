/** One session as one object: what goes in comes out, and a damaged or other object does not open. */

import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { zstdCompress, zstdDecompress } from "node:zlib";
import { describe, expect, it } from "vitest";
import { openSession, packSession, proofOfPieces, type SessionObject } from "./archive-object.js";

const sample = (): SessionObject => ({
  cursor: 4,
  // A conversation that was built again has numbers that begin above 1.
  pieces: [
    { n: 3, at: 0, text: Buffer.from(`{"model":"m","messages":[{"role":"user","content":"${"xin chào ".repeat(500)}"}`), ranges: '[[0,10],"own bytes"]', sha256: "a".repeat(64), answerSha256: "b".repeat(64) },
    { n: 4, at: 5000, text: Buffer.alloc(0), ranges: "[[0,20]]", sha256: "c".repeat(64), answerSha256: "d".repeat(64) },
  ],
  rows: [
    { deviceId: "dev-a", streamId: "s1", seq: 1, userId: "u", kind: "req", tool: "claude", ex: "e1", agentKey: "a", pid: null, t: 7, digest: null, body: Buffer.from([3, 1, 2]) },
    { deviceId: "dev-a", streamId: "s1", seq: 2, userId: "u", kind: "res", tool: null, ex: "e1", agentKey: null, pid: 9, t: 8, digest: "e".repeat(64), body: randomBytes(1000) },
  ],
});

/** The bytes of an object, changed and packed again, so that only the checks of its content can see the change. */
async function changed(object: Buffer, edit: (bytes: Buffer) => void): Promise<Buffer> {
  const bytes = await promisify(zstdDecompress)(object);
  edit(bytes);
  return promisify(zstdCompress)(bytes);
}

describe("the object of a session", () => {
  it("gives back every piece and every row, and is smaller than its repeated text", async () => {
    const s = sample();
    const object = await packSession(s);
    expect(object.length).toBeLessThan(s.pieces[0]!.text.length);
    expect(await openSession(object, 4)).toEqual(s);
  });

  it("does not open as another version of the session", async () => {
    await expect(openSession(await packSession(sample()), 5)).rejects.toThrow("another cursor");
  });

  it("does not open when a byte changed on the way, or when a part is missing", async () => {
    const object = await packSession(sample());
    const flipped = Buffer.from(object);
    flipped[flipped.length >> 1]! ^= 1;
    await expect(openSession(flipped, 4)).rejects.toThrow();
    // Content is cut off, not only the checksum of the frame: some versions of Node open a frame that lacks only that.
    await expect(openSession(object.subarray(0, object.length >> 1), 4)).rejects.toThrow();
  });

  it("does not open when its content is not what its first line says", async () => {
    const object = await packSession(sample());
    const last = (b: Buffer) => (b[b.length - 1]! ^= 1);
    const text = (b: Buffer) => (b[b.indexOf(10) + 1]! ^= 1);
    for (const edit of [last, text]) await expect(openSession(await changed(object, edit), 4)).rejects.toThrow("damaged");
  });

  it("has one proof for the same text and calls", async () => {
    const s = sample();
    const opened = await openSession(await packSession(s), 4);
    expect(proofOfPieces(opened.pieces)).toBe(proofOfPieces(s.pieces));
    expect(proofOfPieces(s.pieces.slice(0, 1))).not.toBe(proofOfPieces(s.pieces));
  });
});
