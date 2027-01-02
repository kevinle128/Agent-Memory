/**
 * Readers for what the recorder kept of an exchange, byte for byte: HTTP messages, event streams and WebSocket frames. The
 * per-provider timeline is built from them in `timeline.ts`; the raw export at the end gives the bodies as received.
 */

import { promisify } from "node:util";
import { brotliDecompressSync, constants, createInflateRaw, gunzipSync, inflateSync, zstdDecompress } from "node:zlib";
import type { CaptureRow } from "./store.js";

// ── HTTP ─────────────────────────────────────────────────────────────────────────────────────────

export interface HttpMessage {
  start: string;
  headers: Record<string, string>;
  body: Buffer;
}

function dechunk(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let i = 0;
  while (i < raw.length) {
    const nl = raw.indexOf("\r\n", i);
    if (nl < 0) break;
    const token = raw.subarray(i, nl).toString("latin1").split(";")[0]!.trim();
    // Only a plain hex size that fits in what is left: a negative or malformed size would loop forever.
    if (!/^[0-9a-fA-F]{1,8}$/.test(token)) break;
    const size = parseInt(token, 16);
    if (size === 0 || nl + 2 + size > raw.length) break;
    parts.push(raw.subarray(nl + 2, nl + 2 + size));
    i = nl + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

/** Largest body a compressed message may expand to: a small upload must not inflate to gigabytes. */
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

const ZSTD_MAGIC = 0xfd2fb528;
/** A frame whose magic number is one of the 16 from here on holds no text, and says its length. */
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;
/** Each unpacked frame keeps a buffer of at least 16 KiB until the last one, so a body of very many small frames is refused. */
const MAX_ZSTD_FRAMES = 1000;

/**
 * Where the zstd frame that starts at `at` ends, by its own lengths (RFC 8878, 3.1.1); -1 when it is not whole. Node unpacks a
 * cut frame without an error, only with less text, so the end is looked for here.
 */
function zstdFrameEnd(body: Buffer, at: number): number {
  if (body.length >= at + 8 && (body.readUInt32LE(at) & 0xfffffff0) === ZSTD_SKIPPABLE_MAGIC) {
    const end = at + 8 + body.readUInt32LE(at + 4);
    return end <= body.length ? end : -1;
  }
  if (body.length < at + 5 || body.readUInt32LE(at) !== ZSTD_MAGIC) return -1;
  const header = body[at + 4]!;
  const single = (header >> 5) & 1;
  // The window, the dictionary id and the size of the content, each as long as the header says.
  let end = at + 5 + (single ? 0 : 1) + [0, 1, 2, 4][header & 3]! + [single, 2, 4, 8][header >> 6]!;
  for (let last = 0; !last; ) {
    if (end + 3 > body.length) return -1;
    const block = body.readUIntLE(end, 3);
    last = block & 1;
    // A block of one repeated byte (type 1) holds that byte only.
    end += 3 + (((block >> 1) & 3) === 1 ? 1 : block >> 3);
  }
  if (header & 4) end += 4;
  return end <= body.length ? end : -1;
}

const zstdFrame = promisify(zstdDecompress);

/** The text of a zstd body of one or more frames. Throws when the body is not whole, too large or of too many frames. */
async function unzstd(body: Buffer): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  let at = 0;
  let frames = 0;
  do {
    const end = zstdFrameEnd(body, at);
    if (end < 0 || ++frames > MAX_ZSTD_FRAMES) throw new Error("zstd body not whole or of too many frames");
    if (body.readUInt32LE(at) === ZSTD_MAGIC) {
      // One byte more than what is left: the empty frame after a text of the full size asks for a limit above zero.
      const part = await zstdFrame(body.subarray(at, end), { maxOutputLength: MAX_DECOMPRESSED_BYTES - size + 1 });
      size += part.length;
      if (size > MAX_DECOMPRESSED_BYTES) throw new Error("zstd body too large");
      parts.push(part);
    }
    at = end;
  } while (at < body.length);
  return Buffer.concat(parts);
}

/** The start line and headers of a raw HTTP/1.1 message, with its body as it was sent. Null when the header block is not whole. */
export function readHead(raw: Buffer): HttpMessage | null {
  const end = raw.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const lines = raw.subarray(0, end).toString("latin1").split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { start: lines[0] ?? "", headers, body: raw.subarray(end + 4) };
}

/** A raw HTTP/1.1 message with its body unchunked and uncompressed. Null when it cannot be read. */
export async function readHttp(raw: Buffer | undefined): Promise<HttpMessage | null> {
  const head = raw && readHead(raw);
  if (!head) return null;
  const { headers } = head;
  let { body } = head;
  try {
    if (/chunked/i.test(headers["transfer-encoding"] ?? "")) body = dechunk(body);
    const enc = (headers["content-encoding"] ?? "").toLowerCase();
    if (enc === "gzip") body = gunzipSync(body, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    else if (enc === "br") body = brotliDecompressSync(body, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    else if (enc === "deflate") body = inflateSync(body, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    else if (enc === "zstd") body = await unzstd(body);
  } catch {
    return null;
  }
  return { ...head, body };
}

export const pathOf = (m: HttpMessage) => (m.start.split(" ")[1] ?? "").split("?")[0] ?? "";

export function jsonOf(m: HttpMessage | null): Record<string, unknown> | null {
  if (!m) return null;
  try {
    const v: unknown = JSON.parse(m.body.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The `data:` payloads of an event stream, parsed; lines that are not JSON are skipped. */
export function sseEvents(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const v: unknown = JSON.parse(data);
      if (v && typeof v === "object") out.push(v as Record<string, unknown>);
    } catch {
      // not an event
    }
  }
  return out;
}

export const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string => (typeof v === "string" ? v : "");

// ── WebSocket ────────────────────────────────────────────────────────────────────────────────────

const TAIL = Buffer.from([0, 0, 0xff, 0xff]);

export interface WsMessage {
  bytes: Buffer;
  /** Index of the first frame of the message. */
  frame: number;
  /** Set only when `keepAll` is on: the message could not be inflated, so `bytes` is the payload as sent. */
  failed?: true;
}

/**
 * Reads the whole frames of one direction, one at a time and in order: unmasks, joins fragments, inflates with one context.
 * A call gives the message that its frame completes; `frame` is the `tag` of the first frame of that message.
 * By default only text messages that can be read come back (the L0 rule). With `keepAll` a binary message is kept too, and a
 * message that cannot be inflated comes back as its payload as sent, marked `failed`.
 */
function wsReader(deflated: boolean, keepAll: boolean): (f: Buffer, tag: number) => Promise<WsMessage | undefined> {
  const inflater = deflated ? createInflateRaw({ maxOutputLength: MAX_DECOMPRESSED_BYTES }) : null;
  inflater?.on("error", () => undefined);
  const inflate = async (payload: Buffer): Promise<Buffer> => {
    // A stream that failed on an earlier frame is closed: nothing after it can be read.
    if (inflater!.destroyed) throw new Error("inflater closed");
    const out: Buffer[] = [];
    let size = 0;
    let onErr: (e: Error) => void = () => undefined;
    let onClose: () => void = () => undefined;
    const on = (d: Buffer) => {
      size += d.length;
      if (size > MAX_DECOMPRESSED_BYTES) inflater!.destroy(new Error("message too large"));
      else out.push(d);
    };
    inflater!.on("data", on);
    try {
      await new Promise<void>((ok, bad) => {
        // Bad deflate data errors and destroys the stream without calling the flush callback.
        onErr = (e: Error) => bad(e);
        onClose = () => bad(new Error("inflater closed"));
        inflater!.once("error", onErr);
        inflater!.once("close", onClose);
        inflater!.write(Buffer.concat([payload, TAIL]), (e) => e && bad(e));
        inflater!.flush(constants.Z_SYNC_FLUSH, () => ok());
      });
    } finally {
      inflater!.off("data", on);
      inflater!.off("error", onErr);
      inflater!.off("close", onClose);
    }
    return Buffer.concat(out);
  };
  let parts: Buffer[] = [];
  let compressed = false;
  let opcode = 0;
  // A message without a start frame counts from the first frame that was read.
  let first: number | undefined;
  return async (f, tag) => {
    first ??= tag;
    if (f.length < 2) return undefined;
    const fin = !!(f[0]! & 0x80);
    const rsv1 = !!(f[0]! & 0x40);
    const op = f[0]! & 0xf;
    if (op >= 8) return undefined;
    const masked = !!(f[1]! & 0x80);
    let len = f[1]! & 0x7f;
    let off = 2;
    // A frame too short for its own extended length is left out.
    if ((len === 126 && f.length < 4) || (len === 127 && f.length < 10)) return undefined;
    if (len === 126) (len = f.readUInt16BE(2), (off = 4));
    else if (len === 127) (len = Number(f.readBigUInt64BE(2)), (off = 10));
    let payload = f.subarray(off + (masked ? 4 : 0), off + (masked ? 4 : 0) + len);
    if (masked) {
      const mask = f.subarray(off, off + 4);
      payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
    }
    if (op !== 0) {
      parts = [];
      compressed = rsv1;
      opcode = op;
      first = tag;
    }
    parts.push(payload);
    if (!fin) return undefined;
    const whole = Buffer.concat(parts);
    parts = [];
    if (opcode !== 1 && !keepAll) return undefined;
    try {
      return { bytes: compressed && inflater ? await inflate(whole) : whole, frame: first };
    } catch {
      // a message that cannot be read is left out of the L0; the export keeps it as it was sent
      return keepAll ? { bytes: whole, frame: first, failed: true } : undefined;
    }
  };
}

/** The messages of a run of whole frames in order; `frame` is the index of the first frame of each. See `wsReader`. */
export async function wsMessagesRaw(frames: Buffer[], deflated: boolean, keepAll: boolean): Promise<WsMessage[]> {
  const read = wsReader(deflated, keepAll);
  const messages: WsMessage[] = [];
  for (const [index, f] of frames.entries()) {
    const m = await read(f, index);
    if (m) messages.push(m);
  }
  return messages;
}


export const parseJson = (text: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

// ── per provider ─────────────────────────────────────────────────────────────────────────────────

/** Codex thread sources of auxiliary calls (memory consolidation, titles): the proxy's list. */
const CODEX_AUX_THREAD_SOURCES = new Set(["memory_consolidation", "system", "thread_title"]);

/** True for a Codex auxiliary call, by the memgen header or the thread source (body or `x-codex-turn-metadata`). */
export function codexAuxiliary(headers: Record<string, string> | undefined, body: Record<string, unknown>): boolean {
  if (headers?.["x-openai-memgen-request"] === "true") return true;
  const meta = asRecord(body.client_metadata);
  let source = str(meta.thread_source);
  if (!source) {
    const turnMeta = parseJson(headers?.["x-codex-turn-metadata"] ?? str(meta["x-codex-turn-metadata"]));
    source = str(turnMeta?.thread_source);
  }
  return CODEX_AUX_THREAD_SOURCES.has(source);
}

// ── raw export ───────────────────────────────────────────────────────────────────────────────────

/** One body or message as the export gives it: UTF-8 text as text, anything else as base64. */
export interface RawPart {
  text: string;
  base64?: true;
}

export interface RawExchange {
  /** What the tool sent: the request body, or the WebSocket messages to the server, in order. */
  input: RawPart[];
  /** What came back: the response body, or the WebSocket messages from the server, in order. */
  output: RawPart[];
  /** `hidden`, `retry`, `truncated` (set on rows), `inflate_failed` and `body_undecoded` (set while reading), sorted. */
  flags: string[];
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function partOf(b: Buffer): RawPart {
  try {
    return { text: utf8.decode(b) };
  } catch {
    return { text: b.toString("base64"), base64: true };
  }
}

/** The rows in the order `exchangeReader` takes them: the frames after every other row, the upgrade of the socket among those. */
export const framesLast = <T extends { kind: string }>(rows: T[]): T[] => [...rows.filter((r) => r.kind !== "ws-frame"), ...rows.filter((r) => r.kind === "ws-frame")];

/**
 * Reads the rows of one exchange for the history export, one at a time, in the order of `framesLast`. A row gives at most one
 * part: given as received, nothing cut and nothing dropped. The request line, the headers and the upgrade of a socket are not
 * given (they carry the user's credentials). Rows flagged hidden, retry or truncated are kept and named in `flags`. WebSocket
 * messages with a frame number up to `fromSeq` belong to an earlier turn: they feed the inflate context and give nothing.
 * `seq` is the number of the row where the part begins.
 */
export function exchangeReader(fromSeq: number) {
  const flags = new Set<string>();
  const sockets: Partial<Record<"c2s" | "s2c", ReturnType<typeof wsReader>>> = {};
  let deflated = false;
  const body = async (raw: string): Promise<Buffer | null> => {
    const buf = Buffer.from(raw, "base64");
    const msg = await readHttp(buf);
    if (msg) return msg.body;
    // A body that cannot be unpacked is kept as it came. Without the end of the head there is no body to give.
    flags.add("body_undecoded");
    const end = buf.indexOf("\r\n\r\n");
    return end < 0 ? null : buf.subarray(end + 4);
  };
  const read = async (r: CaptureRow): Promise<{ to: "input" | "output"; part: RawPart; seq: number } | undefined> => {
    if (r.hidden) flags.add("hidden");
    if (r.retry) flags.add("retry");
    if (r.truncated) flags.add("truncated");
    if ((r.kind === "req" || r.kind === "res") && r.raw) {
      const b = await body(r.raw);
      if (b) return { to: r.kind === "req" ? "input" : "output", part: partOf(b), seq: r.seq };
    } else if (r.kind === "ws-open") {
      deflated = /permessage-deflate/i.test(r.res ? Buffer.from(r.res, "base64").toString("latin1") : "");
    } else if (r.kind === "ws-frame" && r.raw) {
      const dir = r.dir === "c2s" ? "c2s" : "s2c";
      const m = await (sockets[dir] ??= wsReader(deflated, true))(Buffer.from(r.raw, "base64"), r.seq);
      if (!m || m.frame <= fromSeq) return undefined;
      if (m.failed) flags.add("inflate_failed");
      return { to: dir === "c2s" ? "input" : "output", part: partOf(m.bytes), seq: m.frame };
    } else if (r.kind === "ws-msg" && r.raw && r.op !== 8 && r.seq > fromSeq) {
      return { to: r.dir === "c2s" ? "input" : "output", part: partOf(Buffer.from(r.raw, "base64")), seq: r.seq };
    }
    return undefined;
  };
  return { read, flags: () => [...flags].sort() };
}

/** The bodies of one exchange as a whole. See `exchangeReader`. */
export async function rawExchange(rows: CaptureRow[], fromSeq: number): Promise<RawExchange> {
  const reader = exchangeReader(fromSeq);
  const out: Pick<RawExchange, "input" | "output"> = { input: [], output: [] };
  for (const r of framesLast(rows)) {
    const found = await reader.read(r);
    if (found) out[found.to].push(found.part);
  }
  return { ...out, flags: reader.flags() };
}
