import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpHarness, mcpHeaders, type McpHarness } from '../mcp/support/meta-fixture.js';
import { FetchKernelHttpAdapter } from '../../src/panel/kernel/adapters/fetch-kernel-http-adapter.js';
import { FetchMetaKernelAdapter } from '../../src/panel/kernel/adapters/fetch-meta-kernel-adapter.js';

const SECRET = 'Qv7zWm2Xk9RbJf4HqY8nVg3Tc6Lp';

let h: McpHarness;
let sent: Array<{ path: string; body: unknown }>;
let answer: { code: number; message: string; data: unknown };

beforeEach(async () => {
  h = await createMcpHarness();
  sent = [];
  answer = { code: 0, message: 'ok', data: { project_name: 'agent-memory' } };
  // The real adapters, so the test sees what they log. Only the network is replaced.
  h.fixture.deps.metaKernel = new FetchMetaKernelAdapter(new FetchKernelHttpAdapter(h.fixture.deps.logger), 1000);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      sent.push({ path: new URL(url).pathname, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ...answer, request_id: 'req' }));
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  h.cleanup();
});

async function meta(action: string, body: Record<string, unknown>) {
  const res = await h.app.request(`http://panel.test/api/v1/meta/${action}`, {
    method: 'POST',
    headers: mcpHeaders('key-ann'),
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { code: number; message: string; data: unknown } };
}

const connection = { team_id: 'A', host: 'http://langfuse.test', public_key: 'pk-lf-1', secret_key: SECRET };

/** No 4 characters in a row of the secret are in the logs. */
function expectSecretNotLogged() {
  const log = JSON.stringify(h.fixture.logs);
  for (let i = 0; i + 4 <= SECRET.length; i++) expect(log).not.toContain(SECRET.slice(i, i + 4));
}

describe('the team Langfuse connection through the meta proxy', () => {
  it.each([
    ['team-langfuse/get', { team_id: 'A' }],
    ['team-langfuse/test', connection],
    ['team-langfuse/save', { ...connection, enabled: true, expected_version: 2 }],
  ])('passes %s to Core with its body', async (action, body) => {
    const res = await meta(action, body);
    expect(res.status).toBe(200);
    // The app also asks Core who the caller is; only the proxied call is of interest here.
    expect(sent.filter((s) => s.path !== '/v3/meta/auth/verify')).toEqual([{ path: `/v3/meta/${action}`, body }]);
  });

  it.each(['team-langfuse/test', 'team-langfuse/save'])('writes the secret key of %s in no log line', async (action) => {
    await meta(action, connection);
    // A refused call is logged, without its body.
    answer = { code: 422, message: 'LANGFUSE_KEYS_REFUSED: the keys were refused', data: null };
    await meta(action, connection);
    expect(JSON.stringify(h.fixture.logs)).toContain('LANGFUSE_KEYS_REFUSED');
    expectSecretNotLogged();
  });

  it.each([
    [400, 'LANGFUSE_ADDRESS_INVALID: not an http address'],
    [409, 'WRITE_CONFLICT: version differs'],
    [422, 'LANGFUSE_KEYS_REFUSED: the keys were refused'],
    [503, 'LANGFUSE_UNREACHABLE: no answer'],
  ])('passes status %i and the message of Core unchanged', async (code, message) => {
    answer = { code, message, data: null };
    const res = await meta('team-langfuse/save', connection);
    expect(res.status).toBe(code);
    expect(res.body).toMatchObject({ code, message });
  });
});
