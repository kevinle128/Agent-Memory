/**
 * One shape for every result of a session: a memory, a skill change proposal
 * and a memory that the session used. A step or a place is only shown when the
 * data holds it; a missing part says why it is missing.
 */
import type { DocumentRun, L1Decision, RunLog, SessionMemory } from '../../../lib/api/session-history';
import type { FeedbackTargetType, InjectionEntry } from '../../../lib/api/processing-history';
import type { SkillProposal } from '../../../lib/api/skill-api';
import { formatSaigon } from '@/lib/skill-scope';

export type Translate = (key: string, opts?: Record<string, unknown>) => string;
export type Tone = 'ok' | 'bad' | 'wait' | '';
export type ResultKind = 'mem' | 'skill' | 'use';
export type StepState = 'passed' | 'stopped' | 'waiting';

export interface ResultStep {
  name: string;
  state: StepState;
  text: string;
}

export interface ResultItem {
  id: string;
  kind: ResultKind;
  title: string;
  /** Place in the session; empty when it is not known. */
  place: string;
  tag: string;
  tone: Tone;
  steps: ResultStep[];
  /** Labelled answers, shown on the closed row in place of the tag. */
  answers?: Array<{ question: string; answer: string; tone: Tone }>;
  /** Items of the session that show the result; one without a message id has no link. */
  evidence?: Array<{ key: string; messageId: string | null }>;
  judgedBy?: { label: string; text: string };
  /** Null when the result has no lasting id to rate. */
  rating: { type: FeedbackTargetType; id: string } | null;
  /** First source message, for the link to the original chat. */
  sourceMessageId?: string;
  /** The memory is stored, so Chat_Memory has it. */
  stored?: boolean;
  proposal?: SkillProposal;
}

const TYPE_KEY: Record<string, string> = {
  persona: 'sessionHistory.type.persona',
  episodic: 'sessionHistory.type.episodic',
  instruction: 'sessionHistory.type.instruction',
};

const quote = (texts: string[]) => texts.map((x) => `“${x}”`).join('; ');

/** Why a step of this session has no record. */
export function missingRecord(memory: SessionMemory, firstTs: string | undefined, t: Translate): string {
  const since = memory.recording_since;
  const sinceMs = since === null || since === undefined ? NaN : new Date(since).getTime();
  const older = Number.isFinite(sinceMs) && !!firstTs && Date.parse(firstTs) < sinceMs;
  return older
    ? t('sessionHistory.missing.before', { date: formatSaigon(sinceMs) })
    : t('sessionHistory.missing.noRecord');
}

/** The recall log of the Proxy deletes a request after this time. */
const RECALL_LOG_MS = 30 * 24 * 60 * 60 * 1000;

/** The session ended so long ago that the log can hold nothing of it. */
export const recallLogExpired = (lastTs: string | undefined, now: number) =>
  !!lastTs && Date.parse(lastTs) < now - RECALL_LOG_MS;

/** "Messages a to b" from the places that Core gives, or nothing. */
function placeText(positions: number[] | undefined, t: Translate): string {
  if (!positions?.length) return '';
  const from = Math.min(...positions);
  const to = Math.max(...positions);
  return from === to ? t('sessionHistory.place.one', { from }) : t('sessionHistory.place.range', { from, to });
}

const runError = (run: RunLog) => run.error_message || run.error_kind || run.error_code || '—';

