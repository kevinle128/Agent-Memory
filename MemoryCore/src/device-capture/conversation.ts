/**
 * One text for the whole chat of a session, that only grows, and for each call the ranges of that text that give its request
 * back byte for byte. A coding tool sends the whole chat with every request, so only what is new is added. No JSON is written
 * again: key order, spaces and escapes stay.
 *
 * The text is the fields of the first request that are not messages, then the messages in the order they first came. It lacks
 * the closing "]}", so every later text starts with each earlier one.
 *
 * A stored row whose request is ranges of its conversation: a mark byte, the gzip of the length of a JSON head (4 bytes,
 * big-endian), the head (the row without the request, the conversation and the number of the call) and the bytes that stand
 * before the request in `raw`, then the unpacked size of the row (4 bytes, little-endian, where a gzip has it).
 */

import { hash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gunzipSync, gzipSync } from "node:zlib";
import type { CaptureRow } from "./store.js";

const gunzipAsync = promisify(gunzip);

/** Bytes of the conversation text (place and length), or bytes that belong to one call only. */
export type Range = [at: number, length: number] | string;

/** The name under which a request holds its messages: Anthropic, OpenAI Responses, Gemini. */
const HISTORY = ["messages", "input", "contents"];
/** A request is cut down to this level: the request, its messages, a message, its blocks, a block. */
const DEPTH = 5;
/** A shorter piece is not searched for. */
const BIG = 32;
/** A shorter message that is found, but not next in order, counts only when the message after it is found there too. */
const SHORT = 200;
/** An object member this small, of a message or of a block, is a setting of the call that can move, as a cache mark does. */
const SETTING_BYTES = 64;
/** Other work of the process runs after this many bytes. */
const YIELD_BYTES = 2 * 1024 * 1024;
const CLOSE = Buffer.from("]}");
const MARK = /^\{"role":"system","name":"(?:changed at call \d+: (.+?) ([\w-]{22})"|earlier part not received at call \d+")/;

const pause = () => new Promise<void>((r) => setImmediate(r));
/** Counts bytes of work: true when other work of the process is due. */
function meter(): (bytes: number) => boolean {
  let done = 0;
  return (bytes) => ((done += bytes) >= YIELD_BYTES ? ((done = 0), true) : false);
}

/** A member of an object or an element of an array, and what it holds when that is within the depth of the cut. */
interface Part {
  start: number;
  value: number;
  end: number;
  key?: string;
  parts?: Part[];
}

/** The place after the string that starts at `i`. */
function afterString(b: Buffer, i: number): number {
  for (let from = i + 1; ; ) {
    const quote = b.indexOf(34, from);
    if (quote < 0) throw new Error("not whole JSON");
    // A quote after an odd number of backslashes is a part of the string.
    let slashes = 0;
    while (b[quote - 1 - slashes] === 92) slashes++;
    if (slashes % 2 === 0) return quote + 1;
    from = quote + 1;
  }
}

const blank = (c: number | undefined) => c === 32 || c === 9 || c === 10 || c === 13;

/** The members of the JSON object or array that is the whole of `b`, and the places where it can be cut. Throws otherwise. */
async function scan(b: Buffer): Promise<{ parts: Part[]; cuts: number[] }> {
  const cuts = [0];
  const cut = (p: number) => {
    if (p > cuts[cuts.length - 1]! && p < b.length) cuts.push(p);
  };
  const open: { object: boolean; parts: Part[]; start: number; colon: number; inner: Part[] | undefined }[] = [];
  const close = (end: number) => {
    const f = open[open.length - 1]!;
    let first = f.start;
    while (first < end && blank(b[first])) first++;
    if (first < end) {
      let value = f.object ? f.colon + 1 : first;
      while (blank(b[value])) value++;
      const key = f.object ? (JSON.parse(b.toString("utf8", f.start, f.colon)) as string) : undefined;
      f.parts.push({ start: f.start, value, end, key, parts: f.inner });
    }
    f.inner = undefined;
    f.start = end + 1;
    f.colon = -1;
  };
  let depth = 0;
  let i = 0;
  let root: Part[] | undefined;
  // A loop without an await in it runs much faster, so the walk stops here and there and goes on after other work.
  const walk = (limit: number): void => {
    for (; i < limit && !root; i++) {
      const c = b[i]!;
      if (c === 34) {
        i = afterString(b, i) - 1;
      } else if (c === 123 || c === 91) {
        if (++depth <= DEPTH) {
          cut(i + 1);
          open.push({ object: c === 123, parts: [], start: i + 1, colon: -1, inner: undefined });
        }
      } else if (c === 125 || c === 93) {
        if (depth <= DEPTH) {
          cut(i);
          close(i);
          const { parts } = open.pop()!;
          const parent = open[open.length - 1];
          if (parent) parent.inner = parts;
          else root = parts;
        }
        depth--;
      } else if (depth <= DEPTH && depth > 0) {
        const f = open[open.length - 1]!;
        if (c === 44) {
          cut(i);
          cut(i + 1);
          close(i);
        } else if (c === 58 && f.object && f.colon < 0) f.colon = i;
      }
    }
  };
  while (!root && i < b.length) {
    walk(Math.min(b.length, i + YIELD_BYTES));
    if (!root) await pause();
  }
  if (!root || b.toString("latin1", i).trim() !== "") throw new Error("not whole JSON");
  return { parts: root, cuts };
}

/** The bytes of one member of a JSON object, as they stand in it; null when it has none. */
export async function memberOf(json: Buffer, name: string): Promise<Buffer | null> {
  const member = (await scan(json)).parts.find((p) => p.key === name);
  if (!member) return null;
  let end = member.end;
  while (blank(json[end - 1])) end--;
  return json.subarray(member.value, end);
}

/** A piece of a request that is long enough to search for: its name and place. */
type Piece = [name: string, start: number, end: number];

const nameOf = (b: Buffer, spans: [number, number][]): string => {
  const bytes = spans.length === 1 ? b.subarray(spans[0]![0], spans[0]![1]) : Buffer.concat(spans.map(([s, e]) => b.subarray(s, e)));
  return hash("sha256", bytes, "base64url").slice(0, 22);
};

async function piecesOf(b: Buffer, cuts: number[]): Promise<Piece[]> {
  const out: Piece[] = [];
  const due = meter();
  for (let k = 0; k < cuts.length; k++) {
    const start = cuts[k]!;
    const end = cuts[k + 1] ?? b.length;
    if (end - start < BIG) continue;
    out.push([nameOf(b, [[start, end]]), start, end]);
    if (due(end - start)) await pause();
  }
  return out;
}

/** True when some piece inside `s..e` passes `test`. The pieces are in the order of their places. */
function someInside(pieces: Piece[], s: number, e: number, test: (p: Piece) => boolean): boolean {
  let lo = 0;
  for (let hi = pieces.length; lo < hi; ) {
    const mid = (lo + hi) >> 1;
    if (pieces[mid]![1] < s) lo = mid + 1;
    else hi = mid;
  }
  for (; lo < pieces.length && pieces[lo]![2] <= e; lo++) if (test(pieces[lo]!)) return true;
  return false;
}

/** The elements of the arrays that a message holds: its blocks, under whatever name the provider gives them. */
const blocksOf = (b: Buffer, m: Part): { at: string; block: Part }[] =>
  (m.parts ?? []).flatMap((list) => (b[list.value] === 91 ? (list.parts ?? []).map((block, i) => ({ at: `${list.key}.${i}`, block })) : []));

/** A message or a block without its settings, as spans of the request, and the settings by their place. */
function split(b: Buffer, el: Part, m = true): { spans: [number, number][]; settings: Map<string, string> } {
  const settings = new Map<string, string>();
  const drop: [number, number][] = [];
  const take = (holder: Part, at: string) => {
    for (const member of holder.parts ?? []) {
      // What stands alone is content, not a setting of it.
      if (holder.parts!.length < 2 || member.key === undefined || b[member.value] !== 123 || member.end - member.value > SETTING_BYTES) continue;
      settings.set(`${at}${member.key}`, b.toString("latin1", member.value, member.end));
      // The comma goes too, so that a message reads the same with and without the setting.
      drop.push(b[member.start - 1] === 44 ? [member.start - 1, member.end] : [member.start, b[member.end] === 44 ? member.end + 1 : member.end]);
    }
  };
  take(el, "");
  if (m) for (const { at, block } of blocksOf(b, el)) take(block, `${at}.`);
  drop.sort((x, y) => x[0] - y[0]);
  const spans: [number, number][] = [];
  let at = el.start;
  for (const [s, e] of drop) {
    spans.push([at, s]);
    at = e;
  }
  spans.push([at, el.end]);
  return { spans, settings };
}

/** The holder of a setting: the place without its last name. */
const holderOf = (at: string) => at.slice(0, at.lastIndexOf(".") + 1);

/**
 * Two messages of the same name are one unless a setting of one changed or took the place of another: a setting that both
 * have is equal, and no message or block of one has a setting that the other lacks while it lacks one of the other.
 */
const agree = (a: Map<string, string>, b: Map<string, string>): boolean => {
  const alone = new Set<string>();
  for (const [at, v] of a) {
    const other = b.get(at);
    if (other === undefined) alone.add(holderOf(at));
    else if (other !== v) return false;
  }
  return [...b.keys()].every((at) => a.has(at) || !alone.has(holderOf(at)));
};

interface Message {
  part: Part;
  name: string;
  settings: Map<string, string>;
}

export class Conversation {
  private buffer: Buffer = Buffer.alloc(0);
  private length = 0;
  /** Where the text holds each piece that a request had. */
  private readonly places = new Map<string, number>();
  /** The messages in order, and where each name stands in it. */
  private readonly said: { name: string; settings: Map<string, string> }[] = [];
  private readonly order = new Map<string, number[]>();
  /** What stands in a mark: a changed message or field, by the name of all its bytes. */
  private readonly changed = new Set<string>();
  private listed = false;

  get text(): Buffer {
    return this.buffer.subarray(0, this.length);
  }

  /** The conversation of its stored text, with what later requests are compared with. Nothing but the text is needed. */
  static async open(text: Buffer): Promise<Conversation> {
    const c = new Conversation();
    if (text.length === 0) return c;
    // The text was just put together: other work runs before it is copied.
    await pause();
    // One copy, with room only for the closing "]}" behind the text: `put` grows the buffer when a request adds to it.
    c.buffer = Buffer.allocUnsafe(text.length + CLOSE.length);
    text.copy(c.buffer);
    CLOSE.copy(c.buffer, text.length);
    c.length = text.length;
    const whole = c.buffer.subarray(0, text.length + CLOSE.length);
    const { parts, cuts } = await scan(whole);
    const due = meter();
    for (const [name, start, end] of await piecesOf(whole, cuts)) {
      if (!c.places.has(name)) c.places.set(name, start);
      if (due(end - start)) await pause();
    }
    for (const m of parts.at(-1)!.parts ?? []) {
      c.listed = true;
      if (due(m.end - m.start)) await pause();
      const mark = MARK.exec(whole.toString("latin1", m.start, Math.min(m.end, m.start + 200)));
      if (!mark) {
        const { spans, settings } = split(whole, m);
        c.enter(nameOf(whole, spans), settings);
        continue;
      }
      const [, what, name] = mark;
      if (name !== undefined) c.changed.add(name);
      if (what === undefined || what === "message") continue;
      // The parts of a field stand one level deeper in a mark than in a request, so they are cut again as they stand there.
      const content = m.parts!.find((p) => p.key === "content")!;
      const alone = Buffer.concat([Buffer.from('{"":'), whole.subarray(content.value, content.end), Buffer.from("}")]);
      c.learn(await piecesOf(alone, (await scan(alone)).cuts), 0, alone.length, content.value - 4);
    }
    return c;
  }

  /**
   * Adds what a request brings that the text lacks. Returns the ranges that give the request back, or null when it has no list
   * of messages. `call` is the number of the call, for a mark. `earlier` is set for a request that holds only the new messages:
   * the answer it goes on from, or null when that answer is not known.
   */
  async add(b: Buffer, call: number, earlier?: Buffer[] | null): Promise<Range[] | null> {
    let scanned: Awaited<ReturnType<typeof scan>>;
    try {
      scanned = await scan(b);
    } catch {
      return null;
    }
    const fields = scanned.parts;
    const history = fields.find((f) => f.key !== undefined && HISTORY.includes(f.key) && b[f.value] === 91);
    if (!history) return null;
    const big = await piecesOf(b, scanned.cuts);
    const missing = (s: number, e: number) => someInside(big, s, e, (p) => !this.places.has(p[0]));
    const known = (s: number, e: number) => someInside(big, s, e, (p) => this.places.has(p[0]));
    const due = meter();
    const messages: Message[] = [];
    for (const part of history.parts ?? []) {
      const { spans, settings } = split(b, part);
      messages.push({ part, name: nameOf(b, spans), settings });
      if (due(part.end - part.start)) await pause();
    }
    const take = (s: number, e: number) => {
      this.learn(big, s, e, this.length - s);
      this.put(b.subarray(s, e));
    };
    const item = () => {
      if (this.listed) this.put(",");
      this.listed = true;
    };
    const whole = ({ part, name, settings }: Message) => {
      item();
      take(part.start, part.end);
      this.enter(name, settings);
    };
    const mark = (what: string, name: string, spans: [number, number][]) => {
      item();
      this.changed.add(name);
      this.put(`{"role":"system","name":${JSON.stringify(`changed at call ${call}: ${what} ${name}`)},"content":[`);
      spans.forEach(([s, e], i) => {
        if (i) this.put(",");
        take(s, e);
      });
      this.put("]}");
    };

    const first = this.length === 0;
    if (first) {
      this.put("{");
      for (const f of fields) {
        if (f === history) continue;
        take(f.start, f.end);
        this.put(",");
      }
      this.put(`${JSON.stringify(history.key)}:[`);
    } else {
      for (const f of fields) {
        if (f === history || !missing(f.start, f.end)) continue;
        const name = nameOf(b, [[f.start, f.end]]);
        if (this.changed.has(name)) continue;
        const elements = (b[f.value] === 91 ? (f.parts ?? []) : []).filter((x) => missing(x.start, x.end));
        mark(f.key!, name, elements.length ? elements.map((x) => [x.start, x.end]) : [[f.value, f.end]]);
      }
    }

    if (earlier !== undefined) {
      // Nothing is matched: these messages are new by what the request says.
      if (earlier === null) {
        item();
        this.put(`{"role":"system","name":"earlier part not received at call ${call}","content":[]}`);
      }
      for (const answer of earlier ?? []) {
        item();
        const at = this.length;
        this.put(answer);
        const alone = Buffer.concat([Buffer.from('{"":['), answer, Buffer.from("]}")]);
        const { parts, cuts } = await scan(alone);
        this.learn(await piecesOf(alone, cuts), 5, 5 + answer.length, at - 5);
        const { spans, settings } = split(alone, parts[0]!.parts![0]!);
        this.enter(nameOf(alone, spans), settings);
      }
      for (const m of messages) whole(m);
    } else if (first) {
      for (const m of messages) {
        whole(m);
        if (due(m.part.end - m.part.start)) await pause();
      }
    } else {
      const found = this.align(messages);
      const last = found.lastIndexOf(true);
      for (const [i, m] of messages.entries()) {
        if (found[i]) continue;
        const { start, end } = m.part;
        const exact = nameOf(b, [[start, end]]);
        if (this.changed.has(exact)) continue;
        if (due(end - start)) await pause();
        const blocks = blocksOf(b, m.part);
        const fresh = blocks.filter(({ block }) => split(b, block, false).spans.some(([s, e]) => missing(s, e)));
        // An old message that changed goes into a mark, so the order of the others stays. A new one is added as it is.
        // A setting that is in the text says nothing about whether the message is there.
        if (fresh.length && fresh.length < blocks.length && split(b, m.part).spans.some(([s, e]) => known(s, e))) mark("message", exact, fresh.map(({ block }) => [block.start, block.end]));
        else if (i < last) mark("message", exact, [[start, end]]);
        else whole(m);
      }
    }
    return this.ranges(b, big);
  }

  /** For each message of a request: is it in the conversation, in the same order? */
  private align(messages: Message[]): boolean[] {
    let next = 0;
    return messages.map((m, i) => {
      const at = this.order.get(m.name)?.find((x) => x >= next && agree(this.said[x]!.settings, m.settings));
      if (at === undefined) return false;
      if (at > next && m.part.end - m.part.start < SHORT && this.said[at + 1]?.name !== messages[i + 1]?.name) return false;
      next = at + 1;
      return true;
    });
  }

  private enter(name: string, settings: Map<string, string>): void {
    const at = this.order.get(name);
    if (at) at.push(this.said.length);
    else this.order.set(name, [this.said.length]);
    this.said.push({ name, settings });
  }

  /** Notes where the pieces inside `s..e` stand in the text: `shift` leads from their places to those of the text. */
  private learn(pieces: Piece[], s: number, e: number, shift: number): void {
    someInside(pieces, s, e, ([name, start]) => {
      if (!this.places.has(name)) this.places.set(name, start + shift);
      return false;
    });
  }

  private put(x: Buffer | string): void {
    const bytes = typeof x === "string" ? Buffer.from(x) : x;
    if (this.length + bytes.length > this.buffer.length) {
      const larger = Buffer.allocUnsafe(Math.max(this.buffer.length * 2, this.length + bytes.length));
      this.buffer.copy(larger, 0, 0, this.length);
      this.buffer = larger;
    }
    bytes.copy(this.buffer, this.length);
    this.length += bytes.length;
  }

  /** The ranges that give `b` back: copies of the text where it has the bytes, else the bytes of the call. */
  private async ranges(b: Buffer, pieces: Piece[]): Promise<Range[]> {
    const text = this.text;
    const out: Range[] = [];
    const due = meter();
    let done = 0;
    let last = 0;
    for (const [name, begin, end] of pieces) {
      if (end <= done) continue;
      let from = this.places.get(name);
      if (from === undefined) continue;
      const s = Math.max(begin, done);
      from += s - begin;
      // The place that follows the copy before is taken when it holds the same bytes.
      if (last + (end - done) <= text.length && text.compare(b, s, end, last + (s - done), last + (end - done)) === 0) from = last + (s - done);
      let x = s;
      let y = from;
      while (x > done && y > 0 && b[x - 1] === text[y - 1]) (x--, y--);
      let z = end;
      let w = from + (end - s);
      while (z + 4096 <= b.length && w + 4096 <= text.length && text.compare(b, z, z + 4096, w, w + 4096) === 0) ((z += 4096), (w += 4096));
      while (z < b.length && w < text.length && b[z] === text[w]) (z++, w++);
      // The bytes of the call are whole characters, so that they can be kept as a string.
      while (x < z && (b[x]! & 0xc0) === 0x80) (x++, y++);
      while (z > x && z < b.length && (b[z]! & 0xc0) === 0x80) z--;
      if (x >= z) continue;
      if (x > done) out.push(b.toString("utf8", done, x));
      out.push([y, z - x]);
      if (due(z - done)) await pause();
      done = z;
      last = y + (z - x);
    }
    if (done < b.length) out.push(b.toString("utf8", done));
    return out;
  }
}

/** The request of a call from its ranges; `copy` gives bytes of the conversation text, of any later state of it. */
export const rebuild = (ranges: Range[], copy: (at: number, length: number) => Buffer): Buffer =>
  Buffer.concat(ranges.map((r) => (typeof r === "string" ? Buffer.from(r) : copy(r[0], r[1]))));

/**
 * The stored form of the ranges of a request, proven to give it back: the cut ones when they do, else the whole request as
 * bytes of the call. Null when even that does not, which is a request that is not UTF-8 text.
 */
export function provenRanges(text: Buffer, ranges: Range[], request: Buffer): string | null {
  for (const candidate of [ranges, [request.toString("utf8")]]) {
    const json = JSON.stringify(candidate);
    if (rebuild(JSON.parse(json) as Range[], (at, length) => text.subarray(at, at + length)).equals(request)) return json;
  }
  return null;
}

/** The first byte of a row in this form. A gzip starts with 0x1f, a row in pieces with 0x02. */
const ROW_MARK = 0x03;

export const isConversationRow = (body: Uint8Array): boolean => body[0] === ROW_MARK;

/** A stored row in this form: the row without its request, what stands before the request, and which call gives the request. */
export interface ConversationRow {
  row: CaptureRow;
  head: Buffer;
  conversation: number;
  n: number;
}

/** It is small, since the request is not in it, so it is packed at once, inside the transaction that stores the call. */
export function packConversationRow({ row, head, conversation, n }: ConversationRow, requestBytes: number): Buffer {
  // `raw` keeps its place among the fields, so the row reads back as it was.
  const json = Buffer.from(JSON.stringify({ row: { ...row, raw: "" }, conversation, n }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(json.length + head.length + requestBytes);
  return Buffer.concat([Buffer.of(ROW_MARK), gzipSync(Buffer.concat([length, json, head]), { level: 6 }), size]);
}

export function readConversationRow(body: Uint8Array): ConversationRow {
  const inner = gunzipSync(body.subarray(1, body.length - 4));
  const end = 4 + inner.readUInt32BE(0);
  return { ...(JSON.parse(inner.toString("utf8", 4, end)) as Omit<ConversationRow, "head">), head: inner.subarray(end) };
}

/** What a row in this form needs of its conversation: the ranges of the call and the text of the pieces that they touch. */
export interface StoredRequest {
  ranges: Range[];
  sha256: string;
  /** In the order of their places; `packed` is the gzip of the piece. */
  pieces: { at: number; packed: Uint8Array }[];
}

/** The row as it was. Throws when a piece is gone or the request does not come back. */
export async function openConversationRow(stored: ConversationRow, request: StoredRequest): Promise<CaptureRow> {
  const pieces = await Promise.all(request.pieces.map(async ({ at, packed }) => ({ at, data: await gunzipAsync(packed) })));
  const copy = (at: number, length: number): Buffer => {
    const parts: Buffer[] = [];
    for (const piece of pieces) {
      const from = Math.max(at, piece.at);
      const to = Math.min(at + length, piece.at + piece.data.length);
      if (from < to) parts.push(piece.data.subarray(from - piece.at, to - piece.at));
    }
    return Buffer.concat(parts);
  };
  const body = rebuild(request.ranges, copy);
  if (hash("sha256", body, "hex") !== request.sha256) throw new Error("a stored row does not match its conversation");
  return { ...stored.row, raw: Buffer.concat([stored.head, body]).toString("base64") };
}
