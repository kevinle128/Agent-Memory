/**
 * Looks for more skill uses in the local Claude Code sessions of one person. The raw files are only read. Unmasked text
 * stays in memory: to disk go only masked windows and counts, ids and signal values.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { SKILL_BODY_PREFIX } from "../../src/device-capture/l0-extract.js";
import { historyLines } from "../../src/skill-suggestions/split.js";
import type { SessionItem } from "../../src/skill-suggestions/worker.js";
import { buildInventory, SafeError, sessionLoads, type Item as InventoryItem } from "./inventory.js";
import { maskDeep, maskSecrets } from "./mask.js";
import { cut as cutText, SKILL_LIMIT, splitSteps } from "./packet.js";
import { convertTranscript, type Item } from "./transcript.js";

/** A window holds at most this many requests of the person before the load, and after it. */
const BEFORE = 3;
const AFTER = 10;
/** A next request of at most this many characters, right after work of the agent, can be a correction. */
const SHORT = 200;
/** The team windows that check the task borders. */
const BORDER_CASES = 5;
const BORDER_SEED = 20261226;
/** The window sizes of the border check: requests after the load. */
const BORDER_SIZES = [5, 10];
const SCAN_TIMEOUT_MS = 60_000;

export interface OwnOptions {
  /** The folder of the local transcripts, one folder for each project. */
  transcripts: string;
  /** The session export of the team: its ids leave copies out, and its cut rule is applied to the own windows. */
  team: string;
  out: string;
  excludeIds: string[];
  excludeCwds: string[];
  gitleaks: string;
  /** The most requests after a load that a window holds. */
  after?: number;
  /** The task labels and the case list of the team, for the windows that check the task borders. */
  tasks?: string;
  cases?: string;
}

const sha8 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);
const add = (to: Record<string, number>, key: string, n = 1) => (to[key] = (to[key] ?? 0) + n);

// ── requests, windows, signals ───────────────────────────────────────────────────────────────────

export function userClass(text: string): "request" | "command" | "skillBody" | "interrupt" | "summary" | "harness" {
  const t = text.trimStart();
  if (t.startsWith(SKILL_BODY_PREFIX)) return "skillBody";
  if (t.startsWith("[Request interrupted")) return "interrupt";
  if (t.startsWith("This session is being continued")) return "summary";
  if (/^<command-(message|name)>/.test(t)) return "command";
  return t.startsWith("<") ? "harness" : "request";
}

const isRequest = (item: Item) => item.type === "user_message" && ["request", "command"].includes(userClass(item.text!));

export function windowOf(items: readonly Item[], at: number, most = AFTER) {
  const requests = items.flatMap((item, i) => (isRequest(item) ? [i] : []));
  const before = requests.filter((i) => i < at);
  const after = requests.filter((i) => i > at);
  const start = before.length >= BEFORE ? before.at(-BEFORE)! : 0;
  const end = after.length > most ? after[most]! : items.length;
  return {
    start,
    end,
    requestsBefore: before.filter((i) => i >= start).length,
    requestsAfter: after.filter((i) => i < end).length,
    wholeSession: start === 0 && end === items.length,
  };
}

/** The tool names and the program names of the shell commands of some calls. */
function actionsOf(items: readonly Item[]): Set<string> {
  const names = new Set<string>();
  for (const item of items) {
    if (item.type !== "tool_call") continue;
    names.add(item.name!);
    const args = (typeof item.args === "object" && item.args) || {};
    const command = (args as { command?: unknown; cmd?: unknown }).command ?? (args as { cmd?: unknown }).cmd;
    if (typeof command !== "string") continue;
    for (const part of command.split(/&&|\|\||[;|\n]/)) {
      const word = part.trim().split(/\s+/)[0];
      if (word) names.add(word.split("/").at(-1)!);
    }
  }
  return names;
}

