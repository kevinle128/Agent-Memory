/**
 * Session analysis — the switch of one team for the analysis of its sessions. For team admins.
 *
 * The menu hides the page from other users, and Core checks the role again on every call.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { StatusTip } from 'tea-component';
import { useAuthStore } from '@/stores/auth';
import { isGlobalAdmin, isTeamAdmin, useTeams } from '@/services';
import { teamSkillAnalysisApi } from '@/lib/api/team-skill-analysis';
import { createSessionAnalysisStore, formatTime, viewOf } from './lib/store';
import { TeamSwitch } from './TeamSwitch';
import './style.css';

export function SessionAnalysisPage() {
  const { t, i18n } = useTranslation();
  const { auth } = useAuthStore();
  const { activeTeam, activeTeamId } = useTeams();
  const allowed =
    !!auth &&
    (isGlobalAdmin(auth.user, auth.isAdmin) || isTeamAdmin(activeTeam, auth.user_id ?? ''));

  const [store] = useState(() => createSessionAnalysisStore(teamSkillAnalysisApi));
  const state = useSyncExternalStore(store.subscribe, store.getState);

  useEffect(() => {
    if (activeTeamId && allowed) void store.load(activeTeamId);
  }, [store, activeTeamId, allowed]);

  if (!activeTeamId) return <div className="_sa-page _sa-mut">{t('sessionAnalysis.noTeam')}</div>;
  if (!allowed) return <div className="_sa-page _sa-mut">{t('sessionAnalysis.adminOnly')}</div>;

  // Until the store reads the row of the active team, it holds the row of another one.
  const saved = state.teamId === activeTeamId ? state.saved : null;
  const view = saved && viewOf(saved);
  const time = (iso: string) => formatTime(iso, i18n.language);
  const page = t('menu.model_provider');
  const names = (rows: { name: string }[]) =>
    new Intl.ListFormat(i18n.language).format(rows.map((row) => t(row.name)));

  return (
    <div className="_sa-page">
      <div className="_sa-title">
        <h2>{t('sessionAnalysis.title', { team: activeTeam?.name ?? '' })}</h2>
        <p className="_sa-mut">{t('sessionAnalysis.sub')}</p>
      </div>
      {!saved || !view ? (
        <StatusTip
          status={state.teamId === activeTeamId && state.loadFailed ? 'error' : 'loading'}
          errorText={t('sessionAnalysis.loadFailed')}
          onRetry={() => void store.load(activeTeamId)}
          retryText={t('sessionAnalysis.retry')}
        />
      ) : (
        <div className="_sa-card">
          <section className="_sa-sec">
            <div className="_sa-row">
              <div>
                <b>{t('sessionAnalysis.enable')}</b>
                <span className="_sa-mut _sa-block">
                  {t(view.line.key, { time: view.line.since ? time(view.line.since) : '' })}
                </span>
              </div>
              <span className={`_sa-status _is-${view.status}`}>
                {t(`sessionAnalysis.status.${view.status}`)}
              </span>
              <TeamSwitch
                on={saved.enabled}
                unusable={view.switchDisabled}
                saving={state.saving}
                label={t('sessionAnalysis.enable')}
                onToggle={(on) => void store.toggle(on)}
              />
            </div>
            {view.serverOff && (
              <div className="_sa-box _is-warn">{t('sessionAnalysis.box.server')}</div>
            )}
            {view.missing.length > 0 && (
              <div className="_sa-box _is-warn">
                <Trans
                  i18nKey={saved.enabled ? 'sessionAnalysis.box.missingOn' : 'sessionAnalysis.box.missingOff'}
                  values={{ names: names(view.missing), page }}
                  components={{ b: <b /> }}
                />
              </div>
            )}
            {view.stopped.length > 0 && (
              <div className="_sa-box _is-bad">
                {view.stopped.map((row) => (
                  <div key={row.key}>
                    <b>
                      {t('sessionAnalysis.stopped.title', {
                        since: time(row.stop!.since),
                        name: t(row.name),
                      })}
                    </b>
                    <p>{t(row.problem!, { page })}</p>
                    <p>{t('sessionAnalysis.stopped.next', { time: time(row.stop!.next_at) })}</p>
                  </div>
                ))}
              </div>
            )}
            {/* The region is there before its text, so that a screen reader says the text. */}
            <div role="status">
              {state.error && <div className="_sa-box _is-bad">{t(`sessionAnalysis.error.${state.error}`)}</div>}
            </div>
          </section>
          <section className="_sa-sec">
            <h3>{t('sessionAnalysis.models.title')}</h3>
            <p className="_sa-mut _sa-small">{t('sessionAnalysis.models.sub')}</p>
            <ul className="_sa-models">
              {view.rows.map((row) => (
                <li key={row.key}>
                  <div>
                    <b>{t(row.name)}</b>
                    {row.what && <p className="_sa-mut _sa-small">{t(row.what)}</p>}
                  </div>
                  <span className={`_sa-tag _is-${row.tag.tone}`}>{t(row.tag.key)}</span>
                </li>
              ))}
            </ul>
          </section>
          {view.sessions && (
            <section className="_sa-sec">
              <h3>{t('sessionAnalysis.sessions.title')}</h3>
              <div className="_sa-nums">
                <div>
                  <b>{view.sessions.done}</b>
                  {t('sessionAnalysis.sessions.done')}
                </div>
                <div>
                  <b>{view.sessions.waiting}</b>
                  {t('sessionAnalysis.sessions.waiting')}
                </div>
                <div>
                  <b>{view.sessions.failed}</b>
                  {t('sessionAnalysis.sessions.failed')}
                </div>
              </div>
              <p className="_sa-mut _sa-small">{t('sessionAnalysis.sessions.note')}</p>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
