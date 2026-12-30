import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { coreVisible } from '../../web/src/extensions/catalog';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import type { SaveBody, TeamSkillAnalysis } from '../../web/src/lib/api/team-skill-analysis';
import { createSessionAnalysisStore, formatTime, viewOf } from '../../web/src/pages/SessionAnalysisPage/lib/store';

const en = enUS as Record<string, string>;
const zh = zhCN as Record<string, string>;

const ready = { state: 'ready' as const, stop: null };
const missing = { state: 'missing' as const, stop: null };
const stopped = (problem: string | null) => ({
  state: 'stopped' as const,
  stop: {
    step: 'judge',
    model: 'example-model',
    reason: 'provider_quota',
    problem,
    since: '2026-12-30T07:00:00.000Z',
    next_at: '2026-12-30T07:10:00.000Z',
  },
});

const models = { model: ready, pair: ready, embedding: ready, judge: ready };
const sessions = { done: 3, waiting: 1, failed: 1 };
const off: TeamSkillAnalysis = {
  enabled: false,
  on_since: null,
  version: null,
  server_enabled: true,
  sessions: { done: 0, waiting: 0, failed: 0 },
  models,
};
const on: TeamSkillAnalysis = { ...off, enabled: true, on_since: '2026-12-29T09:12:00.000Z', version: 3, sessions };

const refusal = (message: string) => Object.assign(new Error(message), { rawMessage: message });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((a) => {
    resolve = a;
  });
  return { promise, resolve };
}

function setup(row: TeamSkillAnalysis = off) {
  const api = {
    get: vi.fn(async (_teamId: string) => row),
    save: vi.fn(async (body: SaveBody) => (body.enabled ? { ...on, version: 4 } : { ...off, version: 4 })),
  };
  return { api, store: createSessionAnalysisStore(api) };
}

describe('the switch of the session analysis of a team', () => {
  it('shows the stored row', async () => {
    const { store } = setup(on);
    await store.load('A');
    expect(store.getState()).toMatchObject({ teamId: 'A', saved: on, saving: false, error: null });
  });

  it('turns on without a version while the team was never saved', async () => {
    const { api, store } = setup();
    await store.load('A');
    await store.toggle(true);
    expect(api.save.mock.calls).toEqual([[{ team_id: 'A', enabled: true }]]);
    expect(store.getState().saved).toEqual({ ...on, version: 4 });
  });

  it('turns off with the version of the stored row', async () => {
    const { api, store } = setup(on);
    await store.load('A');
    await store.toggle(false);
    expect(api.save.mock.calls).toEqual([[{ team_id: 'A', enabled: false, expected_version: 3 }]]);
    expect(store.getState().saved?.enabled).toBe(false);
  });

  it('sends nothing for a second click while the first one runs', async () => {
    const { api, store } = setup();
    await store.load('A');
    const wait = deferred<TeamSkillAnalysis>();
    api.save.mockReturnValueOnce(wait.promise);
    const first = store.toggle(true);
    expect(store.getState().saving).toBe(true);
    await store.toggle(true);
    wait.resolve(on);
    await first;
    expect(api.save).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['WRITE_CONFLICT: version differs', 'conflict'],
    ['SKILL_ANALYSIS_MODEL_MISSING: these models are not configured or are off: pair', 'modelMissing'],
    ['internal error', 'other'],
  ])('reads the stored row again after "%s" and keeps the old one meanwhile', async (message, error) => {
    const { api, store } = setup(on);
    await store.load('A');
    const wait = deferred<TeamSkillAnalysis>();
    api.save.mockRejectedValueOnce(refusal(message));
    api.get.mockReturnValueOnce(wait.promise);
    const running = store.toggle(false);
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    // The page stays as it is, with the switch disabled.
    expect(store.getState()).toMatchObject({ saved: on, saving: true, error: null });
    wait.resolve({ ...on, version: 9 });
    await running;
    expect(store.getState()).toMatchObject({ saved: { version: 9 }, saving: false, error });
  });

  it('says nothing when only the answer of a stored change was lost', async () => {
    const { api, store } = setup(on);
    await store.load('A');
    api.save.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    api.get.mockResolvedValueOnce({ ...off, version: 4 });
    await store.toggle(false);
    expect(store.getState()).toMatchObject({ saved: { enabled: false, version: 4 }, saving: false, error: null });
  });

  it('keeps the row that it has when the second read fails', async () => {
    const { api, store } = setup(on);
    await store.load('A');
    api.save.mockRejectedValueOnce(refusal('boom'));
    api.get.mockRejectedValueOnce(refusal('boom'));
    await store.toggle(false);
    expect(store.getState()).toMatchObject({ saved: on, saving: false, error: 'other' });
  });

  it('takes the old message away at the next click', async () => {
    const { api, store } = setup(on);
    await store.load('A');
    api.save.mockRejectedValueOnce(refusal('boom'));
    await store.toggle(false);
    const running = store.toggle(false);
    expect(store.getState().error).toBeNull();
    await running;
  });

  it('says when the row cannot be read, and reads it on the next try', async () => {
    const { api, store } = setup();
    api.get.mockRejectedValueOnce(refusal('boom'));
    await store.load('A');
    expect(store.getState()).toMatchObject({ loadFailed: true, saved: null });
    await store.load('A');
    expect(store.getState()).toMatchObject({ loadFailed: false, saved: off });
  });

  it.each(['get', 'save'] as const)('drops the late %s answer of the earlier team', async (call) => {
    const { api, store } = setup();
    const wait = deferred<TeamSkillAnalysis>();
    if (call === 'get') api.get.mockReturnValueOnce(wait.promise);
    let running = store.load('A');
    if (call === 'save') {
      await running;
      api.save.mockReturnValueOnce(wait.promise);
      running = store.toggle(true);
    }
    await store.load('B');
    wait.resolve(on);
    await running;
    expect(store.getState()).toMatchObject({ teamId: 'B', saved: off, saving: false, error: null });
  });
});