/** The topic and profile steps of one stored memory. */
function laterSteps(memory: SessionMemory, memoryId: string, t: Translate, notMerged: string): ResultStep[] {
  const topicName = t('sessionHistory.step.mem.topic');
  const profileName = t('sessionHistory.step.mem.profile');
  const runs = memory.l2_runs
    .filter((r) => r.input_refs.some((ref) => ref.layer === 'l1' && ref.record_id === memoryId))
    .sort((a, b) => a.finished_at_ms - b.finished_at_ms);
  const succeeded = runs.filter((r) => r.status === 'succeeded');
  // A later run can read the same memories again and write nothing, so the merge is the first run that wrote.
  const run = succeeded.find((r) => r.documents.length) ?? succeeded[0] ?? runs[runs.length - 1];
  if (!run) return [{ name: topicName, state: 'waiting', text: notMerged }];
  if (run.status === 'failed') {
    return [{ name: topicName, state: 'stopped', text: t('sessionHistory.topic.failed', { error: runError(run) }) }];
  }
  if (!run.output_refs.length) {
    return [{ name: topicName, state: 'stopped', text: t('sessionHistory.topic.nothing', { reason: run.empty_reason || '—' }) }];
  }
  // The records cannot show which run removed a topic, so none is named as the one.
  const gone = run.documents.filter((d) => d.content === undefined);
  if (gone.length && gone.length === run.documents.length) {
    return [{ name: topicName, state: 'stopped', text: t('sessionHistory.topic.gone', { count: gone.length }) }];
  }
  const names = run.documents.map((d) => d.filename).filter((n): n is string => !!n);
  // A run can write more than one topic, and it does not record which one took which memory.
  // A missing topic with added lines can be the one that holds the memory.
  const merged =
    names.length === 1 && !gone.some((d) => run.added_lines?.[d.record_id]?.length)
      ? t('sessionHistory.topic.merged', { name: names[0] })
      : names.length
        ? t('sessionHistory.topic.mergedOneOf', { names: quote(names) })
        : t('sessionHistory.topic.mergedUnnamed');
  const topicText = gone.length ? t('sessionHistory.topic.alsoGone', { merged, count: gone.length }) : merged;
  return [{ name: topicName, state: 'passed', text: topicText }, profileStep(memory.l3_run, run, profileName, t)];
}

function profileStep(l3: DocumentRun | null, topic: RunLog, name: string, t: Translate): ResultStep {
  if (!l3) return { name, state: 'waiting', text: t('sessionHistory.profile.waiting') };
  if (l3.started_at_ms < topic.finished_at_ms) {
    return { name, state: 'waiting', text: t('sessionHistory.profile.later') };
  }
  if (l3.status === 'failed') {
    return { name, state: 'stopped', text: t('sessionHistory.profile.failed', { error: runError(l3) }) };
  }
  if (!l3.output_refs.length) {
    return { name, state: 'stopped', text: t('sessionHistory.profile.nothing', { reason: l3.empty_reason || '—' }) };
  }
  return { name, state: 'passed', text: t('sessionHistory.profile.ran') };
}

function compareStep(d: L1Decision, t: Translate): ResultStep {
  const name = t('sessionHistory.step.mem.compare');
  const stopped = (text: string): ResultStep => ({ name, state: 'stopped', text });
  const olds = d.old_memories.map((m) => m.text).filter((x): x is string => !!x);
  // A comparison that did not run or failed never means that no similar memory exists.
  const notCompared =
    d.comparison === 'failed'
      ? t('sessionHistory.compare.failed')
      : d.comparison === 'not_run'
        ? t('sessionHistory.compare.notRun')
        : '';
  if (d.action === 'skip') {
    if (d.same_as?.text) return stopped(t('sessionHistory.compare.same', { text: d.same_as.text }));
    // The model did not name the one that says the same, so none is picked here.
    const similar = d.candidates?.map((m) => m.text) ?? [];
    return stopped(similar.length ? t('sessionHistory.compare.similar', { texts: quote(similar) }) : t('sessionHistory.compare.skipped'));
  }
  if (!d.stored_memory_id) return stopped(t('sessionHistory.compare.writeFailed'));
  if (notCompared) return { name, state: 'passed', text: notCompared };
  if (d.action === 'store') return { name, state: 'passed', text: t('sessionHistory.compare.new') };
  const texts = olds.length ? quote(olds) : '—';
  return {
    name,
    state: 'passed',
    text: d.action === 'merge' ? t('sessionHistory.compare.merged', { texts }) : t('sessionHistory.compare.updated', { texts }),
  };
}

function readStep(place: string, count: number, t: Translate): ResultStep {
  return {
    name: t('sessionHistory.step.mem.read'),
    state: 'passed',
    text: place ? t('sessionHistory.read.place', { place }) : t('sessionHistory.read.count', { count }),
  };
}

