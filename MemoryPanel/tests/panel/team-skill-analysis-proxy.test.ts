import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpHarness, mcpHeaders, type McpHarness } from '../mcp/support/meta-fixture.js';
import { FetchKernelHttpAdapter } from '../../src/panel/kernel/adapters/fetch-kernel-http-adapter.js';
import { FetchMetaKernelAdapter } from '../../src/panel/kernel/adapters/fetch-meta-kernel-adapter.js';

let h: McpHarness;
let sent: Array<{ path: string; body: unknown }>;
let answer: { code: number; message: string; data: unknown };

beforeEach(async () => {
  h = await createMcpHarness();
  sent = [];
  answer = { code: 0, message: 'ok', data: { mode: 'off' } };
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

describe('the task analysis switch of a team through the meta proxy', () => {
  it.each([
    ['team-skill-analysis/get', { team_id: 'A' }],
    ['team-skill-analysis/save', { team_id: 'A', mode: 'some', user_ids: ['usr-1'], expected_version: 2 }],
  ])('passes %s to Core with its body', async (action, body) => {
    expect((await meta(action, body)).status).toBe(200);
    // The app also asks Core who the caller is; only the proxied call is of interest here.
    expect(sent.filter((s) => s.path !== '/v3/meta/auth/verify')).toEqual([{ path: `/v3/meta/${action}`, body }]);
  });

  it.each([
    [403, 'permission_denied: an admin of the team only'],
    [409, 'WRITE_CONFLICT: version differs'],
    [409, 'SKILL_ANALYSIS_MODEL_MISSING: these models are not configured or are off: jev'],
  ])('passes status %i and the message of Core unchanged', async (code, message) => {
    answer = { code, message, data: null };
    const res = await meta('team-skill-analysis/save', { team_id: 'A', mode: 'all', user_ids: [] });
    expect(res.status).toBe(code);
    expect(res.body).toMatchObject({ code, message });
  });
});