const keys = (rows: { key: string }[]) => rows.map((r) => r.key);
const words = (view: ReturnType<typeof viewOf>) => view.rows.map((r) => [r.key, r.tag.key.replace('sessionAnalysis.tag.', '')]);
const seen = (saved: TeamSkillAnalysis) => {
  const v = viewOf(saved);
  return { status: v.status, disabled: v.switchDisabled, server: v.serverOff, missing: keys(v.missing), stopped: keys(v.stopped) };
};
const quiet = { server: false, missing: [], stopped: [] };

describe('what the page shows', () => {
  it.each<[string, TeamSkillAnalysis, ReturnType<typeof seen>]>([
    ['off and ready', off, { ...quiet, status: 'off', disabled: false }],
    ['off with a missing model', { ...off, models: { ...models, pair: missing } }, { ...quiet, status: 'off', disabled: true, missing: ['pair'] }],
    ['off with a stopped model', { ...off, models: { ...models, pair: stopped('auth') } }, { ...quiet, status: 'off', disabled: false }],
    ['on and ready', on, { ...quiet, status: 'running', disabled: false }],
    ['on with a missing model', { ...on, models: { ...models, judge: missing } }, { ...quiet, status: 'paused', disabled: false, missing: ['judge'] }],
    ['on with a stopped model', { ...on, models: { ...models, pair: stopped('quota') } }, { ...quiet, status: 'paused', disabled: false, stopped: ['pair'] }],
    [
      'on with a missing and a stopped model',
      { ...on, models: { ...models, model: missing, pair: stopped('quota') } },
      { ...quiet, status: 'paused', disabled: false, missing: ['model'], stopped: ['pair'] },
    ],
    [
      'the main switch off over all others: a team that is on can still turn off',
      { ...on, server_enabled: false, sessions: null, models: { ...models, model: missing, pair: stopped('quota') } },
      { status: 'off', disabled: false, server: true, missing: [], stopped: [] },
    ],
    [
      'the main switch off and a team that is off',
      { ...off, server_enabled: false, sessions: null },
      { status: 'off', disabled: true, server: true, missing: [], stopped: [] },
    ],
  ])('for %s', (_name, saved, expected) => {
    expect(seen(saved)).toEqual(expected);
  });

  it('gives the numbers of the sessions only while the team is on and the search runs', () => {
    expect(viewOf(on).sessions).toEqual(sessions);
    expect(viewOf({ ...on, sessions: null }).sessions).toBeNull();
    expect(viewOf({ ...off, sessions }).sessions).toBeNull();
  });

  it('lists the models in the order of the steps, whatever the order of the answer', () => {
    expect(keys(viewOf({ ...off, models: { embedding: ready, group: ready, pair: ready, judge: ready, model: ready } }).rows)).toEqual([
      'model',
      'judge',
      'pair',
      'group',
      'embedding',
    ]);
    // A row follows the answer: a model that the answer does not have is not shown.
    expect(keys(viewOf({ ...off, models: { pair: ready } }).rows)).toEqual(['pair']);
  });

  it('takes the names of the model that splits and of the judge from the card that chooses them', () => {
    const [split, judge] = viewOf(off).rows;
    expect([split!.name, split!.what]).toEqual(['skillModels.step.skill-split.name', 'skillModels.step.skill-split.what']);
    expect([judge!.name, judge!.what]).toEqual(['skillModels.step.skill-judge.name', 'skillModels.step.skill-judge.what']);
  });

  it('names the model of the pair question as its card does, and not as JEV', () => {
    const row = viewOf(off).rows.find((r) => r.key === 'pair')!;
    expect([row.name, row.what]).toEqual(['skillModels.step.skill-pair.name', 'skillModels.step.skill-pair.what']);
    for (const bundle of [en, zh]) expect(Object.keys(bundle).filter((k) => k.startsWith('sessionAnalysis.model.jev'))).toEqual([]);
  });

  it.each([
    ['ready', ready],
    ['missing', missing],
    ['stopped', stopped('quota')],
  ])('names the model that groups equal problems as its card does, when it is %s', (_state, group) => {
    const row = viewOf({ ...on, models: { ...models, group } }).rows.find((r) => r.key === 'group')!;
    expect([row.name, row.what]).toEqual(['skillModels.step.skill-group.name', 'skillModels.step.skill-group.what']);
  });

  it.each([
    ['ready', ready, 'ready'],
    ['missing', missing, 'notSet'],
    ['stopped', stopped('quota'), 'quota'],
  ])('shows a model that the page does not know, when it is %s, last and as another needed model', (_state, extra, word) => {
    const view = viewOf({ ...on, models: { extra, ...models } });
    const last = view.rows.at(-1)!;
    expect(last).toMatchObject({ key: 'extra', name: 'sessionAnalysis.model.other.name', what: null });
    expect(words(view).at(-1)).toEqual(['extra', word]);
    expect(view.status).toBe(extra === ready ? 'running' : 'paused');
    expect(keys(view.missing)).toEqual(extra === missing ? ['extra'] : []);
    expect(keys(view.stopped)).toEqual(word === 'quota' ? ['extra'] : []);
    expect(viewOf({ ...off, models: { ...models, extra } }).switchDisabled).toBe(extra === missing);
  });

  it.each(['auth', 'quota', 'rate_limit', 'limited', 'unreachable', 'level_refused', 'not_found'])('has a word and a sentence for %s', (problem) => {
    const [row] = viewOf({ ...on, models: { pair: stopped(problem) } }).rows;
    expect(row!.tag).toEqual({ tone: 'bad', key: `sessionAnalysis.tag.${problem}` });
    expect(row!.problem).toBe(`sessionAnalysis.problem.${problem}`);
    for (const bundle of [en, zh]) expect([bundle[row!.tag.key], bundle[row!.problem!]]).toEqual([expect.any(String), expect.any(String)]);
  });

  it.each([null, 'a_word_of_a_later_server'])('says only that the model cannot be used for %s', (problem) => {
    const [row] = viewOf({ ...on, models: { pair: stopped(problem) } }).rows;
    expect(row!.tag.key).toBe('sessionAnalysis.tag.stopped');
    expect(row!.problem).toBe('sessionAnalysis.problem.stopped');
    expect(en[row!.problem!]).toBe('This model cannot be used now.');
  });

  it('has the approved line under the switch, word for word', () => {
    expect(viewOf(off).line).toEqual({ key: 'sessionAnalysis.offLine' });
    expect(en['sessionAnalysis.offLine']).toBe('Only sessions that begin after you turn it on are analysed.');
    expect(zh['sessionAnalysis.offLine']).toBe('只有开启之后开始的会话才会被分析。');
    expect(viewOf(on).line).toEqual({ key: 'sessionAnalysis.onSince', since: on.on_since });
    expect(en['sessionAnalysis.onSince']).toBe('On since {{time}}.');
    expect(zh['sessionAnalysis.onSince']).toBe('自 {{time}} 起开启。');
    // The stored value stays on while the server has the feature off.
    expect(viewOf({ ...on, server_enabled: false }).line).toEqual({ key: 'sessionAnalysis.onSince', since: on.on_since });
  });

  it.each([
    ['en-US', en],
    ['zh-CN', zh],
  ])('shows the names of the missing models in bold in %s', (_lang, bundle) => {
    for (const key of ['sessionAnalysis.box.missingOff', 'sessionAnalysis.box.missingOn']) expect(bundle[key]).toContain('<b>{{names}}</b>');
  });

  it('says who adds credit or changes the key when the credit is used up', () => {
    expect(en['sessionAnalysis.problem.quota']).toBe('No credit is left. A System Admin adds credit or changes the key on the {{page}} page.');
    expect(zh['sessionAnalysis.problem.quota']).toBe('额度已用完。请系统管理员充值，或在“{{page}}”页面更换密钥。');
  });

  it('writes a time with day, month, year and time in the language of the page', () => {
    expect(formatTime('2026-12-30T07:05:00.000Z', 'en-US', 'UTC')).toMatch(/^Dec 30, 2026, 7:05\sAM$/);
    expect(formatTime('2026-12-30T07:05:00.000Z', 'zh-CN', 'UTC')).toBe('2026年12月30日 07:05');
  });
});

