/** The body of the Session analysis page: it gets the state and the actions, and holds nothing itself. */
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button, StatusTip } from 'tea-component';
import { MemberList } from '../../components/team-switch/MemberList';
import { apiSources } from '../../lib/model-source';
import { SkillModelRows } from './components/SkillModelsCard';
import { formatTime, viewOf, type SessionAnalysisActions, type SessionAnalysisState } from './lib/store';

const MODES = ['off', 'some', 'all'] as const;
const MODEL_PAGE = '/team/model-provider';

export function SessionAnalysisView({ state, actions }: { state: SessionAnalysisState; actions: SessionAnalysisActions }) {
  const { t, i18n } = useTranslation();
  const view = viewOf(state);
  const time = (iso: string) => formatTime(iso, i18n.language);
  const page = t('menu.model_provider');
  const links = { b: <b />, l: <Link to={MODEL_PAGE} /> };
  const names = (rows: { name: string }[]) => new Intl.ListFormat(i18n.language).format(rows.map((row) => t(row.name)));
  const tag = view.status === 'some'
    ? t(view.count === 1 ? 'sessionAnalysis.status.someOne' : 'sessionAnalysis.status.someMany', { count: view.count })
    : t(`sessionAnalysis.status.${view.status}`);
  // A System Admin chooses the steps here; the embedding model and a model that the page does not know are set elsewhere.
  const elsewhere = view.boxed.some((row) => !row.step);
  const missingKey = `sessionAnalysis.box.${state.saved?.mode === 'off' ? 'missingOff' : 'missingOn'}${elsewhere ? 'Other' : ''}`;
  const settings = typeof state.settings === 'string' ? null : state.settings;
  const rowsOfSteps = state.systemAdmin && settings;
  const others = view.models.filter((row) => !rowsOfSteps || !row.step);

  return (
    <div className="_sa-card">
      <section className="_sa-sec">
        <div className="_sa-row">
          <h3>{t('sessionAnalysis.who.title')}</h3>
          <span className={`_sa-status _is-${view.status}`}>{tag}</span>
        </div>
        <div className="_sa-seg" role="group" aria-label={t('sessionAnalysis.who.title')}>
          {MODES.map((mode) => (
            <button key={mode} type="button" aria-pressed={state.mode === mode} disabled={state.saving || (view.serverOff && mode !== 'off')} onClick={() => actions.setMode(mode)}>
              {t(`sessionAnalysis.mode.${mode}`)}
            </button>
          ))}
        </div>
        {state.mode === 'some' && <MemberList draft={state} visible={view.visible} disabled={state.saving || view.serverOff} actions={actions} />}
        <p className="_sa-mut _sa-small _sa-line">
          {t('sessionAnalysis.who.after')}
          {view.since && <> {t('sessionAnalysis.who.since', { time: time(view.since) })}</>}
        </p>
        {view.serverOff && <div className="_sa-box _is-warn">{t('sessionAnalysis.box.server')}</div>}
        {view.boxed.length > 0 && (
          <div className="_sa-box _is-warn">
            <Trans i18nKey={missingKey} values={{ names: names(view.boxed), page }} components={links} />
          </div>
        )}
        {view.stopped.length > 0 && (
          <div className="_sa-box _is-bad">
            {view.stopped.map((row) => (
              <div key={row.key}>
                <b>{t('sessionAnalysis.stopped.title', { since: time(row.stop!.since), name: t(row.name) })}</b>
                <p><Trans i18nKey={row.problem!} values={{ page }} components={links} /></p>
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
        <div className="_sa-row">
          <div>
            <h3>{t('sessionAnalysis.models.title')}</h3>
            <p className="_sa-mut _sa-small">{t('sessionAnalysis.models.sub')}</p>
          </div>
          {view.canSuggest ? (
            <Button disabled={state.saving} onClick={() => actions.useSuggested()}>{t('sessionAnalysis.models.useSuggested')}</Button>
          ) : (
            view.unoffered.length > 0 && (
              <p className="_sa-mut _sa-small">{t('sessionAnalysis.models.unoffered', { names: view.unoffered.join(', ') })}</p>
            )
          )}
        </div>
        {state.systemAdmin && !settings && (
          <StatusTip
            status={state.settings === 'loading' ? 'loading' : 'error'}
            errorText={t('modelProvider.loadFailed')}
            onRetry={() => void actions.retryModels()}
            retryText={t('sessionAnalysis.retry')}
          />
        )}
        <ol className="_sa-models">
          {rowsOfSteps && (
            <SkillModelRows settings={settings} sources={apiSources(state.sources)} drafts={state.drafts} failures={state.failures} busy={state.saving} onChoose={actions.choose} />
          )}
          {others.map((row) => (
            <li key={row.key} className="_sa-model">
              <div>
                <b>{t(row.name)}</b>
                {row.what && <p className="_sa-mut _sa-small">{t(row.what)}</p>}
                {row.key === 'embedding' && row.state !== 'ready' && (
                  <p className="_sa-small"><Trans i18nKey="sessionAnalysis.model.embedding.where" values={{ page }} components={links} /></p>
                )}
              </div>
              <span className={`_sa-tag _is-${row.tag.tone}`}>{t(row.tag.key)}</span>
            </li>
          ))}
        </ol>
        {!state.systemAdmin && (
          <p className="_sa-mut _sa-small">
            {t(view.models.some((row) => row.step && row.state === 'missing') ? 'sessionAnalysis.models.askAdmin' : 'sessionAnalysis.models.adminOnly')}
          </p>
        )}
      </section>

      {view.sessions && (
        <section className="_sa-sec">
          <h3>{t('sessionAnalysis.sessions.title')}</h3>
          <div className="_sa-nums">
            {(['done', 'waiting', 'failed'] as const).map((key) => (
              <div key={key}>
                <b>{view.sessions![key]}</b>
                {t(`sessionAnalysis.sessions.${key}`)}
              </div>
            ))}
          </div>
          <p className="_sa-mut _sa-small">{t('sessionAnalysis.sessions.note')}</p>
        </section>
      )}

      <section className="_sa-sec _sa-foot">
        <span className={`_sa-small _is-${view.footer?.tone ?? ''}`} role="status">
          {view.footer && t(view.footer.key, view.footer.values)}
        </span>
        <Button type="primary" disabled={!view.canSave} onClick={() => void actions.save()}>
          {t(state.testing ? 'skillModels.saving' : 'skillModels.save')}
        </Button>
      </section>
    </div>
  );
}
