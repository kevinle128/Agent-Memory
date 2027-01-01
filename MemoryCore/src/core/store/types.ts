/**
 * Memory Store Abstraction Layer — Core Types & Interfaces.
 *
 * This module defines the storage contracts that all backend implementations
 * (SQLite local, Tencent Cloud VectorDB, etc.) must satisfy.
 *
 * Design principles:
 * 1. **Backend-agnostic**: Upper-layer modules (hooks, tools, pipeline, record)
 *    depend only on these interfaces — never on concrete implementations.
 * 2. **Capability-based**: Features like vector search, FTS, and hybrid search
 *    are expressed as capability flags so callers can gracefully degrade.
 * 3. **Fault-tolerant**: All methods return empty results or `false` on
 *    failure rather than throwing, unless explicitly documented otherwise.
 * 4. **Sync-first**: Matches current SQLite DatabaseSync usage. TCVDB backend
 *    adapts internally without changing these signatures.
 */

import type { MemoryRecord } from "../record/l1-writer.js";
import type { EmbeddingProviderInfo } from "./embedding.js";
import type { Logger } from "../types.js";
import type { IsolationFilter } from "./isolation.js";
import type { MemoryPromptStore } from "../memory-prompt/types.js";
import type { MemoryGenerationSessionRow, MemoryGenerationRefStore } from "../memory-generation-log/types.js";
import type { LlmCallStore } from "../report/llm-call-types.js";

// Re-export so consumers can import everything from types.ts
export type { MemoryRecord, EmbeddingProviderInfo };

// Re-export isolation primitives so all store consumers import from here.
export type {
  IsolationContext,
  IsolationFilter,
  IsolationConfig,
} from "./isolation.js";
export {
  DEFAULT_ISOLATION_ID,
  LEGACY_ISOLATION_PLACEHOLDER,
  DEFAULT_ISOLATION_CONFIG,
  assertIsolation,
  buildIsolationWhere,
  rowMatchesIsolation,
  IsolationError,
} from "./isolation.js";

// ============================
// Common Types
// ============================

/** Minimal logger interface accepted by store implementations. */
export type StoreLogger = Logger;

// ============================
// L1 Types (Structured Memories)
// ============================

/** Result from an L1 vector similarity search. */
export interface L1SearchResult {
  record_id: string;
  content: string;
  type: string;
  priority: number;
  scene_name: string;
  /** Similarity score (0–1, higher is better). */
  score: number;
  timestamp_str: string;
  timestamp_start: string;
  timestamp_end: string;
  version: number;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Project label for this row. Empty or absent means no project. */
  project_key?: string;
  /** First 16 hex chars of sha256(project_key). Empty or absent means no project. */
  project_hash?: string;
  user_id: string;
  agent_id: string;
  metadata_json: string;
}

/** Result from an L1 FTS keyword search. */
export interface L1FtsResult {
  record_id: string;
  content: string;
  type: string;
  priority: number;
  scene_name: string;
  /** BM25-derived score (0–1, higher is better). */
  score: number;
  timestamp_str: string;
  timestamp_start: string;
  timestamp_end: string;
  version: number;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Project label for this row. Empty or absent means no project. */
  project_key?: string;
  /** First 16 hex chars of sha256(project_key). Empty or absent means no project. */
  project_hash?: string;
  user_id: string;
  agent_id: string;
  metadata_json: string;
}

/** Filter options for querying L1 records. */
export interface L1QueryFilter {
  /** Query by document primary keys (maps to VDB `documentIds`, max 20). */
  recordIds?: string[];
  sessionKey?: string;
  sessionId?: string;
  taskId?: string;
  /** Isolation dimensions (any subset). */
  teamId?: string;
  userId?: string;
  agentId?: string;
  /** Only return records with updated_time strictly after this ISO 8601 UTC timestamp. */
  updatedAfter?: string;
}

/** Row shape returned by L1 query methods. */
export interface L1RecordRow {
  record_id: string;
  content: string;
  type: string;
  priority: number;
  scene_name: string;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Project label for this row. Empty or absent means no project. */
  project_key?: string;
  /** First 16 hex chars of sha256(project_key). Empty or absent means no project. */
  project_hash?: string;
  user_id: string;
  agent_id: string;
  version: number;
  timestamp_str: string;
  timestamp_start: string;
  timestamp_end: string;
  created_time: string;
  updated_time: string;
  metadata_json: string;
  /**
   * L0 record ids the extractor named as the source of this memory. Absent on
   * rows written before the field existed and on backends that do not store it.
   */
  source_message_ids?: string[];
}

