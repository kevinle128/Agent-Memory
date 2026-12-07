import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createListStore, type ListAnswer } from '../../web/src/extensions/list-store';

/** A tab that stays open: the extension list is asked for again on a timer and when the window gets focus. */

class FakeWindow {
  private handlers = new Map<string, Set<() => void>>();
  hidden = false;
  addEventListener(type: string, fn: () => void) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void) {
    this.handlers.get(type)?.delete(fn);
  }
  fire(type: string) {
    for (const fn of this.handlers.get(type) ?? []) fn();
  }
  count(type: string) {
    return this.handlers.get(type)?.size ?? 0;
  }
}

const answer = (pages: string[], over: Partial<ListAnswer> = {}): ListAnswer => ({
  ids: ['vtc'],
  advertised: { vtc: pages },
  definitive: true,
  ...over,
});

const ON = ['pending_users', 'accounts'];
const OFF = ['pending_users'];

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('extension list store', () => {
  it('fetches when the first listener subscribes and tells it', async () => {
    const win = new FakeWindow();
    const fetchOnce = vi.fn(async () => answer(ON));
    const store = createListStore({ fetchOnce, target: win, isHidden: () => win.hidden });
    expect(store.getState()).toBeNull();
    const seen = vi.fn();
    store.subscribe(seen);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchOnce).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({ ids: ['vtc'], advertised: { vtc: ON } });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('follows the flag in one open tab, on to off and off to on, every 60 seconds', async () => {
    const win = new FakeWindow();
    let pages = ON;
    const fetchOnce = vi.fn(async () => answer(pages));
    const store = createListStore({ fetchOnce, target: win, isHidden: () => win.hidden });
    const seen = vi.fn();
    store.subscribe(seen);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()!.advertised.vtc).toEqual(ON);

    pages = OFF; // the operator turned the feature off
    await vi.advanceTimersByTimeAsync(59_000);
    expect(store.getState()!.advertised.vtc).toEqual(ON); // not yet
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store.getState()!.advertised.vtc).toEqual(OFF);

    pages = ON; // and on again
    await vi.advanceTimersByTimeAsync(61_000);
    expect(store.getState()!.advertised.vtc).toEqual(ON);
    expect(seen).toHaveBeenCalledTimes(3); // first answer, off, on
  });

  it('asks again when the window gets focus or becomes visible, off to on and on to off', async () => {
    const win = new FakeWindow();
    let pages = OFF;
    const store = createListStore({ fetchOnce: async () => answer(pages), target: win, isHidden: () => win.hidden });
    store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()!.advertised.vtc).toEqual(OFF);

    pages = ON;
    win.fire('focus');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()!.advertised.vtc).toEqual(ON);

    pages = OFF;
    win.hidden = true;
    win.fire('visibilitychange'); // a tab that is going to the background does not ask
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()!.advertised.vtc).toEqual(ON);
    win.hidden = false;
    win.fire('visibilitychange');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()!.advertised.vtc).toEqual(OFF);
  });

  it('does not tell listeners when the answer did not change, and keeps the old state on a failed answer', async () => {
    const win = new FakeWindow();
    let next: ListAnswer = answer(ON);
    const store = createListStore({ fetchOnce: async () => next, target: win, isHidden: () => false });
    const seen = vi.fn();
    store.subscribe(seen);
    await vi.advanceTimersByTimeAsync(0);
    const first = store.getState();
    await vi.advanceTimersByTimeAsync(61_000); // same answer
    expect(seen).toHaveBeenCalledTimes(1);
    expect(store.getState()).toBe(first); // the same object: no needless re-render
    next = answer(OFF, { definitive: false }); // a network error or a 5xx
    await vi.advanceTimersByTimeAsync(61_000);
    expect(store.getState()).toBe(first);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('stops asking, and drops its window listeners, when the last listener leaves', async () => {
    const win = new FakeWindow();
    const fetchOnce = vi.fn(async () => answer(ON));
    const store = createListStore({ fetchOnce, target: win, isHidden: () => false });
    const off1 = store.subscribe(() => {});
    const off2 = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(win.count('focus')).toBe(1);
    off1();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(fetchOnce).toHaveBeenCalledTimes(2); // still running for the second listener
    off2();
    expect(win.count('focus')).toBe(0);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(fetchOnce).toHaveBeenCalledTimes(2);
  });

  it('joins a refresh that is already running', async () => {
    const win = new FakeWindow();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fetchOnce = vi.fn(async () => { await gate; return answer(ON); });
    const store = createListStore({ fetchOnce, target: win, isHidden: () => false });
    store.subscribe(() => {});
    win.fire('focus');
    win.fire('focus');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchOnce).toHaveBeenCalledTimes(1);
  });
});
