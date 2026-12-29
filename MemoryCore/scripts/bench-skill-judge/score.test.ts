import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunFile } from "./run.js";
import { checkRuns, choose, compareRuns, costOf, renderTable, withoutCache, scoreRuns, wilson, type KeyCase, type Price } from "./score.js";
import { exampleCases, temp } from "./test-support.js";

function fixtures() {
  const { out: cases, ids } = exampleCases();
  const caseSetSha256 = JSON.parse(readFileSync(join(cases, "manifest.json"), "utf8")).caseSet as string;
  const answer = (goal: string, follow: string, step: string | null = null, evidence = ["t1"]) =>
    JSON.stringify({ goal, follow, note: "n", ...(step ? { problem: { step, text: "p" } } : {}), evidence });
  const run = (model: string, n: number, raws: Record<string, string | null>, wall = 1000): RunFile => ({
    settings: { model, route: "gateway", run: n, effort: null, maxTokens: 4096, date: "2030-01-01", toolVersion: "1", timeoutMs: 1, request: {} },
    promptSha256: "p",
    caseSetSha256,
    stop: null,
    cases: Object.fromEntries(
      Object.entries(raws).map(([name, raw], i) => [
        ids[name as keyof typeof ids],
        {
          done: true,
          reserved: 0,
          carried: 0,
          wallMs: wall + i * 1000,
          raw,
          parsed: raw === null ? null : { ...JSON.parse(raw), evidence: [], correctionDropped: false, evidenceCited: 1 },
          error: raw === null ? "call_error" : null,
          tokens: raw === null ? null : { prompt: 1000, completion: 100, reasoning: 0, cacheRead: 200, cacheCreation: 0 },
        },
      ]),
    ),
  });
  const key: Record<string, KeyCase> = {
    [ids.completed]: { goal: "yes", follow: "full", problem: "none" },
    [ids.abandoned]: { goal: "no", follow: "broken", problem: "S2" },
    [ids["not-applied"]]: { goal: "yes", follow: "broken", problem: "S2" },
    [ids["task-cut"]]: { goal: "unknown", follow: "unknown", problem: "none" },
  };
  // Run a: all right, but the step of the third case and both answers of the last one.
  const a = run("cx/a", 1, { completed: answer("yes", "full"), abandoned: answer("no", "broken", "S2"), "not-applied": answer("yes", "broken", "S3", ["t1", "t99"]), "task-cut": answer("yes", "full") });
  // Run b: the third case is called followed in full, and the last call failed.
  const b = run("cx/a", 2, { completed: answer("yes", "full"), abandoned: answer("no", "broken", "S2"), "not-applied": answer("yes", "full"), "task-cut": null });
  return { cases, ids, key, a, b };
}

describe("compare of two key runs", () => {
  it("compares the two questions on their own, the step only when both say broken, and not the evidence", () => {
    const { a, b, ids } = fixtures();
    const out = compareRuns(a, b);
    expect([out.cases[ids.completed]!.agreed, out.cases[ids.abandoned]!.agreed, out.cases[ids["not-applied"]]!.agreed, out.cases[ids["task-cut"]]!.agreed]).toEqual([true, true, false, false]);
    expect([out.agreed, out.total, out.rate]).toEqual([2, 4, 0.5]);
    expect([out.goal, out.follow]).toEqual([{ agreed: 3, rate: 0.75 }, { agreed: 2, rate: 0.5 }]);
    const onlyStep = structuredClone(a);
    onlyStep.cases[ids.abandoned]!.parsed!.problem = { step: "S1", text: "p" };
    const other = compareRuns(a, onlyStep);
    expect([other.rate, other.goal.rate, other.follow.rate]).toEqual([0.75, 1, 1]);
  });

  it("refuses runs of another prompt or case set", () => {
    const { a, b } = fixtures();
    expect(() => compareRuns(a, { ...b, promptSha256: "q" })).toThrow("prompt");
    expect(() => compareRuns(a, { ...b, caseSetSha256: "q" })).toThrow("case set");
  });

  it("flags a Fable row with much more input than the Opus row of the same case", () => {
    const { a, ids } = fixtures();
    const as = (model: string, prompts: Record<string, number>) => {
      const run = structuredClone(a);
      run.settings.model = model;
      for (const [id, row] of Object.entries(run.cases)) row.tokens!.prompt = prompts[id] ?? 1000;
      return run;
    };
    const fable = as("claude-fable-5-2", { [ids.completed]: 1501, [ids.abandoned]: 1500 });
    const opus = as("claude-opus-5-6", {});
    expect(compareRuns(fable, opus).largeFablePrompts).toEqual([ids.completed]);
    expect(compareRuns(opus, fable).largeFablePrompts).toEqual([ids.completed]);
    expect(compareRuns(a, opus).largeFablePrompts).toBeNull();
  });
});

