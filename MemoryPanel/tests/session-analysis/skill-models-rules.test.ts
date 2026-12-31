import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import {
  changedRows,
  choiceGroups,
  SKILL_STEPS,
  saveRows,
  suggestedDrafts,
} from '../../web/src/pages/SessionAnalysisPage/lib/skill-models';
import { model, setting, source, sources, unset } from './skill-models-fixture';

const choice = (source_group_id: string, model: string) => ({ source_group_id, model });
const settings = {
  'skill-split': setting(),
  'skill-judge': setting({ model: 'claude-sonnet-5-6' }),
  'skill-pair': setting(),
  'skill-group': setting(),
  'skill-author': setting({ model: 'claude-opus-5-6' }),
};

describe('rows', () => {
  it('has the split, the judge, the pair question, the grouping and then the suggestions', () => {
    expect(SKILL_STEPS.map((entry) => [entry.step, entry.model])).toEqual([['skill-split', 'model'], ['skill-judge', 'judge'], ['skill-pair', 'pair'], ['skill-group', 'group'], ['skill-author', 'author']]);
  });
});

describe('choices', () => {
  it('groups the selected and available models of the sources that are on', () => {
    expect(choiceGroups(sources).map((g) => [g.source.group_id, g.models])).toEqual([
      ['g-anthropic', ['claude-haiku-5-5', 'claude-sonnet-5-6']],
      ['g-openai', ['gpt-example', 'claude-sonnet-5-6']],
    ]);
  });
});

describe('changed rows', () => {
  it('has only the rows with another choice than the saved one', () => {
    const drafts = {
      'skill-split': choice('g-anthropic', 'claude-haiku-5-5'),
      'skill-judge': choice('g-openai', 'claude-sonnet-5-6'),
    };
    expect(changedRows(settings, drafts, sources)).toEqual([{ step: 'skill-judge', choice: drafts['skill-judge'] }]);
  });

  it('counts the first choice of a step with no saved model', () => {
    const drafts = { 'skill-split': choice('g-anthropic', 'claude-sonnet-5-6') };
    expect(changedRows({ ...settings, 'skill-split': unset() }, drafts, sources)).toHaveLength(1);
  });

  it('takes JEV, which is no source of the table, for the pair question only', () => {
    const jev = choice('jev', 'JEV');
    expect(changedRows(settings, { 'skill-split': jev, 'skill-judge': jev, 'skill-pair': jev, 'skill-group': jev }, sources)).toEqual([
      { step: 'skill-pair', choice: jev },
    ]);
  });

  it('does not send a choice that is gone meanwhile', () => {
    expect(changedRows(settings, { 'skill-split': choice('g-off', 'off-model') }, sources)).toEqual([]);
  });
});

describe('save', () => {
  const rows = [
    { step: 'skill-split' as const, choice: choice('g-openai', 'gpt-example') },
    { step: 'skill-judge' as const, choice: choice('g-openai', 'claude-sonnet-5-6') },
  ];

  it('sends one update for each row at the same time, and keeps good and bad apart', async () => {
    const answer = setting({ source_group_id: 'g-openai', model: 'gpt-example' });
    const waiting: (() => void)[] = [];
    const update = vi.fn(
      (step: string) =>
        new Promise<typeof answer>((resolve, reject) => {
          waiting.push(() => (step === 'skill-split' ? resolve(answer) : reject(new Error('SKILL_JUDGE_REJECTED: auth'))));
        }),
    );
    const get = vi.fn();
    const result = saveRows(rows, update, get);
    expect(update.mock.calls).toEqual(rows.map((r) => [r.step, r.choice]));
    waiting.forEach((finish) => finish());
    expect(await result).toEqual({
      saved: { 'skill-split': answer },
      failures: { 'skill-judge': 'SKILL_JUDGE_REJECTED: auth' },
    });
  });

  describe('a fault after which the result is not known', () => {
    const [row] = rows;
    const stored = setting({ source_group_id: 'g-openai', model: 'gpt-example' });
    const lost = async () => {
      throw new Error('timeout');
    };

    it('counts the row as saved when Core holds the choice', async () => {
      const get = vi.fn(async () => stored);
      expect(await saveRows([row!], lost, get)).toEqual({ saved: { 'skill-split': stored }, failures: {} });
      expect(get.mock.calls).toEqual([['skill-split']]);
    });

    it.each([
      ['another model', setting()],
      ['no model', unset('gpt-example')],
    ])('keeps the failure when Core holds %s', async (_name, value) => {
      expect(await saveRows([row!], lost, async () => value)).toEqual({ saved: {}, failures: { 'skill-split': 'timeout' } });
    });

    it('keeps the failure of the save when the setting cannot be read either', async () => {
      const get = vi.fn(async () => {
        throw new Error('still down');
      });
      expect(await saveRows([row!], lost, get)).toEqual({ saved: {}, failures: { 'skill-split': 'timeout' } });
    });

    it.each(['SKILL_JUDGE_REJECTED: timeout', 'SOURCE_NOT_FOUND: gone', 'SOURCE_DISABLED: off', 'SOURCE_MODEL_NOT_FOUND: no', 'DECISION_PROVIDER_NOT_CONFIGURED: off'])(
      'does not read again after the refusal %s, which is certain',
      async (message) => {
        const get = vi.fn(async () => stored);
        const refused = async () => {
          throw new Error(message);
        };
        expect(await saveRows([row!], refused, get)).toEqual({ saved: {}, failures: { 'skill-split': message } });
        expect(get).not.toHaveBeenCalled();
      },
    );
  });

  it('sends three updates for three rows, and one refused row does not stop the other two', async () => {
    const three = [...rows, { step: 'skill-group' as const, choice: choice('g-openai', 'gpt-example') }];
    const answer = setting({ source_group_id: 'g-openai', model: 'gpt-example' });
    const update = vi.fn(async (step: string) => {
      if (step === 'skill-judge') throw new Error('SKILL_JUDGE_REJECTED: auth');
      return answer;
    });
    expect(await saveRows(three, update, vi.fn())).toEqual({
      saved: { 'skill-split': answer, 'skill-group': answer },
      failures: { 'skill-judge': 'SKILL_JUDGE_REJECTED: auth' },
    });
    expect(update.mock.calls).toEqual(three.map((r) => [r.step, r.choice]));
  });

});

