/**
 * Which skills a captured turn loaded. Pure: it reads the skill body parts of the Claude requests and the tool calls of
 * the turn's items. The text of a skill is not kept, only its hash when the whole text was seen.
 */

import { createHash } from "node:crypto";
import { SKILL_BODY_PREFIX } from "./l0-extract.js";
import { asRecord, str } from "./parse.js";
import type { TimelineItem, TimelineTool, ToolCallItem } from "./timeline.js";

export type SkillLoadHow = "body" | "skill_call" | "read";

export interface SkillLoad {
  /** The item of the call, or of the request that carried the body. Unique in its turn. */
  itemKey: string;
  callId: string | null;
  how: SkillLoadHow;
  name: string;
  /** The path of the SKILL.md as the tool saw it; null when only the name is known. */
  path: string | null;
  partial: boolean;
  /** The same turn also wrote this path. */
  edited: boolean;
  /** Of the loaded text, when the whole text is known. */
  sha256: string | null;
  ts: number;
}

/** A skill body in the new part of a Claude request. */
export interface SkillBodyPart {
  /** Place of the part in the request history: a request sent again has the same one. */
  at: string;
  seq: number;
  ts: number;
  text: string;
  /** The tool results that come before the part in the new part of the request. */
  resultIds: string[];
}

export const skillTextSha = (text: string): string => createHash("sha256").update(text).digest("hex");

type Found = Omit<SkillLoad, "edited">;

const SKILL_FILE = /(^|[\\/])SKILL\.md$/;
const isSkillFile = (p: string) => SKILL_FILE.test(p) && !/[*?]/.test(p);
const folderOf = (skillFile: string) => skillFile.split(/[\\/]/).at(-2) ?? "";
const calls = (items: TimelineItem[]) => items.filter((i): i is ToolCallItem => i.type === "tool_call");
const okCalls = (items: TimelineItem[], names: readonly string[]) => calls(items).filter((c) => c.status === "ok" && names.includes(c.name));

/** The text of a file view that numbers its lines, or null when a line has no number. */
function unnumbered(text: string, number: RegExp): string | null {
  const lines = text.split("\n");
  return lines.every((l) => number.test(l)) ? lines.map((l) => l.replace(number, "")).join("\n") : null;
}

/**
 * The hash of a printed or viewed SKILL.md, or null when the text does not start with its frontmatter line. Core keeps the
 * hash and not the text, so a hash with a warning or another line before the file could not be corrected later.
 */
const fileSha = (text: string) => (/^---\r?\n/.test(text) ? skillTextSha(text) : null);

// ── claude ───────────────────────────────────────────────────────────────────────────────────────

