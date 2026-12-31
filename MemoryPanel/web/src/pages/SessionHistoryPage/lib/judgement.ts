/**
 * The judgement of one skill use as a result row. A word of the server that the
 * page does not know gets a general text and is never shown itself.
 */
import { formatSaigon } from '@/lib/skill-scope';
import type { SkillLoad } from '../../../lib/api/session-history';
import { levelText } from '@/lib/skill-level';
import type { ResultItem, ResultStep, StepState, Tone, Translate } from './results';
import { howKey, versionText } from './skill-loads';

type Answer = { tone: Tone; state: StepState };
const GOOD: Answer = { tone: 'ok', state: 'passed' };
const BAD: Answer = { tone: 'bad', state: 'stopped' };
const UNSURE: Answer = { tone: '', state: 'waiting' };

type Question = { question: string; words: Map<string, Answer & { key: string }> };
const GOAL: Question = {
  question: 'sessionHistory.judgement.goal',
  words: new Map([
    ['yes', { ...GOOD, key: 'sessionHistory.judgement.goal.yes' }],
    ['no', { ...BAD, key: 'sessionHistory.judgement.goal.no' }],
    ['unknown', { ...UNSURE, key: 'sessionHistory.judgement.goal.unknown' }],
  ]),
};
const FOLLOW: Question = {
  question: 'sessionHistory.judgement.follow',
  words: new Map([
    ['full', { ...GOOD, key: 'sessionHistory.judgement.follow.full' }],
    ['broken', { ...BAD, key: 'sessionHistory.judgement.follow.broken' }],
    ['not_used', { tone: 'wait', state: 'waiting', key: 'sessionHistory.judgement.follow.not_used' }],
    ['unknown', { ...UNSURE, key: 'sessionHistory.judgement.follow.unknown' }],
  ]),
};

const ACT_ADMIN = 'sessionHistory.judgement.act.admin';
const ACT_SELF = 'sessionHistory.judgement.act.self';

/** Each reason code of the server with its text and, where it is sure, who ends it while the use waits. */
const REASONS = new Map<string, { key: string; act?: string }>([
  ['quota_exhausted', { key: 'sessionHistory.judgement.reason.quota_exhausted', act: ACT_ADMIN }],
  ['auth', { key: 'sessionHistory.judgement.reason.auth', act: ACT_ADMIN }],
  ['level_refused', { key: 'sessionHistory.judgement.reason.level_refused', act: ACT_ADMIN }],
  ['langfuse_keys_refused', { key: 'sessionHistory.judgement.reason.langfuse_keys_refused', act: ACT_ADMIN }],
  ['langfuse_not_connected', { key: 'sessionHistory.judgement.reason.langfuse_not_connected', act: ACT_ADMIN }],
  ['rate_limit', { key: 'sessionHistory.judgement.reason.rate_limit', act: ACT_SELF }],
  ['timeout', { key: 'sessionHistory.judgement.reason.timeout', act: ACT_SELF }],
  ['task_changed', { key: 'sessionHistory.judgement.reason.task_changed', act: ACT_SELF }],
  ['team_switch_unread', { key: 'sessionHistory.judgement.reason.team_switch_unread', act: ACT_SELF }],
  ['conversation_not_ready', { key: 'sessionHistory.judgement.reason.conversation_not_ready', act: ACT_SELF }],
  ['server_error', { key: 'sessionHistory.judgement.reason.server_error', act: ACT_SELF }],
  ['overloaded', { key: 'sessionHistory.judgement.reason.overloaded', act: ACT_SELF }],
  ['network', { key: 'sessionHistory.judgement.reason.network', act: ACT_SELF }],
  ['aborted', { key: 'sessionHistory.judgement.reason.aborted', act: ACT_SELF }],
  ['context_too_long', { key: 'sessionHistory.judgement.reason.context_too_long', act: ACT_SELF }],
  ['unknown', { key: 'sessionHistory.judgement.reason.unknown', act: ACT_SELF }],
  ['empty_reply', { key: 'sessionHistory.judgement.reason.empty_reply', act: ACT_SELF }],
  ['unparseable', { key: 'sessionHistory.judgement.reason.unparseable', act: ACT_SELF }],
  ['bad_field', { key: 'sessionHistory.judgement.reason.bad_field', act: ACT_SELF }],
  ['cut', { key: 'sessionHistory.judgement.reason.cut', act: ACT_SELF }],
  ['refusal', { key: 'sessionHistory.judgement.reason.refusal', act: ACT_SELF }],
  ['core_stopped', { key: 'sessionHistory.judgement.reason.core_stopped', act: ACT_SELF }],
  ['internal_error', { key: 'sessionHistory.judgement.reason.internal_error', act: ACT_SELF }],
  // A refused request and a silent Langfuse can need a person or not, so no text says which. The rest belong to an answer.
  ['bad_request', { key: 'sessionHistory.judgement.reason.bad_request' }],
  ['langfuse_unreachable', { key: 'sessionHistory.judgement.reason.langfuse_unreachable' }],
  ['no_skill_text', { key: 'sessionHistory.judgement.reason.no_skill_text' }],
  ['other_load_no_text', { key: 'sessionHistory.judgement.reason.other_load_no_text' }],
  ['no_load_line', { key: 'sessionHistory.judgement.reason.no_load_line' }],
  ['no_evidence', { key: 'sessionHistory.judgement.reason.no_evidence' }],
]);

