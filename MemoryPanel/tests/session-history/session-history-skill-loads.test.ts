import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Echo the key and its parameters so the markup shows which text each part uses.
vi.mock('../../web/node_modules/react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key,
  }),
}));

import { SessionTabs, type TabId } from '../../web/src/pages/SessionHistoryPage/components/SessionView';
import type { RowContext } from '../../web/src/pages/SessionHistoryPage/components/ResultRow';
import { fullLoads, harnessCounts, howKey, listedLoads, versionText } from '../../web/src/pages/SessionHistoryPage/lib/skill-loads';
import { createSessionStore, type Part, type SessionState } from '../../web/src/pages/SessionHistoryPage/lib/stores';
import type { SessionItem, SkillLoad, SkillLoads } from '../../web/src/lib/api/session-history';

const SINCE = '2026-12-10T00:00:00.000Z';
const BEFORE = '2026-12-09T23:00:00.000Z';
const AFTER = '2026-12-10T01:00:00.000Z';

const load = (over: Partial<SkillLoad> = {}): SkillLoad => ({
  skill: { kind: 'core' },
  version: 3,
  name: 'release-notes',
  how: 'skill_call',
  partial: false,
  edited: false,
  item_key: 's9.1',
  harness: 'claude',
  ts: AFTER,
  ...over,
});
const answer = (loads: SkillLoad[], over: Partial<SkillLoads> = {}): SkillLoads => ({
  loads,
  recording_since: SINCE,
  not_recorded: ['claude_subagent_loads'],
  ...over,
});

describe('which loads the page lists', () => {
  it('leaves out an empty, a blank and an unexpanded name, and keeps one-letter names', () => {
    const names = ['', '  ', '$SKILL', 'skills/${name}', 'a', 'b'];
    const listed = listedLoads(names.map((name) => load({ name })));
    expect(listed.map((l) => l.name)).toEqual(['a', 'b']);
    expect(fullLoads(listed)).toHaveLength(2);
    expect(harnessCounts(listed)).toEqual([['claude', 2]]);
  });

  it('counts as full only a load with neither flag', () => {
    const loads = [
      load({ name: 'plain' }),
      load({ name: 'edited', edited: true }),
      load({ name: 'partial', partial: true }),
      load({ name: 'both', edited: true, partial: true }),
    ];
    expect(fullLoads(loads).map((l) => l.name)).toEqual(['plain']);
  });

  it('counts the loads of each harness', () => {
    const loads = ['codex', 'claude', 'codex'].map((harness) => load({ harness }));
    expect(harnessCounts(loads)).toEqual([
      ['codex', 2],
      ['claude', 1],
    ]);
  });

  it('names a version by its number or the start of its file hash', () => {
    const t = (key: string) => key;
    expect(versionText(3, t)).toBe('v3');
    expect(versionText('0123456789abcdef', t)).toBe('01234567');
    expect(versionText('unknown', t)).toBe('sessionHistory.loads.versionUnknown');
  });

  it.each([
    ['body', false, 'sessionHistory.loads.how.call'],
    ['skill_call', false, 'sessionHistory.loads.how.call'],
    ['read', false, 'sessionHistory.loads.how.read'],
    ['read', true, 'sessionHistory.loads.partial'],
  ] as const)('says how a %s load with partial=%s was made', (how, partial, key) => {
    expect(howKey(load({ how, partial }))).toBe(key);
  });
});

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const key = (sessionId: string) => ({ userId: 'u1', agentId: 'a1', sessionId });
const head = (first_ts: string, last_ts: string): SessionItem => ({
  session_id: 's',
  user_id: 'u1',
  agent_id: 'a1',
  first_user_message: 'first',
  first_ts,
  last_ts,
  message_count: 2,
  l1_count: 0,
  has_failed_run: false,
});

function sessionApi() {
  return {
    get: vi.fn(async () => ({ memory: null, proposals: [] })),
    messages: vi.fn(async () => ({ messages: [], total: 0 })),
    used: vi.fn(async () => ({ items: [], total: 0, limit: 200, offset: 0 })),
    head: vi.fn(async (): Promise<SessionItem | null> => head(AFTER, AFTER)),
    skillLoads: vi.fn(async () => answer([load()])),
  };
}

