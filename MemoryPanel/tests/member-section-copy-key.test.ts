import { createElement } from '../web/node_modules/react';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../web/node_modules/react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

// A static render runs no effects. This one runs them at once, so that the calls of the list are seen.
vi.mock('../web/node_modules/react', async (original) => ({
  ...(await original<object>()),
  useEffect: (effect: () => unknown) => void effect(),
}));
const listOf = vi.hoisted(() => vi.fn((_userId: string) => new Promise<never>(() => undefined)));
vi.mock('../web/src/lib/api/users', async (original) => ({
  ...(await original<object>()),
  userKeysApi: { listOf },
}));

// Modules of the web app read these browser globals when they load.
vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

// The store of the web app and its services import each other; this order loads them.
import '../web/src/stores/backend';
import { MemberSection } from '../web/src/components/team/MemberSection';
import type { Team } from '../web/src/services';
import { enUS } from '../web/src/i18n/en-US';
import { zhCN } from '../web/src/i18n/zh-CN';
import { getErrorMessage } from '../web/src/lib/error-message';

const team = {
  team_id: 'team-a',
  name: 'Team A',
  owner_user_id: 'usr-owner',
  members: [
    { user_id: 'usr-owner', role: 'admin' },
    { user_id: 'usr-admin', role: 'admin' },
    { user_id: 'usr-member', role: 'member' },
    { user_id: 'usr-bot', role: 'service' },
  ],
} as unknown as Team;

const copyButtons = (currentUser: string, isSystemAdmin = false) =>
  renderToStaticMarkup(
    createElement(MemberSection, { team, currentUser, onAdd: () => undefined, isAdmin: isSystemAdmin, isSystemAdmin }),
  ).split('_memory-member-copy-key-btn').length - 1;

// The team has four members.
describe('copy key button of the member list', () => {
  it('shows on every card to the System Admin and to an admin of the open team', () => {
    expect(copyButtons('usr-root', true)).toBe(4);
    expect(copyButtons('usr-admin')).toBe(4);
    expect(copyButtons('usr-owner')).toBe(4);
  });

  it('shows only on the own card to a normal member and a service account, and not to a stranger', () => {
    expect(copyButtons('usr-member')).toBe(1);
    expect(copyButtons('usr-bot')).toBe(1);
    expect(copyButtons('usr-stranger')).toBe(0);
  });

  it.each([['en', enUS], ['zh', zhCN]])('has failure texts in %s that the error box shows as they are', (_lang, texts) => {
    for (const key of ['member.copyKey.refused', 'member.copyKey.none']) {
      const text = (texts as Record<string, string>)[key];
      expect(text).toBeTruthy();
      expect(getErrorMessage(text)).toBe(text);
    }
  });
});

// Core refuses the key list of another user to a team admin.
describe('key list calls of the member list', () => {
  beforeEach(() => { listOf.mockClear(); });

  it('asks for the keys of the service member when the viewer is the System Admin', () => {
    copyButtons('usr-root', true);
    expect(listOf.mock.calls).toEqual([['usr-bot']]);
  });

  it('asks for no keys when the viewer is an admin of the team', () => {
    expect(copyButtons('usr-admin')).toBe(4);
    expect(listOf).not.toHaveBeenCalled();
  });
});
