/** Each place of the Proxy that writes a log line or a trace removes the secrets that a text can hold. */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildClickHouseRow, buildFailedReportRawRow, buildRawUsageRow } from "../clickhouse.js";
import { DEFAULT_CONFIG } from "../config.js";
import { initLangfuse, langfuseReportFailure } from "../langfuse.js";
import { createPipeline, writeLog } from "../logger.js";
import { CoreKnowledgeClient } from "../knowledge/core-client.js";
import { MetadataClient } from "../meta/client.js";
import { JevClient } from "../decision/providers/jev/client.js";
import { opikCreateTrace } from "../opik.js";
import { sendSessionUpload } from "../session-trace/uploader.js";
import { CoreSkillClient } from "../skill/core-client.js";
import { generateTaskDraft } from "../mem-command/task-draft-generator.js";
import { ConsoleLogBackend } from "../report/backends/console.js";
import { FileLogger } from "../report/file-logger.js";
import { fetchAssetCapabilities } from "../tdai/capabilities.js";
import { checkAclOrDeny, TdaiClient } from "../tdai/client.js";
import { redactLogError, redactLogText } from "../report/redact-log-text.js";
import { initLogger, log } from "../report/log.js";
import { installFetch, makeApp, makeConfig, resetPoolState } from "../subscription-pool/__tests__/test-harness.js";

const observations: unknown[] = [];
vi.mock("@langfuse/tracing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@langfuse/tracing")>()),
  startObservation: (...args: unknown[]) => {
    observations.push(args);
    return { otelSpan: { setAttribute: () => {} }, end: () => {} };
  },
}));
vi.mock("@langfuse/otel", () => ({ LangfuseSpanProcessor: class {} }));
vi.mock("@opentelemetry/sdk-node", () => ({ NodeSDK: class { start() {} async shutdown() {} } }));
vi.mock("../auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth.js")>()),
  verifyUserKey: async () => ({ userId: "usr-1", rejected: false }),
}));
vi.mock("../pipeline/stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => ({
    proceed: true, response: null, wentThroughStateMachine: false,
    initResult: {
      intercepted: false, bypassed: false, justRegistered: false,
      sessionInfo: { team_id: "t1", user_id: "u1", agent_id: "a1", session_id: "s1" },
    },
  }),
}));

const S = "Qv7zWm2Xk9RbJf4HqY8nVg3Tc6Lp";
/**
 * The same list stands in the test of each package, so that a copy of the rule that changes alone is found
 * there. Each entry: the form, a text, and what the rule makes of the text.
 */
const FORMS: Array<[string, string, string]> = [
  ["sk-", `key sk-${S} refused`, "key [redacted] refused"],
  ["pk- and rk-", `pk-${S} rk-${S}`, "[redacted] [redacted]"],
  ["Bearer in capitals", `authorization BEARER ${S}`, "authorization BEARER [redacted]"],
  ["basic in small letters", `basic ${S}`, "basic [redacted]"],
  ["login of a web address", `GET https://bot:${S}@git.example.com/r`, "GET https://git.example.com/r"],
  ["login of a Redis address", `redis://default:${S}@10.0.0.1:6379/0`, "redis://10.0.0.1:6379/0"],
  ["login of a MongoDB address", `mongodb+srv://app:${S}@db.example.com/x`, "mongodb+srv://db.example.com/x"],
  ...["http", "ws", "wss", "rediss", "mongodb", "amqp", "amqps", "postgres", "postgresql"].map((scheme): [string, string, string] =>
    [`login of a ${scheme} address`, `${scheme}://app:${S}@db.example.com/x`, `${scheme}://db.example.com/x`]),
  ["key in a query", `https://api.example.com/v1?key=${S}&n=1`, "https://api.example.com/v1?key=[redacted]&n=1"],
  ["token in a query", `https://a.example.com/v1?n=1&access_token=${S}`, "https://a.example.com/v1?n=1&access_token=[redacted]"],
  ["Google key", `API key not valid: AIza${S}`, "API key not valid: [redacted]"],
  ["Google token", `ya29.${S} expired`, "[redacted] expired"],
  ["JWT", `jwt eyJhbGciOiJ9.eyJzdWIiOiJ9.${S} expired`, "jwt [redacted] expired"],
  ["name=value", `api_key=${S} client_secret=${S} password=${S}`, "api_key=[redacted] client_secret=[redacted] password=[redacted]"],
  [
    "quoted name and value",
    `body {"apiKey":"${S}","refresh_token": "${S}","x-api-key":"${S}"}`,
    'body {"apiKey":"[redacted]","refresh_token": "[redacted]","x-api-key":"[redacted]"}',
  ],
  ["quoted inside a JSON text", `{\\"password\\":\\"${S}\\"}`, '{\\"password\\":\\"[redacted]\\"}'],
];
/** A line with no secret. It stays complete. */
const KEPT = "chat_memory-team-1-agent-1234567890abcdef key_1234567890abcdef a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 "
  + "123e4567-e89b-12d3-a456-426614174000 gpt-6-sk-test gpt-6-sk-preview-20261201 /v3/meta/acl/grant status=429 total_tokens=42 git@host:a/b.git";

