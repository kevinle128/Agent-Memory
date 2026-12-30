import { metaPost } from './base';

export type MemoryExtractionMode = 'off' | 'some' | 'all';
export interface TeamMemoryExtraction {
  mode: MemoryExtractionMode;
  user_ids: string[];
  on_since: string | null;
  version: number | null;
  server_enabled: boolean;
}
export interface SaveBody {
  team_id: string;
  mode: MemoryExtractionMode;
  user_ids: string[];
  expected_version?: number;
}
export const teamMemoryExtractionApi = {
  get: (teamId: string) => metaPost<TeamMemoryExtraction>('team-memory-extraction/get', { team_id: teamId }),
  save: (body: SaveBody) => metaPost<TeamMemoryExtraction>('team-memory-extraction/save', { ...body }),
};
