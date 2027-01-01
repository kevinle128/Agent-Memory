import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildInventory, SafeError } from "./inventory.js";
import { mask } from "./mask.js";
import { buildPackets, splitSteps } from "./packet.js";
import { parseAnswer } from "./parse.js";
import { examples, exampleCases, temp } from "./test-support.js";

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** One task with one Skill call, its body and the given items before and after them. */
function packetOf(skillText: string, after: Record<string, unknown>[], before: Record<string, unknown>[] = []) {
  const root = temp();
  const data = join(root, "data");
  const tasks = join(root, "tasks");
  mkdirSync(data);
  mkdirSync(tasks);
  const items = [
    ...before,
    { type: "tool_call", name: "Skill", args: JSON.stringify({ skill: "alpha" }), status: "completed", result: "Loaded", call_id: "c1" },
    { type: "user_message", text: `Base directory for this skill: /x/skills/alpha\n\n${skillText}` },
    ...after,
  ].map((item, n) => ({ id: `s${n}.0`, turn: 1, ts: "2030-01-01T00:00:00+00:00", ...item }));
  writeFileSync(join(data, "one.jsonl"), items.map((i) => JSON.stringify(i)).join("\n"));
  writeFileSync(join(data, "one.meta.json"), JSON.stringify({ provider: "claude" }));
  writeFileSync(join(tasks, "one.tasks.json"), JSON.stringify({ items: items.length, tasks: [{ status: "done", items: items.map((_, n) => `t${n + 1}`), skill_events: [] }] }));
  const { rows } = buildInventory(data, tasks);
  const out = join(root, "packets");
  const [size] = buildPackets({ data, tasks, rows, out });
  return { size: size!, text: readFileSync(join(out, rows[0]!.id, "packet.txt"), "utf8"), meta: JSON.parse(readFileSync(join(out, rows[0]!.id, "packet.meta.json"), "utf8")) };
}

describe("skill steps", () => {
  it("starts a step at each heading and top-level list item, and keeps other lines with the step before", () => {
    const skill = ["---", "tags:", "- one", "---", "Intro line.", "# Title", "Text of the title.", "- first", "  - nested", "```sh", "# not a heading", "- not a step", "```", "2. second"].join("\n");
    const { text, steps } = splitSteps(skill);
    expect(steps).toEqual(["S1", "S2", "S3"]);
    expect(text.split("\n").filter((l) => /^\[S\d+\]/.test(l))).toEqual(["[S1] # Title", "[S2] - first", "[S3] 2. second"]);
    expect(text).toContain("Intro line.");
  });

  it("makes one step of a text that has no heading and no list", () => {
    expect(splitSteps("Just do it.\nThen stop.")).toEqual({ text: "[S1] Just do it.\nThen stop.", steps: ["S1"] });
    expect(splitSteps("")).toEqual({ text: "", steps: [] });
  });
});

