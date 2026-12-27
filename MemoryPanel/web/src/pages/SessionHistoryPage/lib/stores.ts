/**
 * State of the Session History page, without React, so tests can drive it.
 *
 * Every answer is compared with the selection or the search that asked for it.
 * A late answer of an earlier one is dropped, so the page never shows the data
 * of another session.
 */
import type {
  SessionDetail,
  SessionItem,
  SessionKey,
  SessionListQuery,
  SessionMessagePage,
  SessionPage,
} from '../../../lib/api/session-history';
import type { InjectionPage } from '../../../lib/api/processing-history';

export const MESSAGE_PAGE = 10;

/** One part of the selected session; it loads and fails on its own. */
export interface Part<T> {
  loading: boolean;
  data: T | null;
  error: string | null;
}

export interface SessionState {
  key: SessionKey | null;
  head: Part<SessionItem>;
  detail: Part<SessionDetail>;
  messages: Part<SessionMessagePage>;
  used: Part<InjectionPage>;
}

export interface SessionApi {
  head(teamId: string, key: SessionKey): Promise<SessionItem | null>;
  get(teamId: string, key: SessionKey): Promise<SessionDetail>;
  messages(teamId: string, key: SessionKey, limit: number, offset: number): Promise<SessionMessagePage>;
  /** Every recall request of the session that the log still keeps. */
  used(teamId: string, key: SessionKey): Promise<InjectionPage>;
}

export function observable<S>(initial: S) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    set(next: S) {
      state = next;
      for (const fn of listeners) fn();
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

const idle = <T>(): Part<T> => ({ loading: false, data: null, error: null });
const busy = <T>(): Part<T> => ({ loading: true, data: null, error: null });
const NOTHING: SessionState = { key: null, head: idle(), detail: idle(), messages: idle(), used: idle() };

type PartName = 'head' | 'detail' | 'messages' | 'used';

export function createSessionStore(api: SessionApi, errorText: (e: unknown) => string) {
  const store = observable<SessionState>(NOTHING);
  let generation = 0;
  let teamId = '';

  /** Run one read and store its answer, unless another session was selected meanwhile. */
  async function read<T>(
    name: PartName,
    request: () => Promise<T>,
    merge: (previous: T | null, next: T) => T = (_previous, next) => next,
  ) {
    const mine = generation;
    const put = (part: Partial<Part<unknown>>) =>
      store.set({ ...store.getState(), [name]: { ...store.getState()[name], ...part } });
    put({ loading: true, error: null });
    try {
      const data = await request();
      if (mine === generation) put({ loading: false, data: merge(store.getState()[name].data as T | null, data) });
    } catch (e) {
      if (mine === generation) put({ loading: false, error: errorText(e) });
    }
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    clear() {
      generation++;
      store.set(NOTHING);
    },
    select(team: string, key: SessionKey) {
      generation++;
      teamId = team;
      store.set({ key, head: busy(), detail: busy(), messages: busy(), used: busy() });
      void read('head', () => api.head(team, key));
      void read('detail', () => api.get(team, key));
      void read('messages', () => api.messages(team, key, MESSAGE_PAGE, 0));
      void read('used', () => api.used(team, key));
    },
    async reloadDetail() {
      const { key } = store.getState();
      if (key) await read('detail', () => api.get(teamId, key));
    },
    async loadMoreMessages() {
      const { key, messages } = store.getState();
      if (!key || messages.loading) return;
      const offset = messages.data?.messages.length ?? 0;
      await read(
        'messages',
        () => api.messages(teamId, key, MESSAGE_PAGE, offset),
        (old: SessionMessagePage | null, next: SessionMessagePage) => ({
          total: next.total,
          messages: [...(old?.messages ?? []), ...next.messages],
        }),
      );
    },
  };
}

export interface ListFilter {
  userId?: string;
  sessionIdContains?: string;
}

export interface ListState {
  rows: SessionItem[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
}

const rowKey = (s: SessionItem) => JSON.stringify([s.session_id, s.user_id, s.agent_id]);

export function createListStore(
  list: (query: SessionListQuery) => Promise<SessionPage>,
  errorText: (e: unknown) => string,
  pageSize = 50,
) {
  const store = observable<ListState>({ rows: [], loading: false, error: null, hasMore: false });
  let generation = 0;
  let base: SessionListQuery = { teamId: '', limit: pageSize };
  /** Rows that Core sent for this filter: the offset of the next page. */
  let received = 0;

  async function read(first: boolean) {
    const mine = ++generation;
    const before = first ? [] : store.getState().rows;
    if (first) received = 0;
    store.set({ rows: before, loading: true, error: null, hasMore: false });
    try {
      const page = await list({ ...base, offset: received });
      if (mine !== generation) return;
      received += page.sessions.length;
      // A session with a new message moves to the top between two pages, so a row can come twice.
      const seen = new Set(before.map(rowKey));
      const added = page.sessions.filter((s) => {
        const key = rowKey(s);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      store.set({
        rows: [...before, ...added],
        loading: false,
        error: null,
        // Only a short page ends the list.
        hasMore: page.sessions.length >= pageSize,
      });
    } catch (e) {
      if (mine !== generation) return;
      store.set({ rows: before, loading: false, error: errorText(e), hasMore: before.length > 0 });
    }
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    async load(teamId: string, filter: ListFilter) {
      base = { teamId, limit: pageSize, ...filter };
      await read(true);
    },
    async loadMore() {
      const s = store.getState();
      if (s.hasMore && !s.loading) await read(false);
    },
  };
}
