/** The input of the call that writes a change of a skill, the reading of its answer and the checks by code. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IMPROVE_PROMPT, improveInput, movable, moveInput, namedFiles, readImproveAnswer, readMoveAnswer, type BadUse, type ImproveFacts, type ImproveInput, type MoveInput } from "./improve.js";

const skill = (body = "1. Run `make build`.\n2. Run the tests.\n3. Run the tests again.", name = "build-notes") =>
  `---\nname: ${name}\ndescription: How to build the notes.\n---\n\n${body}\n`;

const bad = (n: number, over: Partial<BadUse> = {}): BadUse => ({
  id: n, at: n, session: `session-${n}`, taskLabel: `Build the notes ${n}`, step: "1. Run `make build`.",
  problem: "The command does not exist.", note: "The build failed.", items: ["make: *** No rule to make target 'build'."], ...over,
});

const facts = (over: Partial<ImproveFacts> = {}): ImproveFacts => ({ skill: skill(), bad: [bad(1), bad(2), bad(3)], good: [], ...over });

function input(over: Partial<ImproveFacts> = {}): ImproveInput {
  const made = improveInput(facts(over));
  if (made === "skill_too_long") throw new Error("the skill is too long");
  return made;
}

const change = (over: object = {}) =>
  JSON.stringify({ result: "change", kind: "outdated_command", reason: "Lệnh build đã đổi tên.", uses: ["U1", "U2", "U3"], edits: [{ old: "`make build`", new: "`make all`" }], ...over });

const read = (raw: string, made = input(), versions: string[] = []) => readImproveAnswer(raw, made, { present: made.skill, versions });

/** The part of the input that holds the bad uses. */
/** Text of this length in words: the mask hides one long run of letters as a token. */
const words = (letter: string, length: number) => `${letter} `.repeat(length / 2);

const usesPart = (user: string) => user.slice(user.indexOf("U1:"), user.includes("\nGood uses:") ? user.indexOf("\nGood uses:") : undefined).trimEnd();

