/** Whether a session opened a file of a skill: the scan of its items and the check that they are all there. */

import { describe, expect, it } from "vitest";
import type { TimelineItem, ToolCallItem } from "../device-capture/timeline.js";
import { fileScan, itemsComplete, searchedFiles, type FileState } from "./opened.js";

const PATH = "references/steps.md";
const LINE = "Before the release, run the check of the notes and read what it says.";
const OTHER = 'Put the "summary" of the notes into the file that the team reads first.';
const FILE = `# Steps\nshort line\n  ${LINE}  \n${OTHER}\n`;

let n = 0;
const call = (name: string, args: unknown, over: Partial<ToolCallItem> = {}): ToolCallItem =>
  ({ id: `s${++n}`, type: "tool_call", ts: n, call_id: `c${n}`, name, args, status: "ok", result: "Done.", ...over });
const shell = (command: string, result = "Done.") => call("Bash", { command }, { result });

function state(items: TimelineItem[], content = FILE, complete = true): FileState {
  const scan = fileScan(searchedFiles([{ path: PATH, content }]));
  for (const _ of scan.steps(items)) void _;
  return scan.states(complete)[PATH]!;
}

describe("the state of a file in a session", () => {
  it("is Not known when a tool prints, in JSON, a line that holds a backslash and a letter", () => {
    const line = 'Run the check of the notes with --separator="\\t" and read all that it prints.';
    const printed = JSON.stringify({ out: line });
    expect(state([shell("notes-tool --json", printed)], `# Steps\n${line}\n`)).toBe("Not known");
  });

  it("does not make the lines of a file above the limit of a skill, which is Not known", () => {
    const big = `${LINE}\n`.repeat(200_000);
    const from = performance.now();
    expect(state([shell("ls", "SKILL.md")], big)).toBe("Not known");
    expect(performance.now() - from).toBeLessThan(100);
  });

  it("is Opened after a read of a file without a long line, and Not known after a read of one above the limit", () => {
    const read = () => call("Read", { file_path: `/home/u/skills/notes/${PATH}` }, { result: "1\tx" });
    expect(state([read()], "short\nlines\n")).toBe("Opened");
    expect(state([read()], `${LINE}\n`.repeat(1_000))).toBe("Not known");
  });

  it.each([
    ["the Read tool", call("Read", { file_path: `/home/u/skills/notes/${PATH}` }, { result: "1\tx" })],
    ["cat", shell(`cat /home/u/skills/notes/${PATH}`, FILE)],
    ["head after cd", shell(`cd /home/u/skills/notes && head -5 ${PATH}`, "x")],
    ["a Codex shell", call("shell", { command: ["bash", "-lc", `cat ${PATH}`] }, { result: "x" })],
    ["read_file of Antigravity", call("read_file", { Path: `/home/u/skills/notes/${PATH}` }, { result: "x" })],
  ])("is Opened after %s", (_, item) => {
    expect(state([item])).toBe("Opened");
  });

  it("is Opened after a brace list that names the file", () => {
    expect(state([shell("head -1 references/{steps,other}.md", "x")])).toBe("Opened");
    expect(state([call("shell", { command: ["bash", "-lc", "head -1 references/steps.{md,txt}"] }, { result: "x" })])).toBe("Opened");
  });

  it("is Opened after a brace list inside the name", () => {
    expect(state([shell("head -1 references/ste{ps,am}.md", "x")])).toBe("Opened");
  });

  it("is not changed by a brace list that names no file", () => {
    expect(state([shell("echo steps; echo {a,b}")])).toBe("Not opened");
  });

  it("is not changed by a call that holds the name without its ending and no brace list", () => {
    expect(state([shell("echo the next steps, then stop"), call("Plan", { steps: 2, mode: "a,b" })])).toBe("Not opened");
  });

  it("stays Opened whatever else the session holds", () => {
    const items = [call("Agent", { prompt: "x" }), shell(`wc -c steps.md`), shell(`cat ${PATH}`, FILE)];
    expect(state(items, FILE, false)).toBe("Opened");
  });

  it.each([
    ["find -exec cat", shell("find . -name '*.md' -exec cat {} +", `# Other\n${LINE}\n`)],
    ["a wildcard", shell("cat refer*/*", LINE)],
    ["a script", shell("python3 dump.py", `>>> ${LINE} <<<`)],
    ["JSON escapes", shell("run", JSON.stringify({ text: FILE }))],
    ["JSON escapes of a quote", shell("run", JSON.stringify(OTHER))],
    ["a \\u escape", shell("run", LINE.replace("B", "\\u0042"))],
    ["a line number in front", shell("rg -n check", `3:${LINE}`)],
    ["\\r\\n", shell("run", `a\r\n${LINE.slice(0, 20)}\r${LINE.slice(20)}\r\n`)],
    ["the error of a call", call("Bash", { command: "run" }, { status: "failed", result: undefined, error: `failed at: ${LINE}` })],
  ])("is Not known when the text comes by %s", (_, item) => {
    expect(state([item])).toBe("Not known");
  });

  it.each([
    ["only the name of the file is in a call", shell("wc -c steps.md", "12 steps.md")],
    ["a helper ran", call("Agent", { prompt: "look" })],
    ["a task helper ran", call("Task", { prompt: "look" })],
    ["a message went to a helper", call("SendMessage", { to: "a", message: "go" })],
    ["a workflow ran", call("Workflow", {})],
    ["a Codex helper ran", call("spawn_agent", {})],
    ["input went to a Codex helper", call("send_input", {})],
  ])("is Not known when %s", (_, item) => {
    expect(state([item])).toBe("Not known");
  });

  it("is Not known for a file without a long line, and for a session that is not complete", () => {
    expect(state([shell("ls", "a.md")], "short\nlines\n")).toBe("Not known");
    expect(state([shell("ls", "a.md")], FILE, false)).toBe("Not known");
  });

  it("is Not opened when nothing shows a read", () => {
    const items: TimelineItem[] = [shell("ls", "SKILL.md references"), { id: "m", type: "user_message", ts: 1, text: `${LINE} ${PATH}` }];
    expect(state(items)).toBe("Not opened");
  });

  it("finds a long line in the last line of a very long result, also across the parts of the search", () => {
    const filler = "x".repeat(262_144 - 30);
    expect(state([shell("run", `${filler}${LINE}`)])).toBe("Not known");
    expect(state([shell("run", `${filler}\\\\n${"y\\n".repeat(200_000)}${LINE}`)])).toBe("Not known");
  });

  it.each([
    ["no item", [], false],
    ["an unreadable request", [{ id: "e", type: "error", ts: 1, status: "unreadable", text: "" }], false],
    ["a gap mark after the last normal item", [shell("ls"), { id: "gap", type: "error", ts: 1, status: "gap_missing", text: "" }], false],
    ["a pending call", [call("Bash", {}, { status: "pending", result: undefined })], false],
    ["an HTTP error", [shell("ls"), { id: "e", type: "error", ts: 1, status: 529, text: "" }], true],
    ["an HTTP error as text", [{ id: "e", type: "error", ts: 1, status: "429", text: "" }], true],
  ] as const)("the items of a turn with %s are complete: %s", (_, items, complete) => {
    expect(itemsComplete(items as unknown as TimelineItem[])).toBe(complete);
  });
});