function extractStep(type: string | undefined, t: Translate): ResultStep {
  const name = t('sessionHistory.step.mem.extract');
  const label = type ? (TYPE_KEY[type] ? t(TYPE_KEY[type]) : type) : '';
  return { name, state: 'passed', text: label ? t('sessionHistory.extract.type', { type: label }) : t('sessionHistory.extract.noType') };
}

/**
 * Memory results of a session: one for each decision of an L1 run, one for each
 * failed run, and one for each stored memory that no decision names (a run
 * from before the decisions were recorded).
 */
export function memoryResults(memory: SessionMemory, firstTs: string | undefined, t: Translate): ResultItem[] {
  const out: ResultItem[] = [];
  const decided = new Set<string>();

  for (const run of [...memory.l1_runs].sort((a, b) => a.started_at_ms - b.started_at_ms)) {
    if (run.status === 'failed') {
      const inputs = run.input_refs.filter((r) => r.layer === 'l0').map((r) => r.record_id);
      out.push({
        id: `run:${run.log_id}`,
        kind: 'mem',
        title: t('sessionHistory.run.failedTitle'),
        // A failed run has no decision, so Core gives no place for its messages.
        place: '',
        tag: t('sessionHistory.tag.failed'),
        tone: 'bad',
        steps: [readStep('', inputs.length, t), { name: t('sessionHistory.step.mem.extract'), state: 'stopped', text: runError(run) }],
        rating: { type: 'extraction', id: run.log_id },
        sourceMessageId: inputs[0],
      });
      continue;
    }
    run.decisions?.forEach((d, i) => {
      const stored = d.action !== 'skip' && !!d.stored_memory_id;
      if (stored) decided.add(d.stored_memory_id!);
      const place = placeText(d.source_positions, t);
      const [tag, tone]: [string, Tone] =
        d.action === 'skip'
          ? [t('sessionHistory.tag.skipped'), '']
          : !stored
            ? [t('sessionHistory.tag.failed'), 'bad']
            : [d.action === 'store' ? t('sessionHistory.tag.new') : t('sessionHistory.tag.updated'), 'ok'];
      out.push({
        id: `${run.log_id}:${i}`,
        kind: 'mem',
        title: d.text,
        place,
        tag,
        tone,
        steps: [
          readStep(place, d.source_message_ids.length, t),
          extractStep(d.type, t),
          compareStep(d, t),
          ...(stored ? laterSteps(memory, d.stored_memory_id!, t, t('sessionHistory.topic.waiting')) : []),
        ],
        rating: { type: 'memory', id: `${run.log_id}:${i}` },
        sourceMessageId: d.source_message_ids[0],
        stored,
      });
    });
  }

  const missing = missingRecord(memory, firstTs, t);
  for (const r of memory.l1_records) {
    if (decided.has(r.id)) continue;
    const ids = r.source_message_ids ?? [];
    const place = placeText(r.source_positions, t);
    out.push({
      id: `record:${r.id}`,
      kind: 'mem',
      title: r.content,
      place,
      tag: t('sessionHistory.tag.stored'),
      tone: 'ok',
      steps: [
        ...(ids.length ? [readStep(place, ids.length, t)] : []),
        extractStep(r.type, t),
        { name: t('sessionHistory.step.mem.compare'), state: 'waiting', text: missing },
        ...laterSteps(memory, r.id, t, missing),
      ],
      rating: null,
      sourceMessageId: ids[0],
      stored: true,
    });
  }
  return out;
}

/** Stored memories with a recorded decision that no topic run has read yet. */
export function waitingForMerge(memory: SessionMemory): number {
  const merged = new Set(memory.l2_runs.flatMap((r) => r.input_refs.map((ref) => ref.record_id)));
  return memory.l1_runs
    .flatMap((r) => r.decisions ?? [])
    .filter((d) => d.action !== 'skip' && d.stored_memory_id && !merged.has(d.stored_memory_id)).length;
}

export interface DocumentView {
  id: string;
  name: string;
  /** Absent when the document no longer exists. */
  lines?: Array<{ text: string; added: boolean }>;
  sessionCount?: number;
}

/** Internal comment in which Core keeps the scope check of a profile. */
const SCOPE_MARKER = /<!--\s*agent-memory:scope=[^>]*-->/g;

