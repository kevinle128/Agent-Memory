import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "./packet.js";
import { runCases, type RunOptions } from "./run.js";
import { exampleCases, temp } from "./test-support.js";

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

const reply = JSON.stringify({ goal: "yes", follow: "full", note: "Done.", evidence: ["t1"] });
const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 7 } };

const PROXY_NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((n) => [n, n.toLowerCase()]);
const proxyNames = () => Object.keys(process.env).filter((n) => PROXY_NAMES.includes(n));
const setProxy = () => PROXY_NAMES.forEach((n) => (process.env[n] = "http://recorder.invalid"));
afterEach(() => PROXY_NAMES.forEach((n) => delete process.env[n]));

/** A gateway that answers each request with the next status, then with 200. */
async function gateway(statuses: number[] = [], content = reply, refusal: unknown = { error: "refused" }, tail = "") {
  const requests: { url: string; auth: string; body: Record<string, any>; proxy: string[]; at: number }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      // The runner and this server are one process: these are the variables of the runner while it calls.
      requests.push({ url: req.url!, auth: req.headers.authorization!, body: JSON.parse(body), proxy: proxyNames(), at: performance.now() });
      const status = statuses.shift() ?? 200;
      // Status 0: no reply at all.
      if (status === 0) return;
      res.writeHead(status, { "content-type": "application/json", ...(status === 503 && { "retry-after": "30" }) });
      res.end(JSON.stringify(status === 200 ? { choices: [{ message: { content } }], usage } : refusal) + (status === 200 ? tail : ""));
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const options = (cases: string, baseUrl: string, more: Partial<RunOptions> = {}): RunOptions => ({
  model: "cx/model-a",
  route: "gateway",
  cases,
  out: temp(),
  run: 1,
  parallel: 1,
  gateway: { baseUrl, apiKey: "key-for-test" },
  ...more,
});

describe("gateway runner", () => {
  // The gateway can give one JSON object and then the end line of a stream, although no stream was asked for.
  it("reads a reply that has the end line of a stream after the JSON", async () => {
    const { out: cases } = exampleCases();
    const { baseUrl } = await gateway([], reply, undefined, "\n\ndata: [DONE]\n\n");
    const run = await runCases(options(cases, baseUrl));
    expect(Object.values(run.cases).map((r) => [r.error, r.raw, r.tokens?.total])).toEqual(Object.values(run.cases).map(() => [null, reply, 120]));
  });

  it("sends the server request shape and stores answer, usage and time, without the key", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const o = options(cases, baseUrl);
    const run = await runCases(o);
    expect(requests).toHaveLength(4);
    expect(requests[0]!.url).toBe("/v1/chat/completions");
    expect(requests[0]!.auth).toBe("Bearer key-for-test");
    expect(Object.keys(requests[0]!.body)).toEqual(["model", "messages", "max_tokens"]);
    expect(requests[0]!.body.max_tokens).toBe(4096);
    expect(requests[0]!.body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    const row = Object.values(run.cases)[0]!;
    expect(row).toMatchObject({ raw: reply, error: null, tokens: { prompt: 100, completion: 20, reasoning: 7 }, parsed: { goal: "yes", follow: "full" } });
    expect(row.wallMs).toBeGreaterThanOrEqual(0);
    const saved = readFileSync(join(o.out, "cx_model-a.run1.json"), "utf8");
    expect(saved).not.toContain("key-for-test");
    expect(saved).not.toContain(baseUrl);
    expect(JSON.parse(saved).settings).toMatchObject({ model: "cx/model-a", route: "gateway", effort: null, maxTokens: 4096 });
  });

  it("adds the reasoning level only when it is given", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    await runCases(options(cases, baseUrl, { effort: "high" }));
    expect(requests[0]!.body.reasoning_effort).toBe("high");
  });

  it("keeps the message of a failed call, without the key, an address, a URL or an account name", async () => {
    const { out: cases } = exampleCases();
    const message = "All accounts are cooling down: account acct-team-one (some.one@example.invalid), user: \"Zed Person\", key key-for-test, see https://status.example.invalid/x. " + "word ".repeat(100);
    const { baseUrl } = await gateway([503, 503], reply, { error: { message } });
    const out = temp();
    const run = await runCases(options(cases, baseUrl, { out }));
    const row = Object.values(run.cases)[0]!;
    expect(row).toMatchObject({ error: "call_error", detail: "http 503" });
    expect(row.message).toContain("retry-after 30");
    expect(row.message).toContain("All accounts are cooling down");
    expect(row.message!.length).toBeLessThanOrEqual(300);
    expect(readFileSync(join(out, "cx_model-a.run1.json"), "utf8")).not.toMatch(/acct-team-one|some\.one|Zed Person|key-for-test|status\.example/);
  });

  it("keeps the message of a claude result that is an error", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude({ is_error: true, result: "usage limit reached for account acct-team-one" });
    const run = await runCases(options(cases, "", { route: "claude-code", claudeBin: claude.path, gateway: undefined }));
    expect(Object.values(run.cases)[0]!.message).toBe("usage limit reached for account [name]");
  });

  it("stops after two call errors in a row, then calls only the cases without an answer", async () => {
    const { out: cases } = exampleCases();
    const first = await gateway([200, 429, 500]);
    const o = options(cases, first.baseUrl);
    const run = await runCases(o);
    expect(first.requests).toHaveLength(3);
    expect(run.stop).toBe("call_errors");
    expect(Object.values(run.cases).map((r) => r.error)).toEqual([null, "call_error", "call_error"]);

    const second = await gateway();
    const resumed = await runCases({ ...o, gateway: { baseUrl: second.baseUrl, apiKey: "key-for-test" } });
    expect(second.requests).toHaveLength(3);
    expect(resumed.stop).toBeNull();
    expect(Object.values(resumed.cases).map((r) => r.error)).toEqual([null, null, null, null]);
  });

  it("goes on when a success is between two errors", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway([429, 200, 429]);
    expect((await runCases(options(cases, baseUrl))).stop).toBeNull();
    expect(requests).toHaveLength(4);
  });

  it("names a late answer timeout", async () => {
    const { out: cases } = exampleCases();
    const server = createServer(() => {});
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const run = await runCases(options(cases, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, { timeoutMs: 20 }));
    expect(Object.values(run.cases).map((r) => r.error)).toEqual(["timeout", "timeout", "timeout", "timeout"]);
    server.closeAllConnections();
  });

  it("refuses to add to a run file of another prompt, case set, model or level", async () => {
    const { out: cases } = exampleCases();
    const { baseUrl } = await gateway();
    const o = options(cases, baseUrl);
    await runCases(o);
    await expect(runCases({ ...o, effort: "low" })).rejects.toThrow("other settings");
  });

  it("refuses a packet that changed after the manifest", async () => {
    const { out: cases, ids } = exampleCases();
    const { requests, baseUrl } = await gateway();
    writeFileSync(join(cases, ids.completed, "packet.txt"), "other");
    await expect(runCases(options(cases, baseUrl))).rejects.toThrow("manifest");
    expect(requests).toHaveLength(0);
  });
});

