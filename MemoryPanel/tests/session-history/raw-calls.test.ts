import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// The i18n setup of the web app reads the saved language when it loads.
vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  Object.assign(globalThis, { localStorage: storage, sessionStorage: storage });
});

vi.mock('../../web/node_modules/react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key,
  }),
}));

import type { RawCall, RawCallDetail, RawCallPage } from '../../web/src/lib/api/session-history';
import { callKey, clockTime, createRawCallsStore, prettyText, seconds } from '../../web/src/pages/SessionHistoryPage/lib/raw-calls';
import { RawCallsView } from '../../web/src/pages/SessionHistoryPage/components/RawCallsTab';
import { SessionTabs } from '../../web/src/pages/SessionHistoryPage/components/SessionView';
import type { SessionState } from '../../web/src/pages/SessionHistoryPage/lib/stores';

const call = (id: string): RawCall => ({
  id,
  trace_id: 't',
  started_at: '2026-12-26T08:20:04.100Z',
  ended_at: '2026-12-26T08:20:10.200Z',
  model: 'claude-opus-5-6',
  input_tokens: 18204,
  output_tokens: 412,
});

function setup(pages: RawCallPage[]) {
  const api = {
    list: vi.fn(async (_cursor?: string) => pages.shift()!),
    read: vi.fn(async (_call: RawCall): Promise<RawCallDetail> => ({ request: '{"a":1}', response: 'hi', cut: false })),
  };
  const store = createRawCallsStore(api, (e) => `text:${(e as Error).message}`);
  const html = () =>
    renderToStaticMarkup(
      createElement(RawCallsView, { state: store.getState(), onMore: () => {}, onOpen: () => {} }),
    );
  return { api, store, html };
}

describe('the raw model calls of a session', () => {
  it('lists time, model, tokens and duration', async () => {
    const { store, html } = setup([{ calls: [call('c1')], next_cursor: null }]);
    await store.load();
    const out = html();
    expect(out).toContain('15:20:04 · claude-opus-5-6');
    expect(out).toContain('sessionHistory.raw.tokens|input=18,204;output=412');
    expect(out).toContain('sessionHistory.raw.seconds|seconds=6.1');
    expect(out).not.toContain('sessionHistory.loadMore');
    expect(out).not.toContain('sessionHistory.raw.none');
  });

  it('reads the next page while there is a cursor, and no page twice', async () => {
    const { api, store, html } = setup([
      { calls: [call('c1')], next_cursor: 'n' },
      { calls: [call('c2')], next_cursor: null },
    ]);
    await Promise.all([store.load(), store.load()]);
    expect(html()).toContain('sessionHistory.loadMore');
    await store.load();
    await store.load();
    expect(api.list.mock.calls).toEqual([[undefined], ['n']]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['c1', 'c2']);
  });

  // Langfuse can hold a call that was sent again two times, and the two copies can fall on two pages.
  it.each([
    ['the second copy', '2026-12-26T08:20:09.000Z', '2026-12-26T08:20:10.200Z'],
    ['the first copy', '2026-12-26T08:20:10.200Z', '2026-12-26T08:20:09.000Z'],
  ])('keeps a call that two pages give once, at its first place, when %s ended later', async (_which, first, second) => {
    const { store } = setup([
      { calls: [call('c1'), { ...call('c2'), ended_at: first }], next_cursor: 'n' },
      { calls: [{ ...call('c2'), ended_at: second }, call('c3')], next_cursor: null },
    ]);
    await store.load();
    await store.load();
    expect(store.getState().rows.map((r) => [r.id, r.ended_at])).toEqual([
      ['c1', '2026-12-26T08:20:10.200Z'],
      ['c2', '2026-12-26T08:20:10.200Z'],
      ['c3', '2026-12-26T08:20:10.200Z'],
    ]);
  });

  it('does not say that there is no call while a later page can hold one', async () => {
    const { store, html } = setup([{ calls: [], next_cursor: 'n' }]);
    await store.load();
    expect(html()).toContain('sessionHistory.loadMore');
    expect(html()).not.toContain('sessionHistory.raw.none');
  });

  it('says that there is no call', async () => {
    const { store, html } = setup([{ calls: [], next_cursor: null }]);
    await store.load();
    expect(html()).toContain('sessionHistory.raw.none');
  });

  it('shows the error and tries the same page again', async () => {
    const { api, store, html } = setup([{ calls: [call('c1')], next_cursor: null }]);
    api.list.mockRejectedValueOnce(new Error('down'));
    await store.load();
    expect(html()).toContain('text:down');
    expect(html()).toContain('sessionHistory.raw.retry');
    expect(html()).not.toContain('sessionHistory.raw.none');
    await store.load();
    expect(html()).not.toContain('text:down');
    expect(store.getState().rows).toHaveLength(1);
  });

  it('reads request and response of a call once, when it opens', async () => {
    const { api, store, html } = setup([{ calls: [call('c1')], next_cursor: null }]);
    await store.load();
    expect(api.read).not.toHaveBeenCalled();
    await store.open(call('c1'));
    await store.open(call('c1'));
    expect(api.read).toHaveBeenCalledTimes(1);
    const out = html();
    expect(out).toContain('{\n  &quot;a&quot;: 1\n}');
    expect(out).toContain('hi');
    expect(out).not.toContain('sessionHistory.raw.cut');
  });

  it('says that a call was cut, and never renders its text as HTML', async () => {
    const { api, store, html } = setup([{ calls: [call('c1')], next_cursor: null }]);
    api.read.mockResolvedValueOnce({ request: '<img src=x>', response: '<b>bold</b>', cut: true });
    await store.load();
    await store.open(call('c1'));
    const out = html();
    expect(out).toContain('sessionHistory.raw.cut');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('<b>bold');
  });

  it('keeps the error of one call on that call, and reads it again on request', async () => {
    const { api, store, html } = setup([{ calls: [call('c1'), call('c2')], next_cursor: null }]);
    api.read.mockRejectedValueOnce(new Error('gone'));
    await store.load();
    await store.open(call('c1'));
    expect(html()).toContain('text:gone');
    expect(store.getState().error).toBeNull();
    await store.open(call('c1'));
    expect(store.getState().details[callKey(call('c1'))]?.data?.response).toBe('hi');
  });
});

