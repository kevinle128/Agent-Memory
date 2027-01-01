/**
 * One session as one object: the pieces of its conversation and the stored rows that leave Core with them, with all their
 * columns. One line of JSON (format, cursor, proof, lengths), then the bytes, all in one zstd frame with a checksum. The
 * texts and ranges go in without their gzip, so that the compression sees what they repeat.
 */

import { hash } from "node:crypto";
import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";
import { conversationProof } from "./conversation-proof.js";

export interface ArchivedPiece {
  n: number;
  at: number;
  text: Buffer;
  /** The JSON of the ranges. */
  ranges: string;
  sha256: string;
  answerSha256: string | null;
}

/** A row of the sessions file as it is stored. */
export interface ArchivedRow {
  deviceId: string;
  streamId: string;
  seq: number;
  userId: string;
  kind: string;
  tool: string | null;
  ex: string | null;
  agentKey: string | null;
  pid: number | null;
  t: number;
  digest: string | null;
  body: Buffer;
}

export interface SessionObject {
  cursor: number;
  pieces: ArchivedPiece[];
  rows: ArchivedRow[];
}

const FORMAT = 1;
// A window of 128 MiB lets a long session find the text that it repeats.
const WINDOW_LOG = 27;

interface Head {
  format: number;
  cursor: number;
  proof: string;
  rowsHash: string;
  pieces: [n: number, at: number, textLength: number, rangesLength: number, sha256: string, answerSha256: string | null][];
  rows: [string, string, number, string, string, string | null, string | null, string | null, number | null, number, string | null, number][];
}

/** The proof that Langfuse must answer for the conversation of these pieces. */
export const proofOfPieces = (pieces: ArchivedPiece[]): string =>
  conversationProof(Buffer.concat(pieces.map((p) => p.text)), pieces.map((p) => ({ n: p.n, ranges: p.ranges, sha256: p.sha256, answerSha256: p.answerSha256 ?? "" })));

const columnsOf = (r: ArchivedRow): Head["rows"][number] => [r.deviceId, r.streamId, r.seq, r.userId, r.kind, r.tool, r.ex, r.agentKey, r.pid, r.t, r.digest, r.body.length];

/** One hash over all columns and bodies of the rows. */
export const hashOfRows = (rows: ArchivedRow[]): string =>
  hash("sha256", JSON.stringify(rows.map((r) => [...columnsOf(r), hash("sha256", r.body, "hex")])), "hex");

export async function packSession({ cursor, pieces, rows }: SessionObject): Promise<Buffer> {
  const ranges = pieces.map((p) => Buffer.from(p.ranges));
  const head: Head = {
    format: FORMAT,
    cursor,
    proof: proofOfPieces(pieces),
    rowsHash: hashOfRows(rows),
    pieces: pieces.map((p, i) => [p.n, p.at, p.text.length, ranges[i]!.length, p.sha256, p.answerSha256]),
    rows: rows.map(columnsOf),
  };
  const all = Buffer.concat([Buffer.from(`${JSON.stringify(head)}\n`), ...pieces.map((p) => p.text), ...ranges, ...rows.map((r) => r.body)]);
  return promisify(zstdCompress)(all, {
    params: { [constants.ZSTD_c_compressionLevel]: 9, [constants.ZSTD_c_windowLog]: WINDOW_LOG, [constants.ZSTD_c_checksumFlag]: 1 },
  });
}

/** Throws when the object is damaged, or holds another version of the session than `cursor`. */
export async function openSession(object: Buffer, cursor: number): Promise<SessionObject> {
  const all = await promisify(zstdDecompress)(object, { maxOutputLength: 1 << 30, params: { [constants.ZSTD_d_windowLogMax]: WINDOW_LOG } });
  let at = all.indexOf(10) + 1;
  const head = JSON.parse(all.toString("utf8", 0, at)) as Head;
  if (head.format !== FORMAT) throw new Error("the object of a session has an unknown format");
  if (head.cursor !== cursor) throw new Error("the object of a session holds another cursor");
  const take = (length: number): Buffer => all.subarray(at, (at += length));
  const texts = head.pieces.map((p) => take(p[2]));
  const ranges = head.pieces.map((p) => take(p[3]).toString("utf8"));
  const pieces = head.pieces.map(([n, start, , , sha256, answerSha256], i) => ({ n, at: start, text: texts[i]!, ranges: ranges[i]!, sha256, answerSha256 }));
  const rows = head.rows.map(([deviceId, streamId, seq, userId, kind, tool, ex, agentKey, pid, t, digest, length]) => ({
    deviceId, streamId, seq, userId, kind, tool, ex, agentKey, pid, t, digest, body: take(length),
  }));
  if (at !== all.length || proofOfPieces(pieces) !== head.proof || hashOfRows(rows) !== head.rowsHash) throw new Error("the object of a session is damaged");
  return { cursor, pieces, rows };
}
