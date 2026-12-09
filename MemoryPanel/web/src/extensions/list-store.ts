/**
 * The list of extensions the server runs, and the pages each one advertises. Pure and free of React and
 * alias imports, so the Panel Vitest suite can run it.
 *
 * The list can change while a tab stays open (the operator turns a feature on or off), so it is asked for
 * again every minute, and when the window gets focus or becomes visible. A listener that subscribes starts
 * this; the last listener that leaves stops it.
 */

export interface ListAnswer {
  ids: string[];
  advertised: Record<string, string[]>;
  /** False for a network error, a 5xx or a broken body: that answer never replaces the state. */
  definitive: boolean;
}

export interface ListState {
  ids: string[];
  advertised: Record<string, string[]>;
}

export interface EventTargetLike {
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

export interface ListStore {
  /** Null until the first definitive answer. The same object is returned while the answer does not change. */
  getState(): ListState | null;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
}

export const LIST_REFRESH_MS = 60_000;

export function createListStore(options: {
  fetchOnce: () => Promise<ListAnswer>;
  intervalMs?: number;
  /** The window; the store listens to `focus` and `visibilitychange`. */
  target?: EventTargetLike;
  /** True while the tab is in the background: a `visibilitychange` then does not ask. */
  isHidden?: () => boolean;
}): ListStore {
  const intervalMs = options.intervalMs ?? LIST_REFRESH_MS;
  const listeners = new Set<() => void>();
  let state: ListState | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inflight: Promise<void> | null = null;

  function refresh(): Promise<void> {
    // Several triggers at once (focus and the timer) share one request.
    inflight ??= options
      .fetchOnce()
      .then((answer) => {
        if (!answer.definitive) return;
        const next: ListState = { ids: answer.ids, advertised: answer.advertised };
        if (state && JSON.stringify(state) === JSON.stringify(next)) return;
        state = next;
        for (const listener of [...listeners]) listener();
      })
      .catch(() => undefined)
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  const onFocus = () => void refresh();
  const onVisible = () => {
    if (!options.isHidden?.()) void refresh();
  };

  function start() {
    void refresh();
    timer = setInterval(() => void refresh(), intervalMs);
    options.target?.addEventListener('focus', onFocus);
    options.target?.addEventListener('visibilitychange', onVisible);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
    options.target?.removeEventListener('focus', onFocus);
    options.target?.removeEventListener('visibilitychange', onVisible);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    refresh,
  };
}