describe('the suggested set', () => {
  const empty = { 'skill-split': unset(), 'skill-judge': unset(), 'skill-pair': unset(), 'skill-group': unset(), 'skill-author': unset() };

  it('fills each empty step with the suggested model of the first source that offers it', () => {
    expect(suggestedDrafts(empty, {}, sources)).toEqual({
      'skill-split': choice('g-anthropic', 'claude-haiku-5-5'),
      'skill-judge': choice('g-anthropic', 'claude-sonnet-5-6'),
      'skill-pair': choice('g-anthropic', 'claude-haiku-5-5'),
      'skill-group': choice('g-anthropic', 'claude-haiku-5-5'),
    });
  });

  it('fills the suggestions with their model, when a source offers it', () => {
    const withOpus = [...sources, source('g-opus', { source_models: [model('claude-opus-5-6')] })];
    expect(suggestedDrafts(empty, {}, withOpus)['skill-author']).toEqual(choice('g-opus', 'claude-opus-5-6'));
  });

  it('changes nothing where each step shows the suggested model', () => {
    expect(suggestedDrafts(settings, {}, sources)).toEqual({});
  });

  it('takes the draft as the shown choice, keeps its source when that offers the model, and replaces JEV', () => {
    const drafts = { 'skill-judge': choice('g-openai', 'gpt-example'), 'skill-pair': choice('jev', 'JEV') };
    expect(suggestedDrafts(settings, drafts, sources)).toEqual({
      'skill-judge': choice('g-openai', 'claude-sonnet-5-6'),
      'skill-pair': choice('g-anthropic', 'claude-haiku-5-5'),
    });
  });

  it('leaves a step whose suggested model no source offers', () => {
    const onlyOpenai = sources.filter((source) => source.group_id === 'g-openai');
    expect(Object.keys(suggestedDrafts(empty, {}, onlyOpenai))).toEqual(['skill-judge']);
  });

  it('has the start values of Core as its models', () => {
    const file = new URL('../../../MemoryCore/src/metadata/config/metadata_config_params.json', import.meta.url);
    const rows: { module: string; params: { param_value: string }[] }[] = [];
    const collect = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') {
        if ('module' in node && 'params' in node) rows.push(node as (typeof rows)[number]);
        else Object.values(node).forEach(collect);
      }
    };
    collect(JSON.parse(readFileSync(file, 'utf8')));
    for (const { step, suggested } of SKILL_STEPS) {
      const row = rows.find((r) => r.module === step.replace('-', '_'))!;
      expect(JSON.parse(row.params[0]!.param_value).model, step).toBe(suggested);
    }
  });

  it.each([['en-US', enUS], ['zh-CN', zhCN]])('has the texts of each step in %s', (_lang, bundle) => {
    const texts = bundle as Record<string, string>;
    for (const { step } of SKILL_STEPS) {
      expect([texts[`skillModels.step.${step}.name`], texts[`skillModels.step.${step}.what`]]).toEqual([expect.any(String), expect.any(String)]);
    }
  });
});