describe("score", () => {
  it("counts goal right, follow right, step right where the key says broken, and evidence", () => {
    const { cases, key, a } = fixtures();
    const [run] = scoreRuns({ key, runs: [a], cases, prices: {} }).runs;
    expect(run!.goal).toEqual({ right: 3, n: 4 });
    expect(run!.follow).toEqual({ right: 3, n: 4 });
    expect(run!.step).toEqual({ right: 1, n: 2 });
    expect(run!.evidence).toEqual({ right: 4, n: 5 });
    expect(run!.byGoal.unknown).toEqual({ right: 0, n: 1 });
    expect(run!.byFollow.broken).toEqual({ right: 2, n: 2 });
    expect([run!.goalGave, run!.followGave]).toEqual([{ "unknown → yes": 1 }, { "unknown → full": 1 }]);
    expect(run!.wallMs).toEqual({ median: 2500, max: 4000 });
    expect(run!.tokens).toEqual({ prompt: 4000, completion: 400, reasoning: 0, cacheRead: 800, cacheCreation: 0 });
    expect(run!.cost).toBeNull();
  });

  it("takes a step of the accepted set, and gives no step right to an answer that does not say broken", () => {
    const { cases, key, a, b, ids } = fixtures();
    const either = { ...key, [ids["not-applied"]]: { goal: "yes", follow: "broken", problem: ["S2", "S3"] as string[] } } as const;
    expect(scoreRuns({ key: either, runs: [a], cases, prices: {} }).runs[0]!.step).toEqual({ right: 2, n: 2 });
    expect(scoreRuns({ key, runs: [b], cases, prices: {} }).runs[0]!.step).toEqual({ right: 1, n: 2 });
  });

  it("gives no step right to a broken answer that names no step, and compares two of them as agreed", () => {
    const { cases, key, a, ids } = fixtures();
    const row = a.cases[ids.abandoned]!;
    // No step is required, and something forbidden was done.
    const { steps } = JSON.parse(readFileSync(join(cases, ids.abandoned, "packet.meta.json"), "utf8")) as { steps: string[] };
    const names = ["t", "r", "c", "f", ...steps.flatMap((step) => ["q_" + step.slice(1), "d_" + step.slice(1)])];
    a.cases[ids.abandoned] = { ...row, raw: JSON.stringify(Object.fromEntries(names.map((name) => [name, { noul: name === "f" ? 0.9 : 0.1 }]))) };
    a.settings.route = "jev";
    const only = { ...a, cases: { [ids.abandoned]: a.cases[ids.abandoned]! } };
    expect(scoreRuns({ key, runs: [only], cases, prices: {} }).runs[0]).toMatchObject({ follow: { right: 1 }, step: { right: 0, n: 2 } });
    expect(compareRuns(only, only).cases[ids.abandoned]).toMatchObject({ agreed: true });
  });

  it("scores a failed or missing answer as wrong on both questions", () => {
    const { cases, key, b } = fixtures();
    const [run] = scoreRuns({ key, runs: [b], cases, prices: {} }).runs;
    expect([run!.goal, run!.follow]).toEqual([{ right: 3, n: 4 }, { right: 2, n: 4 }]);
    expect(run!.failures).toEqual({ call_error: 1 });
    expect(run!.followGave).toEqual({ "broken → full": 1, "unknown → call_error": 1 });
  });

  it("parses the stored raw answer again, not the stored parse", () => {
    const { cases, key, a, ids } = fixtures();
    a.cases[ids.completed]!.parsed!.follow = "not_used";
    expect(scoreRuns({ key, runs: [a], cases, prices: {} }).runs[0]!.follow.right).toBe(3);
  });

  it("gives stability over both answers of the runs of one model, and cost from the price list", () => {
    const { cases, key, a, b } = fixtures();
    const prices = { "cx/a": { input: 2, cachedInput: 1, output: 10, source: "invented", date: "2030-01-01" } };
    const out = scoreRuns({ key, runs: [a, b], cases, prices });
    expect(out.stability).toEqual({ "cx/a": { same: 2, n: 4 } });
    // 3,200 input and 800 cached input at 2 and 1 dollars, 400 output at 10 dollars, for each million.
    expect(out.runs[0]!.cost).toBeCloseTo((3200 * 2 + 800 * 1 + 400 * 10) / 1e6, 9);
  });

  it("does not mix two reasoning levels of one model", () => {
    const { cases, key, a, b } = fixtures();
    const high = { ...b, settings: { ...b.settings, effort: "high" } };
    const out = scoreRuns({ key, runs: [a, high], cases, prices: {} });
    expect(out.stability).toEqual({});
    expect(renderTable(out)).toContain("cx/a (high) run 2");
  });

  it("does not print a reasoning count that no call reported", () => {
    const { cases, key, a } = fixtures();
    for (const row of Object.values(a.cases)) row.tokens!.reasoning = null;
    const out = scoreRuns({ key, runs: [a], cases, prices: {} });
    expect(out.runs[0]!.tokens.reasoning).toBeNull();
    expect(renderTable(out)).toContain("4000 / 400 / -");
  });

  it("counts a run with another prompt", () => {
    const { cases, key, a } = fixtures();
    const [run] = scoreRuns({ key, runs: [{ ...a, promptSha256: "another" }], cases, prices: {} }).runs;
    expect([run!.goal, run!.follow, run!.step]).toEqual([{ right: 3, n: 4 }, { right: 3, n: 4 }, { right: 1, n: 2 }]);
  });

  it("refuses a run of another case set", () => {
    const { cases, key, a } = fixtures();
    expect(() => scoreRuns({ key, runs: [{ ...a, caseSetSha256: "q" }], cases, prices: {} })).toThrow("case set");
  });

  it("prints N, the points of a case, each question with its key counts and Wilson intervals", () => {
    const { cases, key, a, b } = fixtures();
    const table = renderTable(scoreRuns({ key, runs: [a, b], cases, prices: {} }));
    expect(table).toContain("N = 4 cases, one case = 25.0 points");
    expect(table).toMatch(/goal right \(4\)\s+3\/4/);
    expect(table).toMatch(/follow right \(4\)\s+3\/4/);
    expect(table).toMatch(/broken \(2\)\s+2\/2/);
    expect(table).toContain("cx/a run 2");
    expect(table).toContain("75% [30-95]");
    expect(table).toContain("no list price");
  });

  it("puts goal right, follow right and both right next to how often the two graders agree", () => {
    const { cases, key, a, b } = fixtures();
    const out = scoreRuns({ key, runs: [a, b], graders: [a, b], cases, prices: {} });
    expect(out.runs.map((r) => r.both)).toEqual([{ right: 3, n: 4 }, { right: 2, n: 4 }]);
    expect(out.graders).toEqual({ goal: { right: 3, n: 4 }, follow: { right: 2, n: 4 }, both: { right: 2, n: 4 } });
    const table = renderTable(out);
    expect(table).toContain("the two graders agree");
    // The two runs are of one model: the mean of both right, the lowest and the highest run, and the first one.
    expect(out.models).toEqual([{ name: "cx/a", route: "gateway", runs: 2, both: 0.625, low: 0.5, high: 0.75, first: 0.75, goal: 0.75, follow: 0.625, costPerCase: null, secondsPerCase: 2.5, passes: false, close: true, sent: null, caught: { right: 3, n: 4 }, alarm: { right: 0, n: 2 } }]);
    expect(table).toMatch(/cx\/a\s+2\s+62\.5%\s+50\.0-75\.0%\s+75\.0%\s+75\.0%\s+62\.5%\s+no\s+yes\s+-\s+2\.5\s+-/);
    expect(table).toContain("Choice (GPT models only): no model passes the gate of 80 %.");
    expect(table).not.toContain("outside the choice");
    expect(table).toMatch(/goal right \(4\)\s+3\/4[^\n]*3\/4[^\n]*3\/4/);
    expect(table).toMatch(/follow right \(4\)\s+3\/4[^\n]*2\/4[^\n]*2\/4/);
    expect(table).toMatch(/both right \(4\)\s+3\/4[^\n]*2\/4[^\n]*2\/4/);
    expect(() => scoreRuns({ key, runs: [a], graders: [a, { ...b, caseSetSha256: "q" }], cases, prices: {} })).toThrow("case set");
  });

  it("does not score a call with another iteration, and prints how many there are", () => {
    const { cases, key, a, b, ids } = fixtures();
    const claude: RunFile = { ...structuredClone(a), settings: { ...a.settings, route: "claude-code" } };
    for (const row of Object.values(claude.cases)) row.iterationTypes = ["message"];
    Object.assign(claude.cases[ids.completed]!, { error: "extra_iteration", parsed: null, iterationTypes: ["message", "advisor_message", "message"] });
    // A row with no list at all is refused too, and it is counted with the others.
    Object.assign(claude.cases[ids.abandoned]!, { error: "extra_iteration", parsed: null, iterationTypes: undefined });
    const out = scoreRuns({ key, runs: [claude, b], cases, prices: {} });
    expect(out.runs[0]!.goal).toEqual({ right: 1, n: 4 });
    expect(out.runs[0]!.failures).toEqual({ extra_iteration: 2 });
    expect(out.runs.map((r) => r.otherIterations)).toEqual([2, null]);
    expect(renderTable(out)).toMatch(/calls not made in one pass\s+2\s+-/);
  });
});

