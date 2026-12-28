import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkBorders } from "./border.js";
import { temp } from "./test-support.js";

const WORK = "Review work: reads the change and reports the findings to the person; most effort: reading the changed parts with care and noting every problem.";

/** A stand-in for `claude` that puts the lines `t1` to `t<last>` into one task, and the lines after it into a second one. */
function fakeClaude(last: number | "all", more: Record<string, unknown> = {}) {
  const path = join(temp(), "claude");
  writeFileSync(
    path,
    `#!${process.execPath}
const input = require("node:fs").readFileSync(0, "utf8");
const count = (input.match(/^\\[t\\d+\\] /gm) || []).length;
const end = ${JSON.stringify(last)} === "all" ? count : ${JSON.stringify(last)};
const task = (label, from, to) => ({ label, segments: ["t" + from + "-t" + to], pattern: "execution", status: to === count ? "ongoing" : "done", work_kind: ${JSON.stringify(WORK)} });
const tasks = [task("first", 1, end), ...(end < count ? [task("second", end + 1, count)] : [])];
const model = process.argv[process.argv.indexOf("--model") + 1];
process.stdout.write(JSON.stringify({ is_error: false, result: JSON.stringify({ tasks }), num_turns: 1, usage: { iterations: [] }, modelUsage: { [model]: { inputTokens: 40, outputTokens: 8, costUSD: 0.001 } }, ...${JSON.stringify(more)} }));
`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** The output of a search with team windows: 6 history lines, the load on the second one. */
function search(rows: { after: number; endInWindow: boolean; taskEnd: string | null; sessionEnd?: boolean }[]) {
  const out = temp();
  const items = Array.from({ length: 6 }, (_, i) => ({ id: `i${i}`, turn: 1, type: "user_message", ts: "2030-01-01", text: `request ${i}` }));
  const expected = rows.map((row, i) => ({ case: `case-0${i + 1}`, id: `c${i}`, start: 0, end: 6, load: "i1", taskStart: "i0", sessionEnd: false, ...row }));
  for (const row of expected) {
    const folder = join(out, "team-windows", `after-${row.after}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${row.id}.jsonl`), items.map((x) => `${JSON.stringify(x)}\n`).join(""));
  }
  writeFileSync(join(out, "team-border.json"), JSON.stringify(expected));
  return out;
}

const options = (out: string, claudeBin: string, more: object = {}) => ({ out, claudeBin, model: "claude-haiku-5-5", ledger: join(temp(), "calls.json"), cap: 100, ...more });

describe("border check of the team windows", () => {
  it("is correct when the labelled end is in the window and the model gives the same end", async () => {
    const out = search([{ after: 5, endInWindow: true, taskEnd: "i2" }]);
    const result = await checkBorders(options(out, fakeClaude(3)));
    expect(result.rows).toEqual([expect.objectContaining({ case: "case-01", after: 5, endInWindow: true, verdict: "equal", correct: true, startEqual: true, calls: 1, tokens: 48, costUSD: 0.001 })]);
    expect(result.correct).toEqual({ "5": "1 of 1" });
  });

  it("is wrong when the model ends the task elsewhere", async () => {
    const out = search([{ after: 5, endInWindow: true, taskEnd: "i2" }]);
    const [row] = (await checkBorders(options(out, fakeClaude(4)))).rows;
    expect(row).toMatchObject({ verdict: "different", correct: false });
  });

  it("takes a task that runs to the edge of the window as not found, which is correct when the label ends outside", async () => {
    const out = search([
      { after: 5, endInWindow: false, taskEnd: null },
      { after: 10, endInWindow: true, taskEnd: "i2" },
    ]);
    const result = await checkBorders(options(out, fakeClaude("all")));
    expect(result.rows.map((r) => [r.verdict, r.correct])).toEqual([
      ["not found", true],
      ["not found", false],
    ]);
    expect(result.correct).toEqual({ "5": "1 of 1", "10": "0 of 1" });
  });

  it("takes the last line as the end when the window reaches the end of the session", async () => {
    const out = search([{ after: 10, endInWindow: true, taskEnd: "i5", sessionEnd: true }]);
    const [row] = (await checkBorders(options(out, fakeClaude("all")))).rows;
    expect(row).toMatchObject({ verdict: "equal", correct: true });
  });

  it("writes each call to the ledger, and makes none past the cap", async () => {
    const out = search([
      { after: 5, endInWindow: true, taskEnd: "i2" },
      { after: 10, endInWindow: true, taskEnd: "i2" },
    ]);
    const o = options(out, fakeClaude(3), { cap: 2 });
    writeFileSync(o.ledger, JSON.stringify({ calls: [{ purpose: "proof" }] }));
    const result = await checkBorders(o);
    expect(result.rows.map((r) => r.verdict)).toEqual(["equal", "not run"]);
    expect(result.callsUsed).toBe(2);
    expect(JSON.parse(readFileSync(o.ledger, "utf8")).calls).toEqual([{ purpose: "proof" }, expect.objectContaining({ purpose: "border", case: "case-01", after: 5, tokens: 48, costUSD: 0.001, onePass: true, turns: 1, iterationTypes: [], models: ["claude-haiku-5-5"], output: 8 })]);
  });

  it("sets no output limit on the splitter, as Core sets none", async () => {
    const out = search([{ after: 5, endInWindow: true, taskEnd: "i2" }]);
    // The stand-in fails when the program gets the output limit of the judge.
    const claude = fakeClaude(3);
    writeFileSync(claude, readFileSync(claude, "utf8").replace("const input", "if (process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS) process.exit(7);\nconst input"));
    const [row] = (await checkBorders(options(out, claude))).rows;
    expect(row).toMatchObject({ verdict: "equal" });
  });

  it("counts a call with a second model pass, and does not use its answer", async () => {
    const out = search([{ after: 5, endInWindow: true, taskEnd: "i2" }]);
    const result = await checkBorders(options(out, fakeClaude(3, { num_turns: 2 })));
    expect(result.rows[0]).toMatchObject({ verdict: "no answer", correct: false });
  });

  it("writes results without a line of the window", async () => {
    const out = search([{ after: 5, endInWindow: true, taskEnd: "i2" }]);
    await checkBorders(options(out, fakeClaude(3)));
    expect(readFileSync(join(out, "border-results.json"), "utf8")).not.toMatch(/request \d|Review work/);
  });
});
