/** Rules of the card that chooses a model for each step of the skill feature. */
import type { ProviderGroup } from '@/lib/api/model-providers';
import type { SkillModelChoice, SkillModelSetting } from '@/lib/api/skill-models';

/** One row of the card for each entry, named by the action prefix of its setting. */
export const SKILL_STEPS = ['skill-split', 'skill-judge', 'skill-pair', 'skill-group'] as const;
export type SkillStep = (typeof SKILL_STEPS)[number];
export type PerStep<T> = Partial<Record<SkillStep, T>>;

/** The one choice that is no model of a source; Core takes it for the pair question only. */
export const JEV_CHOICE: SkillModelChoice = { source_group_id: 'jev', model: 'JEV' };

const isJev = (step: SkillStep, choice: SkillModelChoice) =>
  step === 'skill-pair' && choice.source_group_id === JEV_CHOICE.source_group_id;

const PROBLEMS = [
  'source_missing',
  'source_off',
  'model_missing',
  'quota',
  'auth',
  'rate_limit',
  'level_refused',
  'not_found',
  'unreachable',
  'limited',
];
const REFUSED_KINDS = [
  'auth',
  'quota_exhausted',
  'rate_limit',
  'timeout',
  'level_refused',
  'bad_request',
  'bad_form',
];
const ERROR_CODES = [
  'SOURCE_NOT_FOUND',
  'SOURCE_DISABLED',
  'SOURCE_MODEL_NOT_FOUND',
  'DECISION_PROVIDER_NOT_CONFIGURED',
];

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The sources of the page, without the legacy groups that are not model sources. */
export function apiSources(groups: readonly ProviderGroup[]): ProviderGroup[] {
  return groups.filter((g) => g.source_name && g.mode === 'custom_unified');
}

export const isOn = (source: ProviderGroup) => source.enabled && source.source_enabled;

export function choiceGroups(sources: readonly ProviderGroup[]) {
  return sources
    .filter(isOn)
    .map((source) => ({
      source,
      models: source.source_models.filter((m) => m.enabled && m.available).map((m) => m.id),
    }))
    .filter((group) => group.models.length > 0);
}

export function isOffered(
  sources: readonly ProviderGroup[],
  step: SkillStep,
  choice: SkillModelChoice,
): boolean {
  return (
    isJev(step, choice) ||
    choiceGroups(sources).some(
      (g) => g.source.group_id === choice.source_group_id && g.models.includes(choice.model),
    )
  );
}

export function savedChoice(setting: SkillModelSetting): SkillModelChoice | null {
  return setting.configured
    ? { source_group_id: setting.source_group_id, model: setting.model }
    : null;
}

export function isChanged(
  setting: SkillModelSetting,
  draft: SkillModelChoice | undefined,
): boolean {
  const saved = savedChoice(setting);
  return (
    !!draft && (draft.source_group_id !== saved?.source_group_id || draft.model !== saved.model)
  );
}

export interface SaveRow {
  step: SkillStep;
  choice: SkillModelChoice;
}

export function changedRows(
  settings: Record<SkillStep, SkillModelSetting>,
  drafts: PerStep<SkillModelChoice>,
  sources: readonly ProviderGroup[],
): SaveRow[] {
  return SKILL_STEPS.flatMap((step) => {
    const choice = drafts[step];
    return choice && isChanged(settings[step], choice) && isOffered(sources, step, choice)
      ? [{ step, choice }]
      : [];
  });
}

const messageOf = (error: unknown): string => {
  const e = error as { rawMessage?: string; message?: string } | undefined;
  return e?.rawMessage ?? e?.message ?? String(error);
};

const refusedKind = (message: string) => /^SKILL_JUDGE_REJECTED:\s*(\S*)/.exec(message)?.[1];

/** A refusal of Core says that nothing was stored. After any other fault the row can be stored. */
const isRefusal = (message: string) =>
  refusedKind(message) !== undefined || ERROR_CODES.includes(message.split(':', 1)[0]!);

