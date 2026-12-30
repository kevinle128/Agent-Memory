/** The rating buttons while a rating is saved: they keep the focus and send nothing. */
import { createElement, type ReactElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { Button } from '../../web/node_modules/tea-component';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../web/node_modules/react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { FeedbackBar } from '../../web/src/pages/ProcessingHistoryPage/components/shared';
import { ResultRow, type RowContext } from '../../web/src/pages/SessionHistoryPage/components/ResultRow';
import type { ResultItem } from '../../web/src/pages/SessionHistoryPage/lib/results';

type ButtonProps = { onClick: () => void };

/** The markup of an element, and the props that each of its Tea buttons got. */
function render(element: ReactElement) {
  const tea = Button as unknown as { render: (props: ButtonProps, ref: unknown) => unknown };
  const real = tea.render;
  const buttons: ButtonProps[] = [];
  tea.render = (props, ref) => {
    buttons.push(props);
    return real(props, ref);
  };
  const html = renderToStaticMarkup(element);
  tea.render = real;
  return { buttons, tags: html.match(/<button[^>]*>/g) ?? [] };
}

const item: ResultItem = {
  id: 'mem:1',
  kind: 'mem',
  title: 'A title',
  place: '',
  tag: 'A tag',
  tone: 'ok',
  steps: [],
  rating: { type: 'memory', id: 'r1' },
};

function row(busy: boolean) {
  const rate = vi.fn();
  const rows: RowContext = {
    open: { has: () => true },
    toggle: () => {},
    myRating: () => 'up',
    ratingBusy: () => busy,
    rate,
    links: () => [],
    body: () => null,
  };
  return { ...render(createElement(ResultRow, { item, rows })), sent: rate };
}

function bar(busy: boolean) {
  const onSet = vi.fn();
  const entries = [{ user_id: 'u1', target_id: 'r1', rating: 'up' as const, note: '' }];
  const props = { entries: entries as never, userId: 'u1', busy, onSet, upLabel: 'Right', downLabel: 'Wrong' };
  return { ...render(createElement(FeedbackBar, props)), sent: onSet };
}

describe.each([
  ['a result row', row, [item, null], [item, 'down']],
  ['the feedback bar', bar, [null, ''], ['down', '']],
] as const)('the rating buttons of %s', (_name, view, up, down) => {
  // The first button of the row is its header, which is not a Tea button.
  const ratingTags = (tags: string[]) => tags.filter((tag) => tag.includes('tea-btn')).slice(0, 2);

  it('while a rating is saved, stay focusable, say that they cannot be used, and send nothing', () => {
    const { tags, buttons, sent } = view(true);
    expect(ratingTags(tags)).toHaveLength(2);
    for (const tag of ratingTags(tags)) {
      expect(tag).not.toMatch(/ disabled=/);
      expect(tag).toContain('aria-disabled="true"');
      expect(tag).toContain('is-disabled');
    }
    buttons.slice(0, 2).forEach((button) => button.onClick());
    expect(sent).not.toHaveBeenCalled();
  });

  it('when no rating is saved, rate as before', () => {
    const { tags, buttons, sent } = view(false);
    for (const tag of ratingTags(tags)) expect(tag).not.toContain('disabled');
    buttons.slice(0, 2).forEach((button) => button.onClick());
    // A second click on the active rating removes it.
    expect(sent.mock.calls).toEqual([up, down]);
  });
});