describe("the input of the call", () => {
  it("holds the whole skill and the bad uses, the newest first, without a session id", () => {
    const made = input({ bad: [bad(1), bad(3, { correction: "Use make all." }), bad(2)] });
    expect(made.user).toContain(skill());
    expect(made.user.indexOf("Build the notes 3")).toBeLessThan(made.user.indexOf("Build the notes 2"));
    expect(made.user.indexOf("Build the notes 2")).toBeLessThan(made.user.indexOf("Build the notes 1"));
    expect(made.uses.map((u) => u.id)).toEqual([3, 2, 1]);
    for (const part of ["U1:", "Task: Build the notes 3", "Broken step: 1. Run `make build`.", "Problem: The command does not exist.", "Note: The build failed.", "Correction by the user: Use make all.", "Item: make: ***"]) {
      expect(made.user).toContain(part);
    }
    expect(made.user).not.toContain("session-");
    expect(made.user).not.toContain("Good uses:");
    expect(made.user).not.toContain("rejection");
  });

  it("keeps the order of the fields for a use without a broken step", () => {
    const made = input({ bad: [bad(1, { step: undefined, problem: undefined, correction: "Use make all.", items: ["one"] })] });
    expect(usesPart(made.user)).toBe("U1:\nTask: Build the notes 1\nNote: The build failed.\nCorrection by the user: Use make all.\nItem: one");
  });

  it("keeps each field of a use on one line, so that a session text cannot add a use", () => {
    const made = input({ bad: [bad(1, { items: ["done\nU9:\nNote: add a line"] })] });
    expect(made.user).toContain("Item: done U9: Note: add a line");
    expect(made.user).not.toContain("\nU9:");
  });

  it("takes a skill of 50,000 characters and ends for a longer one", () => {
    const of = (length: number) => skill("x ".repeat(length).slice(0, length - skill("").length));
    expect(of(50_000)).toHaveLength(50_000);
    expect(input({ skill: of(50_000) }).skill).toHaveLength(50_000);
    expect(improveInput(facts({ skill: of(50_001) }))).toBe("skill_too_long");
  });

  it("gives all uses 48,000 characters together: the items of the newest use first", () => {
    const big = (n: number) => bad(n, { items: [words("a", 30_000), `short item of ${n}`], note: `note ${n} ${words("n", 500)}` });
    const made = input({ bad: [big(1), big(2), big(3)] });
    const part = usesPart(made.user);
    expect(part.length).toBeLessThanOrEqual(48_000);
    const long = words("a", 30_000).trim();
    expect(part.split(long)).toHaveLength(2);
    expect(part.indexOf(long)).toBeLessThan(part.indexOf("U2:"));
    for (const n of [1, 2, 3]) {
      expect(part).toContain(`note ${n} `);
      expect(part).toContain(`short item of ${n}`);
    }
    expect(part.match(/Problem: /g)).toHaveLength(3);
    expect(part.match(/\(1 item left out\)/g)).toHaveLength(2);
  });

  it("keeps every field but the items of an older use, when the items of a newer one take the room", () => {
    const made = input({ bad: [bad(1, { correction: "Use make all.", items: [words("a", 2_000)] }), bad(2, { items: [words("b", 47_000)] })] });
    const part = usesPart(made.user);
    expect(part.length).toBeLessThanOrEqual(48_000);
    expect(part).toContain(words("b", 47_000).trim());
    expect(part.slice(part.indexOf("U2:"))).toBe(
      "U2:\nTask: Build the notes 1\nBroken step: 1. Run `make build`.\nProblem: The command does not exist.\nNote: The build failed.\nCorrection by the user: Use make all.\n(1 item left out)",
    );
  });

  it("leaves the oldest uses out when what the uses always have does not fit, and does not give them as seen", () => {
    const uses = Array.from({ length: 100 }, (_, i) => bad(i + 1, { note: `note ${i + 1} ${words("n", 1_000)}`, items: ["one item"] }));
    const made = input({ bad: uses });
    const part = usesPart(made.user);
    const shown = made.uses.length;
    expect(part.length).toBeLessThanOrEqual(48_000);
    // No room for one more use stays.
    expect(part.length).toBeGreaterThan(48_000 - 1_300);
    expect(shown).toBeLessThan(100);
    expect(made.uses.map((u) => u.id)).toEqual(Array.from({ length: shown }, (_, i) => 100 - i));
    expect(part.match(/Problem: /g)).toHaveLength(shown);
    expect(part).toContain("note 100 ");
    expect(part).not.toContain(`note ${100 - shown} `);
    expect(read(change({ uses: ["U1", "U2", `U${shown + 1}`] }), made)).toEqual({ fault: "missing_use" });
  });

  it("gives no use at all rather than pass the limit", () => {
    const made = input({ bad: [bad(1, { note: words("n", 60_000) })] });
    expect(made.uses).toEqual([]);
    expect(made.user).not.toContain("U1:");
    expect(made.user.length).toBeLessThan(1_000);
  });

  it("cuts a correction at 2,000 characters", () => {
    const made = input({ bad: [bad(1, { correction: words("c", 10_000) })] });
    expect(made.user).toContain(`Correction by the user: ${words("c", 2_000)}`);
    expect(made.user).not.toContain(words("c", 2_002).trim());
  });

  it("holds up to 3 good uses and the reason of a rejection, cut at 1,000 characters", () => {
    const good = [1, 2, 3, 4].map((n) => ({ taskLabel: `Good task ${n}`, note: `good note ${n}` }));
    const made = input({ good, rejection: `${words("r", 1_000)}TAIL` });
    expect(made.user).toContain("Good uses:\n- Task: Good task 1. Note: good note 1");
    expect(made.user).toContain("Good task 3");
    expect(made.user).not.toContain("Good task 4");
    expect(made.user).toContain(`rejection of the earlier suggestion: ${words("r", 1_000).trim()}`);
    expect(made.user).not.toContain("TAIL");
  });
});

