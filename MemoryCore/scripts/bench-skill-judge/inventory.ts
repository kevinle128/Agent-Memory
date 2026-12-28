/**
 * The real skill uses of a set of captured sessions: the first load of one skill in one task. A load that the same turn
 * also edited is not a use.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_BODY_PREFIX } from "../../src/device-capture/l0-extract.js";
import { detectSkillLoads, type SkillBodyPart, type SkillLoad } from "../../src/device-capture/skill-loads.js";
import type { TimelineItem, TimelineTool } from "../../src/device-capture/timeline.js";
import { historyLines } from "../../src/skill-suggestions/split.js";
import type { SessionItem } from "../../src/skill-suggestions/worker.js";

export type Item = TimelineItem & { turn: number };

/** An error whose message quotes no session, so it can be printed. */
export class SafeError extends Error {}

/** How the export of the sessions marks a value that it cut. */
const CUT = /… \[cut \d+ chars\]$/;

export interface Candidate {
  id: string;
  session: string;
  skill: string;
  how: SkillLoad["how"];
  item: string;
  task: number;
  status: string;
  textFound: boolean;
  textLength: number;
  taskItems: number;
}

interface Labels {
  /** The number of lines that the labelling read. */
  items: number;
  tasks: { status: string; items: string[]; skill_events: { skill: string; item: string }[] }[];
}

interface Load {
  load: SkillLoad;
  /** Place in the session of the item of the load. */
  at: number;
  text: string;
  /** The export cut the saved value that holds the text. */
  cut: boolean;
}

function readJson<T>(text: string, file: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    // The parser error quotes the input, and the input is a real conversation.
    throw new SafeError(`unreadable JSON in ${file}`);
  }
}

/**
 * The arguments as Core reads them. The export saves them as JSON text; a cut text is no JSON any more, so its string
 * fields are read one by one. A text that is not an object (the JavaScript of the Codex `exec` tool) stays text.
 */
function savedArgs(args: unknown): unknown {
  if (typeof args !== "string") return args;
  try {
    const value: unknown = JSON.parse(args);
    return value && typeof value === "object" ? value : args;
  } catch {
    const text = args.replace(CUT, "");
    if (!text.startsWith("{")) return text;
    const fields = [...text.matchAll(/"(\w+)":\s*"((?:[^"\\]|\\.)*)/g)];
    // The cut can end inside a `\uXXXX` escape. An even number of backslashes before it means that it is plain text.
    const whole = (value: string) => value.replace(/(?<!\\)((?:\\\\)*)\\u[0-9a-fA-F]{0,3}$/, "$1");
    return Object.fromEntries(fields.map(([, key, value]) => [key, JSON.parse(`"${whole(value!)}"`) as string]));
  }
}

/** A saved item as the timeline of Core has it: a call that worked is `ok` there and `completed` in the export. */
function asCoreItem(item: Item): Item {
  if (item.type !== "tool_call") return item;
  const status = (item.status as string) === "completed" ? "ok" : item.status;
  return { ...item, status, args: savedArgs(item.args), result: item.result?.replace(CUT, "") };
}

function skillText(load: SkillLoad, items: readonly Item[], at: number): string {
  if (load.how === "body") {
    // A body load carries the place of its body item in `ts`; a linked load has the place of its call in `at`.
    const body = items[load.ts];
    if (body?.type !== "user_message") return "";
    const text = body.text.trimStart();
    const end = text.indexOf("\n");
    const rest = end < 0 ? "" : text.slice(end);
    const args = rest.lastIndexOf("\n\nARGUMENTS: ");
    return (args < 0 ? rest : rest.slice(0, args)).replace(CUT, "").trim();
  }
  const item = asCoreItem(items[at]!);
  if (load.how !== "read" || item.type !== "tool_call") return "";
  const result = item.result ?? "";
  // shortcut: a shell read keeps the header of its tool output, so its length is an upper bound.
  if (item.name !== "Read" && item.name !== "read_file") return result.trim();
  return result.replace(/^Showing lines .*\n/, "").replace(/^\s*\d+(\t|→|: )/gm, "").trim();
}

/** `detectSkillLoads` for each turn, as Core calls it: a write in a later turn does not mark an earlier load. */
export function sessionLoads(tool: TimelineTool, items: readonly Item[]): Load[] {
  const place = new Map(items.map((i, at) => [i.id, at]));
  const turns = new Map<number, Item[]>();
  for (const item of items) turns.set(item.turn, [...(turns.get(item.turn) ?? []), asCoreItem(item)]);
  const loads: Load[] = [];
  for (const turn of turns.values()) {
    // The capture file has no request rows, so the body parts that Core reads from them are built from the items.
    const bodies: SkillBodyPart[] = [];
    const callIds: string[] = [];
    for (const item of turn) {
      if (item.type === "tool_call") callIds.push(item.call_id);
      if (item.type !== "user_message" || !item.text.trimStart().startsWith(SKILL_BODY_PREFIX)) continue;
      const at = place.get(item.id)!;
      bodies.push({ at: item.id, seq: at, ts: at, text: item.text.trimStart(), resultIds: [...callIds] });
    }
    for (const load of detectSkillLoads(tool, turn, bodies)) {
      // A body with no call has a made-up key, and the second skill of one shell command has a `#2` key.
      const at = load.how === "body" && load.callId === null ? load.ts : place.get(load.itemKey.split("#")[0]!)!;
      // A body load has the place of its body item in `ts`, a read load holds its text in its own call.
      const source = load.how === "body" ? items[load.ts] : load.how === "read" ? items[at] : undefined;
      const saved = source?.type === "tool_call" ? source.result : source?.text;
      const text = skillText(load, items, at);
      loads.push({ load, at, text, cut: text !== "" && CUT.test(saved ?? "") });
    }
  }
  return loads.sort((a, b) => a.at - b.at);
}

