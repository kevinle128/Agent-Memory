import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Card, Form, Input, InputNumber, StatusTip, Switch, Tag, Text } from 'tea-component';
import { tea } from '@/lib/tea-bridge';
import {
  embeddingProviderApi,
  type EmbeddingProviderConfig,
} from '@/lib/api/embedding-provider';

interface Props {
  readOnly: boolean;
}

const DEFAULT_ENDPOINT = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'text-embedding-3-small';
const DEFAULT_DIMENSIONS = 1536;

export function EmbeddingProviderCard({ readOnly }: Props) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<EmbeddingProviderConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINT);
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [dimensions, setDimensions] = useState(DEFAULT_DIMENSIONS);
  const [apiKey, setApiKey] = useState('');

  async function reload() {
    setLoading(true);
    try {
      const next = await embeddingProviderApi.get();
      setConfig(next);
      setEndpoint(next.endpoint || DEFAULT_ENDPOINT);
      setModel(next.model || DEFAULT_MODEL);
      setDimensions(next.dimensions || DEFAULT_DIMENSIONS);
    } catch (error) {
      tea.notify.error(error);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function save() {
    if (saving || readOnly || !endpoint.trim() || !model.trim() || dimensions <= 0) return;
    setSaving(true);
    try {
      const next = config?.configured
        ? await embeddingProviderApi.update({
            endpoint: endpoint.trim(),
            model: model.trim(),
            dimensions,
            ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
            expected_version: config.version ?? undefined,
          })
        : await embeddingProviderApi.create({
            provider: 'openai',
            endpoint: endpoint.trim(),
            model: model.trim(),
            dimensions,
            api_key: apiKey.trim(),
          });
      setConfig(next);
      setApiKey('');
      tea.notify.success(t('embeddingProvider.toast.saved'));
    } catch (error) {
      tea.notify.error(error);
    } finally {
      setSaving(false);
    }
  }

  async function toggle(enabled: boolean) {
    if (readOnly || !config) return;
    setSaving(true);
    try {
      setConfig(await embeddingProviderApi.toggle(enabled, config.version ?? undefined));
      tea.notify.success(t(enabled ? 'embeddingProvider.toast.enabled' : 'embeddingProvider.toast.disabled'));
    } catch (error) {
      tea.notify.error(error);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (readOnly || saving) return;
    setSaving(true);
    try {
      await embeddingProviderApi.remove();
      setConfig(null);
      setApiKey('');
      setEndpoint(DEFAULT_ENDPOINT);
      setModel(DEFAULT_MODEL);
      setDimensions(DEFAULT_DIMENSIONS);
      tea.notify.success(t('embeddingProvider.toast.deleted'));
    } catch (error) {
      tea.notify.error(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <Card.Body
        title={t('embeddingProvider.title')}
        subtitle={t('embeddingProvider.subtitle')}
        operation={
          config && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Tag theme={config.enabled ? 'success' : 'default'}>
                {t(config.enabled ? 'embeddingProvider.enabled' : 'embeddingProvider.disabled')}
              </Tag>
              {!readOnly && <Switch value={config.enabled} disabled={saving} onChange={(value) => void toggle(value)} />}
            </div>
          )
        }
      >
        {loading ? (
          <StatusTip status="loading" />
        ) : (
          <>
            {!config?.configured && <Alert type="warning">{t('embeddingProvider.notConfigured')}</Alert>}
            {config?.configured && !config.enabled && <Alert type="warning">{t('embeddingProvider.offNotice')}</Alert>}
            <Form layout="vertical" style={{ marginTop: 12 }}>
              <Form.Item label={t('embeddingProvider.provider')}>
                <Input value="OpenAI" disabled />
              </Form.Item>
              <Form.Item label={t('embeddingProvider.endpoint')} required>
                <Input value={endpoint} onChange={setEndpoint} disabled={readOnly || saving} />
              </Form.Item>
              <Form.Item label={t('embeddingProvider.model')} required>
                <Input value={model} onChange={setModel} disabled={readOnly || saving} />
              </Form.Item>
              <Form.Item label={t('embeddingProvider.dimensions')} required>
                <InputNumber min={1} step={1} hideButton value={dimensions} onChange={setDimensions} disabled={readOnly || saving} />
              </Form.Item>
              <Form.Item label={t('embeddingProvider.apiKey')} extra={t(config?.api_key_configured ? 'embeddingProvider.keyKeep' : 'embeddingProvider.keyHelp')}>
                <Input.Password value={apiKey} onChange={setApiKey} autoComplete="off" disabled={readOnly || saving} placeholder={config?.api_key_configured ? '••••••••' : 'sk-••••'} />
              </Form.Item>
            </Form>
            {config?.configured && <Text theme="weak">{t('embeddingProvider.state', { model: config.model, dimensions: config.dimensions })}</Text>}
            {!readOnly && (
              <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
                <Button type="primary" loading={saving} disabled={!endpoint.trim() || !model.trim() || dimensions <= 0 || (!config?.configured && !apiKey.trim())} onClick={() => void save()}>
                  {t('embeddingProvider.save')}
                </Button>
                {config?.configured && <Button type="error" disabled={saving} onClick={() => void remove()}>{t('embeddingProvider.delete')}</Button>}
              </div>
            )}
          </>
        )}
      </Card.Body>
    </Card>
  );
}
