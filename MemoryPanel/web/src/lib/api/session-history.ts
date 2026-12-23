/**
 * api/session-history.ts — Session History page (/api/v1/session-history/*).
 *
 * Team admins only; the Panel server checks the role on every call.
 */
import { getPanelSession } from '../panelSession';
import { request, ApiError } from './base';
import type { GenerationLog } from './processing-history';
import type { SkillProposal } from './skill-api';
import type { MetaEnvelope } from './types';

const PREFIX = '/api/v1/session-history';

async function call<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
  const session = getPanelSession();
  if (!session) throw new ApiError(401, 'Unauthorized', 'no active panel session');
  const envelope = await request<MetaEnvelope<T>>('POST', `${PREFIX}/${endpoint}`, body, {
    'X-Tdai-Service-Id': session.instanceId,
    'X-Tdai-User-Key': session.userKey,
  });
  if (envelope.code !== 0) {
    throw new ApiError(200, envelope.message, '', {
      code: envelope.code,
      requestId: envelope.request_id,
      rawMessage: envelope.message,
    });
  }
  return envelope.data as T;
}

/** One session of one user and agent. */
export interface SessionKey {
  userId: string;
  agentId: string;
  sessionId: string;
}

export interface SessionItem {
  session_id: string;
  user_id: string;
  agent_id: string;
  first_user_message: string;
  first_ts: string;
  last_ts: string;
  message_count: number;
  l1_count: number;
  has_failed_run: boolean;
  /** Change proposals of the session. Absent when they could not be counted. */
  proposal_count?: number;
}

export interface SessionPage {
  sessions: SessionItem[];
}

export interface SessionListQuery {
  teamId: string;
  userId?: string;
  sessionIdContains?: string;
  limit: number;
  offset?: number;
}

export interface L1Record {
  id: string;
  content: string;
  type?: string;
  source_message_ids?: string[];
  /** 1-based places of the source messages in the session, ascending. */
  source_positions?: number[];
}

export interface OldMemory {
  id: string;
  text?: string;
}

/** What an L1 run did with one extracted memory. */
export interface L1Decision {
  text: string;
  type: string;
  action: 'store' | 'update' | 'merge' | 'skip';
  old_memories: OldMemory[];
  /** Absent when the run stored nothing: a skip, or a failed write. */
  stored_memory_id?: string;
  source_message_ids: string[];
  /** 1-based places of the source messages in the session, ascending. */
  source_positions?: number[];
  /** Absent when the memory was compared with the old ones. */
  comparison?: 'failed' | 'not_run';
  /** For a skip: the old memory that says the same, when the model named one. */
  same_as?: OldMemory;
  /** For a skip without `same_as`: the similar memories. Which one says the same is not known. */
  candidates?: Array<{ id: string; text: string }>;
}

export type RunLog = GenerationLog & {
  decisions?: L1Decision[];
  /** By output document: the lines that the run added. */
  added_lines?: Record<string, string[]>;
};

export interface TopicDocument {
  record_id: string;
  /** Topic name. */
  filename?: string;
  /** Absent when the document no longer exists. */
  content?: string;
}

export type DocumentRun = RunLog & {
  documents: TopicDocument[];
  /** Sessions whose memories the run merged, when Core counts them. */
  session_count?: number;
};

export interface SessionMemory {
  l1_records: L1Record[];
  l1_runs: RunLog[];
  l2_runs: DocumentRun[];
  l3_run: DocumentRun | null;
  /** Oldest run record of the team; null when there is none. */
  recording_since?: string | null;
}

/** Each part fails alone, so an error on one tab does not empty the others. */
export interface SessionDetail {
  memory: SessionMemory | null;
  memory_error?: string;
  proposals: SkillProposal[] | null;
  proposals_error?: string;
}

export interface SessionMessage {
  id: string;
  role: string;
  content: string;
  time?: string;
}

export interface SessionMessagePage {
  messages: SessionMessage[];
  total: number;
}

const sessionBody = (teamId: string, key: SessionKey) => ({
  team_id: teamId,
  user_id: key.userId,
  agent_id: key.agentId,
  session_id: key.sessionId,
});

export const sessionHistoryApi = {
  list: (q: SessionListQuery) =>
    call<SessionPage>('list', {
      team_id: q.teamId,
      user_id: q.userId,
      session_id_contains: q.sessionIdContains,
      limit: q.limit,
      offset: q.offset,
    }),
  get: (teamId: string, key: SessionKey) => call<SessionDetail>('get', sessionBody(teamId, key)),
  messages: (teamId: string, key: SessionKey, limit: number, offset: number) =>
    call<SessionMessagePage>('messages', { ...sessionBody(teamId, key), limit, offset }),
};
