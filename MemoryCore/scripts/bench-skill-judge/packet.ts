/** A packet is what a model reads about one use: the skill in numbered steps, then the items of the task. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_BODY_PREFIX } from "../../src/device-capture/l0-extract.js";
import { historyLines, renderHistory, short, type Line } from "../../src/skill-suggestions/split.js";
import type { SessionItem } from "../../src/skill-suggestions/worker.js";
import { buildInventory, SafeError, type Candidate, type Item } from "./inventory.js";
import { maskDeep, maskSecrets } from "./mask.js";

const HISTORY_LIMIT = 48_000;
export const SKILL_LIMIT = 12_000;
export const PROMPT_FILE = new URL("./prompt.md", import.meta.url);

export interface PacketMeta {
  id: string;
  /** The line ids that the packet shows, and the item key of each. */
  lines: Record<string, string>;
  /** The item of each of those lines and its type. */
  items: Record<string, string>;
  /** The keys of the user messages that hold the text of a skill. The user did not write them. */
  bodies: string[];
  steps: string[];
  /** The masked places that the packet shows. */
  masked: number;
}

export interface Manifest {
  prompt: string;
  /** Names the set of packets, without the prompt. */
  caseSet: string;
  packets: Record<string, string>;
}

export const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** Names the packets with these ids in a folder: their ids and their texts. */
export const packetSet = (folder: string, ids: readonly string[]) => sha256(JSON.stringify([...ids].sort().map((id) => [id, sha256(readFileSync(join(folder, id, "packet.txt")))])));

/**
 * The output file of an earlier run of a command that asks one model about a set of packets, or `fresh` without a file.
 * A file of another model or of other packets is refused: its answers are not answers of this run.
 */
export function earlierOutput<T extends { model: string; packetSet: string }>(out: string, fresh: T): T {
  if (!existsSync(out)) return fresh;
  const old = JSON.parse(readFileSync(out, "utf8")) as T;
  if (old.model !== fresh.model) throw new SafeError(`${out} is of another model: move it away to make a new one`);
  if (old.packetSet !== fresh.packetSet) throw new SafeError(`${out} is of other packets: move it away to make a new one`);
  return old;
}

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

const isBody = (item: SessionItem) => item.type === "user_message" && item.text.trimStart().startsWith(SKILL_BODY_PREFIX);

/**
 * What a packet shows of a task: all of it when it fits. Over the limit, the request that starts it, then the load of the
 * skill and what follows. If that is still too long, the space that the request and the load leave is split in two equal
 * halves, for the first and for the last lines after the load. The request and the load are never shortened. A line is
 * shown whole or not at all, and each gap says how many lines it holds.
 */
function cutHistory(lines: Line[], mode: "plain" | "orchestrator", loadKey: string, outside = { before: 0, after: 0 }): { history: string; kept: Line[] } {
  const load = lines.findIndex((l) => l.item.id === loadKey);
  if (load < 0) throw new SafeError("the load of a skill has no history line");
  const request = lines.findIndex((l) => l.role === "USER" && !isBody(l.item));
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

function packet(row: Candidate, use: { text: string; items: Item[] }, outside?: { before: number; after: number }): { text: string; meta: PacketMeta } {
  const skill = splitSteps(cut(maskSecrets(use.text), SKILL_LIMIT));
  // Masked before the render: the render shortens lines, and half a secret matches no pattern.
  const items = use.items.map((i): SessionItem => ({ ...i, ...("text" in i && { text: maskSecrets(i.text) }), ...("args" in i && { args: maskDeep(i.args, maskSecrets) }), call: "", key: i.id }) as SessionItem);
  const lines = historyLines(items);
  const { history, kept } = cutHistory(lines, lines.some((l) => l.role === "DELEGATE") ? "orchestrator" : "plain", row.item, outside);
  const text = `<skill name="${maskSecrets(row.skill)}">\n${skill.text}\n</skill>\n\n${history}`;
  return {
    text,
    meta: {
      id: row.id,
      lines: Object.fromEntries(kept.map((l) => [l.id, l.item.id])),
      items: Object.fromEntries(kept.map((l) => [l.item.id, l.item.type])),
      bodies: kept.filter((l) => isBody(l.item)).map((l) => l.item.id),
      steps: skill.steps,
      masked: text.split("[redacted]").length - 1,
    },
  };
}

/** Writes the packet of each row, or of each id of `ids`, and the manifest of this set. */
export function buildPackets(options: { data: string; tasks: string; rows: Candidate[]; ids?: string[]; out: string }) {
  const { uses } = buildInventory(options.data, options.tasks);
  const rows = options.ids
    ? options.ids.map((id) => {
        const row = options.rows.find((r) => r.id === id);
        if (!row) throw new SafeError(`no row ${id} in the case file`);
        return row;
      })
    : options.rows;
  const packets: Record<string, string> = {};
  const sizes = rows.map((row) => {
    const use = uses.get(row.id);
    if (!use) throw new SafeError(`row ${row.id} is not a use of this data`);
    // Only a window of a local session has counts of the lines outside it.
    const metaFile = join(options.data, row.session.replace(/\.jsonl$/, ".meta.json"));
    const { outside } = JSON.parse(readFileSync(metaFile, "utf8")) as { outside?: { before: number; after: number } };
    const { text, meta } = packet(row, use, outside);
    const folder = join(options.out, row.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "packet.txt"), text);
    writeFileSync(join(folder, "packet.meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
    packets[row.id] = sha256(text);
    return { id: row.id, chars: text.length, steps: meta.steps.length, masked: meta.masked };
  });
  const manifest: Manifest = { prompt: sha256(readFileSync(PROMPT_FILE)), caseSet: sha256(JSON.stringify(packets)), packets };
  writeFileSync(join(options.out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return sizes;
}