/** Each row is tested and stored on its own, so one refusal does not stop the other rows. */
export async function saveRows(
  rows: readonly SaveRow[],
  update: (step: SkillStep, choice: SkillModelChoice) => Promise<SkillModelSetting>,
  get: (step: SkillStep) => Promise<SkillModelSetting>,
) {
  const answers = await Promise.allSettled(
    rows.map(async ({ step, choice }) => {
      try {
        return await update(step, choice);
      } catch (error) {
        if (isRefusal(messageOf(error))) throw error;
        // Reading costs nothing, and it saves a second paid test call for a row that is stored.
        const now = await get(step).catch(() => null);
        if (now && !isChanged(now, choice)) return now;
        throw error;
      }
    }),
  );
  const saved: PerStep<SkillModelSetting> = {};
  const failures: PerStep<string> = {};
  answers.forEach((answer, i) => {
    const { step } = rows[i]!;
    if (answer.status === 'fulfilled') saved[step] = answer.value;
    else failures[step] = messageOf(answer.reason);
  });
  return { saved, failures };
}

export function problemText(t: Translate, setting: SkillModelSetting): string {
  const problem = PROBLEMS.includes(setting.problem!) ? setting.problem : 'unknown';
  return t(`skillModels.problem.${problem}`, {
    source: setting.source_name ?? t('skillModels.sourceGone'),
    model: setting.model,
  });
}

/** `inUse` is the model that the step still calls with, or null when there is none. */
export function failureText(t: Translate, message: string, inUse: string | null): string {
  const kind = refusedKind(message);
  const code = message.split(':', 1)[0]!;
  // Another fault can come after the row was stored, so it must not say that nothing was saved.
  if (!isRefusal(message)) return t('skillModels.error.other', { message });
  if (kind === 'bad_form') {
    const reason = t('skillModels.fail.bad_form');
    return inUse ? t('skillModels.stillUses', { reason, model: inUse }) : reason;
  }
  const reason =
    kind === undefined
      ? t(`skillModels.error.${code}`)
      : t(`skillModels.fail.${REFUSED_KINDS.includes(kind) ? kind : 'other'}`);
  return inUse
    ? t('skillModels.notSavedUses', { reason, model: inUse })
    : t('skillModels.notSaved', { reason });
}

export interface RowNotice {
  tone: 'err' | 'warn';
  text: string;
}

/** A later read can show that the choice of a failed row is stored; that failure is then over. */
export function standingFailure(
  setting: SkillModelSetting,
  draft: SkillModelChoice | undefined,
  failure: string | undefined,
): string | undefined {
  return draft && !isChanged(setting, draft) ? undefined : failure;
}

export function rowNotice(
  t: Translate,
  step: SkillStep,
  setting: SkillModelSetting,
  draft: SkillModelChoice | undefined,
  failure: string | undefined,
  sources: readonly ProviderGroup[],
): RowNotice | null {
  const saved = savedChoice(setting);
  const standing = standingFailure(setting, draft, failure);
  if (standing !== undefined) {
    // JEV is always in the list, so only its problem tells that no call goes to it.
    const down =
      saved &&
      isJev(step, saved) &&
      ['source_missing', 'source_off', 'auth'].includes(setting.problem ?? '');
    const inUse = saved && !down && isOffered(sources, step, saved) ? saved.model : null;
    return { tone: 'err', text: failureText(t, standing, inUse) };
  }
  if (isChanged(setting, draft)) return null;
  if (!saved) return { tone: 'warn', text: t('skillModels.none', { model: setting.model }) };
  return setting.problem ? { tone: 'err', text: problemText(t, setting) } : null;
}

interface SaveHooks<T> {
  busy: (busy: boolean) => void;
  saved: (value: T) => void;
  failed: (error: unknown) => void;
}

/** One write at a time: a second click comes before React shows the busy button. */
export function createSaver() {
  let running = false;
  return async <T>(send: () => Promise<T>, on: SaveHooks<T>): Promise<void> => {
    if (running) return;
    running = true;
    on.busy(true);
    try {
      on.saved(await send());
    } catch (error) {
      on.failed(error);
    } finally {
      running = false;
      on.busy(false);
    }
  };
}
