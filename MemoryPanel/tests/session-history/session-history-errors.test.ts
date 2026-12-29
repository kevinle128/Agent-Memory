import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';

// The i18n setup of the web app reads the saved language when it loads.
vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  Object.assign(globalThis, { localStorage: storage, sessionStorage: storage });
});

const lang = vi.hoisted(() => ({ bundle: {} as Record<string, string> }));
// One `t` for all renders, so hooks that depend on it stay stable.
const translation = vi.hoisted(() => ({
  t: (key: string, opts?: Record<string, unknown>) =>
    (lang.bundle[key] ?? key).replace(/\{\{(\w+)\}\}/g, (all, name) => String(opts?.[name] ?? all)),
}));
vi.mock('../../web/node_modules/react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => translation,
}));
vi.mock('../../web/src/lib/tea-bridge', () => ({ tea: { notify: { error: vi.fn(), success: vi.fn() } } }));

// Node has no DOM, so a component with effects is called as a function, with these hooks in place of React's.
const hooks = vi.hoisted(() => ({
  on: false,
  at: 0,
  cells: [] as Array<{ deps?: unknown[]; value?: unknown }>,
  effects: [] as Array<() => unknown>,
}));
vi.mock('../../web/node_modules/react', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  const react = actual.default ?? actual;
  const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const memo = (make: () => unknown, deps?: unknown[]) => {
    const at = hooks.at++;
    if (!hooks.cells[at] || !same(hooks.cells[at].deps, deps)) hooks.cells[at] = { deps, value: make() };
    return hooks.cells[at].value;
  };
  const stand = {
    useState: (initial: unknown) => {
      if (!hooks.on) return react.useState(initial);
      const at = hooks.at++;
      hooks.cells[at] ??= { value: typeof initial === 'function' ? initial() : initial };
      const cell = hooks.cells[at];
      return [cell.value, (next: any) => (cell.value = typeof next === 'function' ? next(cell.value) : next)];
    },
    useMemo: (make: () => unknown, deps: unknown[]) => (hooks.on ? memo(make, deps) : react.useMemo(make, deps)),
    useCallback: (fn: unknown, deps: unknown[]) => (hooks.on ? memo(() => fn, deps) : react.useCallback(fn, deps)),
    useEffect: (effect: () => unknown, deps?: unknown[]) => {
      if (!hooks.on) return react.useEffect(effect, deps);
      memo(() => hooks.effects.push(effect), deps);
    },
  };
  return { ...actual, ...stand, default: { ...react, ...stand } };
});

import { tea } from '../../web/src/lib/tea-bridge';
import { ApiError } from '../../web/src/lib/api/base';
import { processingHistoryApi } from '../../web/src/lib/api/processing-history';
import * as skillApi from '../../web/src/lib/api/skill-api';
import { useErrorText } from '../../web/src/pages/ProcessingHistoryPage/components/shared';
import { InjectionsTab } from '../../web/src/pages/ProcessingHistoryPage/components/InjectionsTab';
import { ProposalDiff } from '../../web/src/pages/ProcessingHistoryPage/components/SkillSuggestionsTab';
import { SessionTabs, type TabId } from '../../web/src/pages/SessionHistoryPage/components/SessionView';

const MARKER = 'upstream-detail';
const en = enUS as Record<string, string>;
const failed = (message: string) => new ApiError(502, 'Bad Gateway', '', { rawMessage: message });

beforeEach(() => {
  lang.bundle = en;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(tea.notify.error).mockClear();
});

