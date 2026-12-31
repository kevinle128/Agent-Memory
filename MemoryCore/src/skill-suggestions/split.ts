/**
 * Splits the history of a session into tasks: what the model reads, the checks of its answer, the retries, and the merge of
 * the windows of a long history.
 */

import { redactSecrets } from "../core/report/llm-error-classifier.js";
import { ask, CallError, jsonObject, type Model } from "./model.js";
import { productNames } from "./names.js";
import { SPLIT_PROMPT, SPLIT_SKILL, WORK_KIND_PROMPT } from "./prompts.js";
import type { SessionItem } from "./worker.js";

const MAX_ITEMS = 800;
const MAX_ATTEMPTS = 3;
/** The newest lines keep more of their text. */
const RECENT_LINES = 60;
/** A split of a long history takes minutes, and it holds nothing but the next session of the search. */
const SPLIT_TIMEOUT_MS = 290_000;

export type Role = "USER" | "ASSISTANT" | "THINKING" | "TOOL" | "DELEGATE" | "INTERNAL SUBAGENT";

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
const DELEGATE_TOOLS = new Set(["create_agent", "send_agent_prompt", "mcp__paseo__create_agent", "mcp__paseo__send_agent_prompt"]);
const SUBAGENT_TOOLS = new Set(["Agent", "SendMessage", "Task", "TaskCreate", "TaskUpdate"]);
/** The argument of a tool call that says what it does. The last is the command of Antigravity. */
const ARG_KEYS = ["title", "description", "command", "cmd", "file_path", "pattern", "skill", "prompt", "message", "query", "CommandLine"];
/** How the JavaScript of the Codex `exec` tool starts before the name of the tool that it calls. */
const SCRIPT_START = /^\s*(?:(?:const|let|var)\s+\w+\s*=\s*|text\(\(?)?(?:await\s+)?tools\./;
/** A flag whose name says that its value is a secret, and that value, also in quotes or in the escaped quotes of a script. */
const SECRET_FLAG = /((?<![\w-])--?[\w-]*(?:password|passwd|passphrase|token|secret|api-key|access-key)[\w-]*(?:=|\s+))(?!--)(\\"[^"\\]*\\"|\\'[^'\\]*\\'|"[^"]*"|'[^']*'|[^\s"'`;|&)}\]]+)/gi;

export function short(value: unknown, limit: number): string {
  const text = (typeof value === "string" ? value : value ? JSON.stringify(value) : "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const chars = Array.from(text);
  return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}…(+${chars.length - limit})`;
}

/** Secrets go before the cut: half a secret fits no pattern. */
function shortArg(value: unknown): string {
  const text = typeof value === "string" ? value : value ? JSON.stringify(value) : "";
  return short(redactSecrets(text.replace(SECRET_FLAG, "$1[redacted]")), 180);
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

/** The messages, reasoning and tool calls of a history, in order. An item with no text of its own is left out. */
export function historyLines(items: readonly SessionItem[]): Line[] {
  const lines: Line[] = [];
  for (const item of items) {
    let role: Role;
    let text: string;
    if (item.type === "tool_call") {
      const summary = argSummary(item.args);
      if (DELEGATE_TOOLS.has(item.name)) [role, text] = ["DELEGATE", `${item.name}: ${summary}`];
      else if (SUBAGENT_TOOLS.has(item.name)) [role, text] = ["INTERNAL SUBAGENT", `${item.name}: ${summary}`];
      else [role, text] = ["TOOL", `${summary ? `${item.name}(${summary})` : item.name || "tool"}${item.status === "failed" ? " [failed]" : ""}`];
    } else if (item.type === "user_message" || item.type === "assistant_message" || item.type === "reasoning") {
      role = item.type === "user_message" ? "USER" : item.type === "assistant_message" ? "ASSISTANT" : "THINKING";
      text = CONTEXT_BLOCKS.reduce((t, block) => t.replace(block, ""), item.text).trim();
    } else continue;
    if (text) lines.push({ id: `t${lines.length + 1}`, role, text: redactSecrets(text), item });
  }
  return lines;
}

export function renderHistory(lines: readonly Line[], mode: "plain" | "orchestrator"): string {
  const recent = Math.max(0, lines.length - RECENT_LINES);
  return [
    `<mode>${mode}</mode>`,
    "<history>",
    "## Older items",
    ...lines.slice(0, recent).map((l) => `[${l.id}] ${l.role}: ${short(l.text, 500)}`),
    "",
    "## Recent items",
    ...lines.slice(recent).map((l) => `[${l.id}] ${l.role}: ${short(l.text, l.role === "USER" ? 2200 : 1400)}`),
    "</history>",
  ].join("\n");
}

export interface SplitTask {
  label: string;
  /** The lines of the task, in the order its answer gave them. */
  ids: string[];
  parent: string;
  status: string;
  pattern: string;
  workKind: string;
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

/** The checks of an answer against the lines it was asked about. */
export function checkSplit(lines: readonly Line[], answer: Record<string, unknown>): Checked {
  const ids = lines.map((l) => l.id);
  const position = new Map(ids.map((id, i) => [id, i]));
  const seen = new Map<string, number>();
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
    const parent = typeof task.parent_task === "string" ? task.parent_task : "";
    if (parent && !labels.has(parent)) fail("parent_unknown", `unknown parent ${parent}`);
    if (parent && parent === task.label) fail("parent_self", "self parent");
    const pattern = String(task.pattern);
    if (pattern !== "execution" && pattern !== "coordination") fail("pattern_invalid", "invalid pattern");
    const status = String(task.status);
    if (status !== "done" && status !== "ongoing") fail("status_invalid", "invalid status");
    const workKind = workKindOf(task);
    for (const e of workKindErrors(workKind)) fail(e.code, e.text);
    tasks.push({ label: typeof task.label === "string" ? task.label : "", ids: own, parent, status, pattern, workKind });
  });
  if (firsts.some((v, i) => i > 0 && v < firsts[i - 1]!)) errors.push({ code: "tasks_not_in_order", text: "tasks are not listed in start order" });
  return { tasks, errors: [...new Map(errors.map((e) => [e.text, e])).values()], covered: seen.size };
}

/** How alike two labels are, from 0 to 1: twice the length of their common blocks over their total length. */
export function similarity(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  const matched = (al: number, ah: number, bl: number, bh: number): number => {
    let size = 0;
    let atA = al;
    let atB = bl;
    let row = new Map<number, number>();
    for (let i = al; i < ah; i++) {
      const next = new Map<number, number>();
      for (let j = bl; j < bh; j++) {
        if (x[i] !== y[j]) continue;
        const k = (row.get(j - 1) ?? 0) + 1;
        next.set(j, k);
        if (k > size) [size, atA, atB] = [k, i - k + 1, j - k + 1];
      }
      row = next;
    }
    return size ? size + matched(al, atA, bl, atB) + matched(atA + size, ah, atB + size, bh) : 0;
  };
  return x.length + y.length ? (2 * matched(0, x.length, 0, y.length)) / (x.length + y.length) : 1;
}

const lineNumber = (id: string) => Number(id.slice(1));
const inOrder = (ids: Iterable<string>) => [...new Set(ids)].sort((a, b) => lineNumber(a) - lineNumber(b));

/** Tasks of two windows are one task when their lines overlap or their labels are nearly the same. */
export function mergeTasks(windows: readonly SplitTask[][]): SplitTask[] {
  const merged: SplitTask[] = [];
  for (const task of windows.flat()) {
    if (!task.ids.length) continue;
    let best: SplitTask | undefined;
    let bestScore = 0;
    for (const have of merged) {
      const overlap = task.ids.some((id) => have.ids.includes(id));
      const alike = similarity(task.label.toLowerCase(), have.label.toLowerCase());
      const score = (overlap ? 1 : 0) + alike;
      if (score > bestScore && (overlap || alike >= 0.8)) [best, bestScore] = [have, score];
    }
    if (best) best.ids = inOrder([...best.ids, ...task.ids]);
    else merged.push({ ...task, ids: inOrder(task.ids) });
  }
  return merged.sort((a, b) => lineNumber(a.ids[0]!) - lineNumber(b.ids[0]!));
}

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

/** The split prompt with the split skill. An empty skill leaves the prompt, and so its version, as they are. */
export const splitPrompt = (): string => (SPLIT_SKILL ? `${SPLIT_PROMPT}\n${SPLIT_SKILL}` : SPLIT_PROMPT);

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
async function splitWindow(model: Model, lines: readonly Line[], body: string, current: () => boolean): Promise<Checked | null> {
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
    const checked = checkSplit(lines, reply);
    if (!best || better(checked, best)) best = checked;
    if (!checked.errors.length) break;
    latest = { reply, errors: checked.errors };
    feedback = checked.errors.map((e) => e.text);
  }
  if (!best) throw Object.assign(new CallError("model_output_invalid", "split", model.provider), { final: true });
  return best;
}

