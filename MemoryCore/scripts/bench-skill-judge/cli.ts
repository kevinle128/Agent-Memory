import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkBorders } from "./border.js";
import { buildFinal } from "./final.js";
import { cascadeOf, combine, filtersOf } from "./combine.js";
import { buildInventory, SafeError } from "./inventory.js";
import { buildKey, freezeSet, type KeyRow } from "./key.js";
import { pageCases, writeNotes, type Notes } from "./notes.js";
import { buildPage } from "./page.js";
import { buildResult, type CaseInfo, type SelectionCost } from "./result.js";
import { searchOwn } from "./own.js";
import { buildOwnPackets } from "./own-packets.js";
import type { ImproveCase } from "./improve.js";
import { shortlist } from "./shortlist.js";
import { firstSort } from "./sort.js";
import { buildPackets } from "./packet.js";
import { runCases, type Route, type RunFile } from "./run.js";
import { againstGraders, checkRuns, compareRuns, renderTable, scoreRuns, withoutCache, type Price } from "./score.js";

const USAGE = `usage:
  inventory --data <sessions folder> --tasks <task label folder> --out <file>
  packets   --cases <inventory or case file> --data <folder> --tasks <folder> --out <folder> [--ids <id,...>]
  run       --model <id> --route gateway|claude-code|jev --run <n> --out <folder> [--base-url <url>, for gateway and jev] [--cases <folder>] [--prompt <file>, for gateway and claude-code] [--effort <level>] [--max-tokens <n>] [--timeout <seconds>] [--parallel 1|2] [--pause <seconds>, with --parallel 1 [--rest <seconds>] [--slow-pause <seconds>]] [--again-timeouts] [--budget-tokens <n> --budget-files <glob>]
  compare   --a <run file> --b <run file> --out <file>
  improve   --cases <file> --model <id> --base-url <url> --budget-usd <n> --out <file> [--effort <level>]
  own       --transcripts <projects folder> --team <sessions folder> --out <folder> --exclude-ids <id,...> --exclude-cwd <path,...> --gitleaks <program> [--after <n>] [--tasks <label folder> --cases <case file>]
  border    --out <folder of an own search> --model <id> --ledger <file> --cap <n>
  shortlist --out <folder of an own search> [--cap <n>]
  sort      --out <folder of an own search> --model <id> --cap <n>
  final     --team <sessions folder> --tasks <labels> --cases <team case file> --manifest <team packet manifest> --out <own search folder> --packets <folder> --cases-out <file> --freeze <file>
  notes     --cases <packet folder> --compare <file> --model <id> --cap <n> --out <file>
  freeze    --cases <packet folder> --case-file <file> --out <manifest>
  page      --cases <packet folder> --case-file <file> --a <grader run> --b <grader run> --decisions <file> --out <html file>
  key       --cases <packet folder> --case-file <file> --a <grader run> --b <grader run> --decisions <file> --freeze <manifest> --out <key file>
  combine   --cases <packet folder> --key <key file> --runs <jev run file> <gpt run files...>
  score     --key <key file> --runs <files...> [--cases <folder>]
  table     --runs <folder> --key <key file> --a <grader run> --b <grader run> --expect <model:run,...> [--cases <folder>] [--filter "<first>><then>,..."]
  result    --cases <packet folder> --key <key file> --case-file <file> --runs <folder> --a <grader run> --b <grader run> --expect <model:run,...> --out <html file> [--selection <cost file>] [--dev <cost file>] [--filter "<first>><then>,..."] [--difference-to <model>]`;

/** Chooses the agreed cases of the review page. */
const PAGE_SEED = 20261226;

const here = dirname(fileURLToPath(import.meta.url));
const text = { type: "string" } as const;
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    data: text,
    transcripts: text,
    team: text,
    "exclude-ids": text,
    "exclude-cwd": text,
    gitleaks: text,
    after: text,
    ledger: text,
    manifest: text,
    packets: text,
    "cases-out": text,
    freeze: text,
    compare: text,
    "case-file": text,
    decisions: text,
    expect: text,
    selection: text,
    dev: text,
    cap: text,
    tasks: text,
    out: text,
    cases: text,
    prompt: text,
    ids: text,
    model: text,
    route: text,
    "base-url": text,
    run: text,
    effort: text,
    parallel: text,
    "no-output-limit": { type: "boolean" },
    pause: text,
    rest: text,
    "slow-pause": text,
    "max-tokens": text,
    timeout: text,
    "again-timeouts": { type: "boolean" },
    "budget-tokens": text,
    "budget-files": text,
    "budget-usd": text,
    a: text,
    b: text,
    key: text,
    runs: text,
    filter: text,
    "difference-to": text,
  },
});