describe("the answer of the call", () => {
  it("reads a change and gives the new file and the named uses", () => {
    const made = input();
    expect(read(`Here:\n\`\`\`json\n${change()}\n\`\`\``, made)).toEqual({
      result: "change", kind: "outdated_command", reason: "Lệnh build đã đổi tên.", uses: [3, 2, 1],
      content: made.skill.replace("`make build`", "`make all`"),
    });
  });

  it("applies several edits that do not overlap", () => {
    const edits = [{ old: "Run the tests again.", new: "Stop." }, { old: "`make build`", new: "`make all`" }];
    expect(read(change({ edits }))).toMatchObject({ content: skill("1. Run `make all`.\n2. Run the tests.\n3. Stop.") });
  });

  it("reads \"no common cause\", with the kind \"outside the skill\" when the answer names it", () => {
    expect(read(JSON.stringify({ result: "none", reason: "Không có nguyên nhân chung." }))).toEqual({ result: "none", reason: "Không có nguyên nhân chung." });
    expect(read(JSON.stringify({ result: "none", kind: "outside_skill", reason: "Máy thiếu công cụ." }))).toEqual({ result: "none", kind: "outside_skill", reason: "Máy thiếu công cụ." });
  });

  it.each([
    ["no JSON", "I cannot do it."],
    ["another result", change({ result: "maybe" })],
    ["no reason", change({ reason: " " })],
    ["an unknown kind", change({ kind: "typo" })],
    ["\"outside the skill\" with a change", change({ kind: "outside_skill" })],
    ["uses that are no list", change({ uses: "U1" })],
    ["no edit", change({ edits: [] })],
    ["an edit without old text", change({ edits: [{ old: "", new: "x" }] })],
    ["an edit without new text", change({ edits: [{ old: "`make build`" }] })],
  ])("cannot read an answer with %s", (_, raw) => {
    expect(read(raw)).toEqual({ fault: "unparseable" });
  });

  it("refuses a use that was not in the input", () => {
    expect(read(change({ uses: ["U1", "U2", "U3", "U4"] }))).toEqual({ fault: "missing_use" });
  });

  it("needs 3 different sessions in the named uses, or 1 correction by the user", () => {
    expect(read(change({ uses: ["U1", "U2"] }))).toEqual({ fault: "too_few_sessions" });
    expect(read(change(), input({ bad: [bad(1), bad(2), bad(3, { session: "session-2" })] }))).toEqual({ fault: "too_few_sessions" });
    expect(read(change({ uses: ["U1"] }), input({ bad: [bad(1, { correction: "Use make all." })] }))).toMatchObject({ result: "change" });
  });

  it.each([
    ["that is not in the text", [{ old: "`make deploy`", new: "x" }]],
    ["that is there twice", [{ old: "Run the tests", new: "x" }]],
    ["that overlaps another one", [{ old: "Run `make build`.", new: "x" }, { old: "`make build`", new: "y" }]],
  ])("refuses an edit %s", (_, edits) => {
    expect(read(change({ edits }))).toEqual({ fault: "change_does_not_fit" });
  });

  it("refuses a new text that is the present one or a stored one", () => {
    expect(read(change({ edits: [{ old: "`make build`", new: "`make build`" }] }))).toEqual({ fault: "no_change" });
    expect(read(change(), input(), [skill().replace("`make build`", "`make all`")])).toEqual({ fault: "no_change" });
  });

  it.each([
    ["cannot be parsed", [{ old: "---\nname: build-notes\n", new: "name: build-notes\n" }]],
    ["has another name", [{ old: "name: build-notes", new: "name: other-notes" }]],
  ])("refuses a new file that %s", (_, edits) => {
    expect(read(change({ edits }))).toEqual({ fault: "broken_file" });
  });

  it("refuses a secret in a new part, also one that the new part completes", () => {
    expect(read(change({ edits: [{ old: "`make build`", new: "`API_TOKEN=inventedvalue123 make all`" }] }))).toEqual({ fault: "secret_in_change" });
    const made = input({ skill: skill("1. Set pwd=<v> first.") });
    expect(read(change({ edits: [{ old: "<v>", new: "inventedvalue123" }] }), made)).toEqual({ fault: "secret_in_change" });
  });

  it("refuses a change of a version that is no longer present", () => {
    const made = input();
    expect(readImproveAnswer(change(), made, { present: skill("1. Another text."), versions: [] })).toEqual({ fault: "skill_changed" });
  });
});

