/** What the model reads of a history, the checks of its answer, and the merge of the windows of a long history. */

import { describe, expect, it } from "vitest";
import type { LLMRunParams } from "../core/types.js";
import { extractCurrentTurnUserMessage } from "../device-capture/l0-extract.js";
import { STAGES } from "./model.js";
import { internalNames, productNames } from "./names.js";
import { SPLIT_PROMPT, SPLIT_SKILL, WORK_KIND_PROMPT } from "./prompts.js";
import { captureTurn, running, scripted, splitByQuestion } from "./run-test-support.js";
import { checkSplit, historyLines, historyLinesAsync, renderHistory, runsOf, splitHistory, type Checked, type KnownTask } from "./split.js";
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

  it("prepares the same lines in the same order without exposing secrets", async () => {
    const items = [
      text("user_message", "question https://example.test/?api_key=secret-text <system-reminder>hidden</system-reminder>"),
      text("assistant_message", "answer"),
      text("reasoning", "thinking"),
      text("user_message", '<paseo-message kind="agent-message" message-id="m1" source-agent-id="a1" source-agent-title="Run" length="3"/>'),
      text("system_message", "not shown"),
      call("Bash", { command: "tool --token secret-value" }),
      call("create_agent", { title: "helper" }),
      call("Agent", { description: "search" }),
    ];

    await expect(historyLinesAsync(items, () => 51)).resolves.toEqual(historyLines(items));
    const texts = (await historyLinesAsync(items, () => 51)).map((line) => line.text).join("\n");
    expect(texts).not.toContain("secret-text");
    expect(texts).not.toContain("secret-value");
  });

  it("gives other Core work a turn while preparing lines", async () => {
    let turns = 0;
    let active = true;
    const tick = () => {
      if (!active) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);

    await historyLinesAsync(Array.from({ length: 4 }, (_, i) => text("user_message", `line ${i}`)), () => 0);
    active = false;

    expect(turns).toBeGreaterThan(0);
  });

  it("gives other Core work more than one turn as line preparation passes 50 ms", async () => {
    let now = 0;
    let turns = 0;
    let active = true;
    const tick = () => {
      if (!active) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);

    await historyLinesAsync(Array.from({ length: 4 }, (_, i) => text("user_message", `line ${i}`)), () => (now += 51));
    active = false;

    expect(turns).toBeGreaterThan(1);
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
  it("is split in windows of 500 lines, and a task that goes on in the next window is one task", async () => {
    const lines = historyLines(Array.from({ length: 900 }, (_, i) => text(i ? "assistant_message" : "user_message", `line ${i}`)));
    const bodies: string[] = [];
    const run = async (p: LLMRunParams) => {
      bodies.push(p.prompt);
      const ids = [...p.prompt.matchAll(/^\[(t\d+)\]/gm)].map((m) => m[1]!);
      const continues = p.prompt.includes("[k1] done: fix the build") ? "k1" : "";
      return JSON.stringify({ tasks: [{ label: "fix the build", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: KIND, continues }] });
    };
    const split = await splitHistory({ llm: { run }, provider: "openai" }, lines, () => true);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toContain("<known_tasks>");
    expect(bodies[1]).toContain(`<known_tasks>\n[k1] done: fix the build - ${KIND}\n</known_tasks>`);
    expect(bodies[1]).toContain("[t501] ASSISTANT: line 500");
    expect(bodies[1]).not.toContain("[t500]");
    expect(split!.errors).toEqual([]);
    expect(split!.tasks.map((t) => [t.known, t.label, t.ids.length, runsOf(t.ids)])).toEqual([[null, "fix the build", 900, [["t1", "t900"]]]]);
  });

  it("joins a task of the next window to the open task with exactly its name, also when the answer does not say so", async () => {
    const lines = historyLines(Array.from({ length: 600 }, (_, i) => text(i ? "assistant_message" : "user_message", `line ${i}`)));
    let calls = 0;
    const run = async (p: LLMRunParams) => {
      const ids = [...p.prompt.matchAll(/^\[(t\d+)\]/gm)].map((m) => m[1]!);
      return JSON.stringify({ tasks: [{ label: "fix the build", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: calls++ ? "done" : "ongoing", pattern: "execution", work_kind: KIND, continues: "" }] });
    };
    const split = await splitHistory({ llm: { run }, provider: "openai" }, lines, () => true);
    expect(split!.tasks.map((t) => [t.known, t.label, t.ids.length, t.status])).toEqual([[null, "fix the build", 600, "done"]]);
  });

  it("folds a kept window from its stored answer", async () => {
    const lines = historyLines(Array.from({ length: 501 }, (_, i) => text(i ? "assistant_message" : "user_message", `line ${i}`)));
    const run = async (p: LLMRunParams) => {
      const ids = [...p.prompt.matchAll(/^\[(t\d+)\]/gm)].map((m) => m[1]!);
      return JSON.stringify({ tasks: [{ label: "later", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: KIND, continues: "k1" }] });
    };
    const first = { label: "kept", ids: ["t1"], parent: "", status: "ongoing", pattern: "execution", workKind: KIND, continues: "" };
    const windows = new Map<number, Checked>([[0, { tasks: [first], errors: [], covered: 1 }]]);
    const split = await splitHistory({ llm: { run }, provider: "openai" }, lines, () => true, { get: (i) => windows.get(i), put: (i, w) => void windows.set(i, w) });
    expect(split!.tasks.map((t) => [t.label, t.ids, t.status])).toEqual([["kept", ["t1", "t501"], "done"]]);
  });
});

