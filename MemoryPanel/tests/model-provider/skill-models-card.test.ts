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
const get = vi.hoisted(() => vi.fn((_step: string) => new Promise<never>(() => undefined)));
vi.mock('../../web/src/lib/api/skill-models', async (original) => ({
  ...(await original<object>()),
  skillModelsApi: { get, update: vi.fn() },
}));

const viewer = vi.hoisted(() => ({ admin: false }));
const page = vi.hoisted(() => ({ reload: vi.fn(), cards: [] as { kind: string; onSaved?: () => void }[] }));
vi.mock('../../web/src/stores/auth', () => ({ useAuthStore: () => ({ auth: { user: {}, isAdmin: viewer.admin } }) }));
vi.mock('../../web/src/services', () => ({ isGlobalAdmin: () => viewer.admin }));
vi.mock('../../web/src/pages/ModelProviderPage/use-provider-groups', () => ({
  useProviderGroups: () => ({ groups: [], loading: false, error: null, takenNames: () => new Set(), reload: page.reload }),
}));
vi.mock('../../web/src/pages/ModelProviderPage/components/ProviderCard', () => ({
  ProviderCard: (props: { kind: string; onSaved?: () => void }) => {
    page.cards.push(props);
    return null;
  },
}));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

import { ModelProviderPage } from '../../web/src/pages/ModelProviderPage';
import { SkillModelsView, type SkillModelsViewProps } from '../../web/src/pages/ModelProviderPage/components/SkillModelsCard';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import { SKILL_STEPS } from '../../web/src/pages/ModelProviderPage/lib/skill-models';
import { setting, sources, unset } from './skill-models-fixture';

type Props = Partial<SkillModelsViewProps>;

const view = (more: Props = {}) =>
  renderToStaticMarkup(
    createElement(SkillModelsView, {
      settings: { 'skill-split': setting(), 'skill-judge': setting({ model: 'claude-sonnet-5-6' }), 'skill-pair': setting(), 'skill-group': setting() },
      sources,
      drafts: {},
      failures: {},
      summary: null,
      busy: false,
      onChoose: () => undefined,
      onSave: () => undefined,
      onRetry: () => undefined,
      ...more,
    }),
  );

/** The view with one state for the split row; the other rows have nothing to say. */
const split = (value: ReturnType<typeof setting>, more: Props = {}) =>
  view({ settings: { 'skill-split': value, 'skill-judge': setting(), 'skill-pair': setting(), 'skill-group': setting() }, ...more });

const onJev = setting({ source_group_id: 'jev', source_name: 'JEV', model: 'JEV', thinking: 'default' });
/** The view with one state for the pair row. */
const pair = (value: ReturnType<typeof setting>, more: Props = {}) =>
  view({ settings: { 'skill-split': setting(), 'skill-judge': setting(), 'skill-pair': value, 'skill-group': setting() }, ...more });
const selectOf = (html: string, step: string) =>
  new RegExp(`<select[^>]*id="skill-model-${step}"[^>]*>[\\s\\S]*?</select>`).exec(html)![0];

const choice = (source_group_id: string, model: string) => ({ source_group_id, model });
const saveButton = (html: string) => /<button[^>]*>(?:(?!<\/button>).)*skillModels\.sav[\s\S]*?<\/button>/.exec(html)![0];

describe('who sees the card', () => {
  beforeEach(() => {
    get.mockClear();
  });

  it('shows no card to a person who is not a System Admin, and makes no call', () => {
    viewer.admin = false;
    expect(renderToStaticMarkup(createElement(ModelProviderPage))).not.toContain('skillModels.');
    expect(get).not.toHaveBeenCalled();
  });

  it('shows the card to a System Admin and reads each step once', () => {
    viewer.admin = true;
    expect(renderToStaticMarkup(createElement(ModelProviderPage))).toContain('skillModels.title');
    expect(get.mock.calls).toEqual([['skill-split'], ['skill-judge'], ['skill-pair'], ['skill-group']]);
  });

  // A new read of the table is what makes the card read the settings of the steps again.
  it('reads the page again after a save in the JEV card', () => {
    viewer.admin = true;
    page.cards.length = 0;
    renderToStaticMarkup(createElement(ModelProviderPage));
    expect(page.cards.find((card) => card.kind === 'decision')?.onSaved).toBe(page.reload);
  });
});

