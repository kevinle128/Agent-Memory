/**
 * The memory, wiki and code pages when answers come late: only the latest request of the shown team and tab writes,
 * and a confirmed action works on the row of its dialog. The real hooks run on a small hook host, as in
 * useResizable.test.ts; each answer comes when the test says so.
 */
import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Dependencies = readonly unknown[];
type Slot = { value?: any; set?: (value: any) => void; dependencies?: Dependencies; cleanup?: () => void };

const host = { current: undefined as Host<any> | undefined };

const changed = (a: Dependencies | undefined, b: Dependencies) =>
  a === undefined || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));

class Host<T> {
  private slots: Slot[] = [];
  private cursor = 0;
  private effects: (() => void)[] = [];
  private rendering = false;
  private dirty = false;
  result!: T;

  constructor(private readonly hook: () => T) {
    this.render();
  }

  private slot(): Slot {
    return (this.slots[this.cursor++] ??= {});
  }

  useState(initial: any) {
    const slot = this.slot();
    if (!slot.set) {
      slot.value = typeof initial === 'function' ? initial() : initial;
      slot.set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        this.render();
      };
    }
    return [slot.value, slot.set];
  }

  useRef(initial: unknown) {
    return (this.slot().value ??= { current: initial });
  }

  useMemo(create: () => unknown, dependencies: Dependencies) {
    const slot = this.slot();
    if (changed(slot.dependencies, dependencies)) {
      slot.value = create();
      slot.dependencies = dependencies;
    }
    return slot.value;
  }

  useEffect(setup: () => void | (() => void), dependencies: Dependencies) {
    const slot = this.slot();
    if (!changed(slot.dependencies, dependencies)) return;
    slot.dependencies = dependencies;
    this.effects.push(() => {
      slot.cleanup?.();
      slot.cleanup = setup() || undefined;
    });
  }

  render() {
    if (this.rendering) {
      this.dirty = true;
      return;
    }
    this.rendering = true;
    do {
      this.dirty = false;
      this.cursor = 0;
      host.current = this;
      this.result = this.hook();
    } while (this.dirty);
    this.rendering = false;
    this.effects.splice(0).forEach((effect) => effect());
  }
}

type Waiting = { resolve: (value: any) => void; reject: (error: unknown) => void };

