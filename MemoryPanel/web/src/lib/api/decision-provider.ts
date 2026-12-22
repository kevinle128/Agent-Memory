import { metaPost } from './base';

export interface DecisionProviderConfig {
  configured: boolean;
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  api_key_configured: boolean;
  available_providers: string[];
  version: number | null;
  updated_at: string | null;
}

export interface DecisionProviderInput {
  provider: string;
  endpoint: string;
  model: string;
  api_key: string;
}

export const decisionProviderApi = {
  get: () => metaPost<DecisionProviderConfig>('instance-upstream/decision/get', {}),
  create: (input: DecisionProviderInput) =>
    metaPost<DecisionProviderConfig>('instance-upstream/decision/create', { ...input }),
  update: (input: Partial<DecisionProviderInput> & { expected_version?: number }) =>
    metaPost<DecisionProviderConfig>('instance-upstream/decision/update', { ...input }),
  toggle: (enabled: boolean, expected_version?: number) =>
    metaPost<DecisionProviderConfig>('instance-upstream/decision/toggle', {
      enabled,
      ...(expected_version === undefined ? {} : { expected_version }),
    }),
  remove: () => metaPost<{ deleted: boolean }>('instance-upstream/decision/delete', {}),
};
