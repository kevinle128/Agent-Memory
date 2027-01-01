/**
 * Which skills a captured turn loaded. Pure: it reads the skill body parts of the Claude requests and the tool calls of
 * the turn's items. The text of a skill is not kept, only its hash when the whole text was seen.
 */

import { createHash } from "node:crypto";
import { SKILL_BODY_PREFIX } from "./l0-extract.js";
import { asArray, asRecord, str } from "./parse.js";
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

/** The skill body parts in the new part of a Claude request: what follows its last assistant message. */
export function skillBodyParts(messages: unknown[]): Omit<SkillBodyPart, "seq" | "ts">[] {
  const from = messages.findLastIndex((m) => asRecord(m).role === "assistant") + 1;
  const parts: Omit<SkillBodyPart, "seq" | "ts">[] = [];
  const resultIds: string[] = [];
  messages.slice(from).forEach((m, i) => {
    if (asRecord(m).role !== "user") return;
    asArray(asRecord(m).content).map(asRecord).forEach((b, k) => {
      if (b.type === "tool_result") resultIds.push(str(b.tool_use_id));
      const text = b.type === "text" ? str(b.text).trimStart() : "";
      if (text.startsWith(SKILL_BODY_PREFIX)) parts.push({ at: `${from + i}.${k}`, text, resultIds: [...resultIds] });
    });
  });
  return parts;
}

/** The text of a skill in its body part: what is under the first line, without what the user typed after a slash command. */
export function skillBodyText(part: string): string {
  const end = part.indexOf("\n");
  const rest = end < 0 ? "" : part.slice(end);
  // What the user typed after a slash command is added under the body and is not part of it.
  const args = rest.lastIndexOf("\n\nARGUMENTS: ");
  return (args < 0 ? rest : rest.slice(0, args)).trim();
}

type Found = Omit<SkillLoad, "edited">;

/** True when `called` names the skill of `folder`. A plugin skill is called as `plugin:skill`; its folder is `skill`, and some are named `plugin-skill`. */
const sameName = (called: string, folder: string) => called === folder || called.split(":").at(-1) === folder || called.replaceAll(":", "-") === folder;

const SKILL_FILE = /(^|[\\/])SKILL\.md$/;
const isSkillFile = (p: string) => SKILL_FILE.test(p) && !/[*?]/.test(p);
const folderOf = (skillFile: string) => skillFile.split(/[\\/]+/).at(-2) ?? "";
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
    const path = `${dir}/SKILL.md`;
    const name = folderOf(path);
    const call = skillCalls.findLast((c) => !linked.has(c) && part.resultIds.includes(c.call_id) && sameName(str(asRecord(c.args).skill), name));
    let itemKey = call?.id;
    if (call) linked.add(call);
    else {
      const n = perSeq.get(part.seq) ?? 0;
      perSeq.set(part.seq, n + 1);
      itemKey = `s${part.seq}.${n}`;
    }
    out.push({ itemKey: itemKey!, callId: call?.call_id ?? null, how: "body", name, path, partial: false, sha256: skillTextSha(skillBodyText(part.text)), ts: part.ts });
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
  out.push(...shellLoads(items, ["Bash"], claudeOutputText, CLAUDE_CUT, isClaudeWorkRead));
  return out;
}

// ── shell reads: the Codex shell and the Claude `Bash` tool ──────────────────────────────────────

const CODEX_SHELL = ["exec", "exec_command", "shell"];
const PRINT = "cat|sed|head|tail|nl|bat|less|Get-Content|type";
/**
 * Where a command starts: at the start of a line or of a `;` part, or where the JavaScript of the `exec` tool opens a
 * command string. Each run of spaces and brackets has one reading only, and only the first `(` of a run starts a search.
 * The `(?!\s)` after a run of spaces in the patterns that use this serves the same purpose.
 */
const COMMAND_START = `(?:^(?:\\s*(?:do|then|else|sudo|time)\\s)?|(?:\\bcmd\\s*:|-l?c\\s)(?:\\s*["'])?|\\((?<!\\([({\\s]*?\\()(?:(?:[({\\s]*\\()?\\s*["'])?)[({\\s]*`;
/** A print program where a command starts. A program name that is an argument of another command does not match. */
const PRINT_COMMAND = new RegExp(`${COMMAND_START}(${PRINT})\\s+(?!\\s)(.*)$`);
/** `name=value` of a shell, or `$name = value` of PowerShell, where a command starts. */
const ASSIGNMENT = new RegExp(`${COMMAND_START}(?:\\$(\\w+)\\s*=\\s*(?!\\s)|(\\w+)=)(.*)$`);
const CODEX_CUT = /Warning: truncated output|tokens truncated|Total output lines/;
const CLAUDE_CUT = /^<persisted-output>|\[\d+ (characters|lines) truncated\]/;