describe("the choice rule on both right", () => {
  const model = (name: string, rate: number, cost: number | null, more: { route?: string; first?: number } = {}) => ({ name, route: "gateway", first: rate, rate, cost, ...more });

  it("drops each model below 80 %, then takes the cheapest at most 5 points below the best", () => {
    expect(choose([model("big", 0.95, 9), model("mid", 0.9, 3), model("small", 0.89, 1), model("weak", 0.79, 0.1)])).toEqual({ passing: ["big", "mid", "small"], winner: "mid", roundTwo: ["big", "mid"], best: 0.95 });
    // Exactly 80 % passes, and exactly 5 points below the best counts.
    expect(choose([model("big", 0.85, 9), model("small", 0.8, 1)]).winner).toBe("small");
  });

  it("names no winner when no model passes, and prefers a known price", () => {
    expect(choose([model("a", 0.7, 1)])).toEqual({ passing: [], winner: null, roundTwo: ["a"], best: 0.7 });
    expect(choose([model("a", 0.9, null), model("b", 0.9, 5)]).winner).toBe("b");
  });

  it("sends the best two of the first runs to round 2, also below 80 %", () => {
    expect(choose([model("a", 0.5, 1), model("b", 0.7, 5), model("c", 0.6, 1)])).toMatchObject({ passing: [], winner: null, roundTwo: ["b", "c"] });
    expect(choose([model("a", 0.9, 1), model("b", 0.5, 1)]).roundTwo).toEqual(["a", "b"]);
  });

  it("chooses among the GPT models only, and takes the two for round 2 from their first runs, the cheaper one on a tie", () => {
    const models = [model("a", 0.9, 5), model("b", 0.9, 2), model("c", 0.9, 9), model("j", 1, 0.1, { route: "jev" }), model("late", 0.95, 1, { first: 0.7 })];
    // The jev model is neither chosen nor the best one that the others are held against.
    expect(choose(models)).toEqual({ passing: ["a", "b", "c", "late"], winner: "late", roundTwo: ["b", "a"], best: 0.95 });
  });
});