describe("another prompt", () => {
  const folder = fileURLToPath(new URL(".", import.meta.url));
  const judge = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");
  const said = "Another judge prompt.\n";
  const other = () => {
    const path = join(temp(), "other.md");
    writeFileSync(path, said);
    return path;
  };

  it("sends the file of the prompt option, stores its hash, and refuses to go on with a run file of another prompt", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const o = options(cases, baseUrl, { prompt: other() });
    const run = await runCases(o);
    expect(requests[0]!.body.messages[0]).toEqual({ role: "system", content: said });
    expect(run.promptSha256).toBe(sha256(said));
    await expect(runCases({ ...o, prompt: undefined })).rejects.toThrow("another prompt");
    expect(requests).toHaveLength(4);
  });

  it("gives the file of the prompt option to claude as the system prompt", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude({ is_error: false, result: reply });
    await runCases(options(cases, "", { route: "claude-code", claudeBin: claude.path, gateway: undefined, prompt: other() }));
    const { argv } = claude.seen();
    expect(argv[argv.indexOf("--system-prompt") + 1]).toBe(said);
  });

  it("sends prompt.md and stores its hash without the prompt option", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const run = await runCases(options(cases, baseUrl));
    expect(requests[0]!.body.messages[0]).toEqual({ role: "system", content: judge });
    expect(run.promptSha256).toBe(sha256(judge));
  });

  it("takes --prompt on the command line", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const args = ["cli.ts", "run", "--model", "cx/model-a", "--route", "gateway", "--base-url", baseUrl, "--run", "1", "--cases", cases, "--out", temp(), "--prompt", other()];
    const code = await new Promise((done) => execFile(process.execPath, ["--import", "tsx", ...args], { cwd: folder, env: { PATH: process.env.PATH, NINEROUTER_API_KEY: "key-for-test" } }, (error) => done(error?.code ?? 0)));
    expect(code).toBe(0);
    expect(requests[0]!.body.messages[0].content).toBe(said);
  });

  // Version 3.3 adds one rule. Without it and the version line, the judge is asked what version 3.1 asks.
  it("has in prompt-v3.3.md the text of prompt.md with its own version line and one rule more", () => {
    const ruled = readFileSync(new URL("../../src/skill-judge/prompt-v3.3.md", import.meta.url), "utf8");
    const rule = 'A step of the skill that does not work as written counts as a break: answer "broken", also when the agent found another way and finished the task. The note then says that the text of the skill is out of date.\n\n';
    const answerPart = judge.indexOf("Answer with one JSON object");
    expect(answerPart).toBeGreaterThan(0);
    expect(ruled).toBe((judge.slice(0, answerPart) + rule + judge.slice(answerPart)).replace("version 3.1", "version 3.3"));
  });
});

