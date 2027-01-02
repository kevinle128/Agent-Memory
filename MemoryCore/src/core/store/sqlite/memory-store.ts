/**
 * VectorStore: SQLite-based vector storage using sqlite-vec extension.
 *
 * Manages two layers of vector-indexed data in a single SQLite database:
 *
 * **L1 (structured memories):**
 * 1. `l1_records` — relational metadata table (content, type, priority, scene, timestamps)
 * 2. `l1_vec` — vec0 virtual table for cosine similarity search
 *
 * **L0 (raw conversations):**
 * 3. `l0_conversations` — relational metadata table (session_key, role, message text, timestamps)
 * 4. `l0_vec` — vec0 virtual table for cosine similarity search on individual messages
 *
 * Dependencies: Node.js built-in `node:sqlite` (Node 22+) + `sqlite-vec` (from root workspace).
 *
 * Design:
 * - All operations are synchronous (DatabaseSync API).
 * - Writes use manual BEGIN/COMMIT transactions for atomicity (metadata + vector).
 * - vec0 virtual table does NOT support ON CONFLICT, so upsert = delete + insert.
 * - Thread-safe via WAL mode.
 */

import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, StatementSync, SQLInputValue } from "node:sqlite";
import type { MemoryRecord } from "../../record/l1-writer.js";
import type { EmbeddingProviderInfo } from "../embedding.js";
import type {
  IMemoryStore,
  StoreCapabilities,
  L0Record,
  L1SearchResult,
  L1FtsResult,
  L0SearchResult,
  L0FtsResult,
  L0QueryRow,
  L0WaitingSession,
  L1RecordRow,
  L1QueryFilter,
  L0CountFilter,
  L0PaginatedFilter,
  L0PaginatedResult,
  L0SessionListFilter,
  L0SessionListResult,
  SessionHistoryListFilter,
  SessionHistorySummary,
  SessionKey,
  L0SessionSummary,
  L1CountFilter,
  L1PaginatedFilter,
  L1PaginatedResult,
  IsolationFilter,
  TeamEntity,
  UserEntity,
  AgentEntity,
  TaskEntity,
  KnowledgeEntity,
  KnowledgeType,
  KnowledgeListResult,
  BatchDeleteResult,
  MemoryContentClearFilter,
  MemoryContentClearResult,
  AuditEntry,
  AuditQueryFilter,
} from "../types.js";
import type { SessionsWithoutSceneRun } from "../types.js";
import { DEFAULT_ISOLATION_ID, L0_SESSION_PREVIEW_CHARS, rowMatchesIsolation } from "../types.js";
import { buildIsolationWhere } from "../isolation.js";
import { SKILLS_DDL, SKILL_FTS_DDL } from "../../skill/skill-store-ddl.js";
import { ModelCallFile, MODEL_CALLS_FILE } from "../../report/model-call-store.js";
import type { Logger } from "../../types.js";
import type {
  MemoryPromptListFilter,
  MemoryPromptRecord,
  MemoryPromptSettingListFilter,
  MemoryPromptSettingLogFilter,
  MemoryPromptSettingLogRecord,
  MemoryPromptSettingRecord,
  MemoryPromptTargetType,
} from "../../memory-prompt/types.js";
import {
  buildMemoryGenerationRefId,
  type MemoryGenerationLayer,
  type MemoryGenerationRefRecord,
  type MemoryGenerationSessionRow,
} from "../../memory-generation-log/types.js";

import type {
  LlmCallListFilter,
  LlmCallRecord,
  ModelCallDeletion,
  ModelCallDeletionOptions,
  ModelCallMark,
  ModelCallOwner,
  ModelCallRecord,
  LlmCallStatsFilter,
  LlmCallStatsGroup,
} from "../../report/llm-call-types.js";

export type { L1RecordRow } from "../types.js";

// ============================
// Types
// ============================

export interface VectorSearchResult {
  record_id: string;
  content: string;
  type: string;
  priority: number;
  scene_name: string;
  /** Cosine similarity score (1.0 - cosine_distance) */
  score: number;
  timestamp_str: string;
  timestamp_start: string;
  timestamp_end: string;
  version: number;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Absent for FTS hits: the FTS tables do not carry project columns. */
  project_key?: string;
  project_hash?: string;
  user_id: string;
  agent_id: string;
  /** Raw metadata JSON string (e.g., contains activity_start_time / activity_end_time for episodic) */
  metadata_json: string;
}

/** L0 single-message vector search result. */
export interface L0VectorSearchResult {
  record_id: string;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Absent for FTS hits: the FTS tables do not carry project columns. */
  project_key?: string;
  project_hash?: string;
  /** Absent for FTS hits, same as project_key and project_hash. */
  project_name?: string;
  user_id: string;
  agent_id: string;
  role: string;
  message_text: string;
  /** Cosine similarity score (1.0 - cosine_distance) */
  score: number;
  recorded_at: string;
  /** Original message timestamp (epoch ms) */
  timestamp: number;
}

export interface L0RecordRow {
  record_id: string;
  session_key: string;
  session_id: string;
  role: string;
  message_text: string;
  recorded_at: string;
  timestamp: number;
}

const TAG = "[memory-tdai][sqlite]";

/** Persisted metadata about the embedding provider used to generate stored vectors. */
interface EmbeddingMeta {
  provider: string;
  model: string;
  dimensions: number;
}

/** Result of VectorStore.init() — indicates whether a re-embed is needed. */
export interface VectorStoreInitResult {
  /**
   * `true` if the embedding provider/model/dimensions changed since
   * the vectors were last written.  Callers should re-embed all texts
   * (via `reindexAll()`) after receiving this flag.
   */
  needsReindex: boolean;
  /** Human-readable reason (for logging). */
  reason?: string;
}

// Use createRequire to load the experimental node:sqlite module
const require = createRequire(import.meta.url);

function requireNodeSqlite(): typeof import("node:sqlite") {
  return require("node:sqlite") as typeof import("node:sqlite");
}

/** Parse a JSON string array column. A bad or empty value gives an empty list. */
function parseIdList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/** L1 row read with the shared column list: the JSON source id column becomes a list. */
function toL1RecordRow(raw: Record<string, unknown>): L1RecordRow {
  return { ...(raw as unknown as L1RecordRow), source_message_ids: parseIdList(raw.source_message_ids as string | null | undefined) };
}

// ============================
// FTS5 / keyword helpers
// ============================
//
// Canonical implementations moved to `../tokenize.ts` (store-layer shared, used
// by sqlite FTS5 / tcvdb sparse / mongo $search alike). Imported here for
// internal use and re-exported for backward compatibility with existing
// `import { ... } from "./memory-store.js"` call sites (incl. memory-store.test.ts).

import {
  buildFtsQuery,
  tokenizeForFts,
  bm25RankToScore,
  _resetJiebaForTest,
  _setJiebaForTest,
} from "../tokenize.js";

export { buildFtsQuery, tokenizeForFts, bm25RankToScore, _resetJiebaForTest, _setJiebaForTest };

/** FTS5 search result for L1 records. */
export interface FtsSearchResult {
  record_id: string;
  content: string;
  type: string;
  priority: number;
  scene_name: string;
  /** BM25-derived score (0–1, higher is better) */
  score: number;
  timestamp_str: string;
  timestamp_start: string;
  timestamp_end: string;
  version: number;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Read from l1_records: the FTS table does not carry project columns. Empty means no project. */
  project_key?: string;
  project_hash?: string;
  user_id: string;
  agent_id: string;
  metadata_json: string;
}

/** FTS5 search result for L0 records. */
export interface L0FtsSearchResult {
  record_id: string;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  /** Absent for FTS hits: the FTS tables do not carry project columns. */
  project_key?: string;
  project_hash?: string;
  user_id: string;
  agent_id: string;
  role: string;
  message_text: string;
  /** BM25-derived score (0–1, higher is better) */
  score: number;
  recorded_at: string;
  timestamp: number;
}

// ============================
// VectorStore class
// ============================

/**
 * The run rows of one session. Bind session, team, user, agent. The "+" signs
 * keep SQLite on the (team, session, time) index: the other index would read
 * every row of the user and agent.
 */
const SESSION_ROWS_WHERE = "session_id = ? AND team_id = ? AND +user_id = ? AND +agent_id = ?";

const SESSION_INDEX_COLUMNS = "log_id, session_id, team_id, user_id, agent_id, layer, status, time_ms, log_key";

/** The scope columns of the record of a search hit; a filtered search selects them. */
interface ScopeOfRecord {
  record_team_id?: string | null;
  record_user_id?: string | null;
  record_agent_id?: string | null;
  record_session_id?: string | null;
  record_task_id?: string | null;
  record_session_key?: string | null;
}

/** A hit whose record is gone has no scope, so a filter on any field rejects it. */
function recordMatchesIsolation(row: ScopeOfRecord, filter: IsolationFilter | undefined): boolean {
  return rowMatchesIsolation({
    team_id: row.record_team_id ?? undefined,
    user_id: row.record_user_id ?? undefined,
    agent_id: row.record_agent_id ?? undefined,
    session_id: row.record_session_id ?? undefined,
    task_id: row.record_task_id ?? undefined,
    session_key: row.record_session_key ?? undefined,
  }, filter);
}

