import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetaEnvelope } from '../../src/panel/kernel/envelope.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerChatMemoryRoutes } from '../../src/panel/http/routes/chat-memory.js';

// Core answers asset/get with 404 to a caller who may not read the record, for example the owner of the record after
// they left the team. Each memory route that acts for the owner must then act for nobody.

const OWNER_ID = 'usr-owner';
const BLOCK_ID = 'chat_memory-team-1-agt-1';

const routes: Array<[string, Record<string, unknown>]> = [
  ['sessions', { block_id: BLOCK_ID }],
  ['layer', { block_id: BLOCK_ID, layer: 'L2' }],
  ['search', { block_id: BLOCK_ID, query: 'key' }],
  ['clear', { memory_ids: [BLOCK_ID] }],
  ['layer-delete', { block_id: BLOCK_ID, layer: 'L1', ids: ['n1'] }],
  ['layer-update', { block_id: BLOCK_ID, layer: 'L3', content: 'text' }],
];

describe('chat-memory routes on a record that Core does not give to the caller', () => {
  let app: Hono;
  let readable: boolean;
  let dataCalls: string[];

  beforeEach(() => {
    readable = false;
    dataCalls = [];
    const ok = <T>(data: T): MetaEnvelope<T> => ({ code: 0, message: 'ok', request_id: 'req', data });
    const invoke = vi.fn(async (action: string) => {
      if (action === 'auth/verify') return ok({ valid: true, user: { user_id: OWNER_ID } });
      if (action !== 'asset/get') return ok({ items: [], total: 0 });
      if (!readable) return { code: 404, message: 'asset_not_found', request_id: 'req', data: null };
      return ok({ asset_id: BLOCK_ID, team_id: 'team-1', asset_type: 'chat_memory', name: 'mem', owner_user_id: OWNER_ID, visibility: 'private', status: 'active' });
    });
    const postEnvelope = vi.fn(async (path: string) => {
      dataCalls.push(path);
      return ok({});
    });
    const deps = {
      config: { auth: { sessionCookieName: 'sid' } },
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      instanceRegistry: { resolve: () => ({ instance_id: 'inst', gateway_endpoint: 'http://core', api_key: 'k' }) },
      auth: { resolveSession: () => null },
      metaKernel: { invoke },
      kernelHttp: { postEnvelope },
      userIdResolver: { warm: vi.fn() },
    } as unknown as PanelDeps;
    app = new Hono();
    registerChatMemoryRoutes(app, deps);
  });

  async function post(route: string, body: Record<string, unknown>) {
    const res = await app.request(`/chat-memory/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tdai-service-id': 'inst', 'x-tdai-user-key': 'key-1' },
      body: JSON.stringify(body),
    });
    return (await res.json()) as MetaEnvelope<unknown>;
  }

  it.each(routes)('%s answers that the block is not found and reads or writes no content', async (route, body) => {
    const reply = await post(route, body);
    expect(reply.message).toContain('BLOCK_NOT_FOUND');
    expect(dataCalls).toEqual([]);
  });

  it.each(routes)('%s reaches the content when Core gives the record to its owner', async (route, body) => {
    readable = true;
    await post(route, body);
    expect(dataCalls.length).toBeGreaterThan(0);
  });
});