const JS_STRING = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
/** The `cmd` string of the JavaScript text of the `exec` tool, as it is written there. */
const CMD_STRING = new RegExp(String.raw`\bcmd\s*:\s*(${JS_STRING})`, "g");
/** One level of the JavaScript escapes is taken off in one pass, so `\\` of a Windows path is one `\` and no escape. */
const unescaped = (text: string) => text.replace(/\\(\\|n|["'])/g, (_, c: string) => (c === "n" ? "\n" : c));

/** The command of a shell call: the `cmd` or `command` of the arguments, or the JavaScript text of the `exec` tool. */
function commandText(args: unknown): string {
  if (typeof args === "string") {
    // The command ends where its string ends: a quote of the command and the quote that closes the string are two.
    return unescaped(args.replace(CMD_STRING, "$&\n"));
  }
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

/** The most lines that a Claude `Bash` call can print of a skill and still not load it. */
const SHORT_READ = 60;

/** The words of a command: a quoted part can start a word (`"$dir"/SKILL.md`); a quote after a word closes the command string around it. */
const words = (text: string) => (text.match(/(?:"[^"]*"|'[^']*')+[^\s'"]*|[^\s'"]+/g) ?? []).map((t) => t.replace(/["']/g, ""));

/** The number of lines that one stage of a pipeline lets through, or null when the command does not fix it. */
function lineLimit(program: string, args: string[]): number | null {
  const tokens = args.map((a) => a.replace(/[)\]}]+$/, ""));
  if (program === "head" || program === "tail") {
    const at = tokens.findIndex((t) => /^[-+]/.test(t) && !/^-[qv]$/.test(t));
    if (at < 0) return 10;
    // `-n 20`, `-n20` or `-20`
    const count = tokens[at] === "-n" ? /^\d+$/.exec(tokens[at + 1] ?? "")?.[0] : /^-n?(\d+)$/.exec(tokens[at]!)?.[1];
    return count === undefined ? null : Number(count);
  }
  if (program !== "sed" || !tokens.some((t) => /^-[a-z]*n/.test(t))) return null;
  const ranges = tokens.map((t) => /^(\d+)(?:,(\d+))?p$/.exec(t)).filter((m) => m !== null);
  const [range] = ranges;
  if (!range || ranges.length > 1) return null;
  return range[2] === undefined ? 1 : Math.max(Number(range[2]) - Number(range[1]) + 1, 1);
}

interface Printed {
  partial: boolean;
  /** The lines that the command prints of the file, all its prints added; null when a print has no fixed count. */
  lines: number | null;
}

/** The start of a `for` loop with a written list. */
const FOR_IN = new RegExp(`${COMMAND_START}for\\s+(\\w+)\\s+in\\s+(?!\\s)(.*)$`);
/** The start of another loop: it has no written list, and its `done` must not end the loop around it. */
const OTHER_LOOP = new RegExp(`${COMMAND_START}(?:for|while|until)\\b`);
/** A word that is only a variable: `$f` or `${f}`, with the brackets that close around it. */
const VARIABLE = /^\$(?:(\w+)|\{(\w+)\})[)\]}]*$/;

/** The words that the command text gives to a variable. What a command gives is not written there. */
const writtenWords = (text: string) => (text.includes("$(") ? [] : words(text));

/** One more print of a file: partial only when every print is, and the lines of all prints added. */
const printedAgain = (before: Printed | undefined, { partial, lines }: Printed): Printed => ({
  partial: (before?.partial ?? true) && partial,
  lines: before?.lines === null || lines === null ? null : (before?.lines ?? 0) + lines,
});

