/** Input, answer and code checks of the call that changes a skill. No database here: a check gets stored data as an argument. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BODY_MAX, readSyncedChange } from "../core/skill/skill-format.js";
import { oneLine } from "./group.js";
import type { FileState } from "./opened.js";
import { maskSecrets } from "./mask.js";
import { cut } from "./packet.js";
import { findObject } from "./parse.js";

const file = new URL("./improve-prompt.md", import.meta.url);

export const MOVE_PROMPT = new URL("./move-prompt.md", import.meta.url);

export const IMPROVE_PROMPT = { file, version: createHash("sha256").update(readFileSync(file, "utf8")).digest("hex").slice(0, 12) };

const USES_LIMIT = 48_000;
/** A correction is a free message of a person. */
const CORRECTION_LIMIT = 2_000;
export const GOOD_USES = 3;
const REJECTION_LIMIT = 1_000;
export const START_SESSIONS = 3;

const KINDS = ["outdated_command", "missing_step", "wrong_order", "unclear_text", "outside_skill"] as const;
export type Kind = (typeof KINDS)[number];

export interface BadUse {
  /** The id of the judgement. */
  id: number;
  at: number;
  /** Tells sessions apart. The id is not in the input. */
  session: string;
  taskLabel: string;
  step?: string;
  problem?: string;
  note: string;
  /** What the judge stored: only the second call gets it, and only `yes` or `no`. */
  goal?: string | null;
  states?: Record<string, FileState>;
  /** The text of the correction of the user; there only for a use with one. */
  correction?: string;
  /** The text of each cited item. */
  items: string[];
}

export interface ImproveFacts {
  /** `SKILL.md` of the present version. */
  skill: string;
  /** The uses of the one problem that reached the start point. */
  bad: BadUse[];
  /** Uses of the version that followed the whole skill, the most wanted first. */
  good: { taskLabel: string; note: string; goal?: string | null }[];
  /** The reason of the person who rejected the earlier suggestion. */
  rejection?: string;
  /** The files of the skill that the uses name, as they are now, in the order of the manifest. Only the second call reads them. */
  files?: { path: string; content: string }[];
}

export interface ImproveInput {
  /** The text that `old` of an edit is found in. */
  skill: string;
  user: string;
  /** The bad uses in the order of the input: the first one is U1. */
  uses: BadUse[];
}

const masked = (text: string) => oneLine(maskSecrets(text));

export interface MoveInput extends ImproveInput {
  files: string[];
  movable: string[];
}

/** The blocks of the newest uses, within the limit for all of them: only items are left out of a block, then whole old uses. */
function useBlocks(uses: BadUse[]): string[][] {
  const line = (label: string, text: string | undefined) => (text === undefined ? [] : [`${label}: ${masked(text)}`]);
  const mark = (left: number) => `(${left} ${left === 1 ? "item" : "items"} left out)`;
  const blocks = uses.map((use, i) => ({
    fields: [
      `U${i + 1}:`,
      ...line("Task", use.taskLabel),
      ...line("Broken step", use.step),
      ...line("Problem", use.problem),
      ...line("Note", use.note),
      ...(use.correction === undefined ? [] : [`Correction by the user: ${cut(masked(use.correction), CORRECTION_LIMIT)}`]),
    ],
    items: use.items.flatMap((item) => line("Item", item)),
  }));
  // The room for the fields and the mark of a block is taken before any item, the newest use first. No empty line stands before U1.
  let used = -2;
  let shown = 0;
  for (const { fields, items } of blocks) {
    const size = [...fields, ...(items.length ? [mark(items.length)] : [])].join("\n").length + 2;
    if (used + size > USES_LIMIT) break;
    used += size;
    shown++;
  }
  return blocks.slice(0, shown).map(({ fields, items }) => {
    const kept = items.filter((text) => {
      if (used + text.length + 1 > USES_LIMIT) return false;
      used += text.length + 1;
      return true;
    });
    const left = items.length - kept.length;
    return [...fields, ...kept, ...(left ? [mark(left)] : [])];
  });
}

function usesOfInput(bad: BadUse[]): { uses: BadUse[]; blocks: string[][] } {
  const newest = [...bad].sort((a, b) => b.at - a.at);
  const blocks = useBlocks(newest);
  // A use that is left out was not seen.
  return { uses: newest.slice(0, blocks.length), blocks };
}

const goodLine = (g: ImproveFacts["good"][number]) => `- Task: ${masked(g.taskLabel)}. Note: ${masked(g.note)}`;

