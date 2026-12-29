/**
 * The right side of the page: head of the selected session and its tabs. Each
 * tab reads its own part, so an error in one does not empty the others.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from 'tea-component';
import type { SessionItem } from '../../../lib/api/session-history';
import {
  memoryResults,
  missingRecord,
  proposalResults,
  reachedStep,
  recallLogExpired,
  usedResults,
  type ResultItem,
  type ResultKind,
} from '../lib/results';
import { keepTabInRow } from '../lib/scroll';
import { SKILL_STEPS, skillNotes, taskResults } from '../lib/task-results';
import type { SessionState } from '../lib/stores';
import { KIND_KEY, ResultList, type RowContext } from './ResultRow';
import { MemoryTab, type MessagesView } from './MemoryTab';
import { SkillLoadsSection, SkillLoadsTile } from './SkillLoads';
import { useErrorText } from '../../ProcessingHistoryPage/components/shared';

export const TABS = ['overview', 'memory', 'skills', 'used', 'raw'] as const;
export type TabId = (typeof TABS)[number];

const TAB_KEY: Record<TabId, string> = {
  overview: 'sessionHistory.tab.overview',
  memory: 'sessionHistory.tab.memory',
  skills: 'sessionHistory.tab.skills',
  used: 'sessionHistory.tab.used',
  raw: 'sessionHistory.tab.raw',
};

const KIND_DESC: Record<ResultKind, string> = {
  mem: 'sessionHistory.desc.mem',
  skill: 'sessionHistory.desc.skill',
  use: 'sessionHistory.desc.use',
};

const KIND_TAB: Record<ResultKind, TabId> = { mem: 'memory', skill: 'skills', use: 'used' };

const USE_STEPS = ['sessionHistory.step.use.query', 'sessionHistory.step.use.found', 'sessionHistory.step.use.decide'];

/** How many results passed each step; a click shows only the ones that reached it. */
function StepStrip(props: { names: string[]; items: ResultItem[]; step: number | null; onStep: (step: number | null) => void }) {
  return (
    <div className="_sh-strip">
      {props.names.map((name, i) => (
        <button
          key={name}
          type="button"
          className="_sh-stage"
          aria-pressed={props.step === i}
          onClick={() => props.onStep(props.step === i ? null : i)}
        >
          <span className="_sh-small">
            {i + 1}. {name}
          </span>
          <span className="_sh-number">{props.items.filter((x) => x.steps[i]?.state === 'passed').length}</span>
        </button>
      ))}
    </div>
  );
}

