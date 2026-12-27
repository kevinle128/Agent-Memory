/**
 * api/team-langfuse.ts — Langfuse connection of one team (/api/v1/meta/team-langfuse/*).
 *
 * Team admins only; Core checks the role on every call. No answer holds the secret key.
 */
import { metaPost } from './base';

export interface TeamLangfuse {
  /** A connection is stored, also when it is turned off. */
  configured: boolean;
  enabled: boolean;
  host: string;
  public_key: string;
  project_name: string;
  version: number | null;
}

export interface LangfuseTestBody {
  team_id: string;
  host: string;
  public_key: string;
  /** Absent: Core uses the saved key. */
  secret_key?: string;
}

export type LangfuseSaveBody =
  | (LangfuseTestBody & { enabled: true; expected_version?: number })
  | { team_id: string; enabled: false; expected_version?: number };

export const teamLangfuseApi = {
  get: (teamId: string) => metaPost<TeamLangfuse>('team-langfuse/get', { team_id: teamId }),
  test: (body: LangfuseTestBody) =>
    metaPost<{ project_name: string }>('team-langfuse/test', { ...body }),
  save: (body: LangfuseSaveBody) => metaPost<TeamLangfuse>('team-langfuse/save', { ...body }),
};
