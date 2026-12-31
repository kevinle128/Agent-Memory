/** The choice of a team switch that is not saved yet: off, some members or the whole team. Without React. */
import type { TeamMember } from '../../lib/api/types';

export type SwitchMode = 'off' | 'some' | 'all';

export interface SwitchRow {
  mode: SwitchMode;
  user_ids: string[];
}

export interface SwitchDraft {
  mode: SwitchMode;
  selected: string[];
  members: TeamMember[];
  search: string;
}

export const blankDraft = (): SwitchDraft => ({ mode: 'off', selected: [], members: [], search: '' });

const present = (ids: readonly string[], members: readonly TeamMember[]) => {
  const here = new Set(members.map((member) => member.user_id));
  return ids.filter((id) => here.has(id));
};

/** The draft of a row that was read. Members who left are not part of it, so the next save drops them. */
export const draftOf = (row: SwitchRow, members: TeamMember[]): SwitchDraft => ({
  mode: row.mode, selected: present(row.user_ids, members), members, search: '',
});

export function draftActions(get: () => SwitchDraft, put: (part: Partial<SwitchDraft>) => void) {
  return {
    setMode(mode: SwitchMode) { put({ mode }); },
    setSearch(search: string) { put({ search }); },
    toggleUser(userId: string, selected: boolean) {
      const ids = new Set(get().selected);
      selected ? ids.add(userId) : ids.delete(userId);
      put({ selected: [...ids] });
    },
    clearUsers() { put({ selected: [] }); },
  };
}

/** The draft against the stored row; null while no row is read. */
export function switchOf(saved: SwitchRow | null, draft: SwitchDraft) {
  const stored = saved ? present(saved.user_ids, draft.members) : [];
  const changed = !!saved && (draft.mode !== saved.mode || (draft.mode === 'some' && [...draft.selected].sort().join() !== [...stored].sort().join()));
  const visible = draft.members.filter((m) => `${m.username ?? ''} ${m.user_id}`.toLowerCase().includes(draft.search.toLowerCase()));
  return { changed, visible, empty: draft.mode === 'some' && draft.selected.length === 0 };
}

/** What a save sends of the draft. */
export const saveFields = (draft: SwitchDraft) => ({ mode: draft.mode, user_ids: draft.mode === 'some' ? draft.selected : [] });
