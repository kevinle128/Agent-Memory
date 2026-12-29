// Rows without a judgement keep their markup: these snapshots are of the page before judgements existed.
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../web/node_modules/react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key,
  }),
}));

import { ResultRow, type RowContext } from '../../web/src/pages/SessionHistoryPage/components/ResultRow';
import { SkillLoadsSection } from '../../web/src/pages/SessionHistoryPage/components/SkillLoads';
import type { ResultItem } from '../../web/src/pages/SessionHistoryPage/lib/results';
import type { SkillLoad } from '../../web/src/lib/api/session-history';

const item = (kind: ResultItem['kind']): ResultItem => ({
  id: `${kind}:1`,
  kind,
  title: 'A title',
  place: 'A place',
  tag: 'A tag',
  tone: 'ok',
  steps: [{ name: 'A step', state: 'passed', text: 'Its text' }],
  rating: { type: 'memory', id: 'r1' },
  sourceMessageId: 'm1',
});

const rows = (open: boolean): RowContext => ({
  open: { has: () => open },
  toggle: () => {},
  myRating: () => null,
  ratingBusy: () => false,
  rate: () => {},
  links: () => [{ label: 'A link', onClick: () => {} }],
  body: () => null,
});

describe('a row without a judgement', () => {
  it.each(['mem', 'skill', 'use'] as const)('keeps the markup of a %s row, closed and open', (kind) => {
    for (const open of [false, true]) {
      expect(renderToStaticMarkup(createElement(ResultRow, { item: item(kind), rows: rows(open), showKind: true }))).toMatchSnapshot();
    }
  });

  it('keeps the markup of a skill load', () => {
    const load: SkillLoad = {
      skill: { kind: 'core' },
      version: 3,
      name: 'release-notes',
      how: 'skill_call',
      partial: false,
      edited: true,
      item_key: 's9.1',
      harness: 'claude',
      ts: '2026-12-10T01:00:00.000Z',
    };
    const part = { loading: false, error: null, data: { loads: [load], recording_since: '2026-12-01T00:00:00.000Z', not_recorded: [] } };
    expect(renderToStaticMarkup(createElement(SkillLoadsSection, { part, rows: rows(false) }))).toMatchSnapshot();
  });
});