const reasonText = (reason: string, t: Translate) => t(REASONS.get(reason)?.key ?? 'sessionHistory.judgement.reason.other');

const STATE_TAG = new Map([
  ['waiting', 'sessionHistory.judgement.tag.waiting'],
  ['stopped', 'sessionHistory.judgement.tag.stopped'],
]);

/** Two 32-bit FNV-1a lanes. `crypto.subtle` is not there on plain http. */
function hash(text: string): string {
  return [0x811c9dc5, 0x01000193]
    .map((seed) => {
      let h = seed;
      for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
      return (h >>> 0).toString(16).padStart(8, '0');
    })
    .join('');
}

/** A later judgement of the same load gets another id. Null before an answer, or when the load does not name its place. */
export function judgementRatingId(load: SkillLoad): string | null {
  const { judgement, device_id, stream_id, turn_id, item_key } = load;
  if (judgement?.status !== 'judged' || !judgement.judged_at || !device_id || !stream_id || !turn_id || !item_key) return null;
  return `${hash(JSON.stringify([device_id, stream_id, turn_id, item_key]))}:${judgement.judged_at}`;
}

/** The row of a load that has a judgement; null for any other load. `index` is the place of the load in the list. */
export function judgementItem(load: SkillLoad, index: number, t: Translate): ResultItem | null {
  const j = load.judgement;
  if (!j) return null;
  const version = versionText(load.version, t);
  const how = t(howKey(load));
  const steps: ResultStep[] = [
    { name: t('sessionHistory.judgement.openedName'), state: 'passed', text: t('sessionHistory.judgement.opened', { how, key: load.item_key, version, harness: load.harness }) },
    {
      name: t('sessionHistory.judgement.taskName'),
      state: 'passed',
      text: j.task_label ? t('sessionHistory.judgement.task', { label: j.task_label }) : t('sessionHistory.judgement.noTask'),
    },
  ];
  const rating = judgementRatingId(load);
  const model = [
    j.model,
    j.source_name && t('sessionHistory.judgement.source', { source: j.source_name }),
    j.thinking && t('sessionHistory.judgement.level', { level: levelText(t, j.thinking) }),
  ]
    .filter(Boolean)
    .join(' · ');
  const item: ResultItem = {
    id: `load:${index}:${j.judged_at ?? j.status}`,
    kind: 'skill',
    title: `${load.name} ${version}`,
    place: [
      how,
      load.harness,
      formatSaigon(Date.parse(load.ts)),
      load.item_key,
      load.edited && t('sessionHistory.loads.edited'),
      load.partial && load.how !== 'read' && t('sessionHistory.loads.partial'),
    ]
      .filter(Boolean)
      .join(' · '),
    tag: '',
    tone: '',
    steps,
    rating: rating ? { type: 'skill_use', id: rating } : null,
    sourceMessageId: load.message_id ?? undefined,
  };

  if (j.status !== 'judged') {
    const tag = STATE_TAG.get(j.status);
    const text = [
      j.status === 'stopped'
        ? t('sessionHistory.judgement.stoppedText')
        : !tag
          ? t('sessionHistory.judgement.otherState')
          : !j.reason && t('sessionHistory.judgement.notYet'),
      j.reason && reasonText(j.reason, t),
    ];
    const act = j.status === 'waiting' && j.reason ? REASONS.get(j.reason)?.act : undefined;
    if (act) text.push(t(act));
    item.tag = t(tag ?? 'sessionHistory.judgement.tag.other');
    item.tone = j.status === 'waiting' ? 'wait' : j.status === 'stopped' ? 'bad' : '';
    steps.push({ name: item.tag, state: j.status === 'stopped' ? 'stopped' : 'waiting', text: text.filter(Boolean).join(' ') });
    // The model of a stopped use gave no answer, so it did not judge.
    if (j.status === 'stopped' && model) item.judgedBy = { label: t('sessionHistory.judgement.lastModel'), text: model };
    return item;
  }

  const answer = ({ question, words }: Question, word: string | null, detail: string) => {
    const found = word === null ? undefined : words.get(word);
    const asked = t(question);
    const text = t(found?.key ?? 'sessionHistory.judgement.otherAnswer');
    const { tone, state } = found ?? UNSURE;
    const why = word === 'unknown' && j.reason ? reasonText(j.reason, t) : '';
    steps.push({ name: t('sessionHistory.judgement.name', { question: asked, answer: text }), state, text: [detail, why].filter(Boolean).join(' ') });
    return { question: asked, answer: text, tone };
  };
  const broken = j.problem ? `${j.problem.step.id} · ${j.problem.step.line}. ${j.problem.text}` : '';
  item.answers = [answer(GOAL, j.goal, j.note ?? ''), answer(FOLLOW, j.follow, broken)];
  item.evidence = j.evidence.map((e) => ({ key: e.item_key, messageId: e.message_id }));
  item.judgedBy = { label: t('sessionHistory.judgement.model'), text: model || '—' };
  return item;
}
