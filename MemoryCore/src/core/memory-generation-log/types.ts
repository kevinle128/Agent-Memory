import { createHash } from "node:crypto";
import type { MemoryPromptSource } from "../memory-prompt/types.js";
import type { DedupAction, MemoryType } from "../record/l1-writer.js";

export type MemoryGenerationLayer = "l1" | "l2" | "l3";
export type MemoryGenerationStatus = "succeeded" | "failed";

export interface MemoryGenerationRef {
  layer: "l0" | MemoryGenerationLayer;
  record_id: string;
}

export interface MemoryGenerationPromptRef {
  memory_prompt_id: string;
  version: number;
  source: MemoryPromptSource;
  prompt_sha256: string;
}

export interface MemoryGenerationLog {
  schema_version: 1;
  log_id: string;
  generation_id: string;
  instance_id: string;
  layer: MemoryGenerationLayer;
  status: MemoryGenerationStatus;
  team_id?: string;
  agent_id?: string;
  user_id?: string;
  session_id?: string;
  task_id?: string;
  prompt: MemoryGenerationPromptRef;
  anchor_memory_id?: string;
  input_refs: MemoryGenerationRef[];
  output_refs: MemoryGenerationRef[];
  model?: string;
  prompt_mode?: string;
  /** Set for the L3 document of one project; absent for user-global generations. */
  variant?: "project";
  started_at_ms: number;
  finished_at_ms: number;
  latency_ms: number;
  error_code?: string;
  error_message?: string;
  /** Cause of a failed LLM call (see LlmErrorKind), when the run failed at the LLM step. */
  error_kind?: string;
  /**
   * Why a succeeded run wrote no output record, for example empty_scenes or
   * quality_filtered. Absent when the run wrote output or failed.
   */
  empty_reason?: string;
  /** Result of the user-global scope check of an L3 run; absent for other runs. */
  scope_check?: MemoryGenerationScopeCheck;
  /** L1 runs: one entry for each extracted memory. Absent in other layers and in older logs. */
  decisions?: MemoryGenerationDecision[];
  /**
   * L2 and L3 runs: for each output document (key: `record_id` of `output_refs`),
   * the lines that are in the new text and not in the text before the run.
   * The META header of a topic document is not part of its text.
   * Absent in L1 logs and in older logs.
   */
  added_lines?: Record<string, string[]>;
}

/** What an L1 run did with one extracted memory. */
export interface MemoryGenerationDecision {
  /** Text of the extracted memory, before a merge with old memories. */
  text: string;
  type: MemoryType;
  action: DedupAction;
  /** Memories that an update or a merge replaced. The text is read before the run deletes them. */
  old_memories: Array<{ id: string; text?: string }>;
  /** Skip only: the candidate that the model named as saying the same. */
  same_as?: { id: string; text: string };
  /**
   * Skip only, when the model named no valid `same_as`: the similar memories
   * that it compared with. The run does not know which one says the same.
   */
  candidates?: Array<{ id: string; text: string }>;
  /** Absent when the run stored nothing for this memory: a skip, or a failed write. */
  stored_memory_id?: string;
  source_message_ids: string[];
  /**
   * The memory was stored as new without a comparison: "failed" when the model
   * gave no usable decision, "not_run" when conflict detection was off or the
   * store could not search. Neither means that no similar memory exists.
   * Absent: the comparison ran.
   */
  comparison?: "failed" | "not_run";
}

/** One row of the index from a session to the memory runs that read it. */
export interface MemoryGenerationSessionRow {
  log_id: string;
  log_key: string;
  /** Empty for an L3 run: its input is all topics of the scope. */
  session_id: string;
  team_id: string;
  user_id: string;
  agent_id: string;
  layer: MemoryGenerationLayer;
  status: MemoryGenerationStatus;
  /** Time the run finished (epoch ms). */
  time_ms: number;
}

/** The index rows of one run log: one row for each session of each user. Without `sessions`, the session of the log. */
export function generationSessionRows(
  log: MemoryGenerationLog,
  key: string,
  sessions: ReadonlyArray<{ sessionId?: string; userId?: string }> = [{ sessionId: log.session_id, userId: log.user_id }],
): MemoryGenerationSessionRow[] {
  // Two users can use the same session id: each pair is its own session.
  const pairs = new Map(sessions.map((s) => {
    const pair = [s.sessionId ?? "", s.userId ?? ""] as const;
    return [JSON.stringify(pair), pair];
  }));
  return [...pairs.values()].map(([sessionId, userId]) => ({
    log_id: log.log_id,
    log_key: key,
    session_id: sessionId,
    team_id: log.team_id ?? "",
    user_id: userId,
    agent_id: log.agent_id ?? "",
    layer: log.layer,
    status: log.status,
    time_ms: log.finished_at_ms,
  }));
}

export interface MemoryGenerationScopeCheck {
  /** passed: accepted marker; rejected: project facts found twice; judge_failed: no verdict, previous persona kept. */
  result: "passed" | "rejected" | "judge_failed";
  /** Specific cause when the judge call failed (see LlmErrorKind). */
  error_kind?: string;
  /** Failure reason of the last check, for example judge-leaks or judge-timeout. */
  reason?: string;
  /** First leaks the last check found, each cut to a short length. */
  leaks?: string[];
  /** Judge calls made in the whole run. */
  judge_attempts: number;
  /** Ids of the llm_calls records of this run. */
  judge_record_ids: string[];
}

export interface MemoryGenerationProvenance {
  generation_id: string;
  generation_log_id: string;
  generation_log_key: string;
  memory_prompt_id: string;
  memory_prompt_version: number;
  memory_prompt_source: MemoryPromptSource;
}

export interface MemoryGenerationLogListFilter {
  layer?: MemoryGenerationLayer;
  status?: MemoryGenerationStatus;
  startTimeMs: number;
  endTimeMs: number;
  limit: number;
  cursor?: string;
}

export interface MemoryGenerationLogListItem {
  log_id: string;
  layer: MemoryGenerationLayer;
  status: MemoryGenerationStatus;
  anchor_memory_id?: string;
  finished_at_ms: number;
  size: number;
  key: string;
}

export interface MemoryGenerationRefRecord extends MemoryGenerationProvenance {
  generation_ref_id: string;
  layer: MemoryGenerationLayer;
  memory_id: string;
  created_at_ms: number;
}

export interface MemoryGenerationRefStore {
  upsertMemoryGenerationRefs?(records: MemoryGenerationRefRecord[]): Promise<void> | void;
  getMemoryGenerationRef?(
    layer: MemoryGenerationLayer,
    memoryId: string,
  ): Promise<MemoryGenerationRefRecord | null> | MemoryGenerationRefRecord | null;
}

export function buildMemoryGenerationRefId(layer: MemoryGenerationLayer, memoryId: string): string {
  const digest = createHash("sha256").update(memoryId).digest("hex").slice(0, 40);
  return `mgr:${layer}:${digest}`;
}
