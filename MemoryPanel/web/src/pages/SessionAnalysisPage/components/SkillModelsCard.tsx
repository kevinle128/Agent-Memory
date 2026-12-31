/** One row for each step of the skill feature, with the model that a System Admin chooses for it. */
import { useTranslation } from 'react-i18next';
import { Select } from 'tea-component';
import type { ProviderGroup } from '@/lib/api/model-providers';
import type { SkillModelChoice, SkillModelSetting } from '@/lib/api/skill-models';
import {
  choiceGroups,
  fittingModel,
  isOffered,
  isOn,
  JEV_CHOICE,
  rowNotice,
  savedChoice,
  SKILL_STEPS,
  type PerStep,
  type SkillStep,
} from '../lib/skill-models';

const valueOf = (choice: SkillModelChoice) =>
  JSON.stringify([choice.source_group_id, choice.model]);

export interface SkillModelRowsProps {
  settings: Record<SkillStep, SkillModelSetting>;
  sources: readonly ProviderGroup[];
  drafts: PerStep<SkillModelChoice>;
  failures: PerStep<string>;
  busy: boolean;
  onChoose: (step: SkillStep, choice: SkillModelChoice) => void;
}

/** The items of the list of models; the caller holds the list, which also has the rows of the other models. */
export function SkillModelRows({ settings, sources, drafts, failures, busy, onChoose }: SkillModelRowsProps) {
  const { t } = useTranslation();
  const groups = choiceGroups(sources);
  const groupNames = Object.fromEntries([
    ...groups.map((g) => [g.source.group_id, g.source.source_name!]),
    [JEV_CHOICE.source_group_id, JEV_CHOICE.model],
  ]);

  const jev = {
    value: valueOf(JEV_CHOICE),
    text: JEV_CHOICE.model,
    groupKey: JEV_CHOICE.source_group_id,
  };

  /** A shown choice that cannot be chosen any more stays in the list, so that the row does not look empty. */
  function optionsWith(step: SkillStep, suggested: string, shown: SkillModelChoice | null) {
    const options = groups.flatMap(({ source, models }) => {
      const fitting = fittingModel(models, suggested);
      return models.map((model) => ({
        value: valueOf({ source_group_id: source.group_id, model }),
        text: `${model} · ${source.source_name}${model === fitting ? ` ${t('sessionAnalysis.models.suggested')}` : ''}`,
        groupKey: source.group_id,
      }));
    });
    const offered = step === 'skill-pair' ? [...options, jev] : options;
    if (!shown || isOffered(sources, step, shown)) return offered;
    const source = sources.find((g) => g.group_id === shown.source_group_id);
    const text =
      source && !isOn(source)
        ? `${shown.model} · ${source.source_name} · ${t('modelProvider.source.off')}`
        : t('skillModels.gone', { model: shown.model });
    return [{ value: valueOf(shown), text, disabled: true }, ...offered];
  }

  return (
    <>
      {SKILL_STEPS.map(({ step, suggested }, index) => {
        const setting = settings[step]!;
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
              options={optionsWith(step, suggested, shown)}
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
    </>
  );
}
