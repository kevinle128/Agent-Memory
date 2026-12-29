import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createListStore, createSessionStore } from '../../web/src/pages/SessionHistoryPage/lib/stores';
import {
  documentViews,
  memoryResults,
  reachedStep,
  usedResults,
} from '../../web/src/pages/SessionHistoryPage/lib/results';
import { decideProposal } from '../../web/src/lib/proposal-decision';
import { enUS } from '../../web/src/i18n/en-US';
import { SKILL_ERROR_KEY } from '../../web/src/lib/skill-scope';
import { zhCN } from '../../web/src/i18n/zh-CN';
import type { SessionItem, SessionListQuery, SessionPage } from '../../web/src/lib/api/session-history';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const item = (session_id: string): SessionItem => ({
  session_id,
  user_id: 'u1',
  agent_id: 'a1',
  first_user_message: `title ${session_id}`,
  first_ts: '2026-11-01T00:00:00.000Z',
  last_ts: '2026-11-01T01:00:00.000Z',
  message_count: 2,
  l1_count: 0,
  has_failed_run: false,
});

const key = (sessionId: string) => ({ userId: 'u1', agentId: 'a1', sessionId });
const detail = (name: string) => ({ memory: { l1_records: [{ id: name, content: name }], l1_runs: [], l2_runs: [], l3_run: null }, proposals: [] });
const page = (name: string) => ({ messages: [{ id: name, role: 'user', content: name }], total: 1 });
const noInjections = { items: [], total: 0, limit: 200, offset: 0 };

function sessionApi() {
  return {
    get: vi.fn(async (_team: string, k: { sessionId: string }) => detail(k.sessionId)),
    messages: vi.fn(async (_team: string, k: { sessionId: string }) => page(k.sessionId)),
    used: vi.fn(async () => noInjections),
    head: vi.fn(async (_team: string, k: { sessionId: string }) => item(k.sessionId)),
    skillLoads: vi.fn(async () => ({ loads: [], recording_since: null, not_recorded: [] })),
  };
}

describe('selected session', () => {
  it('shows session B when session A answers after B was selected', async () => {
    const api = sessionApi();
    const a = { get: deferred<any>(), messages: deferred<any>(), used: deferred<any>(), head: deferred<any>() };
    api.get.mockReturnValueOnce(a.get.promise);
    api.messages.mockReturnValueOnce(a.messages.promise);
    api.used.mockReturnValueOnce(a.used.promise);
    api.head.mockReturnValueOnce(a.head.promise);
    const store = createSessionStore(api, String);

    store.select('t1', key('A'));
    store.select('t1', key('B'));
    await flush();
    a.get.resolve(detail('A'));
    a.messages.resolve(page('A'));
    a.used.resolve({ ...noInjections, total: 9 });
    a.head.reject(new Error('late failure'));
    await flush();

    const s = store.getState();
    expect(s.key?.sessionId).toBe('B');
    expect(s.head.data?.session_id).toBe('B');
    expect(s.head.error).toBeNull();
    expect(s.detail.data?.memory?.l1_records[0].id).toBe('B');
    expect(s.messages.data?.messages.map((m) => m.id)).toEqual(['B']);
    expect(s.used.data?.total).toBe(0);
  });

  it('keeps the data of the other parts when one part fails', async () => {
    const api = sessionApi();
    api.used.mockRejectedValueOnce(new Error('log down'));
    const store = createSessionStore(api, (e) => (e as Error).message);
    store.select('t1', key('A'));
    await flush();
    const s = store.getState();
    expect(s.used.error).toBe('log down');
    expect(s.detail.data?.memory?.l1_records).toHaveLength(1);
    expect(s.messages.data?.messages).toHaveLength(1);
    expect(s.head.data).not.toBeNull();
  });

  it('adds the next page of messages, and drops one that answers after another selection', async () => {
    const api = sessionApi();
    api.messages.mockImplementation(async (_t, k) => ({ messages: [{ id: `${k.sessionId}1`, role: 'user', content: '' }], total: 3 }));
    const store = createSessionStore(api, String);
    store.select('t1', key('A'));
    await flush();
    api.messages.mockResolvedValueOnce({ messages: [{ id: 'A2', role: 'user', content: '' }], total: 3 });
    await store.loadMoreMessages();
    expect(store.getState().messages.data?.messages.map((m) => m.id)).toEqual(['A1', 'A2']);
    expect(api.messages).toHaveBeenLastCalledWith('t1', key('A'), expect.any(Number), 1);

    const late = deferred<any>();
    api.messages.mockReturnValueOnce(late.promise);
    const more = store.loadMoreMessages();
    store.select('t1', key('B'));
    late.resolve({ messages: [{ id: 'A3', role: 'user', content: '' }], total: 3 });
    await more;
    await flush();
    expect(store.getState().messages.data?.messages.map((m) => m.id)).toEqual(['B1']);
  });
});