export interface Split {
  tasks: SplitTask[];
  /** The checks that the kept answers still fail. */
  errors: CheckError[];
}

/** The finished windows of a split that was cut off, by position. */
export interface KeptWindows {
  get(index: number): Checked | undefined;
  put(index: number, window: Checked): void;
}

/**
 * The tasks of a history. An answer that fails its checks three times is kept at its best, with the codes of what it fails.
 * Null when `current` says the history is out of date.
 */
export async function splitHistory(model: Model, lines: readonly Line[], current: () => boolean, kept?: KeptWindows): Promise<Split | null> {
  const mode = lines.some((l) => l.role === "DELEGATE") ? "orchestrator" : "plain";
  const windows: Checked[] = [];
  for (let start = 0; start < lines.length; start += MAX_ITEMS) {
    const index = start / MAX_ITEMS;
    let checked = kept?.get(index);
    if (!checked) {
      const window = lines.slice(start, start + MAX_ITEMS);
      checked = (await splitWindow(model, window, renderHistory(window, mode), current)) ?? undefined;
      // An answer that arrives when the run is over is not kept.
      if (!checked || !current()) return null;
      kept?.put(index, checked);
    }
    windows.push(checked);
  }
  const tasks = mergeTasks(windows.map((w) => w.tasks));
  const whole = checkSplit(lines, {
    tasks: tasks.map((t) => ({ label: t.label, parent_task: t.parent, status: t.status, pattern: t.pattern, work_kind: t.workKind, segments: runsOf(t.ids).map(([a, b]) => `${a}-${b}`) })),
  });
  const errors = [...whole.errors, ...windows.flatMap((w) => w.errors)];
  return { tasks: whole.tasks, errors: [...new Map(errors.map((e) => [e.text, e])).values()] };
}
