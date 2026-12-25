/**
 * A stored turn as text, whole or as an overview, and the cursor that reads it in pages. A long text goes on on the next
 * page. The overview shortens only what it can name: each such part has its real size and the id that opens it whole.
 */
import { createHash } from 'node:crypto';

/** A turn as `history-session` of Core answers it. */
export interface SessionTurn {
  turn_id: string;
  stream_id: string;
  ended_at: number;
  task_id: string | null;
  recorded: boolean;
  items: Array<Record<string, unknown>>;
}

/** A turn of one session of one person: what a handle names. */
export interface TurnHandle {
  session_id: string;
  user_id: string;
  ended_at: number;
  stream_id: string;
  turn_id: string;
}

/**
 * Where the next page starts: the view, the key of a turn, the characters of its text already given, and the hash of that
 * text.
 */
export interface ReadCursor extends TurnHandle {
  view: 'overview' | 'turn' | 'item';
  item?: string;
  position: number;
  hash: string;
}

/** The longest message or error text that an overview shows whole. */
const OVERVIEW_TEXT_CHARS = 4_000;
/** What an overview shows of the arguments and of the error of a tool call. */
const OVERVIEW_CALL_CHARS = 200;

export function iso(time: unknown): string {
  return typeof time === 'number' && Number.isFinite(time) ? new Date(time).toISOString() : 'unknown time';
}

export function itemText(item: Record<string, unknown>): string {
  const head = `[${iso(item.ts)}] ${String(item.type)}`;
  switch (item.type) {
    case 'user_message':
    case 'assistant_message':
    case 'reasoning':
    case 'system_message':
      return `${head}\n${String(item.text)}`;
    case 'tool_call': {
      const lines = [`${head} ${String(item.name)} (${String(item.status)})`, `args: ${JSON.stringify(item.args ?? null)}`];
      if (item.result !== undefined) lines.push(`result:\n${String(item.result)}`);
      if (item.error !== undefined) lines.push(`error:\n${String(item.error)}`);
      if (item.status === 'pending') lines.push('no result was recorded');
      return lines.join('\n');
    }
    case 'error':
      return `${head} ${String(item.status)}\n${String(item.text)}`;
    default:
      // A type this table does not know is shown whole, so that nothing is lost without notice.
      return `${head}\n${JSON.stringify(item)}`;
  }
}

const count = (n: number) => n.toLocaleString('en-US');

/** The start of a part of a tool call on one line, with its real size when not all of it shows. */
function callPart(label: string, text: string): string {
  const start = fitting(text, 0, OVERVIEW_CALL_CHARS);
  const size = start.length < text.length ? ` (first ${count(start.length)} of ${count(text.length)} characters)` : '';
  return `${label}${size}: ${start.replace(/[\r\n]+/g, ' ')}`;
}

/** The id that opens an item on its own, or null. */
const idOf = (item: Record<string, unknown>): string | null => (typeof item.id === 'string' && item.id ? item.id : null);

/** An item of a whole turn: its text, with its id at the end of the head line. */
function itemInTurn(item: Record<string, unknown>): string {
  const id = idOf(item);
  return id ? itemText(item).replace('\n', () => `, item ${id}\n`) : itemText(item);
}

/** One item of an overview. The caller can open it by its id, so an item without one is shown whole. */
function overviewItem(item: Record<string, unknown>, id: string): string {
  const head = `[${iso(item.ts)}] ${String(item.type)}`;
  switch (item.type) {
    case 'user_message':
    case 'assistant_message':
    case 'error': {
      const text = String(item.text);
      if (text.length <= OVERVIEW_TEXT_CHARS) return itemText(item);
      const start = fitting(text, 0, OVERVIEW_TEXT_CHARS);
      return `${itemText({ ...item, text: start })}\n(${count(start.length)} of ${count(text.length)} characters; open item ${id})`;
    }
    case 'tool_call': {
      const parts = [`${head} ${String(item.name)} (${String(item.status)})`, `item ${id}`, callPart('args', JSON.stringify(item.args ?? null))];
      if (item.result !== undefined) parts.push(`result ${count(String(item.result).length)} characters`);
      if (item.error !== undefined) parts.push(callPart('error', String(item.error)));
      return parts.join(', ');
    }
    default:
      return `${head}, item ${id}, ${count(JSON.stringify(item).length)} characters`;
  }
}

/** The items of an overview, then one line that counts the reasoning and system text that it leaves out. */
function overviewItems(items: SessionTurn['items']): string[] {
  const hidden: Record<string, { items: number; chars: number }> = {};
  const lines: string[] = [];
  for (const item of items) {
    const id = idOf(item);
    if (!id) lines.push(itemText(item));
    else if (item.type === 'reasoning' || item.type === 'system_message') {
      const sum = (hidden[item.type] ??= { items: 0, chars: 0 });
      sum.items += 1;
      sum.chars += String(item.text).length;
    } else lines.push(overviewItem(item, id));
  }
  const sums = Object.entries(hidden).map(([type, sum]) => `${type}: ${count(sum.items)}, ${count(sum.chars)} characters`);
  if (sums.length > 0) lines.push(`(${sums.join('; ')}; open the turn to read them)`);
  return lines;
}

/** One turn under its start line, with an empty line after it. */
function turnBlock(turn: SessionTurn, mark: string, content: (items: SessionTurn['items']) => string[]): string {
  const lines = [`=== turn ${turn.turn_id}, ${iso(turn.ended_at)}, task ${turn.task_id ?? 'none'}${mark}`];
  if (!turn.recorded) lines.push('(the content of this turn was not recorded)');
  else if (turn.items.length === 0) lines.push('(no content is stored for this turn now)');
  else lines.push(...content(turn.items));
  return `${lines.join('\n')}\n\n`;
}

/** One turn, its items whole and in time order, each with its id when it has one. */
export const turnText = (turn: SessionTurn): string => turnBlock(turn, '', (items) => items.map(itemInTurn));

/** One turn in short, with the handle that opens it. */
export const turnOverview = (turn: SessionTurn, handle: string): string => turnBlock(turn, `, turn "${handle}"`, overviewItems);

export function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function encodeCursor(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/**
 * The object of a cursor when each named field has its type, else null. Every number of a cursor is a time or a count of
 * characters, so it is a whole number of 0 or more.
 */
export function decodeCursor(cursor: string, numbers: string[], texts: string[]): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  const whole = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  return numbers.every((k) => whole(o[k])) && texts.every((k) => typeof o[k] === 'string') ? o : null;
}

/** The handle of a turn: what `session_read` needs to read that turn again. */
export function encodeHandle(sessionId: string, userId: string, turn: SessionTurn): string {
  const handle: TurnHandle = { session_id: sessionId, user_id: userId, ended_at: turn.ended_at, stream_id: turn.stream_id, turn_id: turn.turn_id };
  return encodeCursor(handle);
}

export function decodeHandle(handle: string): TurnHandle | null {
  return decodeCursor(handle, ['ended_at'], ['session_id', 'user_id', 'stream_id', 'turn_id']) as TurnHandle | null;
}

/**
 * Whether a page of this tool can stop at `position` with more of the turn text to give: before the end, and not between
 * the two halves of a surrogate pair.
 */
export function stopsInside(text: string, position: number): boolean {
  const pair = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;
  return position < text.length && !(position > 0 && pair.test(text.slice(position - 1, position + 1)));
}

/** The longest start of `text` from `from` that fits in `room` characters and does not end inside a surrogate pair. */
export function fitting(text: string, from: number, room: number): string {
  let end = Math.min(text.length, from + Math.max(room, 0));
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(from, end);
}