describe("packets", () => {
  it("shows the line ids of the task and maps each to its item key", () => {
    const { out, ids, meta } = exampleCases();
    const text = readFileSync(join(out, ids.completed, "packet.txt"), "utf8");
    const { lines, items, steps } = meta(ids.completed);
    expect(Object.keys(lines)).toEqual([...text.matchAll(/^\[(t\d+)\] /gm)].map((m) => m[1]));
    expect(lines.t1).toBe("s1.0");
    expect(items[lines.t1!]).toBe("user_message");
    expect(items[lines.t2!]).toBe("tool_call");
    expect(steps).toEqual(["S1", "S2", "S3", "S4"]);
    expect(text).toContain('<skill name="add-changelog-entry">');
  });

  it("names the reason when the load of a row has no history line", () => {
    const data = join(examples, "sessions");
    const tasks = join(examples, "tasks");
    const [row] = buildInventory(data, tasks).rows;
    const build = () => buildPackets({ data, tasks, rows: [{ ...row!, item: "s99.0" }], out: temp() });
    expect(build).toThrow(SafeError);
    expect(build).toThrow("the load of a skill has no history line");
  });

  it("writes a manifest with the sha256 of each packet and of the prompt", () => {
    const { out, ids } = exampleCases();
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(Object.keys(manifest.packets)).toHaveLength(4);
    expect(manifest.packets[ids.abandoned]).toBe(sha(join(out, ids.abandoned, "packet.txt")));
    expect(manifest.prompt).toBe(sha(new URL("./prompt.md", import.meta.url).pathname));
  });

  it("cuts the history at 96,000 characters and the skill text at 12,000, and maps only the lines it shows", () => {
    const many = Array.from({ length: 400 }, (_, n) => ({ type: "assistant_message", text: `line ${n} ${"word ".repeat(150)}` }));
    const { text, meta } = packetOf(`# Long\n${"abc ".repeat(5000)}- late step`, many);
    const history = text.slice(text.indexOf("<mode>"));
    expect(history.length).toBeLessThanOrEqual(96_000);
    expect(history.length).toBeGreaterThan(94_000);
    expect(meta.steps).toEqual(["S1"]);
    expect(text.slice(0, text.indexOf("</skill>")).length).toBeLessThan(12_100);
    expect(Object.keys(meta.lines)).toEqual([...text.matchAll(/^\[(t\d+)\] /gm)].map((m) => m[1]));
  });

  it("keeps the summary of a tool call whose arguments the export cut", () => {
    const args = JSON.stringify({ command: `make release ${"x".repeat(300)}` });
    const { text } = packetOf("# A", [{ type: "tool_call", name: "Bash", args: `${args.slice(0, 60)}… [cut 300 chars]`, status: "completed", result: "", call_id: "c2" }]);
    expect(text).toContain("TOOL: Bash(make release xxx");
  });

  it("refuses a skill body as a correction, because the user did not write it", () => {
    const { meta } = packetOf("# A", [{ type: "user_message", text: "No, run the tests first." }]);
    const answer = (correction: string) => parseAnswer(JSON.stringify({ goal: "yes", follow: "full", note: "n", correction, evidence: ["t1"] }), meta);
    expect(answer("t2")).toMatchObject({ answer: { correctionDropped: true } });
    expect(answer("t2")).not.toHaveProperty("answer.correction");
    expect(answer("t3")).toMatchObject({ answer: { correction: "s2.0", correctionDropped: false } });
  });

  it("masks a secret before the render shortens its line", () => {
    const token = ["ghp", "abcdefghij0123456789"].join("_");
    // The render shortens a tool summary at 180 characters and a recent reply at 1,400: both cuts fall in the token.
    const { text } = packetOf("# A", [
      { type: "tool_call", name: "Bash", args: JSON.stringify({ command: `${"x ".repeat(85)}${token}` }), status: "completed", result: "", call_id: "c2" },
      { type: "assistant_message", text: `${"y ".repeat(695)}${token}` },
    ]);
    expect(text).not.toContain("ghp_abc");
  });

  it("counts only the masked places that the packet shows", () => {
    const hidden = ["sk", "live", "Abc123Def456Ghi789"].join("-");
    const { meta } = packetOf("# A", [{ type: "tool_call", name: "Bash", args: JSON.stringify({ command: "ls" }), status: "completed", result: hidden, call_id: "c2" }]);
    expect(meta.masked).toBe(0);
  });

  it("masks secrets in the skill and in the history, counts them, and keeps no value", () => {
    // Invented values, built in parts so that no scanner reads this file as a leak.
    const key = ["sk", "live", "Abc123Def456Ghi789"].join("-");
    const password = "DB_PASSWORD=" + "hunter2-invented";
    const { text, meta, size } = packetOf(`# A\n- use ${key}`, [{ type: "assistant_message", text: `export ${password} now` }]);
    expect(text).not.toContain(key);
    expect(text).not.toContain("hunter2");
    expect(meta.masked).toBe(text.split("[redacted]").length - 1);
    // The skill block, the saved body in the history, and the password.
    expect(meta.masked).toBe(3);
    expect(size.masked).toBe(meta.masked);
    expect(JSON.stringify(meta)).not.toContain("hunter2");
  });
});

