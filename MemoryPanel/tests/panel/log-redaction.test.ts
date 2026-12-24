/** Panel logs and telemetry rows hold no key, password or token, and no part of one. */
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiCallTelemetryMiddleware } from '../../src/panel/http/middleware/api-call-telemetry-middleware.js';
import { createPanelApiCallTelemetry, type ApiCallLogRow } from '../../src/panel/infra/api-call-telemetry.js';
import { redactLogText } from '../../src/panel/infra/redact-log-text.js';
import type { Logger } from '../../src/panel/infra/logger.js';
import type { PanelUserIdResolver } from '../../src/panel/infra/user-id-resolver.js';
import { FetchKernelHttpAdapter } from '../../src/panel/kernel/adapters/fetch-kernel-http-adapter.js';
import { FetchMetaKernelAdapter } from '../../src/panel/kernel/adapters/fetch-meta-kernel-adapter.js';
import { executeMetaFetch } from '../../src/panel/kernel/transport-fetch.js';

// The characters do not occur in ids, times or fixed log text.
const LONG = 'Qv7zWm2Xk9RbJf4HqY8nVg3Tc6Lp';
const SHORT = 'Qv7zWm2X';
const TINY = '~^|';

const SECRET_FIELDS = [
  'password',
  'initial_password',
  'default_user_key',
  'default_key_value',
  'user_key',
  'key_value',
  'key_prefix',
  'api_key_masked',
  'granted_by_key',
  'owner_user_key',
  'creator_user_key',
  'authorization',
  'api_key',
  'token',
  'access_token',
  'refresh_token',
  'secret',
  'bearer',
  'credential',
];

/** No part of 4 or more characters of the value is in the text (the whole value when it is shorter). */
function expectAbsent(text: string, value: string): void {
  if (value.length < 4) {
    expect(text).not.toContain(value);
    return;
  }
  for (let i = 0; i + 4 <= value.length; i++) expect(text).not.toContain(value.slice(i, i + 4));
}

function recordingLogger(lines: string[]): Logger {
  const log = (msg: string, fields?: Record<string, unknown>) => {
    lines.push(`${msg} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { debug: log, info: log, warn: log, error: log, child: () => logger };
  return logger;
}

afterEach(() => vi.unstubAllGlobals());

describe('kernel request and response logs', () => {
  async function logged(mode: 'data' | 'envelope', payload: Record<string, unknown>): Promise<string> {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 0, data: payload }))));
    const lines: string[] = [];
    await executeMetaFetch(
      { endpoint: 'http://core.test', serviceId: 'default', logger: recordingLogger(lines), requestId: 'req-1' },
      '/v3/meta/x',
      payload,
      mode,
    );
    expect(lines.filter((l) => l.includes('api.remote.request'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('api.remote.response'))).toHaveLength(1);
    return lines.join('\n');
  }

  it.each(SECRET_FIELDS)('writes [redacted] for %s, at each length and depth', async (field) => {
    for (const value of [LONG, SHORT, TINY]) {
      for (const mode of ['data', 'envelope'] as const) {
        const text = await logged(mode, { [field]: value, list: [{ inner: { [field]: value } }] });
        expectAbsent(text, value);
        expect(text).toContain('[redacted]');
      }
    }
    const empty = await logged('data', { [field]: '' });
    expect(empty).toContain(`\\"${field}\\":\\"[redacted]\\"`);
  });

  it('writes [redacted] for a JSON text field and keeps fields that are no secret', async () => {
    const text = await logged('data', {
      metadata_json: `{"token":"${LONG}"}`,
      items: [{ raw_profile_json: `{"password":"${SHORT}"}` }],
      user_id: 'usr-kept',
      total_tokens: 42,
    });
    expectAbsent(text, LONG);
    expectAbsent(text, SHORT);
    expect(text).toContain('usr-kept');
    expect(text).toContain('total_tokens\\":42');
  });
});

describe('other spellings and secrets inside a text', () => {
  const KEPT = `chat_memory-team-1-agent-1234567890abcdef key_1234567890abcdef ${'a1b2c3d4'.repeat(5)} 429 /v3/meta/acl/grant`;
  const TEXT = `Incorrect API key provided: sk-${LONG}. sk-mem-${LONG} Bearer ${LONG} Basic ${SHORT} https://bot:${SHORT}@git.example.com/r.git ${KEPT}`;

  async function failed(respond: () => Promise<Response>): Promise<string> {
    vi.stubGlobal('fetch', vi.fn(respond));
    const lines: string[] = [];
    await executeMetaFetch(
      { endpoint: 'http://core.test', serviceId: 'default', logger: recordingLogger(lines), requestId: 'req-1' },
      '/v3/meta/x',
      {},
      'data',
    ).catch(() => undefined);
    const errors = lines.filter((l) => l.includes('api.remote.error'));
    expect(errors).toHaveLength(1);
    return errors[0]!;
  }

  function expectClean(text: string): void {
    expectAbsent(text, LONG);
    expectAbsent(text, SHORT);
    expect(text).toContain(KEPT);
  }

  it('removes them from the log of an error answer', async () => {
    const line = await failed(async () => new Response(JSON.stringify({ code: 502, message: TEXT })));
    expectClean(line);
    expect(line).toContain('"envelopeCode":502');
  });

  it('removes them from the log of a network error', async () => {
    expectClean(await failed(async () => { throw new Error(TEXT); }));
  });

  it.each(['apiKey', 'api-key', 'userKey', 'defaultKeyValue', 'refreshToken', 'metadataJson', 'url'])(
    'removes a secret under %s from a body',
    async (name) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 0, data: {} }))));
      const lines: string[] = [];
      const value = name === 'url' ? `https://bot:${SHORT}@git.example.com/r.git` : SHORT;
      await executeMetaFetch(
        { endpoint: 'http://core.test', serviceId: 'default', logger: recordingLogger(lines) },
        '/v3/meta/x',
        { list: [{ inner: { [name]: value } }], key_id: 'key-1', total_tokens: 7 },
        'data',
      );
      expectAbsent(lines.join('\n'), SHORT);
      expect(lines.join('\n')).toContain('key-1');
      expect(lines.join('\n')).toContain('total_tokens\\":7');
    },
  );
});