/** The requests that wait for an answer, and what was asked so far. */
const waiting = new Map<string, Waiting[]>();
const asked: string[] = [];
function held(request: string): Promise<any> {
  asked.push(request);
  return new Promise((resolve, reject) => {
    waiting.set(request, [...(waiting.get(request) ?? []), { resolve, reject }]);
  });
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function answer(request: string, value: unknown) {
  const next = waiting.get(request)?.shift();
  if (!next) throw new Error(`nothing waits for ${request}`);
  next.resolve(value);
  await settle();
}
async function fail(request: string) {
  waiting.get(request)!.shift()!.reject(new Error('no answer'));
  await settle();
}

const teams: Record<string, { activeTeamId: string; activeTeam: { team_id: string; name: string } }> = {
  'team-a': { activeTeamId: 'team-a', activeTeam: { team_id: 'team-a', name: 'A' } },
  'team-b': { activeTeamId: 'team-b', activeTeam: { team_id: 'team-b', name: 'B' } },
};
let shownTeam = 'team-a';
const AGENTS = { agents: [] as never[] };
const deletes: string[] = [];
const updates: Array<[string, unknown]> = [];

const fromWeb = createRequire(new URL('../web/package.json', import.meta.url));
vi.doMock(fromWeb.resolve('react'), () => ({
  useState: (initial: unknown) => host.current!.useState(initial),
  useRef: (initial: unknown) => host.current!.useRef(initial),
  useMemo: (create: () => unknown, dependencies: Dependencies) => host.current!.useMemo(create, dependencies),
  useCallback: (callback: unknown, dependencies: Dependencies) => host.current!.useMemo(() => callback, dependencies),
  useEffect: (setup: () => void | (() => void), dependencies: Dependencies) => host.current!.useEffect(setup, dependencies),
}));
const translation = { t: (key: string) => key };
vi.doMock('../web/node_modules/react-i18next', () => ({ useTranslation: () => translation }));
vi.doMock('@/i18n', () => ({ default: translation }));
vi.doMock('@/services', () => ({ useTeams: () => teams[shownTeam], useAgents: () => AGENTS }));
vi.doMock('@/components/LoginGate', () => ({ readAuth: () => ({ user_id: 'usr-me' }) }));
const notify = { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() };
vi.doMock('@/lib/tea-bridge', () => ({
  tea: { notify, confirm: () => held('confirm') },
  confirmThenRun: async (_options: unknown, action: () => Promise<void>) => {
    if (await held('confirm')) await action();
  },
}));
vi.doMock('@/lib/teamApi', () => ({
  ApiError: class extends Error {},
  assetsApi: {
    ownerLeft: (team: string) => held(`ownerLeft ${team}`),
    delete: async (id: string) => void deletes.push(id),
    update: async (id: string, patch: unknown) => void updates.push([id, patch]),
  },
  chatMemoryApi: {
    teamAssets: (team: string) => held(`list ${team}`),
    import: () => held('import'),
  },
}));
vi.doMock('@/lib/api/knowledge-api', () => ({
  wikiProgressPercent: () => 0,
  wikiStageLabel: () => '',
  knowledgeApi: {
    wiki: {
      teamAssets: (team: string) => held(`list ${team}`),
      get: (id: string) => held(`detail ${id}`),
      delete: async (id: string) => void deletes.push(id),
    },
    code: {
      teamAssets: (team: string) => held(`list ${team}`),
      get: (id: string) => held(`detail ${id}`),
      delete: async (id: string) => void deletes.push(id),
      sync: () => held('sync'),
    },
  },
}));

const { useChatMemory } = await import('../web/src/pages/ChatMemoryPage/hooks/useChatMemory');
const { useWikiSources } = await import('../web/src/pages/WikiPage/hooks/useWikiSources');
const { useCodeSources } = await import('../web/src/pages/CodePage/hooks/useCodeSources');

const record = (id: string) => ({ asset_id: id, name: id, owner_user_id: 'usr-left' });
const groupIds = (items: Array<{ id: string }>) => items.map((i) => i.id);
/** Rows of Core: with the display name of the old owner, and without it, as for a user who has none. */
const NAMED_AND_NOT = [{ ...record('named'), owner_display_name: 'Oanh Nguyen' }, record('nameless')];
const OWNER_NAMES = [['named', 'Oanh Nguyen'], ['nameless', undefined]];
const ownerNames = (items: Array<{ id: string; ownerName?: string }>) => items.map((i) => [i.id, i.ownerName]);

beforeEach(() => {
  shownTeam = 'team-a';
  waiting.clear();
  asked.length = 0;
  deletes.length = 0;
  updates.length = 0;
});

describe('the memory page', () => {
  async function open() {
    const page = new Host(() => useChatMemory());
    page.result.setScopeTab('team');
    await settle();
    return page;
  }
  const show = async (page: Host<unknown>, team: string) => {
    shownTeam = team;
    page.render();
    await settle();
  };
  const load = async (team: string, rows: string[], listed: string[] = []) => {
    await answer(`list ${team}`, { items: listed.map((id) => ({ id, title: id, layer_counts: {} })) });
    await answer(`ownerLeft ${team}`, rows.map(record));
  };

  it('keeps the answer of the earlier team out when it comes last', async () => {
    const page = await open();
    await answer('list team-a', { items: [] });
    await show(page, 'team-b');
    await load('team-b', ['memory-b']);
    await answer('ownerLeft team-a', [record('memory-a')]);
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['memory-b']);
  });

  it('shows no row of the earlier team while the shown team loads', async () => {
    const page = await open();
    await load('team-a', ['memory-a']);
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['memory-a']);
    await show(page, 'team-b');
    expect(groupIds(page.result.ownerLeftItems)).toEqual([]);
  });

  it('holds the group until the team list of the shown team is there', async () => {
    const page = await open();
    await load('team-a', []);
    await show(page, 'team-b');
    await answer('ownerLeft team-b', [record('shared-b'), record('private-b')]);
    expect(groupIds(page.result.ownerLeftItems)).toEqual([]);
    await answer('list team-b', { items: [{ id: 'shared-b', title: 'shared-b', layer_counts: {} }] });
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['private-b']);
  });

  it('gives the group the display name of each old owner that Core names', async () => {
    const page = await open();
    await answer('list team-a', { items: [] });
    await answer('ownerLeft team-a', NAMED_AND_NOT);
    expect(ownerNames(page.result.ownerLeftItems)).toEqual(OWNER_NAMES);
  });

  it('deletes the row of the dialog after a change of the team', async () => {
    const page = await open();
    await load('team-a', ['memory-a']);
    void page.result.handleDeleteOwnerLeft('memory-a', 'memory-a');
    await show(page, 'team-b');
    await load('team-b', ['memory-b']);
    await answer('confirm', true);
    expect(deletes).toEqual(['memory-a']);
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['memory-b']);
  });

  it('does not read the earlier team again after a slow action', async () => {
    const page = await open();
    await load('team-a', []);
    void page.result.handleImport({ agent_id: 'agent-a', messages: [] });
    await show(page, 'team-b');
    await load('team-b', [], ['memory-b']);
    await answer('import', {});
    expect(asked.filter((request) => request === 'list team-a')).toHaveLength(1);
    expect(page.result.blocks.map((b) => b.id)).toEqual(['memory-b']);
  });
});

const wikiDetail = (id: string) => ({ wiki_id: id, name: id, status: 'ready' });
const codeDetail = (id: string) => ({ code_graph_id: id, team_id: id.endsWith('-a') ? 'team-a' : 'team-b', repo_name: id, repo_url: '', branch: 'main', status: 'ready' });