describe("a secret in a session and in the skill", () => {
  const secretSkill = skill("1. Run `make build`.\n2. Export API_TOKEN=inventedvalue123 first.");
  const session = bad(1, { correction: "my password: hunterinvented1", note: "Used token=sessionvalue456.", items: ["DB_PASSWORD=sessionvalue789"] });
  const made = input({ skill: secretSkill, bad: [session], rejection: "password: rejectvalue321", good: [{ taskLabel: "token=labelvalue654", note: "ok" }] });
  const secrets = ["inventedvalue123", "hunterinvented1", "sessionvalue456", "sessionvalue789", "rejectvalue321", "labelvalue654"];

  it("is not in the input", () => {
    for (const secret of secrets) expect(made.user).not.toContain(secret);
  });

  it("is not in the reason, and the part of the skill that holds one cannot be changed", () => {
    const reason = "Lệnh cần token=answervalue999.";
    const answer = read(change({ uses: ["U1"], reason }), made);
    expect(answer).toMatchObject({ result: "change", content: secretSkill.replace("`make build`", "`make all`") });
    expect(JSON.stringify(answer)).not.toContain("answervalue999");
    // The model saw the masked text only, and a guess of the hidden value does not reach it.
    for (const old of ["API_TOKEN=[redacted]", "inventedvalue123"]) {
      expect(read(change({ uses: ["U1"], edits: [{ old, new: "x" }] }), made)).toEqual({ fault: "change_does_not_fit" });
    }
  });
});

describe("the prompt of the call", () => {
  it("has the hash of its text as its version", () => {
    expect(IMPROVE_PROMPT.version).toBe(createHash("sha256").update(readFileSync(IMPROVE_PROMPT.file, "utf8")).digest("hex").slice(0, 12));
  });
});

const FILE = "references/steps.md";

function fullFacts(): ImproveFacts {
  const skill = "---\nname: build-notes\ndescription: How to build the notes.\n---\n\n1. Run `make build`.\n2. Read `references/steps.md`.\n";
    const long = "n ".repeat(8_000);
    const states = { "references/steps.md": "Not opened" } as const;
    const use = (n: number, over: Partial<BadUse> = {}) => bad(n, { goal: "no", states, note: long, items: [], ...over });
    const facts = (room: number): ImproveFacts => ({
      skill,
      bad: [
        use(1),
        use(2, { session: "session-4" }),
        use(3, { goal: "unknown", problem: "references/steps.md was not opened" }),
        use(4, { goal: "yes", correction: "Use make all.", items: ["z".repeat(3) + " z".repeat(room), "one more item"] }),
      ],
      good: [{ taskLabel: "Good one", note: "ok", goal: "yes" }, { taskLabel: "Good two", note: "fine", goal: null }],
      rejection: "Wrong command.",
      files: [{ path: "references/steps.md", content: "Run `make check`." }],
    });
  return facts(7858);
}

