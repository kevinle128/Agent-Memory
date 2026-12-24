/**
 * The form of a row in the sessions file: the gzip of the head length (4 bytes, big-endian), the head, then the data. The head is
 * the row as JSON with each of `raw`, `req` and `res` replaced by the length of its decoded bytes; the data is those bytes in the
 * key order of the head, so no large value is stored as base64. The old file keeps the gzip of the row JSON.
 */

import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type { CaptureRow } from "./store.js";

// Async zlib only, as for the old form: a sync call on a large row would block the one event loop.
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const BINARY = ["raw", "req", "res"];
const JSON_OPEN = "{".charCodeAt(0);

export async function packSessionRow(row: CaptureRow): Promise<Buffer> {
  const head = { ...row } as unknown as Record<string, unknown>;
  // The protocol does not check the type of these fields, and a number would read back as a length: such a row keeps the JSON form.
  if (BINARY.some((key) => typeof head[key] === "number")) return gzipAsync(JSON.stringify(row), { level: 6 });
  const data: Buffer[] = [];
  for (const key of Object.keys(head)) {
    const value = head[key];
    if (!BINARY.includes(key) || typeof value !== "string") continue;
    const bytes = Buffer.from(value, "base64");
    // Only a text that comes back exactly is replaced.
    if (bytes.toString("base64") !== value) continue;
    head[key] = bytes.length;
    data.push(bytes);
  }
  const text = Buffer.from(JSON.stringify(head));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length);
  return gzipAsync(Buffer.concat([length, text, ...data]), { level: 6 });
}

/** A stored body as its row. `sessionsForm` says which file returned it. */
export async function openRow(sessionsForm: boolean, body: Buffer): Promise<CaptureRow> {
  const all = await gunzipAsync(body);
  // A head length starts with this byte only for a head of 2 GB or more, so it marks the JSON form.
  if (!sessionsForm || all[0] === JSON_OPEN) return JSON.parse(all.toString("utf8")) as CaptureRow;
  let at = 4 + all.readUInt32BE(0);
  const head = JSON.parse(all.toString("utf8", 4, at)) as Record<string, unknown>;
  for (const key of Object.keys(head)) {
    const length = head[key];
    if (!BINARY.includes(key) || typeof length !== "number") continue;
    head[key] = all.toString("base64", at, at + length);
    at += length;
  }
  return head as unknown as CaptureRow;
}
