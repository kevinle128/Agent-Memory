import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { registerKnowledgeCallbackRoutes } from '../../src/panel/http/routes/knowledge/callback-routes.js';
import { createPanelFixture, type PanelFixture } from '../extensions/support/panel-fixture.js';

const TOKEN = 'ks-shared-secret-not-real';

let fixture: PanelFixture | undefined;
afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
  vi.unstubAllEnvs();
});

async function setup(token: string) {
  fixture = await createPanelFixture({ KNOWLEDGE_AUTH_TOKEN: token });
  const { deps } = fixture;
  const postEnvelope = vi.fn(async () => ({ code: 0, message: 'ok', request_id: '', data: null }));
  deps.kernelHttp = { postEnvelope } as unknown as typeof deps.kernelHttp;
  deps.knowledgeClientFactory = (() => ({
    wikiGet: async () => ({
      wiki_id: 'wiki-1', service_url: 'http://ks/v3', name: 'W', team_id: 't1', owner_user_id: 'u1',
    }),
  })) as unknown as typeof deps.knowledgeClientFactory;
  const api = new Hono();
  registerKnowledgeCallbackRoutes(api, deps);
  const post = (headers: Record<string, string>) =>
    api.request('/knowledge/status-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        knowledge_id: 'wiki-1', service_id: 'default', type: 'wiki', status: 'ready', summary: 'injected text',
      }),
    });
  return { post, postEnvelope };
}

describe('POST /knowledge/status-callback', () => {
  it('writes the knowledge entity when the service key is right', async () => {
    const { post, postEnvelope } = await setup(TOKEN);
    const res = await post({ authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    expect(postEnvelope).toHaveBeenCalledWith('/v3/knowledge/create', expect.objectContaining({ summary: 'injected text' }), expect.anything());
  });

  it('refuses a callback with no key and writes nothing', async () => {
    const { post, postEnvelope } = await setup(TOKEN);
    const res = await post({});
    expect(res.status).toBe(401);
    expect(postEnvelope).not.toHaveBeenCalled();
  });

  it('refuses a wrong key, a key of another length and a non-Bearer scheme', async () => {
    const { post, postEnvelope } = await setup(TOKEN);
    for (const authorization of ['Bearer wrong-secret-not-real!!!!', 'Bearer x', `Basic ${TOKEN}`]) {
      expect((await post({ authorization })).status).toBe(401);
    }
    expect(postEnvelope).not.toHaveBeenCalled();
  });

  it('refuses every callback when the Panel has no key set', async () => {
    const { post, postEnvelope } = await setup('');
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: 'Bearer ' })).status).toBe(401);
    expect(postEnvelope).not.toHaveBeenCalled();
  });
});
