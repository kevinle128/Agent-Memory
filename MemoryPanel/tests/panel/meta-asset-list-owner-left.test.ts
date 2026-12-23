import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerMetaProxyRoutes } from '../../src/panel/http/routes/meta/proxy.js';

// The web pages ask Core for the assets of absent owners through the meta proxy. A memory row names a memory and no
// more, so the Panel adds nothing to it.
describe('meta/asset/list with owner_left', () => {
  it('sends the filter to Core and gives its rows as they are', async () => {
    const row = { asset_id: 'chat_memory-t-a', team_id: 't', asset_type: 'chat_memory', name: 'Memory of a', owner_user_id: 'usr-left' };
    const data = { items: [row], total: 1, limit: 100, offset: 0 };
    const invoke = vi.fn(async () => ({ code: 0, message: 'ok', request_id: 'req', data }));
    const app = new Hono();
    registerMetaProxyRoutes(app, {
      config: { auth: { sessionCookieName: 'sid' } },
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      instanceRegistry: { resolve: () => ({ instance_id: 'inst', gateway_endpoint: 'http://core', api_key: 'k' }) },
      auth: { resolveSession: () => null },
      metaKernel: { invoke },
      userIdResolver: { warm: vi.fn() },
    } as unknown as PanelDeps);
    const body = { team_id: 't', asset_type: 'chat_memory', owner_left: true, limit: 100, offset: 0 };

    const res = await app.request('/meta/asset/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tdai-service-id': 'inst', 'x-tdai-user-key': 'key-1' },
      body: JSON.stringify(body),
    });

    expect(invoke).toHaveBeenCalledWith('asset/list', body, expect.objectContaining({ userKey: 'key-1' }));
    expect(((await res.json()) as { data: unknown }).data).toEqual(data);
  });
});