describe('the loads of the selected session', () => {
  it('does not hold the other parts while it loads, and keeps a failure to itself', async () => {
    const api = sessionApi();
    const slow = deferred<SkillLoads>();
    api.skillLoads.mockReturnValueOnce(slow.promise);
    const store = createSessionStore(api, (e) => (e as Error).message);

    store.select('t1', key('A'));
    await flush();
    const waiting = store.getState();
    expect(waiting.skillLoads).toEqual({ loading: true, data: null, error: null });
    expect([waiting.head, waiting.detail, waiting.messages, waiting.used].map((p) => p.loading)).toEqual([false, false, false, false]);
    expect(waiting.head.data).not.toBeNull();

    slow.reject(new Error('no loads'));
    await flush();
    const failed = store.getState();
    expect(failed.skillLoads).toEqual({ loading: false, data: null, error: 'no loads' });
    expect([failed.head, failed.detail, failed.messages, failed.used].map((p) => p.error)).toEqual([null, null, null, null]);
  });

  it('drops a late answer of an earlier session, and still remembers when the recording started', async () => {
    const api = sessionApi();
    const first = deferred<SkillLoads>();
    api.skillLoads.mockReturnValueOnce(first.promise);
    api.skillLoads.mockResolvedValueOnce(answer([], { recording_since: null }));
    const store = createSessionStore(api, String);

    store.select('t1', key('A'));
    store.select('t1', key('B'));
    await flush();
    first.resolve(answer([load({ name: 'of-session-a' })]));
    await flush();
    expect(store.getState().skillLoads.data?.loads).toEqual([]);

    api.head.mockResolvedValueOnce(head(BEFORE, BEFORE));
    store.select('t1', key('C'));
    await flush();
    expect(api.skillLoads).toHaveBeenCalledTimes(2);
    expect(store.getState().skillLoads).toEqual({
      loading: false,
      error: null,
      data: { loads: [], recording_since: SINCE, no_record_before: SINCE, not_recorded: [] },
    });
  });

  it.each([
    ['ended before the start', async () => head(BEFORE, BEFORE), 0],
    ['started before the start and ended after it', async () => head(BEFORE, AFTER), 1],
    ['is not in the list', async () => null, 1],
    ['has a head that fails', async () => Promise.reject(new Error('no head')), 1],
  ])('asks Core for a session that %s only when it can have a record', async (_, answerOfHead, requests) => {
    const api = sessionApi();
    const store = createSessionStore(api, String);
    store.select('t1', key('A'));
    await flush();
    api.skillLoads.mockClear();
    api.head.mockClear();
    api.head.mockImplementationOnce(answerOfHead);

    store.select('t1', key('B'));
    await flush();
    expect(api.skillLoads).toHaveBeenCalledTimes(requests);
    expect(api.head).toHaveBeenCalledTimes(1);
    expect(store.getState().skillLoads.loading).toBe(false);
  });
});

const rows: RowContext = {
  open: new Set<string>(),
  toggle: () => {},
  myRating: () => null,
  ratingBusy: () => false,
  rate: () => {},
  links: () => [],
  body: () => null,
};
const done = <T>(data: T): Part<T> => ({ loading: false, data, error: null });

function tabs(tab: TabId, skillLoads: Part<SkillLoads>, openChat: (() => void) | null = null) {
  const state: SessionState = {
    key: key('s'),
    head: done(head(AFTER, AFTER)),
    detail: done({ memory: null, proposals: [] }),
    messages: done({ messages: [], total: 0 }),
    used: done({ items: [], total: 0, limit: 200, offset: 0 }),
    skillLoads,
  };
  return renderToStaticMarkup(
    createElement(SessionTabs, {
      state,
      tab,
      onTab: () => {},
      userName: 'Mia',
      messages: { agentName: 'Agent', loadMore: () => {}, openChat },
      rows,
    }),
  );
}

/** The markup of the loads tile alone. */
const tile = (skillLoads: Part<SkillLoads>) =>
  tabs('overview', skillLoads)
    .split('<button')
    .find((part) => part.includes('sessionHistory.loads.tile'))!
    .split('</button>')[0]!;