// ============================
// L0 Types (Raw Conversations)
// ============================

/** An L0 conversation message record for vector indexing. */
export interface L0Record {
  id: string;
  sessionKey: string;
  sessionId: string;
  /**
   * Three-dim isolation (new in this branch).
   *
   * Mandatory for new writes once gateway-level enforcement is on, but kept
   * optional on the type during the rollout window. SQLite upsert defaults to
   * '' when missing; the migration script backfills existing rows to
   * `__legacy__`.
   */
  teamId?: string;
  userId?: string;
  agentId?: string;
  taskId?: string;
  /**
   * Project this message belongs to. Both fields are set together or not at
   * all; empty means no project. Used later to group L1 memories per project.
   */
  projectKey?: string;
  projectHash?: string;
  /** Readable project name for display. Set only with the key and hash; empty means unknown. */
  projectName?: string;
  role: string;
  messageText: string;
  recordedAt: string;
  /** Original message timestamp (epoch ms). */
  timestamp: number;
}

/** Result from an L0 vector similarity search. */
export interface L0SearchResult {
  record_id: string;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Project label for this row. Empty or absent means no project. */
  project_key?: string;
  /** First 16 hex chars of sha256(project_key). Empty or absent means no project. */
  project_hash?: string;
  /** Readable project name. Empty or absent means unknown. */
  project_name?: string;
  user_id: string;
  agent_id: string;
  role: string;
  message_text: string;
  /** Similarity score (0–1, higher is better). */
  score: number;
  recorded_at: string;
  timestamp: number;
}

/** Result from an L0 FTS keyword search. */
export interface L0FtsResult {
  record_id: string;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Project label for this row. Empty or absent means no project. */
  project_key?: string;
  /** First 16 hex chars of sha256(project_key). Empty or absent means no project. */
  project_hash?: string;
  user_id: string;
  agent_id: string;
  role: string;
  message_text: string;
  /** BM25-derived score (0–1, higher is better). */
  score: number;
  recorded_at: string;
  timestamp: number;
}

/** Raw L0 row returned by query methods (used by L1 runner). */
export interface L0QueryRow {
  record_id: string;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Project label for this row. Empty or absent means no project. */
  project_key?: string;
  /** First 16 hex chars of sha256(project_key). Empty or absent means no project. */
  project_hash?: string;
  /** Readable project name. Empty or absent means unknown. */
  project_name?: string;
  user_id: string;
  agent_id: string;
  role: string;
  message_text: string;
  recorded_at: string;
  timestamp: number;
}

/** L0 messages grouped by session ID (for L1 runner). */
export interface L0SessionGroup {
  sessionId: string;
  teamId?: string;
  userId: string;
  agentId: string;
  taskId?: string;
  messages: Array<{
    id: string;
    role: string;
    content: string;
    timestamp: number;
    /** Epoch ms when this message was recorded into L0 (used by L1 cursor). */
    recordedAtMs: number;
    /**
     * Project of this message. It is kept per message, not per group, so the
     * group key (and with it L1 batching) does not change.
     */
    projectKey?: string;
    projectHash?: string;
  }>;
}

/** A session with a message after its L1 cursor. Team and agent are those of the first such message. */
export interface L0WaitingSession {
  sessionKey: string;
  teamId?: string;
  agentId: string;
}

/** The sessions that need a scene run, and what the loop needs to count their failures. */
export interface SessionsWithoutSceneRun {
  /** Oldest newest-memory first. `failedLogKeys`: logs of the failed scene runs after the last good one, newest first. */
  sessions: Array<SessionKey & { failedLogKeys: string[]; newestMemoryAt: number }>;
  /** End times (epoch ms) of the good scene runs that the read saw, of all sessions. */
  goodRunTimes: number[];
}

// ============================
// Store Init Result
// ============================

/** Result of store initialization. */
export interface StoreInitResult {
  /** Whether embeddings need to be regenerated (provider/model change). */
  needsReindex: boolean;
  /** Human-readable reason (for logging). */
  reason?: string;
}

// ============================
// Capability Flags
// ============================

/**
 * Describes what search capabilities a store backend supports.
 * Callers use this to select search strategies and degrade gracefully.
 */