/** The pairs of `--filter`: the first model of each, and the model that reads what the first one does not clear. */
function filterPairs(): [string, string][] {
  if (!values.filter) return [];
  return values.filter.split(",").map((pair) => {
    const [first, then, ...rest] = pair.split(">");
    if (!first || !then || rest.length) throw new SafeError(`--filter holds pairs "<first>><then>", not ${pair}`);
    return [first, then];
  });
}

function need(name: keyof typeof values): string {
  const value = values[name];
  if (typeof value !== "string" || !value) throw new SafeError(`--${name} is missing\n${USAGE}`);
  return value;
}
function positive(name: "max-tokens" | "timeout" | "rest" | "slow-pause"): number {
  const value = Number(need(name));
  if (!(value > 0)) throw new SafeError(`--${name} is a number above 0`);
  return value;
}
const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};
/** Real packets and runs live in this git-ignored folder unless a folder is given. */
const caseFolder = () => values.cases ?? join(here, "private");

/** The `claude` program on the PATH. A shell function of the same name is not a file, so it is not found. */
function claudeBinary(): string {
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(folder, "claude");
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Not in this folder.
    }
  }
  throw new SafeError("no claude program on the PATH");
}

/** The URL is an argument. The key is read from the environment only, so that it is in no command line. */
function gatewayOptions() {
  const baseUrl = need("base-url");
  const apiKey = process.env.NINEROUTER_API_KEY;
  if (!apiKey) throw new SafeError("set NINEROUTER_API_KEY");
  return { baseUrl, apiKey };
}

/** The list prices of the contestants, by model id. */
function listPrices(): Record<string, Price> {
  const prices = join(here, "prices.json");
  return existsSync(prices) ? readJson(prices) : {};
}

function score(runs: RunFile[], graders?: [RunFile, RunFile]) {
  return scoreRuns({ key: readJson(need("key")), runs, graders, cases: caseFolder(), prices: listPrices() });
}

/** As for the gateway: the URL is an argument, used as given, and the key is in the environment only. */
function jevOptions() {
  const url = need("base-url");
  const apiKey = process.env.TYPESAFE_API_KEY;
  if (!apiKey) throw new SafeError("set TYPESAFE_API_KEY");
  if (values.effort) throw new SafeError("--effort is not an option of the jev route");
  return { jev: { url, apiKey }, price: listPrices()[need("model")] };
}

/** The runs that a table or a page must hold, from --expect. */
function expectedRuns() {
  return need("expect")
    .split(",")
    .map((pair) => {
      const [model, run] = [pair.slice(0, pair.lastIndexOf(":")), Number(pair.slice(pair.lastIndexOf(":") + 1))];
      if (!model || !(Number.isInteger(run) && run > 0)) throw new SafeError(`--expect is <model>:<run>,...\n${USAGE}`);
      return { model, run };
    });
}

/** The run files of a folder. */
const runFiles = (folder: string) =>
  readdirSync(folder)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readJson<RunFile>(join(folder, f)))
    .filter((f) => "settings" in f);

