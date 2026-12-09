/**
 * The web extensions built into this bundle, and which of them the server turned on. This is the only file
 * that imports from `extensions/<id>/`.
 */
import { useSyncExternalStore } from 'react';
import { getPanelSession } from '../lib/panelSession';
import { advertisedPagesFrom, enabledIdsFrom } from './catalog';
import { createListStore, type ListAnswer, type ListStore } from './list-store';
import type { WebExtension } from './types';
import { vtcWebExtension } from './vtc';

export const WEB_EXTENSIONS: WebExtension[] = [vtcWebExtension];

const EXTENSIONS_URL = '/api/v1/extensions';
const EMPTY: Record<string, string[]> = {};

/** The list the server answers: known extension ids that run, and the pages each one advertises. */
async function fetchAnswer(): Promise<ListAnswer> {
  const headers: Record<string, string> = {};
  // A system admin also gets the failure details of an extension; the list itself is open.
  const session = getPanelSession();
  if (session?.instanceId) headers['X-Tdai-Service-Id'] = session.instanceId;
  if (session?.userKey) headers['X-Tdai-User-Key'] = session.userKey;
  try {
    const res = await fetch(EXTENSIONS_URL, { credentials: 'include', headers });
    const body: unknown = res.ok ? await res.json().catch(() => null) : null;
    const known = WEB_EXTENSIONS.map((extension) => extension.id);
    const definitive = res.status === 404 || (res.ok && body !== null);
    return {
      ids: enabledIdsFrom(res.status, body, known),
      advertised: definitive ? advertisedPagesFrom(res.status, body, known) : {},
      definitive,
    };
  } catch {
    return { ids: [], advertised: {}, definitive: false };
  }
}

// One store for the page: it asks again every minute and when the window gets focus, so an open tab follows
// the server (for example a feature that is turned off or on).
const store: ListStore = createListStore({
  fetchOnce: fetchAnswer,
  target: typeof window === 'undefined' ? undefined : window,
  isHidden: () => typeof document !== 'undefined' && document.hidden,
});

// A bundle with no extension never asks the server.
const subscribe: ListStore['subscribe'] = WEB_EXTENSIONS.length === 0 ? () => () => undefined : store.subscribe;

/** Ids of the extensions the server runs and this bundle knows. null while loading. */
export function useEnabledExtensions(): string[] | null {
  const state = useSyncExternalStore(subscribe, store.getState, store.getState);
  if (WEB_EXTENSIONS.length === 0) return [];
  return state ? state.ids : null;
}

/** The page ids each extension advertises (GET /api/v1/extensions), once the list is known. */
export function useAdvertisedPages(): Record<string, string[]> {
  const state = useSyncExternalStore(subscribe, store.getState, store.getState);
  return state?.advertised ?? EMPTY;
}