/** The index from a session to its memory runs: one row for each user of a session id in a run. */
const sessionIndexTableDdl = (name: string) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    log_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    layer TEXT NOT NULL CHECK (layer IN ('l1','l2','l3')),
    status TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    log_key TEXT NOT NULL,
    PRIMARY KEY (log_id, session_id, user_id)
  );`;

const SESSION_INDEXES_DDL = `
  CREATE INDEX IF NOT EXISTS idx_memory_generation_sessions_session
    ON memory_generation_sessions(team_id, session_id, time_ms);
  CREATE INDEX IF NOT EXISTS idx_memory_generation_sessions_scope
    ON memory_generation_sessions(team_id, user_id, agent_id, layer, time_ms);`;

export class VectorStore implements IMemoryStore {
  private db: DatabaseSync;
  private readonly dimensions: number;
  private readonly logger?: Logger;

  /** @see IMemoryStore.supportsDeferredEmbedding */
  readonly supportsDeferredEmbedding = true;

  /**
   * When `true`, the store is in a degraded state (e.g. sqlite-vec failed to
   * load, or init() encountered an unrecoverable error).  All public methods
   * become safe no-ops so the plugin never blocks the main OpenClaw flow.
   */
  private degraded = false;

  /** Tracks whether close() has been called to prevent double-close errors. */
  private closed = false;

  /**
   * `true` when vec0 virtual tables (l1_vec / l0_vec) have been created and
   * their prepared statements are ready.  When `dimensions === 0` (i.e.
   * provider="none"), vec0 tables are deferred and this stays `false`.
   */
  private vecTablesReady = false;

  // Prepared statements — L1 (initialized in init())
  private stmtUpsertMeta!: StatementSync;
  private stmtDeleteVec?: StatementSync;   // optional — only set when vecTablesReady
  private stmtInsertVec?: StatementSync;   // optional — only set when vecTablesReady
  private stmtDeleteMeta!: StatementSync;
  private stmtGetMeta!: StatementSync;
  private stmtQueryByRecordId!: StatementSync;
  private stmtSearchVec?: StatementSync;   // optional — only set when vecTablesReady
  private stmtQueryBySessionId!: StatementSync;
  private stmtQueryBySessionIdSince!: StatementSync;
  private stmtQueryBySessionKey!: StatementSync;
  private stmtQueryBySessionKeySince!: StatementSync;
  private stmtQueryAll!: StatementSync;
  private stmtQueryAllSince!: StatementSync;

  // Prepared statements — L0 (initialized in init())
  private stmtL0UpsertMeta!: StatementSync;
  /** Plain insert for insertL0Batch. A duplicate record_id is a constraint error. */
  private stmtL0InsertMeta!: StatementSync;
  private stmtL0DeleteVec?: StatementSync;   // optional — only set when vecTablesReady
  private stmtL0InsertVec?: StatementSync;   // optional — only set when vecTablesReady
  private stmtL0DeleteMeta!: StatementSync;
  private stmtL0GetMeta!: StatementSync;
  private stmtL0SearchVec?: StatementSync;   // optional — only set when vecTablesReady
  /** L0 query for L1 runner: all messages for a session key */
  private stmtL0QueryAll!: StatementSync;
  /** L0 query for L1 runner: messages after a timestamp cursor */
  private stmtL0QueryAfter!: StatementSync;
  /** L1 cursor-based pagination for migration (by PK) */
  private stmtL1QueryMigrationCursor!: StatementSync;
  /** L0 cursor-based pagination for migration (by PK) */
  private stmtL0QueryMigrationCursor!: StatementSync;

  // FTS5 tables availability flag (created best-effort — may be false if fts5 is not compiled in)
  private ftsAvailable = false;

  // Prepared statements — FTS5 L1 (initialized in init())
  private stmtL1FtsInsert!: StatementSync;
  private stmtL1FtsInsertRowid!: StatementSync;
  private stmtL1FtsDelete!: StatementSync;
  private stmtL1FtsDeleteRowid!: StatementSync;
  private stmtL1FtsRecordAtRowid!: StatementSync;
  private stmtL1FtsSearch!: StatementSync;

  // Prepared statements — FTS5 L0 (initialized in init())
  private stmtL0FtsInsert!: StatementSync;
  private stmtL0FtsInsertRowid!: StatementSync;
  private stmtL0FtsDelete!: StatementSync;
  private stmtL0FtsDeleteRowid!: StatementSync;
  private stmtL0FtsRecordAtRowid!: StatementSync;
  private stmtL0FtsSearch!: StatementSync;
  // One statement for each form of the isolation clause, so a filtered search prepares only once.
  private readonly scopedFtsSearches = new Map<string, StatementSync>();

  /** O(1) primary-key lookup of the metadata rowid that FTS rows are aligned to. */
  private stmtL0ContentRowid!: StatementSync;
  private stmtL1ContentRowid!: StatementSync;

  /**
   * Create a VectorStore instance.
   *
   * Note: After construction, you MUST call `init()` to load the sqlite-vec
   * extension and create the schema.
   */
  constructor(dbPath: string, dimensions: number, logger?: Logger) {
    this.dimensions = dimensions;
    this.logger = logger;
    this.modelCalls = new ModelCallFile(dbPath === ":memory:" ? dbPath : path.join(path.dirname(dbPath), MODEL_CALLS_FILE), logger);

    // Ensure parent directory exists (for non-default instance paths)
    const dbDir = path.dirname(dbPath);
    if (!existsSync(dbDir)) {
      mkdirSync(dbDir, { recursive: true });
    }

    // Open database with extension support enabled
    const { DatabaseSync: DbSync } = requireNodeSqlite();
    this.db = new DbSync(dbPath, { allowExtension: true });

    // Set busy timeout so concurrent processes retry instead of failing with SQLITE_BUSY
    this.db.exec("PRAGMA busy_timeout = 5000");

    // Enable WAL mode for better concurrent read performance.
    // NORMAL after WAL skips the extra fsync on each commit and still survives
    // an application crash (a power loss can drop the last transaction).
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");

    // Cap page cache at 64 MB
    this.db.exec("PRAGMA cache_size = -65536");

    // Cap memory-mapped I/O at 128 MB to bound RSS growth
    this.db.exec("PRAGMA mmap_size = 134217728");

    // Auto-checkpoint WAL every 1000 pages (~4 MB) to keep WAL file compact
    this.db.exec("PRAGMA wal_autocheckpoint = 1000");
  }

  /**
   * Expose the underlying `DatabaseSync` handle for tightly-coupled co-tenants
   * that need to live in the SAME SQLite connection (skill_meta / skill_fts /
   * skill_vec live alongside l1_records — see SKILL_ENGINEERING_DESIGN §13.3).
   *
   * Intentional escape hatch: do NOT use this for unrelated stores. Sharing
   * the connection is what gives us one sqlite-vec load + one WAL session +
   * cross-table transactions; opening a second connection on `vectors.db`
   * would defeat all three.
   */
  getRawDb(): DatabaseSync {
    return this.db;
  }

  /** Embedding dimension this store was opened with (0 when provider="none"). */
  getEmbeddingDimensions(): number {
    return this.dimensions;
  }

  /**
   * Whether the store is in degraded mode (e.g. sqlite-vec failed to load).
   * When degraded, all write/search operations become safe no-ops.
   */
  isDegraded(): boolean {
    return this.degraded;
  }


  /**
   * Load sqlite-vec extension and initialize database schema.
   * Must be called once after construction.
   *
   * @param providerInfo  Current embedding provider info. When provided,
   *   the store compares it against the persisted metadata. If the provider,
   *   model, or dimensions changed, the vector tables are dropped and
   *   re-created with the new dimensions, and `needsReindex: true` is returned
   *   so the caller can schedule a full re-embed.
   */
  init(providerInfo?: EmbeddingProviderInfo): VectorStoreInitResult {
    // Load sqlite-vec extension only when vector tables are needed.
    // dimensions=0 is a supported metadata/FTS-only mode and must not degrade
    // just because sqlite-vec is unavailable in the local test/runtime build.
    if (this.dimensions > 0) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const sqliteVec = require("sqlite-vec");
        this.db.enableLoadExtension(true);
        sqliteVec.load(this.db);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger?.error(
          `${TAG} Failed to load sqlite-vec extension: ${message}. ` +
          `VectorStore entering degraded mode — all operations will be no-ops.`,
        );
        this.degraded = true;
        return { needsReindex: false, reason: `sqlite-vec load failed: ${message}` };
      }
    }

    // ── Schema creation & prepared statements ──────────────────────────────
    // Wrapped in try-catch: if anything fails during schema init (e.g. the DB
    // is corrupted, disk full, etc.), we degrade gracefully instead of crashing.
    try {
      return this.initSchema(providerInfo);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.error(
        `${TAG} Schema initialization failed: ${message}. ` +
        `VectorStore entering degraded mode.`,
      );
      this.degraded = true;
      return { needsReindex: false, reason: `schema init failed: ${message}` };
    }
  }

  /**
   * An earlier release keyed the session index by (log, session), so two users of
   * one session id had one row. SQLite cannot change a primary key, so the table is
   * rebuilt in one transaction. On a failure the old table stays, the store works as
   * before and the next start tries again. The earlier release can use the new table,
   * because its INSERT OR REPLACE names no key.
   */
  private migrateSessionIndexKey(): void {
    const count = (table: string) => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    let began = false;
    try {
      const userInKey = this.db.prepare(
        "SELECT 1 FROM pragma_table_info('memory_generation_sessions') WHERE name = 'user_id' AND pk > 0",
      ).get();
      if (userInKey) return;
      this.db.exec("BEGIN IMMEDIATE");
      began = true;
      this.db.exec("DROP TABLE IF EXISTS memory_generation_sessions_rebuild");
      this.db.exec(sessionIndexTableDdl("memory_generation_sessions_rebuild"));
      this.db.exec(
        `INSERT INTO memory_generation_sessions_rebuild (${SESSION_INDEX_COLUMNS})
         SELECT ${SESSION_INDEX_COLUMNS} FROM memory_generation_sessions`,
      );
      if (count("memory_generation_sessions_rebuild") !== count("memory_generation_sessions")) {
        throw new Error("the copy does not hold every row");
      }
      this.db.exec("DROP TABLE memory_generation_sessions");
      this.db.exec("ALTER TABLE memory_generation_sessions_rebuild RENAME TO memory_generation_sessions");
      this.db.exec(SESSION_INDEXES_DDL);
      this.db.exec("COMMIT");
    } catch (err) {
      // Never end a transaction of the caller. SQLite can end ours by itself on an error.
      if (began) try { this.db.exec("ROLLBACK"); } catch { /* ended already */ }
      this.logger?.warn(`${TAG} The session index keeps its old key: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Internal schema initialization — separated from init() so we can
   * catch errors at the top level and degrade gracefully.
   */
  private initSchema(providerInfo?: EmbeddingProviderInfo): VectorStoreInitResult {
    // Tracks which provider/model/dimensions were used to generate vectors.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS embedding_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    // Detect whether re-index is needed
    let needsReindex = false;
    let reindexReason: string | undefined;

    const savedMeta = this.readEmbeddingMeta();

    if (providerInfo) {
      if (savedMeta) {
        const providerChanged = savedMeta.provider !== providerInfo.provider;
        const modelChanged = savedMeta.model !== providerInfo.model;
        const dimsChanged = savedMeta.dimensions !== this.dimensions;

        if (providerChanged || modelChanged || dimsChanged) {
          const reasons: string[] = [];
          if (providerChanged) reasons.push(`provider: ${savedMeta.provider} → ${providerInfo.provider}`);
          if (modelChanged) reasons.push(`model: ${savedMeta.model} → ${providerInfo.model}`);
          if (dimsChanged) reasons.push(`dimensions: ${savedMeta.dimensions} → ${this.dimensions}`);
          reindexReason = reasons.join(", ");

          this.logger?.info(
            `${TAG} Embedding config changed (${reindexReason}). ` +
            `Dropping vector tables for rebuild...`,
          );

          // Drop and re-create vector tables with new dimensions
          this.dropVectorTables();
          needsReindex = true;
        }
      } else {
        // No saved meta — first run or legacy DB without meta table.
        // Two cases require dropping vector tables:
        // 1. Existing data created without meta tracking (legacy DB) — need re-embed
        // 2. vec0 tables exist with wrong dimensions (e.g. previously created with
        //    provider="none" placeholder 768D, now switching to a real provider
        //    with different dimensions) — must rebuild even if data tables are empty
        const l1Count = this.tableRowCount("l1_records");
        const l0Count = this.tableRowCount("l0_conversations");
        const existingVecDims = this.getVecTableDimensions();

        if (l1Count > 0 || l0Count > 0) {
          this.logger?.info(
            `${TAG} No embedding_meta found but existing data exists ` +
            `(L1=${l1Count}, L0=${l0Count}). Dropping vector tables for safety...`,
          );
          this.dropVectorTables();
          needsReindex = true;
          reindexReason = "legacy DB without embedding_meta — cannot verify vector compatibility";
        } else if (existingVecDims !== null && existingVecDims !== this.dimensions) {
          // vec0 tables exist (from a previous provider="none" placeholder or
          // different config) but with mismatched dimensions.  Drop them so they
          // get re-created with the correct dimensions below.
          this.logger?.info(
            `${TAG} vec0 table dimension mismatch (existing=${existingVecDims}, ` +
            `required=${this.dimensions}). Dropping vector tables for rebuild...`,
          );
          this.dropVectorTables();
          // No needsReindex — there's no data to re-embed
        }
      }
    }

    // ── L1 schema ──────────────────────────────────

    // Metadata table
    // NOTE: user_id / agent_id added for three-dim tenancy isolation
    //       (see docs/l0l3-tenant-isolation-design.md).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS l1_records (
        record_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        type TEXT DEFAULT '',
        priority INTEGER DEFAULT 50,
        scene_name TEXT DEFAULT '',
        session_key TEXT DEFAULT '',
        session_id TEXT DEFAULT 'default',
        team_id TEXT DEFAULT 'default',
        task_id TEXT DEFAULT '',
        project_key TEXT DEFAULT '',
        project_hash TEXT DEFAULT '',
        user_id TEXT NOT NULL DEFAULT 'default',
        agent_id TEXT NOT NULL DEFAULT 'default',
        version INTEGER NOT NULL DEFAULT 0,
        timestamp_str TEXT DEFAULT '',
        timestamp_start TEXT DEFAULT '',
        timestamp_end TEXT DEFAULT '',
        created_time TEXT DEFAULT '',
        updated_time TEXT DEFAULT '',
        metadata_json TEXT DEFAULT '{}',
        source_message_ids TEXT NOT NULL DEFAULT '[]'
      )
    `);

    // Online migration: pre-isolation DBs lack user_id/agent_id columns. ALTER ADD is
    // idempotent-safe: a try/catch around each statement is the SQLite-3 standard idiom.
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN team_id TEXT DEFAULT 'default'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN user_id TEXT NOT NULL DEFAULT 'default'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'default'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN task_id TEXT DEFAULT ''"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN project_key TEXT DEFAULT ''"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN project_hash TEXT DEFAULT ''"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN version INTEGER NOT NULL DEFAULT 0"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l1_records ADD COLUMN source_message_ids TEXT NOT NULL DEFAULT '[]'"); } catch { /* exists */ }

    // Indexes for common queries
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_type ON l1_records(type)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_session_key ON l1_records(session_key)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_session_id ON l1_records(session_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_scene ON l1_records(scene_name)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_ts_start ON l1_records(timestamp_start)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_ts_end ON l1_records(timestamp_end)");
    // Composite index: session_id exact match + updated_time range scan (for incremental L2 queries)
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_session_updated ON l1_records(session_id, updated_time)");
    // Composite index: session_key exact match + updated_time range scan (for pipeline cursor queries)
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_sessionkey_updated ON l1_records(session_key, updated_time)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_task_updated ON l1_records(task_id, updated_time)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_project_hash ON l1_records(project_hash)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_team_agent_updated ON l1_records(team_id, agent_id, updated_time)");
    // Isolation indexes (three-dim tenancy)
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_user_agent_session ON l1_records(user_id, agent_id, session_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_user_updated  ON l1_records(user_id, updated_time)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l1_agent_updated ON l1_records(agent_id, updated_time)");
    this.fillIsolationColumns("l1_records");

    // Vector virtual table (cosine distance) — only created when dimensions > 0.
    // When provider="none", dimensions=0 and vec0 tables are deferred until a
    // real embedding provider is configured.
    if (this.dimensions > 0) {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS l1_vec USING vec0(
          record_id TEXT PRIMARY KEY,
          embedding float[${this.dimensions}] distance_metric=cosine,
          updated_time TEXT DEFAULT ''
        )
      `);
    }

    // Prepare statements for reuse
    // NOTE: user_id / agent_id appended at the end of the column list so that
    // existing positional bindings in this file remain in the same relative
    // order; new bindings always come last. See upsertL1() for the call-site.
    this.stmtUpsertMeta = this.db.prepare(`
      INSERT INTO l1_records (
        record_id, content, type, priority, scene_name, session_key, session_id,
        team_id, task_id, version, timestamp_str, timestamp_start, timestamp_end,
        created_time, updated_time, metadata_json,
        user_id, agent_id, project_key, project_hash, source_message_ids
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(record_id) DO UPDATE SET
        content=excluded.content,
        type=excluded.type,
        priority=excluded.priority,
        scene_name=excluded.scene_name,
        team_id=excluded.team_id,
        task_id=excluded.task_id,
        version=excluded.version,
        timestamp_str=excluded.timestamp_str,
        timestamp_start=excluded.timestamp_start,
        timestamp_end=excluded.timestamp_end,
        updated_time=excluded.updated_time,
        metadata_json=excluded.metadata_json,
        user_id=excluded.user_id,
        agent_id=excluded.agent_id,
        project_key=excluded.project_key,
        project_hash=excluded.project_hash,
        source_message_ids=excluded.source_message_ids
    `);

    if (this.dimensions > 0) {
      this.stmtDeleteVec = this.db.prepare("DELETE FROM l1_vec WHERE record_id = ?");
      this.stmtInsertVec = this.db.prepare("INSERT INTO l1_vec (record_id, embedding, updated_time) VALUES (?, ?, ?)");
    }
    this.stmtDeleteMeta = this.db.prepare("DELETE FROM l1_records WHERE record_id = ?");
    this.stmtL1ContentRowid = this.db.prepare("SELECT rowid FROM l1_records WHERE record_id = ?");

    this.stmtGetMeta = this.db.prepare(`
      SELECT content, type, priority, scene_name, session_key, session_id, team_id, task_id, user_id, agent_id,
             project_key, project_hash,
             version, timestamp_str, timestamp_start, timestamp_end, metadata_json
      FROM l1_records WHERE record_id = ?
    `);

    if (this.dimensions > 0) {
      this.stmtSearchVec = this.db.prepare(`
        SELECT record_id, distance
        FROM l1_vec
        WHERE embedding MATCH ?
          AND k = ?
        ORDER BY distance
      `);
    }

    // ── L0 schema ──────────────────────────────────

    // L0 metadata table: stores individual messages for vector search.
    // NOTE: user_id / agent_id added for three-dim tenancy isolation
    //       (see docs/l0l3-tenant-isolation-design.md).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS l0_conversations (
        record_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        session_id TEXT DEFAULT 'default',
        team_id TEXT DEFAULT 'default',
        task_id TEXT DEFAULT '',
        project_key TEXT DEFAULT '',
        project_hash TEXT DEFAULT '',
        project_name TEXT DEFAULT '',
        user_id TEXT NOT NULL DEFAULT 'default',
        agent_id TEXT NOT NULL DEFAULT 'default',
        role TEXT NOT NULL DEFAULT '',
        message_text TEXT NOT NULL,
        recorded_at TEXT DEFAULT '',
        timestamp INTEGER DEFAULT 0
      )
    `);

    // Online migrations: each ADD COLUMN is wrapped in try/catch so re-running
    // init() on an already-migrated DB is a no-op.
    try {
      this.db.exec("ALTER TABLE l0_conversations ADD COLUMN timestamp INTEGER DEFAULT 0");
      this.logger?.debug?.(`${TAG} Migrated l0_conversations: added timestamp column`);
    } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l0_conversations ADD COLUMN team_id TEXT DEFAULT 'default'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l0_conversations ADD COLUMN user_id TEXT NOT NULL DEFAULT 'default'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l0_conversations ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'default'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l0_conversations ADD COLUMN task_id TEXT DEFAULT ''"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l0_conversations ADD COLUMN project_key TEXT DEFAULT ''"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l0_conversations ADD COLUMN project_hash TEXT DEFAULT ''"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE l0_conversations ADD COLUMN project_name TEXT DEFAULT ''"); } catch { /* exists */ }

    // Skill schema belongs to the same vectors.db. Initialize its base tables
    // with the SQLite store so a freshly installed in-process OpenClaw plugin
    // has a complete database even when SkillCore is not otherwise activated.
    // SkillCore may call the same idempotent DDL later and initialize skill_vec.
    try {
      this.db.exec(SKILLS_DDL);
      this.db.exec(SKILL_FTS_DDL);
    } catch (err) {
      this.logger?.warn(
        `${TAG} Skill base schema init failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Indexes for L0 queries
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_session ON l0_conversations(session_key)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_session_id ON l0_conversations(session_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_task ON l0_conversations(task_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_project_hash ON l0_conversations(project_hash)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_team_agent ON l0_conversations(team_id, agent_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_recorded ON l0_conversations(recorded_at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_timestamp ON l0_conversations(timestamp)");
    // Isolation indexes (three-dim tenancy)
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_user_agent_session ON l0_conversations(user_id, agent_id, session_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_user_recorded  ON l0_conversations(user_id, recorded_at)");
    // Without statistics SQLite takes this index for session lists and reads all messages of a person for each session.
    this.db.exec("DROP INDEX IF EXISTS idx_l0_user_timestamp");
    // The partial index requires +timestamp so SQLite cannot use it for session lists.
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_session_question ON l0_conversations(user_id, +timestamp) WHERE +timestamp IS NOT NULL");
    // The + in the condition keeps SQLite from using this index for a read that does not repeat it.
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_session_list ON l0_conversations(team_id, user_id, agent_id, session_id, timestamp, role, project_hash) WHERE +team_id IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_l0_agent_recorded ON l0_conversations(agent_id, recorded_at)");
    this.fillIsolationColumns("l0_conversations");

    // L0 vector virtual table (cosine distance, same dimensions as L1) — deferred when dimensions=0
    if (this.dimensions > 0) {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS l0_vec USING vec0(
          record_id TEXT PRIMARY KEY,
          embedding float[${this.dimensions}] distance_metric=cosine,
          recorded_at TEXT DEFAULT ''
        )
      `);
    }

    // L0 prepared statements
    // user_id / agent_id appended at the end of the bind list (see upsertL0()).
    this.stmtL0UpsertMeta = this.db.prepare(`
      INSERT INTO l0_conversations (
        record_id, session_key, session_id, team_id, task_id, role, message_text, recorded_at, timestamp,
        user_id, agent_id, project_key, project_hash, project_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(record_id) DO UPDATE SET
        message_text=excluded.message_text,
        recorded_at=excluded.recorded_at,
        timestamp=excluded.timestamp,
        team_id=excluded.team_id,
        task_id=excluded.task_id,
        user_id=excluded.user_id,
        agent_id=excluded.agent_id,
        project_key=excluded.project_key,
        project_hash=excluded.project_hash,
        project_name=excluded.project_name
    `);
    this.stmtL0InsertMeta = this.db.prepare(`
      INSERT INTO l0_conversations (
        record_id, session_key, session_id, team_id, task_id, role, message_text, recorded_at, timestamp,
        user_id, agent_id, project_key, project_hash, project_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    if (this.dimensions > 0) {
      this.stmtL0DeleteVec = this.db.prepare("DELETE FROM l0_vec WHERE record_id = ?");
      this.stmtL0InsertVec = this.db.prepare("INSERT INTO l0_vec (record_id, embedding, recorded_at) VALUES (?, ?, ?)");
    }
    this.stmtL0DeleteMeta = this.db.prepare("DELETE FROM l0_conversations WHERE record_id = ?");
    this.stmtL0ContentRowid = this.db.prepare("SELECT rowid FROM l0_conversations WHERE record_id = ?");

    this.stmtL0GetMeta = this.db.prepare(`
      SELECT session_key, session_id, team_id, task_id, project_key, project_hash, project_name, user_id, agent_id, role, message_text, recorded_at, timestamp
      FROM l0_conversations WHERE record_id = ?
    `);

    if (this.dimensions > 0) {
      this.stmtL0SearchVec = this.db.prepare(`
        SELECT record_id, distance
        FROM l0_vec
        WHERE embedding MATCH ?
          AND k = ?
        ORDER BY distance
      `);
    }

    // L0 query statements for L1 runner (oldest-first + LIMIT to bound memory).
    //
    // Why ASC: the L1 runner advances `last_l1_cursor` to max(recorded_at) of
    // the batch it just consumed. If we returned newest-first under a backlog,
    // the cursor would jump to the latest record and silently skip the older
    // ones. Returning the oldest `LIMIT` rows above the cursor is the only way
    // to guarantee progress without data loss when there is a backlog.
    //
    // Sort/filter by recorded_at (write time) instead of timestamp (conversation
    // time) because L1 cursor uses recorded_at semantics. ISO 8601 string
    // comparison preserves time order.
    this.stmtL0QueryAll = this.db.prepare(`
      SELECT record_id, session_key, session_id, team_id, task_id, project_key, project_hash, project_name, user_id, agent_id, role, message_text, recorded_at, timestamp
      FROM l0_conversations
      WHERE session_key = ?
      ORDER BY recorded_at ASC
      LIMIT ?
    `);

    this.stmtL0QueryAfter = this.db.prepare(`
      SELECT record_id, session_key, session_id, team_id, task_id, project_key, project_hash, project_name, user_id, agent_id, role, message_text, recorded_at, timestamp
      FROM l0_conversations
      WHERE session_key = ? AND recorded_at > ?
      ORDER BY recorded_at ASC
      LIMIT ?
    `);

    this.stmtL0QueryMigrationCursor = this.db.prepare(`
      SELECT record_id, session_key, session_id, role, message_text, recorded_at, timestamp
      FROM l0_conversations
      WHERE record_id > ?
      ORDER BY record_id ASC
      LIMIT ?
    `);

    // ── Entity metadata tables (Team / User / Agent / Task) ───────────────
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entity_teams (
        team_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        owner_user_id TEXT NOT NULL,
        user_ids_json TEXT NOT NULL DEFAULT '[]',
        agent_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entity_users (
        user_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        job_description TEXT DEFAULT '',
        team_ids_json TEXT NOT NULL DEFAULT '[]',
        task_ids_json TEXT NOT NULL DEFAULT '[]',
        owned_agent_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entity_agents (
        agent_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        prompt TEXT DEFAULT '',
        owner_user_id TEXT DEFAULT '',
        visibility TEXT NOT NULL DEFAULT 'team',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entity_tasks (
        task_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        creator_user_id TEXT NOT NULL,
        title TEXT DEFAULT '',
        description TEXT DEFAULT '',
        source_type TEXT NOT NULL DEFAULT 'manual',
        source_url TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        auto_assign_floating_assets INTEGER NOT NULL DEFAULT 0,
        risk_level TEXT NOT NULL DEFAULT 'low',
        agent_ids_json TEXT NOT NULL DEFAULT '[]',
        user_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entity_knowledge (
        knowledge_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        service_url TEXT NOT NULL,
        name TEXT NOT NULL,
        summary TEXT,
        team_id TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT '',
        user_id TEXT,
        repo_url TEXT,
        branch TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    // 在线迁移：老库补 agent_id 列（预留 binding 维度，绑定权威在 meta_assets）
    try { this.db.exec("ALTER TABLE entity_knowledge ADD COLUMN agent_id TEXT NOT NULL DEFAULT ''"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE entity_teams ADD COLUMN user_ids_json TEXT NOT NULL DEFAULT '[]'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE entity_teams ADD COLUMN agent_ids_json TEXT NOT NULL DEFAULT '[]'"); } catch { /* exists */ }
    try { this.db.exec("ALTER TABLE entity_tasks ADD COLUMN user_ids_json TEXT NOT NULL DEFAULT '[]'"); } catch { /* exists */ }
    this.db.exec("DROP INDEX IF EXISTS idx_entity_teams_name");
    this.db.exec("DROP INDEX IF EXISTS idx_entity_agents_team_name");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_entity_teams_name ON entity_teams(name)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_entity_users_status ON entity_users(status)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_entity_agents_team_name ON entity_agents(team_id, name)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_entity_agents_team_status ON entity_agents(team_id, status)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_entity_tasks_team_status ON entity_tasks(team_id, status)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_entity_knowledge_team ON entity_knowledge(team_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_entity_knowledge_team_type ON entity_knowledge(team_id, type)");

    // ── Memory Audit (修改审计) ──
    // 设计要点（per user 决策）：
    //   - 原始 L0/L1/L2/L3 表完全不动，本表只追加事件
    //   - 不存历史 content / 旧值，只记"什么时间、由谁、改了哪条"
    //   - team/agent/user/task 来自外部请求 IdFields（不是 record 原值）
    //   - L0 不参与（不可变流水）；L1/L2/L3 update + delete 各记一条
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_audit (
        audit_id      TEXT PRIMARY KEY,
        record_id     TEXT NOT NULL,
        layer         TEXT NOT NULL CHECK (layer IN ('L1','L2','L3')),
        action        TEXT NOT NULL CHECK (action IN ('update','delete')),
        team_id       TEXT,
        agent_id      TEXT,
        user_id       TEXT,
        task_id       TEXT,
        version       INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        request_id    TEXT
      )
    `);
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_memory_audit_record    ON memory_audit(record_id, updated_at_ms)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_memory_audit_isolation ON memory_audit(team_id, agent_id, user_id, task_id)");

    // ── Custom Memory Prompt ──
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_prompts (
        memory_prompt_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        layer TEXT NOT NULL CHECK (layer IN ('l1','l2','l3')),
        prompt TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','deleting')),
        created_by TEXT,
        updated_by TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_prompts_layer_updated
        ON memory_prompts(layer, updated_at_ms);
      CREATE INDEX IF NOT EXISTS idx_memory_prompts_status
        ON memory_prompts(status);

      CREATE TABLE IF NOT EXISTS memory_prompt_settings (
        setting_id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL CHECK (target_type IN ('instance','team','agent')),
        team_id TEXT,
        agent_id TEXT,
        layer TEXT NOT NULL CHECK (layer IN ('l1','l2','l3')),
        memory_prompt_id TEXT NOT NULL,
        updated_by TEXT,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_prompt_settings_prompt
        ON memory_prompt_settings(memory_prompt_id);
      CREATE INDEX IF NOT EXISTS idx_memory_prompt_settings_target
        ON memory_prompt_settings(team_id, agent_id, layer);

      CREATE TABLE IF NOT EXISTS memory_prompt_setting_logs (
        setting_log_id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL CHECK (target_type IN ('instance','team','agent')),
        team_id TEXT,
        agent_id TEXT,
        layer TEXT NOT NULL CHECK (layer IN ('l1','l2','l3')),
        action TEXT NOT NULL CHECK (action IN ('apply','replace','clear')),
        reason TEXT NOT NULL CHECK (reason IN ('explicit','prompt_deleted')),
        before_memory_prompt_id TEXT,
        after_memory_prompt_id TEXT,
        operator_id TEXT,
        operated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_prompt_logs_prompt_before
        ON memory_prompt_setting_logs(before_memory_prompt_id, operated_at_ms);
      CREATE INDEX IF NOT EXISTS idx_memory_prompt_logs_prompt_after
        ON memory_prompt_setting_logs(after_memory_prompt_id, operated_at_ms);
      CREATE INDEX IF NOT EXISTS idx_memory_prompt_logs_target
        ON memory_prompt_setting_logs(team_id, agent_id, operated_at_ms);

      CREATE TABLE IF NOT EXISTS memory_generation_refs (
        generation_ref_id TEXT PRIMARY KEY,
        layer TEXT NOT NULL CHECK (layer IN ('l1','l2','l3')),
        memory_id TEXT NOT NULL,
        generation_id TEXT NOT NULL,
        generation_log_id TEXT NOT NULL,
        generation_log_key TEXT NOT NULL,
        memory_prompt_id TEXT NOT NULL,
        memory_prompt_version INTEGER NOT NULL,
        memory_prompt_source TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_generation_refs_memory
        ON memory_generation_refs(layer, memory_id);

      ${sessionIndexTableDdl("memory_generation_sessions")}
      ${SESSION_INDEXES_DDL}
      CREATE TABLE IF NOT EXISTS llm_calls (
        id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        stage TEXT NOT NULL DEFAULT '',
        trace_name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        team_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        project_hash TEXT NOT NULL DEFAULT '',
        generation_id TEXT NOT NULL DEFAULT '',
        outcome TEXT NOT NULL CHECK (outcome IN ('ok','error')),
        timeout_ms INTEGER NOT NULL DEFAULT 0,
        prompt_chars INTEGER NOT NULL DEFAULT 0,
        error_kind TEXT NOT NULL DEFAULT '',
        error_class TEXT NOT NULL DEFAULT '',
        http_status INTEGER NOT NULL DEFAULT 0,
        provider_error_type TEXT NOT NULL DEFAULT '',
        provider_error_code TEXT NOT NULL DEFAULT '',
        retry_after_ms INTEGER NOT NULL DEFAULT 0,
        sdk_attempts INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NOT NULL DEFAULT '',
        response_excerpt TEXT NOT NULL DEFAULT '',
        verdict TEXT NOT NULL DEFAULT '',
        reply TEXT NOT NULL DEFAULT '',
        reply_truncated INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_llm_calls_time ON llm_calls(instance_id, created_at_ms);
      CREATE INDEX IF NOT EXISTS idx_llm_calls_scope ON llm_calls(team_id, agent_id, created_at_ms);
      CREATE INDEX IF NOT EXISTS idx_llm_calls_stage ON llm_calls(stage, created_at_ms);
      CREATE INDEX IF NOT EXISTS idx_llm_calls_generation ON llm_calls(generation_id);
    `);
    this.migrateSessionIndexKey();
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_memory_audit_time      ON memory_audit(updated_at_ms)");

    // ── FTS5 tables (best-effort — gracefully degrade if fts5 is not compiled in) ──
    // Schema v2: `content` column stores jieba-segmented text (for indexing),
    // `content_original` (UNINDEXED) stores the raw text (for display).
    // If old v1 tables exist (no content_original column), drop + recreate.
    try {
      // ── Migrate old FTS5 tables (v1 → v2) ──
      // v1 tables stored raw text in the `content` column. v2 stores segmented
      // text in `content` and raw text in `content_original` / `message_text_original`.
      // FTS5 virtual tables don't support ALTER TABLE ADD COLUMN, so we must
      // drop and recreate. The data will be repopulated by `rebuildFtsIndex()`.
      const needsFtsRebuild = this.migrateFtsTablesIfNeeded();

      // L1 FTS5 virtual table (v2 schema + isolation columns).
      // user_id / agent_id added as UNINDEXED so they're carried alongside
      // every FTS hit without affecting BM25 ranking.
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS l1_fts USING fts5(
          content,
          content_original UNINDEXED,
          record_id UNINDEXED,
          type UNINDEXED,
          priority UNINDEXED,
          scene_name UNINDEXED,
          session_key UNINDEXED,
          session_id UNINDEXED,
          team_id UNINDEXED,
          task_id UNINDEXED,
          user_id UNINDEXED,
          agent_id UNINDEXED,
          version UNINDEXED,
          timestamp_str UNINDEXED,
          timestamp_start UNINDEXED,
          timestamp_end UNINDEXED,
          metadata_json UNINDEXED
        )
      `);

      // L0 FTS5 virtual table (v2 schema + isolation columns).
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS l0_fts USING fts5(
          message_text,
          message_text_original UNINDEXED,
          record_id UNINDEXED,
          session_key UNINDEXED,
          session_id UNINDEXED,
          team_id UNINDEXED,
          task_id UNINDEXED,
          user_id UNINDEXED,
          agent_id UNINDEXED,
          role UNINDEXED,
          recorded_at UNINDEXED,
          timestamp UNINDEXED
        )
      `);

      // L1 FTS prepared statements
      this.stmtL1FtsInsert = this.db.prepare(`
        INSERT INTO l1_fts (content, content_original, record_id, type, priority, scene_name,
          session_key, session_id, team_id, task_id, user_id, agent_id, version,
          timestamp_str, timestamp_start, timestamp_end, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.stmtL1FtsInsertRowid = this.db.prepare(`
        INSERT INTO l1_fts (rowid, content, content_original, record_id, type, priority, scene_name,
          session_key, session_id, team_id, task_id, user_id, agent_id, version,
          timestamp_str, timestamp_start, timestamp_end, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      this.stmtL1FtsDelete = this.db.prepare("DELETE FROM l1_fts WHERE record_id = ?");
      this.stmtL1FtsDeleteRowid = this.db.prepare("DELETE FROM l1_fts WHERE rowid = ?");
      this.stmtL1FtsRecordAtRowid = this.db.prepare("SELECT record_id FROM l1_fts WHERE rowid = ?");

      // The FTS table has no project columns. The LEFT JOIN reads them from
      // l1_records, so a caller can scope hits by project. A hit without a
      // record row keeps an empty project.
      this.stmtL1FtsSearch = this.db.prepare(`
        SELECT l1_fts.record_id AS record_id, l1_fts.content_original AS content,
               l1_fts.type AS type, l1_fts.priority AS priority, l1_fts.scene_name AS scene_name,
               l1_fts.session_key AS session_key, l1_fts.session_id AS session_id,
               l1_fts.team_id AS team_id, l1_fts.task_id AS task_id,
               l1_fts.user_id AS user_id, l1_fts.agent_id AS agent_id, l1_fts.version AS version,
               l1_fts.timestamp_str AS timestamp_str, l1_fts.timestamp_start AS timestamp_start,
               l1_fts.timestamp_end AS timestamp_end,
               l1_fts.metadata_json AS metadata_json,
               COALESCE(r.project_key, '') AS project_key,
               COALESCE(r.project_hash, '') AS project_hash,
               bm25(l1_fts) AS rank
        FROM l1_fts
        LEFT JOIN l1_records r ON r.record_id = l1_fts.record_id
        WHERE l1_fts MATCH ?
        ORDER BY rank ASC
        LIMIT ?
      `);

      // L0 FTS prepared statements
      this.stmtL0FtsInsert = this.db.prepare(`
        INSERT INTO l0_fts (message_text, message_text_original, record_id,
          session_key, session_id, team_id, task_id, user_id, agent_id, role, recorded_at, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.stmtL0FtsInsertRowid = this.db.prepare(`
        INSERT INTO l0_fts (rowid, message_text, message_text_original, record_id,
          session_key, session_id, team_id, task_id, user_id, agent_id, role, recorded_at, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      this.stmtL0FtsDelete = this.db.prepare("DELETE FROM l0_fts WHERE record_id = ?");
      this.stmtL0FtsDeleteRowid = this.db.prepare("DELETE FROM l0_fts WHERE rowid = ?");
      this.stmtL0FtsRecordAtRowid = this.db.prepare("SELECT record_id FROM l0_fts WHERE rowid = ?");

      this.stmtL0FtsSearch = this.db.prepare(`
        SELECT l0_fts.record_id AS record_id, l0_fts.message_text_original AS message_text,
               l0_fts.session_key AS session_key, l0_fts.session_id AS session_id,
               l0_fts.team_id AS team_id, l0_fts.task_id AS task_id,
               l0_fts.user_id AS user_id, l0_fts.agent_id AS agent_id,
               l0_fts.role AS role, l0_fts.recorded_at AS recorded_at, l0_fts.timestamp AS timestamp,
               bm25(l0_fts) AS rank
        FROM l0_fts
        WHERE l0_fts MATCH ?
        ORDER BY rank ASC
        LIMIT ?
      `);

      this.ftsAvailable = true;
      this.logger?.debug?.(`${TAG} FTS5 tables initialized (l1_fts, l0_fts) [schema v2 — jieba segmented]`);

      // Rebuild FTS index if migrated from v1 or tables were freshly created
      if (needsFtsRebuild) {
        this.rebuildFtsIndex();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.ftsAvailable = false;
      this.logger?.warn(
        `${TAG} FTS5 tables NOT available (fts5 may not be compiled in): ${message}. ` +
        `FTS-based keyword search will be unavailable; recall will use in-memory scoring if needed.`,
      );
    }

    // Save current embedding meta (write after schema is ready)
    if (providerInfo) {
      this.writeEmbeddingMeta({
        provider: providerInfo.provider,
        model: providerInfo.model,
        dimensions: this.dimensions,
      });
    }

    // Mark vec0 tables as ready only when they were actually created
    this.vecTablesReady = this.dimensions > 0;
    // L1 query statements (for l1-reader)
    // user_id / agent_id surfaced in every L1 read so callers (router /
    // candidate-pool / l1-reader) can enforce isolation downstream.
    const l1QueryCols = `record_id, content, type, priority, scene_name, session_key, session_id,
      team_id, task_id, project_key, project_hash, user_id, agent_id, version,
      timestamp_str, timestamp_start, timestamp_end,
      created_time, updated_time, metadata_json, source_message_ids`;

    this.stmtQueryByRecordId = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records WHERE record_id = ?
    `);

    this.stmtQueryBySessionId = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records
      WHERE session_id = ?
      ORDER BY updated_time ASC
    `);

    this.stmtQueryBySessionIdSince = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records
      WHERE session_id = ? AND updated_time > ?
      ORDER BY updated_time ASC
    `);

    this.stmtQueryBySessionKey = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records
      WHERE session_key = ?
      ORDER BY updated_time ASC
    `);

    this.stmtQueryBySessionKeySince = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records
      WHERE session_key = ? AND updated_time > ?
      ORDER BY updated_time ASC
    `);

    this.stmtQueryAll = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records
      ORDER BY updated_time ASC
    `);

    this.stmtQueryAllSince = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records
      WHERE updated_time > ?
      ORDER BY updated_time ASC
    `);

    this.stmtL1QueryMigrationCursor = this.db.prepare(`
      SELECT ${l1QueryCols} FROM l1_records
      WHERE record_id > ?
      ORDER BY record_id ASC
      LIMIT ?
    `);

    this.logger?.debug?.(`${TAG} Initialized (dimensions=${this.dimensions})`);

    return { needsReindex, reason: reindexReason };
  }

  // ── Embedding meta helpers ──────────────────────────────

  private readEmbeddingMeta(): EmbeddingMeta | null {
    try {
      const row = this.db
        .prepare("SELECT value FROM embedding_meta WHERE key = ?")
        .get("embedding_provider_info") as { value: string } | undefined;
      if (!row) return null;
      return JSON.parse(row.value) as EmbeddingMeta;
    } catch {
      return null;
    }
  }

  private writeEmbeddingMeta(meta: EmbeddingMeta): void {
    this.db.prepare(
      "INSERT INTO embedding_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run("embedding_provider_info", JSON.stringify(meta));
  }

  /** Allowed table names for row counting (whitelist to prevent SQL injection). */
  private static readonly COUNTABLE_TABLES = new Set(["l1_records", "l0_conversations"]);

  /**
   * Extra rows to retrieve from vec0 KNN search to compensate for legacy
   * zero-vector placeholders that may still linger from older data.
   */
  private static readonly ZERO_VEC_BUFFER = 10;

  /** Default result limit for FTS5 keyword searches. */
  private static readonly FTS_DEFAULT_LIMIT = 20;

  /**
   * Gives rows with an empty isolation column the default id. Runs after the indexes of the table are made: each row is
   * found through one, so a start does not read the whole table.
   */
  private fillIsolationColumns(table: "l1_records" | "l0_conversations"): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[];
    for (const column of ["team_id", "user_id", "agent_id", "session_id"]) {
      const fill = (empty: string) =>
        this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} ${empty})`).run(DEFAULT_ISOLATION_ID);
      fill("= ''");
      // A column that was added to an old file can take NULL; a NOT NULL column cannot hold one.
      if (!columns.some((c) => c.name === column && c.notnull)) fill("IS NULL");
    }
  }

  private tableRowCount(table: string): number {
    if (!VectorStore.COUNTABLE_TABLES.has(table)) {
      this.logger?.warn(`${TAG} tableRowCount: rejected unknown table name "${table}"`);
      return 0;
    }
    try {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table}`)
        .get() as { cnt: number } | undefined;
      return row?.cnt ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * Detect the embedding dimension of an existing vec0 table by inspecting
   * the DDL stored in sqlite_master.  Returns `null` if the table doesn't
   * exist or the dimension cannot be determined.
   *
   * The vec0 DDL looks like:
   *   CREATE VIRTUAL TABLE l1_vec USING vec0(... embedding float[768] ...)
   * We parse the number inside `float[N]`.
   */
  private getVecTableDimensions(): number | null {
    try {
      const row = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
        .get("l1_vec") as { sql: string } | undefined;
      if (!row?.sql) return null;
      const match = row.sql.match(/float\[(\d+)\]/);
      return match ? Number(match[1]) : null;
    } catch {
      return null;
    }
  }

  /**
   * Drop both L1 and L0 vector virtual tables.
   * Metadata tables (l1_records, l0_conversations) are preserved — only
   * the vec0 tables need to be rebuilt with the new dimensions.
   */
  private dropVectorTables(): void {
    this.db.exec("DROP TABLE IF EXISTS l1_vec");
    this.db.exec("DROP TABLE IF EXISTS l0_vec");
    this.logger?.info(`${TAG} Dropped vector tables (l1_vec, l0_vec)`);
  }

  /** Primary-key lookup. `ON CONFLICT(record_id) DO UPDATE` keeps this rowid. */
  private contentRowid(layer: "l0" | "l1", recordId: string): number | undefined {
    const stmt = layer === "l0" ? this.stmtL0ContentRowid : this.stmtL1ContentRowid;
    const row = stmt.get(recordId) as { rowid: number | bigint } | undefined;
    if (!row) return undefined;
    return typeof row.rowid === "bigint" ? Number(row.rowid) : row.rowid;
  }

  private asRowid(rowid: number | bigint): number {
    return typeof rowid === "bigint" ? Number(rowid) : rowid;
  }

  private isFtsRowidConstraint(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    return /constraint failed/i.test(message);
  }

  /**
   * Delete the FTS document for `recordId`.
   *
   * Fast path: the metadata rowid `R` is an FTS5 integer rowid lookup, used
   * only when that row's `record_id` is `recordId`. A missing row, or a row
   * that belongs to a different id (legacy rowids that drifted), falls back
   * to `DELETE WHERE record_id = ?` and does not remove the unrelated occupant.
   */
  private deleteFtsForRecord(layer: "l0" | "l1", rowid: number | bigint | undefined, recordId: string): void {
    const byRowid = layer === "l0" ? this.stmtL0FtsRecordAtRowid : this.stmtL1FtsRecordAtRowid;
    const delRowid = layer === "l0" ? this.stmtL0FtsDeleteRowid : this.stmtL1FtsDeleteRowid;
    const delId = layer === "l0" ? this.stmtL0FtsDelete : this.stmtL1FtsDelete;
    if (rowid !== undefined) {
      const normalized = this.asRowid(rowid);
      const occupant = byRowid.get(normalized) as { record_id: string } | undefined;
      if (occupant && occupant.record_id === recordId) {
        delRowid.run(normalized);
        return;
      }
    }
    delId.run(recordId);
  }

  /**
   * Insert an FTS row at the metadata rowid. If another record already owns
   * that rowid, keep it and index this record under an automatic rowid.
   */
  private insertFtsAligned(layer: "l0" | "l1", rowid: number, params: SQLInputValue[]): void {
    const withRowid = layer === "l0" ? this.stmtL0FtsInsertRowid : this.stmtL1FtsInsertRowid;
    const auto = layer === "l0" ? this.stmtL0FtsInsert : this.stmtL1FtsInsert;
    try {
      withRowid.run(rowid, ...params);
    } catch (err) {
      if (!this.isFtsRowidConstraint(err)) throw err;
      auto.run(...params);
    }
  }

  /**
   * Write or update a memory record (metadata + vector).
   * Uses a manual transaction for atomicity.
   *
   * If `embedding` is `undefined` or a zero vector (all elements are 0), only
   * the metadata row is written — the vec0 table is left untouched.  This
   * allows callers without an EmbeddingService to still persist metadata + FTS
   * without constructing a throwaway zero-vector, and prevents placeholder
   * zero vectors (from embedding-service failures) from polluting KNN search
   * results with null / NaN distances.
   *
   * **Fault-tolerant**: catches all errors internally so that a vector store
   * failure never propagates to the caller / main OpenClaw flow.
   * Returns `true` on success, `false` on failure (logged as warning).
   */
  upsertL1(record: MemoryRecord, embedding: Float32Array | undefined): boolean {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [L1-upsert] SKIPPED (degraded mode) id=${record.id}`);
      return false;
    }
    try {
      const { id: recordId, timestamps } = record;
      const tsStr = timestamps[0] ?? "";
      const tsStart =
        timestamps.length > 0
          ? timestamps.reduce((a, b) => (a < b ? a : b))
          : tsStr;
      const tsEnd =
        timestamps.length > 0
          ? timestamps.reduce((a, b) => (a > b ? a : b))
          : tsStr;

      const skipVec = !embedding || embedding.every(v => v === 0) || !this.vecTablesReady;

      this.logger?.debug?.(
        `${TAG} [L1-upsert] START id=${recordId}, type=${record.type}, ` +
        `content="${record.content.slice(0, 60)}..."` +
        (embedding
          ? `, embeddingDims=${embedding.length}, ` +
            `embeddingNorm=${Math.sqrt(Array.from(embedding).reduce((s, v) => s + v * v, 0)).toFixed(4)}` +
            `${skipVec ? " (ZERO VECTOR or vec tables not ready — vec write will be skipped)" : ""}`
          : " (no embedding — metadata-only write)"),
      );

      this.db.exec("BEGIN IMMEDIATE");
      try {
        // Captured before the upsert so a brand-new row skips the FTS delete.
        // ON CONFLICT DO UPDATE keeps this rowid.
        const existingL1Rowid = this.contentRowid("l1", recordId);
        // Upsert metadata (INSERT OR UPDATE).
        // user_id / agent_id appended at the end to match the prepared statement
        // column order added by the isolation migration. We tolerate undefined
        // for legacy callers (e.g. older tests or pre-isolation seed scripts):
        // empty string preserves the historic "no-isolation" semantics until the
        // migration backfills.
        this.stmtUpsertMeta.run(
          recordId,
          record.content,
          record.type,
          record.priority,
          record.scene_name,
          record.sessionKey,
          record.sessionId || DEFAULT_ISOLATION_ID,
          (record as MemoryRecord & { teamId?: string }).teamId || DEFAULT_ISOLATION_ID,
          record.taskId || "",
          record.version ?? 0,
          tsStr,
          tsStart,
          tsEnd,
          record.createdAt,
          record.updatedAt,
          JSON.stringify(record.metadata),
          (record as MemoryRecord & { userId?: string }).userId || DEFAULT_ISOLATION_ID,
          (record as MemoryRecord & { agentId?: string }).agentId || DEFAULT_ISOLATION_ID,
          record.projectKey || "",
          record.projectHash || "",
          JSON.stringify(Array.isArray(record.source_message_ids) ? record.source_message_ids.map(String) : []),
        );

        if (!skipVec) {
          // vec0 does not support ON CONFLICT → delete then insert
          this.stmtDeleteVec!.run(recordId);
          this.stmtInsertVec!.run(recordId, Buffer.from(embedding!.buffer), record.updatedAt);
        } else {
          this.logger?.debug?.(
            `${TAG} [L1-upsert] Skipping vec write (${embedding ? "zero vector" : "no embedding"}) id=${recordId}`,
          );
        }

        // Sync FTS5. New rows skip the delete. Updates delete by the metadata
        // rowid when that FTS row still belongs to this record_id.
        // The scope columns are mirrored into FTS so the search statement can
        // filter on them before its LIMIT.
        if (this.ftsAvailable) {
          try {
            if (existingL1Rowid !== undefined) {
              this.deleteFtsForRecord("l1", existingL1Rowid, recordId);
            }
            const l1Rowid = this.contentRowid("l1", recordId);
            if (l1Rowid === undefined) {
              throw new Error(`l1 rowid missing after upsert id=${recordId}`);
            }
            this.insertFtsAligned("l1", l1Rowid, [
              tokenizeForFts(record.content), // content — segmented for indexing
              record.content,                 // content_original — raw for display
              recordId,
              record.type,
              record.priority,
              record.scene_name,
              record.sessionKey,
              record.sessionId || DEFAULT_ISOLATION_ID,
              (record as MemoryRecord & { teamId?: string }).teamId || DEFAULT_ISOLATION_ID,
              record.taskId || "",
              (record as MemoryRecord & { userId?: string }).userId || DEFAULT_ISOLATION_ID,
              (record as MemoryRecord & { agentId?: string }).agentId || DEFAULT_ISOLATION_ID,
              record.version ?? 0,
              tsStr,
              tsStart,
              tsEnd,
              JSON.stringify(record.metadata),
            ]);
          } catch (ftsErr) {
            // FTS write failure is non-fatal — log and continue
            this.logger?.warn(
              `${TAG} [L1-upsert] FTS write failed (non-fatal) id=${recordId}: ${ftsErr instanceof Error ? ftsErr.message : String(ftsErr)}`,
            );
          }
        }

        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch { /* ignore rollback errors */ }
        throw err;
      }
      this.logger?.debug?.(`${TAG} [L1-upsert] OK id=${recordId}${skipVec ? " (meta-only)" : ""}`);
      return true;
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L1-upsert] FAILED (non-fatal) id=${record.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Vector similarity search (cosine distance).
   * Returns top-k results sorted by similarity (highest first).
   *
   * **Fault-tolerant**: returns an empty array on any error (e.g. dimension
   * mismatch, corrupted DB) so callers can fall back to keyword search.
   */
  searchL1Vector(queryEmbedding: Float32Array, topK = 5, _queryText?: string, filter?: IsolationFilter): VectorSearchResult[] {
    if (this.degraded || !this.vecTablesReady) {
      if (this.degraded) this.logger?.warn(`${TAG} [L1-search] SKIPPED (degraded mode)`);
      return [];
    }
    try {
      // Over-retrieve to compensate for legacy zero-vector placeholders that
      // may still exist in the vec0 table.  New zero vectors are no longer
      // inserted (upsert() skips vec write for zero vectors since v3.x), but
      // older data may still contain them — they surface as NULL/NaN distance
      // in KNN results.  A small buffer of 10 is sufficient for remnants.
      // NOTE: "AND distance IS NOT NULL" is NOT usable because vec0 does not
      // support that constraint — it causes an empty result set.
      const ZERO_VEC_BUFFER = 10;
      const retrieveCount = filter ? Math.max(topK * 5, topK + ZERO_VEC_BUFFER) : topK + ZERO_VEC_BUFFER;

      this.logger?.debug?.(
        `${TAG} [L1-search] START topK=${topK}, retrieveCount=${retrieveCount}, ` +
        `queryEmbeddingDims=${queryEmbedding.length}, ` +
        `queryNorm=${Math.sqrt(Array.from(queryEmbedding).reduce((s, v) => s + v * v, 0)).toFixed(4)}`,
      );

      const rows = this.stmtSearchVec!.all(
        Buffer.from(queryEmbedding.buffer),
        retrieveCount,
      ) as Array<{ record_id: string; distance: number }>;

      this.logger?.debug?.(`${TAG} [L1-search] vec0 returned ${rows.length} candidate(s)`);

      if (rows.length === 0) return [];

      const results: VectorSearchResult[] = [];

      for (const { record_id, distance } of rows) {
        // sqlite-vec returns null distance for zero vectors (cosine undefined when ‖v‖=0).
        // Skip these — they are placeholder vectors from embedding-service-unavailable fallback.
        if (distance == null || Number.isNaN(distance)) {
          this.logger?.warn(
            `${TAG} [L1-search] record_id=${record_id} has null/NaN distance (likely zero vector) — skipping`,
          );
          continue;
        }

        const meta = this.stmtGetMeta.get(record_id) as
          | {
              content: string;
              type: string;
              priority: number;
              scene_name: string;
              session_key: string;
              session_id: string;
              team_id: string;
              task_id: string;
              project_key?: string;
              project_hash?: string;
              user_id: string;
              agent_id: string;
              version: number;
              timestamp_str: string;
              timestamp_start: string;
              timestamp_end: string;
              metadata_json: string;
            }
          | undefined;

        if (!meta) {
          this.logger?.warn(`${TAG} [L1-search] record_id=${record_id} has vector but NO metadata (orphan)`);
          continue;
        }
        if (!rowMatchesIsolation(meta, filter)) {
          continue;
        }

        const score = 1.0 - distance;
        this.logger?.debug?.(
          `${TAG} [L1-search] HIT id=${record_id}, distance=${distance.toFixed(4)}, score=${score.toFixed(4)}, ` +
          `type=${meta.type}, content="${meta.content.slice(0, 60)}..."`,
        );

        results.push({
          record_id,
          content: meta.content,
          type: meta.type,
          priority: meta.priority,
          scene_name: meta.scene_name,
          score,
          timestamp_str: meta.timestamp_str,
          timestamp_start: meta.timestamp_start,
          timestamp_end: meta.timestamp_end,
          version: meta.version ?? 0,
          session_key: meta.session_key,
          session_id: meta.session_id,
          team_id: meta.team_id ?? "",
          task_id: meta.task_id ?? "",
          project_key: meta.project_key ?? "",
          project_hash: meta.project_hash ?? "",
          user_id: meta.user_id ?? "",
          agent_id: meta.agent_id ?? "",
          metadata_json: meta.metadata_json,
        });
      }

      // Trim back to the caller's requested topK (we over-fetched above).
      const trimmed = results.slice(0, topK);
      this.logger?.info(
        `${TAG} [L1-search] DONE returning ${trimmed.length} result(s) (from ${results.length} valid, ${rows.length} raw)`,
      );
      return trimmed;
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L1-search] FAILED (non-fatal, returning empty): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Delete a single record (metadata + vector).
   *
   * **Fault-tolerant**: logs a warning on failure, never throws.
   */
  deleteL1(recordId: string, filter?: IsolationFilter): boolean {
    if (this.degraded) return false;
    try {
      if (filter) {
        const meta = this.stmtGetMeta.get(recordId) as { user_id?: string; agent_id?: string; session_id?: string; session_key?: string } | undefined;
        if (!meta || !rowMatchesIsolation(meta, filter)) return false;
      }
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existingL1Rowid = this.contentRowid("l1", recordId);
        const result = this.stmtDeleteMeta.run(recordId);
        const deleted = (result as any)?.changes > 0;
        if (this.vecTablesReady) this.stmtDeleteVec!.run(recordId);
        if (deleted && this.ftsAvailable) {
          try { this.deleteFtsForRecord("l1", existingL1Rowid, recordId); } catch { /* non-fatal */ }
        }
        this.db.exec("COMMIT");
        return deleted;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch { /* ignore rollback errors */ }
        throw err;
      }
    } catch (err) {
      this.logger?.warn(
        `${TAG} delete failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Delete multiple records (metadata + vector).
   *
   * **Fault-tolerant**: logs a warning on failure, never throws.
   */
  deleteL1Batch(recordIds: string[], filter?: IsolationFilter): boolean {
    if (this.degraded) return false;
    if (recordIds.length === 0) return true;

    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const id of recordIds) {
          if (filter) {
            const meta = this.stmtGetMeta.get(id) as { user_id?: string; agent_id?: string; session_id?: string; session_key?: string } | undefined;
            if (!meta || !rowMatchesIsolation(meta, filter)) continue;
          }
          const existingL1Rowid = this.contentRowid("l1", id);
          const deleted = ((this.stmtDeleteMeta.run(id) as { changes?: number })?.changes ?? 0) > 0;
          if (this.vecTablesReady) this.stmtDeleteVec!.run(id);
          if (deleted && this.ftsAvailable) {
            try { this.deleteFtsForRecord("l1", existingL1Rowid, id); } catch { /* non-fatal */ }
          }
        }
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch { /* ignore rollback errors */ }
        throw err;
      }
      return true;
    } catch (err) {
      this.logger?.warn(
        `${TAG} deleteBatch failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Get the total number of L1 records in the store.
   *
   * **Fault-tolerant**: returns 0 on failure.
   * TTL cleanup by updated_time.
   *
   * Deletes expired rows from l1_records and matching vectors from l1_vec
   * in a single transaction to guarantee consistency.
   */
  deleteL1Expired(cutoffIso: string): number {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [deleteExpired] SKIPPED (degraded mode)`);
      return 0;
    }
    try {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM l1_records WHERE updated_time != '' AND updated_time < ?",
      ).get(cutoffIso) as { cnt: number } | undefined;
      const expiredCount = row?.cnt ?? 0;
      if (expiredCount <= 0) return 0;

      // Ratio protection: refuse to delete > 80% in one pass
      const totalRow = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM l1_records",
      ).get() as { cnt: number };
      const total = totalRow.cnt;
      const ratio = total > 0 ? expiredCount / total : 0;
      if (ratio > 0.8) {
        this.logger?.warn(
          `${TAG} [L1-deleteExpired] BLOCKED: would delete ${expiredCount}/${total} ` +
          `(${(ratio * 100).toFixed(1)}%) — exceeds 80% safety threshold, cutoff=${cutoffIso}`,
        );
        return 0;
      }

      this.db.exec("BEGIN");
      try {
        if (this.vecTablesReady) {
          this.db.prepare(
            "DELETE FROM l1_vec WHERE updated_time != '' AND updated_time < ?",
          ).run(cutoffIso);
        }
        this.db.prepare(
          "DELETE FROM l1_records WHERE updated_time != '' AND updated_time < ?",
        ).run(cutoffIso);
        this.db.exec("COMMIT");
        this.logger?.info?.(
          `${TAG} [L1-deleteExpired] Deleted ${expiredCount}/${total} records (cutoff=${cutoffIso})`,
        );
        return expiredCount;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch { /* ignore rollback errors */ }
        throw err;
      }
    } catch (err) {
      this.logger?.warn(
        `${TAG} deleteL1ExpiredByUpdatedTime failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }
  }

  /**
   * Get the total number of L1 records matching optional filters.
   */
  countL1(filter?: L1CountFilter): number {
    if (this.degraded) return 0;
    try {
      const conditions: string[] = [];
      const params: SQLInputValue[] = [];

      if (filter?.type) {
        conditions.push("type = ?");
        params.push(filter.type);
      }
      if (filter?.sessionId) {
        conditions.push("session_id = ?");
        params.push(filter.sessionId);
      }
      if (filter?.teamId !== undefined) {
        conditions.push("team_id = ?");
        params.push(filter.teamId);
      }
      if (filter?.userId !== undefined) {
        conditions.push("user_id = ?");
        params.push(filter.userId);
      }
      if (filter?.agentId !== undefined) {
        conditions.push("agent_id = ?");
        params.push(filter.agentId);
      }
      if (filter?.taskId !== undefined) {
        conditions.push("task_id = ?");
        params.push(filter.taskId);
      }
      if (filter?.timeStart) {
        conditions.push("updated_time >= ?");
        params.push(filter.timeStart);
      }
      if (filter?.timeEnd) {
        conditions.push("updated_time <= ?");
        params.push(filter.timeEnd);
      }

      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const row = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM l1_records ${where}`)
        .get(...params) as { cnt: number } | undefined;
      const total = row?.cnt ?? 0;
      this.logger?.debug?.(`${TAG} [L1-count] total=${total}`);
      return total;
    } catch (err) {
      this.logger?.warn(
        `${TAG} count failed (non-fatal, returning 0): ${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }
  }

  /**
   * Query L1 records with optional session and time filters.
   *
   * Uses the composite index `idx_l1_session_updated(session_id, updated_time)`
   * for efficient filtering. All timestamps are compared as UTC ISO 8601 strings.
   *
   * **Fault-tolerant**: returns an empty array on any error (degraded mode, DB issues).
   */
  queryL1Records(filter?: L1QueryFilter): L1RecordRow[] {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [L1-query] SKIPPED (degraded mode)`);
      return [];
    }
    try {
      const { recordIds, sessionKey, sessionId, taskId, updatedAfter } = filter ?? {};

      let raw: Record<string, unknown>[];

      // Priority: sessionId > sessionKey (sessionId is more specific)
      if (recordIds && recordIds.length > 0) {
        // Resolve primary keys before applying the remaining scan predicates.
        raw = [];
        for (const id of new Set(recordIds)) {
          const row = this.stmtQueryByRecordId.get(id) as Record<string, unknown> | undefined;
          if (!row) continue;
          if (sessionId ? row.session_id !== sessionId : sessionKey && row.session_key !== sessionKey) continue;
          if (updatedAfter && String(row.updated_time) <= updatedAfter) continue;
          raw.push(row);
        }
        raw.sort((a, b) => {
          const aTime = String(a.updated_time);
          const bTime = String(b.updated_time);
          return aTime < bTime ? -1 : aTime > bTime ? 1 : 0;
        });
      } else if (sessionId && updatedAfter) {
        raw = this.stmtQueryBySessionIdSince.all(sessionId, updatedAfter) as Record<string, unknown>[];
      } else if (sessionId) {
        raw = this.stmtQueryBySessionId.all(sessionId) as Record<string, unknown>[];
      } else if (sessionKey && updatedAfter) {
        raw = this.stmtQueryBySessionKeySince.all(sessionKey, updatedAfter) as Record<string, unknown>[];
      } else if (sessionKey) {
        raw = this.stmtQueryBySessionKey.all(sessionKey) as Record<string, unknown>[];
      } else if (updatedAfter) {
        raw = this.stmtQueryAllSince.all(updatedAfter) as Record<string, unknown>[];
      } else {
        raw = this.stmtQueryAll.all() as Record<string, unknown>[];
      }

      // Runtime sanity check: verify first row has expected columns (guards against schema drift)
      if (raw.length > 0 && !("record_id" in raw[0] && "content" in raw[0])) {
        this.logger?.warn(
          `${TAG} [L1-query] Schema mismatch: first row missing expected columns. ` +
          `Got keys: [${Object.keys(raw[0]).join(", ")}]`,
        );
        return [];
      }

      let rows = raw.map(toL1RecordRow);
      // Prepared statements above optimize the common session/time predicates.
      // Isolation dimensions are optional and can be combined with any query
      // shape (notably L2 profile queries use teamId+agentId+updatedAfter
      // without sessionKey). Apply them in memory to keep the statement matrix
      // bounded and to match queryL1Paginated semantics.
      if (filter?.teamId !== undefined) rows = rows.filter((r) => r.team_id === filter.teamId);
      if (filter?.userId !== undefined) rows = rows.filter((r) => r.user_id === filter.userId);
      if (filter?.agentId !== undefined) rows = rows.filter((r) => r.agent_id === filter.agentId);
      if (taskId !== undefined) rows = rows.filter((r) => r.task_id === taskId);

      this.logger?.info(
        `${TAG} [L1-query] filter={sessionKey=${sessionKey ?? "(all)"}, sessionId=${sessionId ?? "(all)"}, teamId=${filter?.teamId ?? "(all)"}, userId=${filter?.userId ?? "(all)"}, agentId=${filter?.agentId ?? "(all)"}, taskId=${taskId ?? "(all)"}, updatedAfter=${updatedAfter ?? "(none)"}}, ` +
        `returned ${rows.length} record(s)`,
      );
      return rows;
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L1-query] FAILED (non-fatal, returning empty): ${err instanceof Error ? err.message : String(err)}`
      );
      return [];
    }
  }

  // ── L0 operations ──────────────────────────────────

  /**
   * Write or update an L0 single-message record (metadata + vector).
   * Uses a manual transaction for atomicity.
   *
   * If `embedding` is `undefined` or a zero vector (all elements are 0), only
   * the metadata row (`l0_conversations`) is written — the vec0 table
   * (`l0_vec`) is left untouched.  This allows callers without an
   * EmbeddingService to still persist metadata + FTS without constructing a
   * throwaway zero-vector, and prevents placeholder zero vectors (from
   * embedding-service failures) from polluting KNN search results.
   *
   * **Fault-tolerant**: catches all errors internally, never throws.
   * Returns `true` on success, `false` on failure (logged as warning).
   */
  upsertL0(record: L0Record, embedding: Float32Array | undefined): boolean {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [L0-upsert] SKIPPED (degraded mode) id=${record.id}`);
      return false;
    }
    try {
      const skipVec = !embedding || embedding.every(v => v === 0) || !this.vecTablesReady;

      this.logger?.debug?.(
        `${TAG} [L0-upsert] START id=${record.id}, session=${record.sessionKey}, role=${record.role}, ` +
        `text="${record.messageText.slice(0, 60)}..."` +
        (embedding
          ? `, embeddingDims=${embedding.length}, ` +
            `embeddingNorm=${Math.sqrt(Array.from(embedding).reduce((s, v) => s + v * v, 0)).toFixed(4)}` +
            `${skipVec ? " (ZERO VECTOR or vec tables not ready — vec write will be skipped)" : ""}`
          : " (no embedding — metadata-only write)"),
      );

      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.writeL0Unlocked(record, embedding);
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch { /* ignore rollback errors */ }
        throw err;
      }
      this.logger?.debug?.(`${TAG} [L0-upsert] OK id=${record.id}${skipVec ? " (meta-only)" : ""}`);
      return true;
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L0-upsert] FAILED (non-fatal) id=${record.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Insert every record in one transaction. Used by `/conversation/add` when
   * the caller has no per-message embedding. These ids are new, so a duplicate
   * `record_id` is a constraint error: the transaction rolls back and the
   * error propagates. Degraded mode and an empty list return 0. FTS failures
   * stay non-fatal per record, matching `upsertL0`.
   */
  insertL0Batch(records: L0Record[]): number {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [L0-batch] SKIPPED (degraded mode) count=${records.length}`);
      return 0;
    }
    if (records.length === 0) return 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const record of records) {
        this.writeL0Unlocked(record, undefined, "insert");
      }
      this.db.exec("COMMIT");
      return records.length;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch { /* ignore rollback errors */ }
      throw err;
    }
  }

  /** Metadata + optional vec + FTS for one L0 row. Caller owns the transaction. */
  private writeL0Unlocked(
    record: L0Record,
    embedding: Float32Array | undefined,
    mode: "upsert" | "insert" = "upsert",
  ): void {
    const skipVec = !embedding || embedding.every(v => v === 0) || !this.vecTablesReady;
    const existingL0Rowid = mode === "insert" ? undefined : this.contentRowid("l0", record.id);
    // Legacy callers may omit isolation fields; normalize them to the
    // same default identity used by schema defaults and query filters.
    const metaStmt = mode === "insert" ? this.stmtL0InsertMeta : this.stmtL0UpsertMeta;
    metaStmt.run(
      record.id,
      record.sessionKey,
      record.sessionId || DEFAULT_ISOLATION_ID,
      (record as L0Record & { teamId?: string }).teamId || DEFAULT_ISOLATION_ID,
      record.taskId || "",
      record.role,
      record.messageText,
      record.recordedAt,
      record.timestamp,
      (record as L0Record & { userId?: string }).userId || DEFAULT_ISOLATION_ID,
      (record as L0Record & { agentId?: string }).agentId || DEFAULT_ISOLATION_ID,
      record.projectKey || "",
      record.projectHash || "",
      record.projectName || "",
    );

    if (!skipVec) {
      // vec0 does not support ON CONFLICT → delete then insert
      this.stmtL0DeleteVec!.run(record.id);
      this.stmtL0InsertVec!.run(record.id, Buffer.from(embedding!.buffer), record.recordedAt);
    } else {
      this.logger?.debug?.(
        `${TAG} [L0-upsert] Skipping vec write (${embedding ? "zero vector" : "no embedding"}) id=${record.id}`,
      );
    }

    // New rows skip the FTS delete. Updates delete by the metadata rowid
    // when that FTS row still belongs to this record_id.
    if (this.ftsAvailable) {
      try {
        if (existingL0Rowid !== undefined) {
          this.deleteFtsForRecord("l0", existingL0Rowid, record.id);
        }
        const l0Rowid = this.contentRowid("l0", record.id);
        if (l0Rowid === undefined) {
          throw new Error(`l0 rowid missing after upsert id=${record.id}`);
        }
        this.insertFtsAligned("l0", l0Rowid, [
          tokenizeForFts(record.messageText),
          record.messageText,
          record.id,
          record.sessionKey,
          record.sessionId || DEFAULT_ISOLATION_ID,
          (record as L0Record & { teamId?: string }).teamId || DEFAULT_ISOLATION_ID,
          record.taskId || "",
          (record as L0Record & { userId?: string }).userId || DEFAULT_ISOLATION_ID,
          (record as L0Record & { agentId?: string }).agentId || DEFAULT_ISOLATION_ID,
          record.role,
          record.recordedAt,
          record.timestamp,
        ]);
      } catch (ftsErr) {
        this.logger?.warn(
          `${TAG} [L0-upsert] FTS write failed (non-fatal) id=${record.id}: ${ftsErr instanceof Error ? ftsErr.message : String(ftsErr)}`,
        );
      }
    }
  }

  /**
   * Update ONLY the vector embedding for an existing L0 record.
   * The metadata row must already exist in l0_conversations (written by upsertL0).
   *
   * This is used by the background embedding task in auto-capture:
   *   1. upsertL0() writes metadata + FTS synchronously (no embedding)
   *   2. Background task calls embedBatch() then updateL0Embedding() for each record
   *
   * **Fault-tolerant**: catches all errors internally, never throws.
   * Returns `true` on success, `false` on failure.
   */
  updateL0Embedding(recordId: string, embedding: Float32Array): boolean {
    if (this.degraded || !this.vecTablesReady) {
      return false;
    }
    if (!embedding || embedding.every(v => v === 0)) {
      this.logger?.debug?.(`${TAG} [L0-update-embedding] Skipping zero vector for ${recordId}`);
      return false;
    }
    try {
      // Look up recorded_at from metadata for the vec0 row
      const meta = this.stmtL0GetMeta.get(recordId) as { recorded_at: string } | undefined;
      if (!meta) {
        this.logger?.warn(`${TAG} [L0-update-embedding] No metadata found for ${recordId}, skipping`);
        return false;
      }

      this.db.exec("BEGIN");
      try {
        this.stmtL0DeleteVec!.run(recordId);
        this.stmtL0InsertVec!.run(recordId, Buffer.from(embedding.buffer), meta.recorded_at);
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
      return true;
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L0-update-embedding] FAILED (non-fatal) id=${recordId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Vector similarity search on L0 individual messages (cosine distance).
   * Returns top-k results sorted by similarity (highest first).
   *
   * **Fault-tolerant**: returns an empty array on any error.
   */
  searchL0Vector(queryEmbedding: Float32Array, topK = 5, _queryText?: string, filter?: IsolationFilter): L0VectorSearchResult[] {
    if (this.degraded || !this.vecTablesReady) {
      if (this.degraded) this.logger?.warn(`${TAG} [L0-search] SKIPPED (degraded mode)`);
      return [];
    }
    try {
      // Over-retrieve to compensate for legacy zero-vector placeholders that
      // may still exist in the vec0 table.  New zero vectors are no longer
      // inserted (upsertL0() skips vec write for zero vectors since v3.x), but
      // older data may still contain them — they surface as NULL/NaN distance
      // in KNN results.
      // NOTE: "AND distance IS NOT NULL" is NOT usable because vec0 does not
      // support that constraint — it causes an empty result set.
      const retrieveCount = filter ? Math.max(topK * 5, topK + VectorStore.ZERO_VEC_BUFFER) : topK + VectorStore.ZERO_VEC_BUFFER;

      this.logger?.debug?.(
        `${TAG} [L0-search] START topK=${topK}, retrieveCount=${retrieveCount}, ` +
        `queryEmbeddingDims=${queryEmbedding.length}, ` +
        `queryNorm=${Math.sqrt(Array.from(queryEmbedding).reduce((s, v) => s + v * v, 0)).toFixed(4)}`,
      );

      const rows = this.stmtL0SearchVec!.all(
        Buffer.from(queryEmbedding.buffer),
        retrieveCount,
      ) as Array<{ record_id: string; distance: number }>;

      this.logger?.debug?.(`${TAG} [L0-search] vec0 returned ${rows.length} candidate(s)`);

      if (rows.length === 0) return [];

      const results: L0VectorSearchResult[] = [];

      for (const { record_id, distance } of rows) {
        // sqlite-vec returns null distance for zero vectors (cosine undefined when ‖v‖=0).
        // Skip these — they are placeholder vectors from embedding-service-unavailable fallback.
        if (distance == null || Number.isNaN(distance)) {
          this.logger?.warn(
            `${TAG} [L0-search] record_id=${record_id} has null/NaN distance (likely zero vector) — skipping`,
          );
          continue;
        }

        const meta = this.stmtL0GetMeta.get(record_id) as
          | {
              session_key: string;
              session_id: string;
              team_id: string;
              task_id: string;
              project_key?: string;
              project_hash?: string;
              project_name?: string;
              user_id: string;
              agent_id: string;
              role: string;
              message_text: string;
              recorded_at: string;
              timestamp: number;
            }
          | undefined;

        if (!meta) {
          this.logger?.warn(`${TAG} [L0-search] record_id=${record_id} has vector but NO metadata (orphan)`);
          continue;
        }
        if (!rowMatchesIsolation(meta, filter)) {
          continue;
        }

        const score = 1.0 - distance;
        this.logger?.debug?.(
          `${TAG} [L0-search] HIT id=${record_id}, distance=${distance.toFixed(4)}, score=${score.toFixed(4)}, ` +
          `role=${meta.role}, session=${meta.session_key}, text="${meta.message_text.slice(0, 60)}..."`,
        );

        results.push({
          record_id,
          session_key: meta.session_key,
          session_id: meta.session_id,
          team_id: meta.team_id ?? "",
          task_id: meta.task_id ?? "",
          project_key: meta.project_key ?? "",
          project_hash: meta.project_hash ?? "",
          project_name: meta.project_name ?? "",
          user_id: meta.user_id ?? "",
          agent_id: meta.agent_id ?? "",
          role: meta.role,
          message_text: meta.message_text,
          score,
          recorded_at: meta.recorded_at,
          timestamp: meta.timestamp ?? 0,
        });
      }

      // Trim back to the caller's requested topK (we over-fetched above).
      const trimmed = results.slice(0, topK);
      this.logger?.info(
        `${TAG} [L0-search] DONE returning ${trimmed.length} result(s) (from ${results.length} valid, ${rows.length} raw)`,
      );
      return trimmed;
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L0-search] FAILED (non-fatal, returning empty): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Delete a single L0 record (metadata + vector).
   *
   * **Fault-tolerant**: logs a warning on failure, never throws.
   */
  deleteL0(recordId: string, filter?: IsolationFilter): boolean {
    if (this.degraded) return false;
    try {
      if (filter) {
        const meta = this.stmtL0GetMeta.get(recordId) as { user_id?: string; agent_id?: string; session_id?: string; session_key?: string } | undefined;
        if (!meta || !rowMatchesIsolation(meta, filter)) return false;
      }
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existingL0Rowid = this.contentRowid("l0", recordId);
        const result = this.stmtL0DeleteMeta.run(recordId);
        const deleted = (result as any)?.changes > 0;
        if (this.vecTablesReady) this.stmtL0DeleteVec!.run(recordId);
        if (deleted && this.ftsAvailable) {
          try { this.deleteFtsForRecord("l0", existingL0Rowid, recordId); } catch { /* non-fatal */ }
        }
        this.db.exec("COMMIT");
        return deleted;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch { /* ignore rollback errors */ }
        throw err;
      }
    } catch (err) {
      this.logger?.warn(
        `${TAG} deleteL0 failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * TTL cleanup by recorded_at (ISO string) for L0 records.
   *
   * Deletes expired rows from l0_conversations and matching vectors from l0_vec
   * in a single transaction to guarantee consistency.
   */
  deleteL0Expired(cutoffIso: string): number {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [deleteExpiredL0] SKIPPED (degraded mode)`);
      return 0;
    }

    try {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM l0_conversations WHERE recorded_at != '' AND recorded_at < ?",
      ).get(cutoffIso) as { cnt: number } | undefined;
      const expiredCount = row?.cnt ?? 0;
      if (expiredCount <= 0) return 0;

      // Ratio protection: refuse to delete > 80% in one pass
      const totalRow = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM l0_conversations",
      ).get() as { cnt: number };
      const total = totalRow.cnt;
      const ratio = total > 0 ? expiredCount / total : 0;
      if (ratio > 0.8) {
        this.logger?.warn(
          `${TAG} [L0-deleteExpired] BLOCKED: would delete ${expiredCount}/${total} ` +
          `(${(ratio * 100).toFixed(1)}%) — exceeds 80% safety threshold, cutoff=${cutoffIso}`,
        );
        return 0;
      }

      this.db.exec("BEGIN");
      try {
        if (this.vecTablesReady) {
          this.db.prepare(
            "DELETE FROM l0_vec WHERE recorded_at != '' AND recorded_at < ?",
          ).run(cutoffIso);
        }
        this.db.prepare(
          "DELETE FROM l0_conversations WHERE recorded_at != '' AND recorded_at < ?",
        ).run(cutoffIso);
        this.db.exec("COMMIT");
        this.logger?.info?.(
          `${TAG} [L0-deleteExpired] Deleted ${expiredCount}/${total} records (cutoff=${cutoffIso})`,
        );
        return expiredCount;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch { /* ignore rollback errors */ }
        throw err;
      }
    } catch (err) {
      this.logger?.warn(
        `${TAG} deleteL0ExpiredByRecordedAt failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }
  }

  /**
   * Get the total number of L0 message records matching optional filters.
   *
   * **Fault-tolerant**: returns 0 on failure. Session presence uses countL0Exact, which throws.
   */
  countL0(filter?: L0CountFilter): number {
    if (this.degraded) return 0;
    try {
      return this.queryL0Count(filter);
    } catch (err) {
      this.logger?.warn(
        `${TAG} countL0 failed (non-fatal, returning 0): ${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }
  }

  /** countL0's query, but a closed database or degraded store throws instead of looking like zero rows. */
  countL0Exact(filter?: L0CountFilter, limit?: number): number {
    if (this.degraded) throw new Error(`${TAG} countL0Exact refused: store is degraded`);
    return this.queryL0Count(filter, limit);
  }

  private queryL0Count(filter?: L0CountFilter, limit?: number): number {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.sessionId) {
      conditions.push("(session_key = ? OR session_id = ?)");
      params.push(filter.sessionId, filter.sessionId);
    }
    if (filter?.teamId !== undefined) {
      conditions.push("team_id = ?");
      params.push(filter.teamId);
    }
    if (filter?.userId !== undefined) {
      conditions.push("user_id = ?");
      params.push(filter.userId);
    }
    if (filter?.agentId !== undefined) {
      conditions.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter?.taskId !== undefined) {
      conditions.push("task_id = ?");
      params.push(filter.taskId);
    }
    // Only the limited count of one person must match the indexed expression; without a person, idx_l0_timestamp keeps the range search.
    const time = limit !== undefined && filter?.userId !== undefined ? "+timestamp" : "timestamp";
    if (filter?.timeStartMs !== undefined) {
      conditions.push(`${time} >= ?`);
      params.push(filter.timeStartMs);
    }
    if (filter?.timeEndMs !== undefined) {
      conditions.push(`${time} <= ?`);
      params.push(filter.timeEndMs);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const statement = limit === undefined
      ? `SELECT COUNT(*) AS cnt FROM l0_conversations ${where}`
      : `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM l0_conversations ${where} LIMIT ?)`;
    const row = this.db
      .prepare(statement)
      .get(...(limit === undefined ? params : [...params, limit])) as { cnt: number } | undefined;
    const total = row?.cnt ?? 0;
    this.logger?.debug?.(`${TAG} [L0-count] total=${total}`);
    return total;
  }

  // ── Re-index operations ──────────────────────────────────

  /**
   * Get all L1 record texts for re-embedding.
   * Returns record_id → content pairs.
   */
  getAllL1Texts(): Array<{ record_id: string; content: string; updated_time: string }> {
    if (this.degraded) return [];
    try {
      return this.db
        .prepare("SELECT record_id, content, updated_time FROM l1_records")
        .all() as Array<{ record_id: string; content: string; updated_time: string }>;
    } catch (err) {
      this.logger?.warn(
        `${TAG} getAllL1Texts failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Get all L0 message texts for re-embedding.
   * Returns record_id → message_text/recorded_at tuples.
   */
  getAllL0Texts(): Array<{ record_id: string; message_text: string; recorded_at: string }> {
    if (this.degraded) return [];
    try {
      return this.db
        .prepare("SELECT record_id, message_text, recorded_at FROM l0_conversations")
        .all() as Array<{ record_id: string; message_text: string; recorded_at: string }>;
    } catch (err) {
      this.logger?.warn(
        `${TAG} getAllL0Texts failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Re-embed all existing L1 and L0 texts with a new embedding function.
   *
   * This is called after `init()` returns `needsReindex: true` — the vector
   * tables have already been dropped and re-created with the correct dimensions.
   * This method reads every text from the metadata tables and writes fresh
   * embeddings into the new vector tables.
   *
   * @param embedFn  A function that converts text → Float32Array embedding.
   * @param onProgress  Optional callback for progress reporting.
   */
  async reindexAll(
    embedFn: (text: string) => Promise<Float32Array>,
    onProgress?: (done: number, total: number, layer: "L1" | "L0") => void,
  ): Promise<{ l1Count: number; l0Count: number }> {
    if (this.degraded || !this.vecTablesReady) {
      if (this.degraded) this.logger?.warn(`${TAG} reindexAll skipped: VectorStore is in degraded mode`);
      return { l1Count: 0, l0Count: 0 };
    }

    try {
      // ── Re-embed L1 ──
      const l1Rows = this.getAllL1Texts();
      let l1Done = 0;
      for (const { record_id, content, updated_time } of l1Rows) {
        try {
          const embedding = await embedFn(content);
          // Wrap delete+insert in a transaction to prevent orphan vectors
          this.db.exec("BEGIN");
          try {
            this.stmtDeleteVec!.run(record_id);
            this.stmtInsertVec!.run(record_id, Buffer.from(embedding.buffer), updated_time);
            this.db.exec("COMMIT");
          } catch (txErr) {
            try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
            throw txErr;
          }
        } catch (err) {
          this.logger?.warn?.(
            `${TAG} reindex L1 skip ${record_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        l1Done++;
        onProgress?.(l1Done, l1Rows.length, "L1");
      }

      // ── Re-embed L0 ──
      const l0Rows = this.getAllL0Texts();
      let l0Done = 0;
      for (const { record_id, message_text, recorded_at } of l0Rows) {
        try {
          const embedding = await embedFn(message_text);
          // Wrap delete+insert in a transaction to prevent orphan vectors
          this.db.exec("BEGIN");
          try {
            this.stmtL0DeleteVec!.run(record_id);
            this.stmtL0InsertVec!.run(record_id, Buffer.from(embedding.buffer), recorded_at);
            this.db.exec("COMMIT");
          } catch (txErr) {
            try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
            throw txErr;
          }
        } catch (err) {
          this.logger?.warn?.(
            `${TAG} reindex L0 skip ${record_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        l0Done++;
        onProgress?.(l0Done, l0Rows.length, "L0");
      }

      this.logger?.info(
        `${TAG} Reindex complete: L1=${l1Done}/${l1Rows.length}, L0=${l0Done}/${l0Rows.length}`,
      );

      return { l1Count: l1Done, l0Count: l0Done };
    } catch (err) {
      this.logger?.error(
        `${TAG} reindexAll failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return { l1Count: 0, l0Count: 0 };
    }
  }

  // ── L0 query operations (for L1 runner) ──────────────────────────────────

  /**
   * Query L0 messages for a given session key, optionally filtered by recorded_at cursor.
   * Returns up to `limit` rows with `recorded_at > afterRecordedAtMs`, ordered by
   * recorded_at ASC (chronological write order, **oldest-first**).
   *
   * Used by L1 runner to read L0 data from DB. The runner is responsible for
   * batching/slicing the returned rows (e.g. process N, defer the rest).
   */
  queryL0ForL1(
    sessionKey: string,
    afterRecordedAtMs?: number,
    limit = 50,
  ): L0QueryRow[] {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [L0-query] SKIPPED (degraded mode)`);
      return [];
    }
    try {
      // Query oldest-first (ASC) with LIMIT — preserves backlog ordering so
      // callers that advance a recorded_at cursor never skip older rows.
      let rows: Array<Record<string, unknown>>;
      if (afterRecordedAtMs && afterRecordedAtMs > 0) {
        // Convert epoch ms to ISO string for recorded_at comparison
        const afterRecordedAtIso = new Date(afterRecordedAtMs).toISOString();
        rows = this.stmtL0QueryAfter.all(sessionKey, afterRecordedAtIso, limit) as Array<Record<string, unknown>>;
      } else {
        rows = this.stmtL0QueryAll.all(sessionKey, limit) as Array<Record<string, unknown>>;
      }

      this.logger?.info(
        `${TAG} [L0-query] session=${sessionKey}, afterRecordedAtMs=${afterRecordedAtMs ?? "(all)"}, ` +
        `limit=${limit}, returned ${rows.length} row(s)`,
      );

      return rows.map((r) => ({
        record_id: r.record_id as string,
        session_key: r.session_key as string,
        session_id: (r.session_id as string) || "",
        team_id: (r.team_id as string) || "",
        task_id: (r.task_id as string) || "",
        project_key: (r.project_key as string) || "",
        project_hash: (r.project_hash as string) || "",
        project_name: (r.project_name as string) || "",
        user_id: (r.user_id as string) || "",
        agent_id: (r.agent_id as string) || "",
        role: r.role as string,
        message_text: r.message_text as string,
        recorded_at: (r.recorded_at as string) || "",
        timestamp: Number(r.timestamp) || 0,
      }));
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L0-query] FAILED (non-fatal, returning empty): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Query L0 messages for a given session key, grouped by session_id.
   * Each group's messages are in chronological order (recorded_at ASC).
   * Groups are sorted by earliest message timestamp.
   *
   * Used by L1 runner to replace readConversationMessagesGroupedBySessionId().
   */
  queryL0GroupedBySessionId(
    sessionKey: string,
    afterRecordedAtMs?: number,
    limit = 50,
  ): Array<{ sessionId: string; teamId?: string; taskId?: string; userId: string; agentId: string; messages: Array<{ id: string; role: string; content: string; timestamp: number; recordedAtMs: number; projectKey?: string; projectHash?: string }> }> {
    if (this.degraded) {
      this.logger?.warn(`${TAG} [L0-query-grouped] SKIPPED (degraded mode)`);
      return [];
    }
    try {
      const rows = this.queryL0ForL1(sessionKey, afterRecordedAtMs, limit);

      // Group by full isolation tuple + session_id to avoid cross-tenant merging.
      const groupMap = new Map<string, {
        sessionId: string;
        teamId?: string;
        taskId?: string;
        userId: string;
        agentId: string;
        messages: Array<{ id: string; role: string; content: string; timestamp: number; recordedAtMs: number; projectKey?: string; projectHash?: string }>;
      }>();
      for (const row of rows) {
        const sid = row.session_id || "";
        const teamId = row.team_id || undefined;
        const taskId = row.task_id || undefined;
        const userId = row.user_id || "";
        const agentId = row.agent_id || "";
        const groupKey = `${teamId ?? ""}\u0000${userId}\u0000${agentId}\u0000${sid}\u0000${taskId ?? ""}`;
        let group = groupMap.get(groupKey);
        if (!group) {
          group = { sessionId: sid, teamId, taskId, userId, agentId, messages: [] };
          groupMap.set(groupKey, group);
        }
        group.messages.push({
          id: row.record_id,
          role: row.role,
          content: row.message_text,
          timestamp: row.timestamp,
          recordedAtMs: row.recorded_at ? Date.parse(row.recorded_at) || 0 : 0,
          // Project stays on the message: it must not split a group.
          projectKey: row.project_key || undefined,
          projectHash: row.project_hash || undefined,
        });
      }

      // Convert to array, sorted by earliest message timestamp
      const groups: Array<{ sessionId: string; teamId?: string; taskId?: string; userId: string; agentId: string; messages: Array<{ id: string; role: string; content: string; timestamp: number; recordedAtMs: number; projectKey?: string; projectHash?: string }> }> = [];
      for (const group of groupMap.values()) {
        if (group.messages.length > 0) {
          groups.push(group);
        }
      }
      groups.sort((a, b) => a.messages[0].timestamp - b.messages[0].timestamp);

      this.logger?.info(
        `${TAG} [L0-query-grouped] session=${sessionKey}, afterRecordedAtMs=${afterRecordedAtMs ?? "(all)"}, ` +
        `${rows.length} messages across ${groups.length} group(s)`,
      );

      return groups;
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L0-query-grouped] FAILED (non-fatal, returning empty): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * See `IMemoryStore.listL0SessionsWaiting`. Pages by row number because a session can be long and its messages can be large.
   * The pause goes by time because the cost depends on what is in memory. The list is not a snapshot, and the caller checks
   * again before a start.
   */
  async listL0SessionsWaiting(cursorOf: (sessionKey: string) => number): Promise<L0WaitingSession[]> {
    if (this.degraded) throw new Error(`${TAG} listL0SessionsWaiting refused: store is degraded`);
    const key = "SELECT session_key FROM l0_conversations";
    // `>=` for the first read: the column permits an empty key.
    const firstKey = this.db.prepare(`${key} WHERE session_key >= '' ORDER BY session_key LIMIT 1`);
    const nextKey = this.db.prepare(`${key} WHERE session_key > ? ORDER BY session_key LIMIT 1`);
    type Key = { session_key: string } | undefined;
    const waiting: Array<{ recordedAt: string; session: L0WaitingSession }> = [];
    // Time bounds the synchronous SQLite reads, because session read costs vary with the data on disk.
    let pausedAt = performance.now();
    const pageSize = 20;
    const page = this.db.prepare(`
      SELECT rowid, team_id, agent_id, recorded_at
      FROM l0_conversations INDEXED BY idx_l0_session
      WHERE session_key = ? AND rowid > ?
      ORDER BY rowid
      LIMIT ${pageSize}
    `);
    let next = firstKey.get() as Key;
    for (; next; next = nextKey.get(next.session_key) as Key) {
      const sessionKey = next.session_key;
      const cursor = cursorOf(sessionKey);
      const after = cursor > 0 ? new Date(cursor).toISOString() : undefined;
      let at = 0;
      let first: { rowid: number; team_id: string; agent_id: string; recorded_at: string | null } | undefined;
      for (;;) {
        const rows = page.all(sessionKey, at) as Array<{ rowid: number; team_id: string; agent_id: string; recorded_at: string | null }>;
        for (const row of rows) {
          const time = row.recorded_at ?? "";
          if (after !== undefined && time <= after) continue;
          if (!first || time < (first.recorded_at ?? "")) first = row;
        }
        if (rows.length === 0) break;
        at = rows.at(-1)!.rowid;
        if (performance.now() - pausedAt >= 50) {
          await new Promise((resolve) => setImmediate(resolve));
          pausedAt = performance.now();
        }
        if (rows.length < pageSize) break;
      }
      if (first) {
        waiting.push({
          recordedAt: first.recorded_at ?? "",
          session: { sessionKey, teamId: first.team_id || undefined, agentId: first.agent_id || "" },
        });
      }
    }
    return waiting.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)).map(({ session }) => session);
  }

  // ── Cursor-based pagination for migration ──────────────────

  /**
   * Read a page of L1 records using primary key cursor.
   * Returns rows with `record_id > afterId`, ordered by PK, limited to `pageSize`.
   * Pass `""` as `afterId` for the first page.
   */
  queryL1RecordsCursor(afterId: string, pageSize: number): L1RecordRow[] {
    if (this.degraded) return [];
    try {
      return (this.stmtL1QueryMigrationCursor.all(afterId, pageSize) as Record<string, unknown>[]).map(toL1RecordRow);
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L1-query-cursor] FAILED (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Read a page of L0 records using primary key cursor.
   * Returns rows with `record_id > afterId`, ordered by PK, limited to `pageSize`.
   * Pass `""` as `afterId` for the first page.
   */
  queryL0RecordsCursor(afterId: string, pageSize: number): L0RecordRow[] {
    if (this.degraded) return [];
    try {
      return this.stmtL0QueryMigrationCursor.all(afterId, pageSize) as unknown as L0RecordRow[];
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L0-query-cursor] FAILED (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  // ── FTS5 search operations ──────────────────────────────────

  /**
   * Whether FTS5 full-text search is available.
   * When `false`, callers should skip keyword-based recall entirely.
   */
  isFtsAvailable(): boolean {
    return this.ftsAvailable;
  }

  // ── v2 API: Paginated queries ─────────────────────────────

  /**
   * L0 paginated query for v2 `/conversation/query`.
   * Uses SQL WHERE + LIMIT + OFFSET, no full-table scan.
   */
  queryL0Paginated(filter: L0PaginatedFilter): L0PaginatedResult {
    if (this.degraded) return { rows: [], total: 0 };

    try {
      const { where, params } = this.l0FilterWhere(filter);

      // Count total
      const countSql = `SELECT COUNT(*) AS cnt FROM l0_conversations ${where}`;
      const countRow = this.db.prepare(countSql).get(...params) as { cnt: number } | undefined;
      const total = countRow?.cnt ?? 0;

      // Fetch page. "asc" is the conversation order: message time, then capture time.
      const orderBy = filter.order === "asc" ? "timestamp ASC, recorded_at ASC, rowid ASC" : "timestamp DESC";
      const dataSql = `SELECT record_id, session_key, session_id, team_id, task_id, project_key, project_hash, project_name, user_id, agent_id, role, message_text, recorded_at, timestamp FROM l0_conversations ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
      const rows = this.db.prepare(dataSql).all(...params, filter.limit, filter.offset) as unknown as L0QueryRow[];

      return { rows, total };
    } catch (err) {
      this.logger?.warn(`[sqlite] queryL0Paginated failed: ${err instanceof Error ? err.message : String(err)}`);
      return { rows: [], total: 0 };
    }
  }

  /**
   * L0 session list for `/v3/conversation/sessions`.
   * GROUP BY gives one page of sessions; the preview, project and L1 count
   * are then read per session of that page only.
   */
  async listL0Sessions(filter: L0SessionListFilter): Promise<L0SessionListResult> {
    if (this.degraded) return { sessions: [], total: 0 };

    try {
      let pausedAt = performance.now();
      const { where, params } = this.l0FilterWhere(filter);
      const and = where ? `${where} AND` : "WHERE";
      const useListIndex = filter.teamId !== undefined && filter.taskId === undefined;
      const from = useListIndex ? "l0_conversations INDEXED BY idx_l0_session_list" : "l0_conversations";
      const listWhere = useListIndex ? `${where} AND +team_id IS NOT NULL` : where;
      const canSeekSession = useListIndex && filter.userId !== undefined && filter.agentId !== undefined;
      const sessionFrom = canSeekSession ? from : "l0_conversations";
      const sessionAnd = canSeekSession ? `${listWhere} AND` : and;
      // Without the rowid the index decides which of two messages with equal times comes first.
      const storedFirst = canSeekSession ? ", rowid ASC" : "";

      const totalRow = this.db
        .prepare(`SELECT COUNT(DISTINCT session_id) AS cnt FROM ${from} ${listWhere}`)
        .get(...params) as { cnt: number } | undefined;
      const total = totalRow?.cnt ?? 0;

      const groups = this.db
        .prepare(
          `SELECT session_id, MIN(timestamp) AS first_ts, MAX(timestamp) AS last_ts, COUNT(*) AS message_count
           FROM ${from} ${listWhere}
           GROUP BY session_id
           ORDER BY last_ts DESC, session_id ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, filter.limit, filter.offset) as Array<{
          session_id: string;
          first_ts: number;
          last_ts: number;
          message_count: number;
        }>;
      if (groups.length === 0) return { sessions: [], total };

      const firstUserStmt = this.db.prepare(
        `SELECT substr(message_text, 1, ${L0_SESSION_PREVIEW_CHARS}) AS text FROM ${sessionFrom}
         ${sessionAnd} session_id = ? AND role = 'user'
         ORDER BY timestamp ASC, recorded_at ASC${storedFirst} LIMIT 1`,
      );
      const projectStmt = this.db.prepare(
        `SELECT project_key, project_hash, project_name FROM ${sessionFrom}
         ${sessionAnd} session_id = ? AND project_hash != ''
         ORDER BY timestamp DESC${storedFirst} LIMIT 1`,
      );

      // L1 count uses the scope only: the time range selects L0 rows, not memories.
      const scope = this.l0FilterWhere({
        teamId: filter.teamId,
        userId: filter.userId,
        agentId: filter.agentId,
        taskId: filter.taskId,
      });
      const ids = groups.map((g) => g.session_id);
      const l1Rows = this.db
        .prepare(
          `SELECT session_id, COUNT(*) AS n FROM l1_records
           ${scope.where ? `${scope.where} AND` : "WHERE"} session_id IN (${ids.map(() => "?").join(", ")})
           GROUP BY session_id`,
        )
        .all(...scope.params, ...ids) as Array<{ session_id: string; n: number }>;
      const l1Counts = new Map(l1Rows.map((r) => [r.session_id, Number(r.n)] as const));

      const sessions: L0SessionSummary[] = [];
      for (const g of groups) {
        if (performance.now() - pausedAt >= 50) {
          await new Promise((resolve) => setImmediate(resolve));
          pausedAt = performance.now();
        }
        const firstUser = firstUserStmt.get(...params, g.session_id) as { text: string } | undefined;
        const project = projectStmt.get(...params, g.session_id) as
          | { project_key: string; project_hash: string; project_name: string }
          | undefined;
        sessions.push({
          session_id: g.session_id,
          first_ts: Number(g.first_ts ?? 0),
          last_ts: Number(g.last_ts ?? 0),
          message_count: Number(g.message_count),
          first_user_message: firstUser?.text ?? "",
          project_key: project?.project_key ?? "",
          project_hash: project?.project_hash ?? "",
          project_name: project?.project_name ?? "",
          l1_count: l1Counts.get(g.session_id) ?? 0,
        });
      }
      return { sessions, total };
    } catch (err) {
      this.logger?.warn(`[sqlite] listL0Sessions failed: ${err instanceof Error ? err.message : String(err)}`);
      return { sessions: [], total: 0 };
    }
  }

  // ── Session history (`/v3/session-history/*`) ─────────────

  upsertMemoryGenerationSessions(rows: MemoryGenerationSessionRow[]): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO memory_generation_sessions
        (log_id, session_id, team_id, user_id, agent_id, layer, status, time_ms, log_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) {
        stmt.run(r.log_id, r.session_id, r.team_id, r.user_id, r.agent_id, r.layer, r.status, r.time_ms, r.log_key);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // The session history reads do not turn an error into an empty result: the
  // page would then say that a session has no record.

  async listSessionHistory(filter: SessionHistoryListFilter): Promise<SessionHistorySummary[]> {
    let pausedAt = performance.now();
    // "default" is the id of messages that have no session.
    const conditions = ["team_id = ?", "+team_id IS NOT NULL", "session_id NOT IN ('', 'default')"];
    const params: SQLInputValue[] = [filter.teamId];
    if (filter.userId !== undefined) {
      conditions.push("user_id = ?");
      params.push(filter.userId);
    }
    if (filter.sessionIdContains !== undefined) {
      // instr, not LIKE: "%" and "_" in the search text are plain characters.
      conditions.push("instr(session_id, ?) > 0");
      params.push(filter.sessionIdContains);
    }
    const range: string[] = [];
    const rangeParams: number[] = [];
    if (filter.timeStartMs !== undefined) {
      range.push(" AND timestamp >= ?");
      rangeParams.push(filter.timeStartMs);
    }
    if (filter.timeEndMs !== undefined) {
      range.push(" AND timestamp <= ?");
      rangeParams.push(filter.timeEndMs);
    }
    const inRange = range.join("");
    const from = "l0_conversations INDEXED BY idx_l0_session_list";
    const groups = this.db
      .prepare(
        `SELECT session_id, user_id, agent_id, MAX(timestamp) AS last_ts
         FROM ${from} WHERE ${conditions.join(" AND ")}${inRange}
         GROUP BY session_id, user_id, agent_id
         ORDER BY last_ts DESC, session_id ASC, user_id ASC, agent_id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, ...rangeParams, filter.limit, filter.offset) as Array<{
        session_id: string;
        user_id: string;
        agent_id: string;
        last_ts: number;
      }>;

    // The other values are read for the sessions of this page only.
    const sessionWhere = "session_id = ? AND team_id = ? AND user_id = ? AND agent_id = ?";
    const messageWhere = `${sessionWhere} AND +team_id IS NOT NULL`;
    const totals = this.db.prepare(
      `SELECT MIN(timestamp) AS first_ts, COUNT(*) AS message_count FROM ${from} WHERE ${messageWhere}${inRange}`,
    );
    const firstUser = this.db.prepare(
      `SELECT substr(message_text, 1, ${L0_SESSION_PREVIEW_CHARS}) AS text FROM ${from}
       WHERE ${messageWhere} AND role = 'user'${inRange}
       ORDER BY timestamp ASC, recorded_at ASC, rowid ASC LIMIT 1`,
    );
    const l1Count = this.db.prepare(`SELECT COUNT(*) AS n FROM l1_records WHERE ${sessionWhere}`);
    const failed = this.db.prepare(
      `SELECT 1 FROM memory_generation_sessions WHERE ${SESSION_ROWS_WHERE} AND status = 'failed' LIMIT 1`,
    );
    const withTotals = groups.map((g) => {
      const ids = [g.session_id, filter.teamId, g.user_id, g.agent_id];
      return { g, ids, total: totals.get(...ids, ...rangeParams) as { first_ts: number; message_count: number } };
    });
    const sessions: SessionHistorySummary[] = [];
    for (const { g, ids, total } of withTotals) {
      if (performance.now() - pausedAt >= 50) {
        await new Promise((resolve) => setImmediate(resolve));
        pausedAt = performance.now();
      }
      const l3 = this.querySessionHistoryL3Run({
        teamId: filter.teamId, userId: g.user_id, agentId: g.agent_id, sessionId: g.session_id,
      });
      sessions.push({
        session_id: g.session_id,
        user_id: g.user_id,
        agent_id: g.agent_id,
        first_user_message: (firstUser.get(...ids, ...rangeParams) as { text: string } | undefined)?.text ?? "",
        first_ts: Number(total.first_ts),
        last_ts: Number(g.last_ts),
        message_count: Number(total.message_count),
        l1_count: Number((l1Count.get(...ids) as { n: number }).n),
        has_failed_run: failed.get(...ids) !== undefined || l3?.status === "failed",
      });
    }
    return sessions;
  }

  querySessionMessageIds(key: SessionKey): string[] {
    // The same order as the ascending order of queryL0Paginated.
    const rows = this.db
      .prepare(
        `SELECT record_id FROM l0_conversations
         WHERE session_id = ? AND team_id = ? AND user_id = ? AND agent_id = ?
         ORDER BY timestamp ASC, recorded_at ASC, rowid ASC`,
      )
      .all(key.sessionId, key.teamId, key.userId, key.agentId) as Array<{ record_id: string }>;
    return rows.map((r) => r.record_id);
  }

  querySessionHistoryRuns(key: SessionKey): Array<MemoryGenerationSessionRow & { session_count: number }> {
    return this.db
      .prepare(
        `SELECT *, (SELECT COUNT(*) FROM memory_generation_sessions AS o WHERE o.log_id = r.log_id) AS session_count
         FROM memory_generation_sessions AS r
         WHERE ${SESSION_ROWS_WHERE} AND layer IN ('l1','l2')
         ORDER BY time_ms ASC, log_id ASC`,
      )
      .all(key.sessionId, key.teamId, key.userId, key.agentId) as unknown as Array<
        MemoryGenerationSessionRow & { session_count: number }
      >;
  }

  querySessionHistoryL3Run(key: SessionKey): MemoryGenerationSessionRow | null {
    const l2 = this.db
      .prepare(
        `SELECT time_ms FROM memory_generation_sessions
         WHERE ${SESSION_ROWS_WHERE} AND layer = 'l2'
         ORDER BY time_ms ASC LIMIT 1`,
      )
      .get(key.sessionId, key.teamId, key.userId, key.agentId) as { time_ms: number } | undefined;
    if (!l2) return null;
    // An L3 run belongs to the team and agent, not to a user: its user is empty.
    return (this.db
      .prepare(
        `SELECT * FROM memory_generation_sessions
         WHERE team_id = ? AND user_id = '' AND agent_id = ? AND layer = 'l3' AND time_ms >= ?
         ORDER BY time_ms ASC LIMIT 1`,
      )
      .get(key.teamId, key.agentId, l2.time_ms) as unknown as MemoryGenerationSessionRow | undefined) ?? null;
  }

  getSessionHistoryStartMs(teamId: string): number | null {
    // No record of the team exists before its oldest row, so "no record before
    // this date" stays true for a team that had no run for days after the
    // table was created. The search reads the index entries of this team only.
    const row = this.db
      .prepare("SELECT MIN(time_ms) AS ms FROM memory_generation_sessions WHERE team_id = ?")
      .get(teamId) as { ms: number | null } | undefined;
    return row?.ms ?? null;
  }

  /**
   * See `IMemoryStore.listSessionsWithoutSceneRun`. A scene run row has the end time of the run. An extraction row has
   * the time of the model answer, so it is older than the memories of its run. Each read takes a few rows through an
   * index, so no read holds the thread for long.
   */
  async listSessionsWithoutSceneRun(): Promise<SessionsWithoutSceneRun> {
    if (this.degraded) throw new Error(`${TAG} listSessionsWithoutSceneRun refused: store is degraded`);
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const sessionColumns = "SELECT user_id, agent_id, session_id FROM l1_records";
    const sessionOrder = "ORDER BY user_id, agent_id, session_id LIMIT 1";
    const firstSession = this.db.prepare(`${sessionColumns} ${sessionOrder}`);
    const nextSession = this.db.prepare(`${sessionColumns} WHERE (user_id, agent_id, session_id) > (?, ?, ?) ${sessionOrder}`);
    // Only index columns limit each page: a filter on another column would read on until it finds enough matching rows.
    const memoriesBefore = this.db.prepare(
      `SELECT rowid AS id, user_id, agent_id, team_id, updated_time FROM l1_records INDEXED BY idx_l1_session_updated
       WHERE session_id = ? AND (updated_time, rowid) < (?, ?) ORDER BY updated_time DESC, rowid DESC LIMIT 10`,
    );
    const runRows = "FROM memory_generation_sessions INDEXED BY idx_memory_generation_sessions_session";
    // At the time of the memory itself, an extraction row counts as before it and a scene run row as after it.
    const runsSince = this.db.prepare(
      `SELECT rowid AS id, layer, user_id, agent_id, status, time_ms, log_key ${runRows}
       WHERE session_id = ? AND team_id = ? AND (time_ms, rowid) > (?, ?) ORDER BY time_ms, rowid LIMIT 10`,
    );
    const runsBefore = this.db.prepare(
      `SELECT rowid AS id, layer, user_id, agent_id, status, time_ms ${runRows}
       WHERE session_id = ? AND team_id = ? AND (time_ms, rowid) < (?, ?) ORDER BY time_ms DESC, rowid DESC LIMIT 10`,
    );
    /** The first row that matches, newest first. */
    const newestMatch = async <R>(page: (last?: R) => R[], matches: (row: R) => boolean): Promise<R | undefined> => {
      for (let rows = page(); ; rows = page(rows[9])) {
        const found = rows.find(matches);
        if (found || rows.length < 10) return found;
        await turn();
      }
    };

    type Session = { user_id: string; agent_id: string; session_id: string };
    type Memory = { id: number; user_id: string; agent_id: string; team_id: string; updated_time: string };
    type Run = { id: number; layer: string; user_id: string; agent_id: string; status: string; time_ms: number; log_key: string };
    const due: Array<{ at: number; session: SessionsWithoutSceneRun["sessions"][number] }> = [];
    const goodRunTimes: number[] = [];
    let next = firstSession.get() as Session | undefined;
    while (next) {
      const { user_id: userId, agent_id: agentId, session_id: sessionId } = next;
      const isOfSession = (row: Memory | Run) => row.user_id === userId && row.agent_id === agentId;
      const memory = await newestMatch<Memory>(
        // "~" is after every stored time.
        (last) => memoriesBefore.all(sessionId, last?.updated_time ?? "~", last?.id ?? 0) as Memory[],
        isOfSession,
      );
      // A memory that changed between two pages is not found: the scan of the next start reads this session again.
      if (!memory) {
        next = nextSession.get(userId, agentId, sessionId) as Session | undefined;
        continue;
      }
      const at = Date.parse(memory.updated_time);
      let failedLogKeys: string[] = [];
      let hasSceneRun = false;
      let page = runsSince.all(sessionId, memory.team_id, at, 0) as Run[];
      while (page.length > 0) {
        for (const run of page) {
          if (run.layer !== "l2" || !isOfSession(run)) continue;
          hasSceneRun = true;
          if (run.status === "failed") {
            failedLogKeys.push(run.log_key);
          } else {
            failedLogKeys = [];
            goodRunTimes.push(run.time_ms);
          }
        }
        await turn();
        const last = page[page.length - 1];
        page = page.length < 10 ? [] : runsSince.all(sessionId, memory.team_id, last.time_ms, last.id) as Run[];
      }
      let isDue = failedLogKeys.length > 0;
      if (!hasSceneRun) {
        const before = await newestMatch<Run>(
          (last) => runsBefore.all(sessionId, memory.team_id, last?.time_ms ?? at, last?.id ?? Number.MAX_SAFE_INTEGER) as Run[],
          (run) => isOfSession(run) && (run.layer === "l2" || (run.layer === "l1" && run.status === "succeeded")),
        );
        isDue = before?.layer === "l1";
        if (before?.layer === "l2" && before.status === "succeeded") goodRunTimes.push(before.time_ms);
      }
      if (isDue) {
        due.push({ at, session: { teamId: memory.team_id, userId, agentId, sessionId, newestMemoryAt: at, failedLogKeys: failedLogKeys.reverse() } });
      }
      await turn();
      next = nextSession.get(userId, agentId, sessionId) as Session | undefined;
    }
    return { sessions: due.sort((a, b) => a.at - b.at).map(({ session }) => session), goodRunTimes };
  }

  /** WHERE clause for the L0 session, scope and message-time filters. */
  private l0FilterWhere(filter: L0CountFilter): { where: string; params: SQLInputValue[] } {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.sessionId) {
      conditions.push("(session_key = ? OR session_id = ?)");
      params.push(filter.sessionId, filter.sessionId);
    }
    // Isolation dimensions — see docs/l0l3-tenant-isolation-design.md.
    if (filter.teamId !== undefined) {
      conditions.push("team_id = ?");
      params.push(filter.teamId);
    }
    if (filter.userId !== undefined) {
      conditions.push("user_id = ?");
      params.push(filter.userId);
    }
    if (filter.agentId !== undefined) {
      conditions.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter.taskId !== undefined) {
      conditions.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.timeStartMs !== undefined) {
      conditions.push("timestamp >= ?");
      params.push(filter.timeStartMs);
    }
    if (filter.timeEndMs !== undefined) {
      conditions.push("timestamp <= ?");
      params.push(filter.timeEndMs);
    }

    return { where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "", params };
  }

  /**
   * L1 paginated query for v2 `/atomic/query`.
   * Uses SQL WHERE + LIMIT + OFFSET, no full-table scan.
   */
  queryL1Paginated(filter: L1PaginatedFilter): L1PaginatedResult {
    if (this.degraded) return { rows: [], total: 0 };

    try {
      const conditions: string[] = [];
      const params: SQLInputValue[] = [];

      if (filter.type) {
        conditions.push("type = ?");
        params.push(filter.type);
      }
      if (filter.sessionId) {
        conditions.push("session_id = ?");
        params.push(filter.sessionId);
      }
      // Isolation dimensions.
      if (filter.teamId !== undefined) {
        conditions.push("team_id = ?");
        params.push(filter.teamId);
      }
      if (filter.userId !== undefined) {
        conditions.push("user_id = ?");
        params.push(filter.userId);
      }
      if (filter.agentId !== undefined) {
        conditions.push("agent_id = ?");
        params.push(filter.agentId);
      }
      if (filter.taskId !== undefined) {
        conditions.push("task_id = ?");
        params.push(filter.taskId);
      }
      if (filter.timeStart) {
        conditions.push("updated_time >= ?");
        params.push(filter.timeStart);
      }
      if (filter.timeEnd) {
        conditions.push("updated_time <= ?");
        params.push(filter.timeEnd);
      }

      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      // Count total
      const countSql = `SELECT COUNT(*) AS cnt FROM l1_records ${where}`;
      const countRow = this.db.prepare(countSql).get(...params) as { cnt: number } | undefined;
      const total = countRow?.cnt ?? 0;

      // Fetch page — must include user_id / agent_id so callers can enforce
      // isolation in downstream filters / Coordinator candidate pool.
      const dataSql = `SELECT record_id, content, type, priority, scene_name, session_key, session_id, team_id, task_id, project_key, project_hash, user_id, agent_id, version, timestamp_str, timestamp_start, timestamp_end, created_time, updated_time, metadata_json, source_message_ids FROM l1_records ${where} ORDER BY updated_time DESC LIMIT ? OFFSET ?`;
      const rawRows = this.db.prepare(dataSql).all(...params, filter.limit, filter.offset) as unknown as Array<
        Omit<L1RecordRow, "source_message_ids"> & { source_message_ids?: string | null }
      >;
      const rows: L1RecordRow[] = rawRows.map((r) => ({ ...r, source_message_ids: parseIdList(r.source_message_ids) }));

      return { rows, total };
    } catch (err) {
      this.logger?.warn(`[sqlite] queryL1Paginated failed: ${err instanceof Error ? err.message : String(err)}`);
      return { rows: [], total: 0 };
    }
  }

  /**
   * Delete all L0 messages belonging to a session.
   * Returns the count of actually deleted rows.
   */
  deleteL0BySession(sessionId: string, filter?: IsolationFilter): number {
    // 空 sessionId 会匹配所有 session_key/session_id 为空的历史 legacy 行，
    // 造成远超预期的删除范围。空 session 不是有效删除目标，直接拒绝。
    const sessionIdTrimmed = (sessionId ?? "").trim();
    if (!sessionIdTrimmed) {
      throw new Error("[sqlite] deleteL0BySession requires a non-empty sessionId");
    }

    if (this.degraded) return 0;

    try {
      // 必须把 rowMatchesIsolation 会检查的**所有**列都取出来
      // （team_id / task_id 早期漏取，导致带 teamId 的 isolation filter
      // 永远判不匹配 → 按session 删除恒返回 0）。
      // Select inside the transaction so the rowid snapshot cannot drift
      // from the rows actually deleted.
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const rows = this.db.prepare(
          "SELECT rowid, record_id, session_key, session_id, team_id, task_id, user_id, agent_id FROM l0_conversations WHERE session_key = ? OR session_id = ?"
        ).all(sessionIdTrimmed, sessionIdTrimmed) as Array<{
          rowid: number; record_id: string; session_key: string; session_id: string;
          team_id: string; task_id: string; user_id: string; agent_id: string;
        }>;

        if (rows.length === 0) {
          this.db.exec("COMMIT");
          return 0;
        }

        let deletedCount = 0;
        for (const row of rows) {
          if (filter && !rowMatchesIsolation(row, filter)) continue;
          const result = this.db.prepare("DELETE FROM l0_conversations WHERE record_id = ?").run(row.record_id);
          if (((result as any)?.changes ?? 0) <= 0) continue;
          deletedCount++;
          if (this.vecTablesReady) {
            try { this.db.prepare("DELETE FROM l0_vec WHERE record_id = ?").run(row.record_id); } catch { /* vec may not exist */ }
          }
          if (this.ftsAvailable) {
            try { this.deleteFtsForRecord("l0", row.rowid, row.record_id); } catch { /* fts may not exist */ }
          }
        }
        this.db.exec("COMMIT");
        return deletedCount;
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      this.logger?.warn(`[sqlite] deleteL0BySession failed: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
  }

  /**
   * 清空某个 (team, agent) 下的全部 L0 + L1 内容（含向量 / FTS 附属行）。
   * 不动entity_* / meta_* 资产表 —— 资产 ID 与绑定关系完整保留。
   *
   * sqlite store 不落L2/L3 profile 行（profiles 表只存在于 TCVDB），
   * 所以 profilesDeleted 恒为 0，L2/L3 文件由调用方走 StorageAdapter 清理。
   */
  clearMemoryContent(filter: MemoryContentClearFilter): MemoryContentClearResult {
    const teamId = (filter?.teamId ?? "").trim();
    const agentId = (filter?.agentId ?? "").trim();
    if (!teamId || !agentId) {
      throw new Error("clearMemoryContent requires non-empty teamId and agentId");
    }
    const userId = filter.userId?.trim() || undefined;
    const empty: MemoryContentClearResult = { l0Deleted: 0, l1Deleted: 0, profilesDeleted: 0 };
    if (this.degraded) return empty;

    // 参数绑定，禁止拼接。userId 可选 → 动态追加一段条件 + 一个参数。
    const where = `team_id = ? AND agent_id = ?${userId ? " AND user_id = ?" : ""}`;
    const params: string[] = userId ? [teamId, agentId, userId] : [teamId, agentId];

    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const l0Rows = this.db.prepare(
          `SELECT rowid, record_id FROM l0_conversations WHERE ${where}`,
        ).all(...params) as Array<{ rowid: number; record_id: string }>;
        const l1Rows = this.db.prepare(
          `SELECT rowid, record_id FROM l1_records WHERE ${where}`,
        ).all(...params) as Array<{ rowid: number; record_id: string }>;

        if (l0Rows.length === 0 && l1Rows.length === 0) {
          this.db.exec("COMMIT");
          return empty;
        }

        let l0Deleted = 0;
        for (const row of l0Rows) {
          const res = this.db.prepare("DELETE FROM l0_conversations WHERE record_id = ?").run(row.record_id);
          if (((res as any)?.changes ?? 0) <= 0) continue;
          l0Deleted++;
          if (this.vecTablesReady) {
            try { this.db.prepare("DELETE FROM l0_vec WHERE record_id = ?").run(row.record_id); } catch { /* vec may not exist */ }
          }
          if (this.ftsAvailable) {
            try { this.deleteFtsForRecord("l0", row.rowid, row.record_id); } catch { /* fts may not exist */ }
          }
        }

        let l1Deleted = 0;
        for (const row of l1Rows) {
          const res = this.db.prepare("DELETE FROM l1_records WHERE record_id = ?").run(row.record_id);
          if (((res as any)?.changes ?? 0) <= 0) continue;
          l1Deleted++;
          if (this.vecTablesReady) {
            try { this.db.prepare("DELETE FROM l1_vec WHERE record_id = ?").run(row.record_id); } catch { /* vec may not exist */ }
          }
          if (this.ftsAvailable) {
            try { this.deleteFtsForRecord("l1", row.rowid, row.record_id); } catch { /* fts may not exist */ }
          }
        }

        this.db.exec("COMMIT");
        return { l0Deleted, l1Deleted, profilesDeleted: 0 };
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      this.logger?.warn(`[sqlite] clearMemoryContent failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  private entityId(prefix: string): string {
    return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }

  private jsonArray(value: unknown): string {
    return JSON.stringify(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : []);
  }

  private parseArray(value: unknown): string[] {
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
    if (typeof value !== "string" || !value) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
    } catch {
      return [];
    }
  }

  private teamFromRow(row: any, includeRefs = false): TeamEntity {
    const teamId = String(row.team_id ?? "");
    const ownerUserId = String(row.owner_user_id ?? "");
    const team: TeamEntity = {
      team_id: teamId,
      name: String(row.name ?? ""),
      description: String(row.description ?? "") || undefined,
      owner_user_id: ownerUserId,
      status: (row.status as TeamEntity["status"]) || "active",
      created_at: String(row.created_at ?? ""),
      updated_at: String(row.updated_at ?? ""),
    };
    if (includeRefs) {
      const userIds = new Set<string>(this.parseArray(row.user_ids_json));
      if (ownerUserId) userIds.add(ownerUserId);
      team.user_ids = Array.from(userIds).sort();
      const agentIds = new Set<string>(this.parseArray(row.agent_ids_json));
      const agents = this.db.prepare("SELECT agent_id FROM entity_agents WHERE team_id = ? AND status = 'active' ORDER BY agent_id").all(teamId) as any[];
      for (const agent of agents) agentIds.add(String(agent.agent_id));
      team.agent_ids = Array.from(agentIds).sort();
      team.task_ids = (this.db.prepare("SELECT task_id FROM entity_tasks WHERE team_id = ? ORDER BY task_id").all(teamId) as any[]).map((r) => String(r.task_id));
    }
    return team;
  }

  private userFromRow(row: any, includeDerived = false): UserEntity {
    const userId = String(row.user_id ?? "");
    const user: UserEntity = {
      user_id: userId,
      name: String(row.name ?? ""),
      job_description: String(row.job_description ?? "") || undefined,
      team_ids: [],
      task_ids: [],
      owned_agent_ids: [],
      status: (row.status as UserEntity["status"]) || "active",
      created_at: String(row.created_at ?? ""),
      updated_at: String(row.updated_at ?? ""),
    };
    if (includeDerived) {
      const teams = this.db.prepare("SELECT team_id, owner_user_id, user_ids_json FROM entity_teams WHERE status = 'active'").all() as any[];
      user.team_ids = teams
        .filter((team) => String(team.owner_user_id ?? "") === userId || this.parseArray(team.user_ids_json).includes(userId))
        .map((team) => String(team.team_id))
        .sort();
      const tasks = this.db.prepare("SELECT task_id, creator_user_id, user_ids_json, agent_ids_json FROM entity_tasks ORDER BY task_id").all() as any[];
      const taskIds = new Set<string>();
      const taskAgentIds = new Set<string>();
      for (const task of tasks) {
        const participates = String(task.creator_user_id ?? "") === userId || this.parseArray(task.user_ids_json).includes(userId);
        if (!participates) continue;
        taskIds.add(String(task.task_id));
        for (const agentId of this.parseArray(task.agent_ids_json)) taskAgentIds.add(agentId);
      }
      user.task_ids = Array.from(taskIds).sort();
      user.task_agent_ids = Array.from(taskAgentIds).sort();
      user.owned_agent_ids = (this.db.prepare("SELECT agent_id FROM entity_agents WHERE owner_user_id = ? AND status = 'active' ORDER BY agent_id").all(userId) as any[]).map((r) => String(r.agent_id));
    }
    return user;
  }

  private agentFromRow(row: any, includeDerived = true): AgentEntity {
    const agentId = String(row.agent_id ?? "");
    const agent: AgentEntity = {
      agent_id: agentId,
      team_id: String(row.team_id ?? ""),
      name: String(row.name ?? ""),
      description: String(row.description ?? "") || undefined,
      prompt: String(row.prompt ?? "") || undefined,
      owner_user_id: String(row.owner_user_id ?? "") || undefined,
      visibility: (row.visibility as AgentEntity["visibility"]) || "team",
      status: (row.status as AgentEntity["status"]) || "active",
      created_at: String(row.created_at ?? ""),
      updated_at: String(row.updated_at ?? ""),
    };
    if (includeDerived) {
      const tasks = this.db.prepare("SELECT task_id, agent_ids_json FROM entity_tasks ORDER BY task_id").all() as any[];
      agent.task_ids = tasks.filter((task) => this.parseArray(task.agent_ids_json).includes(agentId)).map((task) => String(task.task_id));
    }
    return agent;
  }

  private taskFromRow(row: any): TaskEntity {
    return {
      task_id: String(row.task_id ?? ""),
      team_id: String(row.team_id ?? ""),
      creator_user_id: String(row.creator_user_id ?? ""),
      title: String(row.title ?? "") || undefined,
      description: String(row.description ?? "") || undefined,
      source_type: (row.source_type as TaskEntity["source_type"]) || "manual",
      source_url: String(row.source_url ?? "") || undefined,
      agent_ids: this.parseArray(row.agent_ids_json),
      user_ids: this.parseArray(row.user_ids_json),
      created_at: String(row.created_at ?? ""),
      updated_at: String(row.updated_at ?? ""),
    };
  }

  createTeam(input: Omit<TeamEntity, "created_at" | "updated_at" | "status" | "user_ids" | "agent_ids" | "task_ids"> & { team_id?: string; status?: TeamEntity["status"] }): TeamEntity {
    const now = new Date().toISOString();
    const id = input.team_id || this.entityId("team");
    this.db.prepare("INSERT INTO entity_teams (team_id, name, description, owner_user_id, user_ids_json, agent_ids_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, input.name, input.description ?? "", input.owner_user_id, this.jsonArray([input.owner_user_id]), this.jsonArray([]), input.status ?? "active", now, now);
    return this.getTeam(id) ?? { team_id: id, name: input.name, owner_user_id: input.owner_user_id, status: input.status ?? "active", created_at: now, updated_at: now };
  }

  getTeam(teamId: string): TeamEntity | null {
    const row = this.db.prepare("SELECT * FROM entity_teams WHERE team_id = ?").get(teamId) as any;
    return row ? this.teamFromRow(row, true) : null;
  }

  updateTeam(teamId: string, patch: Partial<Pick<TeamEntity, "name" | "description" | "owner_user_id" | "user_ids" | "agent_ids" | "status">>): TeamEntity | null {
    const row = this.db.prepare("SELECT * FROM entity_teams WHERE team_id = ?").get(teamId) as any;
    if (!row) return null;
    const current = this.teamFromRow(row, true);
    const ownerUserId = patch.owner_user_id ?? current.owner_user_id;
    const userIds = patch.user_ids !== undefined ? Array.from(new Set([...patch.user_ids, ownerUserId])).sort() : this.parseArray(row.user_ids_json);
    if (ownerUserId && !userIds.includes(ownerUserId)) userIds.push(ownerUserId);
    const agentIds = patch.agent_ids !== undefined ? patch.agent_ids : this.parseArray(row.agent_ids_json);
    const next = { ...current, ...patch, owner_user_id: ownerUserId, updated_at: new Date().toISOString() };
    this.db.prepare("UPDATE entity_teams SET name = ?, description = ?, owner_user_id = ?, user_ids_json = ?, agent_ids_json = ?, status = ?, updated_at = ? WHERE team_id = ?").run(next.name, next.description ?? "", ownerUserId, this.jsonArray(userIds), this.jsonArray(agentIds), next.status, next.updated_at, teamId);
    return this.getTeam(teamId);
  }

  deleteTeams(teamIds: string[]): BatchDeleteResult {
    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of teamIds) {
      const row = this.getTeam(id);
      if (!row) { result.failed.push({ id, reason: "not_found" }); continue; }
      this.updateTeam(id, { status: "archived" });
      result.deleted_ids.push(id);
    }
    return result;
  }

  createUser(input: Pick<UserEntity, "name"> & Partial<Pick<UserEntity, "job_description" | "status">> & { user_id?: string }): UserEntity {
    const now = new Date().toISOString();
    const id = input.user_id || this.entityId("user");
    this.db.prepare("INSERT INTO entity_users (user_id, name, job_description, team_ids_json, task_ids_json, owned_agent_ids_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, input.name, input.job_description ?? "", this.jsonArray([]), this.jsonArray([]), this.jsonArray([]), input.status ?? "active", now, now);
    return this.getUser(id) ?? { user_id: id, name: input.name, team_ids: [], task_ids: [], owned_agent_ids: [], status: input.status ?? "active", created_at: now, updated_at: now };
  }

  getUser(userId: string): UserEntity | null {
    const row = this.db.prepare("SELECT * FROM entity_users WHERE user_id = ?").get(userId) as any;
    return row ? this.userFromRow(row, true) : null;
  }

  updateUser(userId: string, patch: Partial<Pick<UserEntity, "name" | "job_description" | "status">>): UserEntity | null {
    const current = this.getUser(userId);
    if (!current) return null;
    const next = { ...current, ...patch, updated_at: new Date().toISOString() };
    this.db.prepare("UPDATE entity_users SET name = ?, job_description = ?, status = ?, updated_at = ? WHERE user_id = ?").run(next.name, next.job_description ?? "", next.status, next.updated_at, userId);
    return this.getUser(userId);
  }

  deleteUsers(userIds: string[]): BatchDeleteResult {
    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of userIds) {
      if (!this.getUser(id)) { result.failed.push({ id, reason: "not_found" }); continue; }
      this.updateUser(id, { status: "inactive" });
      result.deleted_ids.push(id);
    }
    return result;
  }

  createAgent(input: Omit<AgentEntity, "created_at" | "updated_at" | "status" | "visibility" | "task_ids"> & { agent_id?: string; status?: AgentEntity["status"]; visibility?: AgentEntity["visibility"] }): AgentEntity {
    const now = new Date().toISOString();
    const id = input.agent_id || this.entityId("agent");
    this.db.prepare("INSERT INTO entity_agents (agent_id, team_id, name, description, prompt, owner_user_id, visibility, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, input.team_id, input.name, input.description ?? "", input.prompt ?? "", input.owner_user_id ?? "", input.visibility ?? "team", input.status ?? "active", now, now);
    const team = this.getTeam(input.team_id);
    if (team && !(team.agent_ids ?? []).includes(id)) this.updateTeam(input.team_id, { agent_ids: [...(team.agent_ids ?? []), id] });
    return this.getAgent(id) ?? { agent_id: id, team_id: input.team_id, name: input.name, visibility: input.visibility ?? "team", status: input.status ?? "active", created_at: now, updated_at: now };
  }

  getAgent(agentId: string): AgentEntity | null {
    const row = this.db.prepare("SELECT * FROM entity_agents WHERE agent_id = ?").get(agentId) as any;
    return row ? this.agentFromRow(row) : null;
  }

  updateAgent(agentId: string, patch: Partial<Pick<AgentEntity, "name" | "description" | "prompt" | "owner_user_id" | "visibility" | "status">>): AgentEntity | null {
    const current = this.getAgent(agentId);
    if (!current) return null;
    const next = { ...current, ...patch, updated_at: new Date().toISOString() };
    this.db.prepare("UPDATE entity_agents SET name = ?, description = ?, prompt = ?, owner_user_id = ?, visibility = ?, status = ?, updated_at = ? WHERE agent_id = ?").run(next.name, next.description ?? "", next.prompt ?? "", next.owner_user_id ?? "", next.visibility, next.status, next.updated_at, agentId);
    return this.getAgent(agentId);
  }

  deleteAgents(agentIds: string[]): BatchDeleteResult {
    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of agentIds) {
      if (!this.getAgent(id)) { result.failed.push({ id, reason: "not_found" }); continue; }
      this.updateAgent(id, { status: "inactive" });
      result.deleted_ids.push(id);
    }
    return result;
  }

  createTask(input: Omit<TaskEntity, "created_at" | "updated_at" | "source_type" | "agent_ids" | "user_ids"> & { task_id?: string; source_type?: TaskEntity["source_type"]; agent_ids?: string[]; user_ids?: string[] }): TaskEntity {
    const now = new Date().toISOString();
    const id = input.task_id || this.entityId("task");
    this.db.prepare("INSERT INTO entity_tasks (task_id, team_id, creator_user_id, title, description, source_type, source_url, status, auto_assign_floating_assets, risk_level, agent_ids_json, user_ids_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, input.team_id, input.creator_user_id, input.title ?? "", input.description ?? "", input.source_type ?? "manual", input.source_url ?? "", "pending", 0, "low", this.jsonArray(input.agent_ids), this.jsonArray(input.user_ids), now, now);
    return this.getTask(id) ?? { task_id: id, team_id: input.team_id, creator_user_id: input.creator_user_id, source_type: input.source_type ?? "manual", agent_ids: input.agent_ids ?? [], user_ids: input.user_ids ?? [], created_at: now, updated_at: now };
  }

  getTask(taskId: string): TaskEntity | null {
    const row = this.db.prepare("SELECT * FROM entity_tasks WHERE task_id = ?").get(taskId) as any;
    return row ? this.taskFromRow(row) : null;
  }

  updateTask(taskId: string, patch: Partial<Pick<TaskEntity, "title" | "description" | "source_type" | "source_url" | "agent_ids" | "user_ids">>): TaskEntity | null {
    const current = this.getTask(taskId);
    if (!current) return null;
    const next = { ...current, ...patch, updated_at: new Date().toISOString() };
    this.db.prepare("UPDATE entity_tasks SET title = ?, description = ?, source_type = ?, source_url = ?, agent_ids_json = ?, user_ids_json = ?, updated_at = ? WHERE task_id = ?").run(next.title ?? "", next.description ?? "", next.source_type, next.source_url ?? "", this.jsonArray(next.agent_ids), this.jsonArray(next.user_ids), next.updated_at, taskId);
    return this.getTask(taskId);
  }

  deleteTasks(taskIds: string[]): BatchDeleteResult {
    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of taskIds) {
      if (!this.getTask(id)) { result.failed.push({ id, reason: "not_found" }); continue; }
      this.db.prepare("DELETE FROM entity_tasks WHERE task_id = ?").run(id);
      result.deleted_ids.push(id);
    }
    return result;
  }

  // ── Knowledge entity ──

  private knowledgeFromRow(row: any): KnowledgeEntity {
    return {
      knowledge_id: String(row.knowledge_id ?? ""),
      type: (row.type as KnowledgeType) ?? "wiki",
      service_url: String(row.service_url ?? ""),
      name: String(row.name ?? ""),
      summary: row.summary ?? null,
      team_id: String(row.team_id ?? ""),
      agent_id: String(row.agent_id ?? ""),
      user_id: row.user_id ?? null,
      repo_url: row.repo_url ?? undefined,
      branch: row.branch ?? undefined,
      created_at: String(row.created_at ?? ""),
      updated_at: String(row.updated_at ?? ""),
    };
  }

  createKnowledge(input: Omit<KnowledgeEntity, "created_at" | "updated_at">): KnowledgeEntity {
    const now = new Date().toISOString();
    // Upsert: if knowledge_id exists, update; else insert
    const existing = this.db.prepare("SELECT created_at FROM entity_knowledge WHERE knowledge_id = ?").get(input.knowledge_id) as any;
    if (existing) {
      this.db.prepare(
        "UPDATE entity_knowledge SET type=?, service_url=?, name=?, summary=?, team_id=?, agent_id=?, user_id=?, repo_url=?, branch=?, updated_at=? WHERE knowledge_id=?"
      ).run(input.type, input.service_url, input.name, input.summary ?? null, input.team_id, input.agent_id ?? "", input.user_id ?? null, input.repo_url ?? null, input.branch ?? null, now, input.knowledge_id);
      return this.getKnowledge(input.knowledge_id)!;
    }
    this.db.prepare(
      "INSERT INTO entity_knowledge (knowledge_id, type, service_url, name, summary, team_id, agent_id, user_id, repo_url, branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(input.knowledge_id, input.type, input.service_url, input.name, input.summary ?? null, input.team_id, input.agent_id ?? "", input.user_id ?? null, input.repo_url ?? null, input.branch ?? null, now, now);
    return this.getKnowledge(input.knowledge_id)!;
  }

  getKnowledge(knowledgeId: string): KnowledgeEntity | null {
    const row = this.db.prepare("SELECT * FROM entity_knowledge WHERE knowledge_id = ?").get(knowledgeId) as any;
    return row ? this.knowledgeFromRow(row) : null;
  }

  updateKnowledge(knowledgeId: string, patch: Partial<Pick<KnowledgeEntity, "name" | "summary" | "service_url" | "repo_url" | "branch">>): KnowledgeEntity | null {
    const current = this.getKnowledge(knowledgeId);
    if (!current) return null;
    const now = new Date().toISOString();
    const sets: string[] = ["updated_at = ?"];
    const args: SQLInputValue[] = [now];
    if (patch.name !== undefined) { sets.push("name = ?"); args.push(patch.name); }
    if (patch.summary !== undefined) { sets.push("summary = ?"); args.push(patch.summary); }
    if (patch.service_url !== undefined) { sets.push("service_url = ?"); args.push(patch.service_url); }
    if (patch.repo_url !== undefined) { sets.push("repo_url = ?"); args.push(patch.repo_url); }
    if (patch.branch !== undefined) { sets.push("branch = ?"); args.push(patch.branch); }
    args.push(knowledgeId);
    this.db.prepare(`UPDATE entity_knowledge SET ${sets.join(", ")} WHERE knowledge_id = ?`).run(...args);
    return this.getKnowledge(knowledgeId);
  }

  deleteKnowledge(knowledgeIds: string[], teamId?: string): BatchDeleteResult {
    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of knowledgeIds) {
      const row = this.getKnowledge(id);
      if (!row) { result.failed.push({ id, reason: "not_found" }); continue; }
      if (teamId && row.team_id !== teamId) { result.failed.push({ id, reason: "team_mismatch" }); continue; }
      this.db.prepare("DELETE FROM entity_knowledge WHERE knowledge_id = ?").run(id);
      result.deleted_ids.push(id);
    }
    return result;
  }

  listKnowledge(input: { team_id: string; type?: KnowledgeType; knowledge_ids?: string[]; limit?: number; offset?: number }): KnowledgeListResult {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 1000);
    const offset = Math.max(input.offset ?? 0, 0);
    // knowledge_ids 过滤（Proxy 按 id 批量联查明细）；空数组 → 空结果
    const ids = input.knowledge_ids;
    if (ids && ids.length === 0) return { items: [], total: 0 };
    const idClause = ids && ids.length > 0 ? ` AND knowledge_id IN (${ids.map(() => "?").join(",")})` : "";

    let sql = "SELECT * FROM entity_knowledge WHERE team_id = ?";
    const args: SQLInputValue[] = [input.team_id];
    if (input.type) { sql += " AND type = ?"; args.push(input.type); }
    if (idClause) { sql += idClause; args.push(...ids!); }
    sql += " ORDER BY updated_at DESC LIMIT ? OFFSET ?";
    args.push(limit, offset);
    const rows = this.db.prepare(sql).all(...args) as any[];
    const items = rows.map((r) => this.knowledgeFromRow(r));

    let countSql = "SELECT COUNT(*) as total FROM entity_knowledge WHERE team_id = ?";
    const countArgs: SQLInputValue[] = [input.team_id];
    if (input.type) { countSql += " AND type = ?"; countArgs.push(input.type); }
    if (idClause) { countSql += idClause; countArgs.push(...ids!); }
    const totalRow = this.db.prepare(countSql).get(...countArgs) as any;
    return { items, total: totalRow?.total ?? 0 };
  }

  /**
   * The keyword search statement of one layer for a filter. The clause is part of
   * the statement, so LIMIT counts only rows of the scope. It reads the scope
   * columns of the FTS row. A failed FTS write is only logged while the record is
   * committed, so these columns can be old: the clause is also applied to the
   * scope of the joined record, so a stale FTS row cannot take a place under LIMIT.
   * Each row also carries the scope of its record for a second check.
   */
  private scopedFtsSearch(layer: "l0" | "l1", filter: IsolationFilter | undefined): { statement: StatementSync; params: string[] } {
    const unscoped = layer === "l0" ? this.stmtL0FtsSearch : this.stmtL1FtsSearch;
    const fts = `${layer}_fts`;
    const ftsWhere = buildIsolationWhere(filter, `${fts}.`);
    if (!ftsWhere.clause) return { statement: unscoped, params: ftsWhere.params };
    const recordWhere = buildIsolationWhere(filter, "r.");
    const clause = `${ftsWhere.clause} AND ${recordWhere.clause}`;
    const params = [...ftsWhere.params, ...recordWhere.params];
    const key = `${layer} ${clause}`;
    let statement = this.scopedFtsSearches.get(key);
    if (!statement) {
      const columns = ["team_id", "user_id", "agent_id", "session_id", "task_id", "session_key"]
        .map((c) => `r.${c} AS record_${c}`)
        .join(", ");
      let sql = unscoped.sourceSQL
        .replace(/\bFROM\b/, `, ${columns}\n        FROM`)
        .replace(`WHERE ${fts} MATCH ?`, `WHERE ${fts} MATCH ? AND ${clause}`);
      // The L1 statement already joins its record table.
      if (layer === "l0") {
        sql = sql.replace("FROM l0_fts", "FROM l0_fts\n        LEFT JOIN l0_conversations r ON r.record_id = l0_fts.record_id");
      }
      statement = this.db.prepare(sql);
      this.scopedFtsSearches.set(key, statement);
    }
    return { statement, params };
  }

  /**
   * FTS5 keyword search on L1 records.
   * Returns top-`limit` results sorted by BM25 relevance (highest first).
   *
   * @param ftsQuery  A pre-built FTS5 MATCH expression (from `buildFtsQuery()`).
   * @param limit     Maximum number of results to return.
   *
   * **Fault-tolerant**: returns an empty array on any error.
   */
  searchL1Fts(ftsQuery: string, limit = 20, filter?: IsolationFilter): FtsSearchResult[] {
    if (this.degraded || !this.ftsAvailable) return [];
    try {
      const { statement, params } = this.scopedFtsSearch("l1", filter);
      const rows = statement.all(ftsQuery, ...params, limit) as unknown as Array<ScopeOfRecord & {
        record_id: string;
        content: string;
        type: string;
        priority: number;
        scene_name: string;
        session_key: string;
        session_id: string;
        team_id: string;
        task_id: string;
        user_id: string;
        agent_id: string;
        version: number;
        timestamp_str: string;
        timestamp_start: string;
        timestamp_end: string;
        metadata_json: string;
        project_key: string;
        project_hash: string;
        rank: number;
      }>;

      return rows
        .filter((r) => recordMatchesIsolation(r, filter))
        .map((r) => ({
          record_id: r.record_id,
          content: r.content,
          type: r.type,
          priority: r.priority,
          scene_name: r.scene_name,
          score: bm25RankToScore(r.rank),
          timestamp_str: r.timestamp_str,
          timestamp_start: r.timestamp_start,
          timestamp_end: r.timestamp_end,
          version: r.version ?? 0,
          session_key: r.session_key,
          session_id: r.session_id,
          team_id: r.team_id ?? "",
          task_id: r.task_id ?? "",
          project_key: r.project_key ?? "",
          project_hash: r.project_hash ?? "",
          user_id: r.user_id ?? "",
          agent_id: r.agent_id ?? "",
          metadata_json: r.metadata_json,
        }));
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L1-fts-search] FAILED (non-fatal, returning empty): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * FTS5 keyword search on L0 conversation messages.
   * Returns top-`limit` results sorted by BM25 relevance (highest first).
   *
   * @param ftsQuery  A pre-built FTS5 MATCH expression (from `buildFtsQuery()`).
   * @param limit     Maximum number of results to return.
   *
   * **Fault-tolerant**: returns an empty array on any error.
   */
  searchL0Fts(ftsQuery: string, limit = VectorStore.FTS_DEFAULT_LIMIT, filter?: IsolationFilter): L0FtsSearchResult[] {
    if (this.degraded || !this.ftsAvailable) return [];
    try {
      const { statement, params } = this.scopedFtsSearch("l0", filter);
      const rows = statement.all(ftsQuery, ...params, limit) as unknown as Array<ScopeOfRecord & {
        record_id: string;
        message_text: string;
        session_key: string;
        session_id: string;
        team_id: string;
        task_id: string;
        user_id: string;
        agent_id: string;
        role: string;
        recorded_at: string;
        timestamp: number;
        rank: number;
      }>;

      return rows
        .filter((r) => recordMatchesIsolation(r, filter))
        .map((r) => ({
          record_id: r.record_id,
          session_key: r.session_key,
          session_id: r.session_id,
          team_id: r.team_id ?? "",
          task_id: r.task_id ?? "",
          user_id: r.user_id ?? "",
          agent_id: r.agent_id ?? "",
          role: r.role,
          message_text: r.message_text,
          score: bm25RankToScore(r.rank),
          recorded_at: r.recorded_at,
          timestamp: r.timestamp ?? 0,
        }));
    } catch (err) {
      this.logger?.warn(
        `${TAG} [L0-fts-search] FAILED (non-fatal, returning empty): ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  // ── FTS5 migration & rebuild ──────────────────────────────────────────────

  /**
   * Detect old FTS5 v1 schema (no `content_original` column) and drop the
   * tables so they can be recreated with the v2 schema.
   *
   * FTS5 virtual tables do NOT support `ALTER TABLE ADD COLUMN`, so the only
   * migration path is DROP + recreate + repopulate.
   *
   * @returns `true` if migration was performed (= FTS index needs rebuilding).
   * @internal
   */
  private migrateFtsTablesIfNeeded(): boolean {
    try {
      // Check if l1_fts exists at all
      const l1Exists = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='l1_fts'")
        .get();
      if (!l1Exists) {
        // Fresh install — tables will be created with v2 schema.
        // Still need rebuild if there's existing data in l1_records.
        const hasData = this.db.prepare("SELECT 1 FROM l1_records LIMIT 1").get();
        return !!hasData;
      }

      // Check if the v2 column `content_original` exists.
      // FTS5 tables appear in pragma_table_info with their column names.
      const cols = this.db
        .prepare("SELECT name FROM pragma_table_info('l1_fts')")
        .all() as Array<{ name: string }>;
      const hasV2Col = cols.some((c) => c.name === "content_original");
      // v3 marker: isolation columns added (user_id / agent_id).
      const hasV3Col = cols.some((c) => c.name === "user_id")
        && cols.some((c) => c.name === "agent_id");
      const hasV4Col = cols.some((c) => c.name === "version");
      const hasV5Col = cols.some((c) => c.name === "task_id");

      if (hasV2Col && hasV3Col && hasV4Col && hasV5Col) {
        return false; // Already current — no migration needed
      }

      // Migrate forward. FTS5 has no ALTER ADD COLUMN, so any forward step
      // means DROP both FTS tables and rely on rebuildFtsIndex() to repopulate
      // from l0_conversations / l1_records (which now carry user_id/agent_id
      // after the L0/L1 schema migration above).
      if (!hasV2Col) {
        this.logger?.info(`${TAG} Migrating FTS5 tables v1 → v3 (jieba + tenancy isolation)`);
      } else if (!hasV3Col) {
        this.logger?.info(`${TAG} Migrating FTS5 tables v2 → v3 (add user_id / agent_id columns)`);
      } else if (!hasV4Col) {
        this.logger?.info(`${TAG} Migrating FTS5 tables v3 → v4 (add version column)`);
      } else if (!hasV5Col) {
        this.logger?.info(`${TAG} Migrating FTS5 tables v4 → v5 (add task_id column)`);
      }
      this.db.exec("DROP TABLE IF EXISTS l1_fts");
      this.db.exec("DROP TABLE IF EXISTS l0_fts");
      return true;
    } catch (err) {
      this.logger?.warn(
        `${TAG} FTS migration check failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * Rebuild the FTS5 index from scratch by reading all records from the
   * metadata tables and re-inserting them with jieba-segmented text.
   *
   * Called automatically after:
   *  - Schema migration from v1 to v2
   *  - Fresh table creation when existing data exists
   *
   * Safe to call multiple times (idempotent — clears FTS tables first).
   */
  rebuildFtsIndex(): void {
    if (!this.ftsAvailable) return;

    try {
      this.logger?.info(`${TAG} Rebuilding FTS5 index with jieba segmentation…`);

      // ── Rebuild L1 FTS ──
      // Clear existing FTS data
      this.db.exec("DELETE FROM l1_fts");

      // Read all L1 records from metadata table.
      // Include user_id / agent_id so the rebuilt FTS rows carry isolation info.
      const l1Rows = this.db
        .prepare(`
          SELECT rowid, record_id, content, type, priority, scene_name,
                 session_key, session_id, team_id, task_id, user_id, agent_id, version,
                 timestamp_str, timestamp_start, timestamp_end, metadata_json
          FROM l1_records
        `)
        .all() as Array<{
          rowid: number;
          record_id: string;
          content: string;
          type: string;
          priority: number;
          scene_name: string;
          session_key: string;
          session_id: string;
          team_id: string;
          task_id: string;
          user_id: string;
          agent_id: string;
          version: number;
          timestamp_str: string;
          timestamp_start: string;
          timestamp_end: string;
          metadata_json: string;
        }>;

      let l1Count = 0;
      for (const r of l1Rows) {
        try {
          this.insertFtsAligned("l1", this.asRowid(r.rowid), [
            tokenizeForFts(r.content),  // content — segmented
            r.content,                   // content_original — raw
            r.record_id,
            r.type,
            r.priority,
            r.scene_name,
            r.session_key,
            r.session_id || DEFAULT_ISOLATION_ID,
            r.team_id || "",
            r.task_id || "",
            r.user_id || DEFAULT_ISOLATION_ID,
            r.agent_id || DEFAULT_ISOLATION_ID,
            r.version ?? 0,
            r.timestamp_str,
            r.timestamp_start,
            r.timestamp_end,
            r.metadata_json,
          ]);
          l1Count++;
        } catch (err) {
          this.logger?.warn?.(
            `${TAG} FTS rebuild skip L1 ${r.record_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // ── Rebuild L0 FTS ──
      this.db.exec("DELETE FROM l0_fts");

      const l0Rows = this.db
        .prepare(`
          SELECT rowid, record_id, message_text, session_key, session_id, team_id, task_id, user_id, agent_id,
                 role, recorded_at, timestamp
          FROM l0_conversations
        `)
        .all() as Array<{
          rowid: number;
          record_id: string;
          message_text: string;
          session_key: string;
          session_id: string;
          team_id: string;
          task_id: string;
          user_id: string;
          agent_id: string;
          role: string;
          recorded_at: string;
          timestamp: number;
        }>;

      let l0Count = 0;
      for (const r of l0Rows) {
        try {
          this.insertFtsAligned("l0", this.asRowid(r.rowid), [
            tokenizeForFts(r.message_text),  // message_text — segmented
            r.message_text,                   // message_text_original — raw
            r.record_id,
            r.session_key,
            r.session_id,
            r.team_id ?? "",
            r.task_id ?? "",
            r.user_id ?? "",
            r.agent_id ?? "",
            r.role,
            r.recorded_at,
            r.timestamp,
          ]);
          l0Count++;
        } catch (err) {
          this.logger?.warn?.(
            `${TAG} FTS rebuild skip L0 ${r.record_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      this.logger?.info(
        `${TAG} FTS5 rebuild complete: L1=${l1Count}/${l1Rows.length}, L0=${l0Count}/${l0Rows.length}`,
      );
    } catch (err) {
      this.logger?.warn(
        `${TAG} FTS5 rebuild failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ============================
  // IMemoryStore interface implementation
  // ============================

  /** Query the store's search capabilities. */
  getCapabilities(): StoreCapabilities {
    return {
      vectorSearch: this.vecTablesReady,
      ftsSearch: this.ftsAvailable,
      nativeHybridSearch: false,
      sparseVectors: false,
      profileRows: false,
    };
  }

  // ─────────────────────────────────────────────────────────
  // Memory Audit (修改审计)
  // ─────────────────────────────────────────────────────────

  appendAudit(entry: AuditEntry): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO memory_audit
        (audit_id, record_id, layer, action,
         team_id, agent_id, user_id, task_id,
         version, updated_at_ms, request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      entry.audit_id,
      entry.record_id,
      entry.layer,
      entry.action,
      entry.team_id ?? null,
      entry.agent_id ?? null,
      entry.user_id ?? null,
      entry.task_id ?? null,
      entry.version,
      entry.updated_at_ms,
      entry.request_id ?? null,
    );
  }

  queryAudit(filter: AuditQueryFilter): AuditEntry[] {
    const conds: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.record_id !== undefined) { conds.push("record_id = ?"); args.push(filter.record_id); }
    if (filter.layer !== undefined)     { conds.push("layer = ?");     args.push(filter.layer); }
    if (filter.action !== undefined)    { conds.push("action = ?");    args.push(filter.action); }
    if (filter.team_id !== undefined)   { conds.push("team_id = ?");   args.push(filter.team_id); }
    if (filter.agent_id !== undefined)  { conds.push("agent_id = ?");  args.push(filter.agent_id); }
    if (filter.user_id !== undefined)   { conds.push("user_id = ?");   args.push(filter.user_id); }
    if (filter.task_id !== undefined)   { conds.push("task_id = ?");   args.push(filter.task_id); }
    if (filter.since_ms !== undefined)  { conds.push("updated_at_ms >= ?"); args.push(filter.since_ms); }
    if (filter.until_ms !== undefined)  { conds.push("updated_at_ms <= ?"); args.push(filter.until_ms); }

    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
    const offset = Math.max(filter.offset ?? 0, 0);

    const sql = `
      SELECT audit_id, record_id, layer, action,
             team_id, agent_id, user_id, task_id,
             version, updated_at_ms, request_id
      FROM memory_audit
      ${where}
      ORDER BY updated_at_ms DESC, audit_id DESC
      LIMIT ? OFFSET ?
    `;
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...args, limit, offset) as Array<{
      audit_id: string;
      record_id: string;
      layer: "L1" | "L2" | "L3";
      action: "update" | "delete";
      team_id: string | null;
      agent_id: string | null;
      user_id: string | null;
      task_id: string | null;
      version: number;
      updated_at_ms: number;
      request_id: string | null;
    }>;
    return rows.map((r) => ({
      audit_id: r.audit_id,
      record_id: r.record_id,
      layer: r.layer,
      action: r.action,
      team_id: r.team_id ?? undefined,
      agent_id: r.agent_id ?? undefined,
      user_id: r.user_id ?? undefined,
      task_id: r.task_id ?? undefined,
      version: r.version,
      updated_at_ms: r.updated_at_ms,
      request_id: r.request_id ?? undefined,
    }));
  }

  // ─────────────────────────────────────────────────────────
  // Memory Generation Provenance References
  // ─────────────────────────────────────────────────────────

  upsertMemoryGenerationRefs(records: MemoryGenerationRefRecord[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO memory_generation_refs
        (generation_ref_id, layer, memory_id, generation_id, generation_log_id,
         generation_log_key, memory_prompt_id, memory_prompt_version,
         memory_prompt_source, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(generation_ref_id) DO UPDATE SET
        memory_id=excluded.memory_id,
        generation_id=excluded.generation_id,
        generation_log_id=excluded.generation_log_id,
        generation_log_key=excluded.generation_log_key,
        memory_prompt_id=excluded.memory_prompt_id,
        memory_prompt_version=excluded.memory_prompt_version,
        memory_prompt_source=excluded.memory_prompt_source,
        created_at_ms=excluded.created_at_ms
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const record of records) {
        stmt.run(
          record.generation_ref_id, record.layer, record.memory_id,
          record.generation_id, record.generation_log_id, record.generation_log_key,
          record.memory_prompt_id, record.memory_prompt_version,
          record.memory_prompt_source, record.created_at_ms,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getMemoryGenerationRef(layer: MemoryGenerationLayer, memoryId: string): MemoryGenerationRefRecord | null {
    const id = buildMemoryGenerationRefId(layer, memoryId);
    return (this.db.prepare(
      "SELECT * FROM memory_generation_refs WHERE generation_ref_id = ? AND layer = ? AND memory_id = ?",
    ).get(id, layer, memoryId) as unknown as MemoryGenerationRefRecord | undefined) ?? null;
  }

  // ─────────────────────────────────────────────────────────
  // LLM call log
  // ─────────────────────────────────────────────────────────

  private readonly modelCalls: ModelCallFile;

  keepModelCall(record: ModelCallRecord): void {
    this.modelCalls.keep(record);
  }

  deleteModelCalls(kind: ModelCallDeletion, ids: string[], options: ModelCallDeletionOptions): Promise<void> {
    return this.modelCalls.delete(kind, ids, options);
  }

  endModelCallDeletion(kind: ModelCallOwner, removed: string[], kept: string[], open?: string[]): void {
    this.modelCalls.end(kind, removed, kept, open);
  }

  modelCallState(): "on" | "stopped_low_disk" {
    return this.modelCalls.state();
  }

  openModelCallMarks(): ModelCallMark[] {
    return this.modelCalls.openMarks();
  }

  insertLlmCall(r: LlmCallRecord): void {
    this.db.prepare(`
      INSERT INTO llm_calls
        (id, instance_id, created_at_ms, finished_at_ms, latency_ms, stage, trace_name, model,
         team_id, agent_id, user_id, session_id, project_hash, generation_id, outcome, timeout_ms,
         prompt_chars, error_kind, error_class, http_status, provider_error_type, provider_error_code,
         retry_after_ms, sdk_attempts, error_message, response_excerpt, verdict, reply, reply_truncated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      r.id, r.instance_id, r.created_at_ms, r.finished_at_ms, r.latency_ms, r.stage, r.trace_name, r.model,
      r.team_id, r.agent_id, r.user_id, r.session_id, r.project_hash, r.generation_id, r.outcome, r.timeout_ms,
      r.prompt_chars, r.error_kind, r.error_class, r.http_status, r.provider_error_type, r.provider_error_code,
      r.retry_after_ms, r.sdk_attempts, r.error_message, r.response_excerpt, r.verdict, r.reply, r.reply_truncated ? 1 : 0,
    );
  }

  pruneLlmCalls(olderThanMs: number): number {
    return Number(this.db.prepare("DELETE FROM llm_calls WHERE created_at_ms < ?").run(olderThanMs).changes);
  }

  private llmCallWhere(f: Pick<LlmCallListFilter, "instanceId" | "stage" | "teamId" | "agentId" | "startTimeMs" | "endTimeMs"> & Partial<LlmCallListFilter>): { sql: string; args: Array<string | number> } {
    const where: string[] = ["created_at_ms >= ?", "created_at_ms <= ?"];
    const args: Array<string | number> = [f.startTimeMs, f.endTimeMs];
    const eq = (col: string, v: string | undefined) => { if (v) { where.push(`${col} = ?`); args.push(v); } };
    eq("instance_id", f.instanceId); eq("stage", f.stage); eq("team_id", f.teamId); eq("agent_id", f.agentId);
    eq("outcome", f.outcome); eq("error_kind", f.errorKind); eq("generation_id", f.generationId);
    return { sql: where.join(" AND "), args };
  }

  listLlmCalls(filter: LlmCallListFilter): LlmCallRecord[] {
    const { sql, args } = this.llmCallWhere(filter);
    let full = sql;
    if (filter.before) {
      full += " AND (created_at_ms < ? OR (created_at_ms = ? AND id < ?))";
      args.push(filter.before.createdAtMs, filter.before.createdAtMs, filter.before.id);
    }
    const rows = this.db.prepare(
      `SELECT * FROM llm_calls WHERE ${full} ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
    ).all(...args, filter.limit) as Array<Record<string, unknown>>;
    const str = (v: unknown) => String(v ?? "");
    const num = (v: unknown) => Number(v ?? 0);
    return rows.map((row) => ({
      id: str(row.id), instance_id: str(row.instance_id), created_at_ms: num(row.created_at_ms),
      finished_at_ms: num(row.finished_at_ms), latency_ms: num(row.latency_ms), stage: str(row.stage),
      trace_name: str(row.trace_name), model: str(row.model), team_id: str(row.team_id), agent_id: str(row.agent_id),
      user_id: str(row.user_id), session_id: str(row.session_id), project_hash: str(row.project_hash),
      generation_id: str(row.generation_id), outcome: row.outcome as LlmCallRecord["outcome"],
      timeout_ms: num(row.timeout_ms), prompt_chars: num(row.prompt_chars), error_kind: str(row.error_kind),
      error_class: str(row.error_class), http_status: num(row.http_status),
      provider_error_type: str(row.provider_error_type), provider_error_code: str(row.provider_error_code),
      retry_after_ms: num(row.retry_after_ms), sdk_attempts: num(row.sdk_attempts),
      error_message: str(row.error_message), response_excerpt: str(row.response_excerpt),
      verdict: str(row.verdict), reply: str(row.reply), reply_truncated: num(row.reply_truncated) === 1,
    }));
  }

  statsLlmCalls(filter: LlmCallStatsFilter): LlmCallStatsGroup[] {
    const key = {
      error_kind: "COALESCE(NULLIF(error_kind,''),'none')",
      http_status: "CASE WHEN http_status = 0 THEN 'none' ELSE CAST(http_status AS TEXT) END",
      provider_error_code: "COALESCE(NULLIF(provider_error_code,''),'none')",
      stage: "COALESCE(NULLIF(stage,''),'none')",
      model: "COALESCE(NULLIF(model,''),'none')",
      day: "strftime('%Y-%m-%d', created_at_ms / 1000, 'unixepoch')",
      outcome: "outcome",
    }[filter.groupBy];
    const { sql, args } = this.llmCallWhere(filter);
    const rows = this.db.prepare(`
      WITH f AS (SELECT id, created_at_ms, ${key} AS k FROM llm_calls WHERE ${sql})
      SELECT k, COUNT(*) AS c, MIN(created_at_ms) AS first_seen, MAX(created_at_ms) AS last_seen,
             (SELECT id FROM f f2 WHERE f2.k = f.k ORDER BY created_at_ms DESC, id DESC LIMIT 1) AS example_id
      FROM f GROUP BY k ORDER BY c DESC, k ASC
    `).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      key: String(r.k), count: Number(r.c), first_seen_ms: Number(r.first_seen),
      last_seen_ms: Number(r.last_seen), example_id: String(r.example_id),
    }));
  }

  // ─────────────────────────────────────────────────────────
  // Custom Memory Prompt
  // ─────────────────────────────────────────────────────────

  countMemoryPrompts(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS total FROM memory_prompts").get() as { total: number };
    return Number(row?.total ?? 0);
  }

  createMemoryPrompt(record: MemoryPromptRecord): MemoryPromptRecord {
    this.db.prepare(`
      INSERT INTO memory_prompts
        (memory_prompt_id, name, layer, prompt, version, status,
         created_by, updated_by, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.memory_prompt_id, record.name, record.layer, record.prompt,
      record.version, record.status, record.created_by ?? null,
      record.updated_by ?? null, record.created_at_ms, record.updated_at_ms,
    );
    return record;
  }

  getMemoryPrompts(ids: string[]): MemoryPromptRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    return this.db.prepare(
      `SELECT * FROM memory_prompts WHERE memory_prompt_id IN (${placeholders})`,
    ).all(...ids) as unknown as MemoryPromptRecord[];
  }

  listMemoryPrompts(filter: MemoryPromptListFilter): MemoryPromptRecord[] {
    const conds = ["status = 'active'"];
    const args: SQLInputValue[] = [];
    if (filter.layer) { conds.push("layer = ?"); args.push(filter.layer); }
    const order = filter.timeOrder === "asc" ? "ASC" : "DESC";
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    return this.db.prepare(`
      SELECT * FROM memory_prompts
      WHERE ${conds.join(" AND ")}
      ORDER BY updated_at_ms ${order}, memory_prompt_id ${order}
      LIMIT ? OFFSET ?
    `).all(...args, limit, offset) as unknown as MemoryPromptRecord[];
  }

  updateMemoryPrompt(
    id: string,
    patch: { name?: string; prompt?: string; updated_by?: string; updated_at_ms: number },
  ): MemoryPromptRecord | null {
    const current = this.getMemoryPrompts([id])[0];
    if (!current || current.status !== "active") return null;
    const sameName = patch.name === undefined || patch.name === current.name;
    const samePrompt = patch.prompt === undefined || patch.prompt === current.prompt;
    if (sameName && samePrompt) return current;

    const sets = ["version = version + 1", "updated_at_ms = ?", "updated_by = ?"];
    const args: SQLInputValue[] = [patch.updated_at_ms, patch.updated_by ?? null];
    if (patch.name !== undefined) { sets.push("name = ?"); args.push(patch.name); }
    if (patch.prompt !== undefined) { sets.push("prompt = ?"); args.push(patch.prompt); }
    args.push(id);
    const result = this.db.prepare(
      `UPDATE memory_prompts SET ${sets.join(", ")} WHERE memory_prompt_id = ? AND status = 'active'`,
    ).run(...args);
    if (Number(result.changes ?? 0) === 0) return null;
    return this.getMemoryPrompts([id])[0] ?? null;
  }

  getMemoryPromptSettings(ids: string[]): MemoryPromptSettingRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    return this.db.prepare(
      `SELECT * FROM memory_prompt_settings WHERE setting_id IN (${placeholders})`,
    ).all(...ids) as unknown as MemoryPromptSettingRecord[];
  }

  listMemoryPromptSettings(filter: MemoryPromptSettingListFilter): MemoryPromptSettingRecord[] {
    const conds: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.memoryPromptId) { conds.push("memory_prompt_id = ?"); args.push(filter.memoryPromptId); }
    if (filter.targetType) { conds.push("target_type = ?"); args.push(filter.targetType); }
    if (filter.teamId) { conds.push("team_id = ?"); args.push(filter.teamId); }
    if (filter.agentId) { conds.push("agent_id = ?"); args.push(filter.agentId); }
    if (filter.layer) { conds.push("layer = ?"); args.push(filter.layer); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const order = filter.timeOrder === "asc" ? "ASC" : "DESC";
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    return this.db.prepare(`
      SELECT * FROM memory_prompt_settings ${where}
      ORDER BY updated_at_ms ${order}, setting_id ${order}
      LIMIT ? OFFSET ?
    `).all(...args, limit, offset) as unknown as MemoryPromptSettingRecord[];
  }

  upsertMemoryPromptSettings(
    records: MemoryPromptSettingRecord[],
    logs: MemoryPromptSettingLogRecord[],
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = this.db.prepare(`
        INSERT INTO memory_prompt_settings
          (setting_id, target_type, team_id, agent_id, layer, memory_prompt_id, updated_by, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(setting_id) DO UPDATE SET
          target_type=excluded.target_type, team_id=excluded.team_id,
          agent_id=excluded.agent_id, layer=excluded.layer,
          memory_prompt_id=excluded.memory_prompt_id, updated_by=excluded.updated_by,
          updated_at_ms=excluded.updated_at_ms
      `);
      for (const record of records) {
        upsert.run(
          record.setting_id, record.target_type, record.team_id ?? null,
          record.agent_id ?? null, record.layer, record.memory_prompt_id,
          record.updated_by ?? null, record.updated_at_ms,
        );
      }
      this.insertMemoryPromptSettingLogs(logs);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  clearMemoryPromptSettings(ids: string[], logs: MemoryPromptSettingLogRecord[]): void {
    if (ids.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const del = this.db.prepare("DELETE FROM memory_prompt_settings WHERE setting_id = ?");
      for (const id of ids) del.run(id);
      this.insertMemoryPromptSettingLogs(logs);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private insertMemoryPromptSettingLogs(logs: MemoryPromptSettingLogRecord[]): void {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO memory_prompt_setting_logs
        (setting_log_id, target_type, team_id, agent_id, layer, action, reason,
         before_memory_prompt_id, after_memory_prompt_id, operator_id, operated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const log of logs) {
      insert.run(
        log.setting_log_id, log.target_type, log.team_id ?? null,
        log.agent_id ?? null, log.layer, log.action, log.reason,
        log.before_memory_prompt_id ?? null, log.after_memory_prompt_id ?? null,
        log.operator_id ?? null, log.operated_at_ms,
      );
    }
  }

  deleteMemoryPrompts(ids: string[], operatorId?: string): {
    deleted_prompt_ids: string[];
    cleared_settings: Record<MemoryPromptTargetType, number>;
  } {
    const prompts = this.getMemoryPrompts(ids);
    if (prompts.length !== ids.length) return { deleted_prompt_ids: [], cleared_settings: { instance: 0, team: 0, agent: 0 } };
    const cleared: Record<MemoryPromptTargetType, number> = { instance: 0, team: 0, agent: 0 };
    const placeholders = ids.map(() => "?").join(",");
    const settings = this.db.prepare(
      `SELECT * FROM memory_prompt_settings WHERE memory_prompt_id IN (${placeholders})`,
    ).all(...ids) as unknown as MemoryPromptSettingRecord[];
    const now = Date.now();
    const logs: MemoryPromptSettingLogRecord[] = settings.map((setting) => {
      cleared[setting.target_type] += 1;
      return {
        setting_log_id: `mpsl:delete:${setting.setting_id}:${setting.memory_prompt_id}`,
        target_type: setting.target_type,
        team_id: setting.team_id,
        agent_id: setting.agent_id,
        layer: setting.layer,
        action: "clear",
        reason: "prompt_deleted",
        before_memory_prompt_id: setting.memory_prompt_id,
        operator_id: operatorId,
        operated_at_ms: now,
      };
    });

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`UPDATE memory_prompts SET status = 'deleting' WHERE memory_prompt_id IN (${placeholders})`).run(...ids);
      this.db.prepare(`DELETE FROM memory_prompt_settings WHERE memory_prompt_id IN (${placeholders})`).run(...ids);
      this.insertMemoryPromptSettingLogs(logs);
      this.db.prepare(`DELETE FROM memory_prompts WHERE memory_prompt_id IN (${placeholders})`).run(...ids);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { deleted_prompt_ids: ids, cleared_settings: cleared };
  }

  queryMemoryPromptSettingLogs(filter: MemoryPromptSettingLogFilter): MemoryPromptSettingLogRecord[] {
    const conds: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.memoryPromptId) {
      conds.push("(before_memory_prompt_id = ? OR after_memory_prompt_id = ?)");
      args.push(filter.memoryPromptId, filter.memoryPromptId);
    }
    if (filter.teamId) { conds.push("team_id = ?"); args.push(filter.teamId); }
    if (filter.agentId) { conds.push("agent_id = ?"); args.push(filter.agentId); }
    if (filter.action) { conds.push("action = ?"); args.push(filter.action); }
    if (filter.startTimeMs !== undefined) { conds.push("operated_at_ms >= ?"); args.push(filter.startTimeMs); }
    if (filter.endTimeMs !== undefined) { conds.push("operated_at_ms <= ?"); args.push(filter.endTimeMs); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const order = filter.timeOrder === "asc" ? "ASC" : "DESC";
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
    const offset = Math.max(filter.offset ?? 0, 0);
    return this.db.prepare(`
      SELECT * FROM memory_prompt_setting_logs ${where}
      ORDER BY operated_at_ms ${order}, setting_log_id ${order}
      LIMIT ? OFFSET ?
    `).all(...args, limit, offset) as unknown as MemoryPromptSettingLogRecord[];
  }

  /**
   * Close the database connection.
   * Should be called on shutdown. Idempotent — safe to call multiple times.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Every write checks this: one that comes after the close is skipped instead of reaching the closed file.
    this.degraded = true;
    this.modelCalls.close();
    try {
      this.db.close();
    } catch (err) {
      this.logger?.warn?.(
        `${TAG} Error closing database: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
