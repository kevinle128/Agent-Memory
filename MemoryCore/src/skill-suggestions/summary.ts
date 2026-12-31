/** The detailed summary of one task. It is what may leave the server, so it must name nothing private. */

import { ask, CallError, jsonObject, type Model } from "./model.js";
import { internalNames } from "./names.js";
import { SUMMARY_PROMPT } from "./prompts.js";
import { short, type Line } from "./split.js";

export const SUMMARY_TRIES = 3;
const MAX_TASK_CHARS = 60_000;

export interface Summary {
  summary: string;
  tries: number;
  /** What the last answer still names; empty when the summary passes. */
  names: string[];
}

function taskText(lines: readonly Line[]): string {
  const text = lines.map((l) => `${l.role}: ${short(l.text, l.role === "USER" || l.role === "AGENT" || l.role === "ASSISTANT" ? 1500 : 300)}`).join("\n");
  if (text.length <= MAX_TASK_CHARS) return text;
  return `${text.slice(0, MAX_TASK_CHARS / 2)}\n…\n${text.slice(-MAX_TASK_CHARS / 2)}`;
}

/** Asks again, up to three times, while the answer names something private. Null when `current` says the task is out of date. */
export async function summarizeTask(model: Model, lines: readonly Line[], current: () => boolean): Promise<Summary | null> {
  const prompt = `<task>\n${taskText(lines)}\n</task>`;
  let system = SUMMARY_PROMPT;
  let summary = "";
  let names: string[] = [];
  let tries = 0;
  while (tries < SUMMARY_TRIES) {
    if (!current()) return null;
    const answer = await ask(model, "summary", { systemPrompt: system, prompt });
    tries++;
    let text = "";
    try {
      const value = jsonObject(answer).summary;
      if (typeof value === "string") text = value.trim();
    } catch {
      // An answer that cannot be read uses up a try, and the last readable one stays.
    }
    if (!text) continue;
    summary = text;
    names = internalNames(text);
    if (!names.length) break;
    system = `${SUMMARY_PROMPT}\nYour last answer had these forbidden names: ${names.join(", ")}. Describe them by role instead.`;
  }
  if (!summary) throw Object.assign(new CallError("model_output_invalid", "summary", model.provider), { final: true });
  return { summary, tries, names };
}
