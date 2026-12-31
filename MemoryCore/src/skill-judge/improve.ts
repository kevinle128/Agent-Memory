/** Input, answer and code checks of the call that changes a skill. No database here: a check gets stored data as an argument. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BODY_MAX, parseSkillFile, validateSkillFile } from "../core/skill/skill-format.js";
import { oneLine } from "./group.js";
import { maskSecrets } from "./mask.js";
import { cut } from "./packet.js";
import { findObject } from "./parse.js";

const file = new URL("./improve-prompt.md", import.meta.url);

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
  /** Tells sessions apart. It is not in the input. */
  session: string;
  taskLabel: string;
  step?: string;
  problem?: string;
  note: string;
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
  good: { taskLabel: string; note: string }[];
  /** The reason of the person who rejected the earlier suggestion. */
  rejection?: string;
}

export interface ImproveInput {
  /** The text that `old` of an edit is found in. */
  skill: string;
  user: string;
  /** The bad uses in the order of the input: the first one is U1. */
  uses: BadUse[];
}

const masked = (text: string) => oneLine(maskSecrets(text));

/** The blocks of the newest uses, within the limit for all of them: only items are left out of a block, then whole old uses. */
function useBlocks(uses: BadUse[]): string[] {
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
    return [...fields, ...kept, ...(left ? [mark(left)] : [])].join("\n");
  });
}

export function improveInput({ skill, bad, good, rejection }: ImproveFacts): ImproveInput | "skill_too_long" {
  if (skill.length > BODY_MAX) return "skill_too_long";
  const newest = [...bad].sort((a, b) => b.at - a.at);
  const blocks = useBlocks(newest);
  // A use that is left out was not seen.
  const uses = newest.slice(0, blocks.length);
  const user = [
    `<skill>\n${maskSecrets(skill)}\n</skill>`,
    `Bad uses, the newest first:\n${blocks.join("\n\n")}`,
    ...(good.length ? [["Good uses:", ...good.slice(0, GOOD_USES).map((g) => `- Task: ${masked(g.taskLabel)}. Note: ${masked(g.note)}`)].join("\n")] : []),
    ...(rejection ? [`Reason of the rejection of the earlier suggestion: ${cut(masked(rejection), REJECTION_LIMIT)}`] : []),
  ].join("\n\n");
  return { skill, user, uses };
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
  | { result: "change"; kind: Kind; reason: string; uses: number[]; content: string }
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

function isSameSkill(content: string, present: string): boolean {
  try {
    const next = parseSkillFile(content);
    validateSkillFile(next);
    return next.frontmatter.name === parseSkillFile(present).frontmatter.name;
  } catch {
    return false;
  }
}

const maskedPlaces = (text: string) => maskSecrets(text).split("[redacted]").length;

/** `present` is `SKILL.md` as it is now, `versions` the text of each stored version. */
export function readImproveAnswer(raw: string, input: ImproveInput, stored: { present: string; versions: readonly string[] }): Improvement {
  const bad: Improvement = { fault: "unparseable" };
  const value = findObject(raw);
  if (!value) return bad;
  const { result, kind, reason, uses, edits } = value as Record<string, any>;
  if (typeof reason !== "string" || !reason.trim()) return bad;
  if (result === "none") return { result, ...(kind === "outside_skill" && { kind }), reason: maskSecrets(reason) };
  if (result !== "change" || !KINDS.includes(kind) || kind === "outside_skill") return bad;
  if (!Array.isArray(uses) || !uses.every((u) => typeof u === "string")) return bad;
  if (!Array.isArray(edits) || !edits.length || !edits.every(isEdit)) return bad;

  const byName = new Map(input.uses.map((use, i) => [`U${i + 1}`, use]));
  const named = [...new Set<string>(uses)].map((name) => byName.get(name));
  if (!named.every((use) => use !== undefined)) return { fault: "missing_use" };
  const sessions = new Set(named.map((use) => use.session)).size;
  if (sessions < START_SESSIONS && !named.some((use) => use.correction !== undefined)) return { fault: "too_few_sessions" };
  const content = edited(input.skill, edits);
  if (content === undefined) return { fault: "change_does_not_fit" };
  if ([input.skill, stored.present, ...stored.versions].includes(content)) return { fault: "no_change" };
  if (!isSameSkill(content, input.skill)) return { fault: "broken_file" };
  // A new part alone, or together with the text around it.
  if (edits.some((e) => maskSecrets(e.new) !== e.new) || maskedPlaces(content) > maskedPlaces(input.skill)) return { fault: "secret_in_change" };
  if (stored.present !== input.skill) return { fault: "skill_changed" };
  return { result, kind, reason: maskSecrets(reason), uses: named.map((use) => use.id), content };
}
