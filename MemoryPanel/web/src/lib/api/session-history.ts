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
  /** Tasks split out of the session. Absent while skill suggestions are off. */
  task_count?: number;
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

export interface SkillStep {
  /** 1 split, 2 size, 3 summary, 4 similar tasks, 5 check of the pairs, 6 group, 7 skill. */
  step: number;
  status: 'passed' | 'stopped' | 'waiting' | 'failed';
  reason: string;
  provider?: string;
  at: string;
  scores?: number[];
  probabilities?: number[];
  guide?: number;
  fit?: number;
  skill?: number;
}

export interface SkillTask {
  task_id: string;
  label: string;
  work_kind: string;
  /** An older Core does not send it: a missing value means `done`. */
  status?: 'done' | 'ongoing' | 'abandoned';
  model_calls: number | null;
  summary: string | null;
  /** First and last item of each run of the task in the captured history. */
  items: [number, number][];
  steps: SkillStep[];
  group: {
    sessions: number;
    title: string;
    reason: string;
    skill: string | null;
    skill_state: 'checked' | 'not_checked' | null;
    skill_reason: string | null;
    skill_by_name: boolean;
  } | null;
}

export interface SkillSuggestions {
  /** When skill suggestions were first turned on. */
  started_at: string | null;
  /** Recorder tools of the captured turns of the session; empty when there is no captured turn. */
  tools: string[];
  run: {
    status: 'waiting' | 'running' | 'done' | 'failed' | 'skipped';
    reason: string;
    provider?: string;
    /** False when the tasks come from an earlier run than the newest one. */
    covered: boolean;
  } | null;
  tasks: SkillTask[];
}

export interface SessionMemory {
  l1_records: L1Record[];
  l1_runs: RunLog[];
  l2_runs: DocumentRun[];
  l3_run: DocumentRun | null;
  /** Oldest run record of the team; null when there is none. */
  recording_since?: string | null;
  /** Absent while skill suggestions are off. */
  skill_suggestions?: SkillSuggestions;
  skill_suggestions_error?: string;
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

/** One model call of a session, as Langfuse keeps it. */
export interface RawCall {
  id: string;
  trace_id: string;
  started_at: string;
  ended_at: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
}

export interface RawCallPage {
  calls: RawCall[];
  /** A page can be empty and still have a next one. */
  next_cursor: string | null;
}

export interface RawCallDetail {
  request: string;
  response: string;
  /** The export cut the call, so its middle is missing. */
  cut: boolean;
}

/** What the server found about one use of a skill. Codes and answers are its words. */
export interface SkillJudgement {
  /** `waiting`, `judged` or `stopped`. */
  status: string;
  reason: string | null;
  task_label: string | null;
  goal: string | null;
  follow: string | null;
  note: string | null;
  problem: { step: { id: string; line: string }; text: string } | null;
  evidence: Array<{ item_key: string; message_id: string | null }>;
  /** Of a waiting use null; of a stopped use those of the last try. An older Core does not send `source_name`. */
  source_name?: string | null;
  model: string | null;
  thinking: string | null;
  judged_at: string | null;
}

/** One time that a session loaded a skill. */
export interface SkillLoad {
  /** `unknown` when no stored skill could be told apart for this load. */
  skill: { kind: 'core' | 'team_plugin' | 'local' | 'unknown' };
  /** Version of the stored skill, the file hash of a local skill or of a synced copy loaded from its folder, or "unknown". */
  version: number | string;
  name: string;
  how: 'body' | 'skill_call' | 'read';
  partial: boolean;
  /** The same turn also wrote the skill file. */
  edited: boolean;
  item_key: string;
  harness: string;
  ts: string;
  /** The place of the load with `item_key`. These and the two below are absent from an older Core. */
  device_id?: string;
  stream_id?: string;
  turn_id?: string;
  /** First message of the turn; null when it is not stored. */
  message_id?: string | null;
  /** Only on the first load of a use, of a team whose sessions are judged. */
  judgement?: SkillJudgement;
}

export interface SkillLoads {
  loads: SkillLoad[];
  /** When skill loads were first recorded; null when this server does not record them. */
  recording_since: string | null;
  /** Set when the session has turns from before that time, which have no record. */
  no_record_before?: string;
  not_recorded: string[];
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
  skillLoads: (teamId: string, key: SessionKey) => call<SkillLoads>('skill-loads', sessionBody(teamId, key)),
  rawCalls: (teamId: string, key: SessionKey, cursor?: string) =>
    call<RawCallPage>('raw-calls', { ...sessionBody(teamId, key), cursor }),
  rawCall: (teamId: string, key: SessionKey, raw: RawCall) =>
    call<RawCallDetail>('raw-call', { ...sessionBody(teamId, key), trace_id: raw.trace_id, id: raw.id }),
};