/** The files that a command prints, of those that `isFile` takes. */
function printedFiles(text: string, isFile: (path: string) => boolean): Map<string, Printed> {
  // The prints of one written word, or of one value of a variable. They are added up first, and the paths read once.
  const sources = new Map<string | string[], Printed>();
  // The written paths that each variable holds at the present command: the list of its loop, or the value it got last.
  const held = new Map<string, string[]>();
  // The variables of the loops around the present command, the innermost last.
  const loops: string[] = [];
  for (const [first, ...rest] of pipelines(text)) {
    const opened = FOR_IN.exec(first!);
    const assigned = ASSIGNMENT.exec(first!);
    if (opened) {
      loops.push(opened[1]!);
      held.set(opened[1]!, writtenWords(opened[2]!));
    } else if (OTHER_LOOP.test(first!)) loops.push("");
    // After its loop the variable holds what the last pass gave it: that is not followed.
    else if (/^\s*done\b/.test(first!)) held.delete(loops.pop()!);
    else if (assigned) held.set(assigned[1] ?? assigned[2]!, writtenWords(assigned[3]!).slice(0, 1));
    const m = PRINT_COMMAND.exec(first!);
    if (!m) continue;
    const [, program, args] = m as unknown as [string, string, string];
    const tokens = words(args);
    // `sed` prints a file only with -n; with -i it writes it.
    if (program === "sed" && (!tokens.some((t) => /^-[a-z]*n/.test(t)) || tokens.some((t) => t.startsWith("-i")))) continue;
    // Output that goes on to a search or a count does not reach the model; `cut` only shortens its lines.
    const next = rest.map((s) => s.trim().split(/\s+/)[0]!);
    if (next.some((p) => !/^(cat|cut|sed|head|tail|nl|bat|less)$/.test(p))) continue;
    const partial = /^(sed|head|tail)$/.test(program) || next.some((p) => /^(cut|sed|head|tail)$/.test(p)) || tokens.some((t) => /^(-TotalCount|-Head|-Tail|-First|-r$|--line-range)/i.test(t));
    const limits = [lineLimit(program, tokens), ...rest.map((s) => lineLimit(s.trim().split(/\s+/)[0]!, words(s).slice(1)))].filter((n) => n !== null);
    const lines = limits.length > 0 ? Math.min(...limits) : null;
    // A variable stands for each written path that it holds.
    for (const t of tokens) {
      const variable = VARIABLE.exec(t);
      const name = variable?.[1] ?? variable?.[2];
      const source = (name && held.get(name)) || t;
      sources.set(source, printedAgain(sources.get(source), { partial, lines }));
    }
  }
  // The sources are in the order of their first print, so the paths are too.
  const out = new Map<string, Printed>();
  for (const [source, printed] of sources) {
    for (const path of [source].flat().flatMap(expandBraces).map((p) => p.replace(/[)\]}]+$/, ""))) {
      if (isFile(path)) out.set(path, printedAgain(out.get(path), printed));
    }
  }
  return out;
}

/**
 * True when a path, as the command writes it, is in a `skills/` folder below the working folder: the source of a skill.
 * A variable of a loop counts when every item of its written list is in such a folder. `answers` keeps that for each
 * variable name of one command.
 */
