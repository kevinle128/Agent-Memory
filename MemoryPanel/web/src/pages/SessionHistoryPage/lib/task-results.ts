/**
 * The tasks of a session as result rows, and what the skill tab says above them. A task shows the steps that Core
 * recorded for it; a step that did not pass says why.
 */
import type { SkillStep, SkillSuggestions, SkillTask } from '../../../lib/api/session-history';
import { formatSaigon } from '@/lib/skill-scope';
import type { ResultItem, ResultStep, Tone, Translate } from './results';

export const SKILL_STEPS = [
  'sessionHistory.step.skill.split',
  'sessionHistory.step.skill.filter',
  'sessionHistory.step.skill.summary',
  'sessionHistory.step.skill.similar',
  'sessionHistory.step.skill.judge',
  'sessionHistory.step.skill.group',
  'sessionHistory.step.skill.check',
];

/** Model calls a task needs, and the probability from which a pair is the same kind of work: the limits of Core. */
const MIN_MODEL_CALLS = 10;
const SAME_KIND = 0.5;

const PROVIDER_KEY: Record<string, string> = {
  jev: 'sessionHistory.provider.jev',
  embedding: 'sessionHistory.provider.embedding',
  skill_catalog: 'sessionHistory.provider.skills',
};

/** Any other name is the provider of the server model. */
const providerName = (provider: string, t: Translate) =>
  PROVIDER_KEY[provider] ? t(PROVIDER_KEY[provider]) : t('sessionHistory.provider.model', { name: provider });

const list = (values: number[] | undefined) => (values?.length ? values.map((v) => v.toFixed(2)).join(', ') : '—');

const ranges = (items: [number, number][], t: Translate) =>
  items.map(([from, to]) => (from === to ? String(from) : t('sessionHistory.task.range', { from, to }))).join(', ');

/** A step that waits or failed: the provider it waits for, else the code of the failure. */
function unfinishedText(status: 'waiting' | 'failed', reason: string, provider: string | undefined, t: Translate): string {
  if (status === 'failed') return t('sessionHistory.task.failed', { code: reason || '—' });
  if (reason === 'provider_quota' && provider) return t('sessionHistory.task.quota', { provider: providerName(provider, t) });
  if (reason === 'provider_missing' && provider) return t('sessionHistory.task.missing', { provider: providerName(provider, t) });
  if (reason === 'team_switch_unread') return t('sessionHistory.task.teamUnread');
  return reason ? t('sessionHistory.task.retry', { code: reason }) : t('sessionHistory.task.waiting');
}

function splitText(task: SkillTask, step: SkillStep, t: Translate): string {
  const text = task.items.length
    ? t('sessionHistory.task.split', { ranges: ranges(task.items, t) })
    : t('sessionHistory.task.splitNoPlace');
  const failed = step.reason.startsWith('check_errors:') ? step.reason.slice('check_errors:'.length) : '';
  return failed ? t('sessionHistory.task.splitChecks', { text, codes: failed }) : text;
}

function judgeText(step: SkillStep, t: Translate): string {
  const values = step.probabilities ?? [];
  if (!values.length) return t('sessionHistory.task.judgeNone');
  const yes = values.filter((v) => v >= SAME_KIND).length;
  return t('sessionHistory.task.judge', { yes, asked: values.length, values: list(values) });
}

function skillText(task: SkillTask, step: SkillStep, t: Translate): string {
  const group = task.group;
  let text: string;
  if (step.status === 'stopped') {
    text =
      step.reason === 'too_general'
        ? t('sessionHistory.task.tooGeneral')
        : step.reason === 'fewer_than_3_sessions'
          ? t('sessionHistory.task.fewFitting')
          : t('sessionHistory.task.notSameKind');
  } else if (group?.skill) {
    text = t(group.skill_state === 'checked' ? 'sessionHistory.task.hasSkill' : 'sessionHistory.task.skillNotChecked', {
      skill: group.skill,
    });
    if (group.skill_by_name) text = t('sessionHistory.task.byName', { text });
  } else {
    text = t('sessionHistory.task.noSkill');
  }
  const scores = [
    ['sessionHistory.task.score.guide', step.guide],
    ['sessionHistory.task.score.fit', step.fit],
    ['sessionHistory.task.score.skill', step.skill],
  ].flatMap(([key, value]) => (typeof value === 'number' ? [t(key as string, { value: value.toFixed(2) })] : []));
  return scores.length ? `${text} ${scores.join(', ')}` : text;
}

function stepText(task: SkillTask, step: SkillStep, t: Translate): string {
  if (step.status === 'waiting' || step.status === 'failed') return unfinishedText(step.status, step.reason, step.provider, t);
  const passed = step.status === 'passed';
  switch (step.step) {
    case 1:
      return splitText(task, step, t);
    case 2:
      return t(passed ? 'sessionHistory.task.large' : 'sessionHistory.task.small', {
        count: task.model_calls ?? 0,
        min: MIN_MODEL_CALLS,
      });
    case 3:
      return passed ? (task.summary ?? '—') : t('sessionHistory.task.privateSummary', { summary: task.summary ?? '—' });
    case 4:
      if (passed) return t('sessionHistory.task.similar', { count: step.scores?.length ?? 0, scores: list(step.scores) });
      return t(step.reason === 'internal_name' ? 'sessionHistory.task.notCompared' : 'sessionHistory.task.noSimilar');
    case 5:
      return judgeText(step, t);
    case 6: {
      const count = task.group?.sessions ?? 0;
      if (passed) {
        return task.group?.title
          ? t('sessionHistory.task.namedGroup', { title: task.group.title, count })
          : t('sessionHistory.task.group', { count });
      }
      return step.reason === 'fewer_than_3_sessions'
        ? t('sessionHistory.task.fewSessions', { count })
        : t('sessionHistory.task.noGroup');
    }
    default:
      return skillText(task, step, t);
  }
}