const before = 'sessionHistory.loads.before|date=2026-12-10 07:00';
const busyPart: Part<SkillLoads> = { loading: true, data: null, error: null };
const failedPart: Part<SkillLoads> = { loading: false, data: null, error: 'it failed' };

describe('the skill loads section', () => {
  it('is the first part of the skill tab', () => {
    const html = tabs('skills', done(answer([load()])));
    expect(html.indexOf('sessionHistory.loads.title')).toBeLessThan(html.indexOf('sessionHistory.skills.proposals'));
  });

  it.each([
    ['an error', failedPart, 'it failed'],
    ['loading', busyPart, 'sessionHistory.loading'],
    ['no record', done(answer([], { no_record_before: SINCE })), before],
    ['recording off', done(answer([], { recording_since: null })), 'sessionHistory.loads.notRecorded'],
    ['no load', done(answer([])), 'sessionHistory.loads.none'],
  ])('says %s in place of rows', (_, part, text) => {
    const html = tabs('skills', part);
    expect(html).toContain(text);
    expect(html).not.toContain('_sh-load"');
  });

  it('shows each load with its version, flags, way, harness, time and item', () => {
    const html = tabs('skills', done(answer([load({ edited: true, how: 'read', partial: true, harness: 'codex', version: 'unknown' })])));
    for (const text of [
      'release-notes',
      'sessionHistory.loads.versionUnknown',
      'sessionHistory.loads.edited',
      'sessionHistory.loads.partial',
      'codex · 2026-12-10 08:00',
      's9.1',
      'sessionHistory.loads.byTool|list=codex 1',
      'sessionHistory.loads.subagents',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('sessionHistory.loads.off');
  });

  it('says that new loads are not recorded when Core says so', () => {
    const html = tabs('skills', done(answer([], { not_recorded: ['claude_subagent_loads', 'loads_while_capture_sessions_file_off'] })));
    expect(html).toContain('sessionHistory.loads.off');
  });

  it('points to the Skill Hub only for a skill that Core could name, and leaves no empty line without it', () => {
    expect(tabs('skills', done(answer([load()])))).toContain('sessionHistory.loads.hub');
    const unnamed = tabs('skills', done(answer([load({ skill: { kind: 'unknown' } })])));
    expect(unnamed).not.toContain('sessionHistory.loads.hub');
    expect(unnamed).not.toContain('_sh-links');
  });

  // The head of the session has this link already.
  it('has no link to the original session on a row, also for the own agent of the reader', () => {
    const html = tabs('skills', done(answer([load()])), () => {});
    expect(html).toContain('release-notes');
    expect(html).not.toContain('sessionHistory.link.session');
  });
});

describe('the skill loads tile', () => {
  it('counts the full loads of all listed loads', () => {
    const html = tile(done(answer([load(), load({ edited: true }), load({ name: '' })])));
    expect(html).toContain('>1<');
    expect(html).toContain('sessionHistory.overview.of|total=2');
    expect(html).toContain('sessionHistory.loads.desc');
  });

  it.each([
    ['the error', failedPart, 'it failed'],
    ['loading', busyPart, 'sessionHistory.loading'],
    ['why there is no record', done(answer([], { no_record_before: SINCE })), before],
    ['that nothing is recorded', done(answer([], { recording_since: null })), 'sessionHistory.loads.notRecorded'],
  ])('shows %s in place of a number', (_, part, text) => {
    const html = tile(part);
    expect(html).toContain(text);
    expect(html).not.toContain('_sh-number');
  });

  // An older turn can arrive after later loads were stored, so one answer holds both.
  it('keeps the number and the rows of a session that began before the start and has loads', () => {
    const part = done(answer([load()], { no_record_before: SINCE }));
    expect(tile(part)).toContain('_sh-number');
    expect(tile(part)).not.toContain(before);
    const html = tabs('skills', part);
    expect(html.indexOf(before)).toBeGreaterThan(-1);
    expect(html.indexOf(before)).toBeLessThan(html.indexOf('release-notes'));
  });

  it('gives the reason when the only loads of an old session are left out', () => {
    const part = done(answer([load({ name: '$SKILL' })], { no_record_before: SINCE }));
    expect(tile(part)).toContain(before);
    expect(tile(part)).not.toContain('_sh-number');
    expect(tabs('skills', part)).not.toContain('_sh-load"');
  });
});
