/** The packets of the benchmark as files: one folder for each row and the manifest of the set. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NoLoadLine, packet, type PacketMeta } from "../../src/skill-judge/packet.js";
import { buildInventory, SafeError, type Candidate } from "./inventory.js";

export { cut, SKILL_LIMIT, splitSteps, type PacketMeta } from "../../src/skill-judge/packet.js";

export const PROMPT_FILE = new URL("./prompt.md", import.meta.url);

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
    let made: ReturnType<typeof packet>;
    try {
      made = packet({ skill: row.skill, text: use.text, items: use.items, load: row.item, outside });
    } catch (e) {
      // The command line prints the message of a `SafeError` only.
      if (e instanceof NoLoadLine) throw new SafeError(e.message);
      throw e;
    }
    const text = made.text;
    const meta: PacketMeta = { id: row.id, ...made.meta };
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
