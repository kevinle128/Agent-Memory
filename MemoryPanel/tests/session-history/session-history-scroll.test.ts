import { describe, expect, it } from 'vitest';
import { createReveal, keepTabInRow } from '../../web/src/pages/SessionHistoryPage/lib/scroll';

// The content area starts 84px from the top; the head of the session stands at `top`.
const area = () => ({ scrollTop: 300, getBoundingClientRect: () => ({ left: 0, right: 390, top: 84 }) });
const head = (top: number) => ({ getBoundingClientRect: () => ({ left: 0, right: 390, top }) });

describe('head of the selected session', () => {
  it('goes to the top after the user selects a session in one column', () => {
    const reveal = createReveal(() => true);
    const content = area();
    reveal.ask();
    reveal.shown(content, head(900));
    expect(content.scrollTop).toBe(1116);
  });

  it('does not move the page on the first load from a URL', () => {
    const reveal = createReveal(() => true);
    const content = area();
    reveal.shown(content, head(900));
    expect(content.scrollTop).toBe(300);
  });

  it('moves once for one selection', () => {
    const reveal = createReveal(() => true);
    const content = area();
    reveal.ask();
    reveal.shown(content, head(900));
    reveal.shown(content, head(900));
    expect(content.scrollTop).toBe(1116);
  });

  it.each([
    ['below the top of the view', 181, 300],
    ['above the view', 42, 258],
  ])('in two columns, moves only for a head %s', (_where, top, after) => {
    const reveal = createReveal(() => false);
    const content = area();
    reveal.ask();
    reveal.shown(content, head(top));
    expect(content.scrollTop).toBe(after);
  });
});

describe('selected tab', () => {
  const box = (left: number, right: number) => ({ getBoundingClientRect: () => ({ left, right, top: 0 }) });
  const row = (scrollLeft: number) => ({ scrollLeft, ...box(100, 400) });

  it.each([
    ['right of the row', 500, 650, 0, 250],
    ['left of the row', 40, 160, 200, 140],
    ['inside the row', 150, 250, 30, 30],
    ['wider than the row', 500, 900, 0, 400],
    ['wider than the row and cut at its start', 60, 400, 200, 160],
  ])('that is %s shows its start after the call', (_where, left, right, before, after) => {
    const tabs = row(before);
    keepTabInRow(tabs, box(left, right));
    expect(tabs.scrollLeft).toBe(after);
  });
});