function inSourceFolder(path: string, command: string, answers: Map<string, boolean>): boolean {
  if (/^(\.\/)?skills\//.test(path)) return true;
  const name = /^\$\{?(\w+)\}?\//.exec(path)?.[1];
  if (!name) return false;
  let answer = answers.get(name);
  if (answer === undefined) {
    const list = new RegExp(`\\bfor\\s+${name}\\s+in\\s+([^;\\n]+)`).exec(command)?.[1];
    answers.set(name, (answer = !!list && words(list).every((item) => /^(\.\/)?skills\//.test(item))));
  }
  return answer;
}

/**
 * A Claude `Bash` read of a short part, or of a skill in its source folder, is not a load: such reads are mostly work on
 * the skill. Every case that these two signs do not decide stays a load.
 */
const isClaudeWorkRead = (path: string, lines: number | null, command: string, answers: Map<string, boolean>) =>
  (lines !== null && lines <= SHORT_READ) || inSourceFolder(path, command, answers);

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
  const printed = result.replace(/(^|\n)Shell cwd was reset to [^\n]*\n?$/, "");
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

// ── the own text of one skill in a shell output ──────────────────────────────────────────────────

/** `nl` and `cat -n` number the lines; the numbers are not part of the file. */
const withoutLineNumbers = (output: string) => output.replace(/^ *\d+\t/gm, "");

/** The value of a front matter `name:` line, without its quotes. */
const nameValue = (written: string) => written.trim().replace(/^(["'])(.*)\1$/, "$2").trim();

interface FrontMatter {
  /** The line of its opening `---`, and the column there: the last line of the file before can stand in front of it. */
  line: number;
  column: number;
  name: string;
  /** The line of its closing `---`. */
  close: number;
  /** The line directly below its opening `---` is a key line, as the first line of a skill file's front matter is. */
  keyed: boolean;
  /** It has a `description:` line, as the front matter of a skill file has. */
  described: boolean;
  /** A line of it stands inside a code block, as an example does. */
  fenced: boolean;
}

function frontMatters(lines: readonly string[]): FrontMatter[] {
  const found: FrontMatter[] = [];
  let open: (Omit<FrontMatter, "name" | "close"> & { name?: string }) | undefined;
  let fenced = false;
  lines.forEach((raw, line) => {
    const text = raw.trimEnd();
    if (/^\s*(```|~~~)/.test(text)) fenced = !fenced;
    // The `---` that closes one can open the next: a rule and a `name:` line in a skill look like a front matter.
    if (text === "---" && open?.name !== undefined) found.push({ ...open, name: open.name, close: line });
    if (text.endsWith("---")) {
      const keyed = /^[A-Za-z_][\w-]*[ \t]*:/.test(lines[line + 1] ?? "");
      open = { line, column: text.length - 3, keyed, described: false, fenced };
    }
    else if (open) {
      // The block can also start below the opening `---`.
      open.fenced ||= fenced;
      if (/^description[ \t]*:/.test(text)) open.described = true;
      const value = open.name === undefined ? /^name[ \t]*:(.*)$/.exec(text)?.[1] : undefined;
      if (value !== undefined) open.name = nameValue(value);
    }
  });
  return found;
}

const CUT_MARK = /…\s*\d+ tokens truncated\s*…|\[\d+ (?:characters|lines) truncated\]/;
/** What a shell or a print program writes when it printed no file. */
const READ_ERROR = /^[^\s:]+:.*(?:not found|no such file or directory|permission denied|is a directory|no matches found)\b/i;

/**
 * The text of one skill in the output of a shell call, not trimmed, or "". It takes off itself the header that the tool
 * adds and the line numbers. `names` holds the names of all loads of the same call, the load among them. When several
 * skills were read and the part of this one is not clear, it gives "" and does not guess.
 *
 * The text ends where another skill file starts: a front matter with the name of another load, or one with another
 * name and a description that is outside a code block, has a key line directly below its opening `---`, and opens
 * below the front matter of this skill. A command can print a skill that gives no load, and the output alone shows it.
 * `toNextFile` off leaves out the second kind: the hash of a file must not depend on what the file shows.
 *
 * shortcut: a complete example front matter outside a code block ends the text, and what follows it is lost.
 * shortcut: after a code block that is not closed, the start of another skill file is not seen.
 * shortcut: the output of a later command stays behind the last skill, unless it prints a skill.
 * shortcut: when the text of one skill is lost and another skill shows an example with its name, the example is taken for it.
 */
export function ownSkillText(tool: string, result: string, load: Pick<SkillLoad, "name">, names: readonly string[], toNextFile = true): string {
  const output = withoutLineNumbers(tool === "Bash" ? claudeOutputText(result) : codexOutputText(result));
  const lines = output.split("\n");
  const fronts = frontMatters(lines);
  const own = fronts.find((f) => sameName(f.name, load.name));
  const next =
    own &&
    fronts.find(
      (f) =>
        f.line > own.line &&
        !sameName(f.name, load.name) &&
        // The closing `---` of this skill can look like an opening one, so a file that gives no load opens below it.
        (names.some((n) => sameName(f.name, n)) || (toNextFile && f.described && !f.fenced && f.keyed && f.line > own.close)),
    );
  /** The lines of one file. What stands before the next opening `---` is of it: its last line, or the line break that ends it. */
  const fileLines = (from: FrontMatter) => {
    const part = lines.slice(from.line, next?.line);
    if (next) part.push(lines[next.line]!.slice(0, next.column));
    part[0] = part[0]!.slice(from.column);
    return part;
  };

  if (names.length <= 1) {
    const first = own ?? fronts[0];
    if (first) return fileLines(first).join("\n");
    return lines.every((l) => !l.trim() || READ_ERROR.test(l)) ? "" : output;
  }

  // One of two front matters that fit a name can be an example inside another skill: nothing in the output says which.
  const unclear = new Set(names).size < names.length || names.some((n) => fronts.filter((f) => sameName(f.name, n)).length > 1);
  if (unclear || !own) return "";
  const part = fileLines(own);
  const whole = part.join("\n");
  const cut = CUT_MARK.exec(whole);
  if (cut) return whole.slice(0, cut.index);
  if (!next) return whole;
  // The lines that announce the next file are not of this one: `===== x/skill/SKILL.md`, or the count of `wc -c`.
  const folder = `${names.find((n) => sameName(next.name, n)) ?? next.name}/SKILL.md`;
  let end = part.length;
  while (end > 0 && (!part[end - 1]!.trim() || part[end - 1]!.includes(folder))) end--;
  return end === part.length ? whole : `${part.slice(0, end).join("\n")}\n`;
}

/** A folder or a front matter value that names no skill: nothing, a drive, a YAML block sign, or a variable. */
const NO_NAME = /^(\.{0,2}|~|[A-Za-z]:|[|>].*)$|\$|%\w+%/;

/**
 * The `name` of the front matter at the start of a printed output, or "". A second line that starts with `name:` can be
 * of the front matter of a second file, so the output then names no skill.
 */
function frontMatterName(output: string): string {
  const text = withoutLineNumbers(output);
  const front = /^---\r?\n([\s\S]*?)\n---\r?(\n|$)/.exec(text)?.[1];
  if (!front || text.match(/^name[ \t]*:/gm)?.length !== 1) return "";
  const value = /^name[ \t]*:(.*)$/m.exec(front)?.[1]?.trim() ?? "";
  const name = nameValue(value);
  return NO_NAME.test(name) ? "" : name;
}

// ── the hashes of a call that printed only skill files and headers ───────────────────────────────

// A hash of other text would be kept as a version that does not exist, so every doubt gives no hash.

const JS_PROPERTY = String.raw`"?\w+"?\s*:\s*(?:${JS_STRING}|\d+|true|false)`;
const JS_OBJECT = String.raw`\{(\s*${JS_PROPERTY}(?:\s*,\s*${JS_PROPERTY})*(?:\s*,)?\s*)\}`;
/** The JavaScript of the `exec` tool that runs one command and gives back only what it printed. */
const ONE_CALL = new RegExp(
  String.raw`^\s*(?:const (\w+) = await tools\.exec_command\(${JS_OBJECT}\);?\s*text\(\1\.output\)|text\(\(await tools\.exec_command\(${JS_OBJECT}\)\)\.output\))\s*;?\s*$`,
);

/** The command that a call ran, or undefined when the arguments do not fix it. */
function certainCommand(args: unknown): string | undefined {
  if (typeof args !== "string") return commandText(args);
  const call = ONE_CALL.exec(args);
  if (!call) return undefined;
  const properties = [...(call[2] ?? call[3]!).matchAll(new RegExp(String.raw`"?(\w+)"?\s*:\s*(${JS_STRING}|\w+)`, "g"))];
  const [cmd, second] = properties.filter((p) => p[1] === "cmd");
  if (!cmd || second || !/^["']/.test(cmd[2]!)) return undefined;
  const written = cmd[2]!.slice(1, -1);
  // Another escape would stay in the text as it is written, and the command that ran is then not known.
  return written.replace(/\\[\\n"']/g, "").includes("\\") ? undefined : unescaped(written);
}

/** A space, an end of a command, or a part of a word. A command with anything else has no reading here. */
const SHELL_TOKEN = /([ \t]+)|(;|&&|\n)|'[^'\n]*'|"(?:\\.|[^"\\\n])*"|[^ \t\n'"\\;&|<>()`#]+/y;

/** The words of each command, as written, or null. */
function simpleCommands(text: string): string[][] | null {
  const commands: string[][] = [[]];
  let word = "";
  const endWord = () => {
    if (word) commands.at(-1)!.push(word);
    word = "";
  };
  SHELL_TOKEN.lastIndex = 0;
  while (SHELL_TOKEN.lastIndex < text.length) {
    const token = SHELL_TOKEN.exec(text);
    if (!token) return null;
    if (token[1] || token[2]) endWord();
    else word += token[0];
    if (token[2]) commands.push([]);
  }
  endWord();
  return commands;
}

const unquoted = (word: string) => word.replace(/["']/g, "");
/** The variable that a word is, or "". In single quotes it is no variable. */
const variableOf = (word: string) => {
  const m = /^("?)\$(?:(\w+)|\{(\w+)\})\1$/.exec(word);
  return m?.[2] ?? m?.[3] ?? "";
};
const isSkillPath = (word: string) => !word.startsWith("-") && expandBraces(unquoted(word)).every(isSkillFile);

/**
 * True when each line that a header prints names the file that the next `cat` prints first. `ownSkillText` takes off
 * only such a line; every other line would stay at the end of the skill before it.
 */
function namesNext([program, ...args]: string[], next: string): boolean {
  const variable = variableOf(next);
  if (program === "wc") {
    const [file, second] = args.filter((a) => !/^-[clmw]+$/.test(a));
    return !!file && !second && (variable ? variableOf(file) === variable : !variableOf(file) && unquoted(file) === unquoted(next));
  }
  // What the shell gives the program: in single quotes a `$` stays a `$`, which names no variable.
  const given = args.map((a) => a.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single?: string, double?: string) => single?.replaceAll("$", "\0") ?? double!));
  let text: string;
  if (program === "echo") {
    if (args[0]?.startsWith("-") || given.join(" ").includes("\\")) return false;
    text = given.join(" ");
  } else {
    const [format = "", value = "", more] = given[0] === "--" ? given.slice(1) : given;
    const places = format.split("%s").length - 1;
    if (more !== undefined || format.startsWith("-") && given[0] !== "--" || !format.endsWith("\\n") || places > 1 || (places === 1) !== !!value) return false;
    if (value.includes("\\") || /%|\\/.test(format.replaceAll("%s", "").replaceAll("\\n", ""))) return false;
    text = format.replace("%s", () => value).replaceAll("\\n", "\n");
  }
  const named = variable ? new RegExp(String.raw`\$(?:${variable}(?!\w)|\{${variable}\})`) : null;
  const lines = text.split("\n").filter((l) => l.trim());
  return lines.length > 0 && lines.every((l) => (named ? named.test(l) : !next.includes("{") && l.includes(unquoted(next))));
}

/**
 * Null when the command can print anything else than SKILL.md files and headers. Otherwise, where a header can stand.
 * The list of what a command can be is closed: an unknown one gives null.
 */
function skillPrintsOnly(command: string): { headerFirst: boolean; headerBetween: boolean } | null {
  const commands = /\$\(|`/.test(command) ? null : simpleCommands(command);
  if (!commands) return null;
  // The variables of the loops around the present command, and those of them whose list holds only SKILL.md paths.
  const loops: string[] = [];
  const skillVariables = new Set<string>();
  // The headers that can stand between two files and wait for the `cat` that they must name.
  let between: string[][] = [];
  let printed = false;
  let headerFirst = false;
  let headerBetween = false;
  let lastIsFile = false;
  for (const written of commands) {
    const words = written[0] === "do" ? written.slice(1) : written;
    const [name, ...args] = words;
    if (name === undefined || (name === "true" && !args.length)) continue;
    if (name === "for" && /^\w+$/.test(args[0] ?? "") && args[1] === "in") {
      loops.push(args[0]!);
      if (args.slice(2).every(isSkillPath)) skillVariables.add(args[0]!);
      else skillVariables.delete(args[0]!);
    } else if (name === "done" && !args.length) skillVariables.delete(loops.pop() ?? "");
    else if (/^\w+=/.test(name) && !args.length) skillVariables.delete(name.slice(0, name.indexOf("=")));
    // `cd -` prints the folder.
    else if (name === "cd" && args.length <= 1 && !args[0]?.startsWith("-")) continue;
    else if (name === "cat" && args.length && args.every((a) => skillVariables.has(variableOf(a)) || isSkillPath(a))) {
      if (!between.every((header) => namesNext(header, args[0]!))) return null;
      between = [];
      printed = true;
      lastIsFile = true;
    } else if (name === "wc" || name === "echo" || name === "printf") {
      // A header with `name:` could be taken for the front matter of a skill.
      if (name !== "wc" && words.some((w) => w.includes("name:"))) return null;
      if (printed || loops.length) {
        between.push(words);
        headerBetween = true;
      }
      if (!printed) headerFirst = true;
      lastIsFile = false;
    } else return null;
  }
  return lastIsFile ? { headerFirst, headerBetween } : null;
}

/** The hash of each load of one call, or null when one of them is not certain. */
function printedHashes(c: ToolCallItem, output: string, loads: readonly { name: string }[]): string[] | null {
  const command = certainCommand(c.args);
  const prints = command === undefined ? null : skillPrintsOnly(command);
  if (!prints) return null;
  // `ownSkillText` takes off a number with a tab, and cuts a text at the words of a cut.
  if (/^ *\d+\t/m.test(output) || CUT_MARK.test(output)) return null;
  const lines = output.split("\n");
  if (lines.some((l) => READ_ERROR.test(l))) return null;
  // Without a header, a line above the first front matter is of the first file.
  if (!prints.headerFirst && !output.startsWith("---")) return null;
  const fronts = frontMatters(lines);
  const names = loads.map((l) => l.name);
  if (names.length === 1 && !(fronts[0] && sameName(fronts[0].name, names[0]!))) return null;
  const texts: string[] = [];
  for (const name of names) {
    // A second one is an example or a second print. With none, `ownSkillText` gives "".
    if (fronts.filter((f) => sameName(f.name, name)).length > 1) return null;
    const text = ownSkillText(c.name, c.result ?? "", { name }, names, false);
    if (!fileSha(text)) return null;
    texts.push(text);
  }
  // With no header between two files, a line that `ownSkillText` took off is of a file, such as one that names the next.
  if (!prints.headerBetween && !output.endsWith(texts.join(""))) return null;
  return texts.map(skillTextSha);
}

/** The loads of the shell calls that print a SKILL.md. `printedText` takes off what the tool adds to the output. */
function shellLoads(items: TimelineItem[], tools: readonly string[], printedText: (result: string) => string, cut: RegExp, noLoad?: typeof isClaudeWorkRead): Found[] {
  const out: Found[] = [];
  for (const c of okCalls(items, tools)) {
    const output = printedText(c.result ?? "");
    if (!output.trim()) continue;
    const truncated = cut.test(c.result ?? "");
    const errors = output.split("\n").filter((l) => /No such file or directory|Permission denied/.test(l));
    const command = commandText(c.args);
    const printed = printedFiles(command, isSkillFile);
    const answers = new Map<string, boolean>();
    const read = [...printed]
      .filter(([path, { lines }]) => !errors.some((l) => l.includes(path.replace(/^~/, ""))) && !noLoad?.(path, lines, command, answers))
      .flatMap(([path, { partial }]) => {
        const folder = folderOf(path);
        // A path without a name takes it from the output, which is of one file only when the call printed no other one.
        const name = !NO_NAME.test(folder) ? folder : printed.size === 1 ? frontMatterName(output) : "";
        return name ? [{ path, partial, name }] : [];
      });
    const plain = isWholeFile(c.args);
    // A path that is printed and is no load has its text in the output too.
    const hashes = !plain && !truncated && read.length === printed.size ? printedHashes(c, output, read) : null;
    read.forEach(({ path, partial, name }, i) => {
      const whole = plain && !partial && !truncated && read.length === 1;
      const sha256 = whole ? fileSha(output) : hashes?.[i] ?? null;
      // One call that prints two skills is two loads; the key stays unique in the turn.
      out.push({ itemKey: i === 0 ? c.id : `${c.id}#${i + 1}`, callId: c.call_id, how: "read", name, path, partial: partial || truncated, sha256, ts: c.ts });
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

/** The paths that a shell command or a patch writes, of the files that the pattern `file` names. */
function shellWrites(text: string, file = String.raw`SKILL\.md`, patched = "Add File|Update File|Delete File|Move to"): string[] {
  const patterns = [
    String.raw`\*\*\* (?:${patched}): (.*?${file})`,
    String.raw`>>?\s*["']?([^\s"'|;&<>()]*${file})`,
    String.raw`\bsed\s+(?:[^;|&\n]*\s)?-i[^;|&\n]*?([^\s"'|;&<>()]*${file})`,
  ].map((pattern) => new RegExp(pattern, "g"));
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

// ── documents that a call writes or prints ───────────────────────────────────────────────────────

const DOCUMENT_END = String.raw`\.(?:md|txt)(?![\w.-])`;
const TEE_DOCUMENT = new RegExp(String.raw`\btee\b[^;|&\n]*?[^\s"'|;&<>()]${DOCUMENT_END}`);
const NAMES_DOCUMENT = new RegExp(String.raw`[\w-]${DOCUMENT_END}`);
/** The start of a here-document; `<<<` is a here-string. */
const HERE_DOCUMENT = /(?<!<)<<-?(?!<)\s*\\?["']?[A-Za-z_]/;

/**
 * The text of a shell call or a patch that writes a `.md` or `.txt` file, or whose script matches `alsoTaken`. A program in
 * a here-document can write the file that it names.
 */
export function documentCallText(name: string, args: unknown, alsoTaken: RegExp): string | undefined {
  if (name !== "Bash" && name !== "apply_patch" && !CODEX_SHELL.includes(name)) return undefined;
  const text = commandText(args);
  const taken = shellWrites(text, DOCUMENT_END, "Add File|Update File").length > 0 || TEE_DOCUMENT.test(text)
    || (HERE_DOCUMENT.test(text) && NAMES_DOCUMENT.test(text)) || (name === "exec" && alsoTaken.test(text));
  return taken ? text : undefined;
}

const baseName = (path: string) => path.split(/[\\/]/).at(-1)!;
/** A path from the root of a drive, without a `..`; `~` is left out, as the home folder of the call is not known. */
const ROOTED = /^(?:\/|[A-Za-z]:[\\/])(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))/;
const rootedForm = (path: string) => path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/(?:\/\.)+(?=\/|$)/g, "");
/** Whether a written path can be the file at `path`: of the same name, and not in another folder when both paths are rooted. */
const canBeFile = (written: string, path: string) =>
  baseName(written) === baseName(path) && (!ROOTED.test(written) || !ROOTED.test(path) || rootedForm(written) === rootedForm(path));
/** A `sed` or a `tee` with its arguments: a quoted script can hold the signs that end a command. */
const SED_OR_TEE = /\b(?:sed|tee)\b(?:'[^']*'|"(?:\\.|[^"\\])*"|[^;|&\n'"<>])*/g;
/** A redirect to a quoted path, which can hold a space. */
const QUOTED_REDIRECT = />>?\s*(["'])([^"'\n]+)\1/g;

/**
 * Whether a call writes the file at `path`, or can have written it. The folder is looked at only when the written path
 * and `path` are both rooted; the status of the call is not looked at: a doubt is a write. A copy and a program that does
 * not name the file in a write form are not seen.
 */
export function writesFile(call: ToolCallItem, path: string): boolean {
  const name = baseName(path);
  if (["Write", "Edit", "MultiEdit"].includes(call.name)) return canBeFile(str(asRecord(call.args).file_path), path);
  if (call.name !== "Bash" && call.name !== "apply_patch" && !CODEX_SHELL.includes(call.name)) return false;
  const text = commandText(call.args);
  // Each form of a write names the file: most calls end here, without a search of their text.
  if (!text.includes(name)) return false;
  const targets = [...shellWrites(text, DOCUMENT_END, "Add File|Update File"), ...[...text.matchAll(QUOTED_REDIRECT)].map((m) => m[2]!)];
  if (targets.some((target) => canBeFile(target.trim(), path))) return true;
  const edits = [...text.matchAll(SED_OR_TEE)].map((m) => m[0]).filter((part) => part.startsWith("tee") || /\s(?:-[a-zA-Z]*i|--in-place)/.test(part));
  // A program in a here-document can write each file that the call names.
  if (HERE_DOCUMENT.test(text)) edits.push(text);
  const named = new RegExp(String.raw`(?<![\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\w-]|\.\w)`);
  return edits.some((part) => named.test(part));
}

/** A path that names a `.md` or `.txt` file, or whose wildcard can name one. */
const CAN_BE_DOCUMENT = /(?:\.md|\.txt|[*?])$/;

/** The paths of documents that a shell call prints, wildcards among them. */
export function printedDocuments(call: ToolCallItem): string[] {
  if (call.name !== "Bash" && !CODEX_SHELL.includes(call.name)) return [];
  return [...printedFiles(commandText(call.args), (path) => CAN_BE_DOCUMENT.test(path)).keys()];
}

/** Whether a successful call printed the file at `path`, and only a part of it; undefined when it did not print it. */
export function printsFile(call: ToolCallItem, path: string): { partial: boolean } | undefined {
  if (call.status !== "ok" || !call.result?.trim()) return undefined;
  const named = (p: string) => !/[*?]/.test(p) && sameFile(p, path);
  const args = asRecord(call.args);
  if (call.name === "Read") return named(str(args.file_path)) ? { partial: args.offset != null || args.limit != null } : undefined;
  if (call.name === "read_file") {
    const range = /^Showing lines (\d+)-(\d+) of (\d+)/.exec(call.result);
    return named(str(args.Path)) ? { partial: !!range && (range[1] !== "1" || range[2] !== range[3]) } : undefined;
  }
  if (call.name !== "Bash" && !CODEX_SHELL.includes(call.name)) return undefined;
  const printed = [...printedFiles(commandText(call.args), named).values()];
  return printed.length ? { partial: printed.every((p) => p.partial) } : undefined;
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
  const all = tool === "claude" ? claudeLoads(items, bodies) : tool === "codex" ? shellLoads(items, CODEX_SHELL, codexOutputText, CODEX_CUT) : agyLoads(items);
  // A path such as `SKILL.md` or `$d/SKILL.md` gives an empty or a variable folder name.
  const found = all.filter((f) => !NO_NAME.test(f.name));
  if (found.length === 0) return [];
  const written = writtenSkillFiles(tool, items);
  return found.map((f) => ({ ...f, edited: f.path !== null && written.some((w) => sameFile(w, f.path!)) }));
}