describe("the time of the search", () => {
  function stepTimes(files: { path: string; content: string }[], items: TimelineItem[]) {
    const scan = fileScan(searchedFiles(files));
    const times: number[] = [];
    let at = performance.now();
    for (const _ of scan.steps(items)) {
      times.push(performance.now() - at);
      at = performance.now();
    }
    times.push(performance.now() - at);
    return { times, states: scan.states(true) };
  }
  function search(files: { path: string; content: string }[], items: TimelineItem[]) {
    let { times, states } = stepTimes(files, items);
    for (let run = 1; run < 3 && times.some((t) => t >= 45); run++) {
      const again = stepTimes(files, items).times;
      times = times.map((t, i) => Math.min(t, again[i]!));
    }
    return { longest: times.reduce((a, b) => Math.max(a, b), 0), states: Object.values(states) };
  }
  const files = (count: number, lines: number) =>
    Array.from({ length: count }, (_, f) => ({ path: `references/f${f}.md`, content: Array.from({ length: lines }, (_, l) => `file ${f} line ${l} ${"of the long text ".repeat(4)}`).join("\n") }));
  const NOTHING = "a line of the result that matches nothing\\n";

  it("has no long step for one 10 MB result with the match in the last line", () => {
    const named = files(5, 3);
    const result = `${"x\\n".repeat(3_300_000)}${named.at(-1)!.content.split("\n").at(-1)}`;
    const found = search(named, [shell("run", result)]);
    expect(found.longest).toBeLessThan(45);
    expect(found.states).toEqual(["Not opened", "Not opened", "Not opened", "Not opened", "Not known"]);
  }, 60_000);

  it("has no long step for a 10 MB result that makes almost no characters", () => {
    const named = files(5, 3);
    const found = search(named, [shell("run", `${"\\r".repeat(5_000_000)}${named.at(-1)!.content.split("\n").at(-1)}`)]);
    expect(found.longest).toBeLessThan(45);
    expect(found.states.at(-1)).toBe("Not known");
  }, 60_000);

  it("has no long step for a session of many results", () => {
    const items = [
      ...Array.from({ length: 500 }, (_, i) => shell(`run ${i}`, NOTHING.repeat(100))),
      ...Array.from({ length: 2 }, (_, i) => shell(`all ${i}`, NOTHING.repeat(6_000))),
    ];
    expect(search(files(40, 100), items).longest).toBeLessThan(45);
  }, 60_000);
});
