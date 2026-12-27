/**
 * State of the Raw model calls tab, without React, so tests can drive it.
 *
 * One store serves one session: the tab makes a new one for another session, so a late answer of an
 * earlier session has no place to go.
 */
import type { RawCall, RawCallDetail, RawCallPage } from '../../../lib/api/session-history';
import { observable, type Part } from './stores';

export interface RawCallsApi {
  list(cursor?: string): Promise<RawCallPage>;
  read(call: RawCall): Promise<RawCallDetail>;
}

export interface RawCallsState {
  rows: RawCall[];
  cursor: string | null;
  /** A page was read. */
  loaded: boolean;
  loading: boolean;
  error: string | null;
  /** Request and response of the calls that were opened. */
  details: Record<string, Part<RawCallDetail>>;
}

export const callKey = (call: RawCall) => `${call.trace_id} ${call.id}`;

/**
 * Langfuse can give a call that was sent again two times, also on two pages: one row for each call, the copy that ended
 * later, at the place of the first.
 */
function joinPages(rows: RawCall[], page: RawCall[]): RawCall[] {
  const byKey = new Map<string, RawCall>();
  for (const call of [...rows, ...page]) {
    const kept = byKey.get(callKey(call));
    if (!kept || (call.ended_at ?? '') > (kept.ended_at ?? '')) byKey.set(callKey(call), call);
  }
  return [...byKey.values()];
}

export function createRawCallsStore(api: RawCallsApi, errorText: (e: unknown) => string) {
  const store = observable<RawCallsState>({
    rows: [],
    cursor: null,
    loaded: false,
    loading: false,
    error: null,
    details: {},
  });
  const put = (part: Partial<RawCallsState>) => store.set({ ...store.getState(), ...part });
  const putDetail = (key: string, part: Part<RawCallDetail>) =>
    put({ details: { ...store.getState().details, [key]: part } });

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    /** The first page, then each next one. A failed page is read again. */
    async load() {
      const { loading, loaded, cursor } = store.getState();
      if (loading || (loaded && !cursor)) return;
      put({ loading: true, error: null });
      try {
        const page = await api.list(cursor ?? undefined);
        put({
          loading: false,
          loaded: true,
          rows: joinPages(store.getState().rows, page.calls),
          cursor: page.next_cursor || null,
        });
      } catch (e) {
        put({ loading: false, error: errorText(e) });
      }
    },
    async open(call: RawCall) {
      const key = callKey(call);
      const part = store.getState().details[key];
      if (part?.loading || part?.data) return;
      putDetail(key, { loading: true, data: null, error: null });
      try {
        putDetail(key, { loading: false, data: await api.read(call), error: null });
      } catch (e) {
        putDetail(key, { loading: false, data: null, error: errorText(e) });
      }
    },
  };
}

/** JSON of an object or a list is indented. All other text stays as it is. */
export function prettyText(text: string): string {
  if (!/^\s*[[{]/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function clockTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? CLOCK.format(ms) : '';
}

/** Duration of a call in seconds with one decimal; null when a time is missing. */
export function seconds(start: string, end: string | null): string | null {
  const ms = Date.parse(end ?? '') - Date.parse(start);
  return Number.isFinite(ms) ? (ms / 1000).toFixed(1) : null;
}