describe('the card', () => {
  it('has one numbered row for each step, each with a select that has a label', () => {
    const html = view();
    expect(html.match(/<select/g)).toHaveLength(SKILL_STEPS.length);
    expect(html.indexOf('skillModels.step.skill-split.name')).toBeLessThan(html.indexOf('skillModels.step.skill-judge.name'));
    expect(html.indexOf('skillModels.step.skill-judge.name')).toBeLessThan(html.indexOf('skillModels.step.skill-pair.name'));
    expect(html.indexOf('skillModels.step.skill-pair.name')).toBeLessThan(html.indexOf('skillModels.step.skill-group.name'));
    for (const step of SKILL_STEPS) {
      expect(html).toContain(`for="skill-model-${step}"`);
      expect(html).toContain(`id="skill-model-${step}"`);
      expect(html).toContain(`skillModels.step.${step}.what`);
    }
    expect(html).toContain('1. skillModels.step.skill-split.name');
    expect(html).toContain('2. skillModels.step.skill-judge.name');
    expect(html).toContain('3. skillModels.step.skill-pair.name');
    expect(html).toContain('4. skillModels.step.skill-group.name');
    expect(html).not.toContain('role="alert"');
  });

  it('groups the choices by source and names each model with its source', () => {
    const html = view();
    expect(html).toContain('<optgroup label="g-anthropic-source">');
    expect(html).toContain('>claude-haiku-5-5 · g-anthropic-source</option>');
    expect(html).toContain('>claude-sonnet-5-6 · g-openai-source</option>');
    for (const absent of ['off-model', 'claude-unticked', 'claude-withdrawn', 'g-empty-source', 'g-off-source']) {
      expect(html).not.toContain(absent);
    }
  });

  it('selects the saved model', () => {
    expect(view()).toMatch(/selected="">claude-haiku-5-5 · g-anthropic-source</);
  });

  it('leaves the select empty while no model is saved, and suggests the start value', () => {
    const html = split(unset('claude-sonnet-5-6'));
    expect(html).toContain('skillModels.none|model=claude-sonnet-5-6');
    expect(html).toContain('skillModels.choose');
    expect(html).not.toMatch(/selected="">claude-sonnet-5-6 ·/);
  });

  it.each([
    ['a model that is gone', setting({ model: 'claude-old', problem: 'model_missing' }), 'claude-old'],
    ['a source that is gone', setting({ source_group_id: 'gone', source_name: null, problem: 'source_missing' }), 'claude-haiku-5-5'],
  ])('keeps %s in the select, not to be chosen again', (_name, value, model) => {
    const html = split(value);
    expect(html).toContain(`disabled="" selected="">skillModels.gone|model=${model}</option>`);
  });

  it('keeps a saved model of a source that is off, as off', () => {
    const html = split(setting({ source_group_id: 'g-off', source_name: 'g-off-source', model: 'off-model', problem: 'source_off' }));
    expect(html).toContain('disabled="" selected="">off-model · g-off-source · modelProvider.source.off</option>');
  });

  it.each([
    'source_missing',
    'source_off',
    'model_missing',
    'quota',
    'auth',
    'rate_limit',
    'level_refused',
    'not_found',
    'unreachable',
  ])('says what is wrong for %s', (problem) => {
    const html = split(setting({ problem }));
    expect(html).toContain(`skillModels.problem.${problem}|source=g-anthropic-source;model=claude-haiku-5-5`);
    expect(html).toContain('role="alert"');
  });

  it('shows a general text for an unknown problem, never the raw word', () => {
    const html = split(setting({ problem: 'brand_new' }));
    expect(html).toContain('skillModels.problem.unknown');
    expect(html).not.toContain('brand_new');
  });

  it('names a source that is gone by words', () => {
    expect(split(setting({ source_name: null, problem: 'source_missing' }))).toContain('source=skillModels.sourceGone');
  });

  it('does not show the problem of the saved model beside another choice', () => {
    const html = split(setting({ problem: 'quota' }), { drafts: { 'skill-split': choice('g-openai', 'gpt-example') } });
    expect(html).not.toContain('skillModels.problem.');
  });

  it('can save only after a change, and counts the changed rows', () => {
    expect(saveButton(view())).toContain('disabled');
    expect(view()).toContain('skillModels.foot.note');
    const changed = view({ drafts: { 'skill-split': choice('g-openai', 'gpt-example') } });
    expect(saveButton(changed)).not.toContain('disabled');
    expect(changed).toContain('skillModels.foot.changed|count=1');
  });

  it('locks the selects and the button while the test calls run', () => {
    const html = view({ busy: true, drafts: { 'skill-split': choice('g-openai', 'gpt-example') } });
    expect(html.match(/<select[^>]*disabled=""/g)).toHaveLength(SKILL_STEPS.length);
    expect(saveButton(html)).toContain('disabled');
    expect(html).toContain('skillModels.saving');
  });

  it('keeps the new choice of a refused row, says why and names the model that is still used', () => {
    const html = view({
      drafts: { 'skill-judge': choice('g-openai', 'gpt-example') },
      failures: { 'skill-judge': 'SKILL_JUDGE_REJECTED: auth' },
      summary: { saved: 1, failed: 1 },
    });
    expect(html).toMatch(/selected="">gpt-example · g-openai-source</);
    expect(html).toContain('skillModels.notSavedUses|reason=skillModels.fail.auth;model=claude-sonnet-5-6');
    expect(html).toContain('skillModels.foot.part|saved=1;failed=1');
  });

  it('names no model in use when none was saved, or the saved one is gone', () => {
    for (const value of [unset(), setting({ model: 'claude-old' })]) {
      const html = split(value, {
        drafts: { 'skill-split': choice('g-openai', 'gpt-example') },
        failures: { 'skill-split': 'SKILL_JUDGE_REJECTED: timeout' },
      });
      expect(html).toContain('skillModels.notSaved|reason=skillModels.fail.timeout');
    }
  });

  it.each(['auth', 'quota_exhausted', 'rate_limit', 'timeout', 'level_refused', 'bad_request'])(
    'shows the text of a test call that was refused with %s',
    (kind) => {
      expect(view({ failures: { 'skill-split': `SKILL_JUDGE_REJECTED: ${kind}` } })).toContain(`skillModels.fail.${kind}`);
    },
  );

  it('uses the text of a wrong answer form, and then names the model in use', () => {
    expect(view({ failures: { 'skill-split': 'SKILL_JUDGE_REJECTED: bad_form' } })).toContain(
      'skillModels.stillUses|reason=skillModels.fail.bad_form;model=claude-haiku-5-5',
    );
    expect(split(unset(), { failures: { 'skill-split': 'SKILL_JUDGE_REJECTED: bad_form' } })).not.toContain('skillModels.stillUses');
  });

  it('shows a general text for another kind', () => {
    const html = view({ failures: { 'skill-split': 'SKILL_JUDGE_REJECTED: overloaded' } });
    expect(html).toContain('skillModels.fail.other');
    expect(html).not.toContain('overloaded');
  });

  it.each(['SOURCE_NOT_FOUND', 'SOURCE_DISABLED', 'SOURCE_MODEL_NOT_FOUND'])('keeps a text for %s', (code) => {
    expect(view({ failures: { 'skill-split': `${code}: detail` } })).toContain(`reason=skillModels.error.${code}`);
  });

  it('does not say "not saved" for a fault after which the result is not known', () => {
    const html = view({ failures: { 'skill-split': 'socket hang up' } });
    expect(html).toContain('skillModels.error.other|message=socket hang up');
    expect(html).not.toContain('skillModels.notSaved');
  });

  // A later load can show that Core holds the choice after all.
  describe('a failure of a choice that is stored meanwhile', () => {
    const drafts = { 'skill-split': choice('g-openai', 'gpt-example') };
    const failures = { 'skill-split': 'socket hang up' };
    const stored = setting({ source_group_id: 'g-openai', model: 'gpt-example' });

    it('goes away with the line that counts it', () => {
      const html = split(stored, { drafts, failures, summary: { saved: 0, failed: 1 } });
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain('skillModels.foot.part');
      expect(html).toContain('skillModels.foot.saved|count=1');
      expect(saveButton(html)).toContain('disabled');
    });

    it('leaves the other failed row, and counts only that one', () => {
      const html = split(stored, {
        drafts: { ...drafts, 'skill-judge': choice('g-openai', 'gpt-example') },
        failures: { ...failures, 'skill-judge': 'SKILL_JUDGE_REJECTED: auth' },
        summary: { saved: 0, failed: 2 },
      });
      expect(html.match(/role="alert"/g)).toHaveLength(1);
      expect(html).toContain('skillModels.foot.part|saved=1;failed=1');
    });
  });

  it('says how many steps were saved', () => {
    expect(view({ summary: { saved: 2, failed: 0 } })).toContain('skillModels.foot.saved|count=2');
  });
});

