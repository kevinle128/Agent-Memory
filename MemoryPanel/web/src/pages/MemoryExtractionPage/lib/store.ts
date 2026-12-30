import type { SaveBody, TeamMemoryExtraction, MemoryExtractionMode } from '../../../lib/api/team-memory-extraction';
import type { TeamMember } from '../../../lib/api/types';
import { observable } from '../../SessionHistoryPage/lib/stores';

export interface MemoryExtractionApi {
  get(teamId: string): Promise<TeamMemoryExtraction>;
  save(body: SaveBody): Promise<TeamMemoryExtraction>;
  members(teamId: string): Promise<TeamMember[]>;
}
export interface MemoryExtractionState {
  teamId: string;
  saved: TeamMemoryExtraction | null;
  mode: MemoryExtractionMode;
  selected: string[];
  members: TeamMember[];
  search: string;
  loadFailed: boolean;
  saving: boolean;
  error: 'conflict' | 'other' | null;
}
const blank = (teamId: string): MemoryExtractionState => ({ teamId, saved: null, mode: 'off', selected: [], members: [], search: '', loadFailed: false, saving: false, error: null });
const faultOf = (err: unknown): 'conflict' | 'other' => String((err as { rawMessage?: string } | null)?.rawMessage ?? '').startsWith('WRITE_CONFLICT:') ? 'conflict' : 'other';

export function createMemoryExtractionStore(api: MemoryExtractionApi) {
  const store = observable<MemoryExtractionState>(blank(''));
  const put = (part: Partial<MemoryExtractionState>) => store.set({ ...store.getState(), ...part });
  let generation = 0;
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    async load(teamId: string) {
      const mine = ++generation;
      store.set(blank(teamId));
      try {
        const [saved, members] = await Promise.all([api.get(teamId), api.members(teamId)]);
        const memberIds = new Set(members.map((member) => member.user_id));
        if (mine === generation) put({ saved, mode: saved.mode, selected: saved.user_ids.filter((id) => memberIds.has(id)), members });
      } catch {
        if (mine === generation) put({ loadFailed: true });
      }
    },
    setMode(mode: MemoryExtractionMode) { put({ mode }); },
    setSearch(search: string) { put({ search }); },
    toggleUser(userId: string, selected: boolean) {
      const ids = new Set(store.getState().selected);
      selected ? ids.add(userId) : ids.delete(userId);
      put({ selected: [...ids] });
    },
    clearUsers() { put({ selected: [] }); },
    async save() {
      const state = store.getState();
      if (!state.saved || state.saving || (state.mode === 'some' && state.selected.length === 0)) return;
      const mine = generation;
      put({ saving: true, error: null });
      try {
        const row = await api.save({ team_id: state.teamId, mode: state.mode, user_ids: state.mode === 'some' ? state.selected : [], ...(state.saved.version === null ? {} : { expected_version: state.saved.version }) });
        if (mine === generation) put({ saved: row, mode: row.mode, selected: row.user_ids, saving: false });
      } catch (err) {
        if (mine === generation) put({ saving: false, error: faultOf(err) });
      }
    },
  };
}

export function viewOf(state: MemoryExtractionState) {
  const present = new Set(state.members.map((member) => member.user_id));
  const savedUsers = state.saved?.user_ids.filter((id) => present.has(id)) ?? [];
  const changed = !!state.saved && (state.mode !== state.saved.mode || state.mode === 'some' && [...state.selected].sort().join() !== [...savedUsers].sort().join());
  const visible = state.members.filter((m) => `${m.username ?? ''} ${m.user_id}`.toLowerCase().includes(state.search.toLowerCase()));
  const serverOff = !!state.saved && !state.saved.server_enabled;
  const savedMode = state.saved?.mode ?? 'off';
  const status = serverOff || savedMode === 'off' ? 'off' as const : savedMode === 'all' ? 'all' as const : 'some' as const;
  return { changed, visible, empty: state.mode === 'some' && state.selected.length === 0, serverOff, savedCount: state.saved?.user_ids.length ?? 0, status, line: status === 'off' ? 'memoryExtraction.offLine' as const : 'memoryExtraction.onLine' as const };
}