describe("the strong mask of a packet", () => {
  // Invented values, built in parts so that no scanner reads this file as a leak. Core patterns and `mask` miss each one.
  const values = { setting: "zq" + "81", long: "a1b2c3d4" + "e5f6g7h8", header: "dXNlcjpm" + "YWtlcGFzcw", named: "ab" + "c12" };

  it.each([
    ["the text of a tool call", (command: string) => JSON.stringify({ command })],
    ["the fields of a tool call", (command: string) => ({ command })],
  ])("hides what only a name or a line shows to be secret, in the skill, a message and %s", (_, args) => {
    const { text, meta } = packetOf(`# A\n- set SERVER_PASS=${values.setting} first`, [
      { type: "assistant_message", text: `the token is ${values.long}` },
      { type: "tool_call", name: "Bash", args: args(`curl -H 'Authorization: Basic ${values.header}'`), status: "completed", result: "", call_id: "c2" },
      { type: "tool_call", name: "Bash", args: args(`login credential=${values.named}`), status: "completed", result: "", call_id: "c3" },
    ]);
    for (const value of Object.values(values)) expect(text).not.toContain(value);
    expect(meta.masked).toBe(text.split("[redacted]").length - 1);
  });
});

describe("cut of a task", () => {
  const request = { type: "user_message", text: `Please release it. ${"detail ".repeat(400)}END-OF-REQUEST` };
  const between = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "assistant_message", text: `between ${i}` }));
  const later = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "assistant_message", text: `later ${i} ${"word ".repeat(80)}end${i}` }));
  const history = (text: string) => text.slice(text.indexOf("<mode>")).split("\n");
  const idsOf = (lines: string[]) => lines.flatMap((l) => /^\[(t\d+)\] /.exec(l)?.[1] ?? []);

  const long = (n: number, word: string) => Array.from({ length: n }, (_, i) => ({ type: "assistant_message", text: `${word} ${i} ${"word ".repeat(80)}` }));

  it("keeps every line in its order, with no marker, when the whole task fits", () => {
    const { text, meta } = packetOf("# A", later(20), [...long(40, "early"), request, ...long(40, "between")]);
    const lines = history(text);
    expect(idsOf(lines)).toEqual(Array.from({ length: 103 }, (_, i) => `t${i + 1}`));
    expect(lines.some((l) => l.includes("left out"))).toBe(false);
    expect(Object.keys(meta.items)).toHaveLength(103);
  });

  it("leaves out first the lines before the load, but not the request, and keeps all lines from the load on", () => {
    const { text, meta } = packetOf("# A", [{ type: "assistant_message", text: "done" }], [...between(2), request, ...long(300, "between")]);
    const lines = history(text);
    // t1 and t2 are before the request, t3 is the request, t304 is the load, t305 its body and t306 the reply.
    expect(idsOf(lines)).toEqual(["t3", "t304", "t305", "t306"]);
    expect(lines.find((l) => l.startsWith("[t3] "))).toMatch(/END-OF-REQUEST$/);
    expect(lines.filter((l) => l.includes("left out"))).toEqual(["(2 items left out)", "(300 items left out)"]);
    expect(lines.filter((l) => l.includes("left out")).every((l) => !/\bt\d+\b/.test(l))).toBe(true);
    expect(Object.keys(meta.lines)).toEqual(["t3", "t304", "t305", "t306"]);
    expect(Object.keys(meta.items)).toEqual(["s2.0", "s303.0", "s304.0", "s305.0"]);
    expect(meta.bodies).toEqual(["s304.0"]);
  });

  it("splits the space of a long task into two equal halves of whole lines, start and end, with one marker", () => {
    const { text, meta } = packetOf("# A", later(300), [request, ...between(2)]);
    const lines = history(text);
    expect(lines.join("\n").length).toBeLessThanOrEqual(96_000);
    expect(lines.filter((l) => l.includes("left out"))).toHaveLength(2);
    expect(lines.find((l) => l.startsWith("[t1] "))).toMatch(/END-OF-REQUEST$/);
    // Every line is whole: a line of a reply still ends as its item ends.
    const replies = lines.filter((l) => / later \d+ /.test(l));
    expect(replies.every((l) => /end\d+$/.test(l))).toBe(true);

    const marker = lines.findLastIndex((l) => l.includes("left out"));
    const start = lines.slice(lines.findIndex((l) => l.startsWith("[t5] ")), marker).filter((l) => l.startsWith("[t"));
    const end = lines.slice(marker + 1).filter((l) => l.startsWith("[t"));
    const size = (part: string[]) => part.join("\n").length;
    expect(Math.abs(size(start) - size(end))).toBeLessThan(600);
    // Lines t1 to t3 come before the load t4, and the last reply is t305.
    expect(idsOf(start)[0]).toBe("t5");
    expect(idsOf(end).at(-1)).toBe("t305");
    const removed = Number(/\((\d+) items/.exec(lines[marker]!)![1]);
    // All lines but t2 and t3, which have their own marker.
    expect(2 + start.length + removed + end.length).toBe(305 - 2);

    const shown = idsOf(lines);
    expect(new Set(shown).size).toBe(shown.length);
    expect(Object.keys(meta.lines)).toEqual(shown);
    expect(Object.keys(meta.items)).toHaveLength(shown.length);
  });

  it("shows each line of a short task one time, with no marker", () => {
    const { text, meta } = packetOf("# A", later(3), [...between(1), request, ...between(2)]);
    const lines = history(text);
    expect(idsOf(lines)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"]);
    expect(lines.some((l) => l.includes("left out"))).toBe(false);
    expect(Object.keys(meta.items)).toHaveLength(9);
  });
});