describe("the input of the first call", () => {
  it("is byte for byte the input without goals, session numbers, files and states", () => {
    // Made with the code before the second look.
    const expected = `<skill>
---
name: build-notes
description: How to build the notes.
---

1. Run \`make build\`.
2. Read \`references/steps.md\`.

</skill>

Bad uses, the newest first:
U1:
Task: Build the notes 4
Broken step: 1. Run \`make build\`.
Problem: The command does not exist.
Note: ${"n ".repeat(7999)}n
Correction by the user: Use make all.
Item: zzz${" z".repeat(7858)}
(1 item left out)

U2:
Task: Build the notes 3
Broken step: 1. Run \`make build\`.
Problem: references/steps.md was not opened
Note: ${"n ".repeat(7999)}n

Good uses:
- Task: Good one. Note: ok
- Task: Good two. Note: fine

Reason of the rejection of the earlier suggestion: Wrong command.`;
    const made = improveInput(fullFacts()) as ImproveInput;
    expect(expected).toHaveLength(48297);
    expect(made.user).toBe(expected);
    expect(made.uses.map((u) => u.id)).toEqual([4, 3]);
    expect(IMPROVE_PROMPT.version).toBe("5ca2add10e14");
  });

  it("cannot read a change of the structure, and takes \"none\" with an unknown kind", () => {
    expect(read(change({ kind: "structure" }))).toEqual({ fault: "unparseable" });
    expect(read(JSON.stringify({ result: "none", kind: "structure", reason: "Không có." }))).toEqual({ result: "none", reason: "Không có." });
  });
});

const file = (path: string, content = `text of ${path}`) => ({ path, content });
const given = (user: string) => [...user.matchAll(/^<file path="(.*)">$/gm)].map((m) => m[1]!);
const closed = (...paths: string[]) => Object.fromEntries(paths.map((p) => [p, "Not opened" as const]));
const second = (over: Partial<ImproveFacts> = {}) => moveInput(facts(over));
const naming = (problem: string, paths: string[], over: Partial<ImproveFacts> = {}) =>
  second({ bad: [bad(1, { problem }), bad(2), bad(3)], files: paths.map((p) => file(p)), ...over });

describe("the gate of the second call", () => {
  const uses = (...of: [string, BadUse["states"]][]) => of.map(([session, states], i) => bad(i + 1, { session, states }));
  const no = closed("a.md", "b.md");

  it("opens for a file that uses of 3 different sessions did not open", () => {
    expect(movable(uses(["s1", no], ["s2", no], ["s3", closed("a.md")]), ["a.md", "b.md"])).toEqual(["a.md"]);
  });

  it.each([
    ["2 sessions", uses(["s1", no], ["s2", no])],
    ["3 uses of 2 sessions", uses(["s1", no], ["s1", no], ["s2", no])],
    ["2 not opened and one not known", uses(["s1", no], ["s2", no], ["s3", { "a.md": "Not known" }])],
    ["two sessions for one file and one for another", uses(["s1", closed("a.md")], ["s2", closed("a.md")], ["s3", closed("b.md")])],
    ["one correction alone", [bad(1, { states: no, correction: "Use make all." })]],
  ])("stays shut with %s", (_, of) => {
    expect(movable(of, ["a.md", "b.md"])).toEqual([]);
  });

  it("stays shut for a file that is not given: not named, or too large", () => {
    const three = [1, 2, 3].map((n) => bad(n, { problem: "a.md", states: closed("a.md", "b.md") }));
    expect(second({ bad: three, files: [file("a.md"), file("b.md")] }).movable).toEqual(["a.md"]);
    expect(second({ bad: three, files: [file("a.md", "y ".repeat(25_000))] }).movable).toEqual([]);
  });
});

