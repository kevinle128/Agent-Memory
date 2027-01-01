/**
 * Splits a part of the history of a session into tasks: what the model reads, the checks of its answer, the retries, and how
 * the windows of a long part add their lines to the tasks that are known.
 */

import { redactSecrets } from "../core/report/llm-error-classifier.js";
import { ask, CallError, jsonObject, type Model } from "./model.js";
import { productNames } from "./names.js";
import { nextPass } from "./next-pass.js";
import { SPLIT_KNOWN, SPLIT_PROMPT, SPLIT_SKILL, WORK_KIND_PROMPT } from "./prompts.js";
import type { SessionItem } from "./worker.js";

/** The lines of one window. The split model has a higher price above 100,000 input tokens. */
export const MAX_ITEMS = 500;
/** How many known tasks one call shows. */
const MAX_KNOWN = 50;
/** Fifty milliseconds keeps long preparation loops fair to other Core work. */
const CORE_YIELD_MS = 50;
const MAX_ATTEMPTS = 3;
/** The newest lines keep more of their text. */
const RECENT_LINES = 60;
/** A split of a long history takes minutes, and it holds nothing but the next session of the search. */
const SPLIT_TIMEOUT_MS = 290_000;

export type Role = "USER" | "AGENT" | "ASSISTANT" | "THINKING" | "TOOL" | "DELEGATE" | "INTERNAL SUBAGENT";

/** One item of the history as the model reads it. `id` is its number in this history, `item` the captured item. */
export interface Line {
  id: string;
  role: Role;
  text: string;
  item: SessionItem;
}