describe("choice and another provider", () => {
  const model = (name: string, rate: number, cost: number) => ({ name, route: "gateway", rate, first: rate, cost });

  it("leaves a model of the FPT provider out of the choice and of round 2, also when it is better and cheaper", () => {
    expect(choose([model("cx/a", 0.9, 2), model("fpt/q", 1, 0.1)])).toEqual({ passing: ["cx/a"], winner: "cx/a", roundTwo: ["cx/a"], best: 0.9 });
  });
});

describe("runs that a table may compare", () => {
  const pair = (model: string, run: number) => ({ model, run });
  /** The fixture run `a`, whole, as another model or run. */
  const whole = (model: string, run = 1, stop: RunFile["stop"] = null): RunFile => {
    const { a } = fixtures();
    return { ...a, stop, settings: { ...a.settings, model, run } };
  };

  it("keeps two reasoning settings of one model apart", () => {
    const high = whole("cx/a");
    high.settings.effort = "high";
    const made = checkRuns([whole("cx/a"), high], [pair("cx/a", 1), pair("cx/a (high)", 1)], 4);
    expect(made.lines).toEqual(["cx/a run 1: complete", "cx/a (high) run 1: complete"]);
    expect(made.refusal).toBeNull();
    expect(made.compared.map((r) => r.settings.effort)).toEqual([null, "high"]);
  });

  it("takes a failed call of jev as a final named failure, and not one of another model", () => {
    const failed = (model: string, route: "jev" | "gateway") => {
      const run = whole(model);
      run.settings.route = route;
      Object.assign(Object.values(run.cases)[0]!, { error: "call_error", raw: null, parsed: null, tokens: null });
      return run;
    };
    const made = checkRuns([failed("jev-x", "jev"), failed("cx/a", "gateway")], [pair("jev-x", 1), pair("cx/a", 1)], 4);
    expect(made.lines).toEqual(["jev-x run 1: complete", "cx/a run 1: incomplete, 3 of 4 cases with a final answer"]);
    expect(made.refusal).toContain("cx/a run 1");
    expect(made.refusal).not.toContain("jev-x");
  });

  it("lists each expected run with its state and its stop, and refuses while one is missing or incomplete", () => {
    const short = whole("cx/c", 1, "budget");
    delete short.cases[Object.keys(short.cases)[0]!];
    const failed = whole("cx/d");
    Object.values(failed.cases)[0]!.error = "call_error";
    const expected = ["cx/a", "cx/b", "cx/c", "cx/d"].map((m) => pair(m, 1));
    const made = checkRuns([whole("cx/a"), short, failed], expected, 4);
    expect(made.lines).toEqual([
      "cx/a run 1: complete",
      "cx/b run 1: missing",
      "cx/c run 1: incomplete, 3 of 4 cases with a final answer, stop: budget",
      "cx/d run 1: incomplete, 3 of 4 cases with a final answer",
    ]);
    expect(made.refusal).toContain("cx/b run 1, cx/c run 1, cx/d run 1");
    expect(made.compared).toEqual([]);
  });

  it("counts a timeout or an unreadable answer as final, and a call that a later run repeats as not final", () => {
    const run = whole("cx/a");
    const rows = Object.values(run.cases);
    [rows[0]!.error, rows[1]!.error] = ["timeout", "unparseable"];
    expect(checkRuns([run], [pair("cx/a", 1)], 4).refusal).toBeNull();
    rows[2]!.error = "extra_iteration";
    expect(checkRuns([run], [pair("cx/a", 1)], 4).refusal).not.toBeNull();
    rows[2]!.error = null;
    rows[3]!.done = false;
    expect(checkRuns([run], [pair("cx/a", 1)], 4).refusal).not.toBeNull();
  });

  it("compares the expected runs only, in the expected order, and names the other files", () => {
    const made = checkRuns([whole("cx/a"), whole("cx/b"), whole("cx/a", 2)], [pair("cx/b", 1), pair("cx/a", 1)], 4);
    expect(made.refusal).toBeNull();
    expect(made.compared.map((r) => [r.settings.model, r.settings.run])).toEqual([["cx/b", 1], ["cx/a", 1]]);
    expect(made.lines).toContain("cx/a run 2: not expected, not in the table");
  });

  it("allows one run for all and more runs that are the same for each repeated model", () => {
    const runs = [whole("cx/a"), whole("cx/a", 2), whole("cx/a", 3), whole("cx/b"), whole("cx/b", 2), whole("cx/b", 3), whole("cx/c")];
    const all = runs.map((r) => pair(r.settings.model, r.settings.run));
    const spare = whole("cx/c", 2);
    expect(checkRuns(runs, all, 4).refusal).toBeNull();
    // One repeated model with a run less than the other.
    expect(checkRuns(runs, all.filter((p) => !(p.model === "cx/b" && p.run === 3)), 4).refusal).toContain("unequal sets");
    // A model without the run that all others have.
    expect(checkRuns([...runs, spare], all.filter((p) => !(p.model === "cx/c")).concat(pair("cx/c", 2)), 4).refusal).toContain("unequal sets");
  });

  it("refuses two files of one run", () => {
    expect(checkRuns([whole("cx/a"), whole("cx/a")], [pair("cx/a", 1)], 4).refusal).toContain("two files");
  });

  it("prints the list and no table from the command line while a run is missing", async () => {
    const { cases, key } = fixtures();
    const [runs, keyFile] = [temp(), join(temp(), "key.json")];
    writeFileSync(keyFile, JSON.stringify(key));
    writeFileSync(join(runs, "cx_a.run1.json"), JSON.stringify(whole("cx/a")));
    const grader = join(temp(), "grader.json");
    writeFileSync(grader, JSON.stringify(whole("grader")));
    const table = (expected: string) =>
      new Promise<{ code: unknown; stdout: string; stderr: string }>((done) => {
        const folder = fileURLToPath(new URL(".", import.meta.url));
        execFile(process.execPath, ["--import", "tsx", "cli.ts", "table", "--runs", runs, "--key", keyFile, "--cases", cases, "--a", grader, "--b", grader, "--expect", expected], { cwd: folder }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }));
      });
    const refused = await table("cx/a:1,cx/b:1");
    expect([refused.code, refused.stdout.includes("cx/b run 1: missing"), refused.stdout.includes("N = 4")]).toEqual([1, true, false]);
    const made = await table("cx/a:1");
    expect([made.code, made.stdout.includes("cx/a run 1: complete"), made.stdout.includes("N = 4")]).toEqual([0, true, true]);
    expect(made.stdout).toContain("the two graders agree");
    expect((await table("cx/a")).stderr).toContain("--expect");
  });
});