/** No part of the secret is left. */
const clean = (text: string): boolean => !text.includes(S.slice(0, 6)) && !text.includes(S.slice(-6));

const dir = mkdtempSync(path.join(tmpdir(), "proxy-log-sink-"));
initLogger({ level: "debug", backend: "console", filePath: path.join(dir, "file"), rotate: { maxSizeBytes: 0, backupLimit: 1 } } as never);
await initLangfuse({ ...DEFAULT_CONFIG, langfuse: { ...DEFAULT_CONFIG.langfuse, enabled: true, publicKey: "p", secretKey: "s", host: "http://lf.test" } });

let out: string[];
beforeEach(() => {
  out = [];
  observations.length = 0;
  resetPoolState();
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(" ")); });
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  }
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** The log files of the facade and of the usage records. */
async function files(): Promise<string> {
  await new Promise((r) => setTimeout(r, 100));
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => { try { return readFileSync(path.join(dir, name), "utf8"); } catch { return ""; } }).join("");
}

const config = () => ({ ...makeConfig(), log: { ...makeConfig().log, file: path.join(dir, "usage", "u.jsonl") } });

const SINKS: Array<[string, (text: string) => void]> = [
  ["log facade", (text) => log.error(text, { error: text, nested: { inner: text } }, new Error(text))],
  ["pipeline logger", (text) => { const pipe = createPipeline(config(), "req-1", "m"); pipe.info("STAGE", text); pipe.error("STAGE", text); }],
  ["usage record", (text) => writeLog(config(), {
    timestamp: new Date().toISOString(), event: "usage", modelId: "m", keyId: "k", sessionKey: "s",
    upstreamUrl: "http://up.test/v1", stream: false, usage: { error: true, status: 401, body: text },
  } as never)],
  ["trace report", (text) => langfuseReportFailure({
    lf: { traceId: "0".repeat(32), turnSeq: 0, traceName: "t", userId: "u", sessionId: "s", tags: [], routeTags: [], userQuery: "" } as never,
    model: "m", startTime: new Date().toISOString(), endTime: new Date().toISOString(), input: [], status: 401, statusMessage: text,
  })],
];

describe.each(SINKS)("%s", (name, write) => {
  const written = async () => out.join("") + JSON.stringify(observations) + (name === "usage record" || name === "log facade" ? await files() : "");
  it.each(FORMS)("removes a secret: %s", async (_form, text) => {
    write(text);
    const line = await written();
    expect(line.length).toBeGreaterThan(0);
    expect(clean(line)).toBe(true);
  });
});

describe("a line with no secret", () => {
  it("stays complete", () => {
    for (const [, write] of SINKS) write(KEPT);
    expect(out.join("")).toContain(KEPT);
    expect(JSON.stringify(observations)).toContain(KEPT);
  });
});

