/** What the model reads of a history, the checks of its answer, and the merge of the windows of a long history. */

import { describe, expect, it } from "vitest";
import type { LLMRunParams } from "../core/types.js";
import { STAGES } from "./model.js";
import { internalNames, productNames } from "./names.js";
import { WORK_KIND_PROMPT } from "./prompts.js";
import { captureTurn, running, scripted, splitByQuestion } from "./run-test-support.js";
import { checkSplit, historyLines, renderHistory, runsOf, similarity, splitHistory } from "./split.js";
import type { SessionItem } from "./worker.js";

const KIND = "Diagnose a failing build: read the logs, find the root cause, patch the code and verify; most effort: tracing the cause across two modules";

let n = 0;
const text = (type: "user_message" | "assistant_message" | "reasoning" | "system_message", value: string): SessionItem => ({ id: `s${++n}.0`, ts: 0, type, text: value, call: `c${n}`, key: `k${n}`, turn: "t1" });
const call = (name: string, args: unknown, status: "ok" | "failed" = "ok"): SessionItem => ({ id: `s${++n}.0`, ts: 0, type: "tool_call", call_id: `c${n}`, name, args, status, call: `c${n}`, key: `k${n}`, turn: "t1" });

describe("the history the model reads", () => {
  const items = [
    text("user_message", "fix the <system-reminder>secret note</system-reminder> build"),
    text("reasoning", "look at the log"),
    text("assistant_message", "<environment_context>cwd</environment_context>"),
    text("system_message", "retrying"),
    call("Bash", { command: "npm test" }, "failed"),
    call("run_command", { CommandLine: "ls -la" }),
    call("create_agent", { title: "helper" }),
    call("Agent", { description: "search the code" }),
    call("Read", "not json"),
  ];

  const shown = (name: string, args: unknown) => historyLines([call(name, args)])[0]!.text;

  it.each([
    ["an exec script", 'const r = await tools.exec_command({cmd:"npm test"}); text(r.output)', 'exec(exec_command({cmd:"npm test"}); text(r.output))'],
    ["an exec script without a start", 'exec_command({cmd:"npm test"})', 'exec(exec_command({cmd:"npm test"}))'],
    ["a cmd field", '{"cmd": "npm test"}', "exec(npm test)"],
    ["a patch", "*** Begin Patch\n*** Add File: notes.md", "exec(*** Begin Patch *** Add File: notes.md)"],
  ])("shows the command of %s", (_what, args, expected) => {
    expect(shown("exec", args)).toBe(expected);
  });

  it("shows no part of a key that crosses the cut of the line", () => {
    const key = "sk-invented0123456789abcdef";
    const before = "ab ".repeat(57);
    const line = shown("exec", { cmd: `${before}${key}` });
    expect(line).not.toContain("sk-inv");
    expect(line).toContain(before);
  });

  it.each([
    ["--api-key abc next", "--api-key [redacted] next"],
    ["--password 'two words' next", "--password [redacted] next"],
    ['--client-secret "a1" next', "--client-secret [redacted] next"],
    ["--token=abc next", "--token=[redacted] next"],
    ["--db-passwd abc; next", "--db-passwd [redacted]; next"],
    ['--passphrase \\"a b\\" next', "--passphrase [redacted] next"],
    ["--access-key abc next", "--access-key [redacted] next"],
    ["--password --verbose next", "--password --verbose next"],
  ])("does not show the value after a flag that names a secret: %s", (written, expected) => {
    expect(shown("Bash", { command: `tool ${written}` })).toBe(`Bash(tool ${expected})`);
  });

  it.each(["git log --oneline -5 | head", "echo the ci-token expired"])("keeps the line of a command without a secret: %s", (command) => {
    expect(shown("Bash", { command })).toBe(`Bash(${command})`);
  });

  it("numbers the messages, reasoning and tool calls that have text, and names who did each", () => {
    expect(historyLines(items).map((l) => `${l.id} ${l.role}: ${l.text}`)).toEqual([
      "t1 USER: fix the  build",
      "t2 THINKING: look at the log",
      "t3 TOOL: Bash(npm test) [failed]",
      "t4 TOOL: run_command(ls -la)",
      "t5 DELEGATE: create_agent: helper",
      "t6 INTERNAL SUBAGENT: Agent: search the code",
      "t7 TOOL: Read(not json)",
    ]);
  });

  it("keeps less text of an older line than of a recent one, and most of a recent question", () => {
    const words = "word ".repeat(600).trim();
    const cut = (limit: number) => `${words.slice(0, limit)}…(+${words.length - limit})`;
    const long = Array.from({ length: 61 }, (_, i) => text(i === 0 || i === 60 ? "user_message" : "assistant_message", words));
    const rendered = renderHistory(historyLines(long), "plain").split("\n");
    expect(rendered.slice(0, 4)).toEqual(["<mode>plain</mode>", "<history>", "## Older items", `[t1] USER: ${cut(500)}`]);
    expect(rendered[6]).toBe(`[t2] ASSISTANT: ${cut(1400)}`);
    expect(rendered.at(-2)).toBe(`[t61] USER: ${cut(2200)}`);
    expect(rendered.at(-1)).toBe("</history>");
  });
});