describe("proxy variables", () => {
  it("removes them from the runner before a gateway call", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    setProxy();
    await runCases(options(cases, baseUrl));
    expect(requests).toHaveLength(4);
    expect(requests.map((r) => r.proxy)).toEqual([[], [], [], []]);
  });

  it("removes them from the runner and from claude on the claude-code route", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude({ is_error: false, result: reply });
    setProxy();
    await runCases(options(cases, "", { route: "claude-code", claudeBin: claude.path, gateway: undefined }));
    expect(proxyNames()).toEqual([]);
    expect(Object.keys(claude.seen().env).filter((n) => /proxy/i.test(n))).toEqual([]);
  });
});

describe("an email address in an answer", () => {
  const said = JSON.stringify({ goal: "yes", follow: "full", note: "Ask some.one+x@example.invalid.", evidence: ["t1"] });

  it.each(["gateway", "claude-code"] as const)("is not written to the run file on the %s route", async (route) => {
    const { out: cases } = exampleCases();
    const out = temp();
    const { baseUrl } = await gateway([], said);
    const claude = fakeClaude({ is_error: false, result: said });
    const run = await runCases(options(cases, baseUrl, { out, route, ...(route === "claude-code" && { claudeBin: claude.path, gateway: undefined }) }));
    const row = Object.values(run.cases)[0]!;
    expect(row.raw).toContain("Ask [email].");
    expect(row.parsed!.note).toBe("Ask [email].");
    expect(readFileSync(join(out, "cx_model-a.run1.json"), "utf8")).not.toContain("example.invalid");
  });

  // The mask works on the JSON text of the answer: it must leave each escape whole.
  const escaped = String.raw`{"goal":"yes","follow":"full","note":"Ask\nsome.one@example.invalid, caf\u00e9other@example.invalid or x\u0040example.invalid.","evidence":["t1"]}`;

  it.each(["gateway", "claude-code"] as const)("keeps an answer with escapes beside the address readable on the %s route", async (route) => {
    const { out: cases } = exampleCases();
    const { baseUrl } = await gateway([], escaped);
    const claude = fakeClaude({ is_error: false, result: escaped });
    const run = await runCases(options(cases, baseUrl, { route, ...(route === "claude-code" && { claudeBin: claude.path, gateway: undefined }) }));
    const row = Object.values(run.cases)[0]!;
    expect(row.error).toBeNull();
    expect(row.parsed!.note).toBe("Ask\n[email], café[email] or [email].");
    expect(row.raw).not.toContain("example.invalid");
  });
});

describe("command line", () => {
  const cli = (args: string[], env: Record<string, string>) =>
    new Promise<{ code: unknown; stderr: string }>((done) => {
      const folder = fileURLToPath(new URL(".", import.meta.url));
      execFile(process.execPath, ["--import", "tsx", "cli.ts", ...args], { cwd: folder, env: { PATH: process.env.PATH, ...env } }, (error, _, stderr) => done({ code: error?.code ?? 0, stderr }));
    });

  it("takes the gateway URL from --base-url only, and the key from the environment", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const args = ["run", "--model", "cx/model-a", "--route", "gateway", "--run", "1", "--cases", cases, "--out", temp()];
    const env = { NINEROUTER_API_KEY: "key-for-test", NINEROUTER_BASE_URL: baseUrl };
    const without = await cli(args, env);
    expect(without).toMatchObject({ code: 1, stderr: expect.stringContaining("--base-url is missing") });
    expect(requests).toHaveLength(0);
    expect((await cli([...args, "--base-url", baseUrl], env)).code).toBe(0);
    expect(requests).toHaveLength(4);
    expect(requests[0]!.auth).toBe("Bearer key-for-test");
  });
});

