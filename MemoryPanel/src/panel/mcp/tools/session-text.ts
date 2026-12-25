/**
 * A stored turn as text, and the cursor that reads it in pages. Nothing is shortened: a long turn goes on on the next page.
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

/** Where the next page starts: the key of a turn, the characters of its text already given, and the hash of that text. */
export interface ReadCursor {
  session_id: string;
  user_id: string;
  ended_at: number;
  stream_id: string;
  turn_id: string;
  position: number;
  hash: string;
}

export function iso(time: unknown): string {
  return typeof time === 'number' && Number.isFinite(time) ? new Date(time).toISOString() : 'unknown time';
}

function itemText(item: Record<string, unknown>): string {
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

/** One turn, its items in time order, with an empty line after it. */
export function turnText(turn: SessionTurn): string {
  const lines = [`=== turn ${turn.turn_id}, ${iso(turn.ended_at)}, task ${turn.task_id ?? 'none'}`];
  if (!turn.recorded) lines.push('(the content of this turn was not recorded)');
  else if (turn.items.length === 0) lines.push('(no content is stored for this turn now)');
  else lines.push(...turn.items.map(itemText));
  return `${lines.join('\n')}\n\n`;
}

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
