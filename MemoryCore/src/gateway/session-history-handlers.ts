/**
 * `/v3/session-history/*`: what one session gave to memory, and its raw model calls. For the Panel.
 */
import type { ZodError } from "zod";

import { MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import type { MemoryGenerationLog, MemoryGenerationSessionRow } from "../core/memory-generation-log/types.js";
import { listLocalProfiles } from "../core/profile/profile-sync.js";
import { buildProfileIsolationScope } from "../core/profile/profile-scope.js";
import { scopeProfileStorageView, type StorageAdapter } from "../core/storage/adapter.js";
import { failureReason } from "../skill-suggestions/model.js";
import { readSkillSuggestions, type SkillReader } from "../skill-suggestions/read.js";
import { createProjectScopedStorage, listProjectHashes } from "../core/storage/project-scoped-storage.js";
import type { IMemoryStore, ProfileRecord } from "../core/store/types.js";
import {
  sessionHistoryGetRequestSchema,
  sessionHistoryListRequestSchema,
  type SessionHistoryDocumentRun,
  type SessionHistoryGetData,
  type SessionHistoryL1Record,
  type SessionHistoryL2Run,
  type SessionHistoryListData,
} from "./session-history-schemas.js";
import { handleRawCall, handleRawCalls } from "./session-history-raw-handlers.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";

interface SessionHistoryDeps {
  getStore?: () => IMemoryStore | undefined;
  getStorage?: () => StorageAdapter | undefined;
  /** Null while skill suggestions are off. */
  getSkillReader?: () => SkillReader | null;
  logger?: { warn(message: string): void };
}

const UNSUPPORTED = "Session history is not supported by this store backend";

function formatZodErr(error: ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ");
}

/** The store, when it can serve session history; an error response otherwise. */
function sessionStore(deps: SessionHistoryDeps, requestId: string) {
  const store = deps.getStore?.();
  if (!store || store.isDegraded()) return { error: errorEnvelope(503, "Store not available", requestId) };
  const { listSessionHistory, querySessionHistoryRuns, querySessionMessageIds, querySessionHistoryL3Run, getSessionHistoryStartMs } = store;
  if (!listSessionHistory || !querySessionHistoryRuns || !querySessionMessageIds || !querySessionHistoryL3Run || !getSessionHistoryStartMs) {
    return { error: errorEnvelope(501, UNSUPPORTED, requestId) };
  }
  return {
    store,
    list: listSessionHistory.bind(store),
    runs: querySessionHistoryRuns.bind(store),
    messageIds: querySessionMessageIds.bind(store),
    l3Run: querySessionHistoryL3Run.bind(store),
    startMs: getSessionHistoryStartMs.bind(store),
  };
}

/** The number of tasks of each listed session; nothing while the feature is off. A failed count leaves the list as it is. */
function taskCounts(deps: SessionHistoryDeps, teamId: string, sessions: readonly { user_id: string; session_id: string }[]): number[] | undefined {
  const reader = deps.getSkillReader?.();
  if (!reader) return undefined;
  try {
    return sessions.map((s) => reader.store.taskCount(teamId, s.user_id, s.session_id));
  } catch (e) {
    deps.logger?.warn(`skill-suggestions: session history count failed: ${failureReason(e)}`);
    return undefined;
  }
}

async function handleList(body: unknown, _auth: V2AuthContext, requestId: string, deps: unknown): Promise<ApiResponseEnvelope> {
  const parsed = sessionHistoryListRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  const found = sessionStore(deps as SessionHistoryDeps, requestId);
  if (found.error) return found.error;

  const { team_id, user_id, session_id_contains, time_start, time_end, limit, offset } = parsed.data;
  const sessions = await found.list({
    teamId: team_id,
    userId: user_id,
    sessionIdContains: session_id_contains,
    timeStartMs: time_start ? Date.parse(time_start) : undefined,
    timeEndMs: time_end ? Date.parse(time_end) : undefined,
    limit: limit ?? 20,
    offset: offset ?? 0,
  });
  const counts = taskCounts(deps as SessionHistoryDeps, team_id, sessions);
  return successEnvelope<SessionHistoryListData>({
    sessions: sessions.map((s, i) => ({
      ...s,
      ...(counts ? { task_count: counts[i] } : {}),
      first_ts: new Date(s.first_ts).toISOString(),
      last_ts: new Date(s.last_ts).toISOString(),
    })),
  }, requestId);
}

/** All topic and profile documents of one team and agent, by record id. */
async function scopeDocuments(storage: StorageAdapter, log: MemoryGenerationLog): Promise<Map<string, ProfileRecord>> {
  const isolation = { teamId: log.team_id, agentId: log.agent_id };
  const scope = buildProfileIsolationScope(isolation);
  const scoped = scopeProfileStorageView(storage, `profiles/${encodeURIComponent(scope)}/`, isolation);
  const documents = await listLocalProfiles("", scoped, { scope, isolation });
  for (const projectHash of await listProjectHashes(scoped)) {
    documents.push(...await listLocalProfiles("", createProjectScopedStorage(scoped, projectHash), { scope, isolation, projectHash }));
  }
  return new Map(documents.map((d) => [d.id, d]));
}

/**
 * An L2 run with the topics that it changed, or an L3 run with its profile,
 * changed or not. A log lists more documents than the run changed, so the keys
 * of `added_lines` say which topics changed.
 */
async function withDocuments(storage: StorageAdapter, log: MemoryGenerationLog): Promise<SessionHistoryDocumentRun> {
  const current = await scopeDocuments(storage, log);
  const addedLines = { ...log.added_lines };
  let ids: string[];
  if (log.layer === "l2") {
    // A key with no document now is a topic that a later run removed.
    ids = Object.keys(addedLines);
  } else {
    ids = log.output_refs.map((ref) => ref.record_id).filter((id) => current.get(id)?.type === "l3");
    // A run that wrote nothing lists no output. The profile of the team and
    // agent is then the one it left unchanged; a project run cannot be told apart.
    if (ids.length === 0 && log.variant !== "project") {
      ids = [...current.values()].filter((d) => d.type === "l3" && d.filename === "persona.md").map((d) => d.id);
    }
    for (const id of ids) addedLines[id] ??= [];
  }
  return {
    ...log,
    added_lines: addedLines,
    documents: ids.map((id) => {
      const document = current.get(id);
      return document ? { record_id: id, filename: document.filename, content: document.content } : { record_id: id };
    }),
  };
}

async function handleGet(body: unknown, auth: V2AuthContext, requestId: string, rawDeps: unknown): Promise<ApiResponseEnvelope> {
  const parsed = sessionHistoryGetRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(400, formatZodErr(parsed.error), requestId);
  const deps = rawDeps as SessionHistoryDeps;
  const found = sessionStore(deps, requestId);
  if (found.error) return found.error;
  const storage = deps.getStorage?.();
  if (!storage) return errorEnvelope(503, "GENERATION_LOG_STORE_UNAVAILABLE", requestId);

  const key = {
    teamId: parsed.data.team_id,
    userId: parsed.data.user_id,
    agentId: parsed.data.agent_id,
    sessionId: parsed.data.session_id,
  };
  const logStore = new MemoryGenerationLogStore(storage, auth.serviceId);
  const readLog = (row: MemoryGenerationSessionRow) => logStore.getByKey(row.log_key);
  const rows = await found.runs(key);
  const runLogs = async (layer: "l1" | "l2") =>
    (await Promise.all(rows.filter((r) => r.layer === layer).map(readLog))).filter((log) => log !== null);

  const l3Row = await found.l3Run(key);
  const l3Log = l3Row ? await readLog(l3Row) : null;
  const sessionCounts = new Map(rows.map((r) => [r.log_id, r.session_count]));
  const l2Runs: SessionHistoryL2Run[] = [];
  for (const log of await runLogs("l2")) {
    l2Runs.push({ ...await withDocuments(storage, log), session_count: sessionCounts.get(log.log_id)! });
  }

  const records = await found.store.queryL1Records({
    sessionId: key.sessionId, teamId: key.teamId, userId: key.userId, agentId: key.agentId,
  });
  const places = new Map((await found.messageIds(key)).map((id, index) => [id, index + 1]));
  const positions = (ids: string[]) => ids.flatMap((id) => places.get(id) ?? []).sort((a, b) => a - b);
  const l1Records: SessionHistoryL1Record[] = records.map((r) => ({
    id: r.record_id, type: r.type, content: r.content,
    background: r.scene_name || undefined,
    version: r.version ?? 0,
    team_id: r.team_id,
    user_id: r.user_id,
    agent_id: r.agent_id,
    task_id: r.task_id,
    session_id: r.session_id || undefined,
    source_message_ids: r.source_message_ids ?? [],
    source_positions: positions(r.source_message_ids ?? []),
    created_at: r.created_time, updated_at: r.updated_time,
  }));

  const startMs = await found.startMs(key.teamId);
  return successEnvelope<SessionHistoryGetData>({
    l1_records: l1Records,
    l1_runs: (await runLogs("l1")).map(({ decisions, ...log }) => ({
      ...log,
      ...(decisions ? { decisions: decisions.map((d) => ({ ...d, source_positions: positions(d.source_message_ids) })) } : {}),
    })),
    l2_runs: l2Runs,
    l3_run: l3Log ? await withDocuments(storage, l3Log) : null,
    recording_since: startMs === null ? null : new Date(startMs).toISOString(),
    ...await skillPart(deps, key),
  }, requestId);
}

/** The tasks of the session; nothing while the feature is off. A failed read stays on its own part of the answer. */
async function skillPart(deps: SessionHistoryDeps, key: { userId: string; teamId: string; sessionId: string }) {
  const reader = deps.getSkillReader?.();
  if (!reader) return {};
  try {
    return { skill_suggestions: await readSkillSuggestions(reader, key.userId, key.teamId, key.sessionId) };
  } catch (e) {
    deps.logger?.warn(`skill-suggestions: session history read failed: ${failureReason(e)}`);
    return { skill_suggestions_error: "read_failed" as const };
  }
}

type RouteHandler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;

export function makeSessionHistoryRouteTable(): Record<string, RouteHandler> {
  return {
    "/v3/session-history/list": handleList,
    "/v3/session-history/get": handleGet,
    "/v3/session-history/raw-calls": handleRawCalls,
    "/v3/session-history/raw-call": handleRawCall,
  };
}
