/**
 * Session History — what one session gave to memory and to skills, and which
 * memories it used. For team admins.
 *
 * The menu hides the page from other users, and the Panel server checks the
 * role again on every call. The selected session and the tab live in the URL.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuthStore } from '@/stores/auth';
import { isGlobalAdmin, isTeamAdmin, useAgents, useTeams } from '@/services';
import { tea } from '@/lib/tea-bridge';
import { sessionHistoryApi, type SessionItem, type SessionKey } from '@/lib/api/session-history';
import { processingHistoryApi, type FeedbackRating, type InjectionEntry } from '@/lib/api/processing-history';
import { approveSkillProposal, rejectSkillProposal, type SkillProposal } from '@/lib/api/skill-api';
import { decideProposal } from '@/lib/proposal-decision';
import { teamLangfuseApi } from '@/lib/api/team-langfuse';
import '@/components/skill-diff/skill-scope.css';
import { useFeedback } from '@/pages/ProcessingHistoryPage/hooks/useFeedback';
import { ProposalDiff } from '@/pages/ProcessingHistoryPage/components/SkillSuggestionsTab';
import { shortId, useErrorText } from '@/pages/ProcessingHistoryPage/components/shared';
import '@/pages/ProcessingHistoryPage/styles/processing-history.css';
import { createListStore, createSessionStore } from './lib/stores';
import { createReveal } from './lib/scroll';
import type { ResultItem } from './lib/results';
import { SessionList, sessionDate } from './components/SessionList';
import { SessionHead, SessionTabs, TABS, type TabId } from './components/SessionView';
import { ProposalBody } from './components/ProposalBody';
import { RawCallsTab } from './components/RawCallsTab';
import type { RowContext } from './components/ResultRow';
import './styles/session-history.css';

/** Wait for a pause in typing before the search reads again. */
const SEARCH_DELAY_MS = 300;
const INJECTION_PAGE = 200;
/** Same width as the one column rule of the page styles. */
const ONE_COLUMN = '(max-width: 1000px)';

async function findSession(teamId: string, key: SessionKey): Promise<SessionItem | null> {
  const page = await sessionHistoryApi.list({
    teamId,
    userId: key.userId,
    sessionIdContains: key.sessionId,
    limit: 100,
  });
  return (
    page.sessions.find(
      (s) => s.session_id === key.sessionId && s.user_id === key.userId && s.agent_id === key.agentId,
    ) ?? null
  );
}

async function usedMemories(teamId: string, key: SessionKey) {
  const items: InjectionEntry[] = [];
  let read = 0;
  let total = 0;
  do {
    const page = await processingHistoryApi.injections({
      teamId,
      sessionId: key.sessionId,
      agentId: key.agentId,
      limit: INJECTION_PAGE,
      offset: read,
    });
    total = page.total;
    read += page.items.length;
    // A shared agent can serve two users with the same session id.
    items.push(...page.items.filter((e) => e.userId === key.userId));
    if (!page.items.length) break;
  } while (read < total);
  return { items, total: items.length, limit: INJECTION_PAGE, offset: 0 };
}

