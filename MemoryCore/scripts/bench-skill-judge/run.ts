/** Runs one model over the packets of a case folder and keeps every answer in one file for each model and run. */

import { execFile } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SafeError } from "./inventory.js";
import { callJev, jevAnswer, JEV_MODEL, jevQuestions, tooLong } from "./jev.js";
import { errorMessage, mask, maskEmails } from "./mask.js";
import { PROMPT_FILE, sha256, type Manifest, type PacketMeta } from "./packet.js";
import { parseAnswer, type Answer } from "./parse.js";
import type { Price } from "./score.js";

const MAX_TOKENS = 4096;
/** The allowance for what a gateway adds to a prompt, in the reservation of a call without a measured size. */
const OVERHEAD = 2_500;
const TOOL_VERSION = "1";
/** The default timeout of a model call of Core, and a longer one for a careful answer of the key models. */
const TIMEOUT_MS = { gateway: 120_000, "claude-code": 600_000, jev: 60_000 };
/**
 * The only variables that `claude` gets. A seat of this team has the proxy of the recorder and its certificates in the
 * environment, and benchmark text must not be recorded.
 */
const CHILD_ENV = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "LC_ALL", "CLAUDE_CONFIG_DIR"];

export type Route = keyof typeof TIMEOUT_MS;

export interface RunOptions {
  model: string;
  route: Route;
  /** A folder of packets with its manifest. */
  cases: string;
  /** The file of the system prompt, in place of `prompt.md`. */
  prompt?: string;
  out: string;
  run: number;
  parallel: number;
  effort?: string;
  budgetTokens?: number;
  budgetFiles?: string;
  timeoutMs?: number;
  /** gateway only: the output limit of a call, in place of the one of the server. */
  maxTokens?: number;
  gateway?: { baseUrl: string; apiKey: string };
  /** The URL is used as it is given. */
  jev?: { url: string; apiKey: string };
  /** The list price of the model, to store the cost of each call of a route that reports none. */
  price?: Price;
  claudeBin?: string;
  /** False leaves the output limit of the program as it is: for a call that is not the judge, or for a grader case that does not fit it. */
  limitOutput?: boolean;
  /**
   * The pause after each call, with one call at a time. With it, a call that was refused for the rate limit is made once
   * more after a wait. When that second call fails, the run rests, then goes on with the longer pause, and a second rate
   * limit in a row there stops it. A usage limit stops it at once.
   */
  pauseMs?: number;
  /** The rest after a second call that failed. */
  restMs?: number;
  /** The pause after each call, after a rest. */
  slowPauseMs?: number;
  /** How the runner waits. */
  sleep?: (ms: number) => Promise<unknown>;
  /** Call the cases that timed out once more. */
  againTimeouts?: boolean;
}

export interface Tokens {
  /** All input tokens, the cached ones included. */
  prompt: number;
  completion: number;
  reasoning: number | null;
  cacheRead: number;
  cacheCreation: number;
  total?: number;
}

export interface CaseRow {
  /** False while the call is in flight, and for good when the process stopped. */
  done: boolean;
  /** The reservation of this call. It counts while the row has no usage. */
  reserved: number;
  /** What earlier calls of this case used or reserved. */
  carried: number;
  wallMs: number | null;
  raw: string | null;
  parsed: Answer | null;
  error: string | null;
  /** A status or an error class, never a text of the answer. */
  detail?: string;
  /** What a failed call said, without a key, an address, a URL or an account name. */
  message?: string;
  tokens: Tokens | null;
  usageByModel?: unknown;
  /** claude-code only: `num_turns` of the program. A server tool runs inside one turn, so 1 does not show that no tool ran. */
  turns?: number;
  /** claude-code only: the types of `usage.iterations`. A second model pass, as of the advisor, shows here. */
  iterationTypes?: string[];
  /** jev only: the time, tokens and version of the request, and its cost at the list price. */
  requests?: { wallMs: number; modelVersion?: string; tokens: Tokens | null }[];
  costUSD?: number;
  /** claude-code only: the call ran without the output limit of the other calls. */
  limitOutput?: false;
  /** The output limit of this call, when the run now has a higher one. */
  maxTokens?: number;
  /** The failed call under a lower output limit that this call replaces. */
  replaced?: { error: string; maxTokens: number };
}

