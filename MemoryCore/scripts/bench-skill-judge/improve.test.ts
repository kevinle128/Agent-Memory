import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runImprove, type ImproveCase } from "./improve.js";
import { temp } from "./test-support.js";

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

const skill = "---\nname: build-notes\ndescription: How to build the notes.\n---\n\n1. Run `make build`.\n";
const use = (n: number) => ({ id: n, at: n, session: `session-${n}`, taskLabel: "Build the notes", note: "The build failed.", items: [] });
const invented = (id: string, over: Partial<ImproveCase["facts"]> = {}): ImproveCase => ({ id, facts: { skill, bad: [use(1), use(2), use(3)], good: [], ...over } });

const change = JSON.stringify({ result: "change", kind: "outdated_command", reason: "Lệnh đã đổi.", uses: ["U1", "U2", "U3"], edits: [{ old: "`make build`", new: "`make all`" }] });
const MODEL = "claude-sonnet-5-6";

/** A source cannot have an internal address, so this public one leads to the fake server. */
const PUBLIC = "https://models.example.test";

/** A gateway of the messages path that answers each request with the next status, then with 200. */
async function gateway(statuses: (number | "broken" | "event")[] = [], usage = { input_tokens: 1_000, output_tokens: 100 }) {
  const requests: { url: string; key: string; body: Record<string, any>; proxy: string[] }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const proxy = Object.keys(process.env).filter((n) => /^(https?|all|no)_proxy$/i.test(n));
      requests.push({ url: req.url!, key: req.headers["x-api-key"] as string, body: JSON.parse(body), proxy });
      const status = statuses.shift() ?? 200;
      // The source began to answer, and the reply cannot be read.
      if (status === "broken") return void res.writeHead(200, { "content-type": "text/event-stream" }).end('data: {"type":"message_start"}\n');
      // An error event inside the stream has a 5xx of its own, after the source began to answer.
      if (status === "event") return void res.writeHead(200, { "content-type": "text/event-stream" }).end('data: {"type":"message_start"}\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n');
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { content: [{ type: "text", text: change }], stop_reason: "end_turn", usage } : { error: { message: "refused" } }));
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const real = fetch;
  vi.stubGlobal("fetch", ((url: string | URL, init?: RequestInit) => real(String(url).replace(PUBLIC, local), init)) as typeof fetch);
  return { requests, local, baseUrl: PUBLIC };
}

const run = (baseUrl: string, more: Partial<Parameters<typeof runImprove>[0]> = {}) =>
  runImprove({ cases: [invented("one"), invented("two")], model: MODEL, baseUrl, limitUSD: 5, ...more });

const withKey = () => vi.stubEnv("NINEROUTER_API_KEY", "key-for-test");

