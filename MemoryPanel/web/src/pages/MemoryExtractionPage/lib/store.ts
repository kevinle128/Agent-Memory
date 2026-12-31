import type { SaveBody, TeamMemoryExtraction } from '../../../lib/api/team-memory-extraction';
import type { TeamMember } from '../../../lib/api/types';
import { blankDraft, draftActions, draftOf, saveFields, switchOf, type SwitchDraft } from '../../../components/team-switch/switch-draft';
import { observable } from '../../SessionHistoryPage/lib/stores';

export interface MemoryExtractionApi {
  get(teamId: string): Promise<TeamMemoryExtraction>;
  save(body: SaveBody): Promise<TeamMemoryExtraction>;
  members(teamId: string): Promise<TeamMember[]>;
}
export interface MemoryExtractionState extends SwitchDraft {
  teamId: string;
  saved: TeamMemoryExtraction | null;
  loadFailed: boolean;
  saving: boolean;
  error: 'conflict' | 'other' | null;
}
const blank = (teamId: string): MemoryExtractionState => ({ teamId, saved: null, ...blankDraft(), loadFailed: false, saving: false, error: null });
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
        if (mine === generation) put({ saved, ...draftOf(saved, members) });
      } catch {
        if (mine === generation) put({ loadFailed: true });
      }
    },
    ...draftActions(store.getState, put),
    async save() {
      const state = store.getState();
      if (!state.saved || state.saving || switchOf(state.saved, state).empty) return;
      const mine = generation;
      put({ saving: true, error: null });
      try {
        const row = await api.save({ team_id: state.teamId, ...saveFields(state), ...(state.saved.version === null ? {} : { expected_version: state.saved.version }) });
        if (mine === generation) put({ saved: row, mode: row.mode, selected: row.user_ids, saving: false });
      } catch (err) {
        if (mine === generation) put({ saving: false, error: faultOf(err) });
      }
    },
  };
}

export function viewOf(state: MemoryExtractionState) {
  const serverOff = !!state.saved && !state.saved.server_enabled;
  const savedMode = state.saved?.mode ?? 'off';
  const status = serverOff || savedMode === 'off' ? 'off' as const : savedMode === 'all' ? 'all' as const : 'some' as const;
  return { ...switchOf(state.saved, state), serverOff, savedCount: state.saved?.user_ids.length ?? 0, status, line: status === 'off' ? 'memoryExtraction.offLine' as const : 'memoryExtraction.onLine' as const };
}
