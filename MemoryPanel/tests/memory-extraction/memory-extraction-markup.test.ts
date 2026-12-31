/** The rendered Memory extraction page. It shares its member list with another page, which must not change it. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// The English text, not the key: the markup stays the same when a text gets another key.
vi.mock('../../web/node_modules/react-i18next', async (original) => {
  const { enUS } = await import('../../web/src/i18n/en-US');
  const t = (key: string, opts: Record<string, unknown> = {}) =>
    Object.entries(opts).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), (enUS as Record<string, string>)[key]!);
  return { ...(await original<object>()), useTranslation: () => ({ t }) };
});
// A static render has no server snapshot and runs no effects: the store of the test holds the state to render.
vi.mock('../../web/node_modules/react', async (original) => ({
  ...(await original<object>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock('../../web/src/stores/auth', () => ({ useAuthStore: () => ({ auth: { user: {}, user_id: 'u1', isAdmin: true } }) }));
vi.mock('../../web/src/services', () => ({
  isGlobalAdmin: () => true,
  isTeamAdmin: () => true,
  useTeams: () => ({ activeTeam: { name: 'Team' }, activeTeamId: 't1' }),
}));
vi.mock('../../web/src/lib/api/teams', () => ({ membersApi: { list: vi.fn() } }));

const page = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../../web/src/pages/MemoryExtractionPage/lib/store', async (original) => ({
  ...(await original<object>()),
  createMemoryExtractionStore: () => ({ subscribe: () => () => {}, getState: () => page.state }),
}));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

import { MemoryExtractionPage } from '../../web/src/pages/MemoryExtractionPage';

const member = (user_id: string, username?: string) => ({ user_id, username });
const state = (more: Record<string, unknown>) => ({
  teamId: 't1',
  saved: { mode: 'some', user_ids: ['u1'], on_since: null, version: 1, server_enabled: true },
  mode: 'some',
  selected: ['u1', 'u2'],
  members: [member('u1', 'Alice'), member('u2')],
  search: '',
  loadFailed: false,
  saving: false,
  error: null,
  ...more,
});
const render = (more: Record<string, unknown> = {}) => {
  page.state = state(more);
  return renderToStaticMarkup(createElement(MemoryExtractionPage));
};

describe('the rendered memory extraction page', () => {
  it('with some members chosen', () => {
    expect(render()).toMatchSnapshot();
  });
  it('with a search, a server that has it off and a failed save', () => {
    expect(render({ search: 'ali', selected: [], saved: { ...state({}).saved, server_enabled: false }, error: 'conflict' })).toMatchSnapshot();
  });
});
