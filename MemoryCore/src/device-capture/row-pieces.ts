/**
 * The form of a row whose `raw` is cut into pieces, each stored once for the whole file. A coding tool sends its whole
 * conversation again with every request, so nearly all of a request is already stored with the one before it.
 *
 * Body: a mark byte, the gzip of the head length (4 bytes, big-endian), the head (the row as JSON with `raw` replaced by its
 * length) and the SHA-256 of each piece in order, then the unpacked size of the row (4 bytes, little-endian, where a gzip has it).
 */

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gunzipSync, gzip, gzipSync } from "node:zlib";
import type { CaptureRow } from "./store.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** The first byte of a body in this form. A gzip starts with 0x1f. */
const MARK = 0x02;
/** A smaller `raw` is stored as it is: the list and the lookups would cost more than they save. */
const MIN_RAW_BYTES = 16 * 1024;
const MIN_PIECE = 1024;
const MAX_PIECE = 256 * 1024;
/** A piece ends where the top 15 bits of the rolling hash are zero, so after 32 KiB on average. */
const CUT_MASK = 0xfffe0000;
/** Other work of the process runs after this many bytes were cut. */
export const YIELD_BYTES = 512 * 1024;
const BASE64_SLICE_BYTES = YIELD_BYTES - (YIELD_BYTES % 3);
const SHA_BYTES = 32;
const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One fixed random number for each byte value. Another table cuts at other places, and new rows would share nothing with stored ones. */
const GEAR = (() => {
  let x = 1;
  return Uint32Array.from({ length: 256 }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  });
})();

export interface Piece {
  sha: Buffer;
  /** The bytes of the piece. */
  data: Buffer;
  /** Its gzip; absent when the piece was stored already, with the right content, at the time of packing. */
  packed?: Buffer;
}

/** A body with the pieces it names, each one once. */
export interface PiecedBody {
  body: Buffer;
  pieces: Piece[];
}

export const isPieced = (body: Uint8Array): boolean => body[0] === MARK;

/** Cuts at places that the content gives, so an insert in the middle changes only the pieces around it. */
export async function cutPieces(raw: Buffer): Promise<Buffer[]> {
  const out: Buffer[] = [];
  let start = 0;
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 1) + GEAR[raw[i]!]!) >>> 0;
    const size = i - start + 1;
    if (size >= MIN_PIECE && ((hash & CUT_MASK) === 0 || size >= MAX_PIECE)) {
      out.push(raw.subarray(start, i + 1));
      start = i + 1;
      hash = 0;
    }
    if (i % YIELD_BYTES === YIELD_BYTES - 1) await new Promise<void>((r) => setImmediate(r));
  }
  if (start < raw.length) out.push(raw.subarray(start));
  return out;
}

/** Whether a stored gzip unpacks to exactly these bytes. The output is limited, so a damaged value cannot take much memory. */
const holds = async (packed: Uint8Array, data: Buffer): Promise<boolean> => !!(await gunzipAsync(packed, { maxOutputLength: data.length }).catch(() => null))?.equals(data);

export async function isWholeBase64(text: string, raw: Buffer): Promise<boolean> {
  let offset = 0;
  for (let at = 0; at < raw.length; at += BASE64_SLICE_BYTES) {
    const end = Math.min(raw.length, at + BASE64_SLICE_BYTES);
    const part = raw.subarray(at, end).toString("base64");
    if (text.slice(offset, offset + part.length) !== part) return false;
    offset += part.length;
    if (end - at === BASE64_SLICE_BYTES) await pause();
  }
  return offset === text.length;
}

/** The row in pieces, or null when this form does not fit it. `stored` gives the gzip of a piece that is stored already. */
export async function packPieces(row: CaptureRow, stored: (sha: Buffer) => Uint8Array | undefined): Promise<PiecedBody | null> {
  // Replies do not repeat.
  if (row.kind === "res" || typeof row.raw !== "string" || row.raw.length < (MIN_RAW_BYTES * 4) / 3) return null;
  const raw = Buffer.from(row.raw, "base64");
  // Only a text that comes back exactly is replaced.
  if (!(await isWholeBase64(row.raw, raw))) return null;
  const list: Buffer[] = [];
  const pieces = new Map<string, Piece>();
  for (const data of await cutPieces(raw)) {
    const sha = createHash("sha256").update(data).digest();
    list.push(sha);
    const key = sha.toString("latin1");
    if (pieces.has(key)) continue;
    // A stored piece is not trusted by its name: rows that name a damaged one cannot be read, this new row too.
    const old = stored(sha);
    pieces.set(key, { sha, data, ...(old && (await holds(old, data)) ? {} : { packed: await gzipAsync(data, { level: 6 }) }) });
  }
  const head = Buffer.from(JSON.stringify({ ...row, raw: raw.length }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(head.length + raw.length);
  return { body: Buffer.concat([Buffer.of(MARK), await gzipAsync(Buffer.concat([length, head, ...list]), { level: 6 }), size]), pieces: [...pieces.values()] };
}

const listOf = (inner: Buffer): Buffer[] => {
  const list = inner.subarray(4 + inner.readUInt32BE(0));
  return Array.from({ length: list.length / SHA_BYTES }, (_, i) => list.subarray(i * SHA_BYTES, (i + 1) * SHA_BYTES));
};

const inside = (body: Uint8Array) => body.subarray(1, body.length - 4);

/** The pieces a body names, each one once. */
export function piecesOf(body: Uint8Array): Buffer[] {
  return [...new Map(listOf(gunzipSync(inside(body))).map((sha) => [sha.toString("latin1"), sha])).values()];
}

/** A body with the gzip of each piece it names, in order; undefined for a piece that is gone. */
export interface ReadBody {
  body: Uint8Array;
  pieces?: { sha: Buffer; packed: Uint8Array | undefined }[];
}

/** Reads the pieces of a body, if it names some. It runs in one step with the read of the body: a delete in between would take them. */
export function readPieces(body: Uint8Array, get: () => (sha: Buffer) => Uint8Array | undefined): ReadBody {
  if (!isPieced(body)) return { body };
  const one = get();
  return { body, pieces: listOf(gunzipSync(inside(body))).map((sha) => ({ sha, packed: one(sha) })) };
}

/** The row of a body in this form. Throws when a piece is gone or is not what its name says. */
export async function openPieces({ body, pieces }: ReadBody): Promise<CaptureRow> {
  const inner = await gunzipAsync(inside(body));
  const head = JSON.parse(inner.toString("utf8", 4, 4 + inner.readUInt32BE(0))) as Record<string, unknown>;
  const parts: Buffer[] = [];
  for (const { sha, packed } of pieces ?? []) {
    if (!packed) throw new Error("a piece of a stored row is missing");
    const data = await gunzipAsync(packed);
    if (!createHash("sha256").update(data).digest().equals(sha)) throw new Error("a piece of a stored row is damaged");
    parts.push(data);
  }
  const raw = Buffer.concat(parts);
  if (raw.length !== head.raw) throw new Error("a stored row has another length than its pieces");
  head.raw = raw.toString("base64");
  return head as unknown as CaptureRow;
}

export const gzipPiece = (p: Piece): Buffer => p.packed ?? gzipSync(p.data, { level: 6 });
