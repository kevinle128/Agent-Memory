import { metaPost } from './base';

export interface EmbeddingProviderConfig {
  configured: boolean;
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  dimensions: number;
  api_key_configured: boolean;
  available_providers: string[];
  version: number | null;
  updated_at: string | null;
}

export interface EmbeddingProviderInput {
  provider: string;
  endpoint: string;
  model: string;
  dimensions: number;
  api_key: string;
}

export const embeddingProviderApi = {
  get: () => metaPost<EmbeddingProviderConfig>('instance-upstream/embedding/get', {}),
  create: (input: EmbeddingProviderInput) =>
    metaPost<EmbeddingProviderConfig>('instance-upstream/embedding/create', { ...input }),
  update: (input: Partial<EmbeddingProviderInput> & { expected_version?: number }) =>
    metaPost<EmbeddingProviderConfig>('instance-upstream/embedding/update', { ...input }),
  toggle: (enabled: boolean, expected_version?: number) =>
    metaPost<EmbeddingProviderConfig>('instance-upstream/embedding/toggle', {
      enabled,
      ...(expected_version === undefined ? {} : { expected_version }),
    }),
  remove: () => metaPost<{ deleted: boolean }>('instance-upstream/embedding/delete', {}),
};
