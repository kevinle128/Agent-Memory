/**
 * One external service of Memory Core (decision or embedding) as a compact card. Add and Edit open a
 * drawer with the form. The key is typed there, sent once and never shown again.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Drawer, Form, Input, InputNumber, Select, StatusTip } from 'tea-component';
import { tea } from '@/lib/tea-bridge';
import { decisionProviderApi } from '@/lib/api/decision-provider';
import { embeddingProviderApi } from '@/lib/api/embedding-provider';
import { differentOrigin } from '@/lib/model-source';
import { sourceErrorMessage } from '@/lib/source-error';

type Kind = 'decision' | 'embedding';

interface ProviderConfig {
  configured: boolean;
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  dimensions?: number;
  version: number | null;
}

interface Fields {
  provider: string;
  endpoint: string;
  model: string;
  dimensions: number;
}

const KINDS = {
  decision: {
    name: 'JEV',
    icon: 'J',
    defaults: {
      provider: 'jev',
      endpoint: 'https://api.typesafe.ai/v1/systemone',
      model: 'jev-latest',
      dimensions: 0,
    },
  },
  embedding: {
    name: 'OpenAI',
    icon: '◎',
    defaults: {
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1',
      model: 'text-embedding-3-small',
      dimensions: 1536,
    },
  },
} satisfies Record<Kind, { name: string; icon: string; defaults: Fields }>;

function fetchConfig(kind: Kind): Promise<ProviderConfig> {
  return kind === 'decision' ? decisionProviderApi.get() : embeddingProviderApi.get();
}

function saveConfig(
  kind: Kind,
  config: ProviderConfig | null,
  fields: Fields,
  key: string,
): Promise<ProviderConfig> {
  const { dimensions, ...base } = fields;
  if (config?.configured) {
    const change = {
      ...base,
      ...(key ? { api_key: key } : {}),
      expected_version: config.version ?? undefined,
    };
    return kind === 'decision'
      ? decisionProviderApi.update(change)
      : embeddingProviderApi.update({ ...change, dimensions });
  }
  return kind === 'decision'
    ? decisionProviderApi.create({ ...base, api_key: key })
    : embeddingProviderApi.create({ ...base, dimensions, api_key: key });
}

interface ProviderCardProps {
  kind: Kind;
  readOnly: boolean;
  onSaved?: () => void;
}

export function ProviderCard({ kind, readOnly, onSaved }: ProviderCardProps) {
  const { t } = useTranslation();
  const { name, icon, defaults } = KINDS[kind];
  const api = kind === 'decision' ? decisionProviderApi : embeddingProviderApi;
  const [config, setConfig] = useState<ProviderConfig | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState<Fields | null>(null);
  const [apiKey, setApiKey] = useState('');

  const load = useCallback(async () => {
    setState('loading');
    try {
      setConfig(await fetchConfig(kind));
      setState('ready');
    } catch {
      setState('failed');
    }
  }, [kind]);

  useEffect(() => {
    void load();
  }, [load]);

  const configured = !!config?.configured;

  function open() {
    setApiKey('');
    setFields(
      config?.configured
        ? {
            provider: config.provider,
            endpoint: config.endpoint,
            model: config.model,
            dimensions: config.dimensions || defaults.dimensions,
          }
        : { ...defaults },
    );
  }

  function close() {
    setFields(null);
    setApiKey('');
  }

  async function run(work: () => Promise<ProviderConfig | null>, done: string) {
    if (busy) return;
    setBusy(true);
    try {
      setConfig(await work());
      onSaved?.();
      close();
      tea.notify.success(t(done));
    } catch (error) {
      tea.notify.error(sourceErrorMessage(error) ?? error);
    } finally {
      setBusy(false);
    }
  }

  const newAddress = !!fields && configured && differentOrigin(config!.endpoint, fields.endpoint);
  const valid =
    !!fields &&
    !!fields.endpoint.trim() &&
    !!fields.model.trim() &&
    (kind === 'decision' || fields.dimensions > 0) &&
    ((configured && !newAddress) || !!apiKey.trim());

  const save = () =>
    fields &&
    valid &&
    run(
      () =>
        saveConfig(
          kind,
          config,
          { ...fields, endpoint: fields.endpoint.trim(), model: fields.model.trim() },
          apiKey.trim(),
        ),
      `providerCard.${kind}.saved`,
    );

  const toggle = () =>
    run(
      () => api.toggle(!config?.enabled, config?.version ?? undefined),
      config?.enabled ? `providerCard.${kind}.off` : `providerCard.${kind}.on`,
    );

  async function remove() {
    const confirmed = await tea.confirm({
      message: t(`providerCard.${kind}.removeConfirm`),
      okText: t('providerCard.remove'),
      cancelText: t('modelProvider.cancel'),
    });
    if (!confirmed) return;
    await run(async () => {
      await api.remove();
      return null;
    }, `providerCard.${kind}.removed`);
  }

  const status = config?.enabled ? 'on' : configured ? 'off' : 'none';
  const facts =
    kind === 'decision'
      ? [
          ['providerCard.provider', configured ? name : '—'],
          ['providerCard.model', config?.model || '—'],
        ]
      : [
          ['providerCard.model', config?.model || '—'],
          ['providerCard.dimensions', config?.dimensions || '—'],
        ];

  return (
    <section className="_memory-pc-card" aria-label={t(`providerCard.${kind}.title`)}>
      <div className="_memory-pc-head">
        <span className={`_memory-pc-icon _is-${kind}`} aria-hidden="true">
          {icon}
        </span>
        <div className="_memory-pc-name">
          <p>{t(`providerCard.${kind}.title`)}</p>
          <h3>{name}</h3>
        </div>
        {state === 'ready' && (
          <span className={`_memory-pc-status _is-${status}`}>
            {t(`providerCard.status.${status}`)}
          </span>
        )}
      </div>
      <p className="_memory-pc-about">{t(`providerCard.${kind}.about`)}</p>
      {state === 'ready' ? (
        <dl className="_memory-pc-facts">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{t(String(label))}</dt>
              <dd title={String(value)}>{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <StatusTip
          status={state === 'loading' ? 'loading' : 'error'}
          errorText={t('modelProvider.loadFailed')}
          onRetry={() => void load()}
          retryText={t('subscriptionPool.retry')}
        />
      )}
      <div className="_memory-pc-foot">
        <span>{t('providerCard.keyHidden')}</span>
        {!readOnly && state === 'ready' && (
          <div>
            {configured ? (
              <>
                <Button type="link" disabled={busy} onClick={() => void remove()}>
                  {t('providerCard.remove')}
                </Button>
                <Button disabled={busy} onClick={() => void toggle()}>
                  {t(config?.enabled ? 'providerCard.turnOff' : 'providerCard.turnOn')}
                </Button>
                <Button type="primary" disabled={busy} onClick={open}>
                  {t('providerCard.edit')}
                </Button>
              </>
            ) : (
              <Button type="primary" onClick={open}>
                {t(`providerCard.${kind}.add`)}
              </Button>
            )}
          </div>
        )}
      </div>

      <Drawer
        visible={!!fields}
        size="m"
        title={t(configured ? `providerCard.${kind}.edit` : `providerCard.${kind}.add`)}
        onClose={() => {
          if (!busy) close();
        }}
        destroyOnClose
        showMask
        footer={
          <div className="_memory-pc-drawer-foot">
            <Button disabled={busy} onClick={close}>
              {t('modelProvider.cancel')}
            </Button>
            <Button type="primary" loading={busy} disabled={!valid} onClick={() => void save()}>
              {t('providerCard.save')}
            </Button>
          </div>
        }
      >
        {fields && (
          <Form layout="vertical" className="_memory-pc-form">
            <Form.Item label={t('providerCard.provider')}>
              <Select
                appearance="button"
                matchButtonWidth
                size="full"
                value={fields.provider}
                options={[{ value: defaults.provider, text: name }]}
                disabled
              />
            </Form.Item>
            <Form.Item
              label={t('providerCard.endpoint')}
              required
              extra={t(kind === 'embedding' ? 'providerCard.embedding.endpointHelp' : 'providerCard.endpointHelp')}
            >
              <Input
                size="full"
                value={fields.endpoint}
                onChange={(endpoint) => setFields({ ...fields, endpoint })}
                disabled={busy}
              />
            </Form.Item>
            <Form.Item label={t('providerCard.model')} required>
              <Input
                size="full"
                value={fields.model}
                onChange={(model) => setFields({ ...fields, model })}
                disabled={busy}
              />
            </Form.Item>
            {kind === 'embedding' && (
              <Form.Item label={t('providerCard.dimensions')} required>
                <InputNumber
                  min={1}
                  step={1}
                  hideButton
                  value={fields.dimensions}
                  onChange={(dimensions) => setFields({ ...fields, dimensions })}
                  disabled={busy}
                />
              </Form.Item>
            )}
            <Form.Item
              label={t('providerCard.apiKey')}
              required={!configured || newAddress}
              extra={t(newAddress ? 'providerCard.keyNewAddress' : configured ? 'providerCard.keyKeep' : 'providerCard.keyHelp')}
            >
              <Input.Password
                size="full"
                value={apiKey}
                onChange={setApiKey}
                autoComplete="off"
                disabled={busy}
              />
            </Form.Item>
            {config && configured && !config.enabled && (
              <Alert type="warning">{t('providerCard.saveTurnsOn')}</Alert>
            )}
          </Form>
        )}
      </Drawer>
    </section>
  );
}