describe('the text of a raw call', () => {
  it.each([
    ['{"a":[1]}', '{\n  "a": [\n    1\n  ]\n}'],
    ['[]', '[]'],
    ['"quoted"', '"quoted"'],
    ['12345678901234567890', '12345678901234567890'],
    ['plain {text', 'plain {text'],
    ['', ''],
  ])('shows %j as %j', (text, shown) => {
    expect(prettyText(text)).toBe(shown);
  });

  it('gives the time in Saigon and the duration, or nothing without the values', () => {
    expect(clockTime('2026-12-26T17:00:09Z')).toBe('00:00:09');
    expect(clockTime('')).toBe('');
    expect(seconds('2026-12-26T00:00:00Z', '2026-12-26T00:00:09.440Z')).toBe('9.4');
    expect(seconds('2026-12-26T00:00:00Z', null)).toBeNull();
  });
});

describe('the Raw model calls tab', () => {
  const part = <T>(data: T) => ({ loading: false, data, error: null });
  const state: SessionState = {
    key: { userId: 'u', agentId: 'a', sessionId: 's' },
    head: part(null),
    detail: part({ memory: null, proposals: [] }),
    messages: part({ messages: [], total: 0 }),
    used: part({ items: [], total: 0, limit: 200, offset: 0 }),
    skillLoads: part({ loads: [], recording_since: null, not_recorded: [] }),
  };
  const tabs = (raw: string | undefined, tab: 'overview' | 'raw') =>
    renderToStaticMarkup(
      createElement(SessionTabs, {
        state,
        tab,
        onTab: () => {},
        userName: 'Mia',
        messages: { agentName: 'Agent', loadMore: () => {}, openChat: null },
        rows: {
          open: new Set<string>(),
          toggle: () => {},
          myRating: () => null,
          ratingBusy: () => false,
          rate: () => {},
          links: () => null,
          body: () => null,
        } as never,
        raw,
      }),
    );

  it('is there only when the team has Langfuse on, as the last tab', () => {
    expect(tabs(undefined, 'overview')).not.toContain('sessionHistory.tab.raw');
    const html = tabs('raw-content', 'overview');
    expect(html.indexOf('sessionHistory.tab.raw')).toBeGreaterThan(html.indexOf('sessionHistory.tab.used'));
    expect(html).not.toContain('raw-content');
    expect(tabs('raw-content', 'raw')).toContain('raw-content');
  });
});
