/**
 * Request and response types of `/v3/session-history/*`: what one session gave
 * to memory. The routes are for the Panel. Both take POST and need `team_id`.
 */
import { z } from "zod";

import type { MemoryGenerationDecision, MemoryGenerationLog } from "../core/memory-generation-log/types.js";
import type { AtomicDetail } from "./v2-schemas.js";

const scopeId = z.string().trim().min(1).max(128);
const sessionId = z.string().trim().min(1).max(256);

export const sessionHistoryListRequestSchema = z.strictObject({
  team_id: scopeId,
  user_id: scopeId.optional(),
  /** Part of a session id. `%` and `_` are plain characters. */
  session_id_contains: sessionId.optional(),
  /** Selects messages by their time. Without both, the whole history. */
  time_start: z.iso.datetime().optional(),
  time_end: z.iso.datetime().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
});
export type SessionHistoryListRequest = z.infer<typeof sessionHistoryListRequestSchema>;

/** One session of one user and agent. */
export interface SessionHistoryItem {
  session_id: string;
  user_id: string;
  agent_id: string;
  /** Start of the first user message. Empty if the session has none. */
  first_user_message: string;
  /** First and last message time (ISO 8601). With a time range, of the messages inside it. */
  first_ts: string;
  last_ts: string;
  /** Messages of the session, or those inside the time range. */
  message_count: number;
  /** L1 memories of this session. */
  l1_count: number;
  /** A recorded memory run of this session failed. */
  has_failed_run: boolean;
}

export interface SessionHistoryListData {
  /**
   * Newest `last_ts` first, over the whole history. Never the session `default`.
   * The next page starts at `offset` plus the rows received. Fewer rows than
   * `limit` means that no older session exists. A session that gets a new
   * message between two pages moves the rows, so a row can come twice.
   */
  sessions: SessionHistoryItem[];
}

export const sessionHistoryGetRequestSchema = z.strictObject({
  team_id: scopeId,
  user_id: scopeId,
  agent_id: scopeId,
  session_id: sessionId,
});
export type SessionHistoryGetRequest = z.infer<typeof sessionHistoryGetRequestSchema>;

/** A topic (L2) or profile (L3) document that a run wrote. */
export interface SessionHistoryDocument {
  /** `record_id` of the run's `output_refs`, and the key in `added_lines`. */
  record_id: string;
  /** File name and text of the document now. Both absent when the document no longer exists. */
  filename?: string;
  content?: string;
}

/** An L2 or L3 run log with the current text of its output documents. */
export type SessionHistoryDocumentRun = MemoryGenerationLog & {
  documents: SessionHistoryDocument[];
};

export type SessionHistoryL1Record = AtomicDetail & {
  /**
   * 1-based places of the source messages in the session, ascending, in the
   * ascending order of `/v3/conversation/query`. A source message that the
   * session no longer has is left out.
   */
  source_positions: number[];
};

/** An L1 run log. Each decision also has the places of its source messages, as `source_positions` of a record. */
export type SessionHistoryL1Run = Omit<MemoryGenerationLog, "decisions"> & {
  decisions?: Array<MemoryGenerationDecision & { source_positions: number[] }>;
};

export type SessionHistoryL2Run = SessionHistoryDocumentRun & {
  /** Sessions whose memories the run read. One session id of two users counts as two. */
  session_count: number;
};

export interface SessionHistoryGetData {
  /** L1 memories of the session. */
  l1_records: SessionHistoryL1Record[];
  /** L1 run logs, with their `decisions`. */
  l1_runs: SessionHistoryL1Run[];
  /**
   * L2 runs that read memories of this session. The `session_id` and `user_id`
   * of a run log are those of its first input record, and its `input_refs` also
   * name memories of other sessions.
   */
  l2_runs: SessionHistoryL2Run[];
  /**
   * The first L3 run of the same team and agent after an L2 run of this
   * session. Null when there is none.
   */
  l3_run: SessionHistoryDocumentRun | null;
  /** Time of the oldest recorded run of the team (ISO 8601). Null when the team has none. */
  recording_since: string | null;
}
