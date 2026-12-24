/** Each Panel log line loses the secrets that a text can hold. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPanelApiCallTelemetry } from '../../src/panel/infra/api-call-telemetry.js';
import { ConsoleLogger } from '../../src/panel/infra/console-logger.js';
import { redactLogText } from '../../src/panel/infra/redact-log-text.js';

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

afterEach(() => vi.restoreAllMocks());

function write(format: 'json' | 'pretty', msg: string, fields: Record<string, unknown>): string {
  const out: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  new ConsoleLogger({ level: 'info', format }).error(msg, fields);
  vi.restoreAllMocks();
  return out.join('');
}

describe.each(['json', 'pretty'] as const)('%s log line', (format) => {
  it.each(FORMS)('removes a secret: %s', (_form, text) => {
    const line = write(format, text, { error: text, nested: { inner: [text] } });
    expect(line.length).toBeGreaterThan(0);
    expect(clean(line)).toBe(true);
  });
  it('keeps a line with no secret', () => {
    expect(write(format, KEPT, {})).toContain(KEPT);
  });
  it('does not throw for a circular field or a big integer', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(write(format, 'kept message', { circular, n: 1n })).toContain('kept message');
  });
});

describe('a ClickHouse error text that is cut', () => {
  it('leaves no start of a key in the log', async () => {
    const lines: string[] = [];
    const log = (msg: string, fields?: Record<string, unknown>) => { lines.push(`${msg} ${JSON.stringify(fields ?? {})}`); };
    const logger = { debug: log, info: log, warn: log, error: log, child: () => logger };
    const telemetry = createPanelApiCallTelemetry(
      { enabled: true, url: 'http://ch.test', database: 'db', table: 't', flushIntervalMs: 60_000, flushThreshold: 100, requestTimeoutMs: 1000, ttlDays: 0 } as never,
      logger,
      () => null,
      (async () => new Response(`${'x'.repeat(191)} sk-${S} tail`, { status: 500 })) as unknown as typeof fetch,
    );
    await telemetry.initialize();
    await telemetry.shutdown();
    expect(lines.join('\n')).toContain('ClickHouse HTTP 500');
    expect(lines.join('\n')).not.toContain(S.slice(0, 4));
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
