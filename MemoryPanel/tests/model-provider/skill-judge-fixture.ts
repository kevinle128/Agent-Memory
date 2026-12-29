import type { ProviderGroup, SourceModel } from '../../web/src/lib/api/model-providers';
import type { SkillJudgeSetting } from '../../web/src/lib/api/skill-judge';

const model = (id: string, more: Partial<SourceModel> = {}) =>
  ({ id, display_name: id, enabled: true, available: true, ...more }) as SourceModel;

const source = (group_id: string, more: Partial<ProviderGroup> = {}) =>
  ({
    group_id,
    mode: 'custom_unified',
    source_name: `${group_id}-source`,
    source_provider: 'custom',
    enabled: true,
    source_enabled: true,
    source_models: [],
    ...more,
  }) as ProviderGroup;

export const sources: ProviderGroup[] = [
  source('g-anthropic', {
    source_models: [
      model('claude-haiku-5-5'),
      model('claude-sonnet-5-6'),
      model('claude-unticked', { enabled: false }),
      model('claude-withdrawn', { available: false }),
    ],
  }),
  source('g-openai', { source_models: [model('gpt-example')] }),
  source('g-off', { source_enabled: false, source_models: [model('off-model')] }),
];

export const setting = (more: Partial<SkillJudgeSetting> = {}): SkillJudgeSetting => ({
  configured: true,
  enabled: true,
  source_group_id: 'g-anthropic',
  source_name: 'g-anthropic-source',
  model: 'claude-haiku-5-5',
  thinking: 'high',
  problem: null,
  levels: {
    'g-anthropic': ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    'g-openai': ['default', 'low', 'medium', 'high', 'xhigh'],
  },
  ...more,
});
