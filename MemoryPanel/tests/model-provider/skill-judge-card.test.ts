import { readFileSync } from 'node:fs';
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Echo the key and its parameters so the markup shows which text each part uses.
vi.mock('../../web/node_modules/react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key,
  }),
}));
// A static render runs no effects. This one runs them at once, so that the calls of the card are seen.
vi.mock('../../web/node_modules/react', async (original) => ({
  ...(await original<object>()),
  useEffect: (effect: () => unknown) => void effect(),
}));
// Stubs, so that a static render shows every option of a list and runs no effect of the UI library.
vi.mock('../../web/node_modules/tea-component', async (original) => {
  const { createElement: el } = await import('../../web/node_modules/react');
  type P = Record<string, any>;
  const box = (p: P) => el('div', null, p.title, p.subtitle, p.operation, p.label, p.children, p.extra);
  return {
    ...(await original<object>()),
    Alert: box,
    Button: (p: P) => el('button', { disabled: p.disabled }, p.children),
    Card: Object.assign(box, { Body: box }),
    Drawer: () => null,
    Form: Object.assign(box, { Item: box }),
    Select: (p: P) =>
      el('select', { disabled: p.disabled }, p.options.map((o: P) => el('option', { key: o.value, value: o.value, disabled: o.disabled }, o.text))),
    StatusTip: () => null,
  };
});
const get = vi.hoisted(() => vi.fn(() => new Promise<never>(() => undefined)));
vi.mock('../../web/src/lib/api/skill-judge', async (original) => ({
  ...(await original<object>()),
  skillJudgeApi: { get, update: vi.fn(), toggle: vi.fn() },
}));

const viewer = vi.hoisted(() => ({ admin: false }));
vi.mock('../../web/src/stores/auth', () => ({ useAuthStore: () => ({ auth: { user: {}, isAdmin: viewer.admin } }) }));
vi.mock('../../web/src/services', () => ({ isGlobalAdmin: () => viewer.admin }));
vi.mock('../../web/src/pages/ModelProviderPage/use-provider-groups', () => ({
  useProviderGroups: () => ({ groups: [], loading: false, error: null, takenNames: () => new Set(), reload: vi.fn() }),
}));
vi.mock('../../web/src/pages/ModelProviderPage/components/ProviderCard', () => ({ ProviderCard: () => null }));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

import { ModelProviderPage } from '../../web/src/pages/ModelProviderPage';
import { SkillJudgeForm, SkillJudgeView } from '../../web/src/pages/ModelProviderPage/components/SkillJudgeCard';
import { openDraft } from '../../web/src/pages/ModelProviderPage/lib/skill-judge';
import { SKILL_JUDGE_PROBLEMS, type SkillJudgeSetting } from '../../web/src/lib/api/skill-judge';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import { setting, sources } from './skill-judge-fixture';

const view = (value: SkillJudgeSetting) =>
  renderToStaticMarkup(createElement(SkillJudgeView, { setting: value, busy: false, onToggle: () => undefined, onEdit: () => undefined }));

const form = (value: SkillJudgeSetting, error: string | null = null, now = sources) =>
  renderToStaticMarkup(
    createElement(SkillJudgeForm, {
      setting: value,
      sources: now,
      draft: openDraft(value),
      busy: false,
      error,
      onChange: () => undefined,
    }),
  );