/** What a load was followed by, up to the next request. These values rank candidates; they are never a label. */
export function signalsOf(items: readonly Item[], at: number, end: number, skillText: string) {
  const next = items.findIndex((item, i) => i > at && i < end && isRequest(item));
  const work = items.slice(at + 1, next < 0 ? end : next);
  const actions = actionsOf(work);
  const { text, steps } = splitSteps(skillText);
  // A step that names a program or a tool in backticks, of which the agent used none.
  const unmatched = text
    .split(/^(?=\[S\d+\] )/m)
    .filter((part) => /^\[S\d+\] /.test(part))
    .filter((part) => {
      const named = [...part.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.trim().split(/\s+/)[0]!.split("/").at(-1)!);
      return named.length > 0 && !named.some((n) => actions.has(n));
    }).length;
  return {
    interrupted: items.slice(at + 1, next < 0 ? end : next + 1).some((i) => i.type === "user_message" && userClass(i.text!) === "interrupt"),
    correction: next >= 0 && items[next]!.text!.length <= SHORT && work.some((i) => i.type !== "user_message"),
    toolCalls: work.filter((i) => i.type === "tool_call").length,
    itemsToNextRequest: next < 0 ? null : next - at,
    secondsToNextRequest: next < 0 ? null : Math.round((Date.parse(items[next]!.ts) - Date.parse(items[at]!.ts)) / 1000),
    nextRequestChars: next < 0 ? null : items[next]!.text!.length,
    steps: steps.length,
    unmatchedSteps: unmatched,
  };
}

/** The history lines of some items: the packet counts in lines. */
const linesOf = (items: readonly Item[]) => historyLines(items.map((i) => ({ ...i, call: "", key: i.id }) as unknown as SessionItem)).length;

// ── the cut of the team export ───────────────────────────────────────────────────────────────────

const MARKER = /… \[cut \d+ chars\]/g;
const CUT_FIELDS = ["text", "args", "result", "error"] as const;

const readJsonl = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Item);

/**
 * The cut of the export, measured: for each item type and field, the length that most cut values keep before the marker
 * at their end. A field that no value is cut in has no limit.
 */
export function measureCut(team: string) {
  const kept: Record<string, Record<number, number>> = {};
  const inside: Record<string, number> = {};
  for (const file of readdirSync(team).filter((f) => f.endsWith(".jsonl"))) {
    for (const item of readJsonl(join(team, file))) {
      for (const field of CUT_FIELDS) {
        const value = item[field];
        if (typeof value !== "string") continue;
        const last = [...value.matchAll(MARKER)].at(-1);
        if (!last) continue;
        const key = `${item.type}.${field}`;
        if (last.index + last[0].length === value.length) add((kept[key] ??= {}), String(last.index));
        else add(inside, key);
      }
    }
  }
  const limits: Record<string, number> = {};
  const stats: Record<string, { cut: number; atLimit: number; markerInside: number }> = {};
  for (const [key, lengths] of Object.entries(kept)) {
    const [limit, atLimit] = Object.entries(lengths).sort((a, b) => b[1] - a[1])[0]!;
    limits[key] = Number(limit);
    stats[key] = { cut: Object.values(lengths).reduce((a, b) => a + b, 0), atLimit, markerInside: inside[key] ?? 0 };
  }
  return { limits, stats };
}

// ── masks and the final check ────────────────────────────────────────────────────────────────────

const marks = (text: string) => text.split("[redacted]").length - 1;
/**
 * The items as the export writes them, masked. Each value is masked whole, then cut, then masked again: so a cut never
 * splits a secret that no mask has seen.
 */
export function maskItems(items: readonly Item[], limits: Record<string, number>) {
  const masked = maskSecrets;
  let replaced = 0;
  const shorten = (value: string, limit: number | undefined) =>
    limit === undefined || value.length <= limit ? value : `${value.slice(0, limit)}… [cut ${value.length - limit} chars]`;
  const out = items.map((item) => {
    const made: Item = { ...item };
    for (const field of CUT_FIELDS) {
      const value = item[field];
      if (value === undefined) continue;
      // The input of a call is masked value by value before it becomes one text, and then as that text.
      const source = typeof value === "string" ? value : JSON.stringify(value);
      const whole = masked(typeof value === "string" ? value : JSON.stringify(maskDeep(value, masked)));
      const result = masked(shorten(whole, limits[`${item.type}.${field}`]));
      replaced += Math.max(marks(result) - marks(source), 0);
      made[field] = result;
    }
    return made;
  });
  return { items: out, replaced };
}

