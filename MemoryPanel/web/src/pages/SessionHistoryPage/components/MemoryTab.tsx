/**
 * Memories of one session, level by level: the messages (L0), the memories
 * made from them (L1), the topics (L2) and the profile (L3).
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from 'tea-component';
import type { SessionMemory, SessionMessage } from '../../../lib/api/session-history';
import { documentViews, waitingForMerge, type DocumentView, type ResultItem } from '../lib/results';
import type { Part } from '../lib/stores';
import { ResultList, type RowContext } from './ResultRow';

export interface MessagesView {
  part: Part<{ messages: SessionMessage[]; total: number }>;
  userName: string;
  agentName: string;
  loadMore: () => void;
  /** Null when this user cannot open the session in Chat_Memory. */
  openChat: (() => void) | null;
}

function Level(props: { id: string; name: string; desc: string; count?: string; children: ReactNode }) {
  return (
    <section className="_sh-level">
      <h3>
        <span className="_sh-kind _sh-kind--mem">{props.id}</span> {props.name}{' '}
        <span className="_sh-mut _sh-small">{props.count}</span>
      </h3>
      <p className="_sh-mut _sh-small">{props.desc}</p>
      {props.children}
    </section>
  );
}

function Documents(props: { docs: DocumentView[]; title: (doc: DocumentView) => string }) {
  const { t } = useTranslation();
  return (
    <>
      {props.docs.map((doc) => (
        <article key={doc.id} className="_sh-doc">
          <b>{props.title(doc)}</b>
          {doc.sessionCount !== undefined && doc.lines && (
            <p className="_sh-mut _sh-small">{t('sessionHistory.doc.sessions', { count: doc.sessionCount })}</p>
          )}
          {doc.lines ? (
            <ul>
              {doc.lines.map((line, i) => (
                <li key={i}>{line.added ? <mark>{line.text}</mark> : line.text}</li>
              ))}
            </ul>
          ) : (
            <p className="_sh-mut">{t('sessionHistory.doc.gone')}</p>
          )}
        </article>
      ))}
    </>
  );
}

function Messages({ view }: { view: MessagesView }) {
  const { t } = useTranslation();
  const { part } = view;
  const messages = part.data?.messages ?? [];
  const who = (role: string) => (role === 'user' ? view.userName : role === 'assistant' ? view.agentName : role);
  return (
    <>
      {messages.map((m, i) => (
        <div key={m.id} className={m.role === 'user' ? '_sh-say' : '_sh-say _sh-say--ai'}>
          <small>{t('sessionHistory.l0.message', { n: i + 1, who: who(m.role) })}</small>
          <div className="_sh-text">{m.content}</div>
        </div>
      ))}
      {part.loading && <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>}
      {part.error && <div className="_sh-error">{part.error}</div>}
      <div className="_sh-links">
        {part.data && messages.length < part.data.total && (
          <Button type="weak" loading={part.loading} onClick={view.loadMore}>
            {t('sessionHistory.loadMore')}
          </Button>
        )}
        {view.openChat && (
          <Button type="link" onClick={view.openChat}>
            {/* No total yet, or a failed read, is not a count of zero. */}
            {part.data
              ? t('sessionHistory.link.allMessages', { count: part.data.total })
              : t('sessionHistory.link.allMessagesUncounted')}{' '}
            ↗
          </Button>
        )}
      </div>
    </>
  );
}

export function MemoryTab(props: {
  memory: SessionMemory | null;
  loading: boolean;
  error: string | null;
  /** Memory results of the session; the L1 level shows them. */
  items: ResultItem[];
  /** Why a step of this session has no record. */
  missing: string;
  /** The session started before the run records did. */
  older: boolean;
  userName: string;
  messages: MessagesView;
  rows: RowContext;
}) {
  const { t } = useTranslation();
  const { memory } = props;
  const topics = memory ? documentViews(memory.l2_runs) : [];
  const existingTopics = topics.filter((d) => d.lines).length;
  const profile = memory?.l3_run ? documentViews([memory.l3_run]) : [];
  const waiting = memory ? waitingForMerge(memory) : 0;
  const runProblems = (memory?.l2_runs ?? []).filter((r) => r.status === 'failed' || !r.output_refs.length);
  const note = (text: string) => <p className="_sh-mut _sh-none">{text}</p>;
  const status = props.loading ? note(t('sessionHistory.loading')) : <div className="_sh-error">{props.error}</div>;
  const written = props.items.filter((x) => x.tone === 'ok').length;
  // A level of an old session that shows why it is empty has no count: a zero would say more than the records show.
  const noMemory = props.older && !props.items.length;
  const noTopic = props.older && !topics.length && !runProblems.length && !waiting;
  const noProfile = props.older && !memory?.l3_run;

  return (
    <div className="_sh-levels">
      <Level
        id="L0"
        name={t('memory.layer.L0.short')}
        desc={t('sessionHistory.level.l0')}
        count={props.messages.part.data ? t('sessionHistory.count.messages', { count: props.messages.part.data.total }) : undefined}
      >
        <Messages view={props.messages} />
      </Level>
      <Level
        id="L1"
        name={t('memory.layer.L1.short')}
        desc={t('sessionHistory.level.l1')}
        count={memory && !noMemory ? t('sessionHistory.count.written', { count: written }) : undefined}
      >
        {memory ? <ResultList items={props.items} rows={props.rows} empty={props.older ? props.missing : t('sessionHistory.none.mem')} /> : status}
      </Level>
      <Level
        id="L2"
        name={t('memory.layer.L2.short')}
        desc={t('sessionHistory.level.l2')}
        count={memory && !noTopic ? t('sessionHistory.count.topics', { count: existingTopics }) : undefined}
      >
        {!memory ? (
          status
        ) : (
          <>
            {existingTopics > 0 && <p className="_sh-mut _sh-small">{t('sessionHistory.doc.marked')}</p>}
            <Documents docs={topics} title={(d) => d.name || t('sessionHistory.doc.topic')} />
            {runProblems.map((r) => (
              <p key={r.log_id} className="_sh-mut _sh-none">
                {r.status === 'failed'
                  ? t('sessionHistory.topic.failed', { error: r.error_message || r.error_kind || '—' })
                  : t('sessionHistory.topic.nothing', { reason: r.empty_reason || '—' })}
              </p>
            ))}
            {waiting > 0 && note(t('sessionHistory.topic.pending', { count: waiting }))}
            {!topics.length && !runProblems.length && !waiting && note(props.older ? props.missing : t('sessionHistory.topic.none'))}
          </>
        )}
      </Level>
      <Level
        id="L3"
        name={t('memory.layer.L3.short')}
        desc={t('sessionHistory.level.l3')}
        count={
          memory && !noProfile
            ? t(profile.length ? 'sessionHistory.profile.updated' : 'sessionHistory.profile.notUpdated')
            : undefined
        }
      >
        {!memory ? (
          status
        ) : profile.length ? (
          <>
            <p className="_sh-mut _sh-small">{t('sessionHistory.doc.marked')}</p>
            <Documents docs={profile} title={() => t('sessionHistory.doc.profile', { name: props.userName })} />
          </>
        ) : memory.l3_run?.status === 'failed' ? (
          note(t('sessionHistory.profile.failed', { error: memory.l3_run.error_message || memory.l3_run.error_kind || '—' }))
        ) : memory.l3_run ? (
          note(t('sessionHistory.profile.nothing', { reason: memory.l3_run.empty_reason || '—' }))
        ) : (
          note(props.older ? props.missing : t('sessionHistory.profile.none'))
        )}
      </Level>
    </div>
  );
}
