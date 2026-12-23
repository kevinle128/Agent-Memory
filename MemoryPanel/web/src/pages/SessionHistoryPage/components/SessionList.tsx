/** The left side of the page: search by session id and user, and the sessions of the team. */
import { useTranslation } from 'react-i18next';
import { Button, Input, Select } from 'tea-component';
import { StatusTag } from '../../../components/StatusTag';
import type { SessionItem, SessionKey } from '../../../lib/api/session-history';
import { formatSaigon } from '../../SkillsPage/lib/skill-scope';
import type { ListState } from '../lib/stores';

export const sessionDate = (iso: string | undefined) => (iso ? formatSaigon(Date.parse(iso)) : '');

function Chips({ session }: { session: SessionItem }) {
  const { t } = useTranslation();
  const memory = session.has_failed_run
    ? { theme: 'error' as const, label: t('sessionHistory.chip.memoryFailed') }
    : session.l1_count > 0
      ? { theme: 'success' as const, label: t('sessionHistory.chip.memories', { count: session.l1_count }) }
      : { theme: 'default' as const, label: t('sessionHistory.chip.noMemory') };
  return (
    <span className="_sh-chips">
      <StatusTag label={memory.label} theme={memory.theme} />
      {!!session.task_count && <StatusTag label={t('sessionHistory.chip.tasks', { count: session.task_count })} theme="default" />}
      {/* No count means that it could not be read, so no chip claims "none". A session with tasks has its own chip. */}
      {session.proposal_count !== undefined && (session.proposal_count > 0 || !session.task_count) && (
        <StatusTag
          label={
            session.proposal_count > 0
              ? t('sessionHistory.chip.suggestions', { count: session.proposal_count })
              : t('sessionHistory.chip.noSuggestion')
          }
          theme={session.proposal_count > 0 ? 'success' : 'default'}
        />
      )}
    </span>
  );
}

export function SessionList(props: {
  list: ListState;
  search: string;
  onSearch: (value: string) => void;
  userId: string;
  onUser: (userId: string) => void;
  users: Array<{ user_id: string; username?: string }>;
  selected: SessionKey | null;
  onSelect: (session: SessionItem) => void;
  onLoadMore: () => void;
  memberName: (userId: string) => string;
  agentName: (agentId: string) => string;
}) {
  const { t } = useTranslation();
  const { list, selected } = props;
  return (
    <aside className="_sh-card _sh-list" aria-label={t('sessionHistory.list.label')}>
      <div className="_sh-find">
        <label>
          <span>{t('sessionHistory.list.sessionId')}</span>
          <Input
            size="full"
            type="search"
            value={props.search}
            placeholder={t('sessionHistory.list.sessionIdPlaceholder')}
            onChange={(v) => props.onSearch(v)}
          />
        </label>
        <label>
          <span>{t('sessionHistory.list.user')}</span>
          <Select
            appearance="button"
            size="full"
            value={props.userId}
            onChange={props.onUser}
            options={[
              { value: '', text: t('sessionHistory.list.allUsers') },
              ...props.users.map((u) => ({ value: u.user_id, text: u.username || u.user_id })),
            ]}
          />
        </label>
      </div>
      <div className="_sh-rows">
        {list.rows.map((s) => {
          const current =
            selected?.sessionId === s.session_id && selected.userId === s.user_id && selected.agentId === s.agent_id;
          return (
            <button
              key={`${s.user_id} ${s.agent_id} ${s.session_id}`}
              type="button"
              className="_sh-session"
              aria-current={current}
              onClick={() => props.onSelect(s)}
            >
              <b>{s.first_user_message || t('sessionHistory.list.untitled')}</b>
              <span className="_sh-mut _sh-small">
                {props.memberName(s.user_id)} · {props.agentName(s.agent_id)} · {sessionDate(s.last_ts)}
              </span>
              <span className="_sh-mono _sh-mut">{s.session_id.length > 18 ? `${s.session_id.slice(0, 18)}…` : s.session_id}</span>
              <Chips session={s} />
            </button>
          );
        })}
        {list.loading && <p className="_sh-mut _sh-pad">{t('sessionHistory.loading')}</p>}
        {list.error && <div className="_sh-error">{list.error}</div>}
        {!list.loading && !list.error && !list.rows.length && <p className="_sh-mut _sh-pad">{t('sessionHistory.list.none')}</p>}
        {list.hasMore && !list.loading && (
          <div className="_sh-more">
            <Button type="weak" onClick={props.onLoadMore}>
              {t('sessionHistory.loadMore')}
            </Button>
          </div>
        )}
      </div>
    </aside>
  );
}
