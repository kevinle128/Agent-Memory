/**
 * The skills that the session loaded: a section of the skill tab and a tile of
 * the overview. A load does not show that the skill was used.
 */
import { useTranslation } from 'react-i18next';
import { StatusTag } from '../../../components/StatusTag';
import { formatSaigon } from '@/lib/skill-scope';
import type { SkillLoads } from '../../../lib/api/session-history';
import { judgementItem } from '../lib/judgement';
import { fullLoads, harnessCounts, howKey, listedLoads, missingLoads, versionText } from '../lib/skill-loads';
import type { Part } from '../lib/stores';
import { ResultRow, type RowContext } from './ResultRow';

export function SkillLoadsSection(props: { part: Part<SkillLoads>; rows: RowContext }) {
  const { t } = useTranslation();
  const { data, error } = props.part;
  const loads = data ? listedLoads(data.loads) : [];
  const missing = data ? missingLoads(data, t) : '';
  return (
    <div className="_sh-loads">
      <p className="_sh-sub">{t('sessionHistory.loads.title')}</p>
      {error ? (
        <div className="_sh-error">{error}</div>
      ) : !data ? (
        <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>
      ) : (
        <>
          {missing && <p className="_sh-mut _sh-none">{missing}</p>}
          {loads.map((load, i) => {
            const judged = judgementItem(load, i, t);
            // Two streams of one session can have the same item key.
            const key = `${load.item_key}#${i}`;
            return judged ? (
              <div key={key} className="_sh-load _sh-load--judged">
                <ResultRow item={judged} rows={props.rows} showKind />
                {load.skill.kind !== 'unknown' && <p className="_sh-mut _sh-small">{t('sessionHistory.loads.hub')}</p>}
              </div>
            ) : (
              <div key={key} className="_sh-load">
                <div className="_sh-load-head">
                  <span className="_sh-kind _sh-kind--skill">{t('sessionHistory.kind.skill')}</span>
                  <b>{load.name}</b>
                  <span className="_sh-mut">{versionText(load.version, t)}</span>
                  {load.edited && <StatusTag label={t('sessionHistory.loads.edited')} theme="warning" />}
                  {load.partial && <StatusTag label={t('sessionHistory.loads.partial')} />}
                </div>
                <p className="_sh-mut _sh-small">
                  {[t(howKey(load)), load.harness, formatSaigon(Date.parse(load.ts))].join(' · ')} ·{' '}
                  <span className="_sh-mono">{load.item_key}</span>
                </p>
                {load.skill.kind !== 'unknown' && <p className="_sh-mut _sh-small">{t('sessionHistory.loads.hub')}</p>}
              </div>
            );
          })}
          {!missing && !loads.length && <p className="_sh-mut _sh-none">{t('sessionHistory.loads.none')}</p>}
          {(!missing || loads.length > 0) && (
            <p className="_sh-mut _sh-small">
              {[
                loads.length > 0 &&
                  t('sessionHistory.loads.byTool', {
                    list: harnessCounts(loads)
                      .map(([harness, count]) => `${harness} ${count}`)
                      .join(', '),
                  }),
                t('sessionHistory.loads.subagents'),
                data.not_recorded.includes('loads_while_capture_sessions_file_off') && t('sessionHistory.loads.off'),
              ]
                .filter(Boolean)
                .join(' ')}
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function SkillLoadsTile(props: { part: Part<SkillLoads>; onOpen: () => void }) {
  const { t } = useTranslation();
  const { data, error } = props.part;
  const loads = data ? listedLoads(data.loads) : [];
  // With a listed load there is a number, also for a session that the records cover only in part.
  const reason = data && !loads.length ? missingLoads(data, t) : '';
  return (
    <button type="button" className="_sh-card _sh-tile" onClick={props.onOpen}>
      <span className="_sh-kind _sh-kind--skill">{t('sessionHistory.loads.tile')}</span>
      {error ? (
        <span className="_sh-error _sh-block">{error}</span>
      ) : !data ? (
        <span className="_sh-mut _sh-block">{t('sessionHistory.loading')}</span>
      ) : reason ? (
        <span className="_sh-mut _sh-block">{reason}</span>
      ) : (
        <span className="_sh-number">
          {fullLoads(loads).length}
          <span className="_sh-mut _sh-small"> {t('sessionHistory.overview.of', { total: loads.length })}</span>
        </span>
      )}
      <span className="_sh-mut _sh-block">{t('sessionHistory.loads.desc')}</span>
    </button>
  );
}
