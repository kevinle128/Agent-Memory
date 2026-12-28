import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import { buildInventory } from "./inventory.js";
import { buildPackets, type PacketMeta } from "./packet.js";

const made: string[] = [];
afterEach(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

export const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-judge-test-"));
  made.push(dir);
  return dir;
};

export const examples = fileURLToPath(new URL("./examples/", import.meta.url));

/** The packets of the invented examples, and the row id of each example by its session name. */
export function exampleCases() {
  const data = join(examples, "sessions");
  const tasks = join(examples, "tasks");
  const { rows } = buildInventory(data, tasks);
  const out = temp();
  buildPackets({ data, tasks, rows, out });
  const ids = Object.fromEntries(rows.map((r) => [r.session.replace(".jsonl", ""), r.id])) as Record<"abandoned" | "completed" | "not-applied" | "task-cut", string>;
  const meta = (id: string) => JSON.parse(readFileSync(join(out, id, "packet.meta.json"), "utf8")) as PacketMeta;
  return { out, ids, meta, rows };
}
