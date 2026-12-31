/** The input of the call that writes a change of a skill, the reading of its answer and the checks by code. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IMPROVE_PROMPT, improveInput, readImproveAnswer, type BadUse, type ImproveFacts, type ImproveInput } from "./improve.js";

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
