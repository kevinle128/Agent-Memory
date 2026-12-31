/** Copies recorded model calls into a folder of text files, so that another model can be tested on the same input. */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { SKILL_BODY_PREFIX } from "../src/device-capture/l0-extract.js";
import type { PacketMeta } from "../src/skill-judge/packet.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export interface ExportOptions {
  file: string;
  stage: string;
  from: string;
  to: string;
  limit: number;
  out: string;
}

/** A refusal whose message holds no text of a record, so it can be shown. */
class Refused extends Error {}

function dayStart(option: string, day: string): number {
  const at = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== day) throw new Refused(`${option} is a day as YYYY-MM-DD`);
  return at;
}

/** The folder that `out` really names, refused when a Git repository or other files are there. */
function emptyFolderOutsideGit(out: string): string {
  let there = resolve(out);
  const rest: string[] = [];
  for (; !existsSync(there); there = dirname(there)) rest.unshift(basename(there));
  // The links are resolved first: a link can lead into a repository.
  const real = join(realpathSync(there), ...rest);
  for (let folder = real; ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) throw new Refused("--out is inside a Git repository");
    if (folder === dirname(folder)) break;
  }
  if (existsSync(real) && readdirSync(real).length) throw new Refused("--out is not empty");
  return real;
}

const ITEM_TYPES: Record<string, string> = { USER: "user_message", ASSISTANT: "assistant_message", THINKING: "reasoning" };
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const toJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The reports and briefs under a history row, one block after the other. A block has many lines, and a line of it can look
 * like a row or a heading; the packet leaves no tag of a block in it.
 */
const LONG_TEXT = /^(\[(t\d+)\] .*)(?:\n<(full_text|file_text) of="\2">\n[\s\S]*?\n<\/\3>)+$/gm;

/** What the judge knows about a packet, read from its stored text. A line id stands for its own item. */
function packetMeta(id: string, packet: string): PacketMeta {
  // A history row is one line, so without the long texts the last heading is the real one, whatever the skill text holds.
  const rows = packet.replace(LONG_TEXT, "$1");
  const history = rows.lastIndexOf("\n<history>\n");
  if (history < 0) throw new Refused(`record ${id}: the packet has no history part`);
  const meta: PacketMeta = { id, lines: {}, items: {}, bodies: [], steps: [], masked: packet.split("[redacted]").length - 1 };
  for (const line of rows.slice(0, history).split("\n")) {
    const step = `S${meta.steps.length + 1}`;
    if (line.startsWith(`[${step}] `)) meta.steps.push(step);
  }
  for (const [, line, role, text] of rows.slice(history).matchAll(/^\[(t\d+)\] ([A-Z ]+): (.*)$/gm)) {
    meta.lines[line!] = line!;
    meta.items[line!] = ITEM_TYPES[role!] ?? "tool_call";
    if (role === "USER" && text!.trimStart().startsWith(SKILL_BODY_PREFIX)) meta.bodies.push(line!);
  }
  return meta;
}

export function exportModelCalls({ file, stage, from, to, limit, out }: ExportOptions): { records: number; systems: number; folder: string } {
  const first = dayStart("--from", from);
  const end = dayStart("--to", to) + 24 * 60 * 60 * 1000;
  if (first >= end) throw new Refused("--from is after --to");
  if (!Number.isInteger(limit) || limit < 1) throw new Refused("--limit is a whole number above 0");
  if (!existsSync(file)) throw new Refused(`no file ${file}`);
  const target = emptyFolderOutsideGit(out);
  // Read only: Core writes this file at the same time.
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare(`SELECT c.id, c.stage, c.model, c.created_at_ms AS createdAtMs, c.duration_ms AS durationMs,
      c.max_output_tokens AS maxOutputTokens, c.thinking, c.tokens_in AS tokensIn, c.tokens_out AS tokensOut, c.tokens_thinking AS tokensThinking,
      t.text AS system, c.prompt, c.answer
    FROM model_calls c JOIN model_call_texts t ON t.sha256 = c.system_sha
    WHERE c.stage = ? AND c.created_at_ms >= ? AND c.created_at_ms < ? ORDER BY c.created_at_ms DESC, c.rowid DESC LIMIT ?`).all(stage, first, end, limit);
  db.close();
  // All texts are read before the first write, so that a damaged record leaves no part of a copy.
  const packets: Record<string, string> = {};
  const folders = rows.map(({ system, prompt, answer, ...record }) => {
    const id = String(record.id);
    const packet = gunzipSync(prompt as Uint8Array);
    const files: Record<string, string | Buffer> = {
      "system.txt": String(system), "packet.txt": packet, "answer.txt": gunzipSync(answer as Uint8Array), "record.json": toJson(record),
    };
    if (stage === "skill_judge") {
      files["packet.meta.json"] = toJson(packetMeta(id, packet.toString("utf8")));
      packets[id] = sha256(packet);
    }
    return { id, files };
  });
  // Only the owner can read the copy: folders get 0700 and files 0600.
  const umask = process.umask(0o077);
  try {
    mkdirSync(target, { recursive: true });
    chmodSync(target, 0o700);
    for (const { id, files } of folders) {
      mkdirSync(join(target, id));
      for (const [name, data] of Object.entries(files)) writeFileSync(join(target, id, name), data);
    }
    if (stage === "skill_judge" && rows.length) {
      // The form that the bench reads; the prompt is the system text of the newest record.
      writeFileSync(join(target, "manifest.json"), toJson({ prompt: sha256(String(rows[0]!.system)), caseSet: sha256(JSON.stringify(packets)), packets }));
    }
  } finally {
    process.umask(umask);
  }
  return { records: rows.length, systems: new Set(rows.map((row) => row.system)).size, folder: target };
}

const USAGE = "use: node --import tsx scripts/export-model-calls.ts <file> --stage <name> --from <day> --to <day> --limit <n> --out <folder>";

function main(): void {
  try {
    const text = { type: "string" } as const;
    const { values: { stage, from, to, limit, out }, positionals: [file, more] } = parseArgs({ allowPositionals: true, options: { stage: text, from: text, to: text, limit: text, out: text } });
    if (!file || more || !stage || !from || !to || !limit || !out) throw new Refused(USAGE);
    const done = exportModelCalls({ file, stage, from, to, limit: Number(limit), out });
    console.log(`records: ${done.records}\nsystem texts: ${done.systems}\nfolder: ${done.folder}`);
  } catch (e) {
    // Another message can hold a piece of a record, so only a code is shown for it.
    const { code, errstr, name } = e as { code?: string; errstr?: string; name?: string };
    console.error(e instanceof Refused ? e.message : code?.startsWith("ERR_PARSE_ARGS") ? USAGE : `export failed (${errstr ?? code ?? name})`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