/** The current text of each document that the runs wrote, with the lines that they added. */
export function documentViews(runs: DocumentRun[]): DocumentView[] {
  const byId = new Map<string, { run: DocumentRun; name: string; content?: string; added: Set<string> }>();
  for (const run of [...runs].sort((a, b) => a.finished_at_ms - b.finished_at_ms)) {
    for (const doc of run.documents) {
      const added = byId.get(doc.record_id)?.added ?? new Set<string>();
      for (const line of run.added_lines?.[doc.record_id] ?? []) added.add(line.trim());
      byId.set(doc.record_id, { run, name: doc.filename ?? '', content: doc.content, added });
    }
  }
  return [...byId].map(([id, d]) => ({
    id,
    name: d.name,
    sessionCount: d.run.session_count,
    lines: d.content
      // Topic files start with a block of file data; it is not part of the text.
      ?.replace(/^-----META-START-----\n[\s\S]*?\n-----META-END-----\n?/, '')
      .split('\n')
      .map((line) => line.trim())
      .map((line) => ({
        text: line.replace(SCOPE_MARKER, '').trim().replace(/^([-*+]|#{1,6})\s+/, ''),
        added: d.added.has(line),
      }))
      .filter((line) => line.text),
  }));
}

const PROPOSAL_STATUS_KEY: Record<string, string> = {
  pending: 'sessionHistory.proposal.pending',
  approved: 'sessionHistory.proposal.approved',
  rejected: 'sessionHistory.proposal.rejected',
  stale: 'sessionHistory.proposal.stale',
  expired: 'sessionHistory.proposal.expired',
};

export function proposalResults(proposals: SkillProposal[], t: Translate): ResultItem[] {
  return proposals.map((p) => ({
    id: `proposal:${p.proposal_id}`,
    kind: 'skill',
    title: t('sessionHistory.proposal.title', { name: p.skill_name }),
    place: t('sessionHistory.proposal.place'),
    tag: PROPOSAL_STATUS_KEY[p.status] ? t(PROPOSAL_STATUS_KEY[p.status]) : p.status,
    tone: p.status === 'pending' ? 'wait' : p.status === 'approved' ? 'ok' : '',
    steps: [],
    rating: { type: 'skill', id: p.proposal_id },
    proposal: p,
  }));
}

const DECISION_KEY: Record<string, string> = {
  injected: 'sessionHistory.used.close',
  below_min_score: 'sessionHistory.used.belowScore',
  over_budget: 'sessionHistory.used.overBudget',
  scope_blocked: 'sessionHistory.used.scopeBlocked',
};

/** The results that reached a step, whether they passed it or stopped there. All of them without a step. */
export const reachedStep = (items: ResultItem[], step: number | null) =>
  step === null ? items : items.filter((x) => x.steps.length > step);

/** One result for each memory that a recall request of this session found. */
export function usedResults(entries: InjectionEntry[], t: Translate): ResultItem[] {
  return entries.flatMap((entry) =>
    entry.candidates.map((c) => {
      const used = c.decision === 'injected';
      return {
        id: `use:${entry.id}:${c.id}`,
        kind: 'use' as const,
        title: c.preview || c.id,
        place: formatSaigon(entry.createdAt),
        tag: used ? t('sessionHistory.tag.used') : t('sessionHistory.tag.notUsed'),
        tone: (used ? 'ok' : '') as Tone,
        steps: [
          { name: t('sessionHistory.step.use.query'), state: 'passed' as const, text: t('sessionHistory.used.question', { query: entry.query }) },
          {
            name: t('sessionHistory.step.use.found'),
            state: 'passed' as const,
            text: typeof c.score === 'number' ? t('sessionHistory.used.score', { score: c.score.toFixed(2) }) : t('sessionHistory.used.noScore'),
          },
          {
            name: t('sessionHistory.step.use.decide'),
            state: used ? ('passed' as const) : ('stopped' as const),
            text: DECISION_KEY[c.decision] ? t(DECISION_KEY[c.decision]) : c.decision,
          },
        ],
        rating: { type: 'injection' as const, id: `${entry.id}:${c.id}` },
      };
    }),
  );
}