describe('JEV as the model of the pair question', () => {
  const entry = '<optgroup label="JEV">';

  it('is one more group at the end of the list of the pair row, and of no other row', () => {
    const html = view();
    const list = selectOf(html, 'skill-pair');
    expect(list).toMatch(/<optgroup label="JEV"><option value="[^"]*">JEV<\/option><\/optgroup><\/select>$/);
    for (const step of ['skill-split', 'skill-judge', 'skill-group']) expect(selectOf(html, step)).not.toContain(entry);
  });

  it('is there with no source of the table too', () => {
    expect(selectOf(view({ sources: [] }), 'skill-pair')).toContain(entry);
  });

  it('is shown as the saved choice, and can be saved over a model and back', () => {
    const list = selectOf(pair(onJev), 'skill-pair');
    expect(list).toMatch(/selected="">JEV<\/option>/);
    expect(list).not.toContain('skillModels.gone');
    expect(saveButton(pair(onJev))).toContain('disabled');
    expect(saveButton(pair(onJev, { drafts: { 'skill-pair': choice('g-openai', 'gpt-example') } }))).not.toContain('disabled');
    expect(saveButton(view({ drafts: { 'skill-pair': choice('jev', 'JEV') } }))).not.toContain('disabled');
  });

  it('says that JEV is not set up when Save is refused, and names the model still in use', () => {
    const html = view({
      drafts: { 'skill-pair': choice('jev', 'JEV') },
      failures: { 'skill-pair': 'DECISION_PROVIDER_NOT_CONFIGURED: detail' },
    });
    expect(html).toContain('skillModels.notSavedUses|reason=skillModels.error.DECISION_PROVIDER_NOT_CONFIGURED;model=claude-haiku-5-5');
  });

  it.each(['source_missing', 'source_off', 'auth'])('names no model in use while the saved JEV has %s', (problem) => {
    const html = pair(setting({ ...onJev, problem }), {
      drafts: { 'skill-pair': choice('g-openai', 'gpt-example') },
      failures: { 'skill-pair': 'SKILL_JUDGE_REJECTED: auth' },
    });
    expect(html).toContain('skillModels.notSaved|reason=skillModels.fail.auth');
  });

  it('names JEV as still in use while it works', () => {
    const html = pair(onJev, {
      drafts: { 'skill-pair': choice('g-openai', 'gpt-example') },
      failures: { 'skill-pair': 'SKILL_JUDGE_REJECTED: auth' },
    });
    expect(html).toContain('skillModels.notSavedUses|reason=skillModels.fail.auth;model=JEV');
  });

  it('has the text for a limit that can be the credit or the number of calls', () => {
    expect(pair(setting({ ...onJev, problem: 'limited' }))).toContain('skillModels.problem.limited|source=JEV;model=JEV');
  });
});