describe('session list', () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => item(`s${from + i}`));

  it('keeps calling on load more until a short page, with the filter on every page', async () => {
    const pages: SessionPage[] = [{ sessions: rows(0, 2) }, { sessions: rows(2, 2) }, { sessions: rows(4, 1) }];
    const list = vi.fn(async (_q: SessionListQuery) => pages.shift()!);
    const store = createListStore(list, String, 2);
    await store.load('t1', { userId: 'u1', sessionIdContains: '7c1e' });
    expect(store.getState().hasMore).toBe(true);
    await store.loadMore();
    expect(store.getState().hasMore).toBe(true);
    await store.loadMore();
    expect(store.getState().hasMore).toBe(false);
    await store.loadMore();
    expect(list.mock.calls.map(([q]) => q)).toEqual([
      { teamId: 't1', userId: 'u1', sessionIdContains: '7c1e', limit: 2, offset: 0 },
      { teamId: 't1', userId: 'u1', sessionIdContains: '7c1e', limit: 2, offset: 2 },
      { teamId: 't1', userId: 'u1', sessionIdContains: '7c1e', limit: 2, offset: 4 },
    ]);
    expect(store.getState().rows).toHaveLength(5);
  });

  it('starts a new search from the first row after load more', async () => {
    const list = vi.fn(async (_q: SessionListQuery) => ({ sessions: rows(0, 2) }));
    const store = createListStore(list, String, 2);
    await store.load('t1', {});
    await store.loadMore();
    await store.load('t1', { sessionIdContains: 's' });
    expect(list.mock.calls.map(([q]) => q.offset)).toEqual([0, 2, 0]);
  });

  it('shows a session once when a new one arrives between two pages', async () => {
    // The new session moves every row down, so the second page repeats the last row of the first.
    const otherUser = { ...item('s1'), user_id: 'u2' };
    const pages: SessionPage[] = [
      { sessions: rows(0, 2) },
      { sessions: [item('s1'), otherUser] },
      { sessions: [] },
    ];
    const list = vi.fn(async (_q: SessionListQuery) => pages.shift()!);
    const store = createListStore(list, String, 2);
    await store.load('t1', {});
    await store.loadMore();
    await store.loadMore();
    expect(store.getState().rows.map((r) => `${r.session_id}/${r.user_id}`)).toEqual(['s0/u1', 's1/u1', 's1/u2']);
    // The next page starts after the rows that Core sent, not after the rows that are shown.
    expect(list.mock.calls.map(([q]) => q.offset)).toEqual([0, 2, 4]);
  });

  it('shows the last search when an earlier one answers late', async () => {
    const first = deferred<SessionPage>();
    const list = vi.fn(async (_q: SessionListQuery) => ({ sessions: rows(5, 1) }));
    list.mockReturnValueOnce(first.promise);
    const store = createListStore(list, String, 2);
    const slow = store.load('t1', { sessionIdContains: 'a' });
    await store.load('t1', { sessionIdContains: 'ab' });
    first.resolve({ sessions: rows(0, 2) });
    await slow;
    expect(store.getState().rows.map((r) => r.session_id)).toEqual(['s5']);
  });
});