describe("another output limit and timeout", () => {
  const reserved = (cases: string, id: string) =>
    Math.ceil((readFileSync(new URL("./prompt.md", import.meta.url), "utf8").length + readFileSync(join(cases, id, "packet.txt"), "utf8").length) / 2) + 2500 + 16_000;

  it("sends them, records them and reserves the output limit", async () => {
    const { out: cases, rows } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const run = await runCases(options(cases, baseUrl, { effort: "high", maxTokens: 16_000, timeoutMs: 300_000 }));
    expect(requests[0]!.body).toMatchObject({ max_tokens: 16_000, reasoning_effort: "high" });
    expect(run.settings).toMatchObject({ effort: "high", maxTokens: 16_000, timeoutMs: 300_000, request: { max_tokens: 16_000, reasoning_effort: "high" } });
    expect(run.cases[rows[0]!.id]!.reserved).toBe(reserved(cases, rows[0]!.id));
  });

  it.each([{ maxTokens: 16_000 }, { timeoutMs: 300_000 }])("does not go on with a run file of other settings, as with %j", async (other) => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const o = options(cases, baseUrl);
    await runCases(o);
    const sent = requests.length;
    await expect(runCases({ ...o, ...other })).rejects.toThrow("other settings");
    expect(requests).toHaveLength(sent);
  });

  it("takes no output limit on the jev route", async () => {
    const { out: cases } = exampleCases();
    await expect(runCases(options(cases, "", { route: "jev", model: "jev-1.16.0", maxTokens: 16_000 }))).rejects.toThrow("no output limit");
  });

  it("takes no prompt on the jev route", async () => {
    const { out: cases } = exampleCases();
    await expect(runCases(options(cases, "", { route: "jev", model: "jev-1.16.0", prompt: "no-such-prompt.md" }))).rejects.toThrow("the jev route takes no prompt");
  });

  it("takes --max-tokens, --timeout in seconds and --effort on the command line", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const folder = fileURLToPath(new URL(".", import.meta.url));
    const out = temp();
    const args = ["cli.ts", "run", "--model", "cx/model-a", "--route", "gateway", "--base-url", baseUrl, "--run", "1", "--cases", cases, "--out", out, "--parallel", "1", "--effort", "high", "--max-tokens", "16000", "--timeout", "300"];
    const code = await new Promise((done) => execFile(process.execPath, ["--import", "tsx", ...args], { cwd: folder, env: { PATH: process.env.PATH, NINEROUTER_API_KEY: "key-for-test" } }, (error) => done(error?.code ?? 0)));
    expect(code).toBe(0);
    expect(requests[0]!.body).toMatchObject({ max_tokens: 16_000, reasoning_effort: "high" });
    expect(JSON.parse(readFileSync(join(out, "cx_model-a.run1.json"), "utf8")).settings).toMatchObject({ maxTokens: 16_000, timeoutMs: 300_000, effort: "high" });
  });
});

