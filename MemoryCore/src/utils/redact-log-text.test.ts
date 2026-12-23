/** Each place of Core that writes a log line removes the secrets that a text can hold. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TdaiGateway } from "../gateway/server.js";
import { FileLogger } from "../core/report/file-logger.js";
import { log } from "../core/report/log.js";
import { obsLogger } from "../core/report/obs-logger.js";
import { getObservabilityBackend } from "../core/report/factory.js";
import { redactLogText, errorLogText, previewLogText } from "./redact-log-text.js";
import { StandaloneLLMRunner } from "../adapters/standalone/llm-runner.js";
import { checkUserGlobalPersona } from "../core/persona/user-global-scope.js";
import { JevClient } from "../core/decision/providers/jev/client.js";
import { BM25Client } from "../core/store/bm25-client.js";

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
  ...["http", "ftp", "sftp", "ftps", "ws", "wss", "rediss", "mongodb", "amqp", "amqps", "postgres", "postgresql"].map((scheme): [string, string, string] =>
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

afterEach(() => vi.restoreAllMocks());

function gatewayLine(text: string): string {
  const out: string[] = [];
  const gateway = new TdaiGateway({ deployMode: "standalone", instanceId: "default", server: { port: 0, host: "127.0.0.1" } });
  vi.spyOn(console, "error").mockImplementation((line: string) => { out.push(line); });
  (gateway as unknown as { logger: { error(msg: string): void } }).logger.error(text);
  return out.join("");
}

function fileLine(text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "log-sink-"));
  try {
    new FileLogger({ path: dir, filename: "t.log", rotateSizeBytes: 0, rotateBackupLimit: 0 }).write("ERROR", text, { error: text });
    return readFileSync(path.join(dir, "t.log"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function backendLine(write: () => void): string {
  const out: unknown[] = [];
  vi.spyOn(getObservabilityBackend().log, "error").mockImplementation((...args: unknown[]) => {
    out.push(...args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : a)));
  });
  write();
  vi.restoreAllMocks();
  return JSON.stringify(out);
}

const SINKS: Array<[string, (text: string) => string]> = [
  ["gateway logger", gatewayLine],
  ["file logger", fileLine],
  ["log facade", (text) => backendLine(() => log.error(text, { error: text }))],
  ["structured logger", (text) => backendLine(() => obsLogger.error(text, { error: text }, new Error(text)))],
  ["error of a console line", (text) => errorLogText(new Error(text))],
];

describe.each(SINKS)("%s", (_name, write) => {
  it.each(FORMS)("removes a secret: %s", (_form, text) => {
    const line = write(text);
    expect(line.length).toBeGreaterThan(0);
    expect(clean(line)).toBe(true);
  });
  it("keeps a line with no secret", () => {
    expect(write(KEPT)).toContain(KEPT);
  });
});

describe("a value that is not a text", () => {
  it("does not throw", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => errorLogText(circular)).not.toThrow();
    expect(() => errorLogText(undefined)).not.toThrow();
    expect(redactLogText(42 as unknown as string)).toBe(42);
    expect(errorLogText(new Error("outer", { cause: new Error(`sk-${S}`) }))).not.toContain(S.slice(0, 6));
  });
});

/** A text whose key lies across a cut at the given length: only its first characters are before the cut. */
const across = (cut: number): string => `${"x".repeat(cut - 9)} sk-${S} tail`;

describe("a text that is cut for a log", () => {
  let out: string[];
  const write = (line: string) => { out.push(line); };
  const logger = { debug: write, info: write, warn: write, error: write };
  const answer = (cut: number, status = 500) => async () => new Response(across(cut), { status });
  afterEach(() => vi.unstubAllGlobals());

  it.each<[string, () => Promise<unknown>]>([
    ["the BM25 client", async () => { vi.stubGlobal("fetch", vi.fn(answer(200))); await new BM25Client({ serviceUrl: "http://bm25.test", timeout: 1000 } as never, logger).encodeTexts(["a"]); }],
    ["the decision client", async () => new JevClient({ endpoint: "https://jev.test", apiKey: "k", model: "m", timeoutMs: 1000 }, answer(200))
      .askChoices("s", [{ type: "choice", id: "q", instructions: "i", criteria: { a: null } }]).catch((e: Error) => write(e.message))],
    ["the scope judge", () => checkUserGlobalPersona({ persona: "a plain persona", sceneIndex: [], logger, judge: { run: async () => { throw new Error(`${"xxxx ".repeat(38)}x pk-${S} tail`); } } })],
    ["the model runner", async () => { vi.stubGlobal("fetch", vi.fn(answer(2048, 400))); await new StandaloneLLMRunner({ config: { baseUrl: "http://llm.test/v1", apiKey: "k", model: "m" }, logger }).run({ prompt: "p", taskId: "t" }).catch(() => undefined); }],
  ])("leaves no start of a key: %s", async (_name, run) => {
    out = [];
    await run();
    expect(out.length).toBeGreaterThan(0);
    expect(out.join(" ")).toContain("xxxx");
    expect(out.join(" ")).not.toContain(S.slice(0, 4));
  }, 30_000);

  it("is cleaned before it is cut by the helper", () => {
    expect(previewLogText(across(200), 200)).not.toContain(S.slice(0, 4));
    expect(previewLogText("short", 200)).toBe("short");
  });
});

describe("a cleaned error", () => {
  it("keeps its stack and its causes, and stops at a cause that points back", () => {
    const inner = new Error(`inner sk-${S}`);
    const outer = new Error(`outer Bearer ${S}`, { cause: inner });
    (inner as { cause?: unknown }).cause = outer;
    const seen: Error[] = [];
    vi.spyOn(getObservabilityBackend().log, "error").mockImplementation((...args: unknown[]) => { seen.push(args[2] as Error); });
    obsLogger.error("failed", {}, outer);
    const safe = seen[0]!;
    expect(safe.message).toBe("outer Bearer [redacted]");
    expect(safe.stack).toContain("redact-log-text.test.ts");
    expect((safe.cause as Error).message).toBe("inner [redacted]");
    expect((safe.cause as Error).stack).toContain("redact-log-text.test.ts");
    expect((safe.cause as Error).cause).toBeUndefined();
    expect(clean(`${safe.stack}${(safe.cause as Error).stack}`)).toBe(true);
    expect(outer.message).toContain(S);
  });
});

describe("a line that the file logger writes about itself", () => {
  it("has the rule too", () => {
    const out: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
    new FileLogger({ path: `/dev/null/sk-${S}`, filename: "t.log", rotateSizeBytes: 0, rotateBackupLimit: 0 });
    expect(out.join("")).toContain("[file-logger]");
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
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) redactLogText(KEPT);
    process.stdout.write(`rule-speed normal_us=${((performance.now() - t0)).toFixed(1)} long_ms=${times.map((t) => t.toFixed(1)).join("/")}\n`);
    expect(Math.max(...times)).toBeLessThan(500);
  });
});
