/** Improvement lines of one change; a long list starts collapsed. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isAutoSummary, stripAuto } from '../../lib/skill-scope';
import './skill-scope.css';

const COLLAPSED_ITEMS = 2;

export function ImprovementList({ items }: { items: string[] }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, COLLAPSED_ITEMS);
  return (
    <div className="_memory-skill-improvements">
      <ul>
        {shown.map((item, i) => (
          <li key={i}>
            {isAutoSummary(item) && <span className="_memory-skill-auto">{t('skillScope.version.auto')}</span>}
            {stripAuto(item)}
          </li>
        ))}
      </ul>
      {items.length > COLLAPSED_ITEMS && (
        <button type="button" className="_memory-skill-link" onClick={() => setAll((v) => !v)}>
          {all ? t('skillScope.version.showLess') : t('skillScope.version.showAll', { count: items.length })}
        </button>
      )}
    </div>
  );
}
