import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Echo the key and its parameters so the markup shows which text each part uses.
vi.mock('../../web/node_modules/react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key,
  }),
}));

import { DiffView } from '../../web/src/components/skill-diff/DiffView';
import { ImprovementList } from '../../web/src/components/skill-diff/ImprovementList';

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('DiffView', () => {
  const lines = [
    { type: 'unchanged' as const, text: 'keep', old_line: 1, new_line: 1 },
    { type: 'removed' as const, text: 'old text', old_line: 2 },
    { type: 'added' as const, text: 'new text', new_line: 2 },
  ];

  it('colors added and removed rows', () => {
    const html = render(createElement(DiffView, { lines }));
    expect(html).toContain('_memory-skill-diff-row--removed');
    expect(html).toContain('_memory-skill-diff-row--added');
    expect(html).toContain('old text');
    expect(html).toContain('new text');
  });

  it('renders side by side', () => {
    const html = render(createElement(DiffView, { lines, mode: 'split' }));
    expect(html).toContain('_memory-skill-diff-split');
  });

  it('says so when there is no change', () => {
    const html = render(createElement(DiffView, { lines: [lines[0]] }));
    expect(html).toContain('skillScope.diff.noChanges');
  });
});

describe('ImprovementList', () => {
  it('collapses a long summary and marks the lines that the system wrote', () => {
    const html = render(createElement(ImprovementList, { items: ['Added a step', '(auto) Clarified', 'Third item'] }));
    expect(html).toContain('Added a step');
    expect(html).toContain('skillScope.version.auto');
    expect(html).not.toContain('(auto)');
    expect(html).not.toContain('Third item');
    expect(html).toContain('skillScope.version.showAll|count=3');
  });
});