const add = (to: Record<string, number>, key: string) => (to[key] = (to[key] ?? 0) + 1);

export function buildInventory(dataDir: string, tasksDir: string) {
  const rows: Candidate[] = [];
  /** For the packets: the skill text of each row and the items of its task, both as Core reads them. */
  const uses = new Map<string, { text: string; items: Item[] }>();
  const laterText = new Set<string>();
  const counts = {
    sessions: 0,
    labelled: 0,
    unlabelled: 0,
    notJoinable: 0,
    loads: 0,
    loadsByHow: {} as Record<string, number>,
    editDropped: 0,
    notMapped: { noLabel: 0, notJoinable: 0, noTask: 0 },
    repeatLoads: 0,
    candidates: 0,
    candidatesByStatus: {} as Record<string, number>,
    candidatesByHow: {} as Record<string, number>,
    textFound: 0,
    textMissing: 0,
    textMissingButInLaterLoad: 0,
    textFromPartialRead: 0,
    textCut: 0,
    distinctSkills: 0,
    sessionsWithCandidates: 0,
    labelSkillEvents: 0,
    labelSkillEventsMatched: 0,
  };

  for (const file of readdirSync(dataDir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const name = file.slice(0, -".jsonl".length);
    const read = (path: string) => readFileSync(path, "utf8");
    const metaFile = join(dataDir, `${name}.meta.json`);
    // A window of a local session brings the whole skill text of its load: its history holds the cut one.
    const { provider, skill } = readJson<{ provider: TimelineTool; skill?: { item: string; text: string } }>(read(metaFile), metaFile);
    const items = read(join(dataDir, file))
      .split("\n")
      .filter(Boolean)
      .map((line) => readJson<Item>(line, file));
    counts.sessions++;

    const labelFile = join(tasksDir, `${name}.tasks.json`);
    const labels = existsSync(labelFile) ? readJson<Labels>(read(labelFile), labelFile) : null;
    // A label `tN` is the N-th history line of the whole session.
    const lines = historyLines(items.map((i): SessionItem => ({ ...i, call: "", key: i.id })));
    const joinable = labels !== null && labels.items === lines.length;
    if (labels) counts.labelled++;
    else counts.unlabelled++;
    if (labels && !joinable) counts.notJoinable++;

    const lineOf = new Map(lines.map((l) => [l.item.id, l.id]));
    const taskOf = new Map<string, number>();
    for (const [index, task] of (joinable ? labels.tasks : []).entries()) {
      for (const id of task.items) taskOf.set(id, index);
      for (const event of task.skill_events) {
        counts.labelSkillEvents++;
        const item = lines[Number(event.item.slice(1)) - 1]?.item;
        const skill = item?.type === "tool_call" && item.name === "Skill" ? (savedArgs(item.args) as { skill?: unknown }).skill : undefined;
        if (skill === event.skill && task.items.includes(event.item)) counts.labelSkillEventsMatched++;
      }
    }

    const first = new Map<string, Candidate>();
    for (const { load, at, ...found } of sessionLoads(provider, items)) {
      const { text, cut } = skill && items[at]!.id === skill.item ? { text: skill.text, cut: false } : found;
      counts.loads++;
      add(counts.loadsByHow, load.how);
      if (load.edited) {
        counts.editDropped++;
        continue;
      }
      const task = taskOf.get(lineOf.get(items[at]!.id) ?? "");
      if (task === undefined) {
        counts.notMapped[!labels ? "noLabel" : !joinable ? "notJoinable" : "noTask"]++;
        continue;
      }
      const key = `${name}\n${task}\n${load.name}`;
      const row = first.get(key);
      if (row) {
        counts.repeatLoads++;
        // Not borrowed: the text of a use is the text of its first load. The count shows how often this matters.
        if (!row.textFound && text) laterText.add(row.id);
        continue;
      }
      if (text && load.partial) counts.textFromPartialRead++;
      if (cut) counts.textCut++;
      const { status, items: taskItems } = labels!.tasks[task]!;
      const id = `c${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
      const inTask = new Set(taskItems);
      uses.set(id, { text, items: lines.filter((l) => inTask.has(l.id)).map((l) => asCoreItem(l.item as unknown as Item)) });
      first.set(key, {
        id,
        session: file,
        skill: load.name,
        how: load.how,
        item: items[at]!.id,
        task,
        status,
        textFound: text.length > 0,
        textLength: text.length,
        taskItems: taskItems.length,
      });
    }
    if (first.size) counts.sessionsWithCandidates++;
    rows.push(...first.values());
  }

  counts.textMissingButInLaterLoad = laterText.size;
  counts.candidates = rows.length;
  for (const row of rows) {
    add(counts.candidatesByStatus, row.status);
    add(counts.candidatesByHow, row.how);
    if (row.textFound) counts.textFound++;
    else counts.textMissing++;
  }
  counts.distinctSkills = new Set(rows.map((r) => r.skill)).size;
  return { rows, counts, uses };
}
