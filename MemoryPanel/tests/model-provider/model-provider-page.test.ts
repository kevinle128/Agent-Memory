/** The Model Provider page: the two provider cards and the table. The models of the skill steps are chosen elsewhere. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../web/node_modules/react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
// A static render runs no effects. This one runs them at once, so that the calls of the page are seen.
vi.mock('../../web/node_modules/react', async (original) => ({
  ...(await original<object>()),
  useEffect: (effect: () => unknown) => void effect(),
}));
const get = vi.hoisted(() => vi.fn((_step: string) => new Promise<never>(() => undefined)));
vi.mock('../../web/src/lib/api/skill-models', async (original) => ({
  ...(await original<object>()),
  skillModelsApi: { get, update: vi.fn() },
}));

const viewer = vi.hoisted(() => ({ admin: false }));
const page = vi.hoisted(() => ({ reload: vi.fn(), cards: [] as { kind: string; onSaved?: () => void }[] }));
vi.mock('../../web/src/stores/auth', () => ({ useAuthStore: () => ({ auth: { user: {}, isAdmin: viewer.admin } }) }));
vi.mock('../../web/src/services', () => ({ isGlobalAdmin: () => viewer.admin }));
vi.mock('../../web/src/pages/ModelProviderPage/use-provider-groups', () => ({
  useProviderGroups: () => ({ groups: [], loading: false, error: null, takenNames: () => new Set(), reload: page.reload }),
}));
vi.mock('../../web/src/pages/ModelProviderPage/components/ProviderCard', () => ({
  ProviderCard: (props: { kind: string; onSaved?: () => void }) => {
    page.cards.push(props);
    return null;
  },
}));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

import { ModelProviderPage } from '../../web/src/pages/ModelProviderPage';

const render = () => renderToStaticMarkup(createElement(ModelProviderPage));

describe('the Model Provider page', () => {
  beforeEach(() => {
    get.mockClear();
    page.cards.length = 0;
  });

  it.each([
    [false, ['embedding']],
    [true, ['decision', 'embedding']],
  ])('has no row of a skill step and reads none (System Admin: %s)', (admin, cards) => {
    viewer.admin = admin;
    const out = render();
    expect(out).not.toContain('skillModels.');
    expect(out).toContain('modelProvider.list.title');
    expect(page.cards.map((card) => card.kind)).toEqual(cards);
    expect(get).not.toHaveBeenCalled();
  });

  it('reads the page again after a save in the JEV card', () => {
    viewer.admin = true;
    render();
    expect(page.cards.find((card) => card.kind === 'decision')?.onSaved).toBe(page.reload);
  });
});