describe("an error answer of a model provider", () => {
  const answer = JSON.stringify({ error: { message: `Incorrect API key provided: sk-${S}. Bearer ${S}` } });

  it.each([
    ["/claude-code/default/v1/messages", true], ["/claude-code/default/v1/messages", false],
    ["/codebuddy/default/v1/chat/completions", true], ["/codebuddy/default/v1/chat/completions", false],
  ])("is clean in the log and the trace, and unchanged for the client: %s, stream %s", async (route, stream) => {
    installFetch(() => new Response(answer, { status: 401, headers: { "content-type": "application/json" } }));
    const res = await makeApp(config()).request(route, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer user-key", "x-api-key": "user-key" },
      body: JSON.stringify({ model: "m", stream, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(answer);
    await vi.waitFor(() => expect(observations.length).toBeGreaterThan(0));
    expect(out.join("")).toContain("UPSTREAM_4xx");
    expect(clean(out.join("") + JSON.stringify(observations) + await files())).toBe(true);
  });
});

describe("a usage record of an address with a key in its query", () => {
  const entry = (upstreamUrl: string) => ({
    timestamp: "2026-01-01T00:00:00.000Z", event: "usage", modelId: "m", keyId: "k", sessionKey: "s",
    upstreamUrl, stream: false,
    usage: { input_tokens: 100, output_tokens: 7, cache_read_input_tokens: 40 },
  }) as never;

  it.each(["/v1/messages", "/v1/responses", "/v1/chat/completions"])("keeps the numbers and no key in the rows: %s", (route) => {
    const keyed = `http://up.test${route}?key=${S}&n=1`;
    for (const build of [buildClickHouseRow, (e: never) => buildRawUsageRow(e, "unknown_model" as never), (e: never) => buildFailedReportRawRow(e, "HTTP 500")]) {
      const row = build(entry(keyed)) as unknown as Record<string, unknown>;
      const plain = build(entry(`http://up.test${route}?n=1`)) as unknown as Record<string, unknown>;
      expect(row.upstream_url).toBe(`http://up.test${route}?key=[redacted]&n=1`);
      expect({ ...row, upstream_url: "" }).toEqual({ ...plain, upstream_url: "" });
    }
  });

  it("writes no key in the line of the usage file, and leaves the entry as it is", async () => {
    const usageFile = path.join(dir, "address", "u.jsonl");
    const record = entry(`http://up.test/v1/messages?key=${S}`) as unknown as { upstreamUrl: string };
    writeLog({ ...makeConfig(), log: { ...makeConfig().log, file: usageFile } }, record as never);
    await new Promise((r) => setTimeout(r, 100));
    const written = await files();
    expect(written).toContain("http://up.test/v1/messages?key=[redacted]");
    expect(clean(written)).toBe(true);
    expect(record.upstreamUrl).toContain(S);
  });
});

/** A text whose key lies across a cut at the given length: only its first characters are before the cut. */
const across = (cut: number): string => `${"x".repeat(cut - 9)} sk-${S} tail`;
/** No first characters of the key are left. */
const noStart = (text: string): boolean => !text.includes(S.slice(0, 4));

describe("a text that is cut for a log", () => {
  const written = async () => out.join("") + JSON.stringify(observations) + await files();
  const seen = async (part: string) => { await vi.waitFor(() => expect(out.join("") + JSON.stringify(observations)).toContain(part)); return written(); };

  it.each([
    ["/claude-code/default/v1/messages", true], ["/claude-code/default/v1/messages", false],
    ["/codebuddy/default/v1/chat/completions", true], ["/codebuddy/default/v1/chat/completions", false],
    ["/codex/default/v1/responses", true],
  ])("leaves no start of a key in an error answer: %s, stream %s", async (route, stream) => {
    for (const cut of [500, 1000]) {
      observations.length = 0;
      installFetch(() => new Response(across(cut), { status: 401 }));
      const res = await makeApp(config()).request(route, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer user-key", "x-api-key": "user-key" },
        body: JSON.stringify({ model: "m", stream, max_tokens: 1, messages: [{ role: "user", content: "hi" }], input: "hi" }),
      });
      expect(await res.text()).toBe(across(cut));
      await vi.waitFor(() => expect(observations.length).toBeGreaterThan(0));
      expect(noStart(await written())).toBe(true);
    }
  });

  const failing = (cut: number) => async () => new Response(across(cut), { status: 500 });
  it.each<[string, string, () => Promise<unknown>]>([
    ["a complex log attribute", "note", async () => log.error("attr", { value: { note: across(2000 - 9) } })],
    ["a long plain attribute", "attr", async () => { const long = { toJSON: () => { throw new Error("x"); }, toString: () => across(200) }; log.error("attr", { value: long }); }],
    ["the knowledge list", "listKnowledge HTTP 500", () => new CoreKnowledgeClient({ endpoint: "http://core.test", serviceToken: "t", serviceId: "s", timeoutMs: 1000 }, failing(200)).listKnowledge("team-1", { serviceId: "space-1" })],
    ["the asset capability read", "[asset-capability] HTTP 500", async () => { vi.stubGlobal("fetch", vi.fn(failing(200))); await fetchAssetCapabilities({ userId: "u", endpoint: "http://core.test", apiKey: "k", serviceId: "s" }); }],
    ["the task draft", 'body="xxxx', async () => { vi.stubGlobal("fetch", vi.fn(async () => new Response(across(500), { status: 400 }))); await generateTaskDraft({ enabled: true, model: "m", url: "http://llm.test/v1", apiKey: "k", timeoutMs: 1000 }, { mode: "create", recentMessages: [{ role: "user", content: "hi" }] }); }],
    ["the metadata client", "metadata-client req", async () => { await new MetadataClient({ endpoint: "http://core.test", serviceToken: "t", timeoutMs: 1000 }, "s", "u", failing(300)).listTeams("usr-1").catch(() => undefined); }],
    ["the access check", "check_failed", async () => { vi.stubGlobal("fetch", vi.fn(failing(200))); await checkAclOrDeny(new TdaiClient({ enabled: true, endpoint: "http://core.test", apiKey: "k", serviceId: "s", timeoutMs: 1000 } as never), { user_key: "u", asset_id: "asset-1", action: "read" } as never); }],
    ["the trace export", "opik.create_trace_error", async () => { vi.stubGlobal("fetch", vi.fn(failing(200))); opikCreateTrace({ ...makeConfig(), opik: { ...makeConfig().opik, enabled: true, url: "http://opik.test" } }, { traceId: "t", name: "n", projectName: "p", startTime: "2026-01-01", input: {}, tags: [] } as never); }],
    ["the skill client", "HTTP 500", () => new CoreSkillClient({ endpoint: "http://core.test", serviceToken: "t", serviceId: "s", timeoutMs: 1000 }, failing(200)).listSkills({} as never).catch((e: Error) => console.log(e.message))],
    ["the decision client", "HTTP 500", () => new JevClient({ endpoint: "https://jev.test", apiKey: "k", model: "m", timeoutMs: 1000 }, failing(200)).askChoices("s", [{ type: "choice", id: "q", instructions: "i", criteria: { a: null } }]).catch((e: Error) => console.log(e.message))],
    ["the session upload", "session-trace:drop_rejected", () => sendSessionUpload({ url: "http://up.test", headers: {}, payload: "{}", bytes: 2, logData: {} } as never, { attempts: 1, fetchImpl: (async () => new Response(across(500), { status: 400 })) as unknown as typeof fetch })],
  ])("leaves no start of a key in %s", async (_name, part, run) => {
    await run();
    expect(noStart(await seen(part))).toBe(true);
  });
});

describe("a cleaned error", () => {
  it("keeps its stack and its causes, and stops at a cause that points back", () => {
    const inner = new Error(`inner sk-${S}`);
    const outer = new Error(`outer Bearer ${S}`, { cause: inner });
    (inner as { cause?: unknown }).cause = outer;
    const safe = redactLogError(outer);
    expect(safe.message).toBe("outer Bearer [redacted]");
    expect(safe.stack).toContain("log-sinks.test.ts");
    expect((safe.cause as Error).message).toBe("inner [redacted]");
    expect((safe.cause as Error).stack).toContain("log-sinks.test.ts");
    expect((safe.cause as Error).cause).toBeUndefined();
    expect(clean(`${safe.stack}${(safe.cause as Error).stack}`)).toBe(true);
    expect(outer.message).toContain(S);
  });

  it("reaches the log backend of the facade with stack and cause", () => {
    const seen: Error[] = [];
    initLogger({ level: "debug", backend: "console" } as never);
    const spy = vi.spyOn(ConsoleLogBackend.prototype, "error").mockImplementation((_e, _a, err) => { if (err) seen.push(err); });
    log.error("failed", {}, new Error("outer", { cause: new Error(`sk-${S}`) }));
    spy.mockRestore();
    expect(seen[0]?.stack).toContain("log-sinks.test.ts");
    expect((seen[0]?.cause as Error).message).toBe("[redacted]");
  });
});

describe("a line that the logger writes about itself", () => {
  it("has the rule too", () => {
    new FileLogger({ dir: `/dev/null/${S.slice(0, 0)}sk-${S}`, filename: "x.log", rotateSizeBytes: 1, rotateBackupLimit: 1 });
    expect(out.join("")).toContain("[file-logger]");
    expect(clean(out.join(""))).toBe(true);
  });

  it("covers the envelope errors of the list and capability reads", async () => {
    const envelope = async () => new Response(JSON.stringify({ code: 7, message: `bad sk-${S}` }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(envelope));
    await fetchAssetCapabilities({ userId: "u", endpoint: "http://core.test", apiKey: "k", serviceId: "s" });
    await new CoreKnowledgeClient({ endpoint: "http://core.test", serviceToken: "t", serviceId: "s", timeoutMs: 1000 }, envelope).listKnowledge("team-2", { serviceId: "space-2" });
    expect(out.join("")).toContain("envelope error 7");
    expect(clean(out.join(""))).toBe(true);
  });
});

describe("the rule itself", () => {
  it.each(FORMS)("gives the listed text: %s", (_form, text, expected) => {
    expect(redactLogText(text)).toBe(expected);
  });
  it("leaves a line with no secret as it is", () => {
    expect(redactLogText(KEPT)).toBe(KEPT);
  });
});

describe("speed of the text rule", () => {
  const long = ["x", "eyJ", "sk-", "a://", "https://", "password=", "\"token", "bearer "].map((part) => part.repeat(Math.ceil(100_000 / part.length)));
  it("stays linear for lines of 100,000 characters", () => {
    const times = long.map((line) => { const t = performance.now(); redactLogText(line); return performance.now() - t; });
    vi.restoreAllMocks();
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) redactLogText(KEPT);
    process.stdout.write(`rule-speed normal_us=${((performance.now() - t0)).toFixed(1)} long_ms=${times.map((t) => t.toFixed(1)).join("/")}\n`);
    expect(Math.max(...times)).toBeLessThan(500);
  });
});

process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
