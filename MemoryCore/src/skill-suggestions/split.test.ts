/** What the model reads of a history, the checks of its answer, and the merge of the windows of a long history. */

import { describe, expect, it } from "vitest";
import type { LLMRunParams } from "../core/types.js";
import { internalNames, productNames } from "./names.js";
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

  it("numbers the messages, reasoning and tool calls that have text, and names who did each", () => {
    expect(historyLines(items).map((l) => `${l.id} ${l.role}: ${l.text}`)).toEqual([
      "t1 USER: fix the  build",
      "t2 THINKING: look at the log",
      "t3 TOOL: Bash(npm test) [failed]",
      "t4 TOOL: run_command(ls -la)",
      "t5 DELEGATE: create_agent: helper",
      "t6 INTERNAL SUBAGENT: Agent: search the code",
      "t7 TOOL: Read",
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