describe('texts', () => {
  const en = enUS as Record<string, string>;
  const zh = zhCN as Record<string, string>;
  const file = (name: string) => readFileSync(new URL(`../../web/src/pages/ModelProviderPage/${name}`, import.meta.url), 'utf8');
  const used = [
    ...[...`${file('components/SkillModelsCard.tsx')}${file('lib/skill-models.ts')}`.matchAll(/'((?:skillModels|modelProvider|subscriptionPool)\.[\w.-]+)'/g)].map((m) => m[1]!),
    ...SKILL_STEPS.flatMap((s) => [`skillModels.step.${s}.name`, `skillModels.step.${s}.what`]),
    ...['source_missing', 'source_off', 'model_missing', 'quota', 'auth', 'rate_limit', 'level_refused', 'not_found', 'unreachable', 'limited', 'unknown'].map((p) => `skillModels.problem.${p}`),
    ...['auth', 'quota_exhausted', 'rate_limit', 'timeout', 'level_refused', 'bad_request', 'bad_form', 'other'].map((k) => `skillModels.fail.${k}`),
    ...['SOURCE_NOT_FOUND', 'SOURCE_DISABLED', 'SOURCE_MODEL_NOT_FOUND', 'DECISION_PROVIDER_NOT_CONFIGURED', 'other'].map((c) => `skillModels.error.${c}`),
  ];

  it.each([['en-US', en], ['zh-CN', zh]])('has every text in %s', (_name, texts) => {
    expect(used.filter((key) => !texts[key])).toEqual([]);
  });

  it('has the same texts in both languages, and none that is not used', () => {
    const keys = (texts: Record<string, string>) => Object.keys(texts).filter((k) => k.startsWith('skillModels.')).sort();
    expect(keys(zh)).toEqual(keys(en));
    expect(keys(en).filter((k) => !used.includes(k))).toEqual([]);
  });

  it('keeps of the old judge texts only the level names, which the session page shows', () => {
    for (const texts of [en, zh]) {
      expect(Object.keys(texts).filter((k) => k.startsWith('skillJudge.') && !k.startsWith('skillJudge.level.'))).toEqual([]);
    }
    expect(en['skillJudge.level.default']).toBe('Chosen by the model (no level sent)');
    expect(zh['skillJudge.level.default']).toBe('由模型决定（不发送强度）');
  });
});