export interface StoreCapabilities {
  /** Whether vector (embedding) search is available. */
  vectorSearch: boolean;
  /** Whether FTS (full-text keyword) search is available. */
  ftsSearch: boolean;
  /** Whether native hybrid search is supported (e.g., TCVDB hybridSearch). */
  nativeHybridSearch: boolean;
  /** FTS accepts raw text and returns normalized BM25 scores without client fusion. */
  nativeBm25Search?: boolean;
  /** Whether the store supports sparse vectors (BM25 encoding). */
  sparseVectors: boolean;
  /**
   * Whether the store serves L2/L3 profile rows, i.e. satisfies
   * {@link IProfileRowStore}. Required to back a row-view filesystem (`rowfs`).
   * SQLite reports `false`.
   */
  profileRows: boolean;
}

// ============================
// L2/L3 Profile Sync Types
// ============================

/** Canonical L2/L3 profile row shared between local cache and remote store. */
export interface ProfileRecord {
  /** Stable ID: `profile:v1:${sha256(scope + "\0" + type + "\0" + filename)}`. */
  id: string;
  type: "l2" | "l3";
  filename: string;
  content: string;
  contentMd5: string;
  /** L2/L3 profile identity is team+agent scoped. userId/sessionId are optional
   *  for backwards compatibility with old in-memory shapes; new profile writes leave them empty. */
  teamId?: string;
  agentId?: string;
  userId?: string;
  sessionId?: string;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
}

/** Profile upsert payload with optimistic-lock baseline from the last pull. */
export interface ProfileSyncRecord extends ProfileRecord {
  baselineVersion?: number;
}

/**
 * Filter for profile row queries — shared by `countProfiles` and `queryProfiles`.
 *
 * `pathPrefix` matches `filename` by string prefix (Mongo `$regex ^prefix`,
 * TCVDB `startsWith`), which is what `IStorageBackend.listObjects` needs.
 */
export interface ProfileFilter {
  type?: ProfileRecord["type"];
  teamId?: string;
  userId?: string;
  agentId?: string;
  pathPrefix?: string;
}

/** @deprecated Use {@link ProfileFilter}. Kept so existing call sites keep compiling. */
export type ProfileCountFilter = ProfileFilter;

/**
 * The profile-row surface required to back a row-view filesystem
 * (`ProfileRowStorageBackend`).
 *
 * On {@link IMemoryStore} these methods are all optional, because SQLite does not
 * implement them. This interface restates them as **required**, so that anything
 * needing a row-view filesystem can demand `IMemoryStore & IProfileRowStore` and
 * let `tsc` reject a store that cannot serve it.
 *
 * Use {@link isProfileRowStore} (store/profile-row-store.ts) to narrow at runtime.
 */
export interface IProfileRowStore {
  pullProfiles(): Promise<ProfileRecord[]>;
  queryProfilesByIds(ids: string[]): Promise<ProfileRecord[]>;
  /** Query rows by scope/type/path-prefix. Returns rows rather than a count. */
  queryProfiles(filter?: ProfileFilter): Promise<ProfileRecord[]>;
  countProfiles(filter?: ProfileFilter): Promise<number>;
  syncProfiles(records: ProfileSyncRecord[]): Promise<void>;
  deleteProfiles(recordIds: string[]): Promise<void>;
}

/** An {@link IMemoryStore} that is statically known to serve profile rows. */
export type ProfileRowCapableStore = IMemoryStore & IProfileRowStore;

// ============================
// v2 API Paginated Query Types
// ============================

/** Filter for v2 L0 paginated query (`/conversation/query`). */
export interface L0CountFilter {
  /** Filter by session. */
  sessionId?: string;
  /** Isolation dimensions (any subset). */
  teamId?: string;
  userId?: string;
  agentId?: string;
  taskId?: string;
  /** Timestamp >= (epoch ms, inclusive). */
  timeStartMs?: number;
  /** Timestamp <= (epoch ms, inclusive). */
  timeEndMs?: number;
}

export interface L0PaginatedFilter extends L0CountFilter {
  /** Page size. */
  limit: number;
  /** Page offset. */
  offset: number;
  /**
   * Sort direction. "desc" (default) gives the newest message first.
   * "asc" gives the conversation order (message time, oldest first).
   */
  order?: "asc" | "desc";
}

/** Filter for the L0 session list. The scope fields match `L0CountFilter`. */
export type L0SessionListFilter = Omit<L0CountFilter, "sessionId"> & {
  /** Page size. */
  limit: number;
  /** Page offset. */
  offset: number;
};