describe("the checks of an answer", () => {
  const lines = historyLines([text("user_message", "one"), text("assistant_message", "two"), text("user_message", "three")]);
  const task = (over: Record<string, unknown>) => ({ label: "a", segments: ["t1-t2"], parent_task: "", status: "done", pattern: "execution", work_kind: KIND, ...over });
  const codes = (tasks: unknown) => checkSplit(lines, { tasks }).errors.map((e) => e.code);

  it("passes a whole answer", () => {
    expect(checkSplit(lines, { tasks: [task({}), task({ label: "b", segments: ["t3"], parent_task: "a" })] })).toMatchObject({ errors: [], covered: 3 });
  });

  it.each([
    ["tasks that are no list", { x: 1 }, ["tasks_not_array"]],
    ["a span of an unknown line", [task({ segments: ["t9"] })], ["span_unknown"]],
    ["a reversed span", [task({ segments: ["t2-t1"] })], ["span_reversed"]],
    ["a line in two tasks", [task({}), task({ label: "b", segments: ["t2"] })], ["item_duplicated"]],
    ["an unknown parent", [task({ parent_task: "z" })], ["parent_unknown"]],
    ["a task that is its own parent", [task({ parent_task: "a" })], ["parent_self"]],
    ["an unknown pattern and status", [task({ pattern: "x", status: "y" })], ["pattern_invalid", "status_invalid"]],
    ["tasks out of start order", [task({ segments: ["t3"] }), task({ label: "b" })], ["tasks_not_in_order"]],
    ["a short work_kind", [task({ work_kind: "Fix: it; most effort: it" })], ["work_kind_words"]],
    ["a work_kind that is not English", [task({ work_kind: `${KIND} lỗi` })], ["work_kind_not_english"]],
    ["a work_kind with a number", [task({ work_kind: `${KIND} of 12` })], ["work_kind_number"]],
    ["a work_kind that names a product", [task({ work_kind: `${KIND} on GitHub` })], ["work_kind_names"]],
    ["a work_kind without its two clauses", [task({ work_kind: KIND.replace(/[:;]/g, "").replace("most effort", "") })], ["work_kind_form"]],
  ])("finds %s", (_what, tasks, expected) => {
    expect(codes(tasks)).toEqual(expected);
  });

  it("knows what points at one machine, person or ticket, and lets public terms pass", () => {
    expect(internalNames("see https://a.example, /Users/x, /home/y, 10.0.0.1, a.b@c.io and ZZ-42")).toEqual(["https://", "/Users/", "/home/", "10.0.0.1", "a.b@c.io", "ZZ-42"]);
    expect(internalNames("sha-256 and utf-8 text on github, step-2 of a round-3")).toEqual([]);
    expect(productNames("a Claude helper on GitLab")).toEqual(["Claude", "GitLab"]);
  });
});

describe("a long history", () => {
  it("compares labels by the share of characters in their common blocks", () => {
    expect(similarity("fix the failing build", "fix a failing build")).toBeCloseTo(0.9, 10);
    expect(similarity("add the login page", "add a login page to the panel")).toBeCloseTo(0.6382978723404256, 10);
    expect(similarity("release the chat plugin", "review the chat plugin")).toBeCloseTo(0.8444444444444444, 10);
    expect(similarity("abcabc", "cbacba")).toBe(0.5);
    expect(similarity("", "")).toBe(1);
    expect(runsOf(["t4", "t1", "t2"])).toEqual([["t1", "t2"], ["t4", "t4"]]);
  });

  it("is split in windows of 800 lines, and a task that goes on in the next window is one task", async () => {
    const lines = historyLines(Array.from({ length: 801 }, (_, i) => text(i ? "assistant_message" : "user_message", `line ${i}`)));
    const bodies: string[] = [];
    const run = async (p: LLMRunParams) => {
      bodies.push(p.prompt);
      const ids = [...p.prompt.matchAll(/^\[(t\d+)\]/gm)].map((m) => m[1]!);
      return JSON.stringify({ tasks: [{ label: "fix the build", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: KIND }] });
    };
    const split = await splitHistory({ llm: { run }, provider: "openai" }, lines, () => true);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain("[t801] ASSISTANT: line 800");
    expect(bodies[1]).not.toContain("[t800]");
    expect(split!.errors).toEqual([]);
    expect(split!.tasks.map((t) => [t.label, t.ids.length, runsOf(t.ids)])).toEqual([["fix the build", 801, [["t1", "t801"]]]]);
  });
});

