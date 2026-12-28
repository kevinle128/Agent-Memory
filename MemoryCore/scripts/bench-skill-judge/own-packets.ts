/** The packets of own windows: the whole window is the task, and the row is the use that the window was made for. */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { historyLines } from "../../src/skill-suggestions/split.js";
import type { SessionItem } from "../../src/skill-suggestions/worker.js";
import { buildInventory, SafeError, type Candidate } from "./inventory.js";
import { buildPackets } from "./packet.js";

export type OwnRow = Candidate & { window: string };

export function buildOwnPackets(options: { own: string; ids: string[]; out: string }): OwnRow[] {
  const data = join(options.own, "windows");
  const tasks = join(options.own, "tasks");
  rmSync(tasks, { recursive: true, force: true });
  mkdirSync(tasks, { recursive: true });
  for (const id of options.ids) {
    const items = readFileSync(join(data, `${id}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SessionItem);
    const count = historyLines(items.map((i) => ({ ...i, call: "", key: i.id }))).length;
    const lines = Array.from({ length: count }, (_, i) => `t${i + 1}`);
    writeFileSync(join(tasks, `${id}.tasks.json`), JSON.stringify({ items: count, tasks: [{ status: "done", items: lines, skill_events: [] }] }));
  }
  const inventory = buildInventory(data, tasks).rows;
  const rows = options.ids.map((id) => {
    const { skill } = JSON.parse(readFileSync(join(data, `${id}.meta.json`), "utf8")) as { skill: { item: string } };
    const row = inventory.find((r) => r.session === `${id}.jsonl` && r.item === skill.item);
    if (!row) throw new SafeError(`the window ${id} does not give the use that it was made for`);
    return { ...row, window: id };
  });
  buildPackets({ data, tasks, rows, out: options.out });
  return rows;
}