/** One L0 session in the session list. */
export interface L0SessionSummary {
  session_id: string;
  /** Message time (epoch ms) of the first message in the filter range. */
  first_ts: number;
  /** Message time (epoch ms) of the last message in the filter range. */
  last_ts: number;
  /** Number of messages of the session in the filter range. */
  message_count: number;
  /** Start of the first user message (at most `L0_SESSION_PREVIEW_CHARS` characters). Empty if none. */
  first_user_message: string;
  /** Project of the session, from its last message that has one. Empty means no project. */
  project_key: string;
  project_hash: string;
  project_name: string;
  /** Number of L1 records in the same scope that have this session id. */
  l1_count: number;
}

/** Result of the L0 session list, sorted by `last_ts` (newest first). */
export interface L0SessionListResult {
  sessions: L0SessionSummary[];
  /** Number of sessions that match the filter (for pagination). */
  total: number;
}

/** Maximum length of `L0SessionSummary.first_user_message`. */
export const L0_SESSION_PREVIEW_CHARS = 60;

/** Filter for the session history list: all users and agents of one team. */
export interface SessionHistoryListFilter {
  teamId: string;
  userId?: string;
  /** Part of a session id, matched as plain text. */
  sessionIdContains?: string;
  /** Message time range (epoch ms, inclusive). */
  timeStartMs?: number;
  timeEndMs?: number;
  limit: number;
  offset: number;
}

/** One session of one user and agent. With a time range, times and counts cover that range, except `l1_count`. */
export interface SessionHistorySummary {
  session_id: string;
  user_id: string;
  agent_id: string;
  first_user_message: string;
  first_ts: number;
  last_ts: number;
  message_count: number;
  l1_count: number;
  has_failed_run: boolean;
}

/** One session of one user and agent in one team. */
export interface SessionKey {
  teamId: string;
  userId: string;
  agentId: string;
  sessionId: string;
}

/** Result of v2 L0 paginated query. */
export interface L0PaginatedResult {
  rows: L0QueryRow[];
  /** Total count matching filters (for pagination). */
  total: number;
}

/** Filter for v2 L1 paginated query (`/atomic/query`). */
export interface L1CountFilter {
  /** Filter by memory type (episodic/persona/instruction). */
  type?: string;
  /** Filter by session. */
  sessionId?: string;
  /** Isolation dimensions (any subset). */
  teamId?: string;
  userId?: string;
  agentId?: string;
  taskId?: string;
  /** Filter by updated_time >= (ISO 8601). */
  timeStart?: string;
  /** Filter by updated_time <= (ISO 8601). */
  timeEnd?: string;
}

export interface L1PaginatedFilter extends L1CountFilter {
  /** Page size. */
  limit: number;
  /** Page offset. */
  offset: number;
}

/** Result of v2 L1 paginated query. */
export interface L1PaginatedResult {
  rows: L1RecordRow[];
  /** Total count matching filters (for pagination). */
  total: number;
}

// ============================
// Entity Metadata Types (Team / User / Agent / Task)
// ============================

export type TeamStatus = "active" | "archived";
export type UserStatus = "active" | "inactive";
export type AgentStatus = "active" | "inactive";
export type AgentVisibility = "team" | "restricted";
/** 大类，不含具体来源（来源读 metadata_json.external.provider）。 */
export type TaskSourceType = "manual" | "external" | "other";

export interface TeamEntity {
  team_id: string;
  name: string;
  description?: string;
  owner_user_id: string;
  status: TeamStatus;
  user_ids?: string[];
  agent_ids?: string[];
  task_ids?: string[];
  created_at: string;
  updated_at: string;
}

export interface UserEntity {
  user_id: string;
  name: string;
  job_description?: string;
  team_ids: string[];
  task_ids: string[];
  owned_agent_ids: string[];
  task_agent_ids?: string[];
  status: UserStatus;
  created_at: string;
  updated_at: string;
}

export interface AgentEntity {
  agent_id: string;
  team_id: string;
  name: string;
  description?: string;
  prompt?: string;
  owner_user_id?: string;
  visibility: AgentVisibility;
  status: AgentStatus;
  task_ids?: string[];
  created_at: string;
  updated_at: string;
}

export interface TaskEntity {
  task_id: string;
  team_id: string;
  creator_user_id: string;
  title?: string;
  description?: string;
  source_type: TaskSourceType;
  source_url?: string;
  agent_ids: string[];
  user_ids: string[];
  created_at: string;
  updated_at: string;
}

export interface BatchDeleteResult {
  deleted_ids: string[];
  failed: Array<{ id: string; reason: string }>;
}

