/** The bytes of a packet, stored for invented cases. Core sends what the benchmark sent, so no byte of them may change. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildInventory } from "./inventory.js";
import { buildPackets } from "./packet.js";
import { temp } from "./test-support.js";

const fixtures = fileURLToPath(new URL("../../src/skill-judge/fixtures/", import.meta.url));

type Entry = Record<string, unknown>;

const user = (text: string): Entry => ({ type: "user_message", text });
const agent = (text: string): Entry => ({ type: "assistant_message", text });
const call = (name: string, args: unknown, result: string): Entry => ({ type: "tool_call", name, args: JSON.stringify(args), status: "completed", result, call_id: "" });
/** A skill loaded by the `Skill` tool: the call and the message that carries the text. */
const bodyLoad = (name: string, text: string): Entry[] => [
  call("Skill", { skill: name }, `Launching skill: ${name}`),
  user(`Base directory for this skill: /work/skills/${name}\n\n${text}\n\nARGUMENTS: now`),
];
/** A skill loaded by a read of its file, with the line numbers that the tool adds. */
const readLoad = (name: string, text: string): Entry =>
  call("Read", { file_path: `/work/skills/${name}/SKILL.md` }, `---\nname: ${name}\n---\n${text}`.split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n"));

const steps = "# Release notes\n\nWrite the notes of a release.\n\n## Collect\n\n- read the change list\n- group the changes\n\n```sh\n# a comment, not a step\n```\n\n## Write\n\n1. write one line for each change\n2. check the text";

/** Long lines with their number, so that a cut shows which of them stayed. */
const many = (count: number, label: string) => Array.from({ length: count }, (_, n) => agent(`${label} ${n}: ${"the list of changes is read. ".repeat(20)}`));

interface Case {
  items: Entry[];
  outside?: { before: number; after: number };
}

const CASES: Record<string, Case> = {
  "short-task": {
    items: [user("Write the release notes.  \n\tUse the change list."), ...bodyLoad("release-notes", steps), call("Bash", { command: "git log --oneline" }, "abc Add a page"), agent("The notes are written."), user("Good. Fix the title."), agent("Done.")],
  },
  "body-load": {
    items: [user("Ship it."), ...bodyLoad("deploy-page", "Just build the page.\nThen publish it. 🚀"), agent("The page is out.")],
  },
  "read-load": {
    items: [user("Write the release notes."), readLoad("release-notes", steps), agent("The notes are written.")],
  },
  "slash-command": {
    items: [user("<command-message>deploy-page</command-message>\n<command-name>/deploy-page</command-name>"), bodyLoad("deploy-page", "- build\n- publish")[1]!, agent("The page is out.")],
  },
  "two-skills": {
    items: [user("Write the notes, then publish the page."), ...bodyLoad("release-notes", steps), agent("The notes are written."), readLoad("deploy-page", "# Deploy\n\n- build\n- publish"), call("Bash", { command: "make publish" }, "ok"), agent("Published.")],
  },
  secret: {
    items: [
      user("Publish with DEPLOY_PASSWORD=invented-value-4821 and tell me."),
      ...bodyLoad("deploy-page", '- log in\n- set "api_key": "invented-value-9377"'),
      call("Bash", { command: "PAGE_TOKEN=invented-value-5512 make publish", env: { password: "invented-value-6604" } }, "secret key 0123456789abcdef0123456789abcdef\nsent"),
      agent("Sent with DEPLOY_PASSWORD=invented-value-4821."),
    ],
  },
  "left-out": {
    items: [user("Write the release notes."), ...bodyLoad("release-notes", steps), agent("The notes are written.")],
    outside: { before: 4, after: 7 },
  },
  "over-limit-before-load": {
    items: [user("Write the release notes."), ...many(200, "early"), ...bodyLoad("release-notes", steps), agent("The notes are written.")],
  },
  "over-limit": {
    items: [
      user("Write the release notes."),
      ...many(30, "early"),
      ...bodyLoad("release-notes", `${steps}\n\n${"More words of the skill. ".repeat(600)}\n- a step past the limit`),
      call("Task", { description: "read the changes", prompt: "Read them." }, "They are read."),
      call("create_agent", { title: "check the notes" }, "started"),
      ...many(200, "late"),
      user("Are you done?"),
      agent("The notes are written."),
    ],
    outside: { before: 2, after: 3 },
  },
};

/** One labelled session in an empty folder, all of it one task. */
function session({ items, outside }: Case) {
  const root = temp();
  const data = join(root, "data");
  const tasks = join(root, "tasks");
  mkdirSync(data);
  mkdirSync(tasks);
  const rows = items.map((item, n) => ({ id: `s${n}.0`, turn: 1, ts: "2030-01-01T00:00:00+00:00", ...item, ...(item.type === "tool_call" && { call_id: `c${n}` }) }));
  writeFileSync(join(data, "one.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
  writeFileSync(join(data, "one.meta.json"), JSON.stringify({ provider: "claude", outside }));
  writeFileSync(join(tasks, "one.tasks.json"), JSON.stringify({ items: rows.length, tasks: [{ status: "done", items: rows.map((_, n) => `t${n + 1}`), skill_events: [] }] }));
  return { data, tasks, out: join(root, "packets") };
}

describe("the bytes of a packet", () => {
  it.each(Object.keys(CASES))("keeps the packet of %s", async (name) => {
    const { data, tasks, out } = session(CASES[name]!);
    const { rows, uses } = buildInventory(data, tasks);
    buildPackets({ data, tasks, rows, out });
    expect(rows.length).toBe(name === "two-skills" ? 2 : 1);
    for (const row of rows) {
      const stored = join(fixtures, `${name}.${row.skill}`);
      const read = (file: string) => readFileSync(join(out, row.id, file), "utf8");
      // What the packet was made from, so that the function can also be called without the files of the benchmark.
      const input = { id: row.id, skill: row.skill, text: uses.get(row.id)!.text, items: uses.get(row.id)!.items, load: row.item, outside: CASES[name]!.outside };
      await expect(`${JSON.stringify(input, null, 1)}\n`).toMatchFileSnapshot(`${stored}.input.json`);
      await expect(read("packet.txt")).toMatchFileSnapshot(`${stored}.packet.txt`);
      await expect(read("packet.meta.json")).toMatchFileSnapshot(`${stored}.packet.meta.json`);
    }
  });
});
