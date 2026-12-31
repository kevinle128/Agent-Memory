/** A packet is what a model reads about one use: the skill in numbered steps, then the items of the task. */

import { SKILL_BODY_PREFIX } from "../device-capture/l0-extract.js";
import type { TimelineItem } from "../device-capture/timeline.js";
import { historyLines, renderHistory, short, type Line } from "../skill-suggestions/split.js";
import type { SessionItem } from "../skill-suggestions/worker.js";
import { maskDeep, maskSecrets } from "./mask.js";

const HISTORY_LIMIT = 48_000;
export const SKILL_LIMIT = 12_000;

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

/**
 * What a packet shows of a task: all of it when it fits. Over the limit, the request that starts it (of the user, else of an
 * agent), then the load of the skill and what follows. If that is still too long, the space that the request and the load
 * leave is split in two equal halves, for the first and for the last lines after the load. The request and the load are never
 * shortened. A line is shown whole or not at all, and each gap says how many lines it holds.
 */
function cutHistory(lines: Line[], mode: "plain" | "orchestrator", loadKey: string, outside = { before: 0, after: 0 }): { history: string; kept: Line[] } {
  const load = lines.findIndex((l) => l.item.id === loadKey);
  if (load < 0) throw new NoLoadLine("the load of a skill has no history line");
  const asked = lines.findIndex((l) => l.role === "USER" && !isBody(l.item));
  const request = asked >= 0 ? asked : lines.findIndex((l) => l.role === "AGENT");
  const fixed = [load, ...(request < 0 ? [] : [request])];
  // One rendered row for each line, between the rows of the headings.
  let next = 0;
  const rows = renderHistory(lines, mode)
    .split("\n")
    .map((row) => {
      const at = /^\[t\d+\] /.test(row) ? next++ : undefined;
      const line = at !== undefined && fixed.includes(at) ? lines[at]! : undefined;
      return { at, text: maskSecrets(line ? `[${line.id}] ${line.role}: ${short(line.text, Number.POSITIVE_INFINITY)}` : row) };
    });
  const itemRows = rows.filter((r) => r.at !== undefined);

  const assemble = (kept: Set<number>) => {
    const out: string[] = [];
    // The lines that a window of a longer session does not hold count with the lines that the cut leaves out.
    let gap = outside.before;
    for (const { at, text } of rows) {
      if (at !== undefined && !kept.has(at)) {
        gap++;
        continue;
      }
      if (text === "</history>") gap += outside.after;
      if (gap && (at !== undefined || text === "</history>")) {
        out.push(`(${gap} items left out)`);
        gap = 0;
      }
      out.push(text);
    }
    return out.join("\n");
  };

  const all = lines.map((_, i) => i);
  const fromLoad = all.slice(load);
  // The whole task when it fits. Else the lines before the load go first, and only then lines after it.
  let kept = new Set(all);
  if (assemble(kept).length > HISTORY_LIMIT) kept = new Set([...fixed, ...fromLoad]);
  if (assemble(kept).length > HISTORY_LIMIT) {
    kept = new Set(fixed);
    const half = Math.floor((HISTORY_LIMIT - assemble(kept).length) / 2);
    for (const order of [fromLoad, [...fromLoad].reverse()]) {
      let used = 0;
      for (const at of order.filter((i) => !fixed.includes(i))) {
        used += itemRows[at]!.text.length + 1;
        if (used > half) break;
        kept.add(at);
      }
    }
  }
  return { history: assemble(kept), kept: lines.filter((_, i) => kept.has(i)) };
}

/** `load` is the item key of the line that loaded the skill, `outside` counts the lines of the session that `items` does not hold. */
export function packet(use: { skill: string; text: string; items: readonly TimelineItem[]; load: string; outside?: { before: number; after: number } }): { text: string; meta: Omit<PacketMeta, "id"> } {
  const skill = splitSteps(cut(maskSecrets(use.text), SKILL_LIMIT));
  // Masked before the render: the render shortens lines, and half a secret matches no pattern.
  const items = use.items.map((i): SessionItem => ({ ...i, ...("text" in i && { text: maskSecrets(i.text) }), ...("args" in i && { args: maskDeep(i.args, maskSecrets) }), call: "", key: i.id }) as SessionItem);
  const lines = historyLines(items);
  const { history, kept } = cutHistory(lines, lines.some((l) => l.role === "DELEGATE") ? "orchestrator" : "plain", use.load, use.outside);
  const text = `<skill name="${maskSecrets(use.skill)}">\n${skill.text}\n</skill>\n\n${history}`;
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