const commands: Record<string, () => void | Promise<void>> = {
  inventory() {
    const out = need("out");
    const { rows, counts } = buildInventory(need("data"), need("tasks"));
    writeJson(out, rows);
    // Counts only: the rows name sessions and skills of real conversations.
    print(counts);
  },
  packets() {
    print(buildPackets({ data: need("data"), tasks: need("tasks"), rows: readJson(need("cases")), ids: values.ids?.split(","), out: need("out") }));
  },
  async improve() {
    const limitUSD = Number(need("budget-usd"));
    if (!(limitUSD > 0)) throw new SafeError("--budget-usd is a number above 0");
    const cases = readJson<ImproveCase[]>(need("cases"));
    // Loaded here only: it brings the call code of the product, which no other command needs.
    const { runImprove } = await import("./improve.js");
    const made = await runImprove({ ...gatewayOptions(), cases, model: need("model"), limitUSD, effort: values.effort, out: need("out") });
    // Counts only: the answers stay in the file.
    print({ cases: cases.length, answered: Object.keys(made.cases).length, costUSD: made.costUSD, stopped: made.stopped });
  },
  async run() {
    const route = need("route") as Route;
    if (route !== "gateway" && route !== "claude-code" && route !== "jev") throw new SafeError("--route is gateway, claude-code or jev");
    const parallel = Number(values.parallel ?? 2);
    // More calls at the same time would use the quota that the team shares.
    if (parallel !== 1 && parallel !== 2) throw new SafeError("--parallel is 1 or 2");
    const pause = values.pause;
    if (pause !== undefined && !(Number(pause) >= 0)) throw new SafeError("--pause is a number of seconds");
    const budget = values["budget-tokens"];
    if (budget !== undefined && !(Number(budget) > 0)) throw new SafeError("--budget-tokens is a number above 0");
    if (budget !== undefined) need("budget-files");
    const file = await runCases({
      model: need("model"),
      route,
      cases: caseFolder(),
      prompt: values.prompt,
      out: need("out"),
      run: Number(need("run")),
      parallel,
      effort: values.effort,
      ...(values["max-tokens"] !== undefined && { maxTokens: positive("max-tokens") }),
      ...(values.timeout !== undefined && { timeoutMs: positive("timeout") * 1000 }),
      budgetTokens: budget === undefined ? undefined : Number(budget),
      budgetFiles: values["budget-files"],
      ...(values["no-output-limit"] && { limitOutput: false }),
      ...(pause !== undefined && { pauseMs: Number(pause) * 1000 }),
      ...(values.rest !== undefined && { restMs: positive("rest") * 1000 }),
      ...(values["slow-pause"] !== undefined && { slowPauseMs: positive("slow-pause") * 1000 }),
      againTimeouts: values["again-timeouts"],
      ...(route === "gateway" ? { gateway: gatewayOptions() } : route === "jev" ? jevOptions() : { claudeBin: claudeBinary() }),
    });
    const rows = Object.values(file.cases);
    const errors: Record<string, number> = {};
    for (const row of rows.filter((r) => r.error)) {
      const name = row.detail ? `${row.error} (${row.detail})` : row.error!;
      errors[name] = (errors[name] ?? 0) + 1;
    }
    print({ stop: file.stop, rows: rows.length, parsed: rows.filter((r) => r.parsed).length, errors, calls: rows.map((r) => ({ ...r.tokens, wallMs: r.wallMs })) });
  },
  own() {
    const options = {
      transcripts: need("transcripts"),
      team: need("team"),
      out: need("out"),
      excludeIds: need("exclude-ids").split(","),
      excludeCwds: need("exclude-cwd").split(","),
      gitleaks: need("gitleaks"),
      tasks: values.tasks,
      cases: values.cases,
      after: values.after === undefined ? undefined : Number(values.after),
    };
    if (options.after !== undefined && !(Number.isInteger(options.after) && options.after > 0)) throw new SafeError("--after is a whole number above 0");
    try {
      // Counts and case names only.
      print(searchOwn(options));
    } catch (e) {
      if (e instanceof SafeError) throw e;
      // A path or a parser message of a session file can name a project or quote a text.
      const { name, stack } = e as Error;
      throw new SafeError([`the search failed: ${name}`, ...(stack ?? "").split("\n").filter((l) => /^\s+at /.test(l))].join("\n"));
    }
  },
  async border() {
    const cap = Number(need("cap"));
    if (!(Number.isInteger(cap) && cap > 0)) throw new SafeError("--cap is a whole number above 0");
    print(await checkBorders({ out: need("out"), model: need("model"), ledger: need("ledger"), cap, claudeBin: claudeBinary() }));
  },
  shortlist() {
    const own = need("out");
    const made = shortlist(readJson(join(own, "candidates.json")), Number(values.cap ?? 40));
    writeJson(join(own, "shortlist.json"), made);
    const why: Record<string, number> = {};
    for (const pick of made.picks) why[pick.why] = (why[pick.why] ?? 0) + 1;
    print({ picks: made.picks.length, why, rule: made.rule });
  },
  async sort() {
    const own = need("out");
    const cap = Number(need("cap"));
    if (!(Number.isInteger(cap) && cap > 0)) throw new SafeError("--cap is a whole number above 0");
    const { picks } = readJson<{ picks: { id: string }[] }>(join(own, "shortlist.json"));
    const packets = join(own, "packets");
    const rows = buildOwnPackets({ own, ids: picks.map((p) => p.id), out: packets });
    writeJson(join(own, "rows.json"), rows);
    const made = await firstSort({ packets, ids: rows.map((r) => r.id), model: need("model"), cap, out: join(own, "sort.json"), claudeBin: claudeBinary() });
    const kinds: Record<string, number> = {};
    for (const label of Object.values(made.labels)) kinds[label.kind + (label.hard ? " hard" : "")] = (kinds[label.kind + (label.hard ? " hard" : "")] ?? 0) + 1;
    const errors: Record<string, number> = {};
    for (const error of Object.values(made.errors)) errors[error] = (errors[error] ?? 0) + 1;
    // Counts only: the reasons can quote a session.
    print({ labelled: Object.keys(made.labels).length, kinds, errors, calls: made.calls, tokens: made.tokens, costUSD: made.costUSD });
  },
  final() {
    const made = buildFinal({ team: need("team"), tasks: need("tasks"), teamCases: need("cases"), teamManifest: need("manifest"), own: need("out"), out: need("packets"), casesOut: need("cases-out"), freeze: need("freeze") });
    // Counts and case names only.
    print(made);
  },
  async notes() {
    const cap = Number(need("cap"));
    if (!(Number.isInteger(cap) && cap > 0)) throw new SafeError("--cap is a whole number above 0");
    const chosen = pageCases(readJson(need("compare")), PAGE_SEED);
    // The differing cases first, so that they have notes when the cap holds fewer than all.
    const made = await writeNotes({ packets: need("cases"), ids: [...chosen.differing, ...chosen.agreed], model: need("model"), cap, out: need("out"), claudeBin: claudeBinary() });
    const errors: Record<string, number> = {};
    for (const error of Object.values(made.errors)) errors[error] = (errors[error] ?? 0) + 1;
    print({ differing: chosen.differing.length, agreed: chosen.agreed.length, notes: Object.keys(made.notes).length, errors, dropped: made.dropped, calls: made.calls, tokens: made.tokens, costUSD: made.costUSD });
  },
  freeze() {
    print(freezeSet({ cases: need("cases"), caseFile: need("case-file"), out: need("out") }));
  },
  page() {
    // Counts only.
    print(buildPage({ cases: need("cases"), caseFile: need("case-file"), a: need("a"), b: need("b"), decisions: need("decisions"), out: need("out") }));
  },
  key() {
    // Counts and the hash only.
    print(buildKey({ cases: need("cases"), caseFile: need("case-file"), a: need("a"), b: need("b"), decisions: need("decisions"), freeze: need("freeze"), out: need("out") }));
  },
  compare() {
    const out = compareRuns(readJson(need("a")), readJson(need("b")));
    writeJson(need("out"), out);
    print({ a: out.a, b: out.b, total: out.total, agreed: out.agreed, rate: out.rate, goal: out.goal, follow: out.follow, both: out.both, largeFablePrompts: out.largeFablePrompts });
  },
  combine() {
    const runs = [need("runs"), ...positionals.slice(1)].map((f) => readJson<RunFile>(f));
    print(combine({ key: readJson(need("key")), cases: caseFolder(), runs, prices: listPrices() }));
  },
  score() {
    print(score([need("runs"), ...positionals.slice(1)].map((f) => readJson<RunFile>(f))));
  },
  result() {
    print(
      buildResult({
        key: readJson(need("key")),
        cases: caseFolder(),
        caseList: readJson<CaseInfo[]>(need("case-file")),
        runs: need("runs").split(",").flatMap(runFiles),
        graders: [readJson(need("a")), readJson(need("b"))],
        expected: expectedRuns(),
        prices: listPrices(),
        // The calls that chose the cases, when the file is given: they are no cost of a contestant.
        selection: values.selection ? readJson<SelectionCost[]>(values.selection) : [],
        dev: values.dev ? readJson<SelectionCost[]>(values.dev) : [],
        filters: filterPairs(),
        differenceTo: values["difference-to"],
        out: need("out"),
      }),
    );
  },
  table() {
    const expected = expectedRuns();
    const files = need("runs").split(",").flatMap(runFiles);
    const manifest = readJson<{ packets: object }>(join(caseFolder(), "manifest.json"));
    const made = checkRuns(files, expected, Object.keys(manifest.packets).length);
    console.log(made.lines.join("\n"));
    if (made.refusal) throw new SafeError(made.refusal);
    const scored = score(made.compared, [readJson(need("a")), readJson(need("b"))]);
    const from = { key: readJson<Record<string, KeyRow>>(need("key")), cases: caseFolder(), runs: made.compared, prices: listPrices() };
    const graders = [readJson<RunFile>(need("a")), readJson<RunFile>(need("b"))];
    const parts = (prices: typeof from.prices) => ({
      filters: filtersOf({ ...from, prices }, filterPairs(), scored.choice.best).map((f) => f.row),
      against: againstGraders({ ...from, prices, graders }),
    });
    const plain = withoutCache(from.prices);
    const dry = { score: scoreRuns({ key: from.key, runs: from.runs, cases: from.cases, prices: plain }), ...parts(plain) };
    console.log(renderTable(scored, cascadeOf(from, scored.choice)?.row ?? null, { ...parts(from.prices), dry }));
  },
};

try {
  const command = commands[positionals[0] ?? ""];
  if (!command) throw new SafeError(USAGE);
  await command();
} catch (e) {
  const { name, message, stack, code } = e as NodeJS.ErrnoException;
  // The message of an unknown error can quote a session; its code places cannot. A missing file names its path only.
  const safe = e instanceof SafeError || code === "ENOENT";
  console.error(safe ? message : [name, ...(stack ?? "").split("\n").filter((l) => /^\s+at /.test(l))].join("\n"));
  process.exit(1);
}
