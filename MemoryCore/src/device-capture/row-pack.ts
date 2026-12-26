/**
 * A packed row: the plugin sends of `raw` only the bytes that an earlier row of the stream does not hold. A coding tool sends its
 * whole conversation again with every request, so most of a request is a copy of the one before.
 *
 * `raw` = for each op [n, at, len]: the next n bytes of `data`, then `len` bytes of the base from `at`; at the end the rest of `data`.
 * The digest of the row covers the rebuilt row, so a wrong base or a damaged pack is never stored.
 */

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";
import type { CaptureRow } from "./store.js";

const brotliAsync = promisify(brotliDecompress);

export interface RowPack {
  /** The row with an empty `raw`. */
  row: CaptureRow;
  /** The number of the row that the copies come from: a stored row, or an earlier one of the batch. */
  base?: number;
  ops: [number, number, number][];
  /** base64 of the brotli of the bytes that the base does not hold. */
  data: string;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The bytes the ops copy, or null when the pack is not well formed. */
export function copiedBytes(p: RowPack): number | null {
  if (!p || typeof p !== "object" || !p.row || typeof p.row !== "object" || typeof p.data !== "string" || !Array.isArray(p.ops)) return null;
  if (p.base === undefined ? p.ops.length > 0 : !isInt(p.base)) return null;
  let sum = 0;
  for (const op of p.ops) {
    if (!Array.isArray(op) || op.length !== 3 || !op.every(isInt)) return null;
    sum += op[2];
  }
  return sum;
}

/** The row as the plugin holds it, with its digest; null when the pack does not give the row that the digest stands for. */
export async function unpackRow(p: RowPack, digest: string, base: Buffer | undefined, limit: number): Promise<{ row: CaptureRow; raw: Buffer } | null> {
  const copied = copiedBytes(p);
  if (copied === null || copied > limit) return null;
  const data = await brotliAsync(Buffer.from(p.data, "base64"), { maxOutputLength: limit - copied + 1 }).catch(() => null);
  if (!data) return null;
  const out: Buffer[] = [];
  let from = 0;
  for (const [n, at, len] of p.ops) {
    if (from + n > data.length || !base || at + len > base.length) return null;
    out.push(data.subarray(from, from + n), base.subarray(at, at + len));
    from += n;
  }
  out.push(data.subarray(from));
  const raw = Buffer.concat(out);
  const row = { ...p.row, raw: raw.toString("base64") };
  if (createHash("sha256").update(JSON.stringify(row)).digest("hex") !== digest) return null;
  return { row: { ...row, d: digest }, raw };
}