/**
 * 按隔离维度清空某个 memory 下的全部内容（不删除资产本身）。
 *
 * 语义约定（见 `/v3/chat-memory/clear`）：
 *   - 至少要给 teamId + agentId，否则实现必须直接拒绝（避免误删全库）；
 *   - 不带 sessionId：清空该 (team, agent) 下所有 session 的数据；
 *   - 只删内容行（L0/L1 + 向量 / FTS 附属行），不动 meta_* 资产表。
 */
export interface MemoryContentClearFilter {
  teamId: string;
  agentId: string;
  /** 可选：进一步收窄到单个 user。缺省表示该 agent 下所有 user。 */
  userId?: string;
}

/** 清空结果：各层实际删除行数。 */
export interface MemoryContentClearResult {
  l0Deleted: number;
  l1Deleted: number;
  /** L2/L3 profile 行数（VDB / sqlite profiles 表）。 */
  profilesDeleted: number;
}

export type KnowledgeType = "wiki" | "code-graph";

export interface KnowledgeEntity {
  knowledge_id: string;
  type: KnowledgeType;
  service_url: string;
  name: string;
  summary: string | null;
  team_id: string;
  /** 预留：agent 绑定维度（当前写 ""，绑定权威在 meta_assets）。 */
  agent_id?: string;
  user_id: string | null;
  repo_url?: string;
  branch?: string;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeListResult {
  items: KnowledgeEntity[];
  total: number;
}

// ============================
// IMemoryStore — The Core Abstraction
// ============================

/**
 * Unified memory store interface.
 *
 * Implementations:
 * - `SqliteMemoryStore` (sqlite.ts) — local SQLite + sqlite-vec + FTS5
 * - `TcvdbMemoryStore` (tcvdb.ts) — Tencent Cloud VectorDB (future)
 *
 * All methods are fault-tolerant: they return empty results or `false` on
 * failure rather than throwing, unless explicitly documented otherwise.
 */
/**
 * Helper type: a value that may be sync or async.
 * Callers should always `await` the result — it's safe for both sync and async values.
 */
export type MaybePromise<T> = T | Promise<T>;

// ============================
// Memory Audit (修改审计)
// ============================

/**
 * 一次记忆修改事件。原始 L0/L1/L2/L3 表完全不动；这里只追加一行审计。
 *
 * 设计要点（per user 决策）：
 *   - 不存历史 content / 旧值，只记"什么时间、由谁、改了哪条"
 *   - team/agent/user/task 来自外部请求 IdFields（不是 record 原值）
 *   - version = 修改后该记录的新版本号（与原表 version 字段一致）
 *   - L0 不进 audit（不可变流水）；L1/L2/L3 update + delete 各记一条
 */
export interface AuditEntry {
  /** 自动生成主键，建议 audit-{uuid}。 */
  audit_id: string;
  /**
   * 被修改的记录主键：
   *   - L1 → MemoryRecord.id (msg-xxx / mem-xxx)
   *   - L2 → 文件路径 (scene_blocks/xxx.md)
   *   - L3 → "core"（全实例只一份）或 path
   */
  record_id: string;
  layer: "L1" | "L2" | "L3";
  action: "update" | "delete";
  /** 外部请求 IdFields 副本，来源是调用方传入的 body / header（resolveIsolation 后）。 */
  team_id?: string;
  agent_id?: string;
  user_id?: string;
  task_id?: string;
  /** 修改后该记录的新版本号。delete 用 0 或上一版本号 + 1。 */
  version: number;
  /** 修改时间（毫秒）。 */
  updated_at_ms: number;
  /** Gateway request_id，便于 trace。 */
  request_id?: string;
}

/** queryAudit 过滤条件，全部可选。 */
export interface AuditQueryFilter {
  record_id?: string;
  layer?: "L1" | "L2" | "L3";
  action?: "update" | "delete";
  team_id?: string;
  agent_id?: string;
  user_id?: string;
  task_id?: string;
  /** 只返 updated_at_ms ≥ since_ms 的事件。 */
  since_ms?: number;
  /** 只返 updated_at_ms ≤ until_ms 的事件。 */
  until_ms?: number;
  limit?: number;   // 默认 100，上限 1000
  offset?: number;
}

export interface IMemoryStore extends MemoryPromptStore, MemoryGenerationRefStore, LlmCallStore {
  // ── Capabilities ───────────────────────────────────────────

  /**
   * Whether this store supports deferred (background) embedding updates.
   *
   * When `true`, auto-capture writes metadata-only via `upsertL0(record, undefined)`
   * and later calls `updateL0Embedding()` in a fire-and-forget background task.
   * When `false` or absent, embedding is computed inline and passed to `upsertL0()`.
   */
  readonly supportsDeferredEmbedding?: boolean;

