import { createElement } from '../web/node_modules/react';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../web/node_modules/react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
// The real name cache and lookup of the web app run; only the request for a user is a double, which gets no answer.
const users = vi.hoisted(() => ({ get: vi.fn((_userId: string) => new Promise<never>(() => undefined)) }));
vi.mock('@/lib/teamApi', () => ({ usersApi: users }));

import { OwnerLeftGroup, type OwnerLeftItem } from '../web/src/components/asset/OwnerLeftGroup';
import { seedDisplayNameCache } from '../web/src/services/user-profile-store';

const render = (item: Partial<OwnerLeftItem>) =>
  renderToStaticMarkup(
    createElement(OwnerLeftGroup, {
      items: [{ id: 'chat_memory-team-1-agt-1', name: 'Memory of the agent', ownerUserId: 'usr-left', canOpen: true, ...item }],
      onOpen: () => undefined,
      onShare: () => undefined,
      onDelete: () => undefined,
    }),
  );
/** A request for a user starts after the render. */
const asked = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return users.get.mock.calls.map(([userId]) => userId);
};

// A row of the group names the asset and its old owner. The id of the asset is nowhere in the page: of a memory it
// holds the ids of a team and of an agent.
describe('OwnerLeftGroup', () => {
  // In braces: a function that beforeEach returns runs as the cleanup of the test.
  beforeEach(() => {
    users.get.mockClear();
  });

  it('shows the name and the old owner, and no id of the asset', () => {
    const markup = render({ ownerName: 'Oanh Nguyen' });
    expect(markup).toContain('Memory of the agent');
    expect(markup).not.toContain('chat_memory-team-1-agt-1');
  });

  it('shows the name of the list, with the user id as the tooltip, and asks for no user', async () => {
    seedDisplayNameCache([{ user_id: 'usr-named', username: 'login-of-named' }]);
    const markup = render({ ownerUserId: 'usr-named', ownerName: 'Oanh Nguyen' });
    expect(markup).toContain('Oanh Nguyen');
    expect(markup).toContain('title="usr-named"');
    expect(markup).not.toContain('login-of-named');
    expect(render({ ownerUserId: 'usr-unread', ownerName: 'Oanh Nguyen' })).toContain('Oanh Nguyen');
    expect(await asked()).toEqual([]);
  });

  it('without a name of the list, shows the name that the page already knows', () => {
    seedDisplayNameCache([{ user_id: 'usr-known', username: 'known-before' }]);
    expect(render({ ownerUserId: 'usr-known' })).toContain('known-before');
  });

  it('without a name of the list and without a known one, asks for the user and shows the user id', async () => {
    const markup = render({ ownerUserId: 'usr-unknown' });
    expect(markup).toContain('usr-unknown</span>');
    expect(await asked()).toEqual(['usr-unknown']);
  });
});