/** Calls a component until the effects and the calls that they start are done, and gives its last tree. */
async function settle(component: (props: any) => unknown, props: object): Promise<string> {
  hooks.cells = [];
  let tree: unknown;
  for (let round = 0; round < 4; round++) {
    hooks.on = true;
    hooks.at = 0;
    tree = component(props);
    hooks.on = false;
    for (const effect of hooks.effects.splice(0)) effect();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return JSON.stringify(tree);
}

describe('the text of a failed call on the history pages', () => {
  const text = (err: unknown) => {
    const Probe = () => createElement('p', null, useErrorText()(err));
    return renderToStaticMarkup(createElement(Probe));
  };

  it.each([
    ['an unknown answer of the server', failed(`${MARKER} at db`), 'history.error.UNKNOWN'],
    ['a code with a detail after it', failed(`INJECTION_LOG_ERROR: ${MARKER}`), 'history.error.INJECTION_LOG_ERROR'],
    ['a skill answer that is no envelope', new skillApi.SkillApiError(500, `<html>${MARKER}</html>`, ''), 'history.error.UNKNOWN'],
    ['the failed sign-in check', new skillApi.SkillApiError(502, 'AUTH_VERIFY_FAILED', 'r'), 'history.error.AUTH_VERIFY_FAILED'],
    ['a known skill code', new skillApi.SkillApiError(40902, MARKER, 'r'), 'skillScope.error.proposalNotPending'],
    ['an error that is no answer', new TypeError(MARKER), 'history.error.UNKNOWN'],
  ])('is a plain sentence for %s', (_case, err, key) => {
    const html = text(err);
    expect(en[key]).toBeTruthy();
    expect(html).toBe(`<p>${en[key].replace(/'/g, '&#x27;')}</p>`);
    expect(html).not.toContain(MARKER);
  });

  it('is in Chinese in a Chinese panel', () => {
    lang.bundle = zhCN as Record<string, string>;
    expect(text(failed('AUTH_VERIFY_FAILED'))).toBe(`<p>${lang.bundle['history.error.AUTH_VERIFY_FAILED']}</p>`);
  });

  const part = <T>(data: T) => ({ loading: false, data, error: null });

  function sessionTabs(tab: TabId, detail: object, messages: object = part({ messages: [], total: 0 })) {
    return renderToStaticMarkup(
      createElement(SessionTabs, {
        state: {
          key: { userId: 'u', agentId: 'a', sessionId: 's' },
          head: part(null),
          detail: part(detail),
          messages,
          used: part({ items: [], total: 0, limit: 200, offset: 0 }),
          skillLoads: part({ loads: [], recording_since: null, not_recorded: [] }),
        },
        tab,
        onTab: () => {},
        rows: { open: new Set(), toggle: () => {}, myRating: () => null, ratingBusy: () => false, rate: () => {}, links: () => null, body: () => null },
        messages: { agentName: 'a', loadMore: () => {}, openChat: () => {} },
        onMoreMessages: () => {},
        onMoreUsed: () => {},
        renderProposal: () => null,
        step: null,
        onStep: () => {},
      } as any),
    );
  }

  it.each(['memory', 'proposals'] as const)('names the failed %s part and gives its reason', (part) => {
    const detail = { memory: null, proposals: null, [`${part}_error`]: 'STORE_UNSUPPORTED' };
    const html = sessionTabs(part === 'memory' ? 'memory' : 'skills', detail);
    expect(html).toContain(en[`sessionHistory.error.${part}`].replace('{{error}}', en['history.error.STORE_UNSUPPORTED']));
    expect(html).not.toContain('STORE_UNSUPPORTED');
    const unknown = sessionTabs(part === 'memory' ? 'memory' : 'skills', { ...detail, [`${part}_error`]: MARKER });
    expect(unknown).not.toContain(MARKER);
    expect(unknown).toContain(en['history.error.UNKNOWN']);
  });

  const noRuns = { l1_records: [], l1_runs: [], l2_runs: [], l3_run: null, recording_since: null };

  it.each([
    ['the memory read failed', { memory: null, memory_error: 'SESSION_HISTORY_FETCH_ERROR', proposals: [] }],
    ['the proposal read failed', { memory: noRuns, proposals: null, proposals_error: 'SESSION_HISTORY_FETCH_ERROR' }],
  ])('does not call the overview empty when %s', (_case, detail) => {
    const html = sessionTabs('overview', detail);
    expect(html).toContain(en['history.error.SESSION_HISTORY_FETCH_ERROR']);
    expect(html).not.toContain(en['sessionHistory.none.results']);
  });

  it('calls the overview empty when both reads answered with no row', () => {
    expect(sessionTabs('overview', { memory: noRuns, proposals: [] })).toContain(en['sessionHistory.none.results']);
  });

  it.each([
    ['failed', { loading: false, data: null, error: 'x' }, ''],
    ['is not done', { loading: true, data: null, error: null }, ''],
    ['counts messages', part({ messages: [], total: 12 }), ' (12)'],
    ['counts none', part({ messages: [], total: 0 }), ' (0)'],
  ])('gives the link to all messages a number only for a known total: the call %s', (_case, messages, count) => {
    expect(sessionTabs('memory', { memory: null, proposals: null }, messages)).toContain(
      `See all messages in Chat_Memory${count} ↗`,
    );
  });

  it('is what the injections tab shows when the recall log cannot be read', async () => {
    vi.spyOn(processingHistoryApi, 'injections').mockRejectedValue(failed(`INJECTION_LOG_ERROR: ${MARKER}`));
    const tree = await settle(InjectionsTab, { teamId: 't', agents: [] });
    expect(tree).toContain(en['history.error.INJECTION_LOG_ERROR']);
    expect(tree).not.toContain(MARKER);
  });

  it('is what the injections tab notifies when the ratings cannot be read', async () => {
    vi.spyOn(processingHistoryApi, 'injections').mockResolvedValue({
      items: [{ id: 1, createdAt: 0, query: 'q', outcome: 'empty', candidates: [] }],
      total: 1,
      limit: 50,
      offset: 0,
    } as any);
    vi.spyOn(processingHistoryApi, 'feedbackList').mockRejectedValue(failed(`FEEDBACK_STORE_ERROR: ${MARKER}`));
    await settle(InjectionsTab, { teamId: 't', agents: [] });
    expect(vi.mocked(tea.notify.error).mock.calls).toEqual([[en['history.error.FEEDBACK_STORE_ERROR']]]);
  });

  it('is what a proposal shows when its skill cannot be read', async () => {
    vi.spyOn(skillApi, 'getSkill').mockRejectedValue(new skillApi.SkillApiError(500, `${MARKER} not found`, 'r'));
    const tree = await settle(ProposalDiff, { teamId: 't', proposal: { skill_id: 'sk', base_version: 1, proposed_content: '' } });
    expect(tree).toContain(en['history.error.UNKNOWN']);
    expect(tree).not.toContain(MARKER);
  });
});
