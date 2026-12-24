import { createElement } from '../web/node_modules/react';
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../web/node_modules/react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/services/user-profile-store', () => ({ useUserDisplayName: () => 'Old Owner' }));

import { OwnerLeftGroup } from '../web/src/components/asset/OwnerLeftGroup';

// A row of the group names the asset and its old owner. The id of the asset is nowhere in the page: of a memory it
// holds the ids of a team and of an agent.
describe('OwnerLeftGroup', () => {
  it('shows the name and the old owner, and no id of the asset', () => {
    const markup = renderToStaticMarkup(
      createElement(OwnerLeftGroup, {
        items: [{ id: 'chat_memory-team-1-agt-1', name: 'Memory of the agent', ownerUserId: 'usr-left', canOpen: true }],
        onOpen: () => undefined,
        onShare: () => undefined,
        onDelete: () => undefined,
      }),
    );
    expect(markup).toContain('Memory of the agent');
    expect(markup).toContain('Old Owner');
    expect(markup).not.toContain('chat_memory-team-1-agt-1');
  });
});