describe.each([
  { kind: 'wiki', use: useWikiSources, idOf: (s: any) => s.wiki_id as string, detail: wikiDetail, remove: (r: any, id: string) => r.handleDelete(id, id) },
  { kind: 'code', use: useCodeSources, idOf: (s: any) => s.code_graph_id as string, detail: codeDetail, remove: (r: any, id: string) => r.handleDelete(id) },
])('the $kind page', ({ use, idOf, detail, remove }) => {
  type Store = any;
  async function open() {
    const page = new Host<Store>(use as () => Store);
    await settle();
    page.result.setScopeTab('team');
    await settle();
    // The first request was for the tab that the page opens with.
    waiting.clear();
    asked.length = 0;
    page.result.fetchSources();
    await settle();
    return page;
  }
  const show = async (page: Host<Store>, team: string) => {
    shownTeam = team;
    page.render();
    await settle();
  };
  const load = async (team: string, listed: string[], rows: string[]) => {
    await answer(`list ${team}`, listed.map(detail));
    await answer(`ownerLeft ${team}`, rows.map(record));
    for (const id of rows) await answer(`detail ${id}`, detail(id));
  };
  const listed = (page: Host<Store>) => page.result.scopeSources.map(idOf);

  it('keeps the answer of the earlier team out when it comes last', async () => {
    const page = await open();
    await answer('list team-a', [detail('item-a')]);
    await show(page, 'team-b');
    await load('team-b', ['item-b'], ['private-b']);
    await answer('ownerLeft team-a', [record('private-a')]);
    if (waiting.get('detail private-a')?.length) await answer('detail private-a', detail('private-a'));
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['private-b']);
    expect(listed(page)).toEqual(['item-b']);
  });

  it('keeps a late detail of an item of the earlier team out', async () => {
    const page = await open();
    await answer('list team-a', [detail('item-a')]);
    await answer('ownerLeft team-a', [record('private-a')]);
    await show(page, 'team-b');
    await load('team-b', ['item-b'], ['private-b']);
    await answer('detail private-a', detail('private-a'));
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['private-b']);
    expect(listed(page)).toEqual(['item-b']);
  });

  it('shows no private row of the earlier team while the shown team loads', async () => {
    const page = await open();
    await load('team-a', ['item-a'], ['private-a']);
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['private-a']);
    await show(page, 'team-b');
    expect(groupIds(page.result.ownerLeftItems)).toEqual([]);
    expect(listed(page)).not.toContain('private-a');
  });

  it('shows no private row of the earlier team when the list of the shown team fails', async () => {
    const page = await open();
    await load('team-a', ['item-a'], ['private-a']);
    await show(page, 'team-b');
    await fail('list team-b');
    await answer('ownerLeft team-b', []);
    expect(groupIds(page.result.ownerLeftItems)).toEqual([]);
    expect(listed(page)).toEqual([]);
  });

  it('gives the group the display name of each old owner that Core names', async () => {
    const page = await open();
    await answer('list team-a', []);
    await answer('ownerLeft team-a', NAMED_AND_NOT);
    for (const { asset_id } of NAMED_AND_NOT) await answer(`detail ${asset_id}`, detail(asset_id));
    expect(ownerNames(page.result.ownerLeftItems)).toEqual(OWNER_NAMES);
  });

  it('shares and deletes the row of the dialog after a change of the team, and leaves the shown team as it is', async () => {
    const page = await open();
    await load('team-a', ['item-a'], ['private-a']);
    void page.result.handleShare('private-a', 'private-a');
    void remove(page.result, 'private-a');
    await show(page, 'team-b');
    await load('team-b', ['item-b'], ['private-b']);
    await answer('confirm', true);
    await answer('confirm', true);
    expect(updates).toEqual([['private-a', { visibility: 'team' }]]);
    expect(deletes).toEqual(['private-a']);
    expect(asked.filter((request) => request === 'list team-a')).toHaveLength(1);
    expect(groupIds(page.result.ownerLeftItems)).toEqual(['private-b']);
    expect(listed(page)).toEqual(['item-b']);
  });
});

describe('a slow sync of a code graph of the earlier team', () => {
  it('does not add the graph to the list of the shown team', async () => {
    const page = new Host(() => useCodeSources());
    await settle();
    page.result.setScopeTab('team');
    await settle();
    waiting.clear();
    void page.result.fetchSources();
    await answer('list team-a', [codeDetail('item-a')]);
    await answer('ownerLeft team-a', []);
    void page.result.handleSync('item-a');
    shownTeam = 'team-b';
    page.render();
    await settle();
    await answer('list team-b', [codeDetail('item-b')]);
    await answer('ownerLeft team-b', []);
    await answer('sync', {});
    expect(page.result.scopeSources.map((s) => s.code_graph_id)).toEqual(['item-b']);
  });
});