  // ── Lifecycle (always sync) ──────────────────────────────

  init(providerInfo?: EmbeddingProviderInfo): MaybePromise<StoreInitResult>;
  isDegraded(): boolean;
  getCapabilities(): StoreCapabilities;
  close(): void;

  // ── L1 Write ─────────────────────────────────────────────

  upsertL1(record: MemoryRecord, embedding?: Float32Array): MaybePromise<boolean>;
  deleteL1(recordId: string, filter?: IsolationFilter): MaybePromise<boolean>;
  deleteL1Batch(recordIds: string[], filter?: IsolationFilter): MaybePromise<boolean>;
  deleteL1Expired(cutoffIso: string): MaybePromise<number>;

  // ── L1 Read ──────────────────────────────────────────────

  countL1(filter?: L1CountFilter): MaybePromise<number>;
  queryL1Records(filter?: L1QueryFilter): MaybePromise<L1RecordRow[]>;
  getAllL1Texts(): MaybePromise<Array<{ record_id: string; content: string; updated_time: string }>>;

  // ── L1 Search ────────────────────────────────────────────

  searchL1Vector(queryEmbedding: Float32Array, topK?: number, queryText?: string, filter?: IsolationFilter): MaybePromise<L1SearchResult[]>;
  searchL1Fts(ftsQuery: string, limit?: number, filter?: IsolationFilter): MaybePromise<L1FtsResult[]>;
  searchL1Hybrid?(params: {
    query?: string;
    queryEmbedding?: Float32Array;
    sparseVector?: Array<[number, number]>;
    topK?: number;
    filter?: IsolationFilter;
  }): MaybePromise<L1SearchResult[]>;

  // ── L0 Write ─────────────────────────────────────────────

  upsertL0(record: L0Record, embedding?: Float32Array): MaybePromise<boolean>;
  /** Update only the vector embedding for an existing L0 record (sqlite background path). */
  updateL0Embedding?(recordId: string, embedding: Float32Array): MaybePromise<boolean>;
  /**
   * Insert a whole `/conversation/add` group in one batch (optional capability).
   *
   * Callers prefer this over the per-record `upsertL0` loop when present AND no
   * per-message embedding is required. Records carry freshly-generated ids, so
   * an `insertMany`-style implementation is correct; a duplicate id must surface
   * as an error rather than silently overwrite. Returns the number inserted.
   * See docs/design/mongodb/phases/phase-1-db/2026-08-24-l0-write-batch-and-id.md.
   */
  insertL0Batch?(records: L0Record[]): MaybePromise<number>;
  deleteL0(recordId: string, filter?: IsolationFilter): MaybePromise<boolean>;
  deleteL0Expired(cutoffIso: string): MaybePromise<number>;

  // ── L0 Read ──────────────────────────────────────────────

  countL0(filter?: L0CountFilter): MaybePromise<number>;
  /**
   * Same window as countL0, including `timestamp` on every backend.
   * When `limit` is set, the count may stop there; a store that cannot stop early returns the full count.
   * Throws when the store is degraded or the query fails. Session presence uses this
   * so a broken read is not reported as zero. countL0 stays fault-tolerant for older callers.
   */
  countL0Exact?(filter?: L0CountFilter, limit?: number): MaybePromise<number>;
  queryL0ForL1(sessionKey: string, afterRecordedAtMs?: number, limit?: number): MaybePromise<L0QueryRow[]>;
  queryL0GroupedBySessionId(sessionKey: string, afterRecordedAtMs?: number, limit?: number): MaybePromise<L0SessionGroup[]>;
  /**
   * The sessions with a message after `cursorOf(sessionKey)` (epoch ms, 0 = nothing read), oldest such message first.
   * Throws when the store is degraded or a read fails, so that no session is lost as an empty answer.
   * Only SQLite implements it.
   */
  listL0SessionsWaiting?(cursorOf: (sessionKey: string) => number): Promise<L0WaitingSession[]>;
  /**
   * The sessions whose newest memory no good scene run has read.
   * Throws when the store is degraded or a read fails. Only SQLite implements it.
   */
  listSessionsWithoutSceneRun?(): Promise<SessionsWithoutSceneRun>;
  getAllL0Texts(): MaybePromise<Array<{ record_id: string; message_text: string; recorded_at: string }>>;

  // ── L0 Search ────────────────────────────────────────────