describe("list prices of the contestants", () => {
  const prices = JSON.parse(readFileSync(new URL("./prices.json", import.meta.url), "utf8")) as Record<string, Price>;

  it("prices a token that is written to the cache at the write price, when the model has one", () => {
    const tokens = { prompt: 1000, completion: 100, cacheRead: 200, cacheCreation: 300 };
    const price = { input: 2, cachedInput: 0.1, output: 10, source: "x", date: "2030-01-01" };
    expect(costOf(tokens, { ...price, cacheWrite: 2.5 })).toBeCloseTo((500 * 2 + 200 * 0.1 + 300 * 2.5 + 100 * 10) / 1e6, 12);
    expect(costOf(tokens, price)).toBeCloseTo((800 * 2 + 200 * 0.1 + 100 * 10) / 1e6, 12);
  });

  const long = { above: 100_000, input: 0.5, cachedInput: 0.05, cacheWrite: 1, output: 2.5 };
  const tiered = { input: 0.1, cachedInput: 0.01, cacheWrite: 0.2, output: 0.5, long, source: "x", date: "2030-01-01" };

  it("prices a call with a long prompt at the second row of the price", () => {
    const call = (prompt: number) => ({ prompt, completion: 1000, cacheRead: 0, cacheCreation: 0 });
    expect(costOf(call(100_000), tiered)).toBeCloseTo((100_000 * 0.1 + 1000 * 0.5) / 1e6, 12);
    expect(costOf(call(100_001), tiered)).toBeCloseTo((100_001 * 0.5 + 1000 * 2.5) / 1e6, 12);
    // Without a cache, the written and the read tokens cost as input on both rows.
    const plain = withoutCache({ m: tiered }).m!;
    expect(costOf({ ...call(200_000), cacheRead: 150_000 }, plain)).toBeCloseTo((200_000 * 0.5 + 1000 * 2.5) / 1e6, 12);
    expect(costOf({ ...call(1000), cacheRead: 800 }, plain)).toBeCloseTo((1000 * 0.1 + 1000 * 0.5) / 1e6, 12);
    // A model without a price for a cache write keeps its price for cached input.
    const noWrite = { input: 2, cachedInput: 0.1, output: 10, source: "x", date: "2030-01-01" };
    expect(withoutCache({ g: noWrite }).g).toEqual(noWrite);
    expect(costOf({ ...call(200_000), cacheCreation: 1000 }, plain)).toBeCloseTo((200_000 * 0.5 + 1000 * 2.5) / 1e6, 12);
    expect(costOf({ ...call(1000), cacheCreation: 1000 }, plain)).toBeCloseTo((1000 * 0.1 + 1000 * 0.5) / 1e6, 12);
  });

  it("takes the row of the price from each call, not from the tokens of a whole run", () => {
    const { cases, key, a } = fixtures();
    // Four calls of 1,000 input tokens: each is short, and their sum is not.
    const price = { ...tiered, long: { ...long, above: 3000 } };
    const calls = Object.values(a.cases).map((row) => costOf(row.tokens!, tiered)!);
    expect(scoreRuns({ key, runs: [a], cases, prices: { "cx/a": price } }).runs[0]!.cost).toBeCloseTo(calls.reduce((n, c) => n + c, 0), 12);
  });

  it("has each contestant with a price, the page it was read from and the date", () => {
    expect(prices["fpt/Qwen4-35B-A3B"]).toMatchObject({ input: 0.06, cachedInput: 0.003, output: 0.36, source: "https://factory.fpt.ai/fpt-token-factory" });
    expect(prices["claude-haiku-5-5"]).toMatchObject({ input: 0.1, cachedInput: 0.01, cacheWrite: 0.2, output: 0.5, long });
    // Only a model of which the run reports cache writes has a price for them: the 1-hour one, which is what `claude` itself counts.
    expect(Object.fromEntries(Object.entries(prices).flatMap(([model, p]) => (p.cacheWrite === undefined ? [] : [[model, p.cacheWrite]])))).toEqual({ "claude-haiku-5-5": 0.2, "claude-sonnet-5-6": 4, "claude-opus-5-6": 8, "claude-fable-5-2": 16 });
    expect(Object.keys(prices).sort()).toEqual(["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-6", "claude-sonnet-5-6", "cx/gpt-5.6-luna", "cx/gpt-6-luna", "cx/gpt-6.1-sol", "cx/gpt-6.1-terra", "cx/gpt-6.2-sol", "cx/gpt-6.3-astra", "fpt/Qwen4-35B-A3B", "jev-1.16.0"]);
    // JEV charges its input only.
    expect(prices["jev-1.16.0"]).toMatchObject({ input: 0.042, output: 0, source: "https://docs.typesafe.ai/models" });
    for (const [model, price] of Object.entries(prices).filter(([model]) => model.startsWith("cx/"))) {
      expect(price.input > 0 && price.output > price.input && price.cachedInput! < price.input).toBe(true);
      expect(price.source).toContain("https://developers.openai.com/api/docs/");
      expect(price.source.endsWith("/pricing") || price.source.endsWith(`/${model.slice("cx/".length)}`)).toBe(true);
      expect(price.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    for (const [model, price] of Object.entries(prices).filter(([model]) => model.startsWith("claude-"))) {
      expect(price.input > 0 && price.output > price.input && price.cachedInput! < price.input, model).toBe(true);
      expect(price.source).toBe("https://platform.claude.com/docs/en/about-claude/pricing");
      expect(price.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