describe("an answer whose only errors are in work_kind sentences", () => {
  const lines = historyLines([text("user_message", "one"), text("user_message", "two"), text("user_message", "three")]);
  /** 36 words, and then a product name: each fails one check. */
  const LONG = `${KIND}${" again".repeat(12)}`;
  const NAMED = `${KIND} on GitHub`;
  const FIXED = `${KIND} again`;
  const TOO_LONG = "work_kind must contain 15-35 words, got 36";
  const task = (label: string, id: string, work_kind: unknown, over: Record<string, unknown> = {}) => ({ label, segments: [id], parent_task: "", status: "done", pattern: "execution", work_kind, ...over });
  const answer = (first: unknown, third: unknown) =>
    JSON.stringify({ tasks: [task("alpha", "t1", first), task("bravo", "t2", KIND, { parent_task: "alpha", status: "ongoing" }), task("charlie", "t3", third, { pattern: "coordination" })] });
  const sentences = (...list: [unknown, unknown][]) => JSON.stringify({ sentences: list.map(([n, work_kind]) => ({ n, work_kind })) });
  const sent = (call: LLMRunParams) => JSON.parse(call.prompt) as unknown;

  /** The model gives the answers in this order, the last one again and again. */
  async function splitWith(...answers: string[]) {
    const calls: LLMRunParams[] = [];
    const run = async (p: LLMRunParams) => (calls.push(p), answers[calls.length - 1] ?? answers.at(-1)!);
    const split = (await splitHistory({ llm: { run }, provider: "openai" }, lines, () => true))!;
    return { split, calls, steps: calls.map((c) => c.taskId), codes: split.errors.map((e) => e.code), kinds: split.tasks.map((t) => t.workKind) };
  }

  it("asks only for the wrong sentences and keeps everything else of the answer", async () => {
    const { split, calls, steps } = await splitWith(answer(LONG, NAMED), sentences([1, FIXED], [2, KIND]));
    expect(steps).toEqual([STAGES.split, STAGES.work_kind]);
    expect(calls[1]!.systemPrompt).toBe(WORK_KIND_PROMPT);
    expect(calls[1]!.timeoutMs).toBe(290_000);
    expect(sent(calls[1]!)).toEqual({
      sentences: [
        { n: 1, work_kind: LONG, errors: [TOO_LONG] },
        { n: 2, work_kind: NAMED, errors: ["work_kind contains names: github"] },
      ],
    });
    expect(split.errors).toEqual([]);
    expect(split.tasks).toEqual([
      { label: "alpha", ids: ["t1"], parent: "", status: "done", pattern: "execution", workKind: FIXED },
      { label: "bravo", ids: ["t2"], parent: "alpha", status: "ongoing", pattern: "execution", workKind: KIND },
      { label: "charlie", ids: ["t3"], parent: "", status: "done", pattern: "coordination", workKind: KIND },
    ]);
  });

  it("asks the whole split again when a span is wrong too", async () => {
    const wrong = JSON.stringify({ tasks: [task("alpha", "t9", LONG)] });
    const { calls, steps, codes } = await splitWith(wrong, answer(KIND, KIND));
    expect(steps).toEqual([STAGES.split, STAGES.split]);
    expect(calls[1]!.systemPrompt).toContain(`Previous response errors to fix:\ntask 1: unknown span t9\ntask 1: ${TOO_LONG}`);
    expect(codes).toEqual([]);
  });

  // The small call has no history, so it would have to invent what such a sentence lacks.
  const SHORT = "Fix a bug: read logs, find cause, patch it, verify; most effort: the cause";

  it.each([
    ["empty", ""],
    ["no text", 5],
    ["of 14 words", SHORT],
    ["without its two clauses", LONG.replace(/[:;]/g, "")],
  ])("asks the whole split again when a wrong sentence is %s", async (_what, lacking) => {
    for (const first of [answer(lacking, KIND), answer(LONG, lacking)]) {
      const { steps, codes } = await splitWith(first, answer(KIND, KIND));
      expect([steps, codes]).toEqual([[STAGES.split, STAGES.split], []]);
    }
  });

  it("asks the small call for a sentence of 15 words", async () => {
    const { steps } = await splitWith(answer(SHORT.replace("the cause", "GitHub the cause"), KIND), sentences([1, FIXED]));
    expect(steps).toEqual([STAGES.split, STAGES.work_kind]);
  });

  it("asks the whole split again when a small answer makes a sentence too short", async () => {
    const { calls, steps, codes } = await splitWith(answer(LONG, KIND), sentences([1, SHORT]), answer(KIND, KIND));
    expect(steps).toEqual([STAGES.split, STAGES.work_kind, STAGES.split]);
    expect(calls[2]!.systemPrompt).toContain("Previous response errors to fix:\ntask 1: work_kind must contain 15-35 words, got 14");
    expect(codes).toEqual([]);
  });

  it("asks again with the sentence and the error of the last small answer, three calls in all", async () => {
    const longer = `${LONG} still`;
    const { calls, steps, codes } = await splitWith(answer(LONG, KIND), sentences([1, longer]), sentences([1, FIXED]));
    expect(steps).toEqual([STAGES.split, STAGES.work_kind, STAGES.work_kind]);
    expect(sent(calls[2]!)).toEqual({ sentences: [{ n: 1, work_kind: longer, errors: ["work_kind must contain 15-35 words, got 37"] }] });
    expect(codes).toEqual([]);
  });

  it("keeps the best answer and its codes after the third try", async () => {
    const { steps, codes, kinds } = await splitWith(answer(LONG, NAMED), sentences([1, FIXED], [2, NAMED]), sentences([1, NAMED]), sentences([1, KIND]));
    expect(steps).toHaveLength(3);
    expect(codes).toEqual(["work_kind_names"]);
    expect(kinds).toEqual([FIXED, KIND, NAMED]);
  });

  it.each(["not json", "[]", JSON.stringify({ sentences: "none" })])("counts the small answer %s as a try and asks the small call again", async (unreadable) => {
    const { calls, steps, codes } = await splitWith(answer(LONG, KIND), unreadable, sentences([1, FIXED]));
    expect(steps).toEqual([STAGES.split, STAGES.work_kind, STAGES.work_kind]);
    expect(calls[2]!.prompt).toBe(calls[1]!.prompt);
    expect(codes).toEqual([]);
    const never = await splitWith(answer(LONG, KIND), unreadable);
    expect([never.steps.length, never.codes, never.kinds[0]]).toEqual([3, ["work_kind_words"], LONG]);
  });

  it("leaves a sentence that is missing as it was and ignores a number that was not sent", async () => {
    const small = JSON.stringify({ sentences: [null, { n: 3, work_kind: "not asked for" }, { n: 2, work_kind: KIND }, { n: 1, work_kind: 5 }, { n: 1, work_kind: "" }] });
    const { calls, steps, kinds, codes } = await splitWith(answer(LONG, NAMED), small, sentences([1, FIXED]));
    expect(steps).toHaveLength(3);
    expect(sent(calls[2]!)).toEqual({ sentences: [{ n: 1, work_kind: LONG, errors: [TOO_LONG] }] });
    expect(kinds).toEqual([FIXED, KIND, KIND]);
    expect(codes).toEqual([]);
  });

  it("lets the session wait without a try when the small call meets a quota", async () => {
    const model = scripted({
      split: (p) => splitByQuestion(p.prompt, { work_kind: LONG }),
      work_kind: () => {
        throw Object.assign(new Error("refused"), { statusCode: 429 });
      },
    });
    const h = running(model);
    captureTurn(h, "t1", ["alpha", "looked a1", "looked a2"]);
    await h.due();
    expect(h.state("sess-long")).toMatchObject({ status: "waiting", tries: 0, reason: "provider_quota kind=rate_limit status=429 provider=openai step=work_kind" });
    expect([model.of("split").length, model.of("work_kind").length, h.rows("tasks").length]).toEqual([1, 1, 0]);
  });
});
