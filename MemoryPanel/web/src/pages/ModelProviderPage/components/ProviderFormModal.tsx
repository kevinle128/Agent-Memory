/**
 * ProviderFormModal — creates or edits an API-key model source: provider, base URL, key, formats
 * and the source name. The name is proposed by Core and editable until the first save, because it
 * is part of every model id that clients send. Clients are chosen on the API Key page, not here.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Checkbox, Input, Modal, Select } from 'tea-component';
import { tea } from '@/lib/tea-bridge';
import { modelProvidersApi, type ProviderGroup, type SourceFormat } from '@/lib/api/model-providers';
import {
  PROVIDER_PRESETS,
  SOURCE_FORMATS,
  differentOrigin,
  presetOf,
  toggleInList,
  validateSourceName,
} from '@/lib/model-source';
import { sourceErrorCode, sourceErrorMessage, STALE_SOURCE_CODES } from '@/lib/source-error';
import { SourceNameField } from '@/components/model-source/SourceNameField';

interface Props {
  /** The source to edit, as it was when the form opened. Left out to add one. */
  group?: ProviderGroup;
  /** Source names that other groups and the pools already hold. */
  takenNames: ReadonlySet<string>;
  onClose: () => void;
  /** Called after the source is saved and its model read ran. */
  onSaved: () => Promise<void>;
  /** Called when the source changed or disappeared after the form opened. */
  onStale: () => void;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <div className="_memory-mp-label">{label}</div>
      <div className="_memory-mp-ctrl">{children}</div>
    </>
  );
}

export function ProviderFormModal({ group, takenNames, onClose, onSaved, onStale }: Props) {
  const { t } = useTranslation();
  const first = PROVIDER_PRESETS[0]!;
  // A stored provider without a preset shows as "other" and is sent only when the person picks another one.
  const storedSlug = group ? presetOf(group.source_provider || 'custom').slug : first.slug;
  const [slug, setSlug] = useState(storedSlug);
  const [baseUrl, setBaseUrl] = useState(group?.base_url ?? first.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [formats, setFormats] = useState<SourceFormat[]>(group?.source_formats ?? [first.format]);
  const [sourceName, setSourceName] = useState(group?.source_name ?? '');
  const [suggestion, setSuggestion] = useState('');
  const [saving, setSaving] = useState(false);
  const suggestionRef = useRef('');

  // Propose a source name for the provider. An untouched name follows the proposal.
  useEffect(() => {
    if (group) return;
    let live = true;
    modelProvidersApi.suggestSourceName('api', slug).then(
      (name) => {
        if (!live) return;
        // Read the old proposal now: the state updater below runs later, after the ref changes.
        const previous = suggestionRef.current;
        suggestionRef.current = name;
        setSuggestion(name);
        setSourceName((cur) => (cur === '' || cur === previous ? name : cur));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [group, slug]);

  function onProviderChange(next: string) {
    // Picking the shown entry again must not replace the address with the preset one.
    if (next === slug) return;
    const preset = presetOf(next);
    setSlug(next);
    setBaseUrl(preset.baseUrl);
    setFormats([preset.format]);
  }

  const problem = useMemo(() => validateSourceName(sourceName, takenNames), [sourceName, takenNames]);
  // An edit keeps the stored name, and the stored key while the address keeps its origin.
  const newAddress = !!group?.api_key_configured && differentOrigin(group.base_url, baseUrl);
  const missing = !baseUrl.trim() || formats.length === 0 || (newAddress && !apiKey.trim())
    || (!group && (!apiKey.trim() || problem !== null));

  async function save() {
    if (missing || saving) return;
    setSaving(true);
    try {
      const saved = group ? await update(group) : await create();
      // A failed read of the model list is stored on the group, not thrown.
      await modelProvidersApi.refresh(saved.group_id).catch(() => undefined);
      tea.notify.success(t(group ? 'modelProvider.toast.updated' : 'modelProvider.toast.created', { name: sourceName }));
      await onSaved();
    } catch (e) {
      const message = sourceErrorMessage(e);
      if (message) tea.notify.error(message);
      else tea.notify.error(e);
      const code = sourceErrorCode(e);
      if (group && code && STALE_SOURCE_CODES.has(code)) onStale();
      else setSaving(false);
    }
  }

  function create() {
    return modelProvidersApi.create({
      // The group needs its own unique name; the source name is unique by construction.
      name: sourceName,
      agents: [],
      mode: 'custom_unified',
      base_url: baseUrl.trim(),
      api_key: apiKey.trim(),
      source_name: sourceName,
      source_provider: slug,
      source_formats: formats,
      source_enabled: true,
    });
  }

  function update(stored: ProviderGroup) {
    const key = apiKey.trim();
    return modelProvidersApi.update({
      group_id: stored.group_id,
      expected_version: stored.version,
      base_url: baseUrl.trim(),
      source_formats: formats,
      // No property keeps the stored key; Core clears it on an empty string.
      ...(key ? { api_key: key } : {}),
      ...(slug !== storedSlug ? { source_provider: slug } : {}),
    });
  }

  return (
    <Modal visible size="l" caption={t(group ? 'modelProvider.edit.title' : 'modelProvider.add.title')} onClose={onClose} disableEscape={saving}>
      <Modal.Body>
        <div className="_memory-mp-form">
          <Row label={t('modelProvider.form.provider')}>
            <Select
              appearance="button"
              size="m"
              value={slug}
              onChange={onProviderChange}
              options={PROVIDER_PRESETS.map((p) => ({ value: p.slug, text: p.label || t('modelProvider.provider.other') }))}
            />
          </Row>
          <Row label={t('modelProvider.form.baseUrl')}>
            <Input
              value={baseUrl}
              onChange={setBaseUrl}
              size="l"
              placeholder="https://example-provider.internal/v1"
              className="_memory-ms-mono"
            />
          </Row>
          <Row label={t('modelProvider.form.apiKey')}>
            <Input.Password value={apiKey} onChange={setApiKey} size="l" autoComplete="off" placeholder="sk-••••" />
            <div className="_memory-ms-help">{t(newAddress ? 'providerCard.keyNewAddress' : group ? 'providerCard.keyKeep' : 'modelProvider.form.keyHelp')}</div>
          </Row>
          <Row label={t('modelProvider.form.formats')}>
            <div className="_memory-mp-tags" style={{ gap: 16 }}>
              {SOURCE_FORMATS.map((f) => (
                <Checkbox key={f} value={formats.includes(f)} onChange={(v) => setFormats(toggleInList(formats, f, v) as SourceFormat[])}>
                  {t(`modelSource.format.${f}`)}
                </Checkbox>
              ))}
            </div>
            <div className="_memory-ms-help">{t('modelProvider.form.formatsHelp')}</div>
          </Row>
          <Row label={t('modelProvider.form.sourceName')}>
            <SourceNameField
              value={sourceName}
              onChange={setSourceName}
              saved={!!group}
              taken={takenNames}
              suggestion={suggestion}
              exampleModel=""
            />
          </Row>
        </div>
        <div className="_memory-ms-help" style={{ marginTop: 12 }}>{t('modelProvider.add.afterSave')}</div>
      </Modal.Body>
      <Modal.Footer>
        <Button type="primary" loading={saving} disabled={missing || saving} onClick={() => void save()}>
          {t('modelProvider.save')}
        </Button>
        <Button disabled={saving} onClick={onClose}>{t('modelProvider.cancel')}</Button>
      </Modal.Footer>
    </Modal>
  );
}
