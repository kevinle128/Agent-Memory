import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildKey, freezeSet, type Decision } from "./key.js";
import { PROMPT_FILE } from "./packet.js";
import { exampleCases, temp } from "./test-support.js";

const sha = (path: string | URL) => createHash("sha256").update(readFileSync(path)).digest("hex");

type Said = [goal: string, follow: string, step?: string];

/** The example cases as a frozen set, with two grader runs. */
function frozen(a: Said[], b: Said[], decisions: Record<string, Decision> = {}) {
  const { out: cases, rows } = exampleCases();
  const dir = temp();
  const { caseSet } = JSON.parse(readFileSync(join(cases, "manifest.json"), "utf8"));
  const names = rows.map((r, i) => ({ case: `case-0${i + 1}`, id: r.id }));
  const write = (name: string, value: unknown) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const caseFile = write("cases.json", names);
  const freeze = join(dir, "manifest.json");
  freezeSet({ cases, caseFile, out: freeze });
  const run = (name: string, answers: Said[]) =>
    write(name, {
      settings: { model: name, run: 1 },
      promptSha256: sha(PROMPT_FILE),
      caseSetSha256: caseSet,
      cases: Object.fromEntries(answers.map(([goal, follow, step], i) => [names[i]!.id, { error: null, raw: JSON.stringify({ goal, follow, note: "n", ...(step && { problem: { step, text: "p" } }), evidence: ["t1"] }) }])),
    });
  const o = { cases, caseFile, a: run("grader-a", a), b: run("grader-b", b), decisions: write("decisions.json", decisions), freeze, out: join(dir, "key.json") };
  return { o, ids: names.map((n) => n.id), read: () => JSON.parse(readFileSync(o.out, "utf8")) };
}

const same: Said[] = [["yes", "full"], ["no", "broken", "S1"], ["yes", "broken", "S2"], ["yes", "not_used"]];

describe("the freeze of a case set", () => {
  it("records the prompt, the case file and the packets as they are", () => {
    const { o } = frozen(same, same);
    const freeze = JSON.parse(readFileSync(o.freeze, "utf8"));
    expect([freeze.prompt, freeze.cases, Object.keys(freeze.packets).length]).toEqual([sha(PROMPT_FILE), sha(o.caseFile), 4]);
  });
});

describe("key from two grader runs and the decisions", () => {
  it("keeps what the graders agree on, accepts either step, and takes a decision for one question only", () => {
    // Case 2: another step only. Case 3: another goal and another follow. Case 4: another follow only.
    const b: Said[] = [["yes", "full"], ["no", "broken", "S2"], ["no", "full"], ["yes", "broken", "S1"]];
    const { o, ids, read } = frozen(same, b, { "case-03": { goal: "yes", follow: "broken", step: "S2" }, "case-04": { follow: "broken" } });
    const made = buildKey(o);
    const key = read();
    expect(ids.map((id) => [key[id].goal, key[id].follow, key[id].problem, key[id].source.goal, key[id].source.follow])).toEqual([
      ["yes", "full", ["none"], "both agreed", "both agreed"],
      ["no", "broken", ["S1", "S2"], "both agreed", "both agreed"],
      ["yes", "broken", ["S2"], "Human", "Human"],
      // No step in the decision: the step of the grader that says broken.
      ["yes", "broken", ["S1"], "both agreed", "Human"],
    ]);
    expect(made).toMatchObject({ rows: 4, goal: { yes: 3, no: 1, unknown: 0 }, follow: { full: 1, broken: 3, not_used: 0, unknown: 0 }, eitherStep: 1, decided: { goal: 1, follow: 2 } });
    // The freeze manifest names the key.
    expect(JSON.parse(readFileSync(o.freeze, "utf8")).key).toBe(sha(o.out));
    expect(made.sha256).toBe(sha(o.out));
  });

  it("keeps a decision that a grader contradicts, and names each question that is still open", () => {
    const b: Said[] = [["no", "full"], ["no", "broken", "S1"], ["yes", "full"], ["yes", "not_used"]];
    const open = frozen(same, b);
    expect(() => buildKey(open.o)).toThrow("case-01 (goal), case-03 (follow)");
    const decided = frozen(same, b, { "case-01": { goal: "yes" }, "case-03": { follow: "broken", step: "S1" } });
    buildKey(decided.o);
    expect(decided.read()[decided.ids[2]!]).toMatchObject({ follow: "broken", problem: ["S1"] });
  });

  it.each([
    ["a decision for an unknown case", { "case-09": { goal: "yes" } }, "case-09"],
    ["a decision whose id is another case", { "case-01": { goal: "yes", id: "c000" } }, "case-01"],
    ["a step that the packet does not hold", { "case-01": { follow: "broken", step: "S99" } }, "S99"],
    ["a broken skill with no step from anyone", { "case-01": { follow: "broken" } }, "case-01"],
  ] as const)("refuses %s", (_, decisions, named) => {
    const { o } = frozen(same, same, decisions as never);
    expect(() => buildKey(o)).toThrow(named);
  });

  it("refuses a case without an answer, a run of another case set or prompt, and a changed case file", () => {
    const short = frozen(same.slice(0, 3), same);
    expect(() => buildKey(short.o)).toThrow("case-04");
    for (const [field, message] of [["caseSetSha256", "case set"], ["promptSha256", "prompt"]] as const) {
      const other = frozen(same, same);
      writeFileSync(other.o.a, readFileSync(other.o.a, "utf8").replace(new RegExp(`"${field}":"[0-9a-f]+"`), `"${field}":"x"`));
      expect(() => buildKey(other.o)).toThrow(message);
    }
    const changed = frozen(same, same);
    writeFileSync(changed.o.caseFile, readFileSync(changed.o.caseFile, "utf8") + "\n");
    expect(() => buildKey(changed.o)).toThrow("frozen");
  });
});