/** The result of a task, from the step that it reached. */
function outcome(task: SkillTask, t: Translate): [string, Tone] {
  const last = task.steps[task.steps.length - 1];
  if (task.steps.some((s) => s.status === 'failed')) return [t('sessionHistory.tag.failed'), 'bad'];
  if (task.status === 'abandoned') return [t('sessionHistory.task.tag.abandoned'), ''];
  if (task.status === 'ongoing') return [t('sessionHistory.task.tag.inProgress'), 'wait'];
  if (!last || task.steps.some((s) => s.status === 'waiting') || (last.status === 'passed' && last.step < 7)) {
    return [t('sessionHistory.task.tag.inProgress'), 'wait'];
  }
  if (last.status === 'passed') {
    const skill = task.group?.skill;
    if (!skill) return [t('sessionHistory.task.tag.recommend'), 'ok'];
    const key = task.group?.skill_state === 'checked' ? 'sessionHistory.task.tag.exists' : 'sessionHistory.task.tag.notChecked';
    return [t(key, { skill }), 'ok'];
  }
  if (last.step === 2) return [t('sessionHistory.task.tag.small'), ''];
  // Not compared is not the same as not repeated, so such a task says where it stopped.
  if (last.step === 3 || last.reason === 'internal_name') {
    return [t('sessionHistory.task.tag.stoppedAt', { step: t(SKILL_STEPS[last.step - 1]) }), ''];
  }
  if (last.reason === 'fewer_than_3_sessions') return [t('sessionHistory.task.tag.fewSessions'), ''];
  if (last.reason === 'too_general') return [t('sessionHistory.task.tag.tooGeneral'), ''];
  return [t('sessionHistory.task.tag.notRepeated'), ''];
}

export function taskResults(skills: SkillSuggestions, t: Translate): ResultItem[] {
  return skills.tasks.map((task) => {
    const [tag, tone] = outcome(task, t);
    const steps: ResultStep[] = task.steps.map((step) => ({
      name: t(SKILL_STEPS[step.step - 1]),
      // A failed step is shown as a stop; its text says that it failed.
      state: step.status === 'failed' ? 'stopped' : step.status,
      text: stepText(task, step, t),
    }));
    return {
      id: task.task_id,
      kind: 'skill',
      title: task.label,
      place: task.items.length ? t('sessionHistory.task.place', { ranges: ranges(task.items, t) }) : '',
      tag,
      tone,
      steps,
      rating: { type: 'skill', id: task.task_id },
    };
  });
}

/** Why a session has no task. */
function noTaskNote(skills: SkillSuggestions, firstTs: string | undefined, t: Translate): string {
  const { run, started_at: startedAt } = skills;
  const older = !!startedAt && !!firstTs && Date.parse(firstTs) < Date.parse(startedAt);
  if (run?.reason === 'before_start' || (older && !run)) {
    return t('sessionHistory.task.none.before', { date: startedAt ? formatSaigon(Date.parse(startedAt)) : '—' });
  }
  if (!skills.tools.length) return t('sessionHistory.task.none.notCaptured');
  if (!run) return t('sessionHistory.task.none.notProcessed');
  if (run.status === 'done') return t('sessionHistory.task.none.done');
  if (run.status === 'skipped' && run.reason === 'team_off') return t('sessionHistory.task.none.teamOff');
  if (run.status === 'skipped') return t('sessionHistory.task.none.skipped', { code: run.reason || '—' });
  if (run.status === 'failed') return unfinishedText('failed', run.reason, run.provider, t);
  return unfinishedText('waiting', run.reason, run.provider, t);
}

/** The tasks shown are from an earlier split: says what the newer one does, and from when the shown one is. */
function earlierSplitNote(skills: SkillSuggestions, t: Translate): string {
  const { run, tasks } = skills;
  // Each part of a running session is split at its own time.
  const times = tasks.flatMap((task) => task.steps.filter((s) => s.step === 1).map((s) => Date.parse(s.at)));
  const time = times.length ? formatSaigon(Math.max(...times)) : '—';
  if (run?.status === 'failed') return t('sessionHistory.task.earlier.failed', { code: run.reason || '—', time });
  let why = '';
  if (run?.reason === 'team_off') why = t('sessionHistory.task.earlier.teamOff');
  else if (run && ['provider_quota', 'provider_missing', 'team_switch_unread'].includes(run.reason)) {
    why = unfinishedText('waiting', run.reason, run.provider, t);
  }
  return `${t('sessionHistory.task.earlier.waiting', { time })}${why && ` ${why}`}`;
}

export function skillNotes(skills: SkillSuggestions, firstTs: string | undefined, t: Translate): string[] {
  const notes: string[] = [];
  if (!skills.tasks.length) notes.push(noTaskNote(skills, firstTs, t));
  else {
    if (skills.run && !skills.run.covered) notes.push(earlierSplitNote(skills, t));
    notes.push(t('sessionHistory.task.helperNote'));
  }
  if (skills.tools.includes('agy')) notes.push(t('sessionHistory.task.antigravityNote'));
  return notes;
}