describe("paced calls", () => {
  const paced = (cases: string, baseUrl: string, more: Partial<RunOptions> = {}) => {
    const waits: number[] = [];
    return { waits, options: options(cases, baseUrl, { pauseMs: 12_000, sleep: async (ms) => void waits.push(ms), ...more }) };
  };
  const limited = (message: string) => ({ error: { message } });
  const first = (run: { cases: Record<string, unknown> }) => Object.values(run.cases)[0] as { error: string | null; carried: number; reserved: number };

  it("pauses after each call, and keeps the pause out of the time of a case", async () => {
    const { out: cases, rows } = exampleCases();
    const { baseUrl } = await gateway();
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
      await new Promise((done) => setTimeout(done, 300));
    };
    const run = await runCases(options(cases, baseUrl, { pauseMs: 12_000, sleep }));
    expect(waits).toEqual(rows.map(() => 12_000));
    for (const row of Object.values(run.cases)) expect(row.wallMs).toBeLessThan(300);
  });

  it.each([
    ["a 429 behind a 503, with a stated reset", 503, "[x] [429]: Rate limit exceeded (reset after 90s)", 90_000],
    ["a 429 with no stated wait", 429, "Rate limit exceeded", 60_000],
    ["a 429 with a short reset", 503, "[x] [429]: Rate limit exceeded (reset after 2s)", 60_000],
  ])("waits and calls the case once more after %s", async (_, status, message, wait) => {
    const { out: cases, rows } = exampleCases();
    const { requests, baseUrl } = await gateway([status], reply, limited(message));
    const { waits, options: o } = paced(cases, baseUrl);
    const run = await runCases(o);
    expect(requests).toHaveLength(rows.length + 1);
    expect(waits).toEqual([wait, ...rows.map(() => 12_000)]);
    expect(run.stop).toBeNull();
    // The refused call gave no usage, so its reservation stays in the ledger.
    expect(first(run)).toMatchObject({ error: null });
    expect(first(run).carried).toBeGreaterThan(0);
    expect(first(run).carried).toBe(first(run).reserved);
  });

  it.each([
    ["another 429", [429, 429]],
    ["another failure", [429, 500]],
  ])("rests and goes on with a longer pause when the retry gets %s", async (_, statuses) => {
    const { out: cases, rows } = exampleCases();
    // The message alone does not say a rate limit, so only the status does.
    const { requests, baseUrl } = await gateway(statuses, reply, limited("refused"));
    const { waits, options: o } = paced(cases, baseUrl);
    const run = await runCases(o);
    expect(waits).toEqual([60_000, 600_000, ...rows.map(() => 30_000)]);
    expect(requests).toHaveLength(rows.length + 2);
    expect(run.stop).toBeNull();
    expect(first(run)).toMatchObject({ error: null });
  });

  it("stops on two 429 in a row at the longer pause", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway([429, 429, 429, 429], reply, limited("refused"));
    const { waits, options: o } = paced(cases, baseUrl, { restMs: 5_000, slowPauseMs: 1_000 });
    const run = await runCases(o);
    expect(waits).toEqual([60_000, 5_000, 60_000]);
    expect(requests).toHaveLength(4);
    expect(run.stop).toBe("rate_limit");
    expect(first(run).error).toBe("call_error");
  });

  it("counts no failure from before a rest, and uses the longer pause it is given", async () => {
    const { out: cases } = exampleCases();
    // The first case fails for another reason, then the second one is refused twice.
    const { baseUrl } = await gateway([500, 429, 429], reply, limited("refused"));
    const { waits, options: o } = paced(cases, baseUrl, { slowPauseMs: 1_000 });
    const run = await runCases(o);
    expect(waits).toEqual([12_000, 60_000, 600_000, 1_000, 1_000, 1_000]);
    expect(run.stop).toBeNull();
  });

  it("leaves a case that timed out on its second call, unless timeouts are called again", async () => {
    const { out: cases, rows } = exampleCases();
    const { requests, baseUrl } = await gateway([429, 0], reply, limited("refused"));
    const run = await runCases(paced(cases, baseUrl, { timeoutMs: 200 }).options);
    expect(requests).toHaveLength(rows.length + 1);
    expect(first(run).error).toBe("timeout");
  });

  it("refuses a pause with more than one call at a time", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    await expect(runCases(paced(cases, baseUrl, { parallel: 2 }).options)).rejects.toThrow("--pause requires --parallel 1");
    expect(requests).toHaveLength(0);
  });

  it.each(["The usage limit has been reached", "insufficient_quota", "[429]: Rate limit exceeded (reset after 4h 10m)"])("stops at once on the limit \"%s\"", async (message) => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway([503], reply, limited(message));
    const run = await runCases(paced(cases, baseUrl).options);
    expect(requests).toHaveLength(1);
    expect(run.stop).toBe("quota");
  });

  it("still stops after two other call errors in a row", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway([500, 500]);
    const run = await runCases(paced(cases, baseUrl).options);
    expect(requests).toHaveLength(2);
    expect(run.stop).toBe("call_errors");
  });

  it("calls a timed out case again only when it is asked to", async () => {
    const { out: cases, rows } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const out = temp();
    const o = options(cases, baseUrl, { out });
    await runCases(o);
    const file = join(out, "cx_model-a.run1.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(Object.values(stored.cases)[1] as object, { error: "timeout", raw: null, parsed: null, tokens: null });
    writeFileSync(file, JSON.stringify(stored));
    await runCases(o);
    expect(requests).toHaveLength(rows.length);
    const again = await runCases({ ...o, againTimeouts: true });
    expect(requests).toHaveLength(rows.length + 1);
    expect(Object.values(again.cases).map((r) => r.error)).toEqual(rows.map(() => null));
  });

  it("takes --pause in seconds and --again-timeouts on the command line", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const folder = fileURLToPath(new URL(".", import.meta.url));
    const args = ["cli.ts", "run", "--model", "cx/model-a", "--route", "gateway", "--base-url", baseUrl, "--run", "1", "--cases", cases, "--out", temp(), "--parallel", "1", "--pause", "0.3", "--rest", "600", "--slow-pause", "30", "--again-timeouts"];
    const code = await new Promise((done) => execFile(process.execPath, ["--import", "tsx", ...args], { cwd: folder, env: { PATH: process.env.PATH, NINEROUTER_API_KEY: "key-for-test" } }, (error) => done(error?.code ?? 0)));
    expect(code).toBe(0);
    expect(requests).toHaveLength(4);
    for (let i = 1; i < requests.length; i++) expect(requests[i]!.at - requests[i - 1]!.at).toBeGreaterThan(290);
  });
});