/** The sentences of the approved form of the card, with the values filled in. */
describe('the agreed wording', () => {
  const fill = (text: string, values: Record<string, string | number>) =>
    Object.entries(values).reduce((out, [name, value]) => out.replace(`{{${name}}}`, String(value)), text);
  const say = (texts: Record<string, string>, key: string, values: Record<string, string | number> = {}) =>
    fill(texts[`skillModels.${key}`]!, values);
  const sentences = (texts: Record<string, string>) => [
    say(texts, 'title'),
    say(texts, 'about'),
    say(texts, 'step.skill-split.name'),
    say(texts, 'step.skill-split.what'),
    say(texts, 'step.skill-judge.name'),
    say(texts, 'step.skill-judge.what'),
    say(texts, 'step.skill-pair.name'),
    say(texts, 'step.skill-pair.what'),
    say(texts, 'step.skill-group.name'),
    say(texts, 'step.skill-group.what'),
    say(texts, 'choose'),
    say(texts, 'none', { model: 'M' }),
    say(texts, 'problem.quota', { source: 'S' }),
    say(texts, 'problem.model_missing', { model: 'M' }),
    say(texts, 'gone', { model: 'M' }),
    say(texts, 'notSavedUses', { reason: say(texts, 'fail.auth'), model: 'M' }),
    say(texts, 'notSaved', { reason: say(texts, 'fail.auth') }),
    say(texts, 'error.DECISION_PROVIDER_NOT_CONFIGURED'),
    say(texts, 'fail.bad_form'),
    say(texts, 'foot.note'),
    say(texts, 'foot.changed', { count: 2 }),
    say(texts, 'foot.saved', { count: 2 }),
    say(texts, 'foot.part', { saved: 1, failed: 1 }),
    say(texts, 'save'),
    say(texts, 'saving'),
  ];

  it('is the agreed English', () => {
    expect(sentences(enUS as Record<string, string>)).toEqual([
      'Model for each step of the skill feature',
      'Shared by all teams. When a team turns the feature on, these steps run with the models that you choose here.',
      'Split sessions into tasks',
      'Splits a session, writes a summary of each task, names the groups.',
      'Judge a skill use',
      'Was the task done, and did the agent follow the skill.',
      'Confirm repeated work',
      'Are two tasks the same kind of work.',
      'Group equal problems of a skill',
      'Joins judgements that name the same problem.',
      'Choose a model',
      'No model chosen. Teams cannot turn this feature on. Suggested: M.',
      'Source S has no credit left. This step waits and loses no work. It goes on by itself after you add credit, or choose another model.',
      'Model M is no longer in the source. This step waits. Choose another model.',
      'M · no longer there',
      'The test call failed: the source refused the key. This step was not saved and still uses M.',
      'The test call failed: the source refused the key. This step was not saved.',
      'JEV is not set up or is off. Set it up in the JEV card, then save again.',
      'This model does not answer in the form that this step needs. This step was not saved. Choose another model.',
      'Save makes one very short test call for each step that you changed.',
      'Changed steps, not saved: 2. Save makes one very short test call for each step that you changed.',
      'Saved steps: 2.',
      'Saved steps: 1. Not saved: 1. See the red text.',
      'Save',
      'Testing…',
    ]);
  });

  it('is the agreed Chinese', () => {
    expect(sentences(zhCN as Record<string, string>)).toEqual([
      '技能功能各步骤使用的模型',
      '所有团队共用。团队开启该功能后，这些步骤会使用您在此选择的模型。',
      '将会话拆分为任务',
      '拆分会话、撰写任务摘要、为分组命名。',
      '评判技能使用',
      '任务是否完成，智能体是否遵循技能。',
      '确认重复工作',
      '两个任务是否属于同一类工作。',
      '合并技能的相同问题',
      '将指出同一问题的评判合并。',
      '选择模型',
      '未选择模型。团队无法开启该功能。建议：M。',
      '来源 S 的额度已用完。此步骤正在等待，不会丢失任何工作。充值后会自动继续，也可以选择其他模型。',
      '来源中已没有模型 M。此步骤正在等待，请选择其他模型。',
      'M · 已不存在',
      '测试调用失败：来源拒绝了密钥。此步骤未保存，仍使用 M。',
      '测试调用失败：来源拒绝了密钥。此步骤未保存。',
      'JEV 尚未设置或已停用。请在 JEV 卡片中完成设置，然后重新保存。',
      '该模型未按此步骤要求的格式回答。此步骤未保存，请选择其他模型。',
      '保存时，每个更改过的步骤会进行一次很短的测试调用。',
      '已更改 2 个步骤，尚未保存。保存时，每个更改过的步骤会进行一次很短的测试调用。',
      '已保存 2 个步骤。',
      '已保存 1 个步骤，1 个未保存，请查看红色提示。',
      '保存',
      '正在测试…',
    ]);
  });

  it('shows the real state of a limit, a wrong model or address and a fault', () => {
    const problem = (name: string) => (enUS as Record<string, string>)[`skillModels.problem.${name}`];
    expect(problem('rate_limit')).toContain('goes on by itself. There is nothing to buy.');
    expect(problem('not_found')).toContain('does not know this model, or its address is wrong');
    expect(problem('unreachable')).toContain('does not answer or reports a fault');
  });
});
