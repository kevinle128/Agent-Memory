/** Card and drawer of the model that judges skill uses; only a System Admin gets them. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Drawer, Form, Select, StatusTip } from 'tea-component';
import { tea } from '@/lib/tea-bridge';
import { ApiError } from '@/lib/api/base';
import type { ProviderGroup } from '@/lib/api/model-providers';
import { skillJudgeApi, type SkillJudgeInput, type SkillJudgeSetting } from '@/lib/api/skill-judge';
import { presetOf } from '@/lib/model-source';
import {
  apiSources,
  canSave,
  cardStatus,
  createSaver,
  errorText,
  levelText,
  levelsOf,
  modelsOf,
  openDraft,
  pickModel,
  pickSource,
  problemName,
  rejectedKind,
  sourceChoices,
} from '../lib/skill-judge';

const STATUS = {
  on: 'providerCard.status.on',
  off: 'providerCard.status.off',
  none: 'providerCard.status.none',
  error: 'skillJudge.status.cannot',
};

const messageOf = (error: unknown) =>
  error instanceof ApiError ? error.rawMessage ?? error.message : String((error as Error)?.message ?? error);

interface ViewProps {
  setting: SkillJudgeSetting | 'loading' | 'failed';
  busy: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onRetry?: () => void;
}

export function SkillJudgeView({ setting, busy, onToggle, onEdit, onRetry }: ViewProps) {
  const { t } = useTranslation();
  const s = typeof setting === 'string' ? null : setting;
  const status = s && cardStatus(s);
  const source = s && (s.configured ? s.source_name ?? t('skillJudge.sourceGone') : '—');
  const facts = s
    ? [
        ['skillJudge.source', source],
        ['providerCard.model', s.model],
        ['skillJudge.level', levelText(t, s.thinking)],
      ]
    : [];
  const problem = status === 'error' ? problemName(s!.problem!) : null;

  return (
    <section className="_memory-pc-card _is-wide" aria-label={t('skillJudge.title')}>
      <div className="_memory-pc-head">
        <span className="_memory-pc-icon _is-judge" aria-hidden="true">✓</span>
        <div className="_memory-pc-name">
          <p>{t('skillJudge.title')}</p>
          <h3>{s?.model ?? '—'}</h3>
        </div>
        {status && <span className={`_memory-pc-status _is-${status}`}>{t(STATUS[status])}</span>}
      </div>
      <p className="_memory-pc-about">{t('skillJudge.about')}</p>
      {s ? (
        <dl className="_memory-pc-facts _is-three">
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{t(label!)}</dt>
              <dd title={value!}>{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <StatusTip
          status={setting === 'loading' ? 'loading' : 'error'}
          errorText={t('modelProvider.loadFailed')}
          onRetry={onRetry}
          retryText={t('subscriptionPool.retry')}
        />
      )}
      {problem && (
        <div className="_memory-pc-problem" role="alert">
          <b>{t(`skillJudge.problem.${problem}.title`, { source, model: s!.model, level: levelText(t, s!.thinking) })}</b>{' '}
          {t(`skillJudge.problem.${problem}.text`)}
        </div>
      )}
      <div className="_memory-pc-foot">
        <span>
          {t('skillJudge.keyNote')}
          {status === 'off' && ` ${t('skillJudge.offNote')}`}
        </span>
        {s && (
          <div>
            {s.configured && (
              <Button disabled={busy} onClick={onToggle}>
                {t(s.enabled ? 'providerCard.turnOff' : 'providerCard.turnOn')}
              </Button>
            )}
            <Button type="primary" disabled={busy} onClick={onEdit}>
              {t('providerCard.edit')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

interface FormProps {
  setting: SkillJudgeSetting;
  sources: readonly ProviderGroup[];
  draft: SkillJudgeInput;
  busy: boolean;
  error: string | null;
  onChange: (draft: SkillJudgeInput) => void;
}

export function SkillJudgeForm({ setting, sources, draft, busy, error, onChange }: FormProps) {
  const { t } = useTranslation();
  const models = modelsOf(sources, draft.source_group_id);
  const levels = levelsOf(setting, draft.source_group_id);
  const gone = (name: string) => ({ text: t('skillJudge.gone', { name }), disabled: true });
  const badLogin = setting.problem === 'auth' && draft.source_group_id === setting.source_group_id;

  const choices = sourceChoices(sources, setting);
  const sourceOptions = choices.map(({ group, off }) => {
    const provider = presetOf(group.source_provider || 'custom').label || t('modelProvider.provider.other');
    const note = off
      ? ` · ${t('modelProvider.source.off')}`
      : setting.problem === 'auth' && group.group_id === setting.source_group_id
        ? ` · ${t('skillJudge.loginNote')}`
        : '';
    return { value: group.group_id, text: `${group.source_name} · ${provider}${note}`, disabled: off };
  });
  if (draft.source_group_id && !sources.some((g) => g.group_id === draft.source_group_id)) {
    sourceOptions.unshift({ value: draft.source_group_id, ...gone(setting.source_name ?? t('skillJudge.sourceGone')) });
  }
  const modelOptions = models.map((id) => ({ value: id, text: id, disabled: false }));
  if (draft.model && !models.includes(draft.model)) modelOptions.unshift({ value: draft.model, ...gone(draft.model) });

  const levelOptions = levels.map((level) => ({ value: level, text: levelText(t, level), disabled: false }));
  // `levels` can be older than `sources`, so only a source that is on now can have lost a level.
  const sourceOn = choices.some((c) => c.group.group_id === draft.source_group_id && !c.off);
  if (draft.model && sourceOn && !levels.includes(draft.thinking)) {
    levelOptions.unshift({ value: draft.thinking, ...gone(levelText(t, draft.thinking)) });
  }

  return (
    <Form layout="vertical" className="_memory-pc-form _memory-pc-judge-form">
      <Form.Item label={t('skillJudge.source')} extra={t('skillJudge.sourceHelp')}>
        <Select
          appearance="button"
          matchButtonWidth
          size="full"
          placeholder={t('skillJudge.chooseSource')}
          value={draft.source_group_id}
          options={sourceOptions}
          disabled={busy}
          onChange={(id) => onChange(pickSource(draft, id))}
        />
      </Form.Item>
      {(badLogin || rejectedKind(error ?? '') === 'auth') && <Alert type="error">{t('skillJudge.loginFailed')}</Alert>}
      <Form.Item label={t('providerCard.model')} extra={t('skillJudge.modelHelp')}>
        <Select
          appearance="button"
          matchButtonWidth
          size="full"
          placeholder={t('skillJudge.modelPlaceholder')}
          value={draft.model}
          options={modelOptions}
          disabled={busy}
          onChange={(model) => onChange(pickModel(setting, draft, model))}
        />
      </Form.Item>
      <Form.Item label={t('skillJudge.level')} extra={t('skillJudge.levelHelp')}>
        <Select
          appearance="button"
          matchButtonWidth
          size="full"
          placeholder={t(draft.model ? 'skillJudge.chooseSource' : 'skillJudge.chooseModel')}
          value={draft.model ? draft.thinking : ''}
          options={levelOptions}
          disabled={busy || !draft.model}
          onChange={(thinking) => onChange({ ...draft, thinking })}
        />
      </Form.Item>
      {error && <Alert type="error">{errorText(t, error)}</Alert>}
      <Alert type="warning">{t('skillJudge.note')}</Alert>
    </Form>
  );
}

interface CardProps {
  groups: readonly ProviderGroup[];
  loading: boolean;
}

export function SkillJudgeCard({ groups, loading }: CardProps) {
  const { t } = useTranslation();
  const [setting, setSetting] = useState<SkillJudgeSetting | 'loading' | 'failed'>('loading');
  const [draft, setDraft] = useState<SkillJudgeInput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = useRef(createSaver()).current;
  // Only the newest answer may write the setting.
  const seq = useRef(0);
  const sources = apiSources(groups);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const value = await skillJudgeApi.get();
      if (mine === seq.current) setSetting(value);
    } catch {
      if (mine === seq.current) setSetting('failed');
    }
  }, []);

  // `groups` is new after each change in the table, and a change can give or solve a problem.
  useEffect(() => {
    if (!loading) void load();
  }, [groups, loading, load]);

  function write(send: () => Promise<SkillJudgeSetting>, done: string, failed: (message: string) => void) {
    return save(send, {
      busy: setBusy,
      saved: (value) => {
        seq.current++;
        setSetting(value);
        setDraft(null);
        tea.notify.success(t(done));
      },
      failed: (e) => failed(messageOf(e)),
    });
  }

  const current = typeof setting === 'string' ? null : setting;

  return (
    <>
      <SkillJudgeView
        setting={setting}
        busy={busy}
        onRetry={() => {
          setSetting('loading');
          void load();
        }}
        onToggle={() =>
          current &&
          void write(
            () => skillJudgeApi.toggle(!current.enabled),
            current.enabled ? 'skillJudge.turnedOff' : 'skillJudge.turnedOn',
            (message) => tea.notify.error(errorText(t, message)),
          )
        }
        onEdit={() => {
          if (!current) return;
          setError(null);
          setDraft(openDraft(current));
        }}
      />
      <Drawer
        visible={!!draft}
        size="m"
        title={t('skillJudge.edit')}
        onClose={() => {
          if (!busy) setDraft(null);
        }}
        destroyOnClose
        showMask
        footer={
          <div className="_memory-pc-drawer-foot">
            <Button disabled={busy} onClick={() => setDraft(null)}>
              {t('modelProvider.cancel')}
            </Button>
            <Button
              type="primary"
              loading={busy}
              disabled={!current || !draft || !canSave(current, sources, draft)}
              onClick={() => {
                if (!draft) return;
                setError(null);
                void write(() => skillJudgeApi.update(draft), 'skillJudge.saved', setError);
              }}
            >
              {t('skillJudge.save')}
            </Button>
          </div>
        }
      >
        {current && draft && (
          <SkillJudgeForm
            setting={current}
            sources={sources}
            draft={draft}
            busy={busy}
            error={error}
            onChange={(next) => {
              setError(null);
              setDraft(next);
            }}
          />
        )}
      </Drawer>
    </>
  );
}