describe('subscription sign-in', () => {
  it.each(['oauth-start', 'oauth-complete'])('logs no body of %s', async (step) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      code: 0,
      data: { state: LONG, authorize_url: `https://auth.example.com/authorize?state=${LONG}` },
    }))));
    const lines: string[] = [];
    const kernel = new FetchMetaKernelAdapter(new FetchKernelHttpAdapter(recordingLogger(lines)), 1000);
    const env = await kernel.invoke(
      `subscription-pool/account/${step}`,
      { team_id: 'team-1', state: LONG, code: SHORT },
      { instanceId: 'default', gatewayEndpoint: 'http://core.test', gatewayApiKey: 'gk', userKey: 'uk', reqId: 'req-1' },
    );
    expect(env.data).toMatchObject({ state: LONG });
    expectAbsent(lines.join('\n'), LONG);
    expectAbsent(lines.join('\n'), SHORT);
  });
});

describe('api call telemetry row', () => {
  it('has an empty user_key and keeps the user id', async () => {
    const rows: ApiCallLogRow[] = [];
    const get = vi.fn(() => 'usr-1');
    const app = new Hono();
    app.use('*', apiCallTelemetryMiddleware(
      { record: (row: ApiCallLogRow) => rows.push(row) } as never,
      { get } as unknown as PanelUserIdResolver,
    ));
    app.get('/x', (c) => {
      c.set('panelMeta' as never, { instanceId: 'default', userKey: LONG } as never);
      return c.text('ok');
    });
    await app.request('/x');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_key: '', user_id: 'usr-1' });
    expect(get).toHaveBeenCalledWith(LONG, expect.anything());
    expectAbsent(JSON.stringify(rows), LONG);
  });
});

describe('user id backfill of old rows', () => {
  const rows = [
    { instance_id: 'gone', user_key: LONG },
    { instance_id: 'live', user_key: SHORT },
    { instance_id: 'live', user_key: '' },
  ];

  it('logs no key when it skips a row or the update fails, and skips an empty key', async () => {
    const lines: string[] = [];
    const queries: string[] = [];
    // A SELECT is sent in the body, a statement that changes data in the URL.
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      const sql = url.searchParams.get('query') ?? String(init.body ?? '');
      queries.push(sql);
      if (sql.startsWith('SELECT instance_id, user_key')) {
        return new Response(rows.map((r) => JSON.stringify(r)).join('\n'));
      }
      // ClickHouse repeats the statement in its error text.
      if (sql.includes('UPDATE user_id')) return new Response(`Code: 1. ${sql}`, { status: 500 });
      return new Response('');
    }) as unknown as typeof fetch;
    const telemetry = createPanelApiCallTelemetry(
      { enabled: true, url: 'http://ch.test', database: 'db', table: 't', flushIntervalMs: 60_000, flushThreshold: 100, requestTimeoutMs: 1000, ttlDays: 0 } as never,
      recordingLogger(lines),
      (instanceId) => (instanceId === 'live' ? { instanceId } as never : null),
      fetchImpl,
    );
    const resolver = { get: vi.fn(() => 'usr-1') } as unknown as PanelUserIdResolver;
    await telemetry.initialize();
    await telemetry.runBackfillIfNeeded(resolver);
    await telemetry.shutdown();

    const text = lines.join('\n');
    expect(text).toContain('backfill skip');
    expect(text).toContain('backfill mutation failed');
    expectAbsent(text, LONG);
    expectAbsent(text, SHORT);
    expect(queries.filter((q) => q.includes('UPDATE user_id'))).toHaveLength(1);
  });
});

describe.each(['ftp', 'sftp', 'ftps'])('the login of a %s address', (scheme) => {
  it('is removed from a log text', () => {
    expect(redactLogText(`fetch failed: ${scheme}://bot:${SHORT}@files.example.com/r`)).toBe(`fetch failed: ${scheme}://files.example.com/r`);
  });
});
