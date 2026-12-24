import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { SKILL_USER_KEY_ACTIONS } from '../../src/panel/api/skill-actions.js';
import { registerSkillProxyRoutes } from '../../src/panel/http/routes/skill/proxy.js';

function proxyApp(invoke: ReturnType<typeof vi.fn>, skillMaxBodyBytes = 1024 * 1024) {
  const api = new Hono();
  const deps = {
    config: { skillMaxBodyBytes },
    instanceRegistry: {
      resolve: () => ({
        instance_id: 'default',
        gateway_endpoint: 'http://core.test',
        api_key: 'gateway-key',
      }),
    },
    skillKernel: { invoke },
    // Core accepts the key of each request here; the sign-in check has its own tests.
    metaKernel: { invoke: async () => ({ code: 0, message: 'ok', data: { valid: true, user: { user_id: 'u' } } }) },
  } as unknown as PanelDeps;
  registerSkillProxyRoutes(api, deps);
  return api;
}

async function post(api: Hono, action: string, body: Record<string, unknown>, userKey = 'header-key') {
  return api.request(`/skill/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tdai-service-id': 'default',
      'x-tdai-user-key': userKey,
    },
    body: JSON.stringify(body),
  });
}

// These look the stored skill up first; `skill-access.test.ts` covers their key.
const ONE_SKILL_ACTIONS = ['get', 'versions', 'versions/diff', 'files/read', 'rollback'];

describe('local inventory proxy user key', () => {
  it.each(SKILL_USER_KEY_ACTIONS.filter((a) => !ONE_SKILL_ACTIONS.includes(a)))(
    'binds %s user_key to the authenticated header',
    async (action) => {
      const invoke = vi.fn(async () => ({ code: 0, message: 'ok', request_id: 'r', data: { items: [] } }));
      const api = proxyApp(invoke);
      const res = await post(api, action, { user_key: 'spoofed-key', machine_id: 'machine-a' }, 'header-key');
      expect(res.status).toBe(200);
      expect(invoke).toHaveBeenCalledTimes(1);
      const [calledAction, body] = invoke.mock.calls[0] as [string, { user_key?: string; machine_id?: string }];
      expect(calledAction).toBe(action);
      expect(body.user_key).toBe('header-key');
      expect(body.user_key).not.toBe('spoofed-key');
      expect(body.machine_id).toBe('machine-a');
    },
  );

  it('supplies user_key when the web body omits it', async () => {
    const invoke = vi.fn(async () => ({ code: 0, message: 'ok', request_id: 'r', data: { items: [] } }));
    const api = proxyApp(invoke);
    const res = await post(api, 'local-inventory/list', {});
    expect(res.status).toBe(200);
    const body = invoke.mock.calls[0]![1] as { user_key?: string };
    expect(body.user_key).toBe('header-key');
  });
});

describe('skill proxy body limit', () => {
  const headers = { 'content-type': 'application/json', 'x-tdai-service-id': 'default', 'x-tdai-user-key': 'header-key' };

  it('answers 413 and does not call Core when a chunked body passes the limit, without reading the rest or cancelling the stream', async () => {
    const invoke = vi.fn();
    const api = proxyApp(invoke, 64);
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(40)));
        if (pulled > 1000) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await api.request('/skill/team-catalog/request/submit', {
      method: 'POST',
      headers,
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(res.headers.get('connection')).toBe('close');
    expect(((await res.json()) as { message: string }).message).toContain('BODY_TOO_LARGE');
    expect(invoke).not.toHaveBeenCalled();
    expect(pulled).toBeLessThan(10);
    expect(cancelled).toBe(false);
  });

  it('answers 413 for an oversize declared length and forwards a body at the limit', async () => {
    const invoke = vi.fn(async () => ({ code: 0, message: 'ok', request_id: 'r', data: {} }));
    const api = proxyApp(invoke, 64);
    const big = await api.request('/skill/team-catalog/upsert', {
      method: 'POST', headers, body: JSON.stringify({ pad: 'x'.repeat(100) }),
    });
    expect(big.status).toBe(413);
    const exact = JSON.stringify({ pad: 'x'.repeat(64 - '{"pad":""}'.length) });
    expect(exact.length).toBe(64);
    const ok = await api.request('/skill/team-catalog/upsert', { method: 'POST', headers, body: exact });
    expect(ok.status).toBe(200);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