describe("token budget", () => {
  // The reservation of a call with no real count: half the characters, 2,500 of overhead and 4,096 of output.
  const reservation = (cases: string, id: string) =>
    Math.ceil((readFileSync(new URL("./prompt.md", import.meta.url), "utf8").length + readFileSync(join(cases, id, "packet.txt"), "utf8").length) / 2) + 2500 + 4096;

  it("sends no call when the sum would pass the limit", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const o = options(cases, baseUrl, { budgetTokens: 100, budgetFiles: "none/*.json" });
    const run = await runCases(o);
    expect(requests).toHaveLength(0);
    expect(run.stop).toBe("budget");
  });

  it("starts a run whose reservations together pass the limit, and sends each call that still fits", async () => {
    const { out: cases, rows } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const all = rows.map((r) => reservation(cases, r.id));
    const limit = Math.max(...all) + rows.length * usage.total_tokens;
    expect(all.reduce((a, b) => a + b)).toBeGreaterThan(limit);
    const run = await runCases(options(cases, baseUrl, { budgetTokens: limit, budgetFiles: "none/*.json" }));
    expect(requests).toHaveLength(rows.length);
    expect(run.stop).toBeNull();
  });

  it("does not let two parallel calls both take the last budget", async () => {
    const { out: cases, rows } = exampleCases();
    const { requests, baseUrl } = await gateway();
    const one = Math.max(...rows.map((r) => reservation(cases, r.id)));
    const run = await runCases(options(cases, baseUrl, { parallel: 2, budgetTokens: one + 50, budgetFiles: "none/*.json" }));
    expect(requests).toHaveLength(1);
    expect(run.stop).toBe("budget");
  });

  it("counts an in-flight row of a killed run and the reservation of a failed call", async () => {
    const { out: cases } = exampleCases();
    const ledger = temp();
    writeFileSync(join(ledger, "other.run1.json"), JSON.stringify({ cases: { x: { done: false, reserved: 1_000_000, carried: 0, tokens: null } } }));
    const { requests, baseUrl } = await gateway();
    const o = options(cases, baseUrl, { budgetTokens: 1_000_000, budgetFiles: join(ledger, "*.json") });
    expect((await runCases(o)).stop).toBe("budget");
    expect(requests).toHaveLength(0);

    const failing = await gateway([500]);
    const own = options(cases, failing.baseUrl, { budgetTokens: 10_000_000, budgetFiles: join(ledger, "none*.json") });
    const first = await runCases(own);
    const id = Object.keys(first.cases)[0]!;
    const kept = first.cases[id]!.reserved;
    expect(first.cases[id]).toMatchObject({ error: "call_error", tokens: null });
    const resumed = await runCases({ ...own, gateway: { baseUrl, apiKey: "k" } });
    expect(resumed.cases[id]).toMatchObject({ error: null, carried: kept });
  });

  it("reserves from a real prompt count once there is one", async () => {
    const { out: cases } = exampleCases();
    const { baseUrl } = await gateway();
    const out = temp();
    const first = await runCases(options(cases, baseUrl, { out }));
    const second = await runCases(options(cases, baseUrl, { out, run: 2, budgetTokens: 10_000_000, budgetFiles: join(out, "*.json") }));
    expect(Object.values(second.cases).map((r) => r.reserved)).toEqual(Object.values(first.cases).map(() => 100 + 4096));
  });
});

/**
 * A stand-in for the `claude` program: it saves what it got and prints one result, several results in turn. A result
 * that says nothing else is one pass of the requested model.
 */
function fakeClaude(...results: Record<string, unknown>[]) {
  const dir = temp();
  const path = join(dir, "claude");
  writeFileSync(
    path,
    `#!${process.execPath}
const { writeFileSync, renameSync, readFileSync, readdirSync, existsSync } = require("node:fs");
// Parallel calls write this file: the rename keeps one whole record.
const mine = ${JSON.stringify(join(dir, "seen."))} + process.pid;
writeFileSync(mine, JSON.stringify({ argv: process.argv.slice(2), env: process.env, stdin: readFileSync(0, "utf8"), files: readdirSync("."), cwd: process.cwd() }));
renameSync(mine, ${JSON.stringify(join(dir, "seen.json"))});
const counter = ${JSON.stringify(join(dir, "calls"))};
const call = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
writeFileSync(counter, String(call + 1));
const results = ${JSON.stringify(results)};
const model = process.argv[process.argv.indexOf("--model") + 1];
const onePass = { num_turns: 1, usage: { iterations: [] }, modelUsage: { [model]: { inputTokens: 2, outputTokens: 5 } } };
process.stdout.write(JSON.stringify({ ...onePass, ...results[call % results.length] }));
`,
  );
  chmodSync(path, 0o755);
  return { path, seen: () => JSON.parse(readFileSync(join(dir, "seen.json"), "utf8")) };
}