export interface RunFile {
  settings: { model: string; route: Route; run: number; effort: string | null; maxTokens: number; date: string; toolVersion: string; timeoutMs: number; request: unknown };
  promptSha256: string;
  caseSetSha256: string;
  stop: "budget" | "call_errors" | "extra_iterations" | "rate_limit" | "quota" | null;
  cases: Record<string, CaseRow>;
}

type Reply = Pick<CaseRow, "raw" | "tokens" | "error" | "detail" | "message" | "usageByModel" | "turns" | "iterationTypes">;

/** An answer that a second model pass may have shaped is not the answer of the model under test. */
export const otherIteration = (types?: string[]) => types?.some((t) => t !== "message") ?? false;

/** A grader's answer counts only when the program shows that one pass of the requested model made it. */
export function onePass(model: string, { turns, iterationTypes, usageByModel }: Reply): boolean {
  const models = Object.keys((usageByModel ?? {}) as object);
  return turns === 1 && !!iterationTypes && !otherIteration(iterationTypes) && models.length === 1 && models[0] === model;
}

const failed = (error: "call_error" | "timeout", detail: string, message?: string): Reply => ({ raw: null, tokens: null, error, detail, ...(message && { message }) });

/** What a refused request said, with the wait that it asked for. */
export async function refusal(res: Response, key: string): Promise<string> {
  const text = await res.text().catch(() => "");
  let said = text;
  try {
    const body = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    said = (typeof body.error === "string" ? body.error : body.error?.message) ?? body.message ?? text;
  } catch {
    // Not JSON: the text itself is the message.
  }
  const wait = res.headers.get("retry-after");
  return errorMessage(`${wait ? `retry-after ${wait}: ` : ""}${said}`, key);
}

const requestBody = (o: RunOptions) => ({ max_tokens: o.maxTokens ?? MAX_TOKENS, ...(o.effort && { reasoning_effort: o.effort }) });

