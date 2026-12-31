/**
 * api/team-skill-analysis.ts — the switch of one team for the analysis of its sessions (/api/v1/meta/team-skill-analysis/*).
 *
 * Team admins and System Admins only; Core checks the role on every call.
 */
import { metaPost } from './base';

export type SkillAnalysisMode = 'off' | 'some' | 'all';

export interface ModelStop {
  /** The word for the fault; null when Core names none. */
  problem: string | null;
  since: string;
  next_at: string;
}

export interface AnalysisModel {
  state: 'ready' | 'stopped' | 'missing';
  stop: ModelStop | null;
}

export interface TeamSkillAnalysis {
  mode: SkillAnalysisMode;
  /** The members who are on in mode `some`. */
  user_ids: string[];
  on_since: string | null;
  /** Null for a team that was never saved. */
  version: number | null;
  /** The main switch of the server. */
  server_enabled: boolean;
  /** Null while the search does not run. */
  sessions: { done: number; waiting: number; failed: number } | null;
  /** By the name that Core gives each model. */
  models: Record<string, AnalysisModel>;
}

export interface SaveBody {
  team_id: string;
  mode: SkillAnalysisMode;
  user_ids: string[];
  expected_version?: number;
}

export const teamSkillAnalysisApi = {
  get: (teamId: string) => metaPost<TeamSkillAnalysis>('team-skill-analysis/get', { team_id: teamId }),
  save: (body: SaveBody) => metaPost<TeamSkillAnalysis>('team-skill-analysis/save', { ...body }),
};
