import { describe, expect, it } from 'vitest';
import { createMemoryExtractionStore, viewOf } from '../../web/src/pages/MemoryExtractionPage/lib/store';

const row = (mode: 'off' | 'some' | 'all' = 'off', server_enabled = true) => ({ mode, user_ids: mode === 'some' ? ['u1'] : [], on_since: null, version: 1, server_enabled });
const members = [{ id: 'm1', team_id: 't1', user_id: 'u1', role: 'member' as const, joined_at: '', status: 'active' as const, username: 'Alice' }, { id: 'm2', team_id: 't1', user_id: 'u2', role: 'member' as const, joined_at: '', status: 'active' as const, username: 'Bob' }];

describe('memory extraction page store', () => {
  it('loads a team and filters present members by search', async () => {
    const store = createMemoryExtractionStore({ get: async () => row('some'), save: async () => row('some'), members: async () => members });
    await store.load('t1');
    store.setSearch('ali');
    expect(viewOf(store.getState()).visible.map((m) => m.user_id)).toEqual(['u1']);
  });
  it('requires one member in some mode and saves the selected ids', async () => {
    let body: unknown;
    const store = createMemoryExtractionStore({ get: async () => row(), save: async (input) => (body = input, row('some')), members: async () => members });
    await store.load('t1');
    store.setMode('some');
    expect(viewOf(store.getState()).empty).toBe(true);
    store.toggleUser('u2', true);
    await store.save();
    expect(body).toMatchObject({ team_id: 't1', mode: 'some', user_ids: ['u2'], expected_version: 1 });
  });
  it('drops departed members on load without showing a change', async () => {
    const store = createMemoryExtractionStore({ get: async () => row('some'), save: async () => row('some'), members: async () => [members[1]!] });
    await store.load('t1');
    expect(store.getState().selected).toEqual([]);
    expect(viewOf(store.getState()).changed).toBe(false);
  });
  it('shows server-off as off and leaves the team setting unchanged', async () => {
    const store = createMemoryExtractionStore({ get: async () => row('some', false), save: async () => row('some', false), members: async () => members });
    await store.load('t1');
    expect(viewOf(store.getState())).toMatchObject({ serverOff: true, status: 'off' });
  });
});