function userText(shown: string, files: string[], blocks: string[][], good: string[], rejection: string | undefined): string {
  return [
    `<skill>\n${shown}\n</skill>`,
    ...files,
    `Bad uses, the newest first:\n${blocks.map((lines) => lines.join("\n")).join("\n\n")}`,
    ...(good.length ? [["Good uses:", ...good].join("\n")] : []),
    ...(rejection ? [`Reason of the rejection of the earlier suggestion: ${cut(masked(rejection), REJECTION_LIMIT)}`] : []),
  ].join("\n\n");
}

export function improveInput({ skill, bad, good, rejection }: ImproveFacts): ImproveInput | "skill_too_long" {
  if (skill.length > BODY_MAX) return "skill_too_long";
  const { uses, blocks } = usesOfInput(bad);
  return { skill, user: userText(maskSecrets(skill), [], blocks, good.slice(0, GOOD_USES).map(goodLine), rejection), uses };
}

function holdsPath(text: string, path: string): boolean {
  const literal = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}/._-])${literal}(?![\\p{L}\\p{N}/_-]|\\.[\\p{L}\\p{N}/._-])`, "u").test(text);
}

export function namedFiles(bad: BadUse[], paths: readonly string[]): string[] {
  const text = usesOfInput(bad).uses.flatMap((u) => [u.step, u.problem, u.note]).join("\n");
  return paths.filter((path) => path.endsWith(".md") && !/["'<>\r\n\u2028\u2029]/.test(path) && maskSecrets(path) === path && holdsPath(text, path));
}

const unopened = (uses: readonly BadUse[], path: string) => uses.filter((u) => u.states?.[path] === "Not opened");
const sessionsOf = (uses: readonly BadUse[]) => new Set(uses.map((u) => u.session)).size;

/** The gate of the second call: the files of `paths` that uses of enough sessions did not open. */
export const movable = (uses: readonly BadUse[], paths: readonly string[]): string[] =>
  paths.filter((path) => sessionsOf(unopened(uses, path)) >= START_SESSIONS);

const goalReached = (goal: string | null | undefined) => (goal === "yes" || goal === "no" ? `Goal reached: ${goal}` : undefined);

const stateLines = (use: BadUse, paths: readonly string[]) =>
  (["Opened", "Not opened", "Not known"] as const).flatMap((state) => {
    const of = paths.filter((path) => use.states?.[path] === state);
    return of.length ? [`${state}: ${of.join(", ")}`] : [];
  });

/** The input of the first call, with the files and with new lines that count in no limit: the same uses, items and marks. */
export function moveInput({ skill, bad, good, rejection, files = [] }: ImproveFacts): MoveInput {
  const { uses, blocks } = usesOfInput(bad);
  const named = namedFiles(bad, files.map((f) => f.path));
  const shown = maskSecrets(skill);
  let room = BODY_MAX - shown.length;
  // Text that does not fit beside the skill could not be moved into it.
  const given = files.flatMap(({ path, content }) => {
    if (!named.includes(path) || content.length > BODY_MAX || content.includes("</file>")) return [];
    const text = maskSecrets(content);
    if (text.length > room) return [];
    room -= text.length;
    return [{ path, text }];
  });
  const sessions = new Map<string, number>();
  const session = (id: string) => sessions.get(id) ?? sessions.set(id, sessions.size + 1).size;
  const lines = blocks.map(([name, task, ...rest], i) => {
    const use = uses[i]!;
    const goal = goalReached(use.goal);
    return [name!, task!, ...(goal ? [goal] : []), `Session: ${session(use.session)}`, ...stateLines(use, named), ...rest];
  });
  const goodOnes = good.slice(0, GOOD_USES).map((g) => {
    const goal = goalReached(g.goal);
    return goal ? `- Task: ${masked(g.taskLabel)}. ${goal}. Note: ${masked(g.note)}` : goodLine(g);
  });
  const paths = given.map((f) => f.path);
  const user = userText(shown, given.map((f) => `<file path="${f.path}">\n${f.text}\n</file>`), lines, goodOnes, rejection);
  return { skill, user, uses, files: paths, movable: movable(uses, paths) };
}

/** Why an answer makes no suggestion. */
export type Fault =
  | "unparseable"
  | "missing_use"
  | "too_few_sessions"
  | "change_does_not_fit"
  | "no_change"
  | "broken_file"
  | "secret_in_change"
  | "skill_changed";

export type Improvement =
  | { result: "none"; kind?: "outside_skill"; reason: string }
  /** `uses` holds the ids of the named uses, `content` the whole new `SKILL.md`. */
  | { result: "change"; kind: Kind | "structure"; reason: string; uses: number[]; content: string }
  | { fault: Fault };

interface Edit {
  old: string;
  new: string;
}

const isEdit = (e: unknown): e is Edit => {
  const { old, new: next } = (e ?? {}) as Record<string, unknown>;
  return typeof old === "string" && old !== "" && typeof next === "string";
};

/** The text with its edits, or undefined: each `old` is there exactly once, the model saw it, and no two overlap. */
function edited(text: string, edits: Edit[]): string | undefined {
  const shown = maskSecrets(text);
  const places = edits.map((e) => ({ ...e, at: text.indexOf(e.old) })).sort((a, b) => a.at - b.at);
  let end = 0;
  let out = "";
  for (const { old, new: next, at } of places) {
    if (at < end || text.indexOf(old, at + 1) >= 0 || !shown.includes(old)) return undefined;
    out += text.slice(end, at) + next;
    end = at + old.length;
  }
  return out + text.slice(end);
}

const maskedPlaces = (text: string) => maskSecrets(text).split("[redacted]").length;

/** `present` is `SKILL.md` as it is now, `versions` the text of each stored version. */
type Stored = { present: string; versions: readonly string[] };

const answerOf = (raw: string) => {
  const value = findObject(raw) as Record<string, any> | undefined;
  return typeof value?.reason === "string" && value.reason.trim() ? value : undefined;
};

function changeOf({ uses, edits }: Record<string, any>, input: ImproveInput): { named: BadUse[]; edits: Edit[] } | { fault: Fault } {
  if (!Array.isArray(uses) || !uses.every((u) => typeof u === "string")) return { fault: "unparseable" };
  if (!Array.isArray(edits) || !edits.length || !edits.every(isEdit)) return { fault: "unparseable" };
  const byName = new Map(input.uses.map((use, i) => [`U${i + 1}`, use]));
  const named = [...new Set<string>(uses)].map((name) => byName.get(name));
  return named.every((use) => use !== undefined) ? { named, edits } : { fault: "missing_use" };
}

function newText(edits: Edit[], input: ImproveInput, stored: Stored): { content: string } | { fault: Fault } {
  const content = edited(input.skill, edits);
  if (content === undefined) return { fault: "change_does_not_fit" };
  if ([input.skill, stored.present, ...stored.versions].includes(content)) return { fault: "no_change" };
  if ("fault" in readSyncedChange(content, input.skill)) return { fault: "broken_file" };
  // A new part alone, or together with the text around it.
  if (edits.some((e) => maskSecrets(e.new) !== e.new) || maskedPlaces(content) > maskedPlaces(input.skill)) return { fault: "secret_in_change" };
  if (stored.present !== input.skill) return { fault: "skill_changed" };
  return { content };
}

export function readImproveAnswer(raw: string, input: ImproveInput, stored: Stored): Improvement {
  const value = answerOf(raw);
  if (!value) return { fault: "unparseable" };
  const { result, kind, reason } = value;
  if (result === "none") return { result, ...(kind === "outside_skill" && { kind }), reason: maskSecrets(reason) };
  if (result !== "change" || !KINDS.includes(kind) || kind === "outside_skill") return { fault: "unparseable" };
  const change = changeOf(value, input);
  if ("fault" in change) return change;
  if (sessionsOf(change.named) < START_SESSIONS && !change.named.some((use) => use.correction !== undefined)) return { fault: "too_few_sessions" };
  const made = newText(change.edits, input, stored);
  if ("fault" in made) return made;
  return { result, kind, reason: maskSecrets(reason), uses: change.named.map((use) => use.id), content: made.content };
}

export function readMoveAnswer(raw: string, input: MoveInput, stored: Stored): Improvement {
  const value = answerOf(raw);
  if (!value) return { fault: "unparseable" };
  const { result, reason, file } = value;
  if (result === "none") return { result, reason: maskSecrets(reason) };
  if (result !== "change" || !input.movable.includes(file)) return { fault: "unparseable" };
  const change = changeOf(value, input);
  if ("fault" in change) return change;
  // A use that opened this file is no proof for the move, and a correction does not lower the number of sessions.
  if (!movable(change.named, [file]).length) return { fault: "too_few_sessions" };
  const proof = unopened(change.named, file);
  const made = newText(change.edits, input, stored);
  if ("fault" in made) return made;
  return { result, kind: "structure", reason: maskSecrets(reason), uses: proof.map((use) => use.id), content: made.content };
}
