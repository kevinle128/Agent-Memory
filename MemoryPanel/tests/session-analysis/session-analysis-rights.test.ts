/** Who can open the Session analysis page, and which calls the page makes for each. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../web/node_modules/react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
// A static render has no server snapshot and runs no effects: this one reads the store and runs each effect at once.
vi.mock('../../web/node_modules/react', async (original) => ({
  ...(await original<object>()),
  useEffect: (effect: () => unknown) => void effect(),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

const api = vi.hoisted(() => {
  const never = () => new Promise<never>(() => undefined);
  return { get: vi.fn(never), members: vi.fn(never), setting: vi.fn(never), update: vi.fn(never), sources: vi.fn(never) };
});
vi.mock('../../web/src/lib/api/team-skill-analysis', () => ({ teamSkillAnalysisApi: { get: api.get, save: vi.fn() } }));
vi.mock('../../web/src/lib/api/teams', () => ({ membersApi: { list: api.members } }));
vi.mock('../../web/src/lib/api/skill-models', () => ({ skillModelsApi: { get: api.setting, update: api.update } }));
vi.mock('../../web/src/lib/api/model-providers', () => ({ modelProvidersApi: { view: api.sources } }));

const viewer = vi.hoisted(() => ({ systemAdmin: false, teamAdmin: false }));
vi.mock('../../web/src/stores/auth', () => ({ useAuthStore: () => ({ auth: { user: {}, user_id: 'u1', isAdmin: viewer.systemAdmin } }) }));
vi.mock('../../web/src/services', () => ({
  isGlobalAdmin: () => viewer.systemAdmin,
  isTeamAdmin: () => viewer.teamAdmin,
  useTeams: () => ({ activeTeam: { name: 'Team' }, activeTeamId: 't1' }),
}));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

import { SessionAnalysisPage } from '../../web/src/pages/SessionAnalysisPage';

function open(systemAdmin: boolean, teamAdmin: boolean) {
  Object.assign(viewer, { systemAdmin, teamAdmin });
  return renderToStaticMarkup(createElement(SessionAnalysisPage));
}

describe('the rights of the page', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads no setting of a model and no source for a team admin who is no System Admin', () => {
    expect(open(false, true)).toContain('sessionAnalysis.title');
    expect([api.get.mock.calls.length, api.members.mock.calls.length]).toEqual([1, 1]);
    for (const call of [api.setting, api.update, api.sources]) expect(call).not.toHaveBeenCalled();
  });

  it('opens for a System Admin who is no member of the team, and reads the models', () => {
    expect(open(true, false)).toContain('sessionAnalysis.title');
    expect(api.setting).toHaveBeenCalledTimes(4);
    expect(api.sources).toHaveBeenCalledTimes(1);
  });

  it('is closed for any other person, with no call', () => {
    expect(open(false, false)).toContain('sessionAnalysis.adminOnly');
    for (const call of Object.values(api)) expect(call).not.toHaveBeenCalled();
  });
});
