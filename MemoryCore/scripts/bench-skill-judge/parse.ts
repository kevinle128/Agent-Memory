/** Reads the answer of a model and checks it by code. It maps the ids of the packet to item keys and never throws. */

import { jsonObject } from "../../src/skill-suggestions/model.js";
import type { PacketMeta } from "./packet.js";

/** Did the task that the user asked for get done, and did the agent follow the skill: two questions of their own. */
export const GOALS = ["yes", "no", "unknown"] as const;
export const FOLLOWS = ["full", "broken", "not_used", "unknown"] as const;
export type Goal = (typeof GOALS)[number];
export type Follow = (typeof FOLLOWS)[number];

export interface Answer {
  goal: Goal;
  follow: Follow;
  note: string;
  /** The broken step, when follow is broken. */
  problem?: { step: string; text: string };
  correction?: string;
  correctionDropped: boolean;
  /** Item keys of the evidence ids that are in the task. */
  evidence: string[];
  evidenceCited: number;
  /** No cited id is in the task: code sets both answers to unknown. */
  noEvidence?: true;
}

export type Parsed = { answer: Answer } | { error: "unparseable" | "bad_field" };

function findObject(raw: string): Record<string, unknown> | null {
  for (const text of [raw, raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)]) {
    try {
      return jsonObject(text);
    } catch {
      // The next form is tried.
    }
  }
  return null;
}

/** A model can write an id as the packet shows it, in brackets. */
const bare = (id: string) => id.trim().replace(/^\[(.*)\]$/, "$1");

export function parseAnswer(raw: string, meta: PacketMeta): Parsed {
  const value = findObject(raw);
  if (!value) return { error: "unparseable" };
  const bad: Parsed = { error: "bad_field" };
  const { goal, follow, note, problem, correction, evidence } = value as Record<string, any>;
  if (!GOALS.includes(goal) || !FOLLOWS.includes(follow)) return bad;
  if (typeof note !== "string" || !note.trim()) return bad;
  const cited: unknown = evidence ?? [];
  if (!Array.isArray(cited) || !cited.every((e) => typeof e === "string")) return bad;
  const keyOf = (id: string) => (Object.hasOwn(meta.lines, bare(id)) ? meta.lines[bare(id)] : undefined);
  const keys = cited.map(keyOf).filter((k) => k !== undefined);
  const answer: Answer = { goal, follow, note, correctionDropped: false, evidence: keys, evidenceCited: cited.length };
  if (follow === "broken") {
    const step = typeof problem?.step === "string" ? bare(problem.step) : "";
    if (!meta.steps.includes(step) || typeof problem.text !== "string") return bad;
    answer.problem = { step, text: problem.text };
  }
  if (correction !== undefined && correction !== null && correction !== "") {
    if (typeof correction !== "string") return bad;
    const key = keyOf(correction);
    if (key && meta.items[key] === "user_message" && !meta.bodies.includes(key)) answer.correction = key;
    else answer.correctionDropped = true;
  }
  if (!keys.length) {
    Object.assign(answer, { goal: "unknown", follow: "unknown", noEvidence: true });
    delete answer.problem;
  }
  return { answer };
}