describe('the menu entry', () => {
  it('is seen by who sees the history of the team, so by no member and no reviewer', () => {
    const ctx = { userRole: 'admin' as const, isSystemAdmin: false, analyticsVisible: false };
    expect(coreVisible('session_analysis', { ...ctx, historyVisible: true })).toBe(true);
    expect(coreVisible('session_analysis', { ...ctx, userRole: 'member', historyVisible: false })).toBe(false);
  });
});

describe('page texts', () => {
  const page = ['index.tsx', 'lib/store.ts']
    .map((f) => readFileSync(join(__dirname, '../../web/src/pages/SessionAnalysisPage', f), 'utf8'))
    .join('\n');
  const used = [...new Set(page.match(/(?<=')(sessionAnalysis|skillModels)\.[A-Za-z0-9_.-]*[A-Za-z0-9_](?=')/g))];
  const own = Object.keys(en).filter((k) => k.startsWith('sessionAnalysis.'));

  it.each([
    ['en-US', en],
    ['zh-CN', zh],
  ])('has every text of the page in %s', (_lang, bundle) => {
    expect(used.length).toBeGreaterThan(20);
    expect([...used, ...own, 'menu.session_analysis', 'menu.desc.session_analysis'].filter((k) => !bundle[k])).toEqual([]);
  });

  it('has the same keys in both languages', () => {
    expect(Object.keys(zh).filter((k) => k.startsWith('sessionAnalysis.'))).toEqual(own);
  });
});