export function SessionHistoryPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const errorText = useErrorText();
  const { auth } = useAuthStore();
  const { activeTeam, activeTeamId } = useTeams();
  const { agents } = useAgents(activeTeamId);
  const [params, setParams] = useSearchParams();

  const userId = auth?.user_id ?? '';
  const allowed = !!auth && (isGlobalAdmin(auth.user, auth.isAdmin) || isTeamAdmin(activeTeam, userId));

  const sessionId = params.get('session') ?? '';
  const sessionUser = params.get('user') ?? '';
  const agentId = params.get('agent') ?? '';
  // The team that has Langfuse on; a failed read gives no tab.
  const [langfuseTeam, setLangfuseTeam] = useState('');
  const rawEnabled = !!activeTeamId && langfuseTeam === activeTeamId;
  useEffect(() => {
    if (!activeTeamId || !allowed) return;
    let current = true;
    teamLangfuseApi.get(activeTeamId).then(
      (row) => current && setLangfuseTeam(row.enabled ? activeTeamId : ''),
      () => current && setLangfuseTeam(''),
    );
    return () => {
      current = false;
    };
  }, [activeTeamId, allowed]);

  const tabParam = params.get('tab') as TabId | null;
  const tab: TabId = tabParam && TABS.includes(tabParam) && (tabParam !== 'raw' || rawEnabled) ? tabParam : 'overview';

  const [listStore] = useState(() => createListStore(sessionHistoryApi.list, errorText));
  const [store] = useState(() =>
    createSessionStore(
      {
        head: findSession,
        get: sessionHistoryApi.get,
        messages: sessionHistoryApi.messages,
        used: usedMemories,
        skillLoads: sessionHistoryApi.skillLoads,
      },
      errorText,
    ),
  );
  const list = useSyncExternalStore(listStore.subscribe, listStore.getState);
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const [reveal] = useState(() => createReveal(() => window.matchMedia(ONE_COLUMN).matches));
  const detailRef = useRef<HTMLDivElement>(null);
  // The content area of the app shell is the part that scrolls.
  const showHead = useCallback(() => {
    const column = detailRef.current;
    reveal.shown(column?.closest('._memory-content-body') ?? null, column);
  }, [reveal]);
  useEffect(showHead, [showHead, state.key]);

  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [filterUser, setFilterUser] = useState('');
  const [open, setOpen] = useState<Map<string, ResultItem>>(new Map());
  const [deciding, setDeciding] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!activeTeamId || !allowed) return;
    void listStore.load(activeTeamId, {
      ...(filterUser ? { userId: filterUser } : {}),
      ...(query ? { sessionIdContains: query } : {}),
    });
  }, [listStore, activeTeamId, allowed, filterUser, query]);

  // A session belongs to one team: another team starts with no selection.
  const [shownTeam, setShownTeam] = useState(activeTeamId);
  useEffect(() => {
    if (activeTeamId === shownTeam) return;
    if (shownTeam) setParams({}, { replace: true });
    setFilterUser('');
    setShownTeam(activeTeamId);
  }, [activeTeamId, shownTeam, setParams]);

  useEffect(() => {
    setOpen(new Map());
    if (activeTeamId && activeTeamId === shownTeam && allowed && sessionId && sessionUser && agentId) {
      store.select(activeTeamId, { sessionId, userId: sessionUser, agentId });
    } else {
      store.clear();
    }
  }, [store, activeTeamId, shownTeam, allowed, sessionId, sessionUser, agentId]);

  // Ratings of the rows that are open; a closed row does not show one.
  const ratedIds = (type: string) =>
    [...open.values()].flatMap((item) => (item.rating?.type === type ? [item.rating.id] : []));
  const feedback = {
    memory: useFeedback(activeTeamId, 'memory', ratedIds('memory')),
    extraction: useFeedback(activeTeamId, 'extraction', ratedIds('extraction')),
    skill: useFeedback(activeTeamId, 'skill', ratedIds('skill')),
    injection: useFeedback(activeTeamId, 'injection', ratedIds('injection')),
    skill_use: useFeedback(activeTeamId, 'skill_use', ratedIds('skill_use')),
  };

  const memberName = useCallback(
    (id: string) =>
      activeTeam?.members.find((m) => m.user_id === id)?.username || (id === userId ? (auth?.user ?? id) : shortId(id)),
    [activeTeam, userId, auth?.user],
  );
  const agentName = (id: string) => agents.find((a) => a.agent_id === id)?.name ?? shortId(id);

  if (!activeTeamId) return <div className="_sh-page _sh-mut">{t('sessionHistory.noTeam')}</div>;
  if (!allowed) return <div className="_sh-page _sh-mut">{t('sessionHistory.adminOnly')}</div>;

  const key = state.key;
  // Chat_Memory opens only agents of the current user.
  const ownAgent = !!key && agents.some((a) => a.agent_id === key.agentId && a.owner_user_id === userId);
  const openChat = (messageId?: string) => {
    if (!key) return;
    const qs = new URLSearchParams({ agent: key.agentId, session: key.sessionId });
    if (messageId) qs.set('message', messageId);
    navigate(`/memory?${qs.toString()}`);
  };

  async function decide(proposal: SkillProposal, decision: 'approve' | 'reject', reason: string) {
    setDeciding(proposal.proposal_id);
    try {
      const res = await decideProposal(
        { approve: approveSkillProposal, reject: rejectSkillProposal },
        { teamId: activeTeamId!, userId, proposal, decision, reason },
      );
      if (res.status === 'reason_required') {
        tea.notify.warning(t('history.skills.reasonRequired'));
        return;
      }
      if (res.status === 'approved') {
        tea.notify.success(t('skillScope.proposals.applied', { name: proposal.skill_name, version: res.version }));
      } else {
        tea.notify.success(t('history.skills.rejected', { name: proposal.skill_name }));
      }
      await store.reloadDetail();
    } catch (err) {
      tea.notify.error(errorText(err));
      await store.reloadDetail();
    } finally {
      setDeciding(null);
    }
  }

  const myRating = (item: ResultItem) => {
    if (!item.rating) return undefined;
    const of = feedback[item.rating.type];
    return of.of(item.rating.id).find((e) => e.user_id === of.userId);
  };

  const rows: RowContext = {
    open,
    toggle: (item) =>
      setOpen((prev) => {
        const next = new Map(prev);
        if (!next.delete(item.id)) next.set(item.id, item);
        return next;
      }),
    myRating: (item) => myRating(item)?.rating ?? null,
    ratingBusy: (item) => !!item.rating && feedback[item.rating.type].busyId === item.rating.id,
    rate: (item, rating: FeedbackRating | null) => {
      // The note that was written on the Processing History page stays.
      if (item.rating) void feedback[item.rating.type].set(item.rating.id, rating, myRating(item)?.note ?? '');
    },
    links: (item) =>
      !ownAgent
        ? []
        : [
            ...(item.sourceMessageId || item.proposal
              ? [{ label: t('sessionHistory.link.original'), onClick: () => openChat(item.sourceMessageId) }]
              : []),
            ...(item.stored ? [{ label: t('sessionHistory.link.chatMemory'), onClick: () => openChat() }] : []),
          ],
    openMessage: ownAgent ? openChat : undefined,
    body: (item) => {
      const p = item.proposal;
      if (!p) return null;
      return (
        <ProposalBody
          proposal={p}
          busy={deciding === p.proposal_id}
          decidedBy={p.decided_by ? memberName(p.decided_by) : '—'}
          onDecide={(decision, reason) => void decide(p, decision, reason)}
          diff={
            // An open proposal shows what an approval would change now; a decided one, what it was made for.
            <ProposalDiff
              teamId={activeTeamId}
              proposal={p}
              againstCurrent={p.status === 'pending' || p.status === 'stale'}
            />
          }
        />
      );
    },
  };

  const select = (s: SessionItem) => {
    reveal.ask();
    // The head of the session that is selected already is on the page.
    if (key?.sessionId === s.session_id && key.userId === s.user_id && key.agentId === s.agent_id) {
      showHead();
    }
    setParams({ session: s.session_id, user: s.user_id, agent: s.agent_id });
  };

  return (
    <div className="_sh-page">
      <div className="_sh-title">
        <h2>{t('sessionHistory.pageTitle')}</h2>
        <p className="_sh-mut">{t('sessionHistory.pageSub')}</p>
      </div>
      <div className="_sh-columns">
        <SessionList
          list={list}
          search={search}
          onSearch={setSearch}
          userId={filterUser}
          onUser={setFilterUser}
          users={activeTeam?.members ?? []}
          selected={key}
          onSelect={select}
          onLoadMore={() => void listStore.loadMore()}
          memberName={memberName}
          agentName={agentName}
        />
        <div ref={detailRef} className={key ? '_sh-detail _sh-detail--open' : '_sh-detail'}>
          {!key ? (
            <div className="_sh-card _sh-empty">
              <h2>{t('sessionHistory.empty.title')}</h2>
              <p className="_sh-mut">{t('sessionHistory.empty.text')}</p>
            </div>
          ) : (
            <>
              <SessionHead
                sessionId={key.sessionId}
                session={state.head.data}
                userName={memberName(key.userId)}
                agentName={agentName(key.agentId)}
                date={sessionDate(state.head.data?.last_ts)}
                openChat={ownAgent ? () => openChat() : null}
                // The team list of agents must be loaded before the page can say whose agent it is.
                chatNote={!ownAgent && agents.length ? t('memory.deepLink.notOwnAgent') : null}
              />
              {state.head.error && <div className="_sh-error">{state.head.error}</div>}
              <SessionTabs
                key={`${key.userId} ${key.agentId} ${key.sessionId}`}
                state={state}
                tab={tab}
                onTab={(next) => setParams({ session: sessionId, user: sessionUser, agent: agentId, tab: next })}
                userName={memberName(key.userId)}
                messages={{
                  agentName: agentName(key.agentId),
                  loadMore: () => void store.loadMoreMessages(),
                  openChat: ownAgent ? () => openChat() : null,
                }}
                rows={rows}
                raw={rawEnabled ? <RawCallsTab teamId={activeTeamId} sessionKey={key} /> : undefined}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
