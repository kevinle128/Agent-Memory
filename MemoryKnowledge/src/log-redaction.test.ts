/** Logs and telemetry hold no login part of a repository address and no user key. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeToolCallBody } from "./clickhouse-telemetry.js";
import { createLogger } from "./logger.js";
import { redactLogText } from "./redact-log-text.js";
import { callbackTMC } from "./callback.js";

const PASSWORD = "Qv7zWm2Xk9Rb";
const SHORT = "Qv7z";

describe("log lines", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [`https://bot:${PASSWORD}@git.example.com/group/repo.git`],
    [`https://${PASSWORD}@git.example.com/group/repo.git`],
    [`https://${SHORT}@git.example.com/group/repo.git`],
    [`http://bot:a@${PASSWORD}@git.example.com/group/repo.git`],
  ])("keep the address and drop the login of %s", (address) => {
    const log = createLogger("t");
    log.info(`sync cg-1 (${address}@main)`);
    log.warn("failed", { error: `fatal: unable to access '${address}/': 403` });
    log.error(`invalid repo URL: ${address}`);
    log.debug("row", { repo_url: address });
    expect(out).toHaveLength(4);
    for (const line of out) {
      expect(line).toContain("://git.example.com/group/repo.git");
      expect(line).not.toContain("Qv7z");
    }
  });

  it("keeps an SSH address and text with an @ that is no login", () => {
    const log = createLogger("t");
    log.info("sync git@git.example.com:group/repo.git ssh://git@git.example.com/r.git https://git.example.com/a@b by a@example.com");
    expect(out[0]).toContain("git@git.example.com:group/repo.git ssh://git@git.example.com/r.git https://git.example.com/a@b by a@example.com");
  });
});

describe("tool call telemetry", () => {
  it.each(["user_key", "userKey", "key_value"])("hides %s", (field) => {
    const { body } = sanitizeToolCallBody(JSON.stringify({ tool_name: "t", args: { [field]: PASSWORD, key_id: "key-1" } }));
    expect(body).not.toContain(PASSWORD);
    expect(body).toContain("[REDACTED]");
    expect(body).toContain("key-1");
  });
});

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

describe("each form of the rule", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(" ")); });
    }
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(FORMS)("removes a secret: %s", (_form, text) => {
    createLogger("t").error(text, { error: text });
    expect(out).toHaveLength(1);
    expect(clean(out[0]!)).toBe(true);
  });
  it("keeps a line with no secret, and does not throw for a circular value", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    createLogger("t").info(KEPT);
    createLogger("t").info("still written", circular);
    expect(out[0]).toContain(KEPT);
    expect(out[1]).toContain("still written");
  });
  it("leaves no start of a key in the cut answer of a callback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`${"x".repeat(491)} sk-${S} tail`, { status: 500 })));
    await callbackTMC({ knowledge_id: "k-1", type: "wiki", status: "ready" } as never, { tmcCallbackUrl: "http://panel.test" } as never);
    expect(out.join(" ")).toContain("TMC callback HTTP 500");
    expect(out.join(" ")).not.toContain(S.slice(0, 4));
  }, 20_000);
  it("covers the answer and the error text of a callback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`bad key sk-${S}`, { status: 500 })));
    await callbackTMC({ knowledge_id: "k-1", type: "wiki", status: "ready" } as never, { tmcCallbackUrl: "http://panel.test" } as never);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error(`Bearer ${S}`); }));
    await callbackTMC({ knowledge_id: "k-1", type: "wiki", status: "ready" } as never, { tmcCallbackUrl: "http://panel.test" } as never);
    expect(out.length).toBeGreaterThan(2);
    expect(clean(out.join(" "))).toBe(true);
    expect(out.join(" ")).toContain("Bearer [redacted]");
  }, 20_000);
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
