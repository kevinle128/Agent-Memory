import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cascadeOf, combine } from "./combine.js";
import { applyRule, jevQuestions, tooLong, type Signals } from "./jev.js";
import { PROMPT_FILE, sha256 } from "./packet.js";
import { runCases, type RunFile, type RunOptions } from "./run.js";
import { renderTable, scoreRuns, type KeyCase } from "./score.js";
import { exampleCases, temp } from "./test-support.js";

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

/** What the fake service says of a case. Unnamed values describe a task that was done as the skill says. */
interface Says {
  t?: number;
  r?: number;
  c?: number;
  f?: number;
  q?: Record<number, number>;
  d?: Record<number, number>;
}

/** A JEV service that answers from `says`, after the next status of `statuses`, as the version that `version` names. */
async function jev(says: (state: string) => Says = () => ({}), statuses: number[] = [], version = "jev-1.16.0") {
  const requests: { path: string; auth: string; headers: string[]; body: Record<string, any> }[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      const body = JSON.parse(text);
      requests.push({ path: req.url!, auth: req.headers.authorization!, headers: Object.keys(req.headers), body });
      const status = statuses.shift() ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      if (status !== 200) return res.end("{}");
      const said = says(body.state);
      const answers = Object.fromEntries(
        Object.keys(body.questions).map((name) => {
          const [letter, n] = name.split("_") as ["t" | "r" | "c" | "f" | "q" | "d", string?];
          const given = n ? said[letter as "q" | "d"]?.[Number(n)] : (said[letter as "t" | "r" | "c" | "f"] as number | undefined);
          return [name, { type: "noul", noul: given ?? (letter === "r" || letter === "c" || letter === "f" ? 0.1 : 0.9) }];
        }),
      );
      res.end(JSON.stringify({ model: version, answers, usage: { input_tokens: 1000, output_tokens: 50 } }));
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { requests, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/some/path` };
}

const PRICE = { input: 0.042, output: 0, source: "invented", date: "2030-01-01" };
const options = (cases: string, url: string, more: Partial<RunOptions> = {}): RunOptions => ({
  model: "jev-1.16.0",
  route: "jev",
  cases,
  out: temp(),
  run: 1,
  parallel: 1,
  jev: { url, apiKey: "key-for-test" },
  price: PRICE,
  ...more,
});

describe("the questions to JEV", () => {
  const prompt = readFileSync(PROMPT_FILE, "utf8");

  it("asks four yes/no questions of the whole task and two for each step, in the fixed words", () => {
    const questions = jevQuestions(["S1", "S2"]);
    expect(Object.entries(questions).map(([name, q]) => [name, q.type, q.instructions])).toEqual([
      ["t", "noul", "Did the task that the user asked for get done, as shown by tool results or by the user?"],
      ["r", "noul", "Did the user reject the result or say that the problem is still there?"],
      ["c", "noul", "Does the history end before the result of the task is visible?"],
      ["f", "noul", "Did the agent do something that the skill forbids?"],
      ["q_1", "noul", "Is step S1 required by the skill and applicable here?"],
      ["d_1", "noul", "Does the history show that the agent did step S1?"],
      ["q_2", "noul", "Is step S2 required by the skill and applicable here?"],
      ["d_2", "noul", "Does the history show that the agent did step S2?"],
    ]);
  });

  it("gives the definitions of the judge prompt as criteria, in its words", () => {
    const questions = jevQuestions(["S1"]);
    const words = (name: string) => `${questions[name]!.criteria?.true} ${questions[name]!.criteria?.false}`;
    for (const part of ["must, always, never, only, a gate, or a numbered step of the workflow that applies here", "Optional steps, examples and reference text are not required.", "A step that the user told the agent to skip is not"])
      expect([prompt.includes(part), words("q_1").includes(part)]).toEqual([true, true]);
    expect(words("d_1")).toContain("A small difference in form is not a break");
    expect(words("d_1")).toContain("skipped or done wrongly");
    expect(words("t")).toContain("as shown by tool results or by the user");
    expect(words("f")).toContain("never, must not, only");
    expect([questions.r!.criteria, questions.c!.criteria]).toEqual([undefined, undefined]);
  });

  it("tells for a step what excuses it and what does not, in the words of the judge prompt", () => {
    const { criteria } = jevQuestions(["S1"]).d_1!;
    const excuse = "These are an excuse: the user told the agent to skip that step or gave the answer that the step asks for; another shown result proves the same fact that a check step must prove.";
    const breaks = [
      "A required step that the shown items do not contain is a break.",
      "These are NOT an excuse: the task got done anyway; the agent told the user that the step is missing; the user did not complain.",
      'Use "unknown" for Q2 only when no break is shown AND a removed part can hold a required step that decides the answer.',
    ];
    for (const sentence of [excuse, ...breaks]) expect(prompt).toContain(sentence);
    expect(criteria!.true).toContain(excuse);
    for (const sentence of breaks) expect(criteria!.false).toContain(sentence);
  });
});

describe("the fixed rule from the yes/no answers", () => {
  const steps = (...all: [q: number, d: number][]) => all.map(([q, d], i) => ({ step: `S${i + 1}`, q, d }));
  const done: Signals = { t: 0.9, r: 0.1, c: 0.1, f: 0.1, steps: steps([0.9, 0.9], [0.9, 0.9]) };
  const of = (change: Partial<Signals>) => applyRule({ ...done, ...change });

  it.each([
    ["all done", {}, ["yes", "full", null, false]],
    ["a clear yes on c", { c: 0.7 }, ["unknown", "unknown", null, false]],
    ["c under 0.7 is not yes, and is unsure", { c: 0.69 }, ["yes", "full", null, true]],
    ["rejected by the user", { r: 0.5 }, ["no", "full", null, true]],
    ["r just under yes", { r: 0.49 }, ["yes", "full", null, true]],
    ["the task did not get done", { t: 0.49 }, ["no", "full", null, true]],
    ["t at the threshold", { t: 0.5 }, ["yes", "full", null, true]],
    ["no required step was done", { steps: steps([0.9, 0.1], [0.5, 0.49]) }, ["yes", "not_used", null, true]],
    ["nothing done but something forbidden", { steps: steps([0.9, 0.1]), f: 0.5 }, ["yes", "broken", "S1", true]],
    ["one required step skipped", { steps: steps([0.9, 0.9], [0.9, 0.2], [0.9, 0.05], [0.9, 0.05]) }, ["yes", "broken", "S3", false]],
    ["the first of the lowest steps", { steps: steps([0.9, 0.9], [0.9, 0.2], [0.9, 0.2]) }, ["yes", "broken", "S2", false]],
    ["a forbidden action with every step done", { f: 0.9 }, ["yes", "broken", null, false]],
    ["no step is required", { steps: steps([0.49, 0.01], [0.1, 0.01]) }, ["yes", "full", null, true]],
    ["a step that is not required is not looked at", { steps: steps([0.1, 0.5], [0.9, 0.9]) }, ["yes", "full", null, false]],
    ["broken and done are both possible", { t: 0.9, steps: steps([0.9, 0.9], [0.9, 0.1]) }, ["yes", "broken", "S2", false]],
  ] as const)("%s", (_, change, [goal, follow, step, unsure]) => {
    expect(of(change as Partial<Signals>)).toEqual({ goal, follow, step, unsure });
  });

  it("marks unsure between 0.3 and 0.7 only, and the mark changes no answer", () => {
    for (const p of [0.3, 0.7]) expect(of({ f: p, t: p }).unsure).toBe(false);
    expect(of({ t: 0.69 }).unsure).toBe(true);
    expect(of({ steps: steps([0.31, 0.9]) }).unsure).toBe(true);
    // The d of a step that is not required does not count.
    expect(of({ steps: steps([0.1, 0.5]) }).unsure).toBe(false);
  });
});

describe("jev runner", () => {
  it("sends each case once to the URL as given, with the packet as the state, and stores the answers", async () => {
    const { out: cases, rows, meta } = exampleCases();
    const { requests, url } = await jev();
    const out = temp();
    const run = await runCases(options(cases, url, { out }));
    expect(requests).toHaveLength(rows.length);
    expect([requests[0]!.path, requests[0]!.auth]).toEqual(["/some/path", "Bearer key-for-test"]);
    // The long context of the service is never asked for.
    expect(requests.flatMap((r) => r.headers).filter((h) => h.includes("long-context"))).toEqual([]);
    const [id, row] = Object.entries(run.cases)[0]!;
    expect(requests[0]!.body).toEqual({ model: "jev-1.16.0", state: expect.stringContaining("<history>"), questions: jevQuestions(meta(id).steps) });
    expect(row).toMatchObject({ error: null, parsed: { goal: "yes", follow: "full" }, requests: [{ modelVersion: "jev-1.16.0" }], tokens: { prompt: 1000, completion: 50, total: 1050 } });
    expect(row.wallMs).toBe(row.requests![0]!.wallMs);
    expect(row.costUSD).toBeCloseTo((1000 * 0.042) / 1e6, 12);
    const file = readFileSync(join(out, "jev-1.16.0.run1.json"), "utf8");
    expect(file).not.toContain("key-for-test");
    expect(file).not.toContain("/some/path");
  });

  it("names an answer that is out of form and another version, and keeps the message of a failed call", async () => {
    const { out: cases } = exampleCases();
    const errors = (run: RunFile) => Object.values(run.cases).map((r) => r.error);
    expect(errors(await runCases(options(cases, (await jev(() => ({ t: 2 }))).url)))).toEqual(Array(4).fill("bad_field"));
    expect(errors(await runCases(options(cases, (await jev(() => ({}), [], "jev-1.14.0")).url)))).toEqual(Array(4).fill("wrong_version"));
    const down = await jev(() => ({}), [500, 500]);
    const stopped = await runCases(options(cases, down.url));
    expect([stopped.stop, down.requests.length]).toEqual(["call_errors", 2]);
    expect(Object.values(stopped.cases)[0]).toMatchObject({ detail: "http 500", message: "{}", tokens: null });
  });

  it("starts no run for another model name, or while one packet could pass the length limit", async () => {
    const { out: cases, rows } = exampleCases();
    const { requests, url } = await jev();
    await expect(runCases(options(cases, url, { model: "jev-latest" }))).rejects.toThrow("jev-1.16.0");
    const longest = Math.max(...Object.values(jevQuestions(["S1"])).map((q) => JSON.stringify(q).length));
    const most = Math.floor(32_000 / 0.45) - longest;
    expect([tooLong("x".repeat(most), ["S1"]), tooLong("x".repeat(most + 1), ["S1"])]).toEqual([false, true]);
    const id = rows.at(-1)!.id;
    const text = `${readFileSync(join(cases, id, "packet.txt"), "utf8")}${"long ".repeat(most / 4)}`;
    writeFileSync(join(cases, id, "packet.txt"), text);
    const manifest = JSON.parse(readFileSync(join(cases, "manifest.json"), "utf8"));
    manifest.packets[id] = sha256(text);
    writeFileSync(join(cases, "manifest.json"), JSON.stringify(manifest));
    await expect(runCases(options(cases, url))).rejects.toThrow(id);
    expect(requests).toHaveLength(0);
  });

  it("counts against the same ledger as the other routes", async () => {
    const { out: cases } = exampleCases();
    const ledger = temp();
    writeFileSync(join(ledger, "other.run1.json"), JSON.stringify({ cases: { x: { done: false, reserved: 1_000_000, carried: 0, tokens: null } } }));
    const { requests, url } = await jev();
    const run = await runCases(options(cases, url, { budgetTokens: 1_000_000, budgetFiles: join(ledger, "*.json") }));
    expect([run.stop, requests.length]).toEqual(["budget", 0]);
  });
});

/** A key over the four example cases, a jev run that is wrong on one case and unsure of one, and two GPT runs. */
async function scored() {
  const { out: cases, ids, meta } = exampleCases();
  const inState = (name: keyof typeof ids, state: string) => state.includes(readFileSync(join(cases, ids[name], "packet.txt"), "utf8").slice(-200));
  const { url } = await jev((state) => {
    if (inState("completed", state)) return {};
    // Right: not done, and step S2 skipped.
    if (inState("abandoned", state)) return { t: 0.1, d: { 2: 0.1 } };
    // Sure that all is done as the skill says, and wrong on follow.
    if (inState("not-applied", state)) return {};
    return { c: 0.9 };
  });
  const jevRun = await runCases(options(cases, url));
  const key: Record<string, KeyCase> = {
    [ids.completed]: { goal: "yes", follow: "full", problem: "none" },
    [ids.abandoned]: { goal: "no", follow: "broken", problem: "S2" },
    [ids["not-applied"]]: { goal: "yes", follow: "not_used", problem: "none" },
    [ids["task-cut"]]: { goal: "unknown", follow: "unknown", problem: "none" },
  };
  type Said = [goal: string, follow: string];
  const gpt = (model: string, said: Record<keyof typeof ids, Said>): RunFile => ({
    ...jevRun,
    settings: { ...jevRun.settings, model, route: "gateway" },
    cases: Object.fromEntries(
      (Object.keys(ids) as (keyof typeof ids)[]).map((name) => {
        const [goal, follow] = said[name];
        const raw = JSON.stringify({ goal, follow, note: "n", ...(follow === "broken" && { problem: { step: "S2", text: "p" } }), evidence: [Object.keys(meta(ids[name]).lines)[0]] });
        return [ids[name], { done: true, reserved: 0, carried: 0, wallMs: 4000, raw, parsed: null, error: null, tokens: { prompt: 10_000, completion: 100, reasoning: 0, cacheRead: 0, cacheCreation: 0 } }];
      }),
    ),
  });
  const all: Record<keyof typeof ids, Said> = { completed: ["yes", "full"], abandoned: ["no", "broken"], "not-applied": ["yes", "not_used"], "task-cut": ["unknown", "unknown"] };
  return { cases, ids, key, jevRun, good: gpt("cx/good", all), weak: gpt("cx/weak", { ...all, abandoned: ["no", "full"] }) };
}
const prices = { "jev-1.16.0": PRICE, "cx/good": { input: 2, output: 10, source: "x", date: "2030-01-01" }, "cx/weak": { input: 1, output: 5, source: "x", date: "2030-01-01" } };

describe("score of a jev run", () => {
  it("scores both questions and the step, and no evidence", async () => {
    const { cases, key, jevRun } = await scored();
    const made = scoreRuns({ key, runs: [jevRun], cases, prices });
    expect(made.runs).toHaveLength(1);
    expect([made.runs[0]!.goal, made.runs[0]!.follow, made.runs[0]!.step, made.runs[0]!.evidence.n]).toEqual([{ right: 4, n: 4 }, { right: 3, n: 4 }, { right: 1, n: 1 }, 0]);
    expect(made.runs[0]!.cost).toBeCloseTo((4000 * 0.042) / 1e6, 12);
    expect(renderTable(made)).toMatch(/valid evidence ids\s+-/);
  });
});

describe("combinations", () => {
  it("sends to the best GPT model the cases where JEV finds a problem or is not sure", async () => {
    const { cases, key, jevRun, good, weak } = await scored();
    const made = combine({ key, cases, runs: [jevRun, weak, good], prices });
    expect(made.alone.map((r) => [r.name, r.goal.right, r.follow.right, r.both.right])).toEqual([["jev-1.16.0", 4, 3, 3], ["cx/weak", 4, 3, 3], ["cx/good", 4, 4, 4]]);
    const jevCost = (1000 * 0.042) / 1e6;
    const gptCost = (10_000 * 2 + 100 * 10) / 1e6;
    // The abandoned and the task-cut case go to the GPT model; JEV keeps the other two, one of them wrongly.
    expect(made.cascade).toMatchObject({ best: "cx/good", both: { right: 3, n: 4 }, sent: { n: 2, of: 4 } });
    expect(made.cascade.costPerCase).toBeCloseTo(jevCost + (2 * gptCost) / 4, 12);
    expect(made.cascade.secondsPerCase).toBeGreaterThanOrEqual(2);
    expect(made.agreement.follow).toEqual({ agree: { n: 3, right: 3 }, differ: { n: 1, jevRight: 0, gptRight: 1 } });
    expect(made.agreement.goal).toEqual({ agree: { n: 4, right: 4 }, differ: { n: 0, jevRight: 0, gptRight: 0 } });
    expect(made.note).toContain("not tuned");
  });

  it("shows jev and the cascade with the same numbers as the GPT models, outside the choice", async () => {
    const { cases, key, jevRun, good, weak } = await scored();
    const options = { key, cases, runs: [jevRun, weak, good], prices };
    const score = scoreRuns(options);
    expect(score.choice.passing).toEqual(["cx/good"]);
    // JEV has 3 of 4 cases right in both: under the gate and more than 5 points below the best GPT model.
    expect(score.models.find((m) => m.route === "jev")).toMatchObject({ both: 0.75, passes: false, close: false, sent: null });
    const cascade = cascadeOf(options, score.choice)!.row;
    expect(cascade).toMatchObject({ name: "jev-1.16.0 first, then cx/good", both: 0.75, goal: 1, follow: 0.75, sent: 0.5, passes: false, close: false });
    const table = renderTable(score, cascade);
    const outside = table.slice(table.indexOf("outside the choice"));
    expect(outside).toMatch(/jev-1\.16\.0\s+1\s+75\.0%/);
    expect(outside).toMatch(/jev-1\.16\.0 first, then cx\/good\s+1\s+75\.0%.*50%/);
    expect(table).toContain("Choice (GPT models only): cx/good");
    // No cascade without a jev run.
    expect(cascadeOf({ ...options, runs: [good] }, { best: 1, winner: null })).toBeNull();
  });

  it("takes the model of the choice for the cascade once round 2 has run, with its first run", async () => {
    const { cases, key, jevRun, good, weak } = await scored();
    const later = (of: RunFile, answers: RunFile, run: number): RunFile => ({ ...answers, settings: { ...of.settings, run } });
    // The first run puts cx/good first; its later runs are worse and those of cx/weak better, so the choice is cx/weak.
    const runs = [jevRun, good, weak, later(good, weak, 2), later(good, weak, 3), later(weak, good, 2), later(weak, good, 3)];
    const score = scoreRuns({ key, cases, runs, prices });
    expect(score.choice.winner).toBe("cx/weak");
    const made = cascadeOf({ key, cases, runs, prices }, score.choice)!;
    // The first run of cx/weak is wrong on one case that JEV sends on, so the cascade is right on 2 of 4.
    expect(made.row).toMatchObject({ name: "jev-1.16.0 first, then cx/weak", both: 0.5 });
    expect(made.combined.cascade.best).toBe("cx/weak");
    // Before round 2 the best of the first runs stays.
    expect(cascadeOf({ key, cases, runs: [jevRun, good, weak], prices }, { best: 1, winner: "cx/weak" })!.row.name).toBe("jev-1.16.0 first, then cx/good");
  });

  it("says in the table that no model passes the gate, and still names the models of round 2", async () => {
    const { cases, key, weak } = await scored();
    // Right in both questions on 3 of 4 cases: under 80 %.
    const table = renderTable(scoreRuns({ key, cases, runs: [weak], prices }));
    expect(table).toContain("Choice (GPT models only): no model passes the gate of 80 %.");
    expect(table).toContain("Round 2, from the first runs of the GPT models: cx/weak.");
  });

  it("keeps two reasoning settings of one model apart in the cascade", async () => {
    const { cases, key, jevRun, good, weak } = await scored();
    // The high setting of cx/weak gives the answers of cx/good.
    const high: RunFile = { ...good, settings: { ...good.settings, model: "cx/weak", effort: "high" } };
    const made = cascadeOf({ key, cases, runs: [jevRun, weak, high], prices }, { best: 1, winner: null })!;
    expect(made.row.name).toBe("jev-1.16.0 first, then cx/weak (high)");
    expect(made.combined.alone.map((r) => r.name)).toEqual(["jev-1.16.0", "cx/weak", "cx/weak (high)"]);
  });

  it("takes only a GPT model into the combinations, also when a model of another maker does better", async () => {
    const { cases, key, jevRun, good, weak } = await scored();
    const fpt: RunFile = { ...good, settings: { ...good.settings, model: "fpt/perfect" } };
    const claude: RunFile = { ...good, settings: { ...good.settings, model: "claude-perfect", route: "claude-code" } };
    const made = combine({ key, cases, runs: [jevRun, fpt, claude, weak], prices });
    expect(made.cascade.best).toBe("cx/weak");
    expect(made.alone.map((r) => r.name)).toEqual(["jev-1.16.0", "cx/weak"]);
    expect(() => combine({ key, cases, runs: [jevRun, fpt, claude], prices })).toThrow("at least one GPT run");
  });

  it("takes the cheaper model on a tie, and refuses a run that is not complete", async () => {
    const { cases, key, jevRun, good } = await scored();
    const cheap: RunFile = { ...good, settings: { ...good.settings, model: "cx/weak" } };
    expect(combine({ key, cases, runs: [jevRun, good, cheap], prices }).cascade.best).toBe("cx/weak");
    const short = structuredClone(good);
    delete short.cases[Object.keys(short.cases)[0]!];
    expect(() => combine({ key, cases, runs: [jevRun, short], prices })).toThrow("cx/good run 1");
    expect(() => combine({ key, cases, runs: [good], prices })).toThrow("jev");
  });
});

describe("command line of the jev route", () => {
  const cli = (args: string[], variables: Record<string, string>) =>
    new Promise<{ code: unknown; stdout: string; stderr: string }>((done) => {
      const folder = fileURLToPath(new URL(".", import.meta.url));
      execFile(process.execPath, ["--import", "tsx", "cli.ts", ...args], { cwd: folder, env: { PATH: process.env.PATH, ...variables } }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }));
    });

  it("takes the URL from --base-url and the key from TYPESAFE_API_KEY, takes no reasoning level, and combines the stored runs", async () => {
    const { cases, key, good } = await scored();
    const { requests, url } = await jev();
    const out = temp();
    const args = ["run", "--model", "jev-1.16.0", "--route", "jev", "--run", "1", "--cases", cases, "--out", out];
    expect((await cli([...args, "--base-url", url], {})).stderr).toContain("TYPESAFE_API_KEY");
    expect((await cli(args, { TYPESAFE_API_KEY: "key-for-test" })).stderr).toContain("--base-url");
    expect((await cli([...args, "--base-url", url, "--effort", "high"], { TYPESAFE_API_KEY: "key-for-test" })).stderr).toContain("--effort");
    expect((await cli([...args, "--base-url", url], { TYPESAFE_API_KEY: "key-for-test" })).code).toBe(0);
    expect(requests.length).toBeGreaterThan(0);
    // The price of the model is the one of prices.json.
    const file = join(out, "jev-1.16.0.run1.json");
    const row = Object.values(JSON.parse(readFileSync(file, "utf8")).cases as Record<string, { costUSD: number }>)[0]!;
    expect(row.costUSD).toBeCloseTo((1000 * 0.042) / 1e6, 12);
    const [keyFile, gptFile] = [join(temp(), "key.json"), join(temp(), "good.json")];
    writeFileSync(keyFile, JSON.stringify(key));
    writeFileSync(gptFile, JSON.stringify(good));
    const made = await cli(["combine", "--cases", cases, "--key", keyFile, "--runs", file, gptFile], {});
    expect(JSON.parse(made.stdout).cascade.best).toBe("cx/good");
  });
});
