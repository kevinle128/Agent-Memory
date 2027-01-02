/** How the body of a captured HTTP message is unpacked, for the readers of the timeline and of the history export. */

import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants, createZstdCompress, gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { rawExchange, readHttp } from "./parse.js";
import type { CaptureRow } from "./store.js";
import { chunked, httpRequest } from "./test-support.js";

const MB = 1024 * 1024;
const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

const message = (encoding: string, body: Buffer, extra: Record<string, string> = {}) => httpRequest("/v1/x", null, { "content-encoding": encoding, ...extra }, body);
const read = async (raw: Buffer) => readHttp(raw);
const bodyOf = async (body: Buffer) => (await read(message("zstd", body)))?.body;

/** As a stream encoder writes it: the text in parts, and the end after them. It puts an empty frame after the text. */
async function streamed(text: Buffer): Promise<Buffer> {
  const out: Buffer[] = [];
  const encoder = createZstdCompress().on("data", (d: Buffer) => out.push(d));
  const ended = once(encoder, "end");
  encoder.write(text.subarray(0, text.length >> 1));
  encoder.write(text.subarray(text.length >> 1));
  encoder.end();
  await ended;
  return Buffer.concat(out);
}

/** A frame that holds no text, which a reader passes over by its length. */
function skippable(length: number): Buffer {
  const frame = Buffer.alloc(8 + length, 7);
  frame.writeUInt32LE(0x184d2a53, 0);
  frame.writeUInt32LE(length, 4);
  return frame;
}

const exact = (size: number) => Buffer.from(randomBytes(size).toString("base64").slice(0, size));
const SHORT = Buffer.from(JSON.stringify({ input: "xin chào — 你好" }));

describe("a body packed with zstd", () => {
  const halves = (text: Buffer) => [text.subarray(0, text.length >> 1), text.subarray(text.length >> 1)];
  const packings: [string, (text: Buffer) => Buffer | Promise<Buffer>][] = [
    ["at once", (text) => zstdCompressSync(text)],
    ["with a checksum", (text) => zstdCompressSync(text, CHECKSUM)],
    ["as a stream", streamed],
    ["in two frames", (text) => Buffer.concat(halves(text).map((half) => zstdCompressSync(half)))],
    ["in two frames with checksums", (text) => Buffer.concat(halves(text).map((half) => zstdCompressSync(half, CHECKSUM)))],
  ];
  for (const [how, pack] of packings) {
    it(`gives the text back when it is packed ${how}, also in HTTP chunks`, async () => {
      for (const text of [SHORT, exact(16_384), exact(131_072)]) {
        const packed = await pack(text);
        expect((await bodyOf(packed))?.equals(text)).toBe(true);
        const inChunks = await read(message("zstd", chunked(packed, 1000), { "transfer-encoding": "chunked" }));
        expect(inChunks?.body.equals(text)).toBe(true);
      }
    });
  }

  it("is not read when it unpacks to more than 64 MB, in one frame or in three together", async () => {
    const half = zstdCompressSync(Buffer.alloc(32 * MB));
    // Only lengths are compared: a failed check that printed 64 MB would stop the test process.
    const lengthOf = async (body: Buffer) => (await bodyOf(body))?.length;
    expect(await lengthOf(zstdCompressSync(Buffer.alloc(64 * MB + 1)))).toBeUndefined();
    expect(await lengthOf(Buffer.concat([half, half, half]))).toBeUndefined();
    // Exactly 64 MB is still read, also with an empty frame after it.
    expect(await lengthOf(Buffer.concat([half, half, zstdCompressSync(Buffer.alloc(0))]))).toBe(64 * MB);
  });

  it("is read with 1,000 frames and not with 1,001", async () => {
    const one = zstdCompressSync("x");
    expect((await bodyOf(Buffer.concat(Array<Buffer>(1000).fill(one))))?.toString()).toBe("x".repeat(1000));
    expect(await read(message("zstd", Buffer.concat(Array<Buffer>(1001).fill(one))))).toBeNull();
    expect(await read(message("zstd", Buffer.concat([...Array<Buffer>(1000).fill(skippable(0)), one])))).toBeNull();
  });

  it("is read past a skippable frame before or after the text, and not with a cut one", async () => {
    const packed = zstdCompressSync(SHORT);
    for (const body of [Buffer.concat([packed, skippable(15)]), Buffer.concat([skippable(15), packed])]) expect((await bodyOf(body))?.equals(SHORT)).toBe(true);
    expect(await read(message("zstd", Buffer.concat([packed, skippable(15)]).subarray(0, -1)))).toBeNull();
  });

  it("is kept as it came in the history export when it is cut, with the mark body_undecoded", async () => {
    const cut = zstdCompressSync(SHORT).subarray(0, -1);
    const rows: CaptureRow[] = [{ seq: 1, t: 1, kind: "req", ex: "x", tool: "codex", raw: message("zstd", cut).toString("base64") }];
    expect(await rawExchange(rows, 0)).toEqual({ input: [{ text: cut.toString("base64"), base64: true }], output: [], flags: ["body_undecoded"] });
  });
});

describe("a body that cannot be unpacked", () => {
  const text = Buffer.from(JSON.stringify({ input: Array.from({ length: 200 }, (_, i) => `line ${i}`) }));
  /** The packed text, and the length of the check at its end. */
  const packers: [string, Buffer, number][] = [
    ["gzip", gzipSync(text), 8],
    ["zstd", zstdCompressSync(text, CHECKSUM), 4],
  ];
  for (const [encoding, packed, check] of packers) {
    it(`gives no message, for ${encoding}`, async () => {
      const wrong = Buffer.from(packed);
      wrong[packed.length - check]! ^= 1;
      const bodies: [string, Buffer][] = [
        ["cut by 1 byte", packed.subarray(0, -1)],
        ["cut by its check", packed.subarray(0, -check)],
        ["cut by half", packed.subarray(0, packed.length >> 1)],
        ["empty", Buffer.alloc(0)],
        ["with other bytes after it", Buffer.concat([packed, Buffer.from("more")])],
        ["not packed at all", text],
        ["with a wrong check", wrong],
      ];
      expect((await read(message(encoding, packed)))?.body.equals(text)).toBe(true);
      const readable: string[] = [];
      for (const [what, body] of bodies) if (await read(message(encoding, body))) readable.push(what);
      expect(readable).toEqual([]);
    });
  }
});
