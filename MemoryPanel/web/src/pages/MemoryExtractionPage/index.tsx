import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { StatusTip } from 'tea-component';
import { useAuthStore } from '@/stores/auth';
import { isGlobalAdmin, isTeamAdmin, useTeams } from '@/services';
import { membersApi } from '@/lib/api/teams';
import { teamMemoryExtractionApi } from '@/lib/api/team-memory-extraction';
import { createMemoryExtractionStore, viewOf } from './lib/store';
import './style.css';

const api = { ...teamMemoryExtractionApi, members: membersApi.list };
export function MemoryExtractionPage() {
  const { t } = useTranslation();
  const { auth } = useAuthStore();
  const { activeTeam, activeTeamId } = useTeams();
  const allowed = !!auth && (isGlobalAdmin(auth.user, auth.isAdmin) || isTeamAdmin(activeTeam, auth.user_id ?? ''));
  const [store] = useState(() => createMemoryExtractionStore(api));
  const state = useSyncExternalStore(store.subscribe, store.getState);
  useEffect(() => { if (activeTeamId && allowed) void store.load(activeTeamId); }, [store, activeTeamId, allowed]);
  if (!activeTeamId) return <div className="_me-page _me-mut">{t('memoryExtraction.noTeam')}</div>;
  if (!allowed) return <div className="_me-page _me-mut">{t('memoryExtraction.adminOnly')}</div>;
  const saved = state.teamId === activeTeamId ? state.saved : null;
  if (!saved) return <div className="_me-page"><StatusTip status={state.loadFailed ? 'error' : 'loading'} errorText={t('memoryExtraction.loadFailed')} onRetry={() => void store.load(activeTeamId)} retryText={t('memoryExtraction.retry')} /></div>;
  const view = viewOf(state);
  const statusText = view.status === 'some'
    ? t(view.savedCount === 1 ? 'memoryExtraction.status.someOne' : 'memoryExtraction.status.someMany', { count: view.savedCount })
    : t(`memoryExtraction.status.${view.status}`);
  return <main className="_me-page">
    <div className="_me-title"><h2>{t('memoryExtraction.title', { team: activeTeam?.name ?? '' })}</h2><p className="_me-mut">{t('memoryExtraction.sub')}</p></div>
    <div className="_me-card"><section className="_me-sec"><div className="_me-row"><h3>{t('memoryExtraction.forWho')}</h3><span className={`_me-tag _is-${view.status}`}>{statusText}</span></div>
      <p className="_me-mut _me-small">{t(view.line)}</p>
      {view.serverOff && <div className="_me-box _is-warn">{t('memoryExtraction.serverOff')}</div>}
      <fieldset className="_me-options"><legend className="_me-small _me-mut">{t('memoryExtraction.choose')}</legend>{(['off', 'some', 'all'] as const).map((mode) => <label className="_me-option" key={mode}><input type="radio" checked={state.mode === mode} disabled={view.serverOff && mode !== 'off'} onChange={() => store.setMode(mode)} /><span><b>{t(`memoryExtraction.mode.${mode}`)}</b><span className="_me-mut _me-small">{t(`memoryExtraction.mode.${mode}Desc`)}</span></span></label>)}</fieldset>
      {state.mode === 'some' && <div className="_me-people"><header><input type="search" value={state.search} disabled={view.serverOff} onChange={(e) => store.setSearch(e.target.value)} placeholder={t('memoryExtraction.search')} /><span className="_me-small">{t('memoryExtraction.count', { selected: state.selected.length, total: state.members.length })}</span><button type="button" disabled={view.serverOff} onClick={() => store.clearUsers()}>{t('memoryExtraction.clear')}</button></header><ul>{view.visible.map((member) => <li key={member.user_id}><label><input type="checkbox" checked={state.selected.includes(member.user_id)} disabled={view.serverOff} onChange={(e) => store.toggleUser(member.user_id, e.target.checked)} />{member.username ?? member.user_id}<span className="_me-mut">{member.user_id}</span></label></li>)}</ul></div>}
      {view.empty && <div className="_me-box">{t('memoryExtraction.pickOne')}</div>}
      {view.changed && <div className="_me-box _is-info">{t(state.mode === 'off' ? 'memoryExtraction.willOff' : 'memoryExtraction.willOn')}</div>}
      {state.error && <div className="_me-box _is-bad">{t(`memoryExtraction.error.${state.error}`)}</div>}
    </section><section className="_me-sec _me-foot"><span className="_me-mut">{view.changed ? t('memoryExtraction.unsaved') : ''}</span><button className="_me-primary" disabled={!view.changed || view.empty || state.saving} onClick={() => void store.save()}>{t('memoryExtraction.save')}</button></section><section className="_me-sec _me-small"><h3>{t('memoryExtraction.whileOff')}</h3><ul><li>{t('memoryExtraction.keepHistory')}</li><li>{t('memoryExtraction.keepMemories')}</li><li>{t('memoryExtraction.keepSkills')}</li></ul></section></div>
  </main>;
}