async function callGateway(o: RunOptions, system: string, user: string, timeoutMs: number): Promise<Reply> {
  const messages = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  try {
    const res = await fetch(`${o.gateway!.baseUrl.replace(/\/(v1\/?)?$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${o.gateway!.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: o.model, messages, ...requestBody(o) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return failed("call_error", `http ${res.status}`, await refusal(res, o.gateway!.apiKey));
    // The gateway can add the end line of a stream after the one JSON object of its reply.
    const { choices, usage } = JSON.parse((await res.text()).replace(/\s*data: \[DONE\]\s*$/, "")) as Record<string, any>;
    const tokens: Tokens | null = usage
      ? {
          prompt: usage.prompt_tokens,
          completion: usage.completion_tokens,
          reasoning: usage.completion_tokens_details?.reasoning_tokens ?? null,
          cacheRead: usage.prompt_tokens_details?.cached_tokens ?? 0,
          cacheCreation: 0,
          total: Math.max(usage.total_tokens ?? 0, usage.prompt_tokens + usage.completion_tokens),
        }
      : null;
    return { raw: choices?.[0]?.message?.content ?? "", tokens, error: null };
  } catch (e) {
    const { name, message } = e as Error;
    return failed(name === "TimeoutError" ? "timeout" : "call_error", name, errorMessage(message, o.gateway!.apiKey));
  }
}

const claudeArgs = (o: RunOptions, system: string) => [
  ...["-p", "--output-format", "json", "--model", o.model, "--tools", ""],
  ...["--strict-mcp-config", "--no-session-persistence", "--safe-mode", "--disable-slash-commands", "--exclude-dynamic-system-prompt-sections"],
  ...["--system-prompt", system],
  // No settings file of the machine reaches the grader. The login stays.
  ...["--setting-sources", ""],
  ...(o.effort ? ["--effort", o.effort] : []),
];

/** The tokens of all models of one call: the program can make a side call with a small model. */
function claudeTokens(modelUsage: Record<string, Record<string, number>>): Tokens | null {
  const sum = (field: string) => Object.values(modelUsage).reduce((n, u) => n + (u[field] ?? 0), 0);
  const [input, completion, cacheRead, cacheCreation] = ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"].map(sum) as [number, number, number, number];
  const prompt = input + cacheRead + cacheCreation;
  // The API counts thinking tokens as output tokens, so the total does not add them again.
  const reasoning = Object.values(modelUsage).some((u) => u.thinkingTokens !== undefined) ? sum("thinkingTokens") : null;
  return prompt + completion ? { prompt, completion, reasoning, cacheRead, cacheCreation, total: prompt + completion } : null;
}

export function callClaude(o: RunOptions, system: string, user: string, timeoutMs: number): Promise<Reply> {
  const cwd = mkdtempSync(join(tmpdir(), "case-"));
  const env: NodeJS.ProcessEnv = Object.fromEntries(CHILD_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  if (o.limitOutput !== false) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(o.maxTokens ?? MAX_TOKENS);
  // An advisor tool from the settings of the machine stays on with --tools "" and --safe-mode: it sends the packet again.
  env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = "1";
  // The packet is sent as plain text.
  env.CLAUDE_CODE_DISABLE_ATTACHMENTS = "1";
  return new Promise((done) => {
    const child = execFile(o.claudeBin!, claudeArgs(o, system), { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 32_000_000 }, (error, stdout) => {
      rmSync(cwd, { recursive: true, force: true });
      if (error?.killed) return done(failed("timeout", "killed"));
      let out: Record<string, any>;
      try {
        out = JSON.parse(stdout) as Record<string, any>;
      } catch {
        return done(failed("call_error", `exit ${error?.code ?? 0}, no result`));
      }
      const usageByModel = out.modelUsage ?? {};
      const tokens = claudeTokens(usageByModel);
      const turns = out.num_turns as number | undefined;
      const iterationTypes = (out.usage?.iterations as { type: string }[] | undefined)?.map((i) => i.type);
      if (error || out.is_error) return done({ ...failed("call_error", `${out.subtype ?? "error"} ${out.api_error_status ?? ""}`.trim(), errorMessage(String(out.result ?? ""))), tokens, usageByModel, turns, iterationTypes });
      done({ raw: String(out.result ?? ""), tokens, error: null, usageByModel, turns, iterationTypes });
    });
    // A program that ends before it reads the packet is reported by the callback.
    child.stdin!.on("error", () => {});
    child.stdin!.end(user);
  });
}

const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

/** What one row takes from the budget. */
const spent = (row: CaseRow) => row.carried + (row.tokens ? (row.tokens.total ?? row.tokens.prompt + row.tokens.completion) : row.reserved);

/** The seconds that a refused call asks to wait, as in "retry-after 2" or "reset after 1h 2m 3s". */
function statedWait(message: string): number {
  const units: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };
  const reset = /reset (?:after|in) ((?:\d+\s*[dhms]\b\s*)+)/i.exec(message)?.[1] ?? "";
  const seconds = [...reset.matchAll(/(\d+)\s*([dhms])/gi)].reduce((n, m) => n + Number(m[1]) * units[m[2]!.toLowerCase()]!, 0);
  return Math.max(seconds, Number(/retry-after (\d+)/.exec(message)?.[1] ?? 0));
}

/** A limit of hours or days: no wait inside a run helps. */
const usageLimit = ({ message = "" }: Reply) => /quota|usage[ _-]?limit|(?:daily|weekly|monthly)[ _-](?:rate[ _-])?limit/i.test(message) || statedWait(message) >= 3600;

/** A gateway can put the 429 of the service behind another status, so the message counts too. */
const rateLimited = ({ detail, message = "" }: Reply) => detail === "http 429" || /\[429\]|rate.?limit/i.test(message);

export async function runCases(o: RunOptions): Promise<RunFile> {
  // A packet must not pass through the recorder of a seat, so the proxy variables go before the first call of either route.
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
  if (o.limitOutput === false && o.route !== "claude-code") throw new SafeError("only the claude-code route runs without the output limit: a model under test keeps the request of the server");
  // The reservation of a call follows the output limit, so a call without one could pass the token limit.
  if (o.limitOutput === false && o.budgetTokens !== undefined) throw new SafeError("--no-output-limit is outside the token limit: give a larger --max-tokens instead");
  if (o.pauseMs !== undefined && o.parallel > 1) throw new SafeError("--pause requires --parallel 1");
  if (o.maxTokens !== undefined && o.route === "jev") throw new SafeError("the jev route takes no output limit");
  if (o.prompt !== undefined && o.route === "jev") throw new SafeError("the jev route takes no prompt");
  const system = readFileSync(o.prompt ?? PROMPT_FILE, "utf8");
  const manifest = readJson<Manifest>(join(o.cases, "manifest.json"));
  const packets = Object.entries(manifest.packets).map(([id, sha]) => {
    const text = readFileSync(join(o.cases, id, "packet.txt"), "utf8");
    if (sha256(text) !== sha) throw new SafeError(`the packet ${id} differs from the manifest`);
    return { id, text, meta: readJson<PacketMeta>(join(o.cases, id, "packet.meta.json")) };
  });

  if (o.route === "jev") {
    if (o.model !== JEV_MODEL) throw new SafeError(`the jev route runs ${JEV_MODEL} only`);
    // Every packet is checked before the first request.
    const long = packets.filter((p) => tooLong(mask(p.text), p.meta.steps)).map((p) => p.id);
    if (long.length) throw new SafeError(`the packets ${long.join(", ")} could pass the length limit of the service: report them, no call was made`);
  }

  const file = resolve(o.out, `${o.model.replaceAll("/", "_")}.run${o.run}.json`);
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS[o.route];
  const settings: RunFile["settings"] = {
    model: o.model,
    route: o.route,
    run: o.run,
    effort: o.effort ?? null,
    maxTokens: o.maxTokens ?? MAX_TOKENS,
    date: new Date().toISOString(),
    toolVersion: TOOL_VERSION,
    timeoutMs,
    request: o.route === "gateway" ? { model: o.model, ...requestBody(o) } : o.route === "jev" ? { model: o.model, questions: jevQuestions(["S<n>"]) } : { binary: o.claudeBin, args: claudeArgs(o, "<the prompt>") },
  };
  let run: RunFile = { settings, promptSha256: sha256(system), caseSetSha256: manifest.caseSet, stop: null, cases: {} };
  if (existsSync(file)) {
    const old = readJson<RunFile>(file);
    // A later claude-code run can raise the output limit, and its timeout with it.
    const raised = o.route === "claude-code" && settings.maxTokens > old.settings.maxTokens;
    const same = (r: RunFile) => JSON.stringify([r.settings.model, r.settings.route, r.settings.effort, ...(raised ? [] : [r.settings.maxTokens, r.settings.timeoutMs]), r.promptSha256, r.caseSetSha256]);
    if (same(old) !== same(run)) throw new SafeError(`${file} holds other settings, another prompt or another case set`);
    run = { ...old, stop: null };
    if (raised) {
      for (const row of Object.values(run.cases)) row.maxTokens ??= old.settings.maxTokens;
      run.settings = { ...old.settings, maxTokens: settings.maxTokens, timeoutMs };
    }
  }
  mkdirSync(o.out, { recursive: true });
  const save = () => {
    writeFileSync(`${file}.tmp`, `${JSON.stringify(run, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  };

  /**
   * Reserves the tokens of a call, or says that the budget does not hold it. It has no `await`, so no other call of this
   * process can run between the sum and the write: that is the lock.
   */
  const reserve = (id: string, chars: number): boolean => {
    const others = o.budgetFiles ? globSync(o.budgetFiles).map((p) => resolve(p)).filter((p) => p !== file).map((p) => readJson<RunFile>(p)) : [];
    const all = [run, ...others];
    const real = all.find((r) => r.settings?.model === o.model && r.caseSetSha256 === run.caseSetSha256 && r.cases[id]?.tokens)?.cases[id]!.tokens!.prompt;
    const reserved = (real ?? Math.ceil(chars / 2) + OVERHEAD) + settings.maxTokens;
    const ledger = all.flatMap((r) => Object.values(r.cases)).reduce((n, row) => n + spent(row), 0);
    if (o.budgetTokens !== undefined && ledger + reserved > o.budgetTokens) return false;
    const old = run.cases[id];
    // A call that failed under a lower limit stays named on the call that replaces it.
    const replaced = old?.replaced ?? (old?.error && old.maxTokens ? { error: old.error, maxTokens: old.maxTokens } : undefined);
    run.cases[id] = { ...(replaced && { replaced }), done: false, reserved, carried: old ? spent(old) : 0, wallMs: null, raw: null, parsed: null, error: null, tokens: null, ...(o.limitOutput === false && { limitOutput: false }) };
    save();
    return true;
  };

  const again = ["call_error", "extra_iteration", ...(o.againTimeouts ? ["timeout"] : [])];
  const queue = packets.filter(({ id }) => !run.cases[id]?.done || again.includes(run.cases[id]!.error ?? ""));
  let errorsInRow = 0;
  let refusedInRow = 0;
  const attempt = async ({ id, text, meta }: (typeof packets)[number]) => {
      // The second scan of the packet, directly before it leaves the machine.
      const user = mask(text);
      const jev = o.route === "jev";
      // A JEV request carries its questions for the steps of the skill in place of the prompt.
      if (!reserve(id, (jev ? JSON.stringify(jevQuestions(meta.steps)).length : system.length) + user.length)) {
        run.stop = "budget";
        return null;
      }
      const started = performance.now();
      const reply: Reply & Pick<CaseRow, "requests"> = jev ? await callJev(o, user, meta, timeoutMs) : await (o.route === "gateway" ? callGateway : callClaude)(o, system, user, timeoutMs);
      const raw = reply.raw === null ? null : maskEmails(reply.raw);
      const extra = o.route === "claude-code" && !reply.error && !onePass(o.model, reply) ? "extra_iteration" : null;
      const read = reply.error || extra || raw === null ? null : jev ? jevAnswer(raw, meta.steps) : parseAnswer(raw, meta);
      const otherVersion = jev && !reply.error && !reply.requests!.every((r) => r.modelVersion === JEV_MODEL) ? "wrong_version" : null;
      const cost = o.price && reply.tokens ? (reply.tokens.prompt * o.price.input + reply.tokens.completion * o.price.output) / 1e6 : undefined;
      run.cases[id] = {
        ...run.cases[id]!,
        ...reply,
        ...(cost !== undefined && { costUSD: cost }),
        raw,
        done: true,
        wallMs: reply.requests?.[0]?.wallMs ?? Math.round(performance.now() - started),
        parsed: !otherVersion && read && "answer" in read ? read.answer : null,
        error: reply.error ?? otherVersion ?? extra ?? (read && "error" in read ? read.error : null),
      };
      save();
      return { reply, extra };
  };

  const sleep = o.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  // True after a rest: the calls then have the longer pause, and there is no second rest.
  let slow = false;
  const worker = async () => {
    while (!run.stop) {
      const next = queue.shift();
      if (!next) return;
      let made = await attempt(next);
      if (!made) return;
      let failedAgain = false;
      if (o.pauseMs !== undefined && made.reply.error) {
        if (usageLimit(made.reply)) run.stop = "quota";
        else if (rateLimited(made.reply)) {
          await sleep(Math.max(60, statedWait(made.reply.message ?? "")) * 1000);
          made = await attempt(next);
          if (!made) return;
          failedAgain = !!made.reply.error;
          if (failedAgain && usageLimit(made.reply)) run.stop = "quota";
          else if (failedAgain && slow && rateLimited(made.reply)) run.stop = "rate_limit";
        }
      }
      if (failedAgain && !slow && !run.stop) {
        save();
        await sleep(o.restMs ?? 600_000);
        slow = true;
        // The run starts over at this case, unless a later run would not call it, and no failure from before the rest counts.
        errorsInRow = refusedInRow = 0;
        if (again.includes(made.reply.error!)) queue.unshift(next);
        continue;
      }
      errorsInRow = made.reply.error === "call_error" ? errorsInRow + 1 : 0;
      if (errorsInRow >= 2) run.stop ??= "call_errors";
      // A second pass costs about three times the tokens of the team's login, so it stops as call errors do.
      refusedInRow = made.extra ? refusedInRow + 1 : 0;
      if (refusedInRow >= 2) run.stop ??= "extra_iterations";
      save();
      if (o.pauseMs !== undefined && !run.stop) await sleep(slow ? (o.slowPauseMs ?? 30_000) : o.pauseMs);
    }
  };
  await Promise.all(Array.from({ length: o.parallel }, worker));
  save();
  return run;
}
