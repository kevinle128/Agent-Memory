import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Card, Form, Input, Select, StatusTip, Tag, Text } from 'tea-component';
import { tea } from '@/lib/tea-bridge';
import { decisionProviderApi, type DecisionProviderConfig } from '@/lib/api/decision-provider';
import { sourceErrorMessage } from '@/lib/source-error';

function reportError(error: unknown) {
  const message = sourceErrorMessage(error);
  tea.notify.error(message ?? error);
}

export function DecisionProviderCard() {
  const { t } = useTranslation();
  const [config, setConfig] = useState<DecisionProviderConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState('jev');
  const [endpoint, setEndpoint] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');

  async function reload() {
    setLoading(true);
    try {
      const next = await decisionProviderApi.get();
      setConfig(next);
      setProvider(next.provider || next.available_providers[0] || 'jev');
      setEndpoint(next.endpoint);
      setModel(next.model);
      setEditing(!next.configured);
    } catch (error) {
      reportError(error);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function save() {
    if (
      saving ||
      !provider.trim() ||
      !endpoint.trim() ||
      !model.trim() ||
      (!config?.configured && !apiKey.trim())
    )
      return;
    setSaving(true);
    try {
      const next = config?.configured
        ? await decisionProviderApi.update({
            provider: provider.trim(),
            endpoint: endpoint.trim(),
            model: model.trim(),
            ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
            expected_version: config.version ?? undefined,
          })
        : await decisionProviderApi.create({
            provider: provider.trim(),
            endpoint: endpoint.trim(),
            model: model.trim(),
            api_key: apiKey.trim(),
          });
      setConfig(next);
      setProvider(next.provider);
      setEndpoint(next.endpoint);
      setModel(next.model);
      setEditing(false);
      tea.notify.success(t('decisionProvider.toast.saved'));
    } catch (error) {
      reportError(error);
    } finally {
      setApiKey('');
      setSaving(false);
    }
  }

  async function toggle(enabled: boolean) {
    if (saving || !config) return;
    setSaving(true);
    try {
      setConfig(await decisionProviderApi.toggle(enabled, config.version ?? undefined));
      tea.notify.success(
        t(enabled ? 'decisionProvider.toast.enabled' : 'decisionProvider.toast.disabled'),
      );
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (saving) return;
    const confirmed = await tea.confirm({
      message: t('decisionProvider.delete.confirm'),
      okText: t('decisionProvider.delete'),
      cancelText: t('modelProvider.cancel'),
    });
    if (!confirmed) return;
    setSaving(true);
    try {
      await decisionProviderApi.remove();
      setConfig(null);
      setProvider('jev');
      setEndpoint('');
      setModel('');
      setEditing(true);
      tea.notify.success(t('decisionProvider.toast.deleted'));
    } catch (error) {
      reportError(error);
    } finally {
      setApiKey('');
      setSaving(false);
    }
  }

  const options = (config?.available_providers ?? ['jev']).map((value) => ({ value, text: value }));

  return (
    <Card>
      <Card.Body
        title={t('decisionProvider.title')}
        subtitle={t('decisionProvider.subtitle')}
        operation={
          !loading && (
            <Tag theme={config?.enabled ? 'success' : 'default'}>
              {t(config?.enabled ? 'decisionProvider.enabled' : 'decisionProvider.disabled')}
            </Tag>
          )
        }
      >
        {loading ? (
          <StatusTip status="loading" />
        ) : (
          <>
            {!config?.configured && (
              <Alert type="warning">{t('decisionProvider.notConfigured')}</Alert>
            )}
            {config?.configured && !config.enabled && (
              <Alert type="warning">{t('decisionProvider.offNotice')}</Alert>
            )}
            {editing ? (
              <Form layout="vertical" style={{ marginTop: 12 }}>
                <Form.Item label={t('decisionProvider.provider')} required>
                  <Select
                    value={provider}
                    onChange={setProvider}
                    options={options}
                    disabled={saving}
                  />
                </Form.Item>
                <Form.Item label={t('decisionProvider.endpoint')} required>
                  <Input value={endpoint} onChange={setEndpoint} disabled={saving} />
                </Form.Item>
                <Form.Item label={t('decisionProvider.model')} required>
                  <Input value={model} onChange={setModel} disabled={saving} />
                </Form.Item>
                <Form.Item
                  label={t('decisionProvider.apiKey')}
                  extra={t(
                    config?.api_key_configured
                      ? 'decisionProvider.keyKeep'
                      : 'decisionProvider.keyHelp',
                  )}
                >
                  <Input.Password
                    value={apiKey}
                    onChange={setApiKey}
                    autoComplete="off"
                    disabled={saving}
                  />
                </Form.Item>
              </Form>
            ) : (
              <Form layout="vertical" style={{ marginTop: 12 }}>
                <Form.Item label={t('decisionProvider.provider')}>
                  <Input value={provider} disabled />
                </Form.Item>
                <Form.Item label={t('decisionProvider.endpoint')}>
                  <Input value={endpoint} disabled />
                </Form.Item>
                <Form.Item label={t('decisionProvider.model')}>
                  <Input value={model} disabled />
                </Form.Item>
                <Form.Item label={t('decisionProvider.apiKey')}>
                  <Text theme="weak">{t('decisionProvider.keySet')}</Text>
                </Form.Item>
              </Form>
            )}
            {config?.configured && !editing && (
              <Text theme="weak">{t('decisionProvider.state', { model: config.model })}</Text>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              {editing ? (
                <>
                  <Button
                    type="primary"
                    loading={saving}
                    disabled={
                      !provider.trim() ||
                      !endpoint.trim() ||
                      !model.trim() ||
                      (!config?.configured && !apiKey.trim())
                    }
                    onClick={() => void save()}
                  >
                    {t('decisionProvider.save')}
                  </Button>
                  {config?.configured && (
                    <Button disabled={saving} onClick={() => setEditing(false)}>
                      {t('modelProvider.cancel')}
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <Button disabled={saving} onClick={() => setEditing(true)}>
                    {t('decisionProvider.edit')}
                  </Button>
                  <Button disabled={saving} onClick={() => void toggle(!config?.enabled)}>
                    {t(config?.enabled ? 'decisionProvider.turnOff' : 'decisionProvider.turnOn')}
                  </Button>
                  <Button type="error" disabled={saving} onClick={() => void remove()}>
                    {t('decisionProvider.delete')}
                  </Button>
                </>
              )}
            </div>
          </>
        )}
      </Card.Body>
    </Card>
  );
}