describe("claude-code runner", () => {
  const modelUsage = {
    "model-main": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 30, thinkingTokens: 3 },
  };
  const side = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  const types = (...names: string[]) => ({ iterations: names.map((type) => ({ type })) });
  const answered = { is_error: false, result: reply };
  const claudeRun = (cases: string, ...results: Record<string, unknown>[]) =>
    options(cases, "", { route: "claude-code", claudeBin: fakeClaude(...results).path, gateway: undefined });
  const errors = (run: { cases: Record<string, { error: string | null }> }) => Object.values(run.cases).map((r) => r.error);

  it("tells the program to send the packet as plain text", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude({ is_error: false, result: reply, modelUsage });
    await runCases(options(cases, "", { route: "claude-code", model: "model-main", claudeBin: claude.path, gateway: undefined }));
    expect(claude.seen().env.CLAUDE_CODE_DISABLE_ATTACHMENTS).toBe("1");
  });

  it("runs the program with tools off, the packet on stdin, and no proxy or API variable", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude({ is_error: false, result: reply, modelUsage });
    const o = options(cases, "", { route: "claude-code", model: "model-main", effort: "high", claudeBin: claude.path, gateway: undefined });
    process.env.HTTPS_PROXY = "http://recorder.invalid";
    process.env.ANTHROPIC_BASE_URL = "http://recorder.invalid";
    process.env.NODE_EXTRA_CA_CERTS = "/nowhere.pem";
    let run;
    try {
      run = await runCases(o);
    } finally {
      delete process.env.HTTPS_PROXY;
      delete process.env.ANTHROPIC_BASE_URL;
      delete process.env.NODE_EXTRA_CA_CERTS;
    }
    const { argv, env, stdin, files, cwd } = claude.seen();
    expect(argv.slice(0, 5)).toEqual(["-p", "--output-format", "json", "--model", "model-main"]);
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    for (const flag of ["--strict-mcp-config", "--no-session-persistence", "--safe-mode", "--disable-slash-commands", "--exclude-dynamic-system-prompt-sections"]) expect(argv).toContain(flag);
    expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
    // The grader can read the folder name, so it names no task.
    expect(basename(cwd)).toMatch(/^case-\w{6}$/);
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("4096");
    // The settings of the machine can name an advisor model, and safe mode does not turn that tool off.
    expect(env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
    expect(Object.keys(env).filter((k) => /proxy|^ANTHROPIC|CA_CERT|SSL_CERT/i.test(k))).toEqual([]);
    expect(stdin).toContain("<history>");
    expect(files).toEqual([]);
    const row = Object.values(run.cases)[0]!;
    expect(row).toMatchObject({ error: null, tokens: { prompt: 140, completion: 5, reasoning: 3, cacheRead: 100, cacheCreation: 30, total: 145 }, usageByModel: modelUsage });
  });

  it.each([[[]], [["message"]]])("accepts a call with the iteration types %j, and stores them", async (names: string[]) => {
    const { out: cases, rows } = exampleCases();
    const run = await runCases(claudeRun(cases, { ...answered, usage: types(...names) }));
    expect(Object.values(run.cases).map((r) => [r.error, r.turns, r.iterationTypes])).toEqual(rows.map(() => [null, 1, names]));
  });

  it.each([
    ["no iteration list", { usage: {} }],
    ["another iteration type", { usage: types("message", "advisor_message", "message") }],
    ["two turns", { num_turns: 2 }],
    ["no turn count", { num_turns: null }],
    ["another model only", { modelUsage: { "model-side": side } }],
    ["no model named", { modelUsage: {} }],
  ])("refuses a call with %s", async (_, more) => {
    const { out: cases } = exampleCases();
    const run = await runCases(claudeRun(cases, { ...answered, ...more }));
    expect(Object.values(run.cases).map((r) => [r.error, r.parsed])).toEqual([["extra_iteration", null], ["extra_iteration", null]]);
    expect(run.stop).toBe("extra_iterations");
  });

  it("refuses a call in which a second model ran too, and counts the tokens of both", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude({ ...answered, modelUsage: { ...modelUsage, "model-side": side } });
    const run = await runCases(options(cases, "", { route: "claude-code", model: "model-main", claudeBin: claude.path, gateway: undefined }));
    expect(Object.values(run.cases)[0]).toMatchObject({ error: "extra_iteration", tokens: { prompt: 141, completion: 6, total: 147 } });
  });

  it("calls the refused cases again on a later run", async () => {
    const { out: cases, rows } = exampleCases();
    const o = claudeRun(cases, { ...answered, num_turns: 2 });
    expect(errors(await runCases(o))).toEqual(["extra_iteration", "extra_iteration"]);
    const again = await runCases({ ...o, claudeBin: fakeClaude(answered).path });
    expect(errors(again)).toEqual(rows.map(() => null));
    expect(Object.values(again.cases).filter((r) => r.carried > 0)).toHaveLength(2);
    expect(again.stop).toBeNull();
  });

  it("leaves the output limit for the cases that it calls again, and records that in their rows", async () => {
    const { out: cases } = exampleCases();
    const o = claudeRun(cases, { ...answered, num_turns: 2 }, answered);
    await runCases(o);
    const claude = fakeClaude(answered);
    const again = await runCases({ ...o, claudeBin: claude.path, limitOutput: false });
    const { env: variables } = claude.seen();
    expect(variables.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    expect(Object.values(again.cases).map((r) => [r.error, r.limitOutput])).toEqual([[null, false], [null, undefined], [null, false], [null, undefined]]);
  });

  const more = { maxTokens: 16_000, timeoutMs: 300_000 };

  it("raises the output limit on a later run, and keeps on each earlier row the limit that made it", async () => {
    const { out: cases, rows } = exampleCases();
    const o = claudeRun(cases, { ...answered, num_turns: 2 }, answered);
    await runCases(o);
    const claude = fakeClaude(answered);
    const again = await runCases({ ...o, ...more, claudeBin: claude.path });
    expect(claude.seen().env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("16000");
    expect(again.settings).toMatchObject({ maxTokens: 16_000, timeoutMs: 300_000 });
    const failed = { error: "extra_iteration", maxTokens: 4096 };
    expect(rows.map(({ id }) => [again.cases[id]!.error, again.cases[id]!.maxTokens, again.cases[id]!.replaced])).toEqual([
      [null, undefined, failed],
      [null, 4096, undefined],
      [null, undefined, failed],
      [null, 4096, undefined],
    ]);
    // The same settings go on; a lower limit does not.
    expect((await runCases({ ...o, ...more })).stop).toBeNull();
    await expect(runCases(o)).rejects.toThrow("other settings");
  });

  it("names no failed call for a case that had none before the limit was raised", async () => {
    const { out: cases, rows } = exampleCases();
    const o = claudeRun(cases, answered);
    await runCases(o);
    const file = join(o.out, `${o.model.replaceAll("/", "_")}.run1.json`);
    const stored = JSON.parse(readFileSync(file, "utf8")) as { cases: Record<string, Record<string, unknown>> };
    // As after a run that was stopped: one case not started, one with a call that did not end.
    delete stored.cases[rows[3]!.id];
    Object.assign(stored.cases[rows[2]!.id]!, { done: false, tokens: null, parsed: null, raw: null });
    writeFileSync(file, JSON.stringify(stored));
    const again = await runCases({ ...o, ...more, claudeBin: fakeClaude(answered).path });
    expect(rows.map(({ id }) => [again.cases[id]!.maxTokens, again.cases[id]!.replaced])).toEqual([[4096, undefined], [4096, undefined], [undefined, undefined], [undefined, undefined]]);
  });

  it("refuses to run a model that is not a grader without the output limit", async () => {
    const { out: cases } = exampleCases();
    const { requests, baseUrl } = await gateway();
    await expect(runCases(options(cases, baseUrl, { limitOutput: false }))).rejects.toThrow("claude-code");
    expect(requests).toHaveLength(0);
  });

  it("refuses a run without the output limit under a token limit: its reservation would not hold the call", async () => {
    const { out: cases } = exampleCases();
    const o = claudeRun(cases, answered);
    await expect(runCases({ ...o, limitOutput: false, budgetTokens: 1_000_000, budgetFiles: "none/*.json" })).rejects.toThrow("--no-output-limit is outside the token limit");
  });

  it("takes --no-output-limit on the command line", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude(answered);
    const out = temp();
    const args = ["cli.ts", "run", "--model", "cx/model-a", "--route", "claude-code", "--run", "1", "--cases", cases, "--out", out, "--no-output-limit"];
    const folder = fileURLToPath(new URL(".", import.meta.url));
    const code = await new Promise((done) => {
      execFile(process.execPath, ["--import", "tsx", ...args], { cwd: folder, env: { PATH: [dirname(claude.path), process.env.PATH].join(delimiter) } }, (error) => done(error?.code ?? 0));
    });
    expect(code).toBe(0);
    const { env: variables } = claude.seen();
    expect(variables.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined();
    const run = JSON.parse(readFileSync(join(out, "cx_model-a.run1.json"), "utf8")) as { cases: Record<string, { limitOutput?: boolean }> };
    expect(Object.values(run.cases).map((r) => r.limitOutput)).toEqual([false, false, false, false]);
  });

  it("goes on when a good call is between two refused calls", async () => {
    const { out: cases } = exampleCases();
    const run = await runCases(claudeRun(cases, { ...answered, num_turns: 2 }, answered));
    expect(errors(run)).toEqual(["extra_iteration", null, "extra_iteration", null]);
    expect(run.stop).toBeNull();
  });

  it("builds the same input for two graders from the same packets and prompt", async () => {
    const { out: cases } = exampleCases();
    const inputs = [];
    for (const model of ["model-a", "model-b"]) {
      const claude = fakeClaude({ is_error: false, result: reply });
      await runCases(options(cases, "", { route: "claude-code", model, effort: "high", claudeBin: claude.path, gateway: undefined }));
      const { argv, stdin } = claude.seen();
      expect(argv.splice(argv.indexOf("--model"), 2)).toEqual(["--model", model]);
      inputs.push({ argv, stdin });
    }
    expect(inputs[1]).toEqual(inputs[0]);
  });

  it("names a result marked as an error call_error", async () => {
    const { out: cases } = exampleCases();
    const claude = fakeClaude({ is_error: true, result: "usage limit reached", num_turns: 2 });
    const run = await runCases(options(cases, "", { route: "claude-code", claudeBin: claude.path, gateway: undefined }));
    expect(Object.values(run.cases).map((r) => r.error)).toEqual(["call_error", "call_error"]);
    expect(run.stop).toBe("call_errors");
    expect(existsSync(claude.path)).toBe(true);
    expect(Object.values(run.cases).map((r) => r.turns)).toEqual([2, 2]);
  });
});
