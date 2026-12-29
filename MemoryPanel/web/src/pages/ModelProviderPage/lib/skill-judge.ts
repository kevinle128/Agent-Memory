/** Rules of the card and the drawer of the model that judges skill uses. */
import type { ProviderGroup } from '@/lib/api/model-providers';
import { SKILL_JUDGE_PROBLEMS, type SkillJudgeInput, type SkillJudgeSetting } from '@/lib/api/skill-judge';

const LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
const REJECTED_KINDS = ['quota_exhausted', 'auth', 'level_refused', 'timeout'];
const ERROR_CODES = [
  'SOURCE_NOT_FOUND',
  'SOURCE_DISABLED',
  'SOURCE_MODEL_NOT_FOUND',
  'SKILL_JUDGE_LEVEL_INVALID',
  'SKILL_JUDGE_NOT_CONFIGURED',
];

type Translate = (key: string, options?: Record<string, unknown>) => string;

export function cardStatus(s: SkillJudgeSetting): 'on' | 'off' | 'none' | 'error' {
  if (!s.configured) return 'none';
  if (!s.enabled) return 'off';
  return s.problem ? 'error' : 'on';
}

export function problemName(problem: string): string {
  return (SKILL_JUDGE_PROBLEMS as readonly string[]).includes(problem) ? problem : 'unknown';
}

export function levelText(t: Translate, level: string): string {
  return LEVELS.includes(level) ? t(`skillJudge.level.${level}`) : level;
}

/** The sources of the page, without the legacy groups that are not model sources. */
export function apiSources(groups: readonly ProviderGroup[]): ProviderGroup[] {
  return groups.filter((g) => g.source_name && g.mode === 'custom_unified');
}

export function sourceChoices(sources: readonly ProviderGroup[], s: SkillJudgeSetting) {
  return sources.map((group) => ({
    group,
    off: !(group.enabled && group.source_enabled && s.levels[group.group_id]),
  }));
}

export function modelsOf(sources: readonly ProviderGroup[], groupId: string): string[] {
  const source = sources.find((g) => g.group_id === groupId);
  return source?.source_models.filter((m) => m.enabled && m.available).map((m) => m.id) ?? [];
}

export function levelsOf(s: SkillJudgeSetting, groupId: string): string[] {
  return s.levels[groupId] ?? [];
}

function keepLevel(levels: string[], level: string): string {
  if (levels.includes(level)) return level;
  return levels.includes('high') ? 'high' : 'default';
}

export function openDraft(s: SkillJudgeSetting): SkillJudgeInput {
  return { source_group_id: s.source_group_id, model: s.configured ? s.model : '', thinking: s.thinking };
}

export function pickSource(draft: SkillJudgeInput, source_group_id: string): SkillJudgeInput {
  return source_group_id === draft.source_group_id ? draft : { ...draft, source_group_id, model: '' };
}

export function pickModel(s: SkillJudgeSetting, draft: SkillJudgeInput, model: string): SkillJudgeInput {
  return { ...draft, model, thinking: keepLevel(levelsOf(s, draft.source_group_id), draft.thinking) };
}

export function canSave(s: SkillJudgeSetting, sources: readonly ProviderGroup[], draft: SkillJudgeInput): boolean {
  return (
    sourceChoices(sources, s).some((c) => c.group.group_id === draft.source_group_id && !c.off) &&
    modelsOf(sources, draft.source_group_id).includes(draft.model) &&
    levelsOf(s, draft.source_group_id).includes(draft.thinking)
  );
}

export function rejectedKind(message: string): string | null {
  return /^SKILL_JUDGE_REJECTED:\s*(\S*)/.exec(message)?.[1] ?? null;
}

export function errorText(t: Translate, message: string): string {
  const kind = rejectedKind(message);
  if (kind !== null) return t(`skillJudge.error.rejected.${REJECTED_KINDS.includes(kind) ? kind : 'other'}`);
  const code = message.split(':', 1)[0]!;
  return ERROR_CODES.includes(code) ? t(`skillJudge.error.${code}`) : t('skillJudge.error.other', { message });
}

interface SaveHooks<T> {
  busy: (busy: boolean) => void;
  saved: (value: T) => void;
  failed: (error: unknown) => void;
}

/** One write at a time: a second click comes before React shows the busy button. */
export function createSaver() {
  let running = false;
  return async <T,>(send: () => Promise<T>, on: SaveHooks<T>): Promise<void> => {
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