describe("a part with known tasks", () => {
  const known = (label: string, over: Partial<KnownTask> = {}): KnownTask => ({ label, workKind: KIND, status: "done", lastAt: 100, ...over });
  const entry = (label: string, segments: string[], over: Record<string, unknown> = {}) => ({ label, segments, parent_task: "", status: "done", pattern: "execution", work_kind: KIND, continues: "", ...over });
  const NEW_KIND = `${KIND} once more`;

  /** The model gives the answers in this order, the last one again and again. */
  async function part(lines: ReturnType<typeof historyLines>, before: KnownTask[], ...answers: unknown[][]) {
    const calls: LLMRunParams[] = [];
    const run = async (p: LLMRunParams) => (calls.push(p), JSON.stringify({ tasks: answers[calls.length - 1] ?? answers.at(-1) }));
    const split = (await splitHistory({ llm: { run }, provider: "openai" }, lines, () => true, undefined, { known: before, now: 500 }))!;
    return { split, calls, codes: split.errors.map((e) => e.code) };
  }

  it("starts the system prompt with the text of today when no task is known", async () => {
    const { calls } = await part(historyLines([text("user_message", "one")]), [], [entry("a", ["t1"])]);
    expect(calls[0]!.systemPrompt!.startsWith(`${SPLIT_PROMPT}\n${SPLIT_SKILL}\n`)).toBe(true);
    expect(calls[0]!.prompt.startsWith("<mode>plain</mode>\n<history>")).toBe(true);
  });

  it("shows the known tasks before the new lines, and no old line", async () => {
    const lines = historyLines([text("user_message", "three")]);
    const before = [known("add the login page"), known("fix the\nbuild", { status: "ongoing" })];
    const { calls } = await part(lines, before, [entry("a", ["t1"])]);
    expect(calls[0]!.prompt.startsWith(`<known_tasks>\n[k1] done: add the login page - ${KIND}\n[k2] open: fix the build - ${KIND}\n</known_tasks>\n<mode>plain</mode>`)).toBe(true);
    expect([...calls[0]!.prompt.matchAll(/^\[t\d+\]/gm)]).toHaveLength(1);
  });

  it("gives one task, not two, when new lines go on with an open task", async () => {
    const lines = historyLines([text("user_message", "go on"), text("assistant_message", "done")]);
    const { split, codes } = await part(lines, [known("fix the build", { status: "ongoing" })], [entry("other words", ["t1-t2"], { continues: "k1", work_kind: NEW_KIND })]);
    expect(codes).toEqual([]);
    expect(split.tasks).toEqual([{ known: 0, label: "fix the build", ids: ["t1", "t2"], status: "done", workKind: NEW_KIND, parent: null, byUser: true }]);
  });

  it("takes the new status of a finished task when the user adds a word, and only the lines when no user does", async () => {
    const answer = [entry("x", ["t1-t2"], { continues: "k1", status: "ongoing", work_kind: NEW_KIND })];
    const user = await part(historyLines([text("user_message", "that is wrong"), text("assistant_message", "looking")]), [known("fix")], answer);
    expect(user.split.tasks[0]).toMatchObject({ known: 0, status: "ongoing", workKind: NEW_KIND, byUser: true });
    const agent = await part(historyLines([text("user_message", "<task-notification>ran</task-notification>"), text("assistant_message", "noted")]), [known("fix")], answer);
    expect(agent.split.tasks[0]).toMatchObject({ known: 0, status: "done", workKind: KIND, byUser: false, ids: ["t1", "t2"] });
  });

  it("gives a task the parent that it names by label or by id", async () => {
    const lines = historyLines([text("user_message", "one"), text("user_message", "two"), text("user_message", "three")]);
    const before = [known("older")];
    const { split, codes } = await part(lines, before, [entry("a", ["t1"]), entry("b", ["t2"], { parent_task: "a" }), entry("c", ["t3"], { parent_task: "k1" })]);
    expect(codes).toEqual([]);
    expect(split.tasks.map((t) => t.parent)).toEqual([null, { part: 0 }, { known: 0 }]);
  });

  it.each([
    ["an id that was not shown", [entry("a", ["t1"], { continues: "k9" })], "continues_unknown", "task 1: unknown known task k9"],
    ["two tasks with one id", [entry("a", ["t1"], { continues: "k1" }), entry("b", ["t2"], { continues: "k1" })], "continues_duplicated", "task 2: k1 continued by task 1 already"],
  ])("asks again for %s and keeps the best answer after three", async (_what, answer, code, message) => {
    const lines = historyLines([text("user_message", "one"), text("user_message", "two")]);
    const { calls, codes } = await part(lines, [known("fix")], answer);
    expect(calls).toHaveLength(3);
    expect(calls[1]!.systemPrompt).toContain(`Previous response errors to fix:\n${message}`);
    expect(codes).toContain(code);
  });

  it("shows 50 of 60 tasks, with an old open one, and keeps their ids", async () => {
    const before = Array.from({ length: 60 }, (_, i) => known(`task ${i + 1}`, { lastAt: i, ...(i === 2 ? { status: "ongoing" } : {}) }));
    const { calls, split } = await part(historyLines([text("user_message", "go on")]), before, [entry("x", ["t1"], { continues: "k3" })]);
    const shown = [...calls[0]!.prompt.matchAll(/^\[k(\d+)\] \w+: task (\d+)/gm)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(shown).toHaveLength(50);
    expect(shown.every(([id, task]) => id === task)).toBe(true);
    expect(shown.map(([id]) => id)).toEqual([3, ...Array.from({ length: 49 }, (_, i) => 12 + i)]);
    expect(split.tasks[0]).toMatchObject({ known: 2, label: "task 3" });
  });

  const open = (label: string, over: Partial<KnownTask> = {}) => known(label, { status: "ongoing", ...over });
  const two = () => historyLines([text("user_message", "one"), text("user_message", "two")]);

  it("takes a new task with exactly the name of one open task as more of that task", async () => {
    const { split, codes } = await part(two(), [known("older"), open("fix the build")], [entry("fix the build", ["t1-t2"], { work_kind: NEW_KIND })]);
    expect(codes).toEqual([]);
    expect(split.tasks).toEqual([{ known: 1, label: "fix the build", ids: ["t1", "t2"], status: "done", workKind: NEW_KIND, parent: null, byUser: true }]);
  });

  it("joins an open task by its exact name when continues names an unknown id", async () => {
    const { calls, split, codes } = await part(two(), [open("fix the build")], [entry("fix the build", ["t1-t2"], { continues: "k9" })]);
    expect(calls).toHaveLength(3);
    expect(split.tasks[0]).toMatchObject({ known: 0, label: "fix the build" });
    expect(codes).toContain("continues_unknown");
  });

  it("leads a task under a joined task to the known task", async () => {
    const { split, codes } = await part(two(), [open("fix the build")], [entry("fix the build", ["t1"]), entry("write the test", ["t2"], { parent_task: "fix the build" })]);
    expect(codes).toEqual([]);
    expect(split.tasks.map((t) => [t.known, t.parent])).toEqual([[0, null], [null, { known: 0 }]]);
  });

  it.each([
    ["the known task is done", [known("fix the build")], [entry("fix the build", ["t1-t2"])], [null]],
    ["another task of the answer goes on with it", [open("fix the build")], [entry("x", ["t1"], { continues: "k1" }), entry("fix the build", ["t2"])], [0, null]],
    ["two open tasks have the name", [open("fix the build"), open("fix the build")], [entry("fix the build", ["t1-t2"])], [null]],
    ["two new tasks have the name", [open("fix the build")], [entry("fix the build", ["t1"]), entry("fix the build", ["t2"])], [null, null]],
    ["the name has other capitals", [open("fix the build")], [entry("Fix the build", ["t1-t2"])], [null]],
    ["the name has a space more", [open("fix the build")], [entry("fix the build ", ["t1-t2"])], [null]],
    ["both have no name", [open("")], [entry("", ["t1-t2"])], [null]],
  ])("keeps a new task new when %s", async (_what, before, answer, expected) => {
    const { split } = await part(two(), before, answer);
    expect(split.tasks.map((t) => t.known)).toEqual(expected);
  });

  it("keeps a new task new when the open task with its name was not shown", async () => {
    // Fifty newer open tasks fill the list, so the oldest one is the 51st.
    const before = Array.from({ length: 51 }, (_, i) => open(`task ${i + 1}`, { lastAt: i }));
    const { calls, split } = await part(two(), before, [entry("task 1", ["t1-t2"])]);
    expect(calls[0]!.prompt).not.toContain("[k1] ");
    expect(split.tasks.map((t) => t.known)).toEqual([null]);
  });
});

describe("the role of a message", () => {
  /** What the capture makes of one user message, and the lines that the model reads of it. */
  const roleOf = (typed: string) => {
    const captured = extractCurrentTurnUserMessage([{ role: "user", content: [{ type: "text", text: typed }] }]);
    return captured ? historyLines([text("user_message", captured.content)]).map((l) => l.role) : [];
  };
  const tag = (kind: string) => `<paseo-message kind="${kind}" message-id="m1" source-agent-id="a1" source-agent-title="Run A > B" length="3"/>`;

  it.each([
    ["a message of another agent", `Do the next step.\n\n${tag("agent-message")}`],
    ["a notice of an agent", `The agent stopped. ${tag("agent-notification")}`],
    ["a timer", `${tag("schedule")}\nRun the check.`],
    ["a message that arrives in a running turn", `The user sent a new message while you were working:\nStart the run.\n${tag("agent-message")}\n\nAfter your task, decide how to respond.`],
    ["a task notification", "<task-notification>\n<status>completed</status>\n</task-notification>"],
    ["a message of a teammate", '<teammate-message teammate_id="b">ready</teammate-message>'],
    ["a system message of another agent that is not closed", "<paseo-system>wake up"],
    ["a notice of a change request", `A check failed.\n${tag("change-request-update")}`],
    ["a message that a slash command carries", `<command-name>/run</command-name>\n<command-args>Do the next step.\n${tag("agent-message")}</command-args>`],
  ])("is AGENT for %s", (_what, typed) => {
    expect(roleOf(typed)).toEqual(["AGENT"]);
  });

  it("gives no line for a complete system message of another agent", () => {
    expect(roleOf("<paseo-system>wake up</paseo-system>")).toEqual([]);
  });

  it.each([
    ["a plain message", "Please fix the build."],
    ["a quoted tag inside a sentence", `Why does ${tag("agent-message")} show in my history?`],
    ["a tag of another kind", `Note. ${tag("other")}`],
    ["a word that only starts like a tag", "<task-notifications> are too loud"],
  ])("is USER for %s", (_what, typed) => {
    expect(roleOf(typed)).toEqual(["USER"]);
  });

  it("keeps the number and the text of each line", () => {
    const lines = historyLines([text("user_message", `Go. ${tag("agent-message")}`), text("assistant_message", "ok")]);
    expect(lines.map((l) => `${l.id} ${l.role}: ${l.text}`)).toEqual([`t1 AGENT: Go. ${tag("agent-message")}`, "t2 ASSISTANT: ok"]);
    expect(renderHistory(lines, "plain")).toContain("[t1] AGENT: Go. <paseo-message");
  });

  it("keeps as much of a recent agent message as of a recent question", () => {
    const long = `${"word ".repeat(600).trim()}\n${tag("agent-message")}`;
    const rendered = renderHistory(historyLines([text("user_message", long)]), "plain").split("\n").find((row) => row.startsWith("[t1]"))!;
    expect(rendered.startsWith("[t1] AGENT: word")).toBe(true);
    expect(rendered.indexOf("…(+")).toBe("[t1] AGENT: ".length + 2200);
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
      { known: null, label: "alpha", ids: ["t1"], parent: null, status: "done", workKind: FIXED, byUser: true },
      { known: null, label: "bravo", ids: ["t2"], parent: { part: 0 }, status: "ongoing", workKind: KIND, byUser: true },
      { known: null, label: "charlie", ids: ["t3"], parent: null, status: "done", workKind: KIND, byUser: true },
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