const CHECKS: Record<string, RegExp> = {
  privateKey: /BEGIN [A-Z ]*PRIVATE KEY/,
  authorization: /authorization["'\\]*\s*[:=]\s*["'\\]*(?:\[redacted\]["'\\]*[ \t]+[\w.~+/=-]{8,}|(?:(?:bearer|basic|token|apikey)\s+)?(?!\[redacted\]|bearer\b|basic\b|token\b)[\w.~+/=-]{8,})/i,
  dotenvSecret: /(?:secret|token|passw(?:or)?d|_pass|pwd|passphrase|credential|api_?key|access_?key|private_?key|auth)[\w-]*=\\?["']?(?!\[redacted\]|\d+(?![\w.-]))[^\s"'$<{([\\]{6,}/i,
  urlPassword: /:\/\/[^/\s@"']*:(?!\[redacted\])[^@\s/"']+@/,
  // Passwords and keys in forms that no mask and no check above knows. A value with a letter and a digit is taken as one.
  passwordFlag: /(?:^|\s)--?(?:password|passwd|pwd|pass|token|secret|api-?key)[ =]\s*["']?(?!\[redacted\]|[$<-])[^\s"']{6,}/i,
  passwordOption: /\b(?:mysql|mysqldump|mariadb)\b[^\n|;&]*\s-p(?!\s)[^\s"']{4,}|\bsshpass\s+-p\s*["']?(?![$<])[^\s"']{4,}|\bdocker\s+login\b[^\n|;&]*\s-p\s+["']?(?![$<])[^\s"']{4,}|\bredis-cli\b[^\n|;&]*\s-a\s+["']?(?![$<])[^\s"']{4,}|\b[Ii][Dd][Ee][Nn][Tt][Ii][Ff][Ii][Ee][Dd]\s+[Bb][Yy]\s+'(?!\[redacted\])[^']{4,}'|\s(?:-u|--user)\s+["']?[^\s:"']+:(?!\[redacted\]|[$<])[^\s"']{4,}/,
  passwordText: /(?:password|passwd|passcode|mật khẩu)(?:\s+(?:is|là))?\s*[:=]?\s+["']?(?!\[redacted\])(?=[^\s"'<]*\d)(?=[^\s"'<]*[A-Za-z])[^\s"'<]{8,}/iu,
  markupSecret: /<(?:password|passwd|secret|token|api_?key)>(?!\[redacted\])[^<\s]{4,}</i,
  cookie: /\b(?:set-)?cookie["']?\s*:\s*["']?[^\n"']*?=(?!\[redacted\])[^\s;"']{8,}/i,
  signedUrl: /[?&](?:sig|signature|secret|auth|password|pwd|apikey|x-amz-signature|x-amz-credential)=(?!\[redacted\])[^&\s"']{8,}/i,
};

/** A text with the escapes of a JSON or shell string resolved, also of a string inside a string. */
function unescaped(text: string): string {
  let out = text;
  for (let depth = 0; depth < 3; depth++) out = out.replace(/\\(["'\\/nrt])/g, (_, c: string) => (c === "n" || c === "r" ? "\n" : c === "t" ? "\t" : c));
  return out;
}

/** The names of the checks that a masked text does not pass. */
export function finalChecks(text: string, masks: (text: string) => string = maskSecrets): string[] {
  const plain = unescaped(text);
  const forms = plain === text ? [text] : [text, plain];
  const hits = Object.entries(CHECKS)
    .filter(([, pattern]) => forms.some((form) => pattern.test(form)))
    .map(([name]) => name);
  // The masks do not see through escapes: what they would still change once those are resolved has survived them.
  if (plain !== text && masks(plain) !== plain) hits.push("escapedForm");
  return hits;
}

/** The report goes to the standard output with every value removed, so that no report file is written. */
function gitleaks(binary: string, text: string): "clean" | "finding" | "failed" {
  const run = spawnSync(binary, ["stdin", "--redact=100", "--no-banner", "--log-level", "error", "--report-format", "json", "--report-path", "-", "--exit-code", "0"], {
    input: text,
    encoding: "utf8",
    timeout: SCAN_TIMEOUT_MS,
    maxBuffer: 32_000_000,
  });
  if (run.error || run.status !== 0) return "failed";
  try {
    const findings = JSON.parse(run.stdout || "[]") as unknown;
    return Array.isArray(findings) ? (findings.length ? "finding" : "clean") : "failed";
  } catch {
    return "failed";
  }
}

interface Masking {
  scanned: number;
  out: number;
  replaced: number;
  byStage: { gitleaks: number; checks: number; scanner: number };
  byCheck: Record<string, number>;
  /** Candidates that only this one check left out. */
  onlyByCheck: Record<string, number>;
}
const noMasking = (): Masking => ({ scanned: 0, out: 0, replaced: 0, byStage: { gitleaks: 0, checks: 0, scanner: 0 }, byCheck: {}, onlyByCheck: {} });

/** Scans the masked items of a window. False leaves the candidate out; only the stage and the count are kept. */
function passes(o: OwnOptions, items: readonly Item[], to: Masking, more: string[] = []): boolean {
  const values = [...items.flatMap((item) => CUT_FIELDS.map((f) => item[f]).filter((v): v is string => typeof v === "string")), ...more];
  // The values as they are read, and the lines as they are written.
  const text = [...values, ...items.map((i) => JSON.stringify(i))].join("\n");
  const scan = gitleaks(o.gitleaks, text);
  const hits = [...new Set(values.flatMap((value) => finalChecks(value)))];
  to.scanned++;
  if (scan === "finding") to.byStage.gitleaks++;
  if (scan === "failed") to.byStage.scanner++;
  if (hits.length) to.byStage.checks++;
  for (const hit of hits) add(to.byCheck, hit);
  if (scan === "clean" && hits.length === 1) add(to.onlyByCheck, hits[0]!);
  const clean = scan === "clean" && !hits.length;
  if (!clean) to.out++;
  return clean;
}

function writeWindow(folder: string, name: string, items: readonly Item[], meta: { provider: string; session_id: string; source: "own" | "team"; skill?: { item: string; text: string }; outside?: { before: number; after: number } }) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${name}.jsonl`), items.map((i) => `${JSON.stringify(i)}\n`).join(""));
  writeFileSync(join(folder, `${name}.meta.json`), `${JSON.stringify(meta)}\n`);
}

// ── the sessions of the machine ──────────────────────────────────────────────────────────────────

/** The session files of each project folder, and the files of subagents under them. */
function transcriptFiles(root: string) {
  const sessions: { id: string; path: string }[] = [];
  const subagents: string[] = [];
  for (const project of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const folder = join(root, project.name);
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const path = join(entry.parentPath, entry.name);
      const parts = path.slice(folder.length + 1).split(sep);
      if (parts.length === 1) sessions.push({ id: entry.name.slice(0, -".jsonl".length), path });
      else if (parts.includes("subagents")) subagents.push(parts[0]!);
    }
  }
  return { sessions: sessions.sort((a, b) => a.id.localeCompare(b.id)), subagents };
}

function teamIds(team: string) {
  const sessions = new Set<string>();
  const calls = new Set<string>();
  for (const file of readdirSync(team)) {
    if (file.endsWith(".meta.json")) {
      const meta = JSON.parse(readFileSync(join(team, file), "utf8")) as { session_id?: string; root_session_id?: string };
      for (const id of [meta.session_id, meta.root_session_id]) if (id) sessions.add(id);
    } else if (file.endsWith(".jsonl")) for (const item of readJsonl(join(team, file))) if (item.call_id) calls.add(item.call_id);
  }
  return { sessions, calls };
}

const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** The folders in which the records of the sessions ran, read without parsing a record. */
const sessionFolders = (files: readonly { path: string }[]) =>
  new Set(files.flatMap(({ path }) => [...readFileSync(path, "utf8").matchAll(/"cwd":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string)));

/** The same order for the same seed (mulberry32 and a Fisher-Yates shuffle). */
export function seededOrder<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function searchOwn(o: OwnOptions) {
  const team = teamIds(o.team);
  const cut = measureCut(o.team);
  const { sessions, subagents } = transcriptFiles(o.transcripts);
  const windows = join(o.out, "windows");
  rmSync(windows, { recursive: true, force: true });
  mkdirSync(o.out, { recursive: true });

  const report = {
    files: { read: sessions.length, subagentNotRead: subagents.length, subagentOfLeftOut: 0, badLines: 0 },
    excluded: { seatId: 0, benchmarkFolder: 0, teamSessionId: 0, teamToolCall: 0 },
    kept: 0,
    keptWithTeamSessionId: 0,
    keptNamingBenchmarkFolder: 0,
    userTexts: {} as Record<string, number>,
    loads: { total: 0, byHow: {} as Record<string, number>, edited: 0, noText: 0, partial: 0, severalSkillsInCall: 0, repeatInWindow: 0, lost: 0, wholeText: 0 },
    cut,
    masking: noMasking(),
    passed: 0,
    wholeSession: 0,
    signals: { interrupted: 0, correction: 0, weakOrNone: 0, unmatchedSteps: 0, noNextRequest: 0 },
    border: null as null | { seed: number; sizes: number[]; chosen: string[]; leftByMasking: string[] },
  };
  const candidates: object[] = [];
  const leftOut = new Set<string>();

  for (const file of sessions) {
    const session = convertTranscript(readFileSync(file.path, "utf8"));
    report.files.badLines += session.badLines;
    const ids = [file.id, ...session.ids];
    const reason = ids.some((id) => o.excludeIds.includes(id))
      ? "seatId"
      : [...session.cwds].some((cwd) => o.excludeCwds.some((root) => under(cwd, root)))
        ? "benchmarkFolder"
        : ids.some((id) => team.sessions.has(id))
          ? "teamSessionId"
          : [...session.callIds].some((id) => team.calls.has(id))
            ? "teamToolCall"
            : null;
    if (reason) {
      report.excluded[reason]++;
      leftOut.add(file.id);
      continue;
    }
    report.kept++;
    if (ids.some((id) => team.sessions.has(id))) report.keptWithTeamSessionId++;
    const { items } = session;
    if (items.some((i) => i.type === "tool_call" && o.excludeCwds.some((root) => JSON.stringify(i.args).includes(root)))) report.keptNamingBenchmarkFolder++;
    for (const item of items) if (item.type === "user_message") add(report.userTexts, userClass(item.text!));

    const loads = sessionLoads("claude", items as unknown as InventoryItem[]);
    for (const [n, { load, at, text }] of loads.entries()) {
      report.loads.total++;
      add(report.loads.byHow, load.how);
      const window = windowOf(items, at, o.after);
      const skip = load.edited
        ? "edited"
        : !text || !load.name
          ? "noText"
          : load.partial
            ? "partial"
            : // One call that prints several skill files gives each of them the text of all.
              loads.some((other, k) => k !== n && other.at === at)
              ? "severalSkillsInCall"
            : loads.slice(0, n).some((other) => other.load.name === load.name && other.at >= window.start)
              ? "repeatInWindow"
              : null;
      if (skip) {
        report.loads[skip]++;
        continue;
      }
      const part = items.slice(window.start, window.end);
      const { items: masked, replaced } = maskItems(part, cut.limits);
      // The skill text is the whole one, not the one that the cut of the history left; it goes through the same order.
      const skill = maskSecrets(cutText(maskSecrets(text), SKILL_LIMIT));
      // The inventory reads the written window: it must find this load there, with the whole text.
      const found = sessionLoads("claude", masked as unknown as InventoryItem[]).find((l) => masked[l.at]!.id === items[at]!.id && l.load.name === load.name);
      if (!found?.text) {
        report.loads.lost++;
        continue;
      }
      if (!passes(o, masked, report.masking, [skill])) continue;
      if (found.cut) report.loads.wholeText++;
      report.masking.replaced += replaced;

      const signals = signalsOf(items, at, window.end, text);
      const id = `o${createHash("sha256").update(`${file.id}\n${items[at]!.id}`).digest("hex").slice(0, 10)}`;
      writeWindow(windows, id, masked, { provider: "claude", session_id: file.id, source: "own", skill: { item: items[at]!.id, text: skill }, outside: { before: linesOf(items.slice(0, window.start)), after: linesOf(items.slice(window.end)) } });
      const types: Record<string, number> = {};
      for (const item of masked) add(types, item.type);
      // The name of a skill can name a project: only its hash is kept, to spread the choice over skills.
      candidates.push({ id, session: file.id, item: items[at]!.id, how: load.how, skill: sha8(load.name), ...window, items: masked.length, types, chars: JSON.stringify(masked).length, signals });
      report.passed++;
      if (window.wholeSession) report.wholeSession++;
      if (signals.interrupted) report.signals.interrupted++;
      if (signals.correction) report.signals.correction++;
      if (!signals.interrupted && !signals.correction) report.signals.weakOrNone++;
      if (signals.unmatchedSteps) report.signals.unmatchedSteps++;
      if (signals.itemsToNextRequest === null) report.signals.noNextRequest++;
    }
  }
  report.files.subagentOfLeftOut = subagents.filter((id) => leftOut.has(id)).length;
  if (o.tasks && o.cases) report.border = borderWindows(o);
  writeFileSync(join(o.out, "candidates.json"), `${JSON.stringify(candidates, null, 2)}\n`);
  writeFileSync(join(o.out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

/**
 * The windows of team cases whose task borders are labelled, at each size of the check: cases drawn by the seed from all
 * of them, with the window and masks of the search. The export holds them cut already, so no cut is applied.
 */
function borderWindows(o: OwnOptions) {
  const folder = join(o.out, "team-windows");
  rmSync(folder, { recursive: true, force: true });
  const rows = new Map(buildInventory(o.team, o.tasks!).rows.map((r) => [r.id, r]));
  const cases = (JSON.parse(readFileSync(o.cases!, "utf8")) as { id: string; case: string }[]).sort((a, b) => a.case.localeCompare(b.case));
  const border = { seed: BORDER_SEED, sizes: BORDER_SIZES, chosen: [] as string[], leftByMasking: [] as string[] };
  const expected: object[] = [];
  for (const { id, case: name } of seededOrder(cases, BORDER_SEED)) {
    if (border.chosen.length === BORDER_CASES) break;
    const row = rows.get(id);
    if (!row) throw new SafeError(`the case ${name} is not in the inventory of the export`);
    const session = row.session.slice(0, -".jsonl".length);
    const items = readJsonl(join(o.team, row.session));
    const at = items.findIndex((i) => i.id === row.item);
    const labels = JSON.parse(readFileSync(join(o.tasks!, `${session}.tasks.json`), "utf8")) as { tasks: { items: string[] }[] };
    const lines = new Map(historyLines(items.map((i) => ({ ...i, call: "", key: i.id }) as unknown as SessionItem)).map((l) => [l.id, l.item.id]));
    const taskIds = new Set(labels.tasks[row.task]!.items.map((line) => lines.get(line)));
    const places = items.flatMap((item, i) => (taskIds.has(item.id) ? [i] : []));
    const windows = BORDER_SIZES.map((after) => {
      const window = windowOf(items, at, after);
      const part = items.slice(window.start, window.end);
      return { after, window, masked: maskItems(part, {}).items };
    });
    const scan = noMasking();
    if (!windows.map((w) => passes(o, w.masked, scan)).every(Boolean)) {
      border.leftByMasking.push(name);
      continue;
    }
    const { provider } = JSON.parse(readFileSync(join(o.team, `${session}.meta.json`), "utf8")) as { provider: string };
    for (const { after, window, masked } of windows) {
      writeWindow(join(folder, `after-${after}`), id, masked, { provider, session_id: session, source: "team" });
      const endInWindow = places.at(-1)! < window.end;
      const first = places.find((i) => i >= window.start)!;
      expected.push({ case: name, id, after, start: window.start, end: window.end, load: row.item, sessionEnd: window.end === items.length, endInWindow, taskStart: items[first]!.id, taskEnd: endInWindow ? items[places.at(-1)!]!.id : null });
    }
    border.chosen.push(name);
  }
  writeFileSync(join(o.out, "team-border.json"), `${JSON.stringify(expected, null, 2)}\n`);
  return border;
}
