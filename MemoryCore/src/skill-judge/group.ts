/** The call that decides if a problem of a skill is already known: its prompt, its input and the reading of its answer. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { jsonObject } from "../skill-suggestions/model.js";

const file = new URL("./group-prompt.md", import.meta.url);

export const GROUP_PROMPT = { file, version: createHash("sha256").update(readFileSync(file, "utf8")).digest("hex").slice(0, 12) };

export interface Problem {
  /** The first line of the step, without its step id. */
  step: string;
  text: string;
}

// A line break in a field would let its text look like an entry of the list. U+0085 is a break that \s does not hold.
export const oneLine = (value: string) => value.replace(/[\s\u0085]+/g, " ").trim();

/** The known problems get the numbers 1 to n in the given order. */
export function groupInput(problem: Problem, known: Problem[]): string {
  return [
    "New problem:",
    `Step: ${oneLine(problem.step)}`,
    `Problem: ${oneLine(problem.text)}`,
    "",
    "Known problems:",
    ...known.flatMap((k, i) => [`${i + 1}. Step: ${oneLine(k.step)}`, `   Problem: ${oneLine(k.text)}`]),
  ].join("\n");
}

/** The number of the same known problem, or "new". Undefined when the answer cannot be read. */
export function readGroupAnswer(raw: string, count: number): number | "new" | undefined {
  let same: unknown;
  try {
    same = jsonObject(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)).same;
  } catch {
    return undefined;
  }
  if (same === "new") return same;
  return Number.isInteger(same) && (same as number) >= 1 && (same as number) <= count ? (same as number) : undefined;
}