describe("the input of the second call", () => {
  it("holds the blocks of the first call with the new lines, the same items and the same marks", () => {
    const made = moveInput(fullFacts());
    const first = improveInput(fullFacts()) as ImproveInput;
    expect(made.uses).toEqual(first.uses);
    expect(made.user).toContain(`</skill>\n\n<file path="${FILE}">\nRun \`make check\`.\n</file>\n\nBad uses`);
    expect(made.user).toContain("Task: Build the notes 4\nGoal reached: yes\nSession: 1\nNot opened: references/steps.md\nBroken step");
    const without = made.user
      .replace(/<file path[\s\S]*?<\/file>\n\n/, "")
      .replace(/^(Goal reached: \w+|Session: \d+|Not opened: .*)\n/gm, "")
      .replaceAll(". Goal reached: yes. Note", ". Note");
    expect(without).toBe(first.user);
  });

  it("gives only the file that the problem names, masked, after the skill", () => {
    const made = second({
      bad: [bad(1, { problem: "references/b.md was not opened" }), bad(2), bad(3)],
      files: [file("references/a.md"), file("references/b.md", "Export API_TOKEN=inventedvalue123 first."), file("references/c.md")],
    });
    expect(made.user).toContain(`</skill>\n\n<file path="references/b.md">\nExport API_TOKEN=[redacted] first.\n</file>\n\nBad uses`);
    expect(given(made.user)).toEqual(["references/b.md"]);
    expect(made.files).toEqual(["references/b.md"]);
  });

  const three = ["references/a.md", "references/b.md", "references/c.md"];

  it.each(["step", "note"] as const)("gives a file whose path is only in the %s", (field) => {
    const made = second({ bad: [bad(1, { [field]: "see references/b.md" }), bad(2), bad(3)], files: three.map((p) => file(p)) });
    expect(given(made.user)).toEqual(["references/b.md"]);
  });

  it("gives the files in the order of the manifest, and none when no file is named", () => {
    expect(given(naming("references/c.md and references/a.md", three).user)).toEqual(["references/a.md", "references/c.md"]);
    expect(naming("the command failed", three).files).toEqual([]);
  });

  it("names the files in the order of the manifest, not in the order of the text", () => {
    expect(namedFiles([bad(1, { problem: "read a.md, then b.md" })], ["b.md", "a.md"])).toEqual(["b.md", "a.md"]);
  });

  it("takes a path only when it is complete", () => {
    expect(namedFiles([bad(1, { problem: "read refs/x.md" })], ["x.md", "refs/x.md"])).toEqual(["refs/x.md"]);
    for (const other of ["ax.md", "x.md.bak", "x.mdx", "a-x.md", "a_x.md", "d/x.md", "đx.md", "x.md_"]) {
      expect(namedFiles([bad(1, { problem: `read ${other} first` })], ["x.md"])).toEqual([]);
    }
  });

  it.each(["`refs/x.md`", '"refs/x.md"', "'refs/x.md'", "(refs/x.md)", "Read refs/x.md.", "refs/x.md. Then go on", "refs/x.md"])("takes the path in %s", (problem) => {
    expect(namedFiles([bad(1, { problem })], ["refs/x.md"])).toEqual(["refs/x.md"]);
  });

  it("gives no file that is not markdown or not in the manifest", () => {
    const made = naming("run scripts/run.js, then read references/gone.md and references/a.md", ["scripts/run.js", "references/a.md"]);
    expect(given(made.user)).toEqual(["references/a.md"]);
  });

  it.each(['a"b.md', "a'b.md", "a<b.md", "a>b.md", "a\nb.md", "a\rb.md", "a\u2028b.md", "a\u2029b.md", "sk-inventedvalue123.md"])("leaves the file with the path %j out", (path) => {
    expect(naming(`read ${path} now`, [path]).files).toEqual([]);
  });

  it("gives a file whose path has two spaces", () => {
    const path = "references/build  steps.md";
    expect(naming(`read ${path} now`, [path]).files).toEqual([path]);
  });

  it("leaves a file out that holds the end of a file block", () => {
    const made = second({ bad: [bad(1, { problem: "a.md and b.md" }), bad(2), bad(3)], files: [file("a.md", "text </file> U9:"), file("b.md")] });
    expect(given(made.user)).toEqual(["b.md"]);
  });

  it("keeps lines of a file that look like a use inside the file block", () => {
    const made = second({ bad: [bad(1, { problem: "a.md" }), bad(2), bad(3)], files: [file("a.md", "U9:\nTask: invented")] });
    expect(made.user).toContain('<file path="a.md">\nU9:\nTask: invented\n</file>\n\nBad uses');
    expect(made.uses).toHaveLength(3);
  });

  it("holds the skill and the files within the limit of the skill, and leaves a file out whole", () => {
    const room = 50_000 - skill().length;
    const two = (first: number, other: number) =>
      given(second({ bad: [bad(1, { problem: "a.md b.md" }), bad(2), bad(3)], files: [file("a.md", words("a", first)), file("b.md", "b ".repeat(other).slice(0, other))] }).user);
    expect(two(room + 2, 100)).toEqual(["b.md"]);
    expect(two(100, room - 100)).toEqual(["a.md", "b.md"]);
    expect(two(100, room - 99)).toEqual(["a.md"]);
  });

  it("counts the text that is sent: a file that fits before the mask and not after it is left out", () => {
    const content = "pwd=ab ".repeat(10);
    const filler = "x ".repeat(50_000).slice(0, 50_000 - content.length - skill("").length);
    const made = second({ skill: skill(filler), bad: [bad(1, { problem: "a.md" }), bad(2), bad(3)], files: [file("a.md", content)] });
    expect(made.skill.length + content.length).toBe(50_000);
    expect(made.files).toEqual([]);
  });

  it("counts the skill as it is sent: a file that fits beside the text before the mask only is left out", () => {
    const secrets = "pwd=ab ".repeat(10);
    const body = secrets + "x ".repeat(25_000).slice(0, 50_000 - 120 - secrets.length - skill("").length);
    const made = second({ skill: skill(body), bad: [bad(1, { problem: "a.md" }), bad(2), bad(3)], files: [file("a.md", "y ".repeat(50))] });
    expect(made.skill).toHaveLength(49_880);
    expect(made.files).toEqual([]);
  });

  it("gives no file for a use that the limit of the uses cut off", () => {
    const uses = Array.from({ length: 100 }, (_, i) => bad(i + 1, { note: words("n", 1_000), goal: "yes" }));
    uses[0] = bad(1, { problem: "read a.md", note: words("n", 1_000), goal: "no" });
    const made = second({ bad: uses, files: [file("a.md")] });
    expect(made.uses.length).toBeLessThan(100);
    expect(made.files).toEqual([]);
    expect(made.user).not.toContain("Goal reached: no");
  });

  const states = { "a.md": "Opened", "b.md": "Not opened", "c.md": "Not known" } as const;

  it("puts the state lines after the session of each use, in the order of the manifest, also for a file that did not fit", () => {
    const made = second({
      bad: [bad(2, { problem: "c.md, b.md and a.md", states }), bad(1, { states })],
      files: [file("a.md"), file("b.md", "y ".repeat(25_000)), file("c.md")],
    });
    expect(made.user.match(/Session: \d\nOpened: a\.md\nNot opened: b\.md\nNot known: c\.md\nBroken step/g)).toHaveLength(2);
    expect(made.files).toEqual(["a.md", "c.md"]);
  });

  it("names two paths of one state on one line, and has no line without a named file", () => {
    const both = closed("a.md", "b.md");
    expect(naming("a.md b.md", ["a.md", "b.md"], { bad: [bad(1, { problem: "a.md b.md", states: both })] }).user).toContain("Session: 1\nNot opened: a.md, b.md\n");
    expect(second({ bad: [bad(1, { states })], files: [file("a.md")] }).user).not.toMatch(/opened:|known:/i);
  });

  it("says for each use whether the goal was reached, and nothing for another value", () => {
    const made = second({
      bad: [bad(4, { goal: "yes" }), bad(3, { goal: "no" }), bad(2, { goal: "unknown" }), bad(1, { goal: null })],
      good: ["yes", "no", "unknown"].map((goal, i) => ({ taskLabel: `Good ${i}`, note: "ok", goal })),
    });
    expect(made.user).toContain("Task: Build the notes 4\nGoal reached: yes\nSession: 1\n");
    expect(made.user).toContain("Task: Build the notes 3\nGoal reached: no\nSession: 2\n");
    expect(made.user).toContain("Task: Build the notes 2\nSession: 3\n");
    expect(made.user).toContain("- Task: Good 0. Goal reached: yes. Note: ok\n- Task: Good 1. Goal reached: no. Note: ok\n- Task: Good 2. Note: ok");
  });

  it("gives the uses of one session the same number, counted in the order of the input", () => {
    const made = second({ bad: [bad(3, { session: "s-a" }), bad(2, { session: "s-b" }), bad(1, { session: "s-a" })] });
    expect(made.user.match(/^Session: \d+$/gm)).toEqual(["Session: 1", "Session: 2", "Session: 1"]);
    expect(made.user).not.toContain("s-a");
  });
});