describe("mask", () => {
  const parts = (...p: string[]) => p.join("");
  it.each([
    ["PEM", parts("-----BEGIN RSA PRIVATE ", "KEY-----\nMIIabc\n-----END RSA PRIVATE ", "KEY-----")],
    ["cut PEM", parts("-----BEGIN PRIVATE ", "KEY-----\nMIIabc")],
    ["JWT", parts("eyJhbGciOi", ".eyJzdWIiOi", ".c2lnbmF0dXJl")],
    ["bearer", parts("Bearer ", "abcDEF123456789")],
    ["AWS", parts("AKIA", "ABCDEFGHIJKLMNOP")],
    ["Google", parts("ya29.", "a0AfB_invented123")],
    ["GitHub", parts("ghp_", "abcdefghij0123456789")],
    ["GitLab", parts("glpat-", "abcdefghij0123456789")],
    ["Slack", parts("xoxb-", "123456789012-abcdef")],
    ["Slack hook", parts("https://hooks.slack.com/", "services/T000/B000/abcdef")],
    ["URL password", parts("postgres://app:", "s3cretpass@db.local/x")],
    ["env assignment", parts("MY_API_TOKEN=", "q9w8e7r6t5y4")],
  ])("masks a %s", (_, value) => {
    const text = mask(`before ${value} after`);
    expect(text).toContain("[redacted]");
    for (const secret of ["MIIabc", "c2lnbmF0dXJl", "abcDEF123456789", "ABCDEFGHIJKLMNOP", "a0AfB", "abcdefghij0123456789", "123456789012", "T000/B000", "s3cretpass", "q9w8e7r6t5y4"]) expect(text).not.toContain(secret);
  });

  it("leaves plain text and token counts as they are", () => {
    const plain = "max_tokens: 4096 and prompt_tokens=123456, the token was refused";
    expect(mask(plain)).toBe(plain);
  });
});