function claudeLoads(items: TimelineItem[], bodies: SkillBodyPart[]): Found[] {
  const out: Found[] = [];
  const linked = new Set<ToolCallItem>();
  const seen = new Set<string>();
  const perSeq = new Map<number, number>();
  const skillCalls = calls(items).filter((c) => c.name === "Skill");
  for (const part of bodies) {
    const key = `${part.at}:${skillTextSha(part.text)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const end = part.text.indexOf("\n");
    const dir = part.text.slice(SKILL_BODY_PREFIX.length, end < 0 ? undefined : end).trim().replace(/[\\/]+$/, "");
    if (!dir) continue;
    const rest = end < 0 ? "" : part.text.slice(end);
    // What the user typed after a slash command is added under the body and is not part of it.
    const args = rest.lastIndexOf("\n\nARGUMENTS: ");
    const path = `${dir}/SKILL.md`;
    const name = folderOf(path);
    // A plugin skill is called as `plugin:skill`; its folder is `skill`, and some are named `plugin-skill`.
    const sameName = (called: string) => called === name || called.split(":").at(-1) === name || called.replaceAll(":", "-") === name;
    const call = skillCalls.findLast((c) => !linked.has(c) && part.resultIds.includes(c.call_id) && sameName(str(asRecord(c.args).skill)));
    let itemKey = call?.id;
    if (call) linked.add(call);
    else {
      const n = perSeq.get(part.seq) ?? 0;
      perSeq.set(part.seq, n + 1);
      itemKey = `s${part.seq}.${n}`;
    }
    out.push({ itemKey: itemKey!, callId: call?.call_id ?? null, how: "body", name, path, partial: false, sha256: skillTextSha((args < 0 ? rest : rest.slice(0, args)).trim()), ts: part.ts });
  }
  for (const c of skillCalls) {
    const name = str(asRecord(c.args).skill);
    if (c.status === "ok" && name && !linked.has(c)) out.push({ itemKey: c.id, callId: c.call_id, how: "skill_call", name, path: null, partial: false, sha256: null, ts: c.ts });
  }
  for (const c of okCalls(items, ["Read"])) {
    const a = asRecord(c.args);
    const path = str(a.file_path);
    if (!isSkillFile(path) || !c.result?.trim()) continue;
    const partial = a.offset != null || a.limit != null;
    const text = partial ? null : unnumbered(c.result, /^\s*\d+(\t|→)/);
    out.push({ itemKey: c.id, callId: c.call_id, how: "read", name: folderOf(path), path, partial, sha256: text === null ? null : skillTextSha(text), ts: c.ts });
  }
  out.push(...shellLoads(items, ["Bash"], claudeOutputText, CLAUDE_CUT));
  return out;
}

// ── shell reads: the Codex shell and the Claude `Bash` tool ──────────────────────────────────────

const CODEX_SHELL = ["exec", "exec_command", "shell"];
const PRINT = "cat|sed|head|tail|nl|bat|less|Get-Content|type";
/**
 * A print program where a command starts: at the start of a line or of a `;` part, or where the JavaScript of the `exec`
 * tool opens a command string. A program name that is an argument of another command does not match.
 */
const PRINT_COMMAND = new RegExp(`(?:^\\s*(?:(?:do|then|else|sudo|time)\\s+)?|(?:\\bcmd\\s*:\\s*|-l?c\\s+|\\()\\s*["']?)[({\\s]*(${PRINT})\\s+(.*)$`);
const CODEX_CUT = /Warning: truncated output|tokens truncated|Total output lines/;
const CLAUDE_CUT = /^<persisted-output>|\[\d+ (characters|lines) truncated\]/;

/** The command of a shell call: the `cmd` or `command` of the arguments, or the JavaScript text of the `exec` tool. */
function commandText(args: unknown): string {
  if (typeof args === "string") return args.replace(/\\n/g, "\n").replace(/\\(["'])/g, "$1");
  const a = asRecord(args);
  const cmd = a.cmd ?? a.command;
  if (!Array.isArray(cmd)) return str(cmd);
  return /sh$/.test(str(cmd[0])) && /^-l?c$/.test(str(cmd[1])) ? str(cmd[2]) : cmd.map(str).join(" ");
}

/** The stages of each command of a shell text, redirects removed. */
const pipelines = (text: string) => text.split(/;|&&|\|\||\n|`/).map((p) => p.replace(/\d?>>?\s*(?:&\d|"[^"]*"|'[^']*'|[^\s|]+)/g, " ").split("|"));

/** The files that a `{a,b}` path names. */
function expandBraces(path: string): string[] {
  const m = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/.exec(path);
  return m ? m[2]!.split(",").flatMap((part) => expandBraces(`${m[1]}${part}${m[3]}`)) : [path];
}

/** The SKILL.md files that a command prints, and whether only a part of each. */
function printedSkillFiles(text: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const [first, ...rest] of pipelines(text)) {
    const m = PRINT_COMMAND.exec(first!);
    if (!m) continue;
    const [, program, args] = m as unknown as [string, string, string];
    // A quoted part can start a word (`"$dir"/SKILL.md`); a quote after a word closes the command string around it.
    const tokens = (args.match(/(?:"[^"]*"|'[^']*')+[^\s'"]*|[^\s'"]+/g) ?? []).map((t) => t.replace(/["']/g, ""));
    // `sed` prints a file only with -n; with -i it writes it.
    if (program === "sed" && (!tokens.some((t) => /^-[a-z]*n/.test(t)) || tokens.some((t) => t.startsWith("-i")))) continue;
    // Output that goes on to a search or a count does not reach the model; `cut` only shortens its lines.
    const next = rest.map((s) => s.trim().split(/\s+/)[0]!);
    if (next.some((p) => !/^(cat|cut|sed|head|tail|nl|bat|less)$/.test(p))) continue;
    const partial = /^(sed|head|tail)$/.test(program) || next.some((p) => /^(cut|sed|head|tail)$/.test(p)) || tokens.some((t) => /^(-TotalCount|-Head|-Tail|-First|-r$|--line-range)/i.test(t));
    for (const path of tokens.flatMap(expandBraces).map((p) => p.replace(/[)\]}]+$/, ""))) {
      if (isSkillFile(path)) out.set(path, (out.get(path) ?? true) && partial);
    }
  }
  return out;
}

/** What a shell call printed, without the header that Codex puts before it. */
function codexOutputText(result: string): string {
  const at = result.indexOf("Output:\n");
  let body = result;
  if (at >= 0 && /^(Script completed|Chunk ID|Wall time|Exit code)/.test(result)) {
    body = result.slice(at + "Output:\n".length);
    // The `exec` tool gives its header and its output as two parts, joined with a line break.
    if (result.startsWith("Script completed")) body = body.replace(/^\n/, "");
  }
  try {
    const output = asRecord(JSON.parse(body)).output;
    return typeof output === "string" ? output : body;
  } catch {
    return body;
  }
}

/**
 * What a Claude `Bash` call printed. The tool can add a line about the working folder and has its own words for an empty
 * output. It takes the white space off both ends of an output, so only the line break that ends a file is put back:
 * a file that ends otherwise matches nothing, or a stored text that differs from it in that white space only.
 */
function claudeOutputText(result: string): string {
  const printed = result.replace(/(^|\n)Shell cwd was reset to [^\n]*$/, "");
  if (printed === "" || printed === "(Bash completed with no output)") return "";
  return printed.endsWith("\n") ? printed : `${printed}\n`;
}

/** True when the call ran nothing but one `cat` of one file, so its output is that file. */
function isWholeFile(args: unknown): boolean {
  let command: string | undefined = commandText(args);
  if (typeof args === "string") {
    command = /^\s*text\(\(?await tools\.exec_command\(\{\s*"?cmd"?\s*:\s*(["'])(.*?)\1[^{}]*\}\)\)?(?:\.output)?\)\s*;?\s*$/s.exec(command)?.[2];
  }
  return /^\s*cat\s+("[^"]*"|'[^']*'|[^\s;|&<>'"]+)\s*$/.test(command ?? "");
}

/** The loads of the shell calls that print a SKILL.md. `printedText` takes off what the tool adds to the output. */
function shellLoads(items: TimelineItem[], tools: readonly string[], printedText: (result: string) => string, cut: RegExp): Found[] {
  const out: Found[] = [];
  for (const c of okCalls(items, tools)) {
    const output = printedText(c.result ?? "");
    if (!output.trim()) continue;
    const truncated = cut.test(c.result ?? "");
    const errors = output.split("\n").filter((l) => /No such file or directory|Permission denied/.test(l));
    const read = [...printedSkillFiles(commandText(c.args))].filter(([path]) => !errors.some((l) => l.includes(path.replace(/^~/, ""))));
    read.forEach(([path, partial], i) => {
      const whole = !partial && !truncated && read.length === 1 && isWholeFile(c.args);
      // One call that prints two skills is two loads; the key stays unique in the turn.
      out.push({ itemKey: i === 0 ? c.id : `${c.id}#${i + 1}`, callId: c.call_id, how: "read", name: folderOf(path), path, partial: partial || truncated, sha256: whole ? fileSha(output) : null, ts: c.ts });
    });
  }
  return out;
}

// ── agy ──────────────────────────────────────────────────────────────────────────────────────────

function agyLoads(items: TimelineItem[]): Found[] {
  const out: Found[] = [];
  for (const c of okCalls(items, ["read_file"])) {
    const path = str(asRecord(c.args).Path);
    if (!isSkillFile(path) || !c.result?.trim()) continue;
    const [header, ...lines] = c.result.split("\n");
    const range = /^Showing lines (\d+)-(\d+) of (\d+)/.exec(header!);
    const partial = !!range && (range[1] !== "1" || range[2] !== range[3]);
    // The view shows no final line break; a file without one gives a hash that matches nothing.
    const text = partial || !range ? null : unnumbered(lines.join("\n"), /^\d+: /);
    out.push({ itemKey: c.id, callId: c.call_id, how: "read", name: folderOf(path), path, partial, sha256: text === null ? null : fileSha(`${text}\n`), ts: c.ts });
  }
  return out;
}

// ── writes of the same turn ──────────────────────────────────────────────────────────────────────

/** The SKILL.md paths that a shell command or a patch writes. */
function shellWrites(text: string): string[] {
  const patterns = [
    /\*\*\* (?:Add File|Update File|Delete File|Move to): (.*?SKILL\.md)/g,
    />>?\s*["']?([^\s"'|;&<>()]*SKILL\.md)/g,
    /\bsed\s+(?:[^;|&\n]*\s)?-i[^;|&\n]*?([^\s"'|;&<>()]*SKILL\.md)/g,
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m[1]!));
}

/** The SKILL.md paths that the turn wrote. */
function writtenSkillFiles(tool: TimelineTool, items: TimelineItem[]): string[] {
  if (tool === "agy") return [];
  const done = calls(items).filter((c) => c.status !== "failed");
  const shells = tool === "claude" ? ["Bash"] : ["apply_patch", ...CODEX_SHELL];
  const fileTools = tool === "claude" ? done.filter((c) => /^(Edit|Write|MultiEdit)$/.test(c.name)) : [];
  return [
    ...fileTools.map((c) => str(asRecord(c.args).file_path)).filter(isSkillFile),
    ...done.filter((c) => shells.includes(c.name)).flatMap((c) => shellWrites(commandText(c.args))),
  ];
}

/** True when two paths name one file; one of them can be relative to the folder of the call. */
function sameFile(a: string, b: string): boolean {
  const [x, y] = [a, b].map((p) => p.replace(/^(~|\.)\//, "")) as [string, string];
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** `detectSkillLoads` for the timeline writer, which stores the items also when the loads cannot be found. */
export function findSkillLoads(tool: TimelineTool, items: TimelineItem[], bodies?: SkillBodyPart[]): { loads: SkillLoad[]; loadError?: string } {
  try {
    return { loads: detectSkillLoads(tool, items, bodies) };
  } catch (e) {
    return { loads: [], loadError: (e as Error).name };
  }
}

export function detectSkillLoads(tool: TimelineTool, items: TimelineItem[], bodies: SkillBodyPart[] = []): SkillLoad[] {
  const found = tool === "claude" ? claudeLoads(items, bodies) : tool === "codex" ? shellLoads(items, CODEX_SHELL, codexOutputText, CODEX_CUT) : agyLoads(items);
  if (found.length === 0) return [];
  const written = writtenSkillFiles(tool, items);
  return found.map((f) => ({ ...f, edited: f.path !== null && written.some((w) => sameFile(w, f.path!)) }));
}
