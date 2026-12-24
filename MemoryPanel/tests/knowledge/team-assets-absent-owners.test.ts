/**
 * The team lists of wikis and code graphs also hold what only the knowledge service lists. When the owner of such an
 * item is no active member of the team, members do not get it. An admin gets it only when the group of absent owners
 * does not hold it. The two routes that give the list of the knowledge service follow the same rule, and have no group.
 */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetaEnvelope } from '../../src/panel/kernel/envelope.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerKnowledgeListRoutes } from '../../src/panel/http/routes/knowledge/list-routes.js';
import { registerKnowledgeWikiRoutes } from '../../src/panel/http/routes/knowledge/wiki-routes.js';
import { registerKnowledgeCodeGraphRoutes } from '../../src/panel/http/routes/knowledge/code-graph-routes.js';
import { KernelFetchError } from '../../src/panel/kernel/transport-fetch.js';

const TEAM = 'team-1';
const ME = 'usr-me';

type Caller = 'member' | 'admin' | 'system_admin';

/** Items of the knowledge service: id and owner. */
const SERVICE_ITEMS: Array<[string, string]> = [
  ['shared-of-left', 'usr-left'],
  ['private-of-left', 'usr-left'],
  ['private-of-removed', 'usr-removed'],
  ['private-of-active', 'usr-active'],
  ['building-of-active', 'usr-active'],
  ['building-of-left', 'usr-left'],
  ['building-of-me', ME],
  ['archived-of-left', 'usr-left'],
  ['without-owner', ''],
];

/** Records that Core gives an admin in the list of absent owners. */
const ABSENT_RECORDS = [
  ['shared-of-left', 'team', 'approved'],
  ['private-of-left', 'private', 'draft'],
  ['private-of-removed', 'private', 'approved'],
  ['archived-of-left', 'private', 'archived'],
] as const;

const EVERYBODY = ['building-of-active', 'building-of-me', 'private-of-active', 'shared-of-left', 'without-owner'];
const ADMIN_ALSO = ['archived-of-left', 'building-of-left'];