  searchL0Vector(queryEmbedding: Float32Array, topK?: number, queryText?: string, filter?: IsolationFilter): MaybePromise<L0SearchResult[]>;
  searchL0Fts(ftsQuery: string, limit?: number, filter?: IsolationFilter): MaybePromise<L0FtsResult[]>;
  searchL0Hybrid?(params: {
    query?: string;
    queryEmbedding?: Float32Array;
    sparseVector?: Array<[number, number]>;
    topK?: number;
    filter?: IsolationFilter;
  }): MaybePromise<L0SearchResult[]>;

  pullProfiles?(): Promise<ProfileRecord[]>;
  /**
   * 按 profile stable id 批量查询（轻量，仅查指定 id）。
   * 当 store 支持时，调用方应优先使用此接口而非 pullProfiles() 全量拉取。
   * 不支持的 store 返回 undefined → 调用方 fallback 到 pullProfiles()。
   */
  queryProfilesByIds?(ids: string[]): Promise<ProfileRecord[]>;
  /**
   * 按 scope / type / filename 前缀查询 profile 行（返回行，而非 count）。
   * 支持行视图文件系统的 `listObjects`，避免退化成全量 `pullProfiles()`。
   */
  queryProfiles?(filter?: ProfileFilter): Promise<ProfileRecord[]>;
  countProfiles?(filter?: ProfileFilter): Promise<number>;
  syncProfiles?(records: ProfileSyncRecord[]): Promise<void>;
  deleteProfiles?(recordIds: string[]): Promise<void>;

  // ── Re-index ─────────────────────────────────────────────

  reindexAll(
    embedFn: (text: string) => Promise<Float32Array>,
    onProgress?: (done: number, total: number, layer: "L1" | "L0") => void,
  ): Promise<{ l1Count: number; l0Count: number }>;

  // ── FTS (always sync — cached flag) ──────────────────────

  isFtsAvailable(): boolean;

  // ── v2 API: Paginated queries (optional — added for Gateway v2) ──

  /**
   * L0 paginated query for v2 API `/conversation/query`.
   * Returns rows matching the filter, paginated by limit/offset,
   * plus the total count of matching rows.
   */
  queryL0Paginated?(filter: L0PaginatedFilter): MaybePromise<L0PaginatedResult>;

  /**
   * List the L0 sessions in a scope, newest activity first. The backend groups
   * the rows by session id; it must not load all rows into memory.
   * Used by `/v3/conversation/sessions`.
   */
  listL0Sessions?(filter: L0SessionListFilter): MaybePromise<L0SessionListResult>;

  // ── Session history ──────────────────────────────────────
  // Only SQLite implements these; the routes answer 501 for another store.

  upsertMemoryGenerationSessions?(rows: MemoryGenerationSessionRow[]): MaybePromise<void>;
  /** Newest `last_ts` first. Never the session "default". */
  listSessionHistory?(filter: SessionHistoryListFilter): MaybePromise<SessionHistorySummary[]>;
  /** The L1 and L2 runs that read this session, oldest first. `session_count`: sessions that the run read. */
  querySessionHistoryRuns?(key: SessionKey): MaybePromise<Array<MemoryGenerationSessionRow & { session_count: number }>>;
  /** L0 record ids of the session in conversation order, oldest first. */
  querySessionMessageIds?(key: SessionKey): MaybePromise<string[]>;
  /** The first L3 run of the team and agent after the first L2 run of this session. */
  querySessionHistoryL3Run?(key: SessionKey): MaybePromise<MemoryGenerationSessionRow | null>;
  /** Time of the oldest run row of the team (epoch ms); null when it has none. */
  getSessionHistoryStartMs?(teamId: string): MaybePromise<number | null>;

  /**
   * L1 paginated query for v2 API `/atomic/query`.
   * Returns rows matching the filter, paginated by limit/offset,
   * plus the total count of matching rows.
   */
  queryL1Paginated?(filter: L1PaginatedFilter): MaybePromise<L1PaginatedResult>;

  /**
   * Delete all L0 messages belonging to a session.
   * Returns the actual number of rows deleted.
   * Used by v2 API `/conversation/delete` (session mode).
   */
  deleteL0BySession?(sessionId: string, filter?: IsolationFilter): MaybePromise<number>;