describe('who sees the card', () => {
  beforeEach(() => { get.mockClear(); });

  it('shows no card to a person who is not a System Admin, and makes no call', () => {
    viewer.admin = false;
    expect(renderToStaticMarkup(createElement(ModelProviderPage))).not.toContain('skillJudge.');
    expect(get).not.toHaveBeenCalled();
  });

  it('shows the card to a System Admin and reads the setting once', () => {
    viewer.admin = true;
    expect(renderToStaticMarkup(createElement(ModelProviderPage))).toContain('skillJudge.title');
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('the card', () => {
  it('shows an enabled setting with its source, model and level', () => {
    const html = view(setting());
    for (const text of ['providerCard.status.on', 'g-anthropic-source', 'claude-haiku-5-5', 'skillJudge.level.high', 'providerCard.turnOff', 'providerCard.edit']) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('skillJudge.problem.');
    expect(html).not.toContain('skillJudge.offNote');
  });

  it('says what off means, with no problem box', () => {
    const html = view(setting({ enabled: false, problem: 'auth' }));
    expect(html).toContain('providerCard.status.off');
    expect(html).toContain('providerCard.turnOn');
    expect(html).toContain('skillJudge.offNote');
    expect(html).not.toContain('skillJudge.problem.');
  });

  it('has no on/off button before a source is saved', () => {
    const html = view(setting({ configured: false, enabled: false, source_group_id: '', source_name: null }));
    expect(html).toContain('providerCard.status.none');
    expect(html).toContain('providerCard.edit');
    expect(html).not.toContain('providerCard.turnO');
    expect(html).not.toContain('skillJudge.offNote');
  });

  it.each(SKILL_JUDGE_PROBLEMS)(
    'says what is wrong and what to do for %s',
    (problem) => {
      const html = view(setting({ problem }));
      expect(html).toContain('skillJudge.status.cannot');
      expect(html).toContain(`skillJudge.problem.${problem}.title`);
      expect(html).toContain(`skillJudge.problem.${problem}.text`);
    },
  );

  it('names the source and the readable level that it has no more', () => {
    expect(view(setting({ problem: 'level_missing', thinking: 'max' }))).toContain(
      'skillJudge.problem.level_missing.title|source=g-anthropic-source;model=claude-haiku-5-5;level=skillJudge.level.max',
    );
  });

  it('shows a general text for an unknown problem and the raw word for an unknown level', () => {
    const html = view(setting({ problem: 'brand_new' as never, thinking: 'turbo' }));
    expect(html).toContain('skillJudge.problem.unknown.title');
    expect(html).toContain('turbo');
    expect(html).not.toContain('skillJudge.level.turbo');
  });

  it('shows a model id with a slash in the card', () => {
    expect(view(setting({ model: 'vendor/model-name-with-a-very-long-suffix' }))).toContain('vendor/model-name-with-a-very-long-suffix');
  });

  it('says that a removed source is gone', () => {
    expect(view(setting({ source_name: null, problem: 'source_missing' }))).toContain('skillJudge.sourceGone');
  });
});

describe('the drawer', () => {
  it('shows a source that is off as off, and no model of another source', () => {
    const html = form(setting());
    expect(html).toContain('<option value="g-off" disabled="">g-off-source · modelProvider.provider.other · modelProvider.source.off</option>');
    expect(html).not.toContain('off-model');
    expect(html).not.toContain('gpt-example');
  });

  it('shows a saved model that is gone as gone', () => {
    expect(form(setting({ model: 'claude-old' }))).toContain('skillJudge.gone|name=claude-old');
  });

  it('shows a saved source that is gone as gone', () => {
    expect(form(setting({ source_group_id: 'gone', source_name: null }))).toContain('skillJudge.gone|name=skillJudge.sourceGone');
  });

  it('shows a saved level that the source has no more as gone, not to be chosen again', () => {
    const html = form(setting({ source_group_id: 'g-openai', model: 'gpt-example', thinking: 'max' }));
    expect(html).toContain('<option value="max" disabled="">skillJudge.gone|name=skillJudge.level.max</option>');
  });

  it.each([
    ['off', setting({ source_group_id: 'g-off', model: 'off-model', thinking: 'max' })],
    ['gone', setting({ source_group_id: 'gone', source_name: null, thinking: 'max' })],
  ])('shows no gone level for a source that is %s, because its levels are not known', (_name, value) => {
    expect(form(value)).not.toContain('name=skillJudge.level.max');
  });

  // The table is read again at once, the setting only after: its levels can be of an older table.
  it.each([
    ['off', sources.map((g) => (g.group_id === 'g-openai' ? { ...g, source_enabled: false } : g))],
    ['gone', sources.filter((g) => g.group_id !== 'g-openai')],
  ])('shows no gone level for a source that the table now has %s', (_name, now) => {
    const value = setting({ source_group_id: 'g-openai', model: 'gpt-example', thinking: 'max' });
    expect(form(value, null, now)).not.toContain('name=skillJudge.level.max');
  });

  it('shows the login box for a rejected login', () => {
    expect(form(setting({ problem: 'auth' }))).toContain('skillJudge.loginFailed');
    expect(form(setting(), 'SKILL_JUDGE_REJECTED: auth')).toContain('skillJudge.loginFailed');
  });

  it.each([
    'SOURCE_NOT_FOUND',
    'SOURCE_DISABLED',
    'SOURCE_MODEL_NOT_FOUND',
    'SKILL_JUDGE_LEVEL_INVALID',
    'SKILL_JUDGE_REJECTED',
    'SKILL_JUDGE_NOT_CONFIGURED',
  ])('keeps the values and shows a text for %s', (code) => {
    const html = form(setting(), `${code}: timeout`);
    expect(html).toContain(code === 'SKILL_JUDGE_REJECTED' ? 'skillJudge.error.rejected.timeout' : `skillJudge.error.${code}`);
    expect(html).toContain('claude-haiku-5-5');
    expect(html).toContain('skillJudge.note');
  });

  it.each([
    ['quota_exhausted', 'quota_exhausted'],
    ['auth', 'auth'],
    ['timeout', 'timeout'],
    ['level_refused', 'level_refused'],
    ['bad_request', 'other'],
    ['brand_new', 'other'],
  ])('shows the text of a test call rejected with %s', (kind, text) => {
    expect(form(setting(), `SKILL_JUDGE_REJECTED: ${kind}`)).toContain(`skillJudge.error.rejected.${text}`);
  });

  it('shows the message of another error', () => {
    expect(form(setting(), 'boom')).toContain('skillJudge.error.other|message=boom');
  });
});

describe('texts', () => {
  const en = enUS as Record<string, string>;
  const zh = zhCN as Record<string, string>;
  const codes = ['SOURCE_NOT_FOUND', 'SOURCE_DISABLED', 'SOURCE_MODEL_NOT_FOUND', 'SKILL_JUDGE_LEVEL_INVALID', 'rejected.quota_exhausted', 'rejected.auth', 'rejected.timeout', 'rejected.level_refused', 'rejected.other', 'SKILL_JUDGE_NOT_CONFIGURED', 'other'];
  const problems = [...SKILL_JUDGE_PROBLEMS, 'unknown'];
  const levels = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
  const source = ['components/SkillJudgeCard.tsx', 'lib/skill-judge.ts']
    .map((file) => readFileSync(new URL(`../../web/src/pages/ModelProviderPage/${file}`, import.meta.url), 'utf8'))
    .join('');
  const used = [
    ...[...source.matchAll(/'((?:skillJudge|providerCard|modelProvider|subscriptionPool)\.[\w.]+)'/g)].map((m) => m[1]!),
    ...codes.map((code) => `skillJudge.error.${code}`),
    ...problems.flatMap((p) => [`skillJudge.problem.${p}.title`, `skillJudge.problem.${p}.text`]),
    ...levels.map((level) => `skillJudge.level.${level}`),
  ];

  it.each([['en-US', en], ['zh-CN', zh]])('has every text in %s', (_name, texts) => {
    expect(used.filter((key) => !texts[key])).toEqual([]);
  });

  it('names the default level as the choice of the model, not as a high level', () => {
    expect(en['skillJudge.level.default']).toBe('Chosen by the model (no level sent)');
    expect(zh['skillJudge.level.default']).toBe('由模型决定（不发送强度）');
  });

  it('has the same judge texts in both languages', () => {
    const keys = (texts: Record<string, string>) => Object.keys(texts).filter((k) => k.startsWith('skillJudge.')).sort();
    expect(keys(zh)).toEqual(keys(en));
  });
});