describe.each([
  ['wiki', 'llm_wiki'],
  ['code-graph', 'code_graph'],
])('the %s team list and the items of absent owners', (path, assetType) => {
  let app: Hono;
  let caller: Caller;
  let membersFail: boolean;
  /** How one read of Core fails: it answers an error, or it does not answer. */
  let broken: { action: string; how: 'error' | 'no answer' } | null;
  let warn: ReturnType<typeof vi.fn>;
  let actions: string[];
  let serviceCalls: Array<Record<string, unknown> | undefined>;

  beforeEach(() => {
    caller = 'member';
    membersFail = false;
    broken = null;
    warn = vi.fn();
    actions = [];
    serviceCalls = [];
    const ok = <T>(data: T): MetaEnvelope<T> => ({ code: 0, message: 'ok', request_id: 'req', data });
    const page = <T>(items: T[]) => ok({ items, total: items.length });
    const role = () => (caller === 'admin' ? 'admin' : 'member');
    const invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
      actions.push(action);
      // The sign-in check of the route runs before the reads of the list, and one auth/verify of it must work.
      if (action === broken?.action && (action !== 'auth/verify' || actions.filter((a) => a === action).length > 1)) {
        if (broken.how === 'no answer') throw new KernelFetchError(504, `remote metadata timeout at ${action}`);
        return { code: 500, message: 'internal_error', request_id: 'req', data: null };
      }
      if (action === 'auth/verify') return ok({ valid: true, user: { user_id: ME, user_type: caller === 'system_admin' ? 'system_admin' : 'user' } });
      if (action === 'team-member/get') return ok({ user_id: ME, status: 'active', role: role() });
      if (action === 'team-member/list') {
        if (membersFail) return { code: 500, message: 'internal_error', request_id: 'req', data: null };
        return page([
          { user_id: ME, status: 'active', role: role() },
          { user_id: 'usr-active', status: 'active', role: 'member' },
          { user_id: 'usr-removed', status: 'removed', role: 'member' },
        ]);
      }
      if (action === 'asset/list-accessible') {
        return page([{ asset_id: 'shared-of-left', team_id: TEAM, asset_type: assetType, name: 'shared-of-left', owner_user_id: 'usr-left', visibility: 'team', status: 'approved' }]);
      }
      if (action === 'asset/list') {
        expect(body).toMatchObject({ team_id: TEAM, asset_type: assetType, owner_left: true });
        const records = caller === 'member' ? [] : ABSENT_RECORDS;
        return page(records.map(([asset_id, visibility, status]) => ({ asset_id, visibility, status })));
      }
      throw new Error(`unexpected ${action}`);
    });
    // The pages of the knowledge service: 20 items from the start unless the caller says otherwise.
    const list = async (_teamId: string, opts?: { status?: string; limit?: number; offset?: number }) => {
      serviceCalls.push(opts);
      const items = SERVICE_ITEMS.map(([id, owner]) => ({ wiki_id: id, code_graph_id: id, name: id, repo_name: id, team_id: TEAM, owner_user_id: owner, status: 'ready' }));
      const offset = opts?.offset ?? 0;
      return { items: items.slice(offset, offset + (opts?.limit ?? 20)), total: items.length };
    };
    const get = async (id: string) => ({ wiki_id: id, code_graph_id: id, team_id: TEAM, status: 'ready' });
    const deps = {
      config: { auth: { sessionCookieName: 'sid' } },
      logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      instanceRegistry: { resolve: () => ({ instance_id: 'inst', gateway_endpoint: 'http://core', api_key: 'k' }) },
      auth: { resolveSession: () => null },
      metaKernel: { invoke },
      knowledgeClientFactory: () => ({ wikiList: list, codeGraphList: list, wikiGet: get, codeGraphGet: get }),
      userIdResolver: { warm: vi.fn() },
    } as unknown as PanelDeps;
    app = new Hono();
    registerKnowledgeListRoutes(app, deps);
    registerKnowledgeWikiRoutes(app, deps);
    registerKnowledgeCodeGraphRoutes(app, deps);
  });

  async function post<T>(route: string, body: Record<string, unknown>): Promise<MetaEnvelope<T>> {
    const res = await app.request(`/knowledge/${path}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tdai-service-id': 'inst', 'x-tdai-user-key': 'key-1' },
      body: JSON.stringify({ team_id: TEAM, ...body }),
    });
    return (await res.json()) as MetaEnvelope<T>;
  }

  const teamAssets = () => post<{ items: Array<{ knowledge_id: string }> } | null>('team-assets', {});
  const ids = async () => (await teamAssets()).data!.items.map((i) => i.knowledge_id).sort();

  it('gives a member no item of an absent owner without a shared record', async () => {
    expect(await ids()).toEqual(EVERYBODY);
  });

  it.each(['admin', 'system_admin'] as const)('gives a %s the items that the group of absent owners does not hold', async (who) => {
    caller = who;
    expect(await ids()).toEqual([...ADMIN_ALSO, ...EVERYBODY].sort());
  });

  it('asks for the members of the team one time', async () => {
    caller = 'admin';
    await teamAssets();
    expect(actions.filter((a) => a === 'team-member/list')).toHaveLength(1);
  });

  /** The one warning holds the failed read and no name, key or id of an item. */
  const warned = (action: string) => {
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).toContain(action);
    for (const secret of ['key-1', ME, 'usr-', ...SERVICE_ITEMS.map(([id]) => id)]) expect(logged).not.toContain(secret);
  };
  const everyItem = SERVICE_ITEMS.map(([id]) => id).sort();

  describe.each(['error', 'no answer'] as const)('when a read of Core gives %s', (how) => {
    it.each(['member', 'admin', 'system_admin'] as const)('gives a %s the shared items and their own, if the members can not be read', async (who) => {
      caller = who;
      broken = { action: 'team-member/list', how };
      expect(await ids()).toEqual(['building-of-me', 'shared-of-left']);
      warned('team-member/list');
    });

    it.each(['admin', 'system_admin'] as const)('gives a %s every item, if the group of absent owners can not be read', async (who) => {
      caller = who;
      broken = { action: 'asset/list', how };
      expect(await ids()).toEqual(everyItem);
      warned('asset/list');
    });
  });

  it('takes a system admin as no admin, if the sign-in check for it does not answer', async () => {
    caller = 'system_admin';
    broken = { action: 'auth/verify', how: 'no answer' };
    expect(await ids()).toEqual(EVERYBODY);
    warned('auth/verify');
  });

  describe('/list, the list of the knowledge service', () => {
    type Page = { items: Array<Record<string, string>>; total: number };
    const page = async (body: Record<string, unknown> = {}) => (await post<Page>('list', body)).data!;
    const idsOf = (result: Page) => result.items.map((i) => i.wiki_id);

    it('gives a member the items of members, the shared ones and those without an owner', async () => {
      const result = await page();
      expect(idsOf(result).sort()).toEqual(EVERYBODY);
      expect(result.total).toBe(EVERYBODY.length);
      expect(Object.keys(result).sort()).toEqual(['items', 'total']);
    });

    it('cuts the pages of a member after the filter, and sends the status to the service', async () => {
      const all = idsOf(await page());
      const pages = await Promise.all([0, 2, 4].map((offset) => page({ limit: 2, offset, status: 'ready' })));
      expect(pages.flatMap(idsOf)).toEqual(all);
      expect(pages.map((p) => p.total)).toEqual([5, 5, 5]);
      expect(serviceCalls.at(-1)).toMatchObject({ status: 'ready' });
    });

    it.each(['admin', 'system_admin'] as const)('gives a %s every item, with the page of the service', async (who) => {
      caller = who;
      const result = await page({ limit: 3, offset: 1 });
      expect(idsOf(result)).toEqual(SERVICE_ITEMS.slice(1, 4).map(([id]) => id));
      expect(result.total).toBe(SERVICE_ITEMS.length);
    });

    it('answers the error of Core when the members can not be read', async () => {
      membersFail = true;
      const reply = await post('list', {});
      expect(reply.code).toBe(500);
      expect(serviceCalls).toEqual([]);
    });
  });
});