const CONTEXT_BLOCKS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<chat-history-summary>[\s\S]*?<\/chat-history-summary>/gi,
  /<tdai_recalled_l1_memories>[\s\S]*?<\/tdai_recalled_l1_memories>/gi,
  /\[SYSTEM NOTIFICATION - NOT USER INPUT\][\s\S]*?(?=\n\n|$)/g,
];
/** Tools that give work to another agent, and tools of the helpers inside the session. */
export const DELEGATE_TOOLS = new Set(["create_agent", "send_agent_prompt", "mcp__paseo__create_agent", "mcp__paseo__send_agent_prompt"]);
export const SUBAGENT_TOOLS = new Set(["Agent", "SendMessage", "Task", "TaskCreate", "TaskUpdate"]);
/** The argument of a tool call that says what it does. The last is the command of Antigravity. */
const ARG_KEYS = ["title", "description", "command", "cmd", "file_path", "pattern", "skill", "prompt", "message", "query", "CommandLine"];
/** How the JavaScript of the Codex `exec` tool starts before the name of the tool that it calls. */
const SCRIPT_START = /^\s*(?:(?:const|let|var)\s+\w+\s*=\s*|text\(\(?)?(?:await\s+)?tools\./;
/** A flag whose name says that its value is a secret, and that value, also in quotes or in the escaped quotes of a script. */
const SECRET_FLAG = /((?<![\w-])--?[\w-]*(?:password|passwd|passphrase|token|secret|api-key|access-key)[\w-]*(?:=|\s+))(?!--)(\\"[^"\\]*\\"|\\'[^'\\]*\\'|"[^"]*"|'[^']*'|[^\s"'`;|&)}\]]+)/gi;

/** A message of another agent or of a timer: these are not words of the user. */
const AGENT_START = /^<(?:task-notification|teammate-message|paseo-system)[\s/>]/;
/** Paseo ends a line of the message, or the arguments of a slash command, with this tag. A tag quoted inside a sentence does not. */
const AGENT_TAG = /<paseo-message [^\n]*\bkind="(?:agent-message|agent-notification|schedule|change-request-update)"[^\n]*\/>(?:<\/command-args>)?[ \t\r]*$/m;

export function short(value: unknown, limit: number): string {
  const text = (typeof value === "string" ? value : value ? JSON.stringify(value) : "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}…(+${chars.length - limit})`;
}

export const hideSecretFlags = (text: string) => text.replace(SECRET_FLAG, "$1[redacted]");

/** Secrets go before the cut: half a secret fits no pattern. */
function shortArg(value: unknown): string {
  const text = typeof value === "string" ? value : value ? JSON.stringify(value) : "";
  return short(redactSecrets(hideSecretFlags(text)), 180);
}

function argSummary(args: unknown): string {
  let raw: unknown = args ?? {};
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      // Arguments that are a plain text are a script or a patch: the text says what the call does.
      return shortArg((raw as string).replace(SCRIPT_START, ""));
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return shortArg(raw);
  const fields = raw as Record<string, unknown>;
  const key = ARG_KEYS.find((k) => fields[k]);
  return key ? shortArg(fields[key]) : "";
}

function lineOf(item: SessionItem, id: number): Line | undefined {
  let role: Role;
  let text: string;
  if (item.type === "tool_call") {
    const summary = argSummary(item.args);
    if (DELEGATE_TOOLS.has(item.name)) [role, text] = ["DELEGATE", `${item.name}: ${summary}`];
    else if (SUBAGENT_TOOLS.has(item.name)) [role, text] = ["INTERNAL SUBAGENT", `${item.name}: ${summary}`];
    else [role, text] = ["TOOL", `${summary ? `${item.name}(${summary})` : item.name || "tool"}${item.status === "failed" ? " [failed]" : ""}`];
  } else if (item.type === "user_message" || item.type === "assistant_message" || item.type === "reasoning") {
    text = CONTEXT_BLOCKS.reduce((t, block) => t.replace(block, ""), item.text).trim();
    if (item.type !== "user_message") role = item.type === "assistant_message" ? "ASSISTANT" : "THINKING";
    else role = AGENT_START.test(text) || AGENT_TAG.test(text) ? "AGENT" : "USER";
  } else return undefined;
  return text ? { id: `t${id}`, role, text: redactSecrets(text), item } : undefined;
}

export function* historyLineSteps(items: readonly SessionItem[]): Generator<void, Line[]> {
  const lines: Line[] = [];
  for (const item of items) {
    const line = lineOf(item, lines.length + 1);
    if (line) lines.push(line);
    yield;
  }
  return lines;
}

/** The messages, reasoning and tool calls of a history, in order. An item with no text of its own is left out. */
export function historyLines(items: readonly SessionItem[]): Line[] {
  return runSteps(historyLineSteps(items));
}

export function runSteps<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export async function runStepsAsync<T>(steps: Generator<void, T>, now: () => number = () => performance.now()): Promise<T> {
  const pause = yieldToCore(now);
  let step = steps.next();
  while (!step.done) {
    await pause();
    step = steps.next();
  }
  return step.value;
}

export function yieldToCore(now: () => number = () => performance.now()): () => Promise<void> {
  let pausedAt = Number.NEGATIVE_INFINITY; // The first call yields so work before the loop is not counted.
  return async () => {
    if (now() - pausedAt < CORE_YIELD_MS) return;
    await nextPass();
    pausedAt = now();
  };
}

/** Prepares a long history in small steps so other Core work can run between items. */
export async function historyLinesAsync(items: readonly SessionItem[], now: () => number = () => performance.now()): Promise<Line[]> {
  return runStepsAsync(historyLineSteps(items), now);
}

function renderHistoryLine(line: Line, recent: boolean): string {
  return `[${line.id}] ${line.role}: ${short(line.text, recent && (line.role === "USER" || line.role === "AGENT") ? 2200 : recent ? 1400 : 500)}`;
}

export function* renderHistoryRows(lines: readonly Line[], mode: "plain" | "orchestrator"): Generator<string> {
  const recent = Math.max(0, lines.length - RECENT_LINES);
  yield `<mode>${mode}</mode>`;
  yield "<history>";
  yield "## Older items";
  for (const line of lines.slice(0, recent)) yield renderHistoryLine(line, false);
  yield "";
  yield "## Recent items";
  for (const line of lines.slice(recent)) yield renderHistoryLine(line, true);
  yield "</history>";
}

export function renderHistory(lines: readonly Line[], mode: "plain" | "orchestrator"): string {
  return [...renderHistoryRows(lines, mode)].join("\n");
}

export interface SplitTask {
  label: string;
  /** The lines of the task, in the order its answer gave them. */
  ids: string[];
  parent: string;
  status: string;
  pattern: string;
  workKind: string;
  /** The id of the known task that the lines go on with, or empty. */
  continues: string;
}

/** `code` is what is stored; `text` also quotes the answer and goes back to the model only. */
export interface CheckError {
  code: string;
  text: string;
}

export interface Checked {
  tasks: SplitTask[];
  errors: CheckError[];
  covered: number;
}

const wordCount = (value: string) => value.match(/\S+/g)?.length ?? 0;
const workKindOf = (task: Record<string, unknown>) => (typeof task.work_kind === "string" ? task.work_kind : "");

function workKindErrors(value: string): CheckError[] {
  const errors: CheckError[] = [];
  const words = wordCount(value);
  if (words < 15 || words > 35) errors.push({ code: "work_kind_words", text: `work_kind must contain 15-35 words, got ${words}` });
  if (/[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(value)) errors.push({ code: "work_kind_not_english", text: "work_kind is not English" });
  if (/\b\d{2,}\b/.test(value)) errors.push({ code: "work_kind_number", text: "work_kind contains a number with two or more digits" });
  const names = [...new Set(productNames(value).map((n) => n.toLowerCase()))].sort();
  if (names.length) errors.push({ code: "work_kind_names", text: `work_kind contains names: ${names.join(", ")}` });
  if (!value.includes(":") || !value.toLowerCase().includes("most effort:")) errors.push({ code: "work_kind_form", text: "work_kind must include a kind clause and a most effort clause" });
  return errors;
}

/** The checks of an answer against the lines it was asked about and the ids of the known tasks it was shown. */
export function checkSplit(lines: readonly Line[], answer: Record<string, unknown>, shown: ReadonlySet<string> = new Set()): Checked {
  const ids = lines.map((l) => l.id);
  const position = new Map(ids.map((id, i) => [id, i]));
  const seen = new Map<string, number>();
  const continued = new Map<string, number>();
  const errors: CheckError[] = [];
  const tasks: SplitTask[] = [];
  const firsts: number[] = [];
  let list = (answer.tasks ?? []) as unknown[];
  if (!Array.isArray(list)) {
    errors.push({ code: "tasks_not_array", text: "tasks must be an array" });
    list = [];
  }
  const record = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  const labels = new Set(list.map((t) => record(t)?.label));
  list.forEach((entry, i) => {
    const n = i + 1;
    const fail = (code: string, text: string) => errors.push({ code, text: `task ${n}: ${text}` });
    const task = record(entry);
    if (!task) return fail("task_not_object", "task must be an object");
    let spans = (task.segments ?? task.items ?? []) as unknown[];
    if (!Array.isArray(spans)) {
      fail("spans_not_array", "spans must be an array");
      spans = [];
    }
    const got: string[] = [];
    for (const span of spans) {
      const raw = String(span);
      const [first = "", last] = raw.split("-", 2);
      const from = position.get(first);
      const to = last === undefined ? from : position.get(last);
      if (from === undefined || to === undefined) fail("span_unknown", `unknown span ${raw}`);
      else if (to < from) fail("span_reversed", `reversed span ${raw}`);
      else got.push(...ids.slice(from, to + 1));
    }
    const own = [...new Set(got)];
    if (own.length) firsts.push(Math.min(...own.map((id) => position.get(id)!)));
    for (const id of own) {
      if (seen.has(id)) fail("item_duplicated", `${id} duplicated with task ${seen.get(id)}`);
      else seen.set(id, n);
    }
    const continues = typeof task.continues === "string" ? task.continues : "";
    if (continues && !shown.has(continues)) fail("continues_unknown", `unknown known task ${continues}`);
    else if (continued.has(continues)) fail("continues_duplicated", `${continues} continued by task ${continued.get(continues)} already`);
    else if (continues) continued.set(continues, n);
    const parent = typeof task.parent_task === "string" ? task.parent_task : "";
    if (parent && !labels.has(parent) && !shown.has(parent)) fail("parent_unknown", `unknown parent ${parent}`);
    if (parent && (parent === task.label || parent === continues)) fail("parent_self", "self parent");
    const pattern = String(task.pattern);
    if (pattern !== "execution" && pattern !== "coordination") fail("pattern_invalid", "invalid pattern");
    const status = String(task.status);
    if (status !== "done" && status !== "ongoing") fail("status_invalid", "invalid status");
    const workKind = workKindOf(task);
    for (const e of workKindErrors(workKind)) fail(e.code, e.text);
    tasks.push({ label: typeof task.label === "string" ? task.label : "", ids: own, parent, status, pattern, workKind, continues });
  });
  if (firsts.some((v, i) => i > 0 && v < firsts[i - 1]!)) errors.push({ code: "tasks_not_in_order", text: "tasks are not listed in start order" });
  return { tasks, errors: [...new Map(errors.map((e) => [e.text, e])).values()], covered: seen.size };
}

const lineNumber = (id: string) => Number(id.slice(1));
const inOrder = (ids: Iterable<string>) => [...new Set(ids)].sort((a, b) => lineNumber(a) - lineNumber(b));

/** The runs of neighbouring lines of a task, as first and last number. */
export function runsOf(ids: readonly string[]): [string, string][] {
  const runs: [string, string][] = [];
  for (const id of inOrder(ids)) {
    const last = runs.at(-1);
    if (last && lineNumber(last[1]) + 1 === lineNumber(id)) last[1] = id;
    else runs.push([id, id]);
  }
  return runs;
}

/** Fewer errors first, then more lines covered, then fewer and smaller tasks. */
function better(a: Checked, b: Checked): boolean {
  const rank = (c: Checked) => [c.errors.length, -c.covered, c.tasks.length, c.tasks.reduce((n, t) => n + t.ids.length, 0)];
  const [x, y] = [rank(a), rank(b)];
  const at = x.findIndex((v, i) => v !== y[i]);
  return at >= 0 && x[at]! < y[at]!;
}

/** The split prompt, the split skill and the rules of the known tasks. Their bytes make the version of a split. */
export const splitPrompt = (): string => [SPLIT_PROMPT, SPLIT_SKILL, SPLIT_KNOWN].filter(Boolean).join("\n");

/** The system text of the first ask about one window. */
export const splitWindowPrompt = (): string =>
  `${splitPrompt()}\n\nReturn only JSON. The history may be a window of a longer session. Assign only the item ids shown in this window.\n`;

/**
 * The wrong sentences of an answer, when only they fail and a call without the history can correct them: a sentence that is
 * too short or lacks a clause would have to be invented. Undefined when the whole split has to be asked again.
 */
function correctable(answer: Record<string, unknown>, errors: readonly CheckError[]) {
  if (!errors.every((e) => e.code.startsWith("work_kind_"))) return undefined;
  const wrong = (answer.tasks as Record<string, unknown>[]).flatMap((task) => {
    const sentence = workKindOf(task);
    const found = workKindErrors(sentence);
    return found.length ? [{ task, sentence, found }] : [];
  });
  return wrong.every((w) => wordCount(w.sentence) >= 15 && w.found.every((e) => e.code !== "work_kind_form")) ? wrong : undefined;
}

/** Asks only for those sentences and puts the new ones into the answer. */
async function correctSentences(model: Model, wrong: NonNullable<ReturnType<typeof correctable>>): Promise<void> {
  const sentences = wrong.map((w, i) => ({ n: i + 1, work_kind: w.sentence, errors: w.found.map((e) => e.text) }));
  const reply = await ask(model, "work_kind", { systemPrompt: WORK_KIND_PROMPT, prompt: JSON.stringify({ sentences }), timeoutMs: SPLIT_TIMEOUT_MS });
  let rows: unknown;
  try {
    rows = jsonObject(reply).sentences;
  } catch {
    return;
  }
  // A sentence without a usable row stays as it was.
  for (const row of Array.isArray(rows) ? rows : []) {
    const { n, work_kind } = (row ?? {}) as Record<string, unknown>;
    const task = wrong[Number(n) - 1]?.task;
    if (task && typeof work_kind === "string" && work_kind) task.work_kind = work_kind;
  }
}

/** The best of up to three answers about one window. An answer that fails its checks is asked again: whole, or its sentences. */
async function splitWindow(model: Model, lines: readonly Line[], body: string, shown: ReadonlySet<string>, current: () => boolean): Promise<Checked | null> {
  let best: Checked | undefined;
  /** The latest answer that could be read, and what it fails. */
  let latest: { reply: Record<string, unknown>; errors: CheckError[] } | undefined;
  let feedback: string[] = [];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (!current()) return null;
    let reply: Record<string, unknown>;
    const wrong = latest && correctable(latest.reply, latest.errors);
    if (wrong) {
      await correctSentences(model, wrong);
      reply = latest!.reply;
    } else {
      let prompt = splitWindowPrompt();
      if (feedback.length) prompt += `Previous response errors to fix:\n${feedback.slice(0, 20).join("\n")}`;
      const answer = await ask(model, "split", { systemPrompt: prompt, prompt: body, timeoutMs: SPLIT_TIMEOUT_MS });
      try {
        reply = jsonObject(answer);
      } catch (e) {
        feedback = [`model failure: ${(e as Error).name}: ${(e as Error).message}`];
        continue;
      }
    }
    const checked = checkSplit(lines, reply, shown);
    if (!best || better(checked, best)) best = checked;
    if (!checked.errors.length) break;
    latest = { reply, errors: checked.errors };
    feedback = checked.errors.map((e) => e.text);
  }
  if (!best) throw Object.assign(new CallError("model_output_invalid", "split", model.provider), { final: true });
  return best;
}

/** A task of an earlier part of the session. Its id in the prompt is `k` and its place in the list, counted from 1. */
export interface KnownTask {
  label: string;
  workKind: string;
  status: "done" | "ongoing";
  /** The end of the last turn that gave it lines. */
  lastAt: number;
}

export interface PartTask {
  /** The index in the given list, null for a new task. */
  known: number | null;
  label: string;
  /** The new lines of the task, in order. */
  ids: string[];
  status: string;
  workKind: string;
  /** A known task by its index in the given list, or a new one by its index in the answer. */
  parent: { known: number } | { part: number } | null;
  /** A new line of the user is in it. */
  byUser: boolean;
}

export interface Split {
  /** The tasks that got new lines, in the order of their first one. */
  tasks: PartTask[];
  /** The checks that the kept answers still fail. */
  errors: CheckError[];
}

/** The finished windows of a split that was cut off, by position. */
export interface KeptWindows {
  get(index: number): Checked | undefined;
  put(index: number, window: Checked): void;
}

/** A known or a new task while the windows add their lines to it. */
interface Folded {
  known: number | null;
  label: string;
  status: string;
  workKind: string;
  lastAt: number;
  ids: string[];
  byUser: boolean;
  parent?: Folded;
}

/** The known tasks that a call shows: open ones first, then the newest, each with its place in the whole list as its id. */
function knownTasks(all: readonly Folded[]): { text: string; shown: Set<string> } {
  const picked = all
    .map((task, at) => ({ task, at }))
    .sort((a, b) => Number(a.task.status === "done") - Number(b.task.status === "done") || b.task.lastAt - a.task.lastAt || b.at - a.at)
    .slice(0, MAX_KNOWN)
    .sort((a, b) => a.at - b.at);
  const rows = picked.map(({ task, at }) => `[k${at + 1}] ${task.status === "done" ? "done" : "open"}: ${short(task.label, 200)} - ${short(task.workKind, 300)}`);
  return { text: rows.length ? `<known_tasks>\n${rows.join("\n")}\n</known_tasks>\n` : "", shown: new Set(picked.map(({ at }) => `k${at + 1}`)) };
}

/** Adds the tasks of one answer to the tasks that are known so far. */
function fold(all: Folded[], shown: ReadonlySet<string>, tasks: readonly SplitTask[], before: readonly KnownTask[], fromUser: ReadonlySet<string>, now: number): void {
  const byId = (id: string) => (shown.has(id) ? all[Number(id.slice(1)) - 1] : undefined);
  const labels = new Map<string, Folded>();
  const placed: [Folded, string][] = [];
  const lined = tasks.filter((task) => task.ids.length);
  const continued = new Set(lined.map((task) => byId(task.continues)));
  const fresh = lined.filter((task) => !byId(task.continues));
  const open = [...shown].map((id) => byId(id)!).filter((task) => task.status !== "done");
  // The model can give an open task again as new. Its exact name leads back to it when only one pair can be meant.
  const byName = new Map<SplitTask, Folded>();
  for (const task of fresh) {
    const [named, second] = open.filter((t) => t.label === task.label);
    // An answer without a label is stored with an empty one, and that is no name.
    if (task.label && named && !second && !continued.has(named) && fresh.filter((t) => t.label === task.label).length === 1) byName.set(task, named);
  }
  for (const task of lined) {
    let own = byId(task.continues) ?? byName.get(task);
    if (!own) all.push((own = { known: null, label: task.label, status: task.status, workKind: task.workKind, lastAt: now, ids: [], byUser: false }));
    own.ids.push(...task.ids);
    own.byUser ||= task.ids.some((id) => fromUser.has(id));
    // A finished task keeps its result until the user says a word about it.
    if (own.known === null || before[own.known]!.status !== "done" || own.byUser) [own.status, own.workKind] = [task.status, task.workKind];
    own.lastAt = now;
    labels.set(task.label, own);
    placed.push([own, task.parent]);
  }
  for (const [own, name] of placed) {
    const parent = name ? (labels.get(name) ?? byId(name)) : undefined;
    if (parent && parent !== own) own.parent ??= parent;
  }
}

/**
 * The tasks that the lines of a part add to: new ones, and known ones that the lines go on with. An answer that fails its
 * checks three times is kept at its best, with the codes of what it fails. Null when `current` says the history is out of date.
 */
export async function splitHistory(
  model: Model,
  lines: readonly Line[],
  current: () => boolean,
  kept?: KeptWindows,
  earlier: { known: readonly KnownTask[]; now: number } = { known: [], now: 0 },
): Promise<Split | null> {
  const mode = lines.some((l) => l.role === "DELEGATE") ? "orchestrator" : "plain";
  const fromUser = new Set(lines.filter((l) => l.role === "USER").map((l) => l.id));
  const all: Folded[] = earlier.known.map((task, at) => ({ ...task, known: at, ids: [], byUser: false }));
  const errors = new Map<string, CheckError>();
  for (let start = 0; start < lines.length; start += MAX_ITEMS) {
    const index = start / MAX_ITEMS;
    const known = knownTasks(all);
    let checked = kept?.get(index);
    if (!checked) {
      const window = lines.slice(start, start + MAX_ITEMS);
      checked = (await splitWindow(model, window, `${known.text}${renderHistory(window, mode)}`, known.shown, current)) ?? undefined;
      // An answer that arrives when the run is over is not kept.
      if (!checked || !current()) return null;
      kept?.put(index, checked);
    }
    fold(all, known.shown, checked.tasks, earlier.known, fromUser, earlier.now);
    for (const e of checked.errors) errors.set(e.text, e);
  }
  const touched = all.filter((task) => task.ids.length);
  for (const task of touched) task.ids = inOrder(task.ids);
  touched.sort((a, b) => lineNumber(a.ids[0]!) - lineNumber(b.ids[0]!));
  const parentOf = (p: Folded | undefined): PartTask["parent"] => (!p ? null : p.known === null ? { part: touched.indexOf(p) } : { known: p.known });
  return {
    tasks: touched.map(({ known, label, ids, status, workKind, parent, byUser }) => ({ known, label, ids, status, workKind, parent: parentOf(parent), byUser })),
    errors: [...errors.values()],
  };
}
