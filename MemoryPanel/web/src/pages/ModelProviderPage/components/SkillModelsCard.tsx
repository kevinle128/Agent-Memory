/** Card that chooses a model for each step of the skill feature; only a System Admin gets it. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Select, StatusTip } from 'tea-component';
import type { ProviderGroup } from '@/lib/api/model-providers';
import {
  skillModelsApi,
  type SkillModelChoice,
  type SkillModelSetting,
} from '@/lib/api/skill-models';
import {
  apiSources,
  changedRows,
  choiceGroups,
  createSaver,
  isOffered,
  isOn,
  JEV_CHOICE,
  rowNotice,
  savedChoice,
  saveRows,
  SKILL_STEPS,
  standingFailure,
  type PerStep,
  type SkillStep,
} from '../lib/skill-models';

type Settings = Record<SkillStep, SkillModelSetting>;

interface Summary {
  saved: number;
  failed: number;
}

const valueOf = (choice: SkillModelChoice) =>
  JSON.stringify([choice.source_group_id, choice.model]);

export interface SkillModelsViewProps {
  settings: Settings | 'loading' | 'failed';
  sources: readonly ProviderGroup[];
  drafts: PerStep<SkillModelChoice>;
  failures: PerStep<string>;
  summary: Summary | null;
  busy: boolean;
  onChoose: (step: SkillStep, choice: SkillModelChoice) => void;
  onSave: () => void;
  onRetry: () => void;
}

export function SkillModelsView({
  settings,
  sources,
  drafts,
  failures,
  summary,
  busy,
  onChoose,
  onSave,
  onRetry,
}: SkillModelsViewProps) {
  const { t } = useTranslation();
  const ready = typeof settings === 'string' ? null : settings;
  const groups = choiceGroups(sources);
  const groupNames = Object.fromEntries([
    ...groups.map((g) => [g.source.group_id, g.source.source_name!]),
    [JEV_CHOICE.source_group_id, JEV_CHOICE.model],
  ]);
  const options = groups.flatMap(({ source, models }) =>
    models.map((model) => ({
      value: valueOf({ source_group_id: source.group_id, model }),
      text: `${model} · ${source.source_name}`,
      groupKey: source.group_id,
    })),
  );

  const jev = {
    value: valueOf(JEV_CHOICE),
    text: JEV_CHOICE.model,
    groupKey: JEV_CHOICE.source_group_id,
  };

  /** A shown choice that cannot be chosen any more stays in the list, so that the row does not look empty. */
  function optionsWith(step: SkillStep, shown: SkillModelChoice | null) {
    const offered = step === 'skill-pair' ? [...options, jev] : options;
    if (!shown || isOffered(sources, step, shown)) return offered;
    const source = sources.find((g) => g.group_id === shown.source_group_id);
    const text =
      source && !isOn(source)
        ? `${shown.model} · ${source.source_name} · ${t('modelProvider.source.off')}`
        : t('skillModels.gone', { model: shown.model });
    return [{ value: valueOf(shown), text, disabled: true }, ...offered];
  }

  const changed = ready ? changedRows(ready, drafts, sources).length : 0;
  let foot = { tone: '', text: t('skillModels.foot.note') };
  if (summary) {
    const failed = ready
      ? SKILL_STEPS.filter(
          (step) => standingFailure(ready[step], drafts[step], failures[step]) !== undefined,
        ).length
      : 0;
    const saved = summary.saved + summary.failed - failed;
    foot = failed
      ? { tone: '_is-part', text: t('skillModels.foot.part', { saved, failed }) }
      : { tone: '_is-ok', text: t('skillModels.foot.saved', { count: saved }) };
  } else if (changed) {
    foot.text = t('skillModels.foot.changed', { count: changed });
  }

  return (
    <section className="_memory-pc-card _is-wide" aria-label={t('skillModels.title')}>
      <div className="_memory-pc-head">
        <span className="_memory-pc-icon _is-judge" aria-hidden="true">
          ✓
        </span>
        <div className="_memory-pc-name">
          <h3>{t('skillModels.title')}</h3>
          <span className="_memory-pc-lead">{t('skillModels.about')}</span>
        </div>
      </div>
      {ready ? (
        <>
          <ol className="_memory-pc-steps">
            {SKILL_STEPS.map((step, index) => {
              const setting = ready[step];
              const shown = drafts[step] ?? savedChoice(setting);
              const notice = rowNotice(t, step, setting, drafts[step], failures[step], sources);
              const id = `skill-model-${step}`;
              // The Tea types do not name these, but the native select gets them.
              const field = {
                id,
                'aria-describedby': notice ? `${id}-what ${id}-notice` : `${id}-what`,
                'aria-invalid': notice?.tone === 'err',
              };
              return (
                <li key={step}>
                  <div>
                    <label htmlFor={id}>
                      {index + 1}. {t(`skillModels.step.${step}.name`)}
                    </label>
                    <p id={`${id}-what`}>{t(`skillModels.step.${step}.what`)}</p>
                  </div>
                  <Select
                    type="native"
                    size="full"
                    {...field}
                    placeholder={t('skillModels.choose')}
                    value={shown ? valueOf(shown) : ''}
                    options={optionsWith(step, shown)}
                    groups={groupNames}
                    disabled={busy}
                    onChange={(value) => {
                      const [source_group_id, model] = JSON.parse(value) as [string, string];
                      onChoose(step, { source_group_id, model });
                    }}
                  />
                  {notice && (
                    <div
                      id={`${id}-notice`}
                      className={`_memory-pc-problem _is-${notice.tone}`}
                      role={notice.tone === 'err' ? 'alert' : 'status'}
                    >
                      {notice.text}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          <div className="_memory-pc-foot">
            <span className={foot.tone} role="status">
              {foot.text}
            </span>
            <Button type="primary" disabled={busy || !changed} onClick={onSave}>
              {t(busy ? 'skillModels.saving' : 'skillModels.save')}
            </Button>
          </div>
        </>
      ) : (
        <StatusTip
          status={settings === 'loading' ? 'loading' : 'error'}
          errorText={t('modelProvider.loadFailed')}
          onRetry={onRetry}
          retryText={t('subscriptionPool.retry')}
        />
      )}
    </section>
  );
}

interface CardProps {
  groups: readonly ProviderGroup[];
  loading: boolean;
}

export function SkillModelsCard({ groups, loading }: CardProps) {
  const [settings, setSettings] = useState<Settings | 'loading' | 'failed'>('loading');
  const [drafts, setDrafts] = useState<PerStep<SkillModelChoice>>({});
  const [failures, setFailures] = useState<PerStep<string>>({});
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const save = useRef(createSaver()).current;
  // Only the newest answer may write the settings.
  const seq = useRef(0);
  const sources = apiSources(groups);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const values = await Promise.all(SKILL_STEPS.map((step) => skillModelsApi.get(step)));
      if (mine !== seq.current) return;
      setSettings(Object.fromEntries(SKILL_STEPS.map((step, i) => [step, values[i]])) as Settings);
    } catch {
      if (mine === seq.current) setSettings('failed');
    }
  }, []);

  // `groups` is new after each change in the table, and a change can give or solve a problem.
  useEffect(() => {
    if (!loading) void load();
  }, [groups, loading, load]);

  function onSave() {
    if (typeof settings === 'string') return;
    const rows = changedRows(settings, drafts, sources);
    if (!rows.length) return;
    void save(
      () => {
        setFailures({});
        setSummary(null);
        return saveRows(rows, skillModelsApi.update, skillModelsApi.get);
      },
      {
        busy: setBusy,
        saved: ({ saved, failures: refused }) => {
          seq.current++;
          setSettings((now) => (typeof now === 'string' ? now : { ...now, ...saved }));
          setDrafts((now) =>
            Object.fromEntries(Object.entries(now).filter(([step]) => !(step in saved))),
          );
          setFailures(refused);
          setSummary({ saved: Object.keys(saved).length, failed: Object.keys(refused).length });
        },
        // `saveRows` keeps the fault of each row and does not throw.
        failed: () => undefined,
      },
    );
  }

  return (
    <SkillModelsView
      settings={settings}
      sources={sources}
      drafts={drafts}
      failures={failures}
      summary={summary}
      busy={busy}
      onChoose={(step, choice) => {
        setDrafts((now) => ({ ...now, [step]: choice }));
        setFailures((now) => ({ ...now, [step]: undefined }));
        setSummary(null);
      }}
      onSave={onSave}
      onRetry={() => {
        setSettings('loading');
        void load();
      }}
    />
  );
}
