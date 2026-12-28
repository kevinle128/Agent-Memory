import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildInventory } from "./inventory.js";

const made: string[] = [];
afterEach(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

type Item = Record<string, unknown>;
let n = 0;
const item = (type: string, turn: number, rest: Item = {}): Item => ({ id: `s${turn}.${n++}`, turn, type, ts: "2030-01-01T00:00:00+00:00", ...rest });
const user = (turn: number, text: string) => item("user_message", turn, { text });
const say = (turn: number, text: string) => item("assistant_message", turn, { text });
// The saved form of a tool call: the arguments are JSON text, and a call that worked is `completed`.
const call = (turn: number, name: string, args: Item | string, result = "done") =>
  item("tool_call", turn, { name, args: typeof args === "string" ? args : JSON.stringify(args), result, status: "completed", call_id: `c${n}` });
/** A value that the export cut, with its mark. */
const cut = (text: string, keep: number) => `${text.slice(0, keep)}… [cut ${text.length - keep} chars]`;
const body = (turn: number, skill: string, text: string, typed = "") => user(turn, `Base directory for this skill: /x/skills/${skill}\n\n${text}${typed}`);

interface Session {
  items: Item[];
  /** Line ids of each task; null when the session has no label file. */
  tasks: { status: string; items: string[] }[] | null;
  labelLines?: number;
  events?: { skill: string; item: string }[];
  provider?: string;
}

function dataset(sessions: Record<string, Session>) {
  const root = mkdtempSync(join(tmpdir(), "skill-judge-test-"));
  made.push(root);
  const data = join(root, "data");
  const tasks = join(root, "tasks");
  mkdirSync(data);
  mkdirSync(tasks);
  for (const [name, s] of Object.entries(sessions)) {
    writeFileSync(join(data, `${name}.jsonl`), s.items.map((i) => JSON.stringify(i)).join("\n") + "\n");
    writeFileSync(join(data, `${name}.meta.json`), JSON.stringify({ provider: s.provider ?? "claude" }));
    if (!s.tasks) continue;
    // By default the label counts one line for each item that has text or is a tool call.
    const lines = s.labelLines ?? s.items.filter((i) => i.type !== "system_message").length;
    writeFileSync(join(tasks, `${name}.tasks.json`), JSON.stringify({ items: lines, tasks: s.tasks.map((t, i) => ({ ...t, skill_events: i === 0 ? (s.events ?? []) : [] })) }));
  }
  return { data, tasks, root };
}

const run = (sessions: Record<string, Session>) => {
  const d = dataset(sessions);
  return buildInventory(d.data, d.tasks);
};
const ids = (...n: number[]) => n.map((i) => `t${i}`);

describe("line ids of the task labels", () => {
  it("counts history lines over the whole session, so an item with no line does not shift the ids", () => {
    const skillCall = call(2, "Skill", { skill: "alpha" });
    const { rows, counts } = run({
      one: {
        items: [user(1, "first"), item("system_message", 1, { text: "note" }), say(1, "ok"), user(2, "second"), skillCall],
        tasks: [{ status: "done", items: ids(1, 2) }, { status: "ongoing", items: ids(3, 4) }],
        events: [],
      },
    });
    expect(rows).toEqual([
      { id: expect.stringMatching(/^c[0-9a-f]{10}$/), session: "one.jsonl", skill: "alpha", how: "skill_call", item: skillCall.id, task: 1, status: "ongoing", textFound: false, textLength: 0, taskItems: 2 },
    ]);
    expect(counts.notJoinable).toBe(0);
  });

  it("joins no load of a session whose label counts another number of lines", () => {
    const { rows, counts } = run({ one: { items: [user(1, "go"), call(1, "Skill", { skill: "alpha" })], tasks: [{ status: "done", items: ids(1, 2) }], labelLines: 3 } });
    expect(rows).toEqual([]);
    expect(counts.notJoinable).toBe(1);
    expect(counts.notMapped).toEqual({ noLabel: 0, notJoinable: 1, noTask: 0 });
  });

  it("checks the skill events of the labels against the history lines", () => {
    const { counts } = run({
      one: {
        items: [user(1, "go"), call(1, "Skill", { skill: "alpha" })],
        tasks: [{ status: "done", items: ids(1, 2) }],
        events: [{ skill: "alpha", item: "t2" }, { skill: "alpha", item: "t1" }],
      },
    });
    expect([counts.labelSkillEvents, counts.labelSkillEventsMatched]).toEqual([2, 1]);
  });
});

describe("inventory", () => {
  it("gives one load for a Skill call and its body, with the length of the body without the typed arguments", () => {
    const skillCall = call(1, "Skill", { skill: "pack:alpha" });
    const { rows, counts } = run({
      one: { items: [user(1, "go"), say(1, "loading"), skillCall, body(1, "alpha", "# Alpha\n- step", "\n\nARGUMENTS: now")], tasks: [{ status: "done", items: ids(1, 2, 3, 4) }] },
    });
    expect(rows).toMatchObject([{ skill: "alpha", how: "body", item: skillCall.id, textFound: true, textLength: "# Alpha\n- step".length }]);
    expect(counts.loadsByHow).toEqual({ body: 1 });
  });

  it("names the body item of a slash command that has no Skill call", () => {
    const typed = body(1, "beta", "# Beta");
    const { rows } = run({ one: { items: [say(1, "hi"), typed], tasks: [{ status: "done", items: ids(1, 2) }] } });
    expect(rows).toMatchObject([{ skill: "beta", how: "body", item: typed.id, textFound: true, textLength: 6 }]);
  });

  it("drops a load only when its own turn wrote the skill file", () => {
    const read = (turn: number, skill: string) => call(turn, "Read", { file_path: `/x/skills/${skill}/SKILL.md` }, "1\t# S\n2\ttext");
    const edit = (turn: number, skill: string) => call(turn, "Edit", { file_path: `/x/skills/${skill}/SKILL.md` });
    const { rows, counts } = run({
      one: { items: [read(1, "kept"), edit(2, "kept"), read(3, "written"), edit(3, "written")], tasks: [{ status: "done", items: ids(1, 2, 3, 4) }] },
    });
    expect(rows).toMatchObject([{ skill: "kept", how: "read", textFound: true, textLength: "# S\ntext".length }]);
    expect(counts.editDropped).toBe(1);
  });

  it("reads the path and the command of arguments that the export cut", () => {
    const path = "/x/skills/written/SKILL.md";
    const read = call(1, "Read", { file_path: path }, "1\t# S");
    const write = call(1, "Write", cut(JSON.stringify({ file_path: path, content: "x".repeat(200) }), 80));
    const shell = call(2, "Bash", cut(JSON.stringify({ command: `cat /x/skills/shell/SKILL.md\n# ${"y".repeat(200)}` }), 80), "# Shell");
    const { rows, counts } = run({ one: { items: [read, write, shell], tasks: [{ status: "done", items: ids(1, 2, 3) }] } });
    expect(rows).toMatchObject([{ skill: "shell", how: "read", textLength: "# Shell".length }]);
    expect(counts.editDropped).toBe(1);
  });

  it("reads arguments that the export cut inside an escaped backslash sequence", () => {
    const json = JSON.stringify({ command: "cat /x/skills/esc/SKILL.md\n# \\u00e2 and more text" });
    const shell = call(1, "Bash", cut(json, json.indexOf("u00") + 3), "# Esc");
    const { rows } = run({ one: { items: [shell], tasks: [{ status: "done", items: ids(1) }] } });
    expect(rows).toMatchObject([{ skill: "esc", how: "read" }]);
  });

  it("counts a use whose saved skill text is cut, and gives the saved length", () => {
    const read = call(1, "Read", { file_path: "/x/skills/long/SKILL.md" }, cut("1\t# A long skill text", 8));
    const { rows, counts } = run({ one: { items: [read], tasks: [{ status: "done", items: ids(1) }] } });
    expect(rows).toMatchObject([{ textFound: true, textLength: "# A lo".length }]);
    expect(counts.textCut).toBe(1);
  });

  it("joins the second skill of one shell command to the same item", () => {
    const shell = call(1, "exec", { cmd: "cat /x/skills/a/SKILL.md; cat /x/skills/b/SKILL.md" }, "# both");
    const { rows } = run({ one: { provider: "codex", items: [shell], tasks: [{ status: "done", items: ids(1) }] } });
    expect(rows.map((r) => [r.skill, r.item])).toEqual([["a", shell.id], ["b", shell.id]]);
  });

  it("takes no load from a call that failed", () => {
    const failed = { ...call(1, "Skill", { skill: "alpha" }), status: "failed" };
    const { rows, counts } = run({ one: { items: [failed], tasks: [{ status: "done", items: ids(1) }] } });
    expect([rows.length, counts.loads]).toEqual([0, 0]);
  });

  it("keeps the first load of each skill in each task", () => {
    const first = call(1, "Skill", { skill: "alpha" });
    const later = call(2, "Skill", { skill: "alpha" });
    const other = call(3, "Skill", { skill: "alpha" });
    const { rows, counts } = run({ one: { items: [first, later, other], tasks: [{ status: "done", items: ids(1, 2) }, { status: "done", items: ids(3) }] } });
    expect(rows.map((r) => [r.item, r.task])).toEqual([[first.id, 0], [other.id, 1]]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(counts.candidates).toBe(2);
  });

  it("takes the text from the first load only, and counts a use whose text is in a later load", () => {
    const read = call(2, "Read", { file_path: "/x/skills/alpha/SKILL.md" }, "1\t# A");
    const { rows, counts } = run({ one: { items: [call(1, "Skill", { skill: "alpha" }), read, call(3, "Read", { file_path: "/x/skills/alpha/SKILL.md" }, "1\t# A")], tasks: [{ status: "done", items: ids(1, 2, 3) }] } });
    expect(rows).toMatchObject([{ how: "skill_call", textFound: false, textLength: 0 }]);
    expect(counts).toMatchObject({ repeatLoads: 2, textMissing: 1, textMissingButInLaterLoad: 1 });
  });

  it("counts the loads that are in no task and the sessions without a label", () => {
    const { rows, counts } = run({
      labelled: { items: [user(1, "go"), call(1, "Skill", { skill: "alpha" })], tasks: [{ status: "done", items: ids(1) }] },
      bare: { items: [call(1, "Skill", { skill: "beta" })], tasks: null },
    });
    expect(rows).toEqual([]);
    expect(counts).toMatchObject({ sessions: 2, labelled: 1, unlabelled: 1, notMapped: { noLabel: 1, notJoinable: 0, noTask: 1 } });
  });
});

const here = fileURLToPath(new URL(".", import.meta.url));
const cli = (data: string, tasks: string, out: string) =>
  execFileSync(join(here, "../../node_modules/.bin/tsx"), [join(here, "cli.ts"), "inventory", "--data", data, "--tasks", tasks, "--out", out], { encoding: "utf8", stdio: "pipe" });

describe("inventory command", () => {
  it("writes the rows and prints counts without a skill or session name", () => {
    const { data, tasks, root } = dataset({ secretsession: { items: [call(1, "Skill", { skill: "hiddenskill" })], tasks: [{ status: "done", items: ids(1) }] } });
    const out = join(root, "out", "inventory.json");
    const printed = cli(data, tasks, out);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject([{ skill: "hiddenskill", session: "secretsession.jsonl" }]);
    expect(JSON.parse(printed)).toMatchObject({ sessions: 1, candidates: 1 });
    expect(printed).not.toMatch(/hiddenskill|secretsession/);
  });

  it("fails on a broken session file without printing its text", () => {
    const { data, tasks, root } = dataset({ one: { items: [], tasks: null } });
    writeFileSync(join(data, "one.jsonl"), '{"text": "hiddentext\n');
    let printed = "";
    try {
      cli(data, tasks, join(root, "out.json"));
    } catch (e) {
      printed = String((e as { stderr: string }).stderr);
    }
    expect(printed).toContain("unreadable JSON");
    expect(printed).not.toContain("hiddentext");
  });
});
