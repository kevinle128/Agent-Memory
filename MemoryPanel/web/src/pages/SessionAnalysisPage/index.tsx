/**
 * Session analysis — who in a team has sessions analysed, and the model of each step. For team admins.
 *
 * The menu hides the page from other users, and Core checks the role again on every call.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { StatusTip } from 'tea-component';
import { useAuthStore } from '@/stores/auth';
import { isGlobalAdmin, isTeamAdmin, useTeams } from '@/services';
import { modelProvidersApi } from '@/lib/api/model-providers';
import { skillModelsApi } from '@/lib/api/skill-models';
import { teamSkillAnalysisApi } from '@/lib/api/team-skill-analysis';
import { membersApi } from '@/lib/api/teams';
import { createSessionAnalysisStore } from './lib/store';
import { SessionAnalysisView } from './SessionAnalysisView';
import './style.css';

const api = {
  ...teamSkillAnalysisApi,
  members: membersApi.list,
  setting: skillModelsApi.get,
  update: skillModelsApi.update,
  sources: modelProvidersApi.view,
};

export function SessionAnalysisPage() {
  const { t } = useTranslation();
  const { auth } = useAuthStore();
  const { activeTeam, activeTeamId } = useTeams();
  const systemAdmin = !!auth && isGlobalAdmin(auth.user, auth.isAdmin);
  const allowed = !!auth && (systemAdmin || isTeamAdmin(activeTeam, auth.user_id ?? ''));

  const [store] = useState(() => createSessionAnalysisStore(api));
  const state = useSyncExternalStore(store.subscribe, store.getState);

  useEffect(() => {
    if (activeTeamId && allowed) void store.load(activeTeamId, systemAdmin);
  }, [store, activeTeamId, allowed, systemAdmin]);

  if (!activeTeamId) return <div className="_sa-page _sa-mut">{t('sessionAnalysis.noTeam')}</div>;
  if (!allowed) return <div className="_sa-page _sa-mut">{t('sessionAnalysis.adminOnly')}</div>;

  // Until the store reads the row of the active team, it holds the row of another one.
  const here = state.teamId === activeTeamId;

  return (
    <div className="_sa-page">
      <div className="_sa-title">
        <h2>{t('sessionAnalysis.title', { team: activeTeam?.name ?? '' })}</h2>
        <p className="_sa-mut">{t('sessionAnalysis.sub')}</p>
      </div>
      {here && state.saved ? (
        <SessionAnalysisView state={state} actions={store} />
      ) : (
        <StatusTip
          status={here && state.loadFailed ? 'error' : 'loading'}
          errorText={t('sessionAnalysis.loadFailed')}
          onRetry={() => void store.load(activeTeamId, systemAdmin)}
          retryText={t('sessionAnalysis.retry')}
        />
      )}
    </div>
  );
}