export function SessionHead(props: {
  sessionId: string;
  session: SessionItem | null;
  userName: string;
  agentName: string;
  date: string;
  openChat: (() => void) | null;
  /** Why there is no link to the original chat. */
  chatNote: string | null;
}) {
  const { t } = useTranslation();
  const { session } = props;
  return (
    <div className="_sh-card _sh-pad _sh-head">
      <h2>{session ? session.first_user_message || t('sessionHistory.list.untitled') : props.sessionId}</h2>
      <p className="_sh-mut">
        {[props.userName, props.agentName, props.date, session && t('sessionHistory.count.messages', { count: session.message_count })]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <p className="_sh-mono _sh-mut">{props.sessionId}</p>
      {props.openChat && (
        <Button type="link" onClick={props.openChat}>
          {t('sessionHistory.link.session')} ↗
        </Button>
      )}
      {props.chatNote && <p className="_sh-mut _sh-small">{props.chatNote}</p>}
    </div>
  );
}

export function SessionTabs(props: {
  state: SessionState;
  tab: TabId;
  onTab: (tab: TabId) => void;
  userName: string;
  messages: Omit<MessagesView, 'part' | 'userName'>;
  rows: RowContext;
  /** Content of the Raw model calls tab. The tab is there only with it: the team has Langfuse on. */
  raw?: ReactNode;
}) {
  const { t } = useTranslation();
  const { state, tab, rows } = props;
  const [step, setStep] = useState<number | null>(null);

  const { detail, used, head, skillLoads } = state;
  const memory = detail.data?.memory ?? null;
  const proposals = detail.data?.proposals ?? null;
  // A failed part carries a fixed code; the page says which part it is and why.
  const errorText = useErrorText();
  const partError = (key: string, code: string | undefined) => (code ? t(key, { error: errorText(code) }) : null);
  const memoryError = detail.error ?? partError('sessionHistory.error.memory', detail.data?.memory_error);
  const proposalError = detail.error ?? partError('sessionHistory.error.proposals', detail.data?.proposals_error);
  const firstTs = head.data?.first_ts;

  const items: Record<ResultKind, ResultItem[] | null> = {
    mem: memory && memoryResults(memory, firstTs, t),
    skill: proposals && proposalResults(proposals, t),
    use: used.data && usedResults(used.data.items, t),
  };
  const missing = memory ? missingRecord(memory, firstTs, t) : '';
  const older = missing !== '' && missing !== t('sessionHistory.missing.noRecord');
  // While skill suggestions are on, the skill counts are those of the tasks; the change proposals are listed below them.
  // A session has tasks to count only when a split stored some.
  const skills = memory?.skill_suggestions ?? null;
  const tasks = skills?.tasks.length ? taskResults(skills, t) : null;
  // The tasks come with the memory records. When the whole request failed, the proposals below say so.
  const taskError = partError(
    'sessionHistory.error.skills',
    memory ? memory.skill_suggestions_error : detail.data?.memory_error,
  );
  const sectionState: Record<ResultKind, { loading: boolean; error: string | null }> = {
    mem: { loading: detail.loading, error: memoryError },
    skill: { loading: detail.loading, error: proposalError },
    use: { loading: used.loading, error: used.error },
  };
  const status = (kind: ResultKind) =>
    sectionState[kind].error ? (
      <div className="_sh-error">{sectionState[kind].error}</div>
    ) : (
      <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>
    );
  const good = (kind: ResultKind) => items[kind]?.filter((x) => x.tone === 'ok').length ?? 0;
  // The rows of the overview. A result without a tone, such as a rejected proposal, has none.
  const rowsOf = (kind: ResultKind) => items[kind]?.filter((x) => x.tone) ?? [];
  const tabKind: Partial<Record<TabId, ResultKind>> = { memory: 'mem', skills: 'skill', used: 'use' };
  const expired = !!used.data && !used.data.items.length && recallLogExpired(head.data?.last_ts, Date.now());
  const results = [...rowsOf('mem'), ...(tasks ?? []).filter((x) => x.tone), ...rowsOf('skill')];
  // Why a count of zero would say more than the records show.
  const unknown: Record<ResultKind, string | null> = {
    mem: older && items.mem?.length === 0 ? missing : null,
    // Without a finished run, no task does not mean that the session has none; the first note says why.
    skill:
      skills && !tasks && skills.run?.status !== 'done' && items.skill?.length === 0
        ? skillNotes(skills, firstTs, t)[0]
        : null,
    use: expired ? t('sessionHistory.used.expired') : null,
  };

  // A narrow screen cuts the tab row, and a tile or the URL can select a tab outside it.
  const tabRow = useRef<HTMLDivElement>(null);
  // A tab that shows why its list is empty has no count.
  const tabCount = (id: TabId) => {
    const kind = tabKind[id];
    if (!kind || unknown[kind]) return undefined;
    return kind === 'skill' && tasks ? tasks.length : items[kind]?.length;
  };
  const tabs = TABS.filter((id) => id !== 'raw' || !!props.raw);
  const tabWidths = tabs.map(tabCount).join();
  useEffect(() => {
    const row = tabRow.current;
    const selected = row?.querySelector('[aria-selected="true"]');
    if (row && selected) keepTabInRow(row, selected);
  }, [tab, tabWidths]);

  return (
    <div className="_sh-card">
      <div ref={tabRow} className="_sh-tabs" role="tablist">
        {tabs.map((id) => {
          const count = tabCount(id);
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className="_sh-tab"
              onClick={() => {
                setStep(null);
                props.onTab(id);
              }}
            >
              {t(TAB_KEY[id])}
              {count !== undefined && ` (${count})`}
            </button>
          );
        })}
      </div>
      <div className="_sh-pad">
        {tab === 'raw' && props.raw}
        {tab === 'overview' && (
          <>
            <div className="_sh-over">
              {(['mem', 'skill', 'use'] as const).map((kind) => (
                <button key={kind} type="button" className="_sh-card _sh-tile" onClick={() => props.onTab(KIND_TAB[kind])}>
                  <span className={`_sh-kind _sh-kind--${kind}`}>{t(KIND_KEY[kind])}</span>
                  {unknown[kind] ? (
                    <span className="_sh-mut _sh-block">{unknown[kind]}</span>
                  ) : kind === 'skill' && tasks ? (
                    <span className="_sh-number">
                      {tasks.filter((x) => x.tone === 'ok').length}
                      <span className="_sh-mut _sh-small"> {t('sessionHistory.overview.of', { total: tasks.length })}</span>
                    </span>
                  ) : items[kind] ? (
                    <span className="_sh-number">
                      {/* A proposal that waits counts as well as an approved one. */}
                      {kind === 'skill' ? rowsOf(kind).length : good(kind)}
                      <span className="_sh-mut _sh-small"> {t('sessionHistory.overview.of', { total: items[kind]!.length })}</span>
                    </span>
                  ) : (
                    status(kind)
                  )}
                  <span className="_sh-mut _sh-block">{t(kind === 'skill' && tasks ? 'sessionHistory.desc.tasks' : KIND_DESC[kind])}</span>
                </button>
              ))}
              <SkillLoadsTile part={skillLoads} onOpen={() => props.onTab('skills')} />
            </div>
            <p className="_sh-sub">{t('sessionHistory.overview.results')}</p>
            {memoryError && <div className="_sh-error">{memoryError}</div>}
            {proposalError && proposalError !== memoryError && <div className="_sh-error">{proposalError}</div>}
            {memory?.skill_suggestions_error && <div className="_sh-error">{taskError}</div>}
            {detail.loading ? (
              <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>
            ) : (
              // A failed read gives no rows, which is not an empty result: that needs every read.
              (results.length > 0 || unknown.mem || (items.mem && items.skill && !memory?.skill_suggestions_error)) && (
                <ResultList items={results} rows={rows} showKind empty={unknown.mem ?? unknown.skill ?? t('sessionHistory.none.results')} />
              )
            )}
          </>
        )}
        {tab === 'memory' && (
          <MemoryTab
            memory={memory}
            loading={detail.loading}
            error={memoryError}
            items={items.mem ?? []}
            missing={missing}
            older={older}
            userName={props.userName}
            messages={{ ...props.messages, part: state.messages, userName: props.userName }}
            rows={rows}
          />
        )}
        {tab === 'skills' && (
          <>
            <SkillLoadsSection part={skillLoads} rows={rows} />
            {detail.loading ? (
              <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>
            ) : detail.error ? null : taskError ? (
              <div className="_sh-error">{taskError}</div>
            ) : skills ? (
              <>
                <p className="_sh-mut">{t('sessionHistory.desc.tasks')}</p>
                <StepStrip names={SKILL_STEPS.map((key) => t(key))} items={tasks ?? []} step={step} onStep={setStep} />
                {skillNotes(skills, firstTs, t).map((note) => (
                  <p key={note} className="_sh-mut">
                    {note}
                  </p>
                ))}
                {tasks && (
                  <ResultList
                    items={reachedStep(tasks, step)}
                    rows={rows}
                    empty={t('sessionHistory.none.step')}
                  />
                )}
              </>
            ) : (
              // Skill suggestions are off; only change proposals exist.
              <p className="_sh-mut">{t('sessionHistory.skills.noTasks')}</p>
            )}
            <p className="_sh-sub">{t('sessionHistory.skills.proposals')}</p>
            {items.skill ? <ResultList items={items.skill} rows={rows} empty={t('sessionHistory.none.skill')} /> : status('skill')}
          </>
        )}
        {tab === 'used' && (
          <>
            <p className="_sh-mut">
              {t('sessionHistory.desc.use')} {t('sessionHistory.used.kept')}
              {used.data && !expired && ` ${t('sessionHistory.used.stepHint')}`}
            </p>
            {used.error && <div className="_sh-error">{used.error}</div>}
            {expired && <p className="_sh-mut _sh-none">{unknown.use}</p>}
            {used.data && !expired && (
              <>
                <StepStrip names={USE_STEPS.map((key) => t(key))} items={items.use!} step={step} onStep={setStep} />
                <ResultList
                  items={reachedStep(items.use!, step)}
                  rows={rows}
                  empty={step === null ? t('sessionHistory.none.use') : t('sessionHistory.none.step')}
                />
              </>
            )}
            {!used.data && used.loading && <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>}
          </>
        )}
      </div>
    </div>
  );
}
