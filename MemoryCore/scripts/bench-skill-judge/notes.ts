/**
 * Notes for the cases of the review page, written by one model from the packet only: never from an answer of a key model.
 * Code drops a statement that names an item the packet does not hold, or that uses a verdict word.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonObject } from "../../src/skill-suggestions/model.js";
import { maskEmails } from "./mask.js";
import { seededOrder } from "./own.js";
import { earlierOutput, packetSet } from "./packet.js";
import { callClaude, onePass } from "./run.js";

export const NOTES_PROMPT_FILE = new URL("./notes-prompt.md", import.meta.url);

const AGREED_ON_PAGE = 10;
export const VERDICT_WORDS = /completed|abandoned|not_applied|thành công|thất bại|bỏ dở|không áp dụng|không làm theo|làm đúng|hoàn thành/iu;

export interface Notes {
  task: string;
  skill: string;
  happened: { text: string; items: string[] }[];
}

interface NotesFile {
  model: string;
  packetSet: string;
  calls: number;
  tokens: number;
  costUSD: number;
  notes: Record<string, Notes>;
  errors: Record<string, string>;
  dropped: { unknownItem: number; verdictWord: number };
}

/** The cases of the page: each case on which the key runs differ, then agreed cases chosen by the seed. */
export function pageCases(compare: { cases: Record<string, { agreed: boolean }> }, seed: number) {
  const ids = Object.keys(compare.cases).sort();
  return {
    differing: ids.filter((id) => !compare.cases[id]!.agreed),
    agreed: seededOrder(ids.filter((id) => compare.cases[id]!.agreed), seed).slice(0, AGREED_ON_PAGE),
  };
}

function parse(raw: string, lines: Record<string, string>, dropped: NotesFile["dropped"]): Notes | null {
  try {
    const { task, skill, happened } = jsonObject(raw);
    if (typeof task !== "string" || typeof skill !== "string" || !Array.isArray(happened)) return null;
    const clean = (text: string) => {
      if (!VERDICT_WORDS.test(text)) return text;
      dropped.verdictWord++;
      return "";
    };
    const kept = (happened as { text?: unknown; items?: unknown }[]).flatMap(({ text, items }) => {
      if (typeof text !== "string" || !Array.isArray(items) || !items.length) return [];
      if (!items.every((i) => typeof i === "string" && i in lines)) {
        dropped.unknownItem++;
        return [];
      }
      return clean(text) ? [{ text, items: items as string[] }] : [];
    });
    return { task: clean(task), skill: clean(skill), happened: kept };
  } catch {
    return null;
  }
}

export async function writeNotes(o: { packets: string; ids: string[]; claudeBin: string; model: string; out: string; cap: number }) {
  const file = earlierOutput<NotesFile>(o.out, { model: o.model, packetSet: packetSet(o.packets, o.ids), calls: 0, tokens: 0, costUSD: 0, notes: {}, errors: {}, dropped: { unknownItem: 0, verdictWord: 0 } });
  const save = () => writeFileSync(o.out, `${JSON.stringify(file, null, 2)}\n`);
  const system = readFileSync(NOTES_PROMPT_FILE, "utf8");
  let errorsInRow = 0;
  for (const id of o.ids) {
    if (file.notes[id]) continue;
    if (file.calls >= o.cap || errorsInRow >= 2) {
      file.errors[id] = "not run";
      continue;
    }
    const packet = readFileSync(join(o.packets, id, "packet.txt"), "utf8");
    const { lines } = JSON.parse(readFileSync(join(o.packets, id, "packet.meta.json"), "utf8")) as { lines: Record<string, string> };
    file.calls++;
    save();
    const reply = await callClaude({ claudeBin: o.claudeBin, model: o.model } as Parameters<typeof callClaude>[0], system, packet, 900_000);
    file.tokens += reply.tokens?.total ?? 0;
    file.costUSD += (reply.usageByModel as Record<string, { costUSD?: number }> | undefined)?.[o.model]?.costUSD ?? 0;
    errorsInRow = reply.error ? errorsInRow + 1 : 0;
    const notes = !reply.error && onePass(o.model, reply) ? parse(maskEmails(reply.raw ?? ""), lines, file.dropped) : null;
    if (notes) {
      file.notes[id] = notes;
      delete file.errors[id];
    } else file.errors[id] = reply.error ?? (onePass(o.model, reply) ? "unparseable" : "extra_iteration");
    save();
  }
  save();
  return file;
}