describe('memory results', () => {
  const echo = (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key;
  const decision = { type: 'persona' as const, old_memories: [], source_message_ids: ['m5', 'm3'], source_positions: [3, 5] };
  const results = memoryResults(
    {
      // Core sends the places in ascending order, not in the order of the ids.
      l1_records: [{ id: 'r1', content: 'a', source_message_ids: ['m5', 'm3'], source_positions: [3, 5] }],
      l1_runs: [
        {
          log_id: 'run1',
          status: 'succeeded',
          input_refs: [],
          output_refs: [],
          started_at_ms: 1,
          decisions: [
            { ...decision, text: 'stored', action: 'store', stored_memory_id: 'r1' },
            {
              ...decision,
              text: 'skipped',
              action: 'skip',
              candidates: [{ id: 'o1', text: 'one' }, { id: 'o2', text: 'two' }],
              source_positions: [120, 121],
            },
            { ...decision, text: 'gone', action: 'skip', source_positions: [] },
          ],
        } as never,
      ],
      l2_runs: [],
      l3_run: null,
      recording_since: null,
    },
    undefined,
    echo,
  );

  it('shows the place of the source messages of a stored memory', () => {
    expect(results[0].place).toBe('sessionHistory.place.range|from=3;to=5');
  });

  it('shows the place of a memory that was not stored', () => {
    expect(results[1].place).toBe('sessionHistory.place.range|from=120;to=121');
  });

  it('shows no place when the session no longer has the source messages', () => {
    expect(results[2].place).toBe('');
  });

  it('names all similar memories of a skip without picking one', () => {
    expect(results[1].steps.at(-1)!.text).toBe('sessionHistory.compare.similar|texts=“one”; “two”');
  });
});

const topicRun = (
  documents: Array<{ record_id: string; filename?: string; content?: string }>,
  added_lines: Record<string, string[]>,
  finished_at_ms = 2,
) =>
  ({
    log_id: `l2-${finished_at_ms}`,
    status: 'succeeded',
    input_refs: [{ layer: 'l1', record_id: 'r1' }],
    output_refs: documents.map((d) => ({ layer: 'l2', record_id: d.record_id })),
    started_at_ms: finished_at_ms - 1,
    finished_at_ms,
    documents,
    added_lines,
  }) as never;

describe('topic of a run that no longer exists', () => {
  const echo = (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key;
  const steps = (run: never) =>
    memoryResults(
      { l1_records: [{ id: 'r1', content: 'a' }], l1_runs: [], l2_runs: [run], l3_run: null, recording_since: null },
      undefined,
      echo,
    )[0].steps;
  const topicStep = (run: never) => steps(run).find((s) => s.name === 'sessionHistory.step.mem.topic')!;
  const kept = { record_id: 't1', filename: 'release.md', content: '- old\n- new' };
  const gone = { record_id: 't2' };

  // Core cannot tell which run removed a topic, so added lines change nothing here.
  it.each([
    ['no added line', []],
    ['added lines', ['- new']],
  ])('counts the missing topics of a run with %s, and claims no merge', (_name, added) => {
    const run = topicRun([gone], { t2: added });
    expect(topicStep(run)).toMatchObject({ state: 'stopped', text: 'sessionHistory.topic.gone|count=1' });
    expect(steps(run).map((s) => s.name)).not.toContain('sessionHistory.step.mem.profile');
    expect(documentViews([run])[0].lines).toBeUndefined();
  });

  it('shows the topic that is left beside the count of the missing ones', () => {
    const run = topicRun([kept, gone], { t1: ['- new'], t2: [] });
    expect(topicStep(run)).toMatchObject({
      state: 'passed',
      text: 'sessionHistory.topic.alsoGone|merged=sessionHistory.topic.merged|name=release.md;count=1',
    });
  });

  it('names no single topic when a missing one had added lines', () => {
    const run = topicRun([kept, gone], { t1: ['- new'], t2: ['- other'] });
    expect(topicStep(run).text).toBe(
      'sessionHistory.topic.alsoGone|merged=sessionHistory.topic.mergedOneOf|names=“release.md”;count=1',
    );
  });

  it('has no topic text that says that a topic was removed', () => {
    const texts = [...Object.entries(enUS), ...Object.entries(zhCN)].filter(([key]) =>
      /^sessionHistory\.(topic|doc)\./.test(key),
    );
    expect(texts.filter(([, text]) => /remov|delet|删除|移除/i.test(text))).toEqual([]);
  });
});

describe('the topic run that merged a memory', () => {
  const echo = (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key;
  const run = (finished_at_ms: number, extra: Record<string, unknown> = {}) => ({
    log_id: `l2-${finished_at_ms}`,
    status: 'succeeded',
    input_refs: [{ layer: 'l1', record_id: 'r1' }],
    output_refs: [{ layer: 'l2', record_id: 't' }],
    started_at_ms: finished_at_ms - 7,
    finished_at_ms,
    documents: [] as unknown[],
    added_lines: {},
    ...extra,
  });
  const wrote = (finished_at_ms: number) =>
    run(finished_at_ms, {
      documents: [{ record_id: 't', filename: 'release-and-deploy.md', content: '- a' }],
      added_lines: { t: ['- a'] },
    });
  const failed = (finished_at_ms: number, error_message: string) =>
    run(finished_at_ms, { status: 'failed', output_refs: [], error_message });
  // A profile run that started at 649, between the first and the second topic run below.
  const profile = { ...run(658), log_id: 'l3', input_refs: [], output_refs: [{ layer: 'l3', record_id: 'p' }], started_at_ms: 649 };
  const later = (l2_runs: unknown[]) => {
    const steps = memoryResults(
      { l1_records: [{ id: 'r1', content: 'a' }], l1_runs: [], l2_runs, l3_run: profile, recording_since: null } as never,
      undefined,
      echo,
    )[0].steps;
    return {
      topic: steps.find((s) => s.name === 'sessionHistory.step.mem.topic')!.text,
      profile: steps.find((s) => s.name === 'sessionHistory.step.mem.profile')?.text,
    };
  };
  const merged = {
    topic: 'sessionHistory.topic.merged|name=release-and-deploy.md',
    profile: 'sessionHistory.profile.ran',
  };

  it('is the run that wrote the topic, not a later one that read the memory again and wrote nothing', () => {
    expect(later([wrote(478), run(5289)])).toEqual(merged);
    expect(later([run(5289), wrote(478)])).toEqual(merged);
  });

  it('is the run that wrote the topic after a failed run and after a run with no document', () => {
    expect(later([failed(100, 'timeout'), run(200), wrote(478)])).toEqual(merged);
  });

  it('is the first successful run when none has a document', () => {
    expect(later([run(478), run(5289)])).toEqual({
      topic: 'sessionHistory.topic.mergedUnnamed',
      profile: 'sessionHistory.profile.ran',
    });
  });

  it('is the last failed run when no run succeeded', () => {
    expect(later([failed(100, 'timeout'), failed(200, 'refused')]).topic).toBe('sessionHistory.topic.failed|error=refused');
  });
});

describe('a click on a step of the used memories', () => {
  const candidate = (id: string, decision: string) => ({ id, decision, preview: id, score: 0.5 });
  const items = usedResults(
    [{ id: 7, createdAt: 0, query: 'q', candidates: [candidate('in', 'injected'), candidate('out', 'below_min_score')] }] as never,
    (key) => key,
  );
  const DECISION = 2;

  it('shows each memory that reached the step, also one that the step did not put in', () => {
    expect(reachedStep(items, DECISION).map((x) => x.title)).toEqual(['in', 'out']);
  });

  it('shows all memories when no step is selected', () => {
    expect(reachedStep(items, null)).toEqual(items);
  });
});

describe('profile text', () => {
  const marker = '<!-- agent-memory:scope=user-global v1 -->';
  const rejected = '<!-- agent-memory:scope=user-global-rejected v1 -->';
  const view = (content: string, added: string[]) =>
    documentViews([topicRun([{ record_id: 'p', filename: 'persona.md', content }], { p: added })])[0].lines;

  it.each([marker, rejected])('hides the scope marker %s in the text and in the added lines', (scope) => {
    const lines = view(`${scope}\n# Persona\n- Likes short reports`, [scope, '- Likes short reports']);
    expect(lines).toEqual([
      { text: 'Persona', added: false },
      { text: 'Likes short reports', added: true },
    ]);
  });

  it('keeps the text beside a marker, and every other comment', () => {
    const lines = view(`${marker} - Works in Hanoi\n<!-- a note of the user -->`, [`${marker} - Works in Hanoi`]);
    expect(lines).toEqual([
      { text: 'Works in Hanoi', added: true },
      { text: '<!-- a note of the user -->', added: false },
    ]);
  });
});

describe('proposal decision', () => {
  const proposal = { proposal_id: 'p1', skill_name: 'n', owner_agent_id: 'a1' };
  const api = () => ({
    approve: vi.fn(async () => ({ skill: { version: 4 } })),
    reject: vi.fn(async () => ({})),
  });

  it('sends nothing when a rejection has no reason', async () => {
    const calls = api();
    const res = await decideProposal(calls, { teamId: 't1', userId: 'u1', proposal, decision: 'reject', reason: '  ' });
    expect(res).toEqual({ status: 'reason_required' });
    expect(calls.reject).not.toHaveBeenCalled();
    expect(calls.approve).not.toHaveBeenCalled();
  });

  it('sends the trimmed reason of a rejection, and approves without one', async () => {
    const calls = api();
    await decideProposal(calls, { teamId: 't1', userId: 'u1', proposal, decision: 'reject', reason: ' wrong ' });
    expect(calls.reject).toHaveBeenCalledWith({ team_id: 't1', user_id: 'u1', proposal_id: 'p1', agent_id: 'a1', reason: 'wrong' });
    const res = await decideProposal(calls, { teamId: 't1', userId: 'u1', proposal, decision: 'approve', reason: '' });
    expect(res).toEqual({ status: 'approved', version: 4 });
    expect(calls.approve).toHaveBeenCalledWith({ team_id: 't1', user_id: 'u1', proposal_id: 'p1', agent_id: 'a1', reason: undefined });
  });
});

describe('page texts', () => {
  const root = join(__dirname, '../../web/src');
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? sources(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
    );
  const code = sources(join(root, 'pages/SessionHistoryPage'))
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n');
  const used = new Set(code.match(/(?<=')(sessionHistory|memory\.layer|history\.decision|history\.error|memory\.deepLink|skillScope)\.[A-Za-z0-9_.]+(?=')/g));
  const bundles: Array<[string, Record<string, string>]> = [
    ['en-US', enUS],
    ['zh-CN', zhCN],
  ];

  it.each(bundles)('has every text of the page in %s', (_lang, bundle) => {
    expect(used.size).toBeGreaterThan(50);
    const all = [...used, 'menu.session_history', 'menu.desc.session_history'];
    expect(all.filter((k) => !bundle[k])).toEqual([]);
  });

  it.each(bundles)('has a text for every error code of the session routes in %s', (_lang, bundle) => {
    const routes = readFileSync(join(__dirname, '../../src/panel/http/routes/session-history.ts'), 'utf8');
    const codes = [...routes.matchAll(/respondControlError\(c, \d+, [`']([A-Z_]+)/g)].map((m) => m[1]);
    expect(codes).toContain('SESSION_NOT_FOUND');
    // MISSING_TEAM_ID cannot come from the page: it sends no request without a team.
    expect(codes.filter((code) => code !== 'MISSING_TEAM_ID' && !bundle[`history.error.${code}`])).toEqual([]);
  });

  // Codes of the recall log, the ratings and the sign-in check that reach the two history pages.
  const shared = [
    'INJECTION_LOG_ERROR',
    'INJECTION_LOG_BAD_RESPONSE',
    'INJECTION_LOG_UNREACHABLE',
    'FEEDBACK_STORE_ERROR',
    'STORE_UNSUPPORTED',
    'AUTH_VERIFY_FAILED',
    'UNKNOWN',
  ];

  it.each(bundles)('has a text for every code of a failed call in %s', (_lang, bundle) => {
    expect(shared.filter((code) => !bundle[`history.error.${code}`])).toEqual([]);
  });

  it.each(bundles)('has a text for every known skill error code in %s', (_lang, bundle) => {
    expect(Object.values(SKILL_ERROR_KEY).filter((key) => !bundle[key])).toEqual([]);
  });

  it.each(bundles)('has every fixed text key that the two history pages ask for in %s', (_lang, bundle) => {
    const pages = [...sources(join(root, 'pages/SessionHistoryPage')), ...sources(join(root, 'pages/ProcessingHistoryPage'))]
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    const keys = [...pages.matchAll(/\bt\(\s*'([\w.]+)'/g)].map((m) => m[1]!);
    // A counted text is stored with a plural suffix.
    expect(keys.filter((key) => !bundle[key] && !bundle[`${key}_other`])).toEqual([]);
  });

  it('shows no text of an error object on the two history pages', () => {
    const pages = [...sources(join(root, 'pages/SessionHistoryPage')), ...sources(join(root, 'pages/ProcessingHistoryPage'))]
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    expect(pages.match(/describeSkillError|getErrorMessage|\berr\.message\b|notify\.error\(err\)/g)).toBeNull();
  });

  it('has the same page keys in every language', () => {
    const keys = (b: Record<string, string>) => Object.keys(b).filter((k) => k.startsWith('sessionHistory.')).sort();
    expect(keys(zhCN)).toEqual(keys(enUS));
  });

  it('builds no page key at run time, so the check above sees all of them', () => {
    expect(code).not.toMatch(/`sessionHistory\./);
  });
});