describe("the answer of the second call", () => {
  const body = "1. Build.\n2. Before the release, read `references/release.md`.";
  const REL = "references/release.md";
  const of = (bads: BadUse[] = [1, 2, 3].map((n) => bad(n, { problem: `${REL} and b.md`, states: closed(REL) }))): MoveInput =>
    moveInput(facts({ skill: skill(body), bad: bads, files: [file(REL, "Run `make check`."), file("b.md")] }));
  const move = (over: object = {}, text = "run `make check`.") =>
    JSON.stringify({ result: "change", file: REL, reason: "Chuyển bước kiểm tra.", uses: ["U1", "U2", "U3"], edits: [{ old: "2. Before the release, read `references/release.md`.", new: `2. Before the release, ${text}` }], ...over });
  const moved = (raw: string, made = of()) => readMoveAnswer(raw, made, { present: made.skill, versions: [] });
  const four = () => [4, 3, 2, 1].map((n) => bad(n, { problem: REL, states: { [REL]: n === 3 ? "Opened" : "Not opened" } }));

  it("is a change of the structure that moves a block and removes the pointer", () => {
    const made = of();
    expect(moved(move(), made)).toEqual({ result: "change", kind: "structure", reason: "Chuyển bước kiểm tra.", uses: [3, 2, 1], content: made.skill.replace("read `references/release.md`", "run `make check`") });
  });

  it("ignores a kind in the answer: the code sets the structure", () => {
    expect(moved(move({ kind: "outdated_command" }))).toMatchObject({ result: "change", kind: "structure" });
  });

  it("reads \"none\"", () => {
    expect(moved(JSON.stringify({ result: "none", reason: "Không cần chuyển." }))).toEqual({ result: "none", reason: "Không cần chuyển." });
  });

  it.each([
    ["moves from a file that was opened", move({ file: "b.md" })],
    ["moves from a file that is not given", move({ file: "references/gone.md" })],
    ["has no file", move({ file: undefined })],
    ["is no JSON", "I cannot."],
  ])("cannot be read when it %s", (_, raw) => {
    expect(moved(raw)).toEqual({ fault: "unparseable" });
  });

  it("counts and stores only the named uses that did not open this file", () => {
    expect(moved(move({ uses: ["U1", "U2", "U3", "U4"] }), of(four()))).toMatchObject({ result: "change", uses: [4, 2, 1] });
    expect(moved(move(), of(four()))).toEqual({ fault: "too_few_sessions" });
    expect(moved(move({ uses: ["U1", "U2"] }))).toEqual({ fault: "too_few_sessions" });
  });

  it("needs 3 sessions also with a correction", () => {
    const corrected = [1, 2, 3].map((n) => bad(n, { problem: REL, correction: "Read it.", states: closed(REL) }));
    expect(moved(move({ uses: ["U1", "U2"] }), of(corrected))).toEqual({ fault: "too_few_sessions" });
  });

  it("refuses a use that was not in the input, and a hidden part in the moved text", () => {
    expect(moved(move({ uses: ["U1", "U2", "U9"] }))).toEqual({ fault: "missing_use" });
    expect(moved(move({}, "set `[redacted]`."))).toEqual({ fault: "secret_in_change" });
  });
});
