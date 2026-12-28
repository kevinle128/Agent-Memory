/** The first sort of packets by one model. Its labels only choose cases: no grader and no review page reads them. */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonObject } from "../../src/skill-suggestions/model.js";
import { maskEmails } from "./mask.js";
import { earlierOutput, packetSet } from "./packet.js";
import { callClaude, onePass } from "./run.js";

/** The kinds of the first sort, as its prompt names them. */
export const KINDS = ["completed", "abandoned", "not_applied", "unknown"] as const;
export type Kind = (typeof KINDS)[number];

export const SORT_PROMPT_FILE = new URL("./sort-prompt.md", import.meta.url);

export interface SortLabel {
  kind: Kind;
  hard: boolean;
  step: string | null;
  reason: string;
}

interface SortFile {
  model: string;
  packetSet: string;
  calls: number;
  tokens: number;
  costUSD: number;
  labels: Record<string, SortLabel>;
  errors: Record<string, string>;
}

function parse(raw: string, steps: string[]): SortLabel | null {
  try {
    const { kind, hard, reason, step } = jsonObject(raw);
    if (!KINDS.includes(kind as Kind) || typeof hard !== "boolean") return null;
    return { kind: kind as Kind, hard, step: typeof step === "string" && steps.includes(step) ? step : null, reason: typeof reason === "string" ? reason : "" };
  } catch {
    return null;
  }
}

export async function firstSort(o: { packets: string; ids: string[]; claudeBin: string; model: string; out: string; cap: number }) {
  const file = earlierOutput<SortFile>(o.out, { model: o.model, packetSet: packetSet(o.packets, o.ids), calls: 0, tokens: 0, costUSD: 0, labels: {}, errors: {} });
  const system = readFileSync(SORT_PROMPT_FILE, "utf8");
  let errorsInRow = 0;
  for (const id of o.ids) {
    if (file.labels[id]) continue;
    // Every call counts against the cap, also one that gave no label.
    if (file.calls >= o.cap || errorsInRow >= 2) {
      file.errors[id] = "not run";
      continue;
    }
    const packet = readFileSync(join(o.packets, id, "packet.txt"), "utf8");
    const { steps } = JSON.parse(readFileSync(join(o.packets, id, "packet.meta.json"), "utf8")) as { steps: string[] };
    file.calls++;
    writeFileSync(o.out, `${JSON.stringify(file, null, 2)}\n`);
    const reply = await callClaude({ claudeBin: o.claudeBin, model: o.model } as Parameters<typeof callClaude>[0], system, packet, 900_000);
    file.tokens += reply.tokens?.total ?? 0;
    file.costUSD += (reply.usageByModel as Record<string, { costUSD?: number }> | undefined)?.[o.model]?.costUSD ?? 0;
    errorsInRow = reply.error ? errorsInRow + 1 : 0;
    const label = !reply.error && onePass(o.model, reply) ? parse(maskEmails(reply.raw ?? ""), steps) : null;
    if (label) {
      file.labels[id] = label;
      delete file.errors[id];
    } else file.errors[id] = reply.error ?? (onePass(o.model, reply) ? "unparseable" : "extra_iteration");
    writeFileSync(o.out, `${JSON.stringify(file, null, 2)}\n`);
  }
  writeFileSync(o.out, `${JSON.stringify(file, null, 2)}\n`);
  return file;
}