describe("the paid test of the author step, with a fake model", () => {
  it("gives for each case the answer, the result of the checks and the cost", async () => {
    withKey();
    for (const name of ["HTTPS_PROXY", "http_proxy"]) vi.stubEnv(name, "http://recorder.invalid");
    const { requests, baseUrl } = await gateway();

    const made = await run(baseUrl, { cases: [invented("one"), invented("two", { bad: [use(1)] })] });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ url: "/v1/messages", key: "key-for-test", proxy: [] });
    expect(requests[0]!.body).toMatchObject({ model: MODEL, max_tokens: 16_000, output_config: { effort: "medium" } });
    expect(requests[0]!.body.system).toContain("You improve one skill");
    expect(requests[0]!.body.messages.map((m: { role: string }) => m.role)).toEqual(["user"]);
    expect(requests[0]!.body.messages[0].content).toContain(skill);
    expect(made.cases.one).toMatchObject({ raw: change, check: { result: "change", content: skill.replace("make build", "make all") } });
    // The second case names uses that its input does not have.
    expect(made.cases.two).toMatchObject({ check: { fault: "missing_use" } });
    expect(made.cases.one!.costUSD).toBeCloseTo(0.003, 10);
    expect(made.costUSD).toBeCloseTo(0.006, 10);
    expect(made.stopped).toBe(false);
    expect(JSON.stringify(made)).not.toContain("key-for-test");
  });

  it("makes no call for a skill that is too long", async () => {
    withKey();
    const { requests, baseUrl } = await gateway();
    const made = await run(baseUrl, { cases: [invented("long", { skill: skill + "x".repeat(50_000) })] });
    expect(requests).toHaveLength(0);
    expect(made.cases.long).toMatchObject({ check: "skill_too_long", costUSD: 0 });
  });

  it("stops before a call that could pass the limit", async () => {
    withKey();
    // 15,000 tokens of output cost 0.15 USD, and a call can cost more than 0.16.
    const { requests, baseUrl } = await gateway([], { input_tokens: 100, output_tokens: 15_000 });
    const made = await run(baseUrl, { limitUSD: 0.2 });
    expect(requests).toHaveLength(1);
    expect(made.stopped).toBe(true);
    expect(Object.keys(made.cases)).toEqual(["one"]);
    expect(made.costUSD).toBeLessThanOrEqual(0.2);
  });

  it.each([400, 401, 500, 529])("counts nothing for a call that the source refuses with %s, and goes on", async (status) => {
    withKey();
    const { requests, baseUrl } = await gateway([status]);
    const made = await run(baseUrl);
    expect(requests).toHaveLength(2);
    expect(made.cases.one).toMatchObject({ error: expect.stringContaining(`status=${status}`), raw: null, check: null, costUSD: 0 });
    expect(made.cases.two).toMatchObject({ check: { result: "change" } });
    expect(made.stopped).toBe(false);
  });

  it.each(["broken", "event"] as const)("counts the most that a call can cost when the source began to answer and then failed (%s)", async (fault) => {
    withKey();
    const { requests, baseUrl } = await gateway([fault]);
    const made = await run(baseUrl, { limitUSD: 0.3 });
    expect(made.cases.one).toMatchObject({ raw: null, check: null });
    expect(made.cases.one!.costUSD).toBeGreaterThan(0.16);
    expect(requests).toHaveLength(1);
    expect(made.stopped).toBe(true);
  });

  it("stops after two faults one after the other", async () => {
    withKey();
    const { requests, baseUrl } = await gateway([500, 500]);
    const made = await run(baseUrl, { cases: [invented("one"), invented("two"), invented("three")] });
    expect(requests).toHaveLength(2);
    expect(made.stopped).toBe(true);
    expect(Object.keys(made.cases)).toEqual(["one", "two"]);
  });

  it("counts one token for each byte, so a text with many bytes for each character is stopped before its call", async () => {
    withKey();
    const { requests, baseUrl } = await gateway();
    // 20,000 characters of 40,000 bytes: 2 characters for each token would give a call of 0.22 USD, one byte for each token gives 0.34.
    const made = await run(baseUrl, { cases: [invented("wide", { skill: skill + "漢 ".repeat(10_000) })], limitUSD: 0.3 });
    expect(requests).toHaveLength(0);
    expect(made).toMatchObject({ stopped: true, costUSD: 0, cases: {} });
  });

  it("makes no further call that could pass the limit when a gateway reports more tokens than the estimate", async () => {
    withKey();
    const { requests, baseUrl } = await gateway([], { input_tokens: 200_000, output_tokens: 100 });
    const made = await run(baseUrl, { limitUSD: 0.5 });
    expect(requests).toHaveLength(1);
    expect(made.stopped).toBe(true);
    expect(Object.keys(made.cases)).toEqual(["one"]);
    expect(made.costUSD).toBeCloseTo(0.401, 10);
  });

  it("makes no call without a key in the environment, or for a model without a price", async () => {
    const { requests, baseUrl } = await gateway();
    vi.stubEnv("NINEROUTER_API_KEY", "");
    await expect(run(baseUrl)).rejects.toThrow("NINEROUTER_API_KEY");
    withKey();
    await expect(run(baseUrl, { model: "cx/no-price" })).rejects.toThrow("price");
    expect(requests).toHaveLength(0);
  });

  it("takes the price of a model that is named with its provider", async () => {
    withKey();
    const { requests, baseUrl } = await gateway();
    const made = await run(baseUrl, { model: `anthropic/${MODEL}`, cases: [invented("one")] });
    expect(requests[0]!.body.model).toBe(`anthropic/${MODEL}`);
    expect(made.costUSD).toBeCloseTo(0.003, 10);
  });

  it("runs from the command line and writes the results to a file", async () => {
    const { baseUrl, local } = await gateway();
    const folder = temp();
    const cases = join(folder, "cases.json");
    const out = join(folder, "result.json");
    writeFileSync(cases, JSON.stringify([invented("one")]));
    const args = ["cli.ts", "improve", "--cases", cases, "--model", MODEL, "--base-url", baseUrl, "--budget-usd", "1", "--out", out];
    // The command is a process of its own: it gets the same way from the public address to the fake server.
    const way = `data:text/javascript,const real=fetch;globalThis.fetch=(u,i)=>real(String(u).replace("${PUBLIC}","${local}"),i)`;
    const code = await new Promise((done) => execFile(process.execPath, ["--import", way, "--import", "tsx", ...args], {
      cwd: fileURLToPath(new URL(".", import.meta.url)), env: { PATH: process.env.PATH, NINEROUTER_API_KEY: "key-for-test" },
    }, (error, _, stderr) => done(error ? stderr : 0)));
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ model: MODEL, limitUSD: 1, stopped: false, cases: { one: { check: { result: "change" } } } });
  });
});
