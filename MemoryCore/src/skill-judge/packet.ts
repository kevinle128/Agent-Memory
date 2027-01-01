/** A packet is what a model reads about one use: the skill in numbered steps, then the items of the task. */

import { SKILL_BODY_PREFIX } from "../device-capture/l0-extract.js";
import { asArray, asRecord, parseJson, str } from "../device-capture/parse.js";
import { documentCallText, printedDocuments, printsFile, writesFile } from "../device-capture/skill-loads.js";
import type { TimelineItem, ToolCallItem } from "../device-capture/timeline.js";
import { DELEGATE_TOOLS, hideSecretFlags, historyLineSteps, renderHistoryRows, runSteps, runStepsAsync, short, SUBAGENT_TOOLS, type Line } from "../skill-suggestions/split.js";
import type { SessionItem } from "../skill-suggestions/worker.js";
import { maskDeep, maskSecrets } from "./mask.js";

const HISTORY_LIMIT = 96_000;
export const SKILL_LIMIT = 12_000;
/** The most that a report or a brief shows of its text, and the least when many of them have to share the space. */
const LONG_LIMIT = 30_000;
const SHORTEST_LONG = 1_000;
const PARTIAL_NOTE = "(The agent read only a part of this skill file. The rest is not shown.)";
/** The tools whose arguments are a message to another agent: the tools of tasks give no text to one. */
const MESSAGE_TOOLS = [...DELEGATE_TOOLS, ...SUBAGENT_TOOLS].filter((name) => name !== "TaskCreate" && name !== "TaskUpdate");
/** A Codex script that calls one of them. */
const SCRIPT_MESSAGE = new RegExp(String.raw`\btools\.(?:${MESSAGE_TOOLS.join("|")})\s*\(`);
/** What ends a path in a sentence, and the `.md` or `.txt` path of one of the words between. */
const PATH_END = /[\s"'`<>()|;,[\]{}*=]+/;
const DOCUMENT_PATH = /^.*\.(?:md|txt)(?![\w-]|\.\w)/;

export interface PacketMeta {
  id: string;
  /** The line ids that the packet shows, and the item key of each. */
  lines: Record<string, string>;
  /** The item of each of those lines and its type. */
  items: Record<string, string>;
  /** The keys of the user messages that the user did not write: texts of skills and messages of agents. */
  bodies: string[];
  steps: string[];
  /** The masked places that the packet shows. */
  masked: number;
}

export class NoLoadLine extends Error {}

/** A cut text that does not end in half a character. */
export const cut = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");

/**
 * One id for each step: a Markdown heading or a top-level list item starts a step. Front matter and code blocks start
 * none. A text without any such line is one step.
 */
export function splitSteps(skill: string): { text: string; steps: string[] } {
  const lines = skill.split("\n");
  const afterFront = lines[0]?.trimEnd() === "---" ? lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---") + 1 : 0;
  const steps: string[] = [];
  let fenced = false;
  const marked = lines.map((line, i) => {
    if (i < afterFront) return line;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !/^(#{1,6}|[-*+]|\d+[.)])\s/.test(line)) return line;
    steps.push(`S${steps.length + 1}`);
    return `[${steps.at(-1)}] ${line}`;
  });
  if (!steps.length && skill.trim()) return { text: `[S1] ${skill}`, steps: ["S1"] };
  return { text: marked.join("\n"), steps };
}

/** The text of a skill that a read printed: the result of the call without the header and the line numbers of the tool. */
export function readText(tool: string, result: string): string {
  // shortcut: a shell read keeps the header of its tool output, so its length is an upper bound.
  if (tool !== "Read" && tool !== "read_file") return result.trim();
  return result.replace(/^Showing lines .*\n/, "").replace(/^\s*\d+(\t|→|: )/gm, "").trim();
}

const isBody = (item: SessionItem) => item.type === "user_message" && item.text.trimStart().startsWith(SKILL_BODY_PREFIX);

/** The `<` of a tag of a long text, which in such a text must not close its block or open one. */
const BLOCK_TAG = /<(?=\s*\/?\s*(?:full_text|file_text)\b)/gi;
const escapeTags = (text: string) => text.replace(BLOCK_TAG, "&lt;");

/** A cut text with the number of characters that the cut took away. */
function marked(text: string, limit: number): string {
  const kept = cut(text, limit);
  return kept.length < text.length ? `${kept}…(+${text.length - kept.length})` : kept;
}

/** What the agent wrote in this call for another agent or into a document; a failed call wrote nothing. */
function reportText(item: TimelineItem): string | undefined {
  if (item.type !== "tool_call" || item.status === "failed") return undefined;
  const args = asRecord(typeof item.args === "string" ? parseJson(item.args) : item.args);
  if (MESSAGE_TOOLS.includes(item.name)) return str(args.prompt) || str(args.initialPrompt) || str(args.message) || undefined;
  if (!["Write", "Edit", "MultiEdit"].includes(item.name)) return documentCallText(item.name, item.args, SCRIPT_MESSAGE);
  if (!/\.(md|txt)$/.test(str(args.file_path))) return undefined;
  if (item.name === "Write") return str(args.content) || undefined;
  const edits = item.name === "Edit" ? [args] : asArray(args.edits).map(asRecord);
  return edits.map((edit) => str(edit.new_string)).filter(Boolean).join("\n") || undefined;
}

/** The line that starts a task: the first of the user that is no skill text, else the first of an agent. */
function requestLine(lines: readonly Line[]): number {
  const asked = lines.findIndex((l) => l.role === "USER" && !isBody(l.item));
  return asked >= 0 ? asked : lines.findIndex((l) => l.role === "AGENT");
}

/**
 * The calls that show a file which the first message of the task names, with their output. In a session of a worker that
 * message is one of an agent, also when a person writes later. A call that prints the whole file wins, the longest of
 * several; else each part counts. A print of a file that the agent wrote by then, in that call or an earlier one, is its
 * own text and no brief. Neither is an output that also holds such a file, or one of a wildcard: its parts cannot be told
 * apart.
 */
function* briefCallSteps(lines: readonly Line[], items: readonly TimelineItem[]): Generator<void, ToolCallItem[]> {
  const request = requestLine(lines);
  const agent = lines.findIndex((l) => l.role === "AGENT");
  const first = lines[agent >= 0 && agent < request ? agent : request];
  if (!first) return [];
  // Each word is matched from its start only: a search from each place of a long word takes too long.
  const paths = new Set(first.text.split(PATH_END).flatMap((word) => DOCUMENT_PATH.exec(word.replace(/^[@:]+/, ""))?.[0] ?? []));
  const from = items.findIndex((i) => i.id === first.item.id) + 1;
  /** The place of the first call that writes this file, or can have written it. */
  const writes = new Map<string, number>();
  function* firstWriteSteps(path: string): Generator<void, number> {
    let at = writes.get(path);
    if (at !== undefined) return at;
    at = items.length;
    for (const [i, item] of items.entries()) {
      if (item.type === "tool_call" && writesFile(item, path)) {
        at = i;
        yield;
        break;
      }
      yield;
    }
    writes.set(path, at);
    return at;
  }
  function* holdsOwnTextSteps(call: ToolCallItem, at: number): Generator<void, boolean> {
    for (const path of printedDocuments(call)) {
      if (/[*?]/.test(path)) return true;
      if ((yield* firstWriteSteps(path)) <= at) return true;
    }
    return false;
  }
  const calls: ToolCallItem[] = [];
  for (const path of paths) {
    if (/(^|[\\/])SKILL\.md$/.test(path)) continue;
    const written = yield* firstWriteSteps(path);
    const prints: { call: ToolCallItem; partial: boolean }[] = [];
    for (const [i, call] of items.slice(from, written).entries()) {
      if (call.type === "tool_call") {
        const print = printsFile(call, path);
        const holdsOwnText = print && (yield* holdsOwnTextSteps(call, from + i));
        if (print && !holdsOwnText) prints.push({ call, partial: print.partial });
      }
      yield;
    }
    const whole = prints.filter((p) => !p.partial).map((p) => p.call);
    const length = (call: ToolCallItem) => readText(call.name, call.result!).length;
    calls.push(...(whole.length ? [whole.reduce((a, b) => (length(b) > length(a) ? b : a))] : prints.map((p) => p.call)));
    yield;
  }
  // One call can print several of the files: its output is shown once.
  return [...new Set(calls)];
}

interface LongText {
  tag: "full_text" | "file_text";
  text: string;
}

/**
 * The reports and the briefs of a task by the item of their line, each masked whole, before any cut. A call can have one of
 * each: the report comes first.
 */
function* longTextSteps(lines: readonly Line[], items: readonly TimelineItem[]): Generator<void, Map<string, LongText[]>> {
  const out = new Map<string, LongText[]>();
  const add = (id: string, tag: LongText["tag"], text: string) => out.set(id, [...(out.get(id) ?? []), { tag, text: escapeTags(maskSecrets(text)) }]);
  for (const item of items) {
    const text = reportText(item);
    if (text !== undefined) add(item.id, "full_text", hideSecretFlags(text));
    yield;
  }
  const calls = yield* briefCallSteps(lines, items);
  for (const call of calls) {
    add(call.id, "file_text", readText(call.name, call.result!));
    yield;
  }
  return out;
}

/**
 * What a packet shows of a task: all of it when it fits. Over the limit, the request that starts it (of the user, else of an
 * agent), then the load of the skill and what follows. If that is still too long, the space that the fixed lines leave is
 * split in two equal halves, for the first and for the last other lines after the load. The fixed lines are the request, the
 * load, the briefs and the reports after the load; the two first are never shortened. When the fixed lines take more than
 * three quarters of the limit, each long text gets half the space, and at last the oldest reports, then briefs, keep only a
 * mark and are fixed no more. A line is shown whole or not at all, and each gap says how many lines it holds.
 */
function* cutHistorySteps(lines: Line[], mode: "plain" | "orchestrator", loadKey: string, long: Map<string, LongText[]>, outside = { before: 0, after: 0 }): Generator<void, { history: string; kept: Line[]; leftOut: { before: number; after: number } }> {
  const load = lines.findIndex((l) => l.item.id === loadKey);
  if (load < 0) throw new NoLoadLine("the load of a skill has no history line");
  const request = requestLine(lines);
  const always = [load, ...(request < 0 ? [] : [request])];
  // One rendered row for each line, between the rows of the headings.
  let next = 0;
  const rows: { at: number | undefined; text: string }[] = [];
  for (const row of renderHistoryRows(lines, mode)) {
    const at = /^\[t\d+\] /.test(row) ? next++ : undefined;
    const line = at !== undefined && always.includes(at) ? lines[at]! : undefined;
    rows.push({ at, text: maskSecrets(line ? `[${line.id}] ${line.role}: ${short(line.text, Number.POSITIVE_INFINITY)}` : row) });
    yield;
  }
  const itemRows = rows.filter((r) => r.at !== undefined);

  let limit = LONG_LIMIT;
  /** The lines whose long texts are taken away. */
  const bare = new Set<number>();
  /** A row with its long texts under it. */
  const shown = ({ at, text }: (typeof rows)[number]) => {
    const own = at === undefined ? undefined : long.get(lines[at]!.item.id);
    if (!own) return text;
    const { id } = lines[at!]!;
    const blocks = own.map((o) => `<${o.tag} of="${id}">${bare.has(at!) ? `…(+${o.text.length})` : `\n${marked(o.text, limit)}\n`}</${o.tag}>`);
    return [text, ...blocks].join("\n");
  };

  const assemble = (kept: Set<number>) => {
    const out: string[] = [];
    // The lines that a window of a longer session does not hold count with the lines that the cut leaves out.
    let gap = outside.before;
    for (const row of rows) {
      const { at, text } = row;
      if (at !== undefined && !kept.has(at)) {
        gap++;
        continue;
      }
      if (text === "</history>") gap += outside.after;
      if (gap && (at !== undefined || text === "</history>")) {
        out.push(`(${gap} items left out)`);
        gap = 0;
      }
      out.push(shown(row));
    }
    return out.join("\n");
  };

  // A line with both texts counts as one with a brief.
  const withBrief = (at: number) => !!long.get(lines[at]!.item.id)?.some((o) => o.tag === "file_text");
  const longLines = lines.flatMap((l, at) => (long.has(l.item.id) ? [at] : []));
  const reports = longLines.filter((at) => at > load && !withBrief(at));
  const briefs = longLines.filter(withBrief);
  const fixedLines = () => new Set([...always, ...[...reports, ...briefs].filter((at) => !bare.has(at))]);
  const room = (HISTORY_LIMIT * 3) / 4;
  const crowded = () => assemble(fixedLines()).length > room;
  while (limit > SHORTEST_LONG) {
    const isCrowded = crowded();
    yield;
    if (!isCrowded) break;
    limit = Math.max(SHORTEST_LONG, Math.floor(limit / 2));
  }
  // The size is counted down, so that the history is not built again for each of many reports.
  let size = assemble(fixedLines()).length;
  yield;
  for (const at of [...reports, ...briefs]) {
    if (size <= room) {
      const isCrowded = crowded();
      yield;
      if (!isCrowded) break;
    }
    size -= shown(itemRows[at]!).length + 1;
    bare.add(at);
    yield;
  }
  const fixed = fixedLines();

  const all = lines.map((_, i) => i);
  const fromLoad = all.slice(load);
  // The whole task when it fits. Else the lines before the load go first, and only then lines after it.
  let kept = new Set(all);
  const wholeLength = assemble(kept).length;
  yield;
  if (wholeLength > HISTORY_LIMIT) kept = new Set([...fixed, ...fromLoad]);
  const fromLoadLength = assemble(kept).length;
  yield;
  if (fromLoadLength > HISTORY_LIMIT) {
    kept = new Set(fixed);
    const fixedLength = assemble(kept).length;
    yield;
    const half = Math.floor((HISTORY_LIMIT - fixedLength) / 2);
    for (const order of [fromLoad, [...fromLoad].reverse()]) {
      let used = 0;
      for (const at of order.filter((i) => !fixed.has(i))) {
        used += shown(itemRows[at]!).length + 1;
        if (used > half) break;
        kept.add(at);
      }
    }
  }
  // The load is always kept, so no gap holds items of both sides of it.
  const leftOut = { ...outside };
  for (let i = 0; i < lines.length; i++) if (!kept.has(i)) leftOut[i < load ? "before" : "after"]++;
  return { history: assemble(kept), kept: lines.filter((_, i) => kept.has(i)), leftOut };
}

type PacketInput = { skill: string; text: string; items: readonly TimelineItem[]; load: string; partial?: boolean; outside?: { before: number; after: number } };
type PacketResult = { text: string; meta: Omit<PacketMeta, "id"> };

function* maskedItemSteps(items: readonly TimelineItem[]): Generator<void, SessionItem[]> {
  const out: SessionItem[] = [];
  for (const item of items) {
    out.push({ ...item, ...("text" in item && { text: maskSecrets(item.text) }), ...("args" in item && { args: maskDeep(item.args, maskSecrets) }), call: "", key: item.id } as SessionItem);
    yield;
  }
  return out;
}

function* packetSteps(use: PacketInput): Generator<void, PacketResult> {
  const masked = maskSecrets(use.text);
  const own = cut(masked, SKILL_LIMIT);
  const skill = splitSteps(own);
  const notes = `${own.length < masked.length ? `…(+${masked.length - own.length})` : ""}${use.partial ? `\n${PARTIAL_NOTE}` : ""}`;
  // Masked before the render: the render shortens lines, and half a secret matches no pattern.
  const items = yield* maskedItemSteps(use.items);
  const lines = yield* historyLineSteps(items);
  const mode = lines.some((l) => l.role === "DELEGATE") ? "orchestrator" : "plain";
  const long = yield* longTextSteps(lines, use.items);
  const { history, kept, leftOut } = yield* cutHistorySteps(lines, mode, use.load, long, use.outside);
  // The judge can call a step missing only when the packet would show it, so the packet says what it does not show.
  // Of the lines outside `items` only the number is known: one of them can be a thought.
  const noThoughts = !use.outside?.before && !use.outside?.after && !lines.some((l) => l.role === "THINKING");
  const unseen = `Items left out: ${leftOut.before} before the skill was loaded, ${leftOut.after} after it.\n${noThoughts ? "The thoughts of the agent are not recorded.\n" : ""}`;
  const text = `<skill name="${maskSecrets(use.skill)}">\n${skill.text}${notes}\n</skill>\n\n${unseen}\n${history}`;
  return {
    text,
    meta: {
      lines: Object.fromEntries(kept.map((l) => [l.id, l.item.id])),
      items: Object.fromEntries(kept.map((l) => [l.item.id, l.item.type])),
      bodies: kept.filter((l) => isBody(l.item) || l.role === "AGENT").map((l) => l.item.id),
      steps: skill.steps,
      masked: text.split("[redacted]").length - 1,
    },
  };
}

/** `load` is the item key of the line that loaded the skill, `outside` counts the lines of the session that `items` does not hold. */
export function packet(use: PacketInput): PacketResult {
  return runSteps(packetSteps(use));
}

// Only use-packet awaits this so packet() stays synchronous for other callers.
export async function packetAsync(use: PacketInput, now: () => number = () => performance.now()): Promise<PacketResult> {
  return runStepsAsync(packetSteps(use), now);
}
