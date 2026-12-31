import type { ProviderGroup, SourceModel } from '../../web/src/lib/api/model-providers';
import type { SkillModelSetting } from '../../web/src/lib/api/skill-models';

export const model = (id: string, more: Partial<SourceModel> = {}) =>
  ({ id, display_name: id, enabled: true, available: true, ...more }) as SourceModel;

export const source = (group_id: string, more: Partial<ProviderGroup> = {}) =>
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
  source('g-openai', { source_models: [model('gpt-example'), model('claude-sonnet-5-6')] }),
  source('g-off', { source_enabled: false, source_models: [model('off-model')] }),
  source('g-empty', { source_models: [model('never-ticked', { enabled: false })] }),
];

export const setting = (more: Partial<SkillModelSetting> = {}): SkillModelSetting => ({
  configured: true,
  source_group_id: 'g-anthropic',
  source_name: 'g-anthropic-source',
  model: 'claude-haiku-5-5',
  thinking: 'medium',
  problem: null,
  ...more,
});

export const unset = (model = 'claude-sonnet-5-6') =>
  setting({ configured: false, source_group_id: '', source_name: null, model });
