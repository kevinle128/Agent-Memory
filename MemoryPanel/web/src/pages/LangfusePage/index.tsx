/**
 * Langfuse — the connection of one team to its own Langfuse server. For team admins.
 *
 * The menu hides the page from other users, and Core checks the role again on every call.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Form, Input, StatusTip, Switch } from 'tea-component';
import { useAuthStore } from '@/stores/auth';
import { isGlobalAdmin, isTeamAdmin, useTeams } from '@/services';
import { teamLangfuseApi } from '@/lib/api/team-langfuse';
import { createLangfuseStore, formRules } from './lib/store';
import './style.css';

export function LangfusePage() {
  const { t, i18n } = useTranslation();
  const { auth } = useAuthStore();
  const { activeTeam, activeTeamId } = useTeams();
  const allowed =
    !!auth &&
    (isGlobalAdmin(auth.user, auth.isAdmin) || isTeamAdmin(activeTeam, auth.user_id ?? ''));

  const [store] = useState(() => createLangfuseStore(teamLangfuseApi));
  const state = useSyncExternalStore(store.subscribe, store.getState);
  // Only the person turns the switch on; a saved connection does not take the focus on load.
  const [focusAddress, setFocusAddress] = useState(false);

  useEffect(() => {
    setFocusAddress(false);
    if (activeTeamId && allowed) void store.load(activeTeamId);
  }, [store, activeTeamId, allowed]);

  if (!activeTeamId) return <div className="_lf-page _lf-mut">{t('langfuse.noTeam')}</div>;
  if (!allowed) return <div className="_lf-page _lf-mut">{t('langfuse.adminOnly')}</div>;

  const { saved, form, testing, saving, result } = state;
  const rules = formRules(state);
  // Until the store reads the row of the active team, it holds the row of another one.
  const ready = state.teamId === activeTeamId && saved;

  const errorText = (code: string) => {
    const key = `langfuse.error.${code}`;
    return t(i18n.exists(key) ? key : 'langfuse.error.UNKNOWN');
  };

  return (
    <div className="_lf-page">
      <div className="_lf-title">
        <h2>{t('langfuse.title', { team: activeTeam?.name ?? '' })}</h2>
        <p className="_lf-mut">{t('langfuse.sub')}</p>
      </div>
      {!ready ? (
        <StatusTip
          status={state.teamId === activeTeamId && state.loadFailed ? 'error' : 'loading'}
          errorText={t('langfuse.loadFailed')}
          onRetry={() => void store.load(activeTeamId)}
          retryText={t('langfuse.retry')}
        />
      ) : (
        <div className="_lf-card">
          <div className="_lf-row">
            <div>
              <b>{t('langfuse.enable')}</b>
              <span className="_lf-mut _lf-block">{t('langfuse.enableSub')}</span>
            </div>
            <span className={saved.enabled ? '_lf-status _is-on' : '_lf-status'}>
              {t(saved.enabled ? 'langfuse.status.on' : 'langfuse.status.off')}
            </span>
            <Switch
              value={form.on}
              disabled={saving}
              onChange={(on) => {
                setFocusAddress(on);
                store.edit({ on });
              }}
              aria-label={t('langfuse.enable')}
            />
          </div>
          {form.on && (
            <div className="_lf-fields">
              <Form layout="vertical">
                <Form.Item label={t('langfuse.address')} required>
                  <Input
                    size="full"
                    autoFocus={focusAddress}
                    value={form.host}
                    onChange={(host) => store.edit({ host })}
                    placeholder="https://langfuse.example.com"
                    autoComplete="off"
                    disabled={saving}
                  />
                </Form.Item>
                <Form.Item label={t('langfuse.publicKey')} required>
                  <Input
                    size="full"
                    value={form.publicKey}
                    onChange={(publicKey) => store.edit({ publicKey })}
                    placeholder="pk-lf-…"
                    autoComplete="off"
                    disabled={saving}
                  />
                </Form.Item>
                <Form.Item
                  label={t('langfuse.secretKey')}
                  required
                  extra={t(`langfuse.secretHelp.${rules.secretHelp}`)}
                >
                  <Input.Password
                    size="full"
                    value={form.secret}
                    onChange={(secret) => store.edit({ secret })}
                    autoComplete="off"
                    disabled={saving}
                  />
                </Form.Item>
              </Form>
              <Button
                disabled={!rules.canTest || testing || saving}
                onClick={() => void store.test()}
              >
                {t(testing ? 'langfuse.testing' : 'langfuse.test')}
              </Button>
            </div>
          )}
          {result && (
            <div
              role="status"
              className={result.kind === 'error' ? '_lf-result _is-bad' : '_lf-result _is-ok'}
            >
              {result.kind === 'connected'
                ? t('langfuse.connected', { project: result.project })
                : result.kind === 'saved'
                  ? t('langfuse.saved')
                  : errorText(result.code)}
            </div>
          )}
          <div className="_lf-foot">
            <span className="_lf-mut _lf-small">
              {rules.hint && t(`langfuse.hint.${rules.hint}`)}
            </span>
            <Button
              type="primary"
              loading={saving}
              disabled={!rules.canSave || saving}
              onClick={() => void store.save()}
            >
              {t('langfuse.save')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