  /**
   * 清空某个 (team, agent) 下的全部记忆内容：L0 + L1 + L2/L3 profile 行，
   * 连同它们的向量 / FTS 附属数据。**不触碰** meta_* 资产表 —— 资产 ID、
   * 归属、绑定、ACL、可见性、名称全部保留。
   *
   * 用于 `/v3/chat-memory/clear`。幂等：已清空的 memory 再次调用返回全 0。
   * 实现必须校验 filter.teamId / filter.agentId 非空，否则抛错拒绝执行。
   */
  clearMemoryContent?(filter: MemoryContentClearFilter): MaybePromise<MemoryContentClearResult>;

  // ── Entity metadata (Team / User / Agent / Task) ───────────
  createTeam?(input: Omit<TeamEntity, "created_at" | "updated_at" | "status" | "user_ids" | "agent_ids" | "task_ids"> & { team_id?: string; status?: TeamStatus }): MaybePromise<TeamEntity>;
  getTeam?(teamId: string): MaybePromise<TeamEntity | null>;
  updateTeam?(teamId: string, patch: Partial<Pick<TeamEntity, "name" | "description" | "owner_user_id" | "user_ids" | "agent_ids" | "status">>): MaybePromise<TeamEntity | null>;
  deleteTeams?(teamIds: string[]): MaybePromise<BatchDeleteResult>;

  createUser?(input: Pick<UserEntity, "name"> & Partial<Pick<UserEntity, "job_description" | "status">> & { user_id?: string }): MaybePromise<UserEntity>;
  getUser?(userId: string): MaybePromise<UserEntity | null>;
  updateUser?(userId: string, patch: Partial<Pick<UserEntity, "name" | "job_description" | "status">>): MaybePromise<UserEntity | null>;
  deleteUsers?(userIds: string[]): MaybePromise<BatchDeleteResult>;

  createAgent?(input: Omit<AgentEntity, "created_at" | "updated_at" | "status" | "visibility"> & { agent_id?: string; status?: AgentStatus; visibility?: AgentVisibility }): MaybePromise<AgentEntity>;
  getAgent?(agentId: string): MaybePromise<AgentEntity | null>;
  updateAgent?(agentId: string, patch: Partial<Pick<AgentEntity, "name" | "description" | "prompt" | "owner_user_id" | "visibility" | "status">>): MaybePromise<AgentEntity | null>;
  deleteAgents?(agentIds: string[]): MaybePromise<BatchDeleteResult>;

  createTask?(input: Omit<TaskEntity, "created_at" | "updated_at" | "source_type" | "agent_ids" | "user_ids"> & { task_id?: string; source_type?: TaskSourceType; agent_ids?: string[]; user_ids?: string[] }): MaybePromise<TaskEntity>;
  getTask?(taskId: string): MaybePromise<TaskEntity | null>;
  updateTask?(taskId: string, patch: Partial<Pick<TaskEntity, "title" | "description" | "source_type" | "source_url" | "agent_ids" | "user_ids">>): MaybePromise<TaskEntity | null>;
  deleteTasks?(taskIds: string[]): MaybePromise<BatchDeleteResult>;

  // ── Knowledge entity (wiki / code-graph metadata) ───────────
  createKnowledge?(input: Omit<KnowledgeEntity, "created_at" | "updated_at">): MaybePromise<KnowledgeEntity>;
  getKnowledge?(knowledgeId: string): MaybePromise<KnowledgeEntity | null>;
  updateKnowledge?(knowledgeId: string, patch: Partial<Pick<KnowledgeEntity, "name" | "summary" | "service_url" | "repo_url" | "branch">>): MaybePromise<KnowledgeEntity | null>;
  deleteKnowledge?(knowledgeIds: string[], teamId?: string): MaybePromise<BatchDeleteResult>;
  listKnowledge?(input: { team_id: string; type?: KnowledgeType; knowledge_ids?: string[]; limit?: number; offset?: number }): MaybePromise<KnowledgeListResult>;

  // ── Memory Audit（修改审计；optional 让 store 可以选择不实现）──
  appendAudit?(entry: AuditEntry): MaybePromise<void>;
  queryAudit?(filter: AuditQueryFilter): MaybePromise<AuditEntry[]>;
}

// ============================
// IEmbeddingService — re-exported from embedding.ts for convenience
// ============================

/**
 * Re-export EmbeddingService as IEmbeddingService for backward compatibility.
 * The canonical definition lives in `./embedding.ts`. All concrete implementations
 * (LocalEmbeddingService, OpenAIEmbeddingService, NoopEmbeddingService) implement
 * the EmbeddingService interface from embedding.ts.
 */
export type { EmbeddingService as IEmbeddingService } from "./embedding.js";
