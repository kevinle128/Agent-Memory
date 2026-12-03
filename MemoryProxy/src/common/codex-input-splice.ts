/**
 * Edit the `input` array of a Responses request inside its raw JSON text.
 *
 * A pass-through proxy must forward the bytes the client sent. Parsing and
 * `JSON.stringify` would change number formats, escapes and white space, so the
 * edits here only cut and paste byte ranges of the original text: every item
 * that is kept stays byte-for-byte what the client wrote.
 */

interface Span {
  start: number;
  end: number;
}

export interface InputArrayLayout {
  /** Index of the `[` that opens `input`. */
  open: number;
  /** Index of the `]` that closes `input`. */
  close: number;
  items: Span[];
}

const isSpace = (ch: string): boolean => ch === " " || ch === "\n" || ch === "\r" || ch === "\t";

function skipSpace(raw: string, from: number): number {
  let i = from;
  while (i < raw.length && isSpace(raw[i]!)) i++;
  return i;
}

/** End index (exclusive) of the string that starts at `from` (a quote). */
function stringEnd(raw: string, from: number): number {
  let i = from + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") i += 2;
    else if (ch === '"') return i + 1;
    else i++;
  }
  throw new SyntaxError("unterminated string");
}

/** End index (exclusive) of the JSON value that starts at `from`. */
function valueEnd(raw: string, from: number): number {
  const first = raw[from];
  if (first === '"') return stringEnd(raw, from);
  if (first === "{" || first === "[") {
    let depth = 0;
    let i = from;
    while (i < raw.length) {
      const ch = raw[i]!;
      if (ch === '"') {
        i = stringEnd(raw, i);
        continue;
      }
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    throw new SyntaxError("unterminated container");
  }
  let i = from;
  while (i < raw.length && !isSpace(raw[i]!) && raw[i] !== "," && raw[i] !== "}" && raw[i] !== "]") i++;
  return i;
}

/**
 * Find the top-level `input` array of a JSON object and the span of each item.
 * Returns null when the text has no top-level `input` array. A nested key named
 * `input` is never matched. When the key repeats, the last one wins, as in
 * `JSON.parse`.
 */
export function locateInputArray(raw: string): InputArrayLayout | null {
  try {
    let i = skipSpace(raw, 0);
    if (raw[i] !== "{") return null;
    i++;
    let found: InputArrayLayout | null = null;
    for (;;) {
      i = skipSpace(raw, i);
      if (raw[i] === "}") return found;
      if (raw[i] !== '"') return null;
      const keyEnd = stringEnd(raw, i);
      const key = JSON.parse(raw.slice(i, keyEnd)) as string;
      i = skipSpace(raw, keyEnd);
      if (raw[i] !== ":") return null;
      i = skipSpace(raw, i + 1);
      const end = valueEnd(raw, i);
      if (key === "input" && raw[i] === "[") {
        const items: Span[] = [];
        let j = skipSpace(raw, i + 1);
        while (raw[j] !== "]") {
          const itemEnd = valueEnd(raw, j);
          // Malformed text must end the scan, not loop on an empty value.
          if (j >= raw.length || itemEnd <= j) throw new SyntaxError("malformed array");
          items.push({ start: j, end: itemEnd });
          j = skipSpace(raw, itemEnd);
          if (raw[j] === ",") j = skipSpace(raw, j + 1);
        }
        found = { open: i, close: end - 1, items };
      } else if (key === "input") {
        found = null;
      }
      i = skipSpace(raw, end);
      if (raw[i] === ",") i++;
    }
  } catch {
    return null;
  }
}

/** Raw text of the value of a top-level member of a JSON object (the last one when the key repeats), or null. */
export function memberText(raw: string, key: string): string | null {
  try {
    let i = skipSpace(raw, 0);
    if (raw[i] !== "{") return null;
    i++;
    let found: string | null = null;
    for (;;) {
      i = skipSpace(raw, i);
      if (raw[i] === "}") return found;
      if (raw[i] !== '"') return null;
      const keyEnd = stringEnd(raw, i);
      const name = JSON.parse(raw.slice(i, keyEnd)) as string;
      i = skipSpace(raw, keyEnd);
      if (raw[i] !== ":") return null;
      i = skipSpace(raw, i + 1);
      const end = valueEnd(raw, i);
      if (end <= i) return null;
      if (name === key) found = raw.slice(i, end);
      i = skipSpace(raw, end);
      if (raw[i] === ",") i++;
    }
  } catch {
    return null;
  }
}

/** Raw text of each item of a JSON array, or null when the text is not an array. */
export function arrayItemTexts(raw: string): string[] | null {
  try {
    let i = skipSpace(raw, 0);
    if (raw[i] !== "[") return null;
    const items: string[] = [];
    i = skipSpace(raw, i + 1);
    while (raw[i] !== "]") {
      const end = valueEnd(raw, i);
      if (i >= raw.length || end <= i) return null;
      items.push(raw.slice(i, end));
      i = skipSpace(raw, end);
      if (raw[i] === ",") i = skipSpace(raw, i + 1);
    }
    return items;
  } catch {
    return null;
  }
}

/** Raw text of each item of the top-level `input` array, or null. */
export function inputItemTexts(raw: string): string[] | null {
  const layout = locateInputArray(raw);
  return layout ? layout.items.map((span) => raw.slice(span.start, span.end)) : null;
}

export interface InputEdit {
  /** Indexes of items to drop. */
  remove?: ReadonlySet<number>;
  /** Item (as JSON text) to add right after the first item that satisfies `after`. */
  insert?: { json: string; after: (item: unknown) => boolean };
}

export interface InputEditResult {
  text: string;
  removed: number;
  inserted: boolean;
}

/**
 * Apply removals and one insertion to `input`. With no removal, the result is
 * the original text plus the inserted item: nothing else moves. With removals
 * the kept items are joined with commas, still as their original bytes.
 */
export function editInputArray(raw: string, edit: InputEdit): InputEditResult {
  const layout = locateInputArray(raw);
  const unchanged: InputEditResult = { text: raw, removed: 0, inserted: false };
  if (!layout) return unchanged;
  const remove = edit.remove ?? new Set<number>();

  let insertAt = -1;
  if (edit.insert) {
    for (let n = 0; n < layout.items.length; n++) {
      if (remove.has(n)) continue;
      const span = layout.items[n]!;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.slice(span.start, span.end));
      } catch {
        continue;
      }
      if (edit.insert.after(parsed)) {
        insertAt = n;
        break;
      }
    }
  }
  const removed = layout.items.filter((_, n) => remove.has(n)).length;
  if (insertAt < 0 && removed === 0) return unchanged;

  if (removed === 0) {
    const at = layout.items[insertAt]!.end;
    return { text: `${raw.slice(0, at)},${edit.insert!.json}${raw.slice(at)}`, removed: 0, inserted: true };
  }

  const parts: string[] = [];
  layout.items.forEach((span, n) => {
    if (!remove.has(n)) parts.push(raw.slice(span.start, span.end));
    if (n === insertAt) parts.push(edit.insert!.json);
  });
  return {
    text: `${raw.slice(0, layout.open + 1)}${parts.join(",")}${raw.slice(layout.close)}`,
    removed,
    inserted: insertAt >= 0,
  };
}

/**
 * The contextual user message of Codex: the `user` message whose text holds the
 * `<environment_context>` block. The new developer message goes right after it.
 */
export function isContextualUserMessage(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const m = item as { type?: unknown; role?: unknown; content?: unknown };
  if ((m.type !== undefined && m.type !== "message") || m.role !== "user" || !Array.isArray(m.content)) return false;
  return m.content.some((part) => {
    const text = (part as { text?: unknown } | null)?.text;
    return typeof text === "string" && text.includes("<environment_context>");
  });
}
