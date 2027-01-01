/**
 * Pipeline factory: shared infrastructure for creating and wiring
 * MemoryPipelineManager instances with VectorStore, EmbeddingService,
 * L1 runner, L2 runner, L3 runner, and persister.
 *
 * Used by both:
 * - `index.ts` (live plugin runtime)
 * - `seed-runtime.ts` (standalone seed CLI command)
 *
 * This avoids duplicating VectorStore init, L1/L2/L3 extraction logic,
 * persister wiring, and destroy sequences across multiple callers.
 */

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { MemoryTdaiConfig } from "../config.js";
import { MemoryPipelineManager } from "./pipeline-manager.js";
import type { L2Runner } from "./pipeline-manager.js";
import { SessionFilter } from "./session-filter.js";
import { extractL1Memories } from "../core/record/l1-extractor.js";
import type { L1ExtractionResult } from "../core/record/l1-extractor.js";
import { classifyL1Failure } from "../core/record/l1-failure.js";
import type { L1FailureClass } from "../core/record/l1-failure.js";
import { readConversationMessagesGroupedBySessionId } from "../core/conversation/l0-recorder.js";
import type { ConversationMessage } from "../core/conversation/l0-recorder.js";
import { CheckpointManager } from "./checkpoint.js";
import type { L1FailureState, L1QuarantineRecord, PipelineSessionState, RunnerSessionState } from "./checkpoint.js";
import { createStoreBundle } from "../core/store/factory.js";
import type { IMemoryStore, ProfileRecord } from "../core/store/types.js";
import { memoryPromptResolveKey, resolveMemoryPrompts } from "../core/memory-prompt/resolver.js";
import {
  buildGenerationLogIdentity,
  buildGenerationProvenance,
  buildPromptGenerationRef,
  MemoryGenerationLogStore,
} from "../core/memory-generation-log/store.js";
import {
  buildMemoryGenerationRefId,
  generationSessionRows,
  type MemoryGenerationLog,
  type MemoryGenerationStatus,
} from "../core/memory-generation-log/types.js";
import { generationLogErrorText, writeGenerationProvenanceBestEffort } from "../core/memory-generation-log/best-effort.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StoragePaths } from "../core/storage/types.js";
import { parseSceneBlock } from "../core/scene/scene-format.js";
import { stripSceneNavigation } from "../core/scene/scene-navigation.js";
import type { EmbeddingService } from "../core/store/embedding.js";
import {
  readManifest,
  writeManifest,
  buildStoreInfo,
  diffStoreBinding,
  type Manifest,
} from "./manifest.js";
import { SceneExtractor } from "../core/scene/scene-extractor.js";
import { PersonaTrigger } from "../core/persona/persona-trigger.js";
import { PersonaGenerator } from "../core/persona/persona-generator.js";
import { backupPersonaFile } from "../core/persona/persona-backup.js";
import {
  evaluateL3JevGate,
  JEV_PROMPT_VERSION,
  summarizeSceneDiff,
  type L3JevExecutionContext,
  type L3GenerationReport,
  type L2SceneDiffDiagnostic,
} from "../core/persona/jev-gate.js";
import { emitJevDiagnostic } from "../core/persona/jev-diagnostics.js";
import {
  DEFAULT_PROFILE_SCOPE,
  buildProfileIsolationScope,
  parseProfileIsolationScope,
  type ProfileIsolation,
  type ProfileScopeOptions,
} from "../core/profile/profile-scope.js";
import {
  pullProfilesToLocal,
  listLocalProfiles,
  syncLocalProfilesToStore,
} from "../core/profile/profile-sync.js";
import { createScopedStorageAdapter, scopeProfileStorageView, StorageAdapter } from "../core/storage/adapter.js";
import { createAllProjectsSceneView, createProjectScopedStorage, listProjectHashes } from "../core/storage/project-scoped-storage.js";
import { isProjectHash, projectSceneFilenamePrefix } from "../core/storage/project-paths.js";
import type { Logger } from "../core/types.js";
import { MAX_PROVIDER_PAUSE_MS, providerResetAfterMs } from "../core/report/provider-pause.js";

const TAG = "[memory-tdai] [pipeline-factory]";

// ============================
// L1 batch sizing constants
// ============================
//
// Each L1 run consumes at most `L1_BATCH_PROCESS` L0 rows past the cursor.
// The runner over-fetches `L1_BATCH_QUERY` (= 2 * L1_BATCH_PROCESS) rows so
// it can detect backlog from the query result without an extra round-trip:
//   - returned R == L1_BATCH_QUERY → DB very likely has many more rows;
//     pipeline-manager / executor immediately enqueues the next L1 round.
//   - L1_BATCH_PROCESS < R < L1_BATCH_QUERY → small tail; pipeline-manager
//     defers via the existing l1Idle timer (reuses the standard idle path).
//   - R <= L1_BATCH_PROCESS → fully consumed; nothing to do.
//
// Constants live here because both the standalone runner (this file) and
// the service-mode worker (gateway/server.ts) depend on the same
// over-fetch-by-1x semantic to recognize backlog.
// Aligned with l1-extractor's maxMessagesPerExtraction (default 10) so that
// every L0 row in the batch is seen by the LLM as a "new" message.
// Previous value of 20 caused the extractor's slice(-10) to silently
// truncate the first 5 rows per batch. Trade-off: drain rounds double
// under backlog, but zero data loss.
export const L1_BATCH_PROCESS = 10;
export const L1_BATCH_QUERY = L1_BATCH_PROCESS * 2;

function supportsProfileSyncWrite(store?: IMemoryStore): boolean {
  return !!(store?.syncProfiles || store?.deleteProfiles);
}

export const PROFILE_L2_KEY_PREFIX = "profile:";

function buildIsolationScope(ctx?: ProfileIsolation): string {
  return buildProfileIsolationScope(ctx);
}

export function buildProfileL2Key(ctx?: ProfileIsolation): string {
  const sourceSession = ctx?.sessionId ? `|session:${encodeURIComponent(ctx.sessionId)}` : "";
  return `${PROFILE_L2_KEY_PREFIX}${buildIsolationScope(ctx)}${sourceSession}`;
}

function parseProfileL2Key(key: string): ProfileIsolation | undefined {
  if (!key.startsWith(PROFILE_L2_KEY_PREFIX)) return undefined;
  return parseProfileIsolationScope(key.slice(PROFILE_L2_KEY_PREFIX.length));
}

function profileStoragePrefixForScope(scope: string): string {
  return `profiles/${encodeURIComponent(scope)}/`;
}

function scopedStorage(storage: StorageAdapter | undefined, ctx?: ProfileIsolation): StorageAdapter | undefined {
  if (!storage) return undefined;
  // rowfs 后端在 scopeProfileStorageView 内改走隔离重绑定（D12 ③），不套键前缀。
  return scopeProfileStorageView(storage, profileStoragePrefixForScope(buildIsolationScope(ctx)), ctx);
}

function scopedStorageForScope(storage: StorageAdapter | undefined, scope: string): StorageAdapter | undefined {
  if (!storage) return undefined;
  if (storage.type === "rowfs") {
    // rowfs: 把 scope 绑进行查询；默认 scope ("global") 解不出维度，
    // undefined = 全集视图（standalone 单租户语义）。
    return scopeProfileStorageView(storage, "", parseProfileIsolationScope(scope));
  }
  if (scope === DEFAULT_PROFILE_SCOPE) return storage;
  return createScopedStorageAdapter(storage, profileStoragePrefixForScope(scope));
}

function scopedDataDir(dataDir: string, ctx?: ProfileIsolation): string {
  return scopedDataDirForScope(dataDir, buildIsolationScope(ctx));
}

function scopedDataDirForScope(dataDir: string, scope: string): string {
  return scope === DEFAULT_PROFILE_SCOPE ? dataDir : path.join(dataDir, "profiles", encodeURIComponent(scope));
}

function profileOptionsForScope(scope: string): ProfileScopeOptions | undefined {
  if (scope === DEFAULT_PROFILE_SCOPE) return undefined;
  return { scope, isolation: parseProfileIsolationScope(scope) };
}

async function discoverProfileScopes(dataDir: string, storage: StorageAdapter | undefined, logger: Logger): Promise<string[]> {
  const scopes = new Set<string>();
  if (storage) {
    try {
      const result = await storage.getBackend().listObjects("profiles/", { recursive: true, maxKeys: 10000 });
      for (const entry of result.entries) {
        const rest = entry.key.startsWith("profiles/") ? entry.key.slice("profiles/".length) : "";
        const encoded = rest.split("/")[0];
        if (encoded) scopes.add(decodeURIComponent(encoded));
      }
    } catch (err) {
      logger.debug?.(`${TAG} [L3] Failed to discover storage profile scopes: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    try {
      const entries = await fs.promises.readdir(path.join(dataDir, "profiles"), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) scopes.add(decodeURIComponent(entry.name));
      }
    } catch {
      // No scoped profiles yet; legacy root mode below handles existing unscoped scene files.
    }
  }
  return Array.from(scopes).sort();
}

// ============================
// Logger interface
// ============================

/** @deprecated Use `Logger` from `../core/types.js` directly. */
export type PipelineLogger = Logger;

// ============================
// Factory options
// ============================

export interface PipelineFactoryOptions {
  /** Plugin data directory (L0, records, scene_blocks, vectors.db, etc.). */
  pluginDataDir: string;
  /** Parsed memory-tdai config. */
  cfg: MemoryTdaiConfig;
  /** OpenClaw config object (needed for LLM calls in L1). */
  openclawConfig: unknown;
  /** Logger instance. */
  logger: PipelineLogger;
  /** Session filter (optional, defaults to empty). */
  sessionFilter?: SessionFilter;
  /** Host-neutral LLM runner for L1 extraction (text-only, enableTools=false). */
  l1LlmRunner?: import("../core/types.js").LLMRunner;
  /** Host-neutral LLM runner for L2/L3 (tool-call enabled, enableTools=true). */
  l2l3LlmRunner?: import("../core/types.js").LLMRunner;
}

// ============================
// Factory result
// ============================

export interface PipelineInstance {
  /** The pipeline scheduler. */
  scheduler: MemoryPipelineManager;
  /** VectorStore (undefined if init failed or degraded). */
  vectorStore: IMemoryStore | undefined;
  /** EmbeddingService (undefined if not configured or init failed). */
  embeddingService: EmbeddingService | undefined;
  /**
   * Destroy all resources (scheduler, VectorStore, EmbeddingService).
   * Call this on shutdown / cleanup.
   */
  destroy: () => Promise<void>;
}

// ============================
// Data directory init
// ============================

/**
 * Ensure all required data subdirectories exist under `pluginDataDir`.
 * Safe to call multiple times (mkdirSync with `recursive: true`).
 *
 * When a StorageAdapter is provided, local directory creation is skipped
 * because files are stored remotely (COS). The backend handles path creation.
 */
export function initDataDirectories(dataDir: string, storage?: StorageAdapter): void {
  if (storage) return; // COS mode: no local directories needed
  const dirs = ["conversations", "records", "scene_blocks", ".metadata", ".backup"];
  for (const sub of dirs) {
    fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
  }
}

// ============================
// Store init (once-async singleton)
// ============================

export interface StoreInitResult {
  vectorStore: IMemoryStore | undefined;
  embeddingService: EmbeddingService | undefined;
  /** Whether a background re-index is needed (embedding config changed). */
  needsReindex: boolean;
  reindexReason?: string;
}

/**
 * Cached store init promises — keyed by `pluginDataDir` so that different
 * data directories (e.g. live runtime vs. seed output) each get their own
 * store instance, while concurrent callers for the *same* directory share
 * one initialization.
 */
const _storeInitCache = new Map<string, Promise<StoreInitResult>>();

/**
 * Initialize store backend and (optionally) EmbeddingService.
 *
 * **Once-async semantics per dataDir**: the first call for a given
 * `pluginDataDir` creates the store and caches the result; subsequent
 * calls with the same dir return the cached Promise immediately.
 * Call `resetStores()` during shutdown to clear the cache.
 *
 * Supports both SQLite (sync init) and TCVDB (async init) backends.
 */
export function initStores(
  cfg: MemoryTdaiConfig,
  pluginDataDir: string,
  logger: PipelineLogger,
): Promise<StoreInitResult> {
  const key = pluginDataDir;
  if (!_storeInitCache.has(key)) {
    _storeInitCache.set(key, _doInitStores(cfg, pluginDataDir, logger));
  }
  return _storeInitCache.get(key)!;
}

/**
 * Reset the cached store singleton(s).
 *
 * Call this during `gateway_stop` (after closing the actual store/embedding
 * resources) so that a subsequent `register()` on hot-restart can
 * re-initialize fresh instances.
 *
 * @param pluginDataDir  If provided, only clear the cache for that dir.
 *                       If omitted, clear all cached stores.
 */
export function resetStores(pluginDataDir?: string): void {
  if (pluginDataDir) {
    _storeInitCache.delete(pluginDataDir);
  } else {
    _storeInitCache.clear();
  }
}

/**
 * Internal: actual store initialization logic (called once by the cache).
 */
async function _doInitStores(
  cfg: MemoryTdaiConfig,
  pluginDataDir: string,
  logger: PipelineLogger,
): Promise<StoreInitResult> {
  let vectorStore: IMemoryStore | undefined;
  let embeddingService: EmbeddingService | undefined;
  let needsReindex = false;
  let reindexReason: string | undefined;

  try {
    const bundle = createStoreBundle(cfg, {
      dataDir: pluginDataDir,
      logger,
    });
    vectorStore = bundle.store;
    embeddingService = bundle.embedding ?? undefined;

    const providerInfo = embeddingService?.getProviderInfo();
    const initResult = await vectorStore.init(providerInfo);

    if (vectorStore.isDegraded()) {
      throw new Error(`${TAG} VectorStore is in degraded mode — refusing to proceed without functional store`);
    } else {
      logger.debug?.(
        `${TAG} Store initialized: backend=${cfg.storeBackend}, provider=${cfg.embedding.provider}`,
      );
      needsReindex = initResult.needsReindex;
      reindexReason = initResult.reason;

      // ── Manifest: first-write + config-drift detection ──
      try {
        const currentStoreInfo = buildStoreInfo(bundle.storeSnapshot);
        const existing = readManifest(pluginDataDir);

        if (!existing) {
          // First init — write manifest
          const manifest: Manifest = {
            version: 1,
            createdAt: new Date().toISOString(),
            store: currentStoreInfo,
            seed: null,
          };
          writeManifest(pluginDataDir, manifest);
          logger.debug?.(`${TAG} Manifest created: ${JSON.stringify(currentStoreInfo)}`);
        } else {
          // Compare persisted store binding against current config
          const diffs = diffStoreBinding(existing.store, currentStoreInfo);
          if (diffs.length > 0) {
            logger.debug?.(
              `${TAG} Store config differs from initial binding recorded in manifest ` +
              `(${diffs.join("; ")}). ` +
              `This is expected if the storage backend was switched intentionally.`,
            );
          }
        }
      } catch (err) {
        logger.warn(`${TAG} Failed to read/write manifest (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    logger.warn(
      `${TAG} Store init failed; vector/FTS recall and dedup conflict detection will be unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    vectorStore = undefined;
    embeddingService = undefined;
  }

  return { vectorStore, embeddingService, needsReindex, reindexReason };
}

// ============================
// L1 Runner factory
// ============================

/** Deterministic failures of the same group before L1 quarantines it. */
export const L1_QUARANTINE_AFTER = 3;
/** Base retry delay after a transient L1 failure. */
export const L1_REARM_BASE_MS = 60_000;
/** Maximum retry delay after transient L1 failures. */
export const L1_REARM_CAP_MS = 30 * 60_000;
/** Maximum number of persisted L2 profile scopes that wait for scheduling. */
export const L1_PENDING_SCOPES_MAX = 200;
/** Maximum number of quarantine records kept per session (newest kept). */
export { L1_QUARANTINE_LOG_MAX } from "./checkpoint.js";
/** Maximum number of message ids kept in one quarantine record. */
const L1_QUARANTINE_IDS_MAX = 20;

/**
 * Retry delay after `streak` consecutive transient failures. The first four
 * failures use the base delay; after that the delay doubles up to the cap,
 * so a long provider outage does not cause a retry storm.
 */
export function l1RetryAfterMs(streak: number): number {
  const exponent = Math.max(0, streak - 4);
  return Math.min(L1_REARM_CAP_MS, L1_REARM_BASE_MS * 2 ** exponent);
}

/**
 * Thrown by createL1Runner when an L1 group fails and the batch must be
 * retried.
 *
 * Before the throw, the runner persists the safe part of its progress: the
 * cursor moves only over the continuous prefix of completed messages, the
 * replay guard holds completed messages that are still after the cursor, and
 * the profile scopes of stored groups wait for the next successful run. A
 * retry thus processes only the failed group: no loss and no duplicates.
 *
 * The scheduler re-arms L1 after `retryAfterMs` for both classes, with no
 * worker retries of its own. `failureClass` tells how the runner counts:
 * - "transient": no attempt limit; the delay grows with the streak and
 *   follows the provider wait.
 * - "deterministic": after L1_QUARANTINE_AFTER failures of the same group,
 *   the runner quarantines the group and does not throw.
 */
export class L1ExtractionFailedError extends Error {
  readonly failureClass: L1FailureClass;
  readonly retryAfterMs: number;
  /** Id of the first message of the failed group. */
  readonly groupKey: string;

  constructor(
    public readonly reason: string,
    public readonly sessionKey: string,
    details?: {
      failureClass?: L1FailureClass;
      retryAfterMs?: number;
      groupKey?: string;
      cause?: unknown;
    },
  ) {
    super(
      `L1 extraction failed (reason=${reason}, sessionKey=${sessionKey}, class=${details?.failureClass ?? "transient"})`,
      details?.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.name = "L1ExtractionFailedError";
    // Transient is the safe default: the scheduler then keeps the batch.
    this.failureClass = details?.failureClass ?? "transient";
    this.retryAfterMs = details?.retryAfterMs ?? L1_REARM_BASE_MS;
    this.groupKey = details?.groupKey ?? "";
  }
}

/**
 * Create the standard L1 runner function.
 *
 * Reads L0 messages (from VectorStore DB or JSONL fallback), groups by sessionId,
 * runs extractL1Memories for each group, and updates the checkpoint cursor.
 */
export function createL1Runner(opts: {
  pluginDataDir: string;
  cfg: MemoryTdaiConfig;
  openclawConfig: unknown;
  vectorStore: IMemoryStore | undefined;
  embeddingService: EmbeddingService | undefined;
  logger: PipelineLogger;
  /**
   * Getter for the plugin instance ID used for metric reporting.
   * Called at runner execution time (not at creation time) so that the ID is
   * available even when the runner is wired before instanceId is resolved.
   * Metrics are skipped when the getter returns undefined.
   */
  getInstanceId?: () => string | undefined;
  /** Host-neutral LLM runner for L1 extraction (standalone/gateway mode). */
  llmRunner?: import("../core/types.js").LLMRunner;
  /** StorageAdapter for file operations (COS/local). */
  storage?: StorageAdapter;
  /**
   * 跨节点保护 checkpoint 读改写的分布式锁配置。
   * service 模式下必须提供，否则同 instance 的多节点并发会丢失 L1 游标。
   */
  checkpointLock?: import("./checkpoint.js").CheckpointLockOptions;
  /** Gateway policy for whether a message may be read for extraction. */
  isMessageOn?: (teamId: string | undefined, userId: string, time: number) => boolean | Promise<boolean>;
  /** Gateway question that tells whether a stored switch of any team has an on period. */
  anyMemoryExtractionPeriod?: () => boolean | Promise<boolean>;
}): (params: { sessionKey: string }) => Promise<{
  processedCount: number;
  storedCount: number;
  /** True iff unprocessed rows remain in a page that was not full (small tail). */
  hasMore: boolean;
  /** True iff the query page was full (i.e. likely large backlog). */
  hasFullBacklog: boolean;
  profileScopes: string[];
}> {
  const { pluginDataDir, cfg, openclawConfig, vectorStore, embeddingService, logger, getInstanceId, llmRunner, storage, checkpointLock, isMessageOn, anyMemoryExtractionPeriod } = opts;
  const config = openclawConfig as Record<string, unknown> | undefined;

  return async ({ sessionKey }) => {
    if (!config && !llmRunner) {
      logger.debug?.(`${TAG} [l1] No OpenClaw config and no LLM runner, skipping L1 extraction`);
      return { processedCount: 0, storedCount: 0, hasMore: false, hasFullBacklog: false, profileScopes: [] };
    }

    // Set when available, so the catch below can persist the failure state.
    let checkpointForErrors: CheckpointManager | undefined;
    let stateForErrors: RunnerSessionState | undefined;
    // What stored groups have that no checkpoint write has taken yet: the catch below writes it too.
    let unsaved: L1Unsaved = { memories: 0, quarantine: [] };

    try {
      const checkpoint = new CheckpointManager(pluginDataDir, logger, storage, checkpointLock);
      checkpointForErrors = checkpoint;
      const cp = await checkpoint.read();
      const runnerState = checkpoint.getRunnerState(cp, sessionKey);
      stateForErrors = runnerState;
      // Ids of completed messages that are still after the cursor. The set
      // also receives the ids of each group that completes (or is
      // quarantined) in this run.
      const replayGuard = new Set<string>(runnerState.l1_replay_guard ?? []);
      const pendingScopesBefore = runnerState.l1_pending_profile_scopes ?? [];
      // Guarded rows still use space in the query page. Extend the page so
      // the usual look-ahead window stays available after the guard filter.
      let queryLimit = L1_BATCH_QUERY + replayGuard.size;

      logger.info(
        `${TAG} [l1] Session ${sessionKey}: l1_cursor=${runnerState.last_l1_cursor || "(start)"}`,
      );

      // ── Step 1: over-fetch L0 from DB (or JSONL fallback) ──
      //
      // Pull at most queryLimit rows past the cursor. We then keep the oldest
      // L1_BATCH_PROCESS unguarded rows for processing and use the remaining
      // rows only as a signal to detect backlog. See the file-level comment on
      // L1_BATCH_PROCESS / L1_BATCH_QUERY.
      type FlatMessage = ConversationMessage & { sessionId: string; teamId?: string; taskId?: string; userId: string; agentId: string; recordedAtMs: number };
      const vectorUsable = !!vectorStore && !vectorStore.isDegraded();
      if (vectorUsable && anyMemoryExtractionPeriod) {
        const mark = Date.now() - 1;
        let neverOn = false;
        try {
          neverOn = !(await anyMemoryExtractionPeriod());
        } catch (error) {
          logger.warn?.(`${TAG} [l1] Could not read extraction switch history, reading L0: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (neverOn) {
          // No stored switch of any team has an on period, so skip the expensive L0 read. The mark is one millisecond earlier to keep a same-ms first switch-on message.
          await checkpoint.markL1ExtractionComplete(sessionKey, 0, mark, undefined, { replayGuard: [], failure: null });
          return { processedCount: 0, storedCount: 0, hasMore: false, hasFullBacklog: false, profileScopes: [] };
        }
      }
      const readVectorPage = async (afterCursor: number, limit: number): Promise<FlatMessage[]> => {
        if (!vectorStore || vectorStore.isDegraded()) return [];
        const page: FlatMessage[] = [];
        const dbGroups = await vectorStore.queryL0GroupedBySessionId(
          sessionKey,
          afterCursor > 0 ? afterCursor : undefined,
          limit,
        );
        for (const g of dbGroups) {
          for (const m of g.messages) {
            page.push({
              id: m.id,
              role: m.role as "user" | "assistant",
              content: m.content,
              timestamp: m.timestamp,
              sessionId: g.sessionId,
              teamId: g.teamId,
              taskId: g.taskId,
              userId: g.userId,
              agentId: g.agentId,
              recordedAtMs: m.recordedAtMs,
              projectKey: m.projectKey,
              projectHash: m.projectHash,
            });
          }
        }
        return page;
      };
      let flat: FlatMessage[] = [];
      let queriedCount = 0;

      if (vectorUsable) {
        flat = await readVectorPage(runnerState.last_l1_cursor, queryLimit);
        queriedCount = flat.length;
        logger.debug?.(`${TAG} [l1] L0 data source: VectorStore DB, fetched ${queriedCount} rows (limit=${queryLimit})`);
      } else {
        logger.debug?.(`${TAG} [l1] L0 data source: JSONL files (VectorStore unavailable)`);
        const jsonlGroups = await readConversationMessagesGroupedBySessionId(
          sessionKey,
          pluginDataDir,
          runnerState.last_l1_cursor || undefined,
          logger,
          undefined,
          storage,
        );
        // The reader's optional limit keeps the newest conversation-time
        // rows. Apply our oldest recorded-time window after flattening, so a
        // degraded read obeys the same cursor contract as a database read.
        for (const g of jsonlGroups) {
          for (const m of g.messages) {
            flat.push({
              id: m.id,
              role: m.role as "user" | "assistant",
              content: m.content,
              timestamp: m.timestamp,
              sessionId: g.sessionId,
              teamId: g.teamId,
              taskId: g.taskId,
              userId: g.userId ?? "",
              agentId: g.agentId ?? "",
              recordedAtMs: m.recordedAtMs,
              projectKey: m.projectKey,
              projectHash: m.projectHash,
            });
          }
        }
        // Force chronological (oldest-first) ordering by recordedAtMs ↑ then timestamp ↑.
        flat.sort((a, b) => (a.recordedAtMs - b.recordedAtMs) || (a.timestamp - b.timestamp));
        flat = flat.slice(0, queryLimit);
        queriedCount = flat.length;
      }

      // Skip a complete prefix of off-period rows before the normal bounded
      // run. A full page cannot certify its final millisecond, so move only
      // to the greatest earlier millisecond and query that boundary again.
      if (isMessageOn && vectorUsable && flat.length > 0) {
        let scanCursor = runnerState.last_l1_cursor;
        let scanLimit = queryLimit;
        let pageLimit = queryLimit;
        let scannedOffRows = false;
        while (flat.length > 0) {
          const on = await Promise.all(flat.map((m) => isMessageOn(
            m.teamId,
            m.userId,
            Number.isFinite(m.timestamp) ? m.timestamp : m.recordedAtMs,
          )));
          if (on.some(Boolean)) break;
          scannedOffRows = true;
          const lastMs = Math.max(...flat.map((m) => m.recordedAtMs));
          if (flat.length < scanLimit) {
            scanCursor = lastMs;
            await checkpoint.markL1ExtractionComplete(sessionKey, 0, scanCursor, undefined, {
              replayGuard: [],
              failure: null,
            });
            runnerState.last_l1_cursor = scanCursor;
            runnerState.l1_replay_guard = [];
            runnerState.l1_failure = null;
            logger.debug?.(`${TAG} [l1] Skipped off-period prefix through ${scanCursor}`);
            return { processedCount: 0, storedCount: 0, hasMore: false, hasFullBacklog: false, profileScopes: [] };
          }

          const earlier = flat
            .map((m) => m.recordedAtMs)
            .filter((ms) => ms < lastMs);
          if (earlier.length === 0) {
            scanLimit += L1_BATCH_QUERY;
          } else {
            scanCursor = Math.max(...earlier);
            scanLimit = queryLimit;
          }
          flat = await readVectorPage(scanCursor, scanLimit);
          pageLimit = scanLimit;
        }

        if (scannedOffRows && flat.length === 0) {
          // An empty boundary read is a failed query, so keep the guard and failure open.
          return { processedCount: 0, storedCount: 0, hasMore: false, hasFullBacklog: false, profileScopes: [] };
        }
        if (scannedOffRows) {
          // Persist this prefix before extraction so a later model failure
          // cannot make the off-period rows visible again.
          await checkpoint.markL1ExtractionComplete(sessionKey, 0, scanCursor || undefined, undefined, {
            replayGuard: [...replayGuard],
          });
          runnerState.last_l1_cursor = Math.max(runnerState.last_l1_cursor, scanCursor);
          stateForErrors = runnerState;
        }
        queriedCount = flat.length;
        queryLimit = pageLimit;
      }

      const rawQueryCount = flat.length;
      const queryIsFull = rawQueryCount >= queryLimit;
      const preFilterTimeline = flat
        .map((m) => ({ id: m.id, ms: m.recordedAtMs }))
        .sort((a, b) => a.ms - b.ms);
      const msById = new Map(flat.map((m) => [m.id, m.recordedAtMs] as const));

      // The cursor may move only over a continuous prefix of DONE messages
      // (ids in replayGuard), on success and on failure. It stops before the
      // first pending message: a same-ms sibling of a pending message must
      // not be crossed, or the next `> cursor` query skips it. A full page
      // cannot certify its last millisecond either, because unseen same-ms
      // rows can exist after the page. Completed ids after the cursor stay in
      // the guard until a later query proves that the boundary is complete.
      const completedPrefixCursor = (): number => {
        let firstPendingMs = Infinity;
        for (const entry of preFilterTimeline) {
          if (!replayGuard.has(entry.id)) {
            firstPendingMs = entry.ms;
            break;
          }
        }
        const boundaryMs = queryIsFull && preFilterTimeline.length > 0
          ? preFilterTimeline[preFilterTimeline.length - 1]!.ms
          : Infinity;
        const stopMs = Math.min(firstPendingMs, boundaryMs);
        let cursor = runnerState.last_l1_cursor;
        for (const entry of preFilterTimeline) {
          if (entry.ms >= stopMs) break;
          cursor = Math.max(cursor, entry.ms);
        }
        return cursor;
      };
      // Guard ids that the next run still needs. There is no size cap: when
      // many rows share one millisecond, the guard is the only progress
      // record, and evicting ids would make the drain extract them again for
      // ever. The guard is bounded by the largest same-ms group, because the
      // page grows with the guard until it is not full and the cursor can
      // cross that millisecond. An id in this window is kept only if it is
      // after the cursor. An id that is not in the window is
      // kept only when the page was full (it can be after the page). When
      // the page was not full, the window holds every row after the old
      // cursor, so a missing id is at or before the cursor (or was deleted).
      const guardsPastCursor = (cursor: number): string[] => {
        const kept = [...replayGuard].filter((id) => {
          const ms = msById.get(id);
          return ms === undefined ? queryIsFull : ms > cursor;
        });
        return kept;
      };
      const capPendingScopes = (scopes: Iterable<string>): string[] => {
        const all = Array.from(new Set(scopes));
        if (all.length <= L1_PENDING_SCOPES_MAX) return all;
        logger.warn(
          `${TAG} [l1] Pending profile scopes for session ${sessionKey}: ${all.length}; ` +
          `dropping the ${all.length - L1_PENDING_SCOPES_MAX} oldest (max=${L1_PENDING_SCOPES_MAX})`,
        );
        return all.slice(all.length - L1_PENDING_SCOPES_MAX);
      };

      // Remove messages that already completed in an earlier run but are
      // still after the cursor, so a retry processes only the failed groups.
      if (replayGuard.size > 0) {
        const before = flat.length;
        flat = flat.filter((m) => !replayGuard.has(m.id));
        if (flat.length < before) {
          logger.debug?.(
            `${TAG} [l1] Replay guard filtered ${before - flat.length} already-processed message(s)`,
          );
        }
        queriedCount = flat.length;
      }

      // Messages that were off when they were written are complete for this
      // run. Keep their ids in the guard until the cursor crosses them.
      if (isMessageOn && flat.length > 0) {
        const on = await Promise.all(flat.map((m) => isMessageOn(
          m.teamId,
          m.userId,
          Number.isFinite(m.timestamp) ? m.timestamp : m.recordedAtMs,
        )));
        for (let i = 0; i < flat.length; i++) {
          if (!on[i]) replayGuard.add(flat[i]!.id);
        }
        flat = flat.filter((_m, i) => on[i]);
        queriedCount = flat.length;
      }

      if (rawQueryCount === 0) {
        // Return without a checkpoint write. The stores return [] when their
        // query fails, so an empty read does not prove that the guarded rows
        // are gone: rewriting the guard (or clearing the failure state)
        // here would make the next run extract completed groups again.
        // Pending scopes wait for a read that returns the failed group.
        logger.debug?.(`${TAG} [l1] No new L0 messages for session ${sessionKey}`);
        return { processedCount: 0, storedCount: 0, hasMore: false, hasFullBacklog: false, profileScopes: [] };
      }

      // Re-sort by recordedAtMs ascending (DB path returns ASC already, but
      // groupBy may have permuted ordering across groups; this is cheap).
      flat.sort((a, b) => (a.recordedAtMs - b.recordedAtMs) || (a.timestamp - b.timestamp));

      // ── Step 2: take a bounded slice ──
      //
      // Keep extraction batches at most L1_BATCH_PROCESS rows. Same-ms rows
      // after the slice are safe: the prefix cursor never crosses a pending
      // row, and the guard holds the completed rows. Extending the slice
      // instead would make a group that the extractor cuts to its last ten
      // messages.
      const sliceEnd = Math.min(L1_BATCH_PROCESS, flat.length);
      const processed = flat.slice(0, sliceEnd);

      // ── Step 3: re-group sliced messages by isolation tuple + sessionId (chronological within each group) ──
      type L1Group = {
        sessionId: string;
        teamId?: string;
        taskId?: string;
        userId: string;
        agentId: string;
        messages: ConversationMessage[];
        firstMs: number;
        lastMs: number;
      };
      const groupMap = new Map<string, L1Group>();
      for (const m of processed) {
        const groupKey = JSON.stringify([m.teamId, m.userId, m.agentId, m.sessionId, m.taskId]);
        let g = groupMap.get(groupKey);
        if (!g) {
          g = {
            sessionId: m.sessionId,
            teamId: m.teamId,
            taskId: m.taskId,
            userId: m.userId,
            agentId: m.agentId,
            messages: [],
            firstMs: m.recordedAtMs,
            lastMs: m.recordedAtMs,
          };
          groupMap.set(groupKey, g);
        }
        g.messages.push({
          id: m.id,
          role: m.role,
          content: m.content,
          timestamp: m.timestamp,
          projectKey: m.projectKey,
          projectHash: m.projectHash,
        });
        g.lastMs = Math.max(g.lastMs, m.recordedAtMs);
      }
      const groups: L1Group[] = Array.from(groupMap.values());
      // Sort groups by earliest timestamp so extractL1Memories sees them in
      // the same order they were captured (matches pre-existing behavior).
      groups.sort((a, b) => a.messages[0]!.timestamp - b.messages[0]!.timestamp);

      // ── Step 4: backlog detection ──
      //
      // Use the raw page signal: the guard filter must not hide unseen
      // backlog or same-ms siblings after the query limit.
      //   - hasFullBacklog: the page was full → likely many more rows past
      //     the cursor; the scheduler enqueues the next L1 task immediately.
      //   - hasMore: unprocessed rows remain in a page that was not full →
      //     small tail; the scheduler uses the standard l1Idle timer.
      const hasUnprocessedInBatch = queriedCount > sliceEnd;
      const hasFullBacklog = queryIsFull;
      const hasMore = hasUnprocessedInBatch && !hasFullBacklog;

      const totalMessages = processed.length;
      logger.info(
        `${TAG} [l1] Processing ${totalMessages} L0 messages across ${groups.length} sessionId group(s) ` +
        `for session ${sessionKey} (queried=${rawQueryCount}, pending=${queriedCount}, sliceEnd=${sliceEnd}, ` +
        `hasMore=${hasMore}, hasFullBacklog=${hasFullBacklog})`,
      );

      let totalExtracted = 0;
      let totalStored = 0;
      // Each checkpoint write adds its number to the counters, so it gets only what no earlier write of this run had.
      let countedStored = 0;
      let lastSceneName: string | undefined;
      const profileScopes = new Set<string>();
      const quarantineAppend: L1QuarantineRecord[] = [];
      // Failure state from earlier runs. It is reset when a group is
      // quarantined, so a later failure of a different group starts again.
      let previousFailure: L1FailureState | null = runnerState.l1_failure ?? null;
      const l1PromptTargets = groups.map((group) => ({
        teamId: group.teamId,
        agentId: group.agentId,
        layer: "l1" as const,
      }));
      const l1Prompts = await resolveMemoryPrompts(vectorStore, l1PromptTargets);

      for (const group of groups) {
        logger.debug?.(
          `${TAG} [l1] Group sessionId=${group.sessionId || "(empty)"}: ${group.messages.length} messages`,
        );

        let l1Result: L1ExtractionResult;
        try {
          l1Result = await extractL1Memories({
            messages: group.messages,
            sessionKey,
            sessionId: group.sessionId,
            taskId: group.taskId,
            teamId: group.teamId,
            userId: group.userId,
            agentId: group.agentId,
            baseDir: pluginDataDir,
            config,
            options: {
              enableDedup: cfg.extraction.enableDedup,
              maxMemoriesPerSession: cfg.extraction.maxMemoriesPerSession,
              model: cfg.extraction.model,
              promptMode: cfg.extraction.promptMode,
              memoryPrompt: l1Prompts.get(memoryPromptResolveKey({
                teamId: group.teamId,
                agentId: group.agentId,
                layer: "l1",
              })),
              previousSceneName: lastSceneName ?? (runnerState.last_scene_name || undefined),
              vectorStore,
              embeddingService,
              conflictRecallTopK: cfg.embedding.conflictRecallTopK,
              embeddingTimeoutMs: cfg.embedding.captureTimeoutMs ?? cfg.embedding.timeoutMs,
              llmRunner,
            },
            logger,
            instanceId: getInstanceId?.(),
            storage,
          });
        } catch (err) {
          // A throw (for example from the store or the embedding service)
          // must use the failure path below. Otherwise the progress of the
          // groups that completed before it is lost, and a retry writes
          // their memories again.
          l1Result = {
            success: false,
            extractedCount: 0,
            storedCount: 0,
            records: [],
            sceneNames: [],
            errorReason: "exception",
            error: err,
          };
        }

        if (!l1Result.success) {
          const reason = l1Result.errorReason ?? "exception";
          const { failureClass, detail } = classifyL1Failure(reason, l1Result.error);
          const groupKey = group.messages[0]!.id;
          const now = Date.now();
          const sameGroup = previousFailure?.group_key === groupKey;
          const reasonText = detail === reason ? reason : `${reason}: ${detail}`;
          let failure: L1FailureState;
          let retryAfterMs: number;

          if (failureClass === "deterministic") {
            const detAttempts = sameGroup ? (previousFailure?.det_attempts ?? 0) + 1 : 1;
            if (detAttempts >= L1_QUARANTINE_AFTER) {
              // The same input failed again and again: it will not succeed.
              // Skip the group (treat it as done) so the session can make
              // progress, and keep a record so an operator can replay it.
              const ids = group.messages.map((m) => m.id);
              for (const id of ids) replayGuard.add(id);
              quarantineAppend.push({
                at: now,
                team_id: group.teamId,
                user_id: group.userId,
                agent_id: group.agentId,
                session_id: group.sessionId,
                message_ids: ids.slice(0, L1_QUARANTINE_IDS_MAX),
                first_ms: group.firstMs,
                last_ms: group.lastMs,
                reason: reasonText,
                attempts: detAttempts,
              });
              logger.error(
                `${TAG} [l1] l1-quarantine sessionKey=${sessionKey} sessionId=${group.sessionId || "(empty)"} ` +
                `reason=${JSON.stringify(reasonText)} attempts=${detAttempts} messages=${ids.length} ` +
                `ids=${ids.slice(0, L1_QUARANTINE_IDS_MAX).join(",")}`,
              );
              previousFailure = null;
              continue;
            }
            failure = {
              group_key: groupKey,
              failure_class: "deterministic",
              reason: reasonText,
              det_attempts: detAttempts,
              transient_streak: 0,
              first_at: sameGroup && previousFailure ? previousFailure.first_at : now,
              last_at: now,
            };
            retryAfterMs = L1_REARM_BASE_MS;
          } else {
            // A transient failure says nothing about the input, so the
            // deterministic counter of the group does not change.
            const streak = (previousFailure?.transient_streak ?? 0) + 1;
            failure = {
              group_key: groupKey,
              failure_class: "transient",
              reason: reasonText,
              det_attempts: sameGroup ? (previousFailure?.det_attempts ?? 0) : 0,
              transient_streak: streak,
              first_at: sameGroup && previousFailure ? previousFailure.first_at : now,
              last_at: now,
            };
            // When the provider said when its quota resets (or the model is
            // already paused), wait until then: earlier runs only fail again.
            const resetMs = providerResetAfterMs(l1Result.error);
            retryAfterMs = Math.max(
              l1RetryAfterMs(streak),
              resetMs > 0 ? Math.min(Math.max(resetMs, L1_REARM_BASE_MS), MAX_PROVIDER_PAUSE_MS) : 0,
            );
          }

          // Persist the safe progress before the throw (see
          // L1ExtractionFailedError). The throw prevents this run's result
          // from getting to the L2 scheduler, so keep the profile scopes of
          // the stored groups for the next successful run.
          const durableMs = completedPrefixCursor();
          const nextReplayGuard = guardsPastCursor(durableMs);
          const nextPendingScopes = capPendingScopes([...pendingScopesBefore, ...profileScopes]);
          await checkpoint.markL1ExtractionComplete(
            sessionKey,
            totalStored - countedStored,
            durableMs > 0 ? durableMs : undefined,
            lastSceneName,
            {
              replayGuard: nextReplayGuard,
              pendingProfileScopes: nextPendingScopes,
              failure,
              quarantineAppend,
            },
          );
          logger.warn(
            `${TAG} [l1] Group failed: sessionKey=${sessionKey} sessionId=${group.sessionId || "(empty)"} ` +
            `class=${failureClass} reason=${JSON.stringify(reasonText)} detAttempts=${failure.det_attempts} ` +
            `transientStreak=${failure.transient_streak} retryAfterMs=${retryAfterMs}; ` +
            `cursor→${durableMs || "(unchanged)"}, replayGuard=${nextReplayGuard.length} id(s), ` +
            `pendingScopes=${nextPendingScopes.length}`,
          );
          throw new L1ExtractionFailedError(reason, sessionKey, {
            failureClass,
            retryAfterMs,
            groupKey,
            cause: l1Result.error,
          });
        }

        for (const m of group.messages) {
          replayGuard.add(m.id);
        }
        totalExtracted += l1Result.extractedCount;
        totalStored += l1Result.storedCount;
        if (l1Result.storedCount > 0) {
          // L2/L3 output is team+agent scoped, but each L2 extraction input must
          // stay bounded to the source session that just produced L1. Encode the
          // source session in the L2 task key; buildIsolationScope() will ignore
          // it later when choosing the profile output directory.
          profileScopes.add(buildProfileL2Key({
            teamId: group.teamId,
            userId: group.userId,
            agentId: group.agentId,
            sessionId: group.sessionId,
          }));
        }
        if (l1Result.lastSceneName) {
          lastSceneName = l1Result.lastSceneName;
        }

        // Every stored group is in the state that an error of this run writes back, from before the next write. That state
        // keeps the old cursor, so the next run reads the rows again, skips them and schedules the L2 of their scopes.
        const pendingScopes = capPendingScopes([...pendingScopesBefore, ...profileScopes]);
        // A quarantined group is behind this progress, so the failure that it left is over.
        const quarantined = quarantineAppend.length > 0;
        stateForErrors = { ...stateForErrors!, l1_replay_guard: [...replayGuard], l1_pending_profile_scopes: pendingScopes, ...(quarantined ? { l1_failure: null } : {}) };
        unsaved = { memories: totalStored - countedStored, quarantine: [...quarantineAppend] };

        // A stop can cut the run in a later group. The progress so far goes to disk now, or the next run writes it twice.
        if (group !== groups.at(-1)) {
          const cursor = completedPrefixCursor();
          await checkpoint.markL1ExtractionComplete(sessionKey, unsaved.memories, cursor || undefined, lastSceneName, {
            replayGuard: guardsPastCursor(cursor),
            pendingProfileScopes: pendingScopes,
            ...(quarantined ? { failure: null, quarantineAppend: unsaved.quarantine } : {}),
          });
          countedStored = totalStored;
          quarantineAppend.length = 0;
          unsaved = { memories: 0, quarantine: [] };
        }
      }

      // A successful slice still must not cross pending rows or a full-page
      // timestamp boundary. Guards after that safe cursor stay durable.
      const effectiveCursorMs = completedPrefixCursor();
      const retainedGuard = guardsPastCursor(effectiveCursorMs);
      await checkpoint.markL1ExtractionComplete(
        sessionKey,
        totalStored - countedStored,
        effectiveCursorMs || undefined,
        lastSceneName,
        { replayGuard: retainedGuard, pendingProfileScopes: [], failure: null, quarantineAppend },
      );
      logger.info(
        `${TAG} [l1] L1 complete: extracted=${totalExtracted}, stored=${totalStored} (${groups.length} group(s))`,
      );

      // Deliver the scopes kept by earlier failed runs (their throws never
      // got to the scheduler) together with this run's scopes, so L2 is
      // scheduled for every stored group.
      const mergedProfileScopes = Array.from(new Set([...pendingScopesBefore, ...profileScopes]));

      return { processedCount: totalMessages, storedCount: totalStored, hasMore, hasFullBacklog, profileScopes: mergedProfileScopes };
    } catch (err) {
      logger.error(`${TAG} [l1] L1 failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      if (err instanceof L1ExtractionFailedError) throw err;
      throw await wrapUnclassifiedL1Error(err, sessionKey, checkpointForErrors, stateForErrors, unsaved, logger);
    }
  };
}

/** Memories and quarantine records of stored groups that no checkpoint write has taken. */
type L1Unsaved = { memories: number; quarantine: L1QuarantineRecord[] };

/**
 * Turn an error outside the per-group handling (checkpoint read or lock,
 * L0 query, prompt lookup, final checkpoint write) into a transient
 * L1ExtractionFailedError. The scheduler then retries the batch with
 * backoff instead of dead-lettering it. This write does not move the cursor,
 * so no message is lost. When the runner state was read, persist the failure
 * state (best effort) so the backoff grows across runs; the guard and the
 * pending scopes are written back as the stored groups of the run left them.
 */
async function wrapUnclassifiedL1Error(
  err: unknown,
  sessionKey: string,
  checkpoint: CheckpointManager | undefined,
  state: RunnerSessionState | undefined,
  unsaved: L1Unsaved,
  logger: PipelineLogger,
): Promise<L1ExtractionFailedError> {
  const previous = state?.l1_failure ?? null;
  const streak = (previous?.transient_streak ?? 0) + 1;
  const retryAfterMs = l1RetryAfterMs(streak);
  const detail = classifyL1Failure("exception", err).detail;
  if (checkpoint && state) {
    const now = Date.now();
    try {
      await checkpoint.markL1ExtractionComplete(sessionKey, unsaved.memories, undefined, undefined, {
        quarantineAppend: unsaved.quarantine,
        replayGuard: state.l1_replay_guard ?? [],
        pendingProfileScopes: state.l1_pending_profile_scopes ?? [],
        failure: {
          group_key: previous?.group_key ?? "",
          failure_class: "transient",
          reason: detail === "exception" ? "exception" : `exception: ${detail}`,
          det_attempts: previous?.det_attempts ?? 0,
          transient_streak: streak,
          first_at: previous?.first_at ?? now,
          last_at: now,
        },
      });
    } catch (persistErr) {
      logger.warn(
        `${TAG} [l1] Could not persist L1 failure state for session ${sessionKey}: ` +
        `${persistErr instanceof Error ? persistErr.message : String(persistErr)}`,
      );
    }
  }
  return new L1ExtractionFailedError("exception", sessionKey, {
    failureClass: "transient",
    retryAfterMs,
    groupKey: previous?.group_key ?? "",
    cause: err,
  });
}

// ============================
// Persister factory
// ============================

/**
 * Create the standard pipeline state persister.
 * Saves pipeline session states to the checkpoint file.
 */
export function createPersister(
  pluginDataDir: string,
  logger: PipelineLogger,
  storage?: StorageAdapter,
): (states: Record<string, PipelineSessionState>) => Promise<void> {
  return async (states) => {
    const checkpoint = new CheckpointManager(pluginDataDir, logger, storage);
    await checkpoint.mergePipelineStates(states);
  };
}

/** Writes the session rows of one run log, for a store that keeps them. */
function sessionRowsWriter(
  store: IMemoryStore | undefined,
  log: MemoryGenerationLog,
  key: string,
  sessions: Array<{ sessionId?: string; userId?: string }>,
): (() => Promise<void>) | undefined {
  return store?.upsertMemoryGenerationSessions
    ? async () => store.upsertMemoryGenerationSessions!(generationSessionRows(log, key, sessions))
    : undefined;
}

/** An L3 run reads documents, not sessions: its one row has no session and no user. */
const L3_SESSION_ROWS = [{ sessionId: "", userId: "" }];

/** Text of each document of one layer, by record id. A topic document counts without its META header. */
function documentTexts(profiles: ProfileRecord[], layer: "l2" | "l3"): Map<string, string> {
  return new Map(profiles.filter((profile) => profile.type === layer).map((profile) => [
    profile.id,
    layer === "l2" ? parseSceneBlock(profile.content, profile.filename).content : profile.content,
  ]));
}

/**
 * For each document whose text a run changed: the lines that the text before
 * the run did not have. A document that only lost text, or that the run
 * deleted, has an empty list.
 */
function addedLines(before: Map<string, string>, after: Map<string, string>): Record<string, string[]> {
  const added: Record<string, string[]> = {};
  for (const id of before.keys()) {
    if (!after.has(id)) added[id] = [];
  }
  for (const [id, text] of after) {
    const old = before.get(id);
    if (old === text) continue;
    const oldLines = new Set(old?.split("\n"));
    added[id] = text.split("\n").filter((line) => line.trim() !== "" && !oldLines.has(line));
  }
  return added;
}

/**
 * Write the log of an L2 or L3 run that failed or wrote no output record.
 * Best-effort: an error here is logged and never changes the run result.
 */
async function writeNoOutputGenerationLog(p: {
  storage: StorageAdapter | undefined;
  pluginDataDir: string;
  instanceId: string | undefined;
  logger: PipelineLogger;
  layer: "l2" | "l3";
  status: MemoryGenerationStatus;
  vectorStore: IMemoryStore | undefined;
  /** Sessions that the run read. */
  sessions: Array<{ sessionId?: string; userId?: string }>;
  /** Reuse the id of the run, so records written during the run point at this log. */
  generationId?: string;
  fields: Omit<
    MemoryGenerationLog,
    "schema_version" | "log_id" | "generation_id" | "instance_id" | "layer" | "status" | "output_refs" | "finished_at_ms" | "latency_ms"
  >;
}): Promise<void> {
  try {
    const finishedAt = Date.now();
    const identity = buildGenerationLogIdentity(p.layer, finishedAt, undefined, p.status, p.generationId);
    const log: MemoryGenerationLog = {
      schema_version: 1,
      log_id: identity.logId,
      generation_id: identity.generationId,
      instance_id: p.instanceId ?? "standalone",
      layer: p.layer,
      status: p.status,
      ...p.fields,
      output_refs: [],
      finished_at_ms: finishedAt,
      latency_ms: finishedAt - p.fields.started_at_ms,
    };
    const rootStorage = p.storage ?? new StorageAdapter(new LocalStorageBackend(p.pluginDataDir));
    const logStore = new MemoryGenerationLogStore(rootStorage, p.instanceId ?? "standalone");
    await writeGenerationProvenanceBestEffort({
      layer: p.layer,
      logger: p.logger,
      writeLog: () => logStore.write(log, identity.key),
      writeSessions: sessionRowsWriter(p.vectorStore, log, identity.key, p.sessions),
    });
  } catch (err) {
    p.logger.warn(`${TAG} [${p.layer.toUpperCase()}] generation log not written; run result is not changed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ============================
// L2 Runner factory
// ============================

/**
 * Create the standard L2 runner function (scene extraction).
 *
 * Reads L1 memory records (incremental via VectorStore or JSONL fallback),
 * runs SceneExtractor, and returns the latest cursor for pipeline-manager
 * to track incremental progress.
 *
 * Used by both `index.ts` (live runtime) and `seed-runtime.ts` (seed CLI).
 */
export function createL2Runner(opts: {
  pluginDataDir: string;
  cfg: MemoryTdaiConfig;
  openclawConfig: unknown;
  vectorStore: IMemoryStore | undefined;
  logger: PipelineLogger;
  instanceId?: string;
  /** Host-neutral LLM runner for L2 scene extraction (standalone/gateway mode). Must have enableTools=true. */
  llmRunner?: import("../core/types.js").LLMRunner;
  /** StorageAdapter for file operations (COS/local). */
  storage?: StorageAdapter;
  /**
   * 跨节点保护 checkpoint 读改写的分布式锁配置。
   * service 模式下必须提供，否则同instance 的多节点并发会丢失计数器修复结果。
   */
  checkpointLock?: import("./checkpoint.js").CheckpointLockOptions;
  /** Service-task correlation. Omitted for the in-process scheduler. */
  executionContext?: L3JevExecutionContext;
}): L2Runner {
  const { pluginDataDir, cfg, openclawConfig, vectorStore, logger, instanceId, llmRunner, storage, checkpointLock } = opts;
  let profileBaseline = new Map<string, { version: number; contentMd5: string; createdAtMs: number }>();
  let loggedProjectFallback = false;

  return async (sessionKey: string, cursor?: string) => {
    const jevGateId = opts.executionContext?.jevGateId ?? randomUUID();
    let latestSceneDiff: L2SceneDiffDiagnostic | undefined;
    const profileFilter = parseProfileL2Key(sessionKey);
    logger.debug?.(
      `${TAG} [L2] session=${sessionKey}, profile=${profileFilter ? buildIsolationScope(profileFilter) : "(legacy-session)"}, updatedAfter=${cursor ?? "(full)"}`,
    );

    if (!openclawConfig && !llmRunner) {
      logger.warn(`${TAG} [L2] No OpenClaw config and no LLM runner, skipping scene extraction`);
      return;
    }

    let records: Array<{ content: string; created_at: string; id: string; updatedAt: string; teamId?: string; userId?: string; agentId?: string; sessionId?: string; taskId?: string; projectKey?: string; projectHash?: string }>;

    if (vectorStore && !vectorStore.isDegraded()) {
      const { queryMemoryRecords } = await import("../core/record/l1-reader.js");
      const memRecords = await queryMemoryRecords(vectorStore, profileFilter ? {
        teamId: profileFilter.teamId,
        userId: profileFilter.userId,
        agentId: profileFilter.agentId,
        sessionId: profileFilter.sessionId,
        updatedAfter: cursor,
      } : {
        sessionKey,
        updatedAfter: cursor,
      }, logger);

      if (memRecords.length === 0) {
        logger.debug?.(
          `${TAG} [L2] No new L1 records since cursor (session=${sessionKey}, updatedAfter=${cursor ?? "(full)"}), skipping scene extraction`,
        );
        return { skipped: true };
      }

      logger.debug?.(
        `${TAG} [L2] Incremental query returned ${memRecords.length} record(s) (session=${sessionKey})`,
      );

      records = memRecords.map((r) => ({
        content: r.content,
        created_at: r.createdAt,
        id: r.id,
        updatedAt: r.updatedAt,
        teamId: r.teamId,
        userId: r.userId,
        agentId: r.agentId,
        sessionId: r.sessionId,
        taskId: r.taskId,
        projectKey: r.projectKey,
        projectHash: r.projectHash,
      }));
    } else {
      throw new Error(`${TAG} [L2] VectorStore unavailable — cannot read L1 memories for scene extraction (session=${sessionKey})`);
    }

    if (records.length === 0) {
      logger.debug?.(`${TAG} [L2] No new L1 records found (session=${sessionKey}), skipping scene extraction`);
      return;
    }

    // One group per (profile scope, project). A memory without a project keeps
    // the pre-project grouping, so its extraction is unchanged. Project files
    // need a storage adapter to be partitioned: without one (plain-file mode)
    // every memory joins the user-global group, as before projects existed.
    const grouped = new Map<string, typeof records>();
    let loggedInvalidHash = false;
    for (const record of records) {
      // Core accepts only 16-hex hashes on write; a row with another value is
      // treated as "no project" so that one bad row cannot fail every L2 run
      // of the scope.
      if (record.projectHash && !isProjectHash(record.projectHash) && !loggedInvalidHash) {
        loggedInvalidHash = true;
        logger.warn(`${TAG} [L2] Invalid project_hash on L1 record ${record.id}; extracted without a project`);
      }
      const projectHash = storage && isProjectHash(record.projectHash) ? record.projectHash : undefined;
      if (record.projectHash && !storage && !loggedProjectFallback) {
        loggedProjectFallback = true;
        logger.debug?.(`${TAG} [L2] No storage adapter: project memories are extracted into the user-global scene set`);
      }
      const key = projectHash
        ? `${buildIsolationScope(record)}|project:${projectHash}`
        : buildIsolationScope(record);
      const list = grouped.get(key) ?? [];
      list.push(record);
      grouped.set(key, list);
    }

    let processedTotal = 0;
    let anyEmptyExtraction = false;
    const l2PromptTargets = [...grouped.values()].map((groupRecords) => ({
      teamId: groupRecords[0]?.teamId,
      agentId: groupRecords[0]?.agentId,
      layer: "l2" as const,
    }));
    const l2Prompts = await resolveMemoryPrompts(vectorStore, l2PromptTargets);
    for (const groupRecords of grouped.values()) {
      const ctx = groupRecords[0];
      const scopeStorage = scopedStorage(storage, ctx);
      const scopeDataDir = scopedDataDir(pluginDataDir, ctx);
      const groupScope = buildIsolationScope(ctx);
      // Set only when a storage adapter exists (see grouping above).
      const projectHash = scopeStorage && isProjectHash(ctx.projectHash) ? ctx.projectHash : undefined;
      // The project view maps every key into the project prefix inside this
      // scope, so the extractor, its file tools and its checkpoint cannot touch
      // a user-global file. The data directory is only a fallback path; the
      // storage view is authoritative.
      const groupStorage = projectHash ? createProjectScopedStorage(scopeStorage!, projectHash) : scopeStorage;
      const groupDataDir = projectHash ? path.join(scopeDataDir, "projects", projectHash) : scopeDataDir;
      const scopeProfileOptions = profileOptionsForScope(groupScope);
      const groupProfileOptions: ProfileScopeOptions | undefined = projectHash
        ? { ...scopeProfileOptions, projectHash }
        : scopeProfileOptions;
      // A project run also moves the user-global persona counters, because the
      // user-global persona is built from the scenes of every project.
      const scopeCheckpoint = projectHash
        ? new CheckpointManager(scopeDataDir, logger, scopeStorage, checkpointLock)
        : undefined;
      const groupBaseline = vectorStore?.pullProfiles && !vectorStore.isDegraded()
        ? await pullProfilesToLocal(groupDataDir, vectorStore, logger, groupStorage, groupProfileOptions)
        : profileBaseline;

      const extractor = new SceneExtractor({
        dataDir: groupDataDir,
        config: openclawConfig!,
        model: cfg.persona.model,
        promptMode: cfg.persona.promptMode,
        memoryPrompt: l2Prompts.get(memoryPromptResolveKey({
          teamId: ctx.teamId,
          agentId: ctx.agentId,
          layer: "l2",
        })),
        maxScenes: cfg.persona.maxScenes,
        sceneBackupCount: cfg.persona.sceneBackupCount,
        logger,
        instanceId,
        llmRunner,
        storage: groupStorage,
        // langfuse: 透传身份四元组，UI 上可按 user/session 列过滤
        traceContext: { teamId: ctx.teamId, userId: ctx.userId, agentId: ctx.agentId, sessionId: ctx.sessionId },
      });

      const memories = groupRecords.map((r) => ({
        content: r.content,
        created_at: r.created_at,
        id: r.id,
      }));

      const preCheckpoint = new CheckpointManager(groupDataDir, logger, groupStorage, checkpointLock);
      const preState = await preCheckpoint.read();
      const preScenesProcessed = preState.scenes_processed;
      const preTotalProcessed = preState.total_processed;

      const l2StartMs = Date.now();
      const resolvedL2Prompt = l2Prompts.get(memoryPromptResolveKey({
        teamId: ctx.teamId,
        agentId: ctx.agentId,
        layer: "l2",
      }));
      const writeL2NoOutputLog = (
        status: MemoryGenerationStatus,
        detail: { error?: { code: string; message: string; kind?: string }; emptyReason?: string },
      ): Promise<void> => writeNoOutputGenerationLog({
        storage, pluginDataDir, instanceId, logger, layer: "l2", status, vectorStore,
        sessions: groupRecords,
        fields: {
          team_id: ctx.teamId,
          agent_id: ctx.agentId,
          user_id: ctx.userId,
          session_id: ctx.sessionId,
          task_id: ctx.taskId,
          prompt: buildPromptGenerationRef(resolvedL2Prompt, "l2"),
          input_refs: groupRecords.map((record) => ({ layer: "l1" as const, record_id: record.id })),
          model: cfg.persona.model,
          prompt_mode: cfg.persona.promptMode,
          started_at_ms: l2StartMs,
          ...(detail.error ? { error_code: detail.error.code, error_message: detail.error.message } : {}),
          ...(detail.error?.kind ? { error_kind: detail.error.kind } : {}),
          ...(detail.emptyReason ? { empty_reason: detail.emptyReason } : {}),
        },
      });
      // Read before the run, to tell which lines the run adds.
      const topicsBefore = documentTexts(await listLocalProfiles(groupDataDir, groupStorage, groupProfileOptions), "l2");
      let extractResult: Awaited<ReturnType<SceneExtractor["extract"]>>;
      try {
        extractResult = await extractor.extract(memories);
      } catch (err) {
        await writeL2NoOutputLog("failed", { error: { code: "exception", message: generationLogErrorText(err) } });
        throw err;
      }
      if (!extractResult.success) {
        await writeL2NoOutputLog("failed", {
          error: { code: "scene_extract_failed", message: generationLogErrorText(extractResult.error ?? "unknown error"), kind: extractResult.errorKind },
        });
        throw new Error(
          `${TAG} [L2] Scene extraction failed (scope=${groupScope}${projectHash ? `, project=${projectHash}` : ""}): ${extractResult.error ?? "unknown error"}`,
        );
      }
      if (extractResult.memoriesProcessed <= 0) continue;
      if (extractResult.emptyExtraction) {
        anyEmptyExtraction = true;
        logger.warn(`${TAG} [L2] Extraction produced no file changes (empty run), skipping checkpoint increment`);
        await writeL2NoOutputLog("succeeded", { emptyReason: "no_scene_written" });
        continue;
      }
      const diagnosticsMode = cfg.persona.jev?.diagnostics?.mode ?? "off";
      if (extractResult.sceneDiff && diagnosticsMode !== "off") {
        latestSceneDiff = summarizeSceneDiff(extractResult.sceneDiff);
        const fullDiagnostics = diagnosticsMode === "full";
        emitJevDiagnostic(logger, diagnosticsMode, "memory.l2.scene_diff", {
          instance_id: instanceId,
          team_id: ctx.teamId,
          user_id: ctx.userId,
          agent_id: ctx.agentId,
          session_id: ctx.sessionId,
          l2_task_id: opts.executionContext?.l2TaskId,
          l3_task_id: opts.executionContext?.l3TaskId,
          jev_gate_id: jevGateId,
          prompt_version: JEV_PROMPT_VERSION,
        }, {
          ...latestSceneDiff,
          scene_meta: {
            created: extractResult.sceneDiff.created.map((scene) => ({
              filename: scene.filename,
              created: scene.created,
              updated: scene.updated,
              summary_sha256: createHash("sha256").update(scene.summary).digest("hex"),
              summary_chars: scene.summary.length,
              heat: scene.heat,
              ...(fullDiagnostics ? { summary: scene.summary } : {}),
            })),
            updated: extractResult.sceneDiff.updated.map(({ before, after }) => ({
              filename: after.filename,
              before: {
                created: before.created,
                updated: before.updated,
                summary_sha256: createHash("sha256").update(before.summary).digest("hex"),
                summary_chars: before.summary.length,
                heat: before.heat,
                ...(fullDiagnostics ? { summary: before.summary } : {}),
              },
              after: {
                created: after.created,
                updated: after.updated,
                summary_sha256: createHash("sha256").update(after.summary).digest("hex"),
                summary_chars: after.summary.length,
                heat: after.heat,
                ...(fullDiagnostics ? { summary: after.summary } : {}),
              },
            })),
            deleted: extractResult.sceneDiff.deleted.map((scene) => ({
              filename: scene.filename,
              created: scene.created,
              updated: scene.updated,
              summary_sha256: createHash("sha256").update(scene.summary).digest("hex"),
              summary_chars: scene.summary.length,
              heat: scene.heat,
              ...(fullDiagnostics ? { summary: scene.summary } : {}),
            })),
          },
          updated_timestamp_invariants: extractResult.sceneDiff.updated.map(({ before, after }) => ({
            filename: after.filename,
            content_changed: before.content !== after.content,
            updated_strictly_advanced:
              Number.isFinite(Date.parse(before.updated)) &&
              Number.isFinite(Date.parse(after.updated)) &&
              Date.parse(after.updated) > Date.parse(before.updated),
          })),
          ...(fullDiagnostics ? {
            created_final_content: extractResult.sceneDiff.created.map((scene) => ({
              filename: scene.filename, content: scene.raw,
            })),
            updated_final_content: extractResult.sceneDiff.updated.map(({ after }) => ({
              filename: after.filename, content: after.raw,
            })),
          } : {}),
        });
      }

      //⚠️ 这里**不能**用 `checkpoint.write({...postState})`：
      //
      // postState 是跨越了整个 L2 LLM 抽取（数秒~数十秒）的旧快照，而write()
      // 是「整对象覆盖 + 只有进程内锁」。用它写回会把这期间其他节点合法推进的
      // runner_states / pipeline_states 全部抹掉（L1 游标丢失 → 重复抽取）。
      //
      // 正确做法：走 repairMonotonicCounters()，在分布式锁保护的临界区内重读，
      // 只对这两个标量做单调取大，绝不触碰其他字段。
      const checkpoint = new CheckpointManager(groupDataDir, logger, groupStorage, checkpointLock);
      const repaired = await checkpoint.repairMonotonicCounters({
        scenes_processed: preScenesProcessed,
        total_processed: preTotalProcessed,
      });
      if (repaired) {
        logger.warn(
          `${TAG} [L2] ⚠️ Checkpoint counter regression detected and repaired ` +
          `(scenes_processed >= ${preScenesProcessed}, total_processed >= ${preTotalProcessed})`,
        );
      }

      const l2FinishedAt = Date.now();
      const l2PromptRef = buildPromptGenerationRef(resolvedL2Prompt, "l2");
      const localProfiles = await listLocalProfiles(groupDataDir, groupStorage, groupProfileOptions);
      let changedProfiles = localProfiles
        .filter((profile) => groupBaseline.get(profile.id)?.contentMd5 !== profile.contentMd5 || !groupBaseline.has(profile.id));
      if (vectorStore && supportsProfileSyncWrite(vectorStore)) {
        changedProfiles = (await syncLocalProfilesToStore(
          groupDataDir, vectorStore, groupBaseline, logger, groupStorage, groupProfileOptions,
        )) ?? changedProfiles;
      }
      // Every counter below moves through a locked read-modify-write, never a
      // whole-object write (see the warning above).
      const advanceCounters = async () => {
        await checkpoint.incrementScenesProcessed();
        await checkpoint.incrementMemoriesSincePersona(extractResult.memoriesProcessed);
        if (scopeCheckpoint) {
          await scopeCheckpoint.incrementScenesProcessed();
          await scopeCheckpoint.incrementMemoriesSincePersona(extractResult.memoriesProcessed);
        }
      };
      const topicsAfter = documentTexts(localProfiles, "l2");
      // A topic that the run deleted is an output too, though no profile is left for it.
      const deletedTopicIds = [...topicsBefore.keys()].filter((id) => !topicsAfter.has(id));
      if (changedProfiles.length === 0 && deletedTopicIds.length === 0) {
        logger.debug?.(`${TAG} [L2] No changed Scene profiles, skipping generation provenance`);
        await writeL2NoOutputLog("succeeded", { emptyReason: "no_profile_change" });
        await advanceCounters();
        processedTotal += extractResult.memoriesProcessed;
        continue;
      }
      const l2AnchorId = changedProfiles[0]?.id ?? deletedTopicIds[0];
      const l2Identity = buildGenerationLogIdentity("l2", l2FinishedAt, l2AnchorId);
      const l2Provenance = buildGenerationProvenance(l2Identity, l2PromptRef);
      const rootStorage = storage ?? new StorageAdapter(new LocalStorageBackend(pluginDataDir));
      const l2Log: MemoryGenerationLog = {
        schema_version: 1,
        log_id: l2Identity.logId,
        generation_id: l2Identity.generationId,
        instance_id: instanceId ?? "standalone",
        layer: "l2",
        status: "succeeded",
        team_id: ctx.teamId,
        agent_id: ctx.agentId,
        user_id: ctx.userId,
        session_id: ctx.sessionId,
        task_id: ctx.taskId,
        prompt: l2PromptRef,
        anchor_memory_id: l2AnchorId,
        input_refs: groupRecords.map((record) => ({ layer: "l1", record_id: record.id })),
        output_refs: [
          ...changedProfiles.map((profile) => ({ layer: "l2" as const, record_id: profile.id })),
          ...deletedTopicIds.map((id) => ({ layer: "l2" as const, record_id: id })),
        ],
        added_lines: addedLines(topicsBefore, topicsAfter),
        model: cfg.persona.model,
        prompt_mode: cfg.persona.promptMode,
        started_at_ms: l2StartMs,
        finished_at_ms: l2FinishedAt,
        latency_ms: l2FinishedAt - l2StartMs,
      };
      const l2LogStore = new MemoryGenerationLogStore(rootStorage, instanceId ?? "standalone");
      await writeGenerationProvenanceBestEffort({
        layer: "l2",
        logger,
        writeLog: () => l2LogStore.write(l2Log, l2Identity.key),
        writeSessions: sessionRowsWriter(vectorStore, l2Log, l2Identity.key, groupRecords),
        writeRefs: vectorStore?.upsertMemoryGenerationRefs && changedProfiles.length > 0
          ? () => vectorStore.upsertMemoryGenerationRefs!(changedProfiles.map((profile) => ({
              generation_ref_id: buildMemoryGenerationRefId("l2", profile.id),
              layer: "l2" as const,
              memory_id: profile.id,
              ...l2Provenance,
              created_at_ms: l2FinishedAt,
            })))
          : undefined,
      });
      await advanceCounters();
      processedTotal += extractResult.memoriesProcessed;
    }

    if (processedTotal > 0) {
      const latestCursor = records.reduce((latest, r) => r.updatedAt > latest ? r.updatedAt : latest, "");
      logger.debug?.(`${TAG} [L2] Extraction complete: processed=${processedTotal}, latestCursor=${latestCursor}`);
      return {
        latestCursor: latestCursor || undefined,
        sceneDiff: latestSceneDiff,
        jevGateId,
      };
    }
    if (anyEmptyExtraction) return { skipped: true };
  };
}

// ============================
// L3 Runner factory
// ============================

/**
 * Create the standard L3 runner function (persona generation).
 *
 * Uses PersonaTrigger to check if generation is needed, then runs
 * PersonaGenerator. Used by both `index.ts` and `seed-runtime.ts`.
 */
export function createL3Runner(opts: {
  pluginDataDir: string;
  cfg: MemoryTdaiConfig;
  openclawConfig: unknown;
  vectorStore?: IMemoryStore;
  logger: PipelineLogger;
  instanceId?: string;
  /** Host-neutral LLM runner for L3 persona generation (standalone/gateway mode). Must have enableTools=true. */
  llmRunner?: import("../core/types.js").LLMRunner;
  /**
   * Text-only runner (enableTools=false) for the persona's user-global scope
   * check. When absent, PersonaGenerator builds one on the persona model.
   */
  scopeJudgeRunner?: import("../core/types.js").LLMRunner;
  /** StorageAdapter for file operations (COS/local). */
  storage?: StorageAdapter;
  checkpointLock?: import("./checkpoint.js").CheckpointLockOptions;
}): ((context?: L3JevExecutionContext) => Promise<void>) {
  const { pluginDataDir, cfg, openclawConfig, vectorStore, logger, instanceId, llmRunner, scopeJudgeRunner, storage } = opts;

  return async (context?: L3JevExecutionContext) => {
    const scopes = await discoverProfileScopes(pluginDataDir, storage, logger);
    const taskIsolation = context &&
      (context.teamId || context.userId || context.agentId)
      ? {
          teamId: context.teamId,
          userId: context.userId,
          agentId: context.agentId,
          sessionId: context.sessionId,
        }
      : undefined;
    // Service tasks hold one agent-scoped lock and must only touch that
    // originating profile. The in-process scheduler has no task identity and
    // retains the legacy behavior of walking every discovered profile scope.
    const executionScopes = taskIsolation
      ? [buildProfileIsolationScope(taskIsolation)]
      : scopes.length > 0
        ? scopes
        : [DEFAULT_PROFILE_SCOPE];
    let generatedAny = false;
    const l3PromptTargets = executionScopes.map((scope) => {
      // The default scope ("global") carries no team/agent, so parsing yields
      // undefined — a prompt target with both dimensions unset, which is the
      // right lookup key for it.
      const isolation = parseProfileIsolationScope(scope) ?? {};
      return { teamId: isolation.teamId, agentId: isolation.agentId, layer: "l3" as const };
    });
    const l3Prompts = await resolveMemoryPrompts(vectorStore, l3PromptTargets);

    type L3Outcome = "generated" | "unchanged" | "failed" | "judge_failed";

    const forced = context?.forceRegenerate;
    const report = (r: L3GenerationReport): void => {
      try {
        context?.onGenerationSettled?.(r);
      } catch (err) {
        logger.warn(`${TAG} [L3] generation report callback failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    const abortError = (): Error =>
      context?.signal?.reason instanceof Error
        ? context.signal.reason
        : new Error(`${TAG} [L3] Task aborted before persona generation`);

    /**
     * Run one persona generator and settle its result: sync the changed
     * profiles, write provenance, move the checkpoint and emit diagnostics.
     * The user-global run and each project run share it. They differ only in
     * the storage view, the data directory and the profile options. The
     * checkpoint moves on "generated" and "unchanged" only; a "failed" run
     * leaves it untouched, so the next trigger retries.
     */
    const settleGeneration = async (a: {
      generator: PersonaGenerator;
      generationReason: string;
      /** Log suffix that names the scope (and project) of the run. */
      label: string;
      scopeIsolation: Partial<ProfileIsolation>;
      dataDir: string;
      store: StorageAdapter | undefined;
      profileOptions: ProfileScopeOptions | undefined;
      profileBaseline: Map<string, { version: number; contentMd5: string; createdAtMs: number }>;
      /** Record ids of the L2 scenes the run read, for generation provenance. */
      inputSceneIds: string[];
      resolvedL3Prompt: ReturnType<typeof l3Prompts.get>;
      l3StartMs: number;
      gateId?: string;
      projectHash?: string;
      personaBeforeHash?: string;
      scopeStartedAt: number;
      jevAddedLockMs: number;
      /** Key of the backup a forced run made before it started. */
      backupKey?: string | null;
    }): Promise<L3Outcome> => {
      const { scopeIsolation, dataDir, store, profileOptions, profileBaseline, gateId, projectHash, personaBeforeHash, scopeStartedAt, jevAddedLockMs } = a;
      // A run that failed or wrote no profile change still gets a log, so the
      // log tells why the persona was not changed, kept or rejected.
      const writeNoOutputLog = (
        status: MemoryGenerationStatus,
        detail: { error?: { code: string; message: string; kind?: string }; emptyReason?: string } = {},
      ): Promise<void> => writeNoOutputGenerationLog({
        storage, pluginDataDir, instanceId, logger, layer: "l3", status, vectorStore,
        sessions: L3_SESSION_ROWS,
        generationId: a.generator.generationId,
        fields: {
          team_id: scopeIsolation.teamId,
          agent_id: scopeIsolation.agentId,
          user_id: scopeIsolation.userId,
          session_id: scopeIsolation.sessionId,
          prompt: buildPromptGenerationRef(a.resolvedL3Prompt, "l3"),
          input_refs: a.inputSceneIds.map((recordId) => ({ layer: "l2" as const, record_id: recordId })),
          model: cfg.persona.model,
          ...(projectHash ? { variant: "project" as const } : { prompt_mode: cfg.persona.promptMode }),
          started_at_ms: a.l3StartMs,
          ...(detail.error ? {
            error_code: detail.error.code,
            error_message: detail.error.message,
            ...(detail.error.kind ? { error_kind: detail.error.kind } : {}),
          } : {}),
          ...(detail.emptyReason ? { empty_reason: detail.emptyReason } : {}),
          // Read after the run: the generator sets it during the run.
          ...(a.generator.scopeCheckSummary ? { scope_check: a.generator.scopeCheckSummary } : {}),
        },
      });
      // Read before the run, to tell which lines the run adds.
      const personaTextsBefore = documentTexts(await listLocalProfiles(dataDir, store, profileOptions), "l3");
      let genResult: Awaited<ReturnType<PersonaGenerator["generateLocalPersona"]>>;
      try {
        genResult = await a.generator.generateLocalPersona(a.generationReason);
      } catch (err) {
        // An aborted task is retried; it is not a failed run.
        if (!context?.signal?.aborted) {
          await writeNoOutputLog("failed", { error: { code: "exception", message: generationLogErrorText(err) } });
        }
        throw err;
      }
      // An aborted task must not move the checkpoint or sync profiles: the
      // task is retried, and a moved checkpoint would hide the pending work.
      if (context?.signal?.aborted) throw abortError();

      const checkpoint = new CheckpointManager(dataDir, logger, store, opts.checkpointLock);
      const cp = await checkpoint.read();
      const personaMarker = cp.total_processed;
      const generationId = a.generator.generationId;
      const scopeCheck = a.generator.scopeCheckSummary;
      const settle = (outcome: L3GenerationReport["outcome"]): void => report({
        scope: projectHash ? "project" : "user-global",
        projectHash,
        outcome,
        generationId,
        scopeCheck,
        backupKey: a.backupKey,
      });
      const l3PromptRef = buildPromptGenerationRef(a.resolvedL3Prompt, "l3");
      const runDetail = a.generator.runDetail;

      if (genResult === "judge_failed") {
        // The judge gave no verdict and the previous persona is back in place.
        // Nothing is retried: the failure is recorded, and the threshold trigger
        // decides the next run. A manual run keeps the normal schedule.
        await checkpoint.dropPendingPersonaRun({ keepSchedule: !!forced });
        logger.error(
          `${TAG} [L3] Scope judge gave no verdict (${a.label}, kind=${scopeCheck?.error_kind ?? "unknown"}, ` +
          `reason=${scopeCheck?.reason ?? "unknown"}); the previous persona was kept`,
        );
        await writeNoOutputLog("failed", {
          error: {
            code: "SCOPE_JUDGE_FAILED",
            message: `The scope judge gave no verdict (${scopeCheck?.reason ?? "unknown"}); the previous persona was kept.`,
          },
        });
        emitCheckpointDiagnostic({
          logger, cfg, instanceId, context, gateId, scopeIsolation, projectHash,
          generationResult: "failed", checkpointBefore: cp.last_persona_time,
          checkpointAfter: cp.last_persona_time, advanceReason: "scope_judge_failed",
          personaBeforeHash,
          personaAfterHash: await readPersonaBodyHash(dataDir, store),
          scopeStartedAt, jevAddedLockMs,
        });
        settle("judge_failed");
        return "judge_failed";
      }

      if (genResult === "failed") {
        await writeNoOutputLog("failed", {
          error: {
            code: runDetail?.code ?? "generation_failed",
            message: runDetail?.message ?? "Persona generation failed.",
            kind: runDetail?.errorKind,
          },
        });
        emitCheckpointDiagnostic({
          logger, cfg, instanceId, context, gateId, scopeIsolation, projectHash,
          generationResult: "failed", checkpointBefore: cp.last_persona_time,
          checkpointAfter: cp.last_persona_time, advanceReason: "generation_failed",
          personaBeforeHash,
          personaAfterHash: await readPersonaBodyHash(dataDir, store),
          scopeStartedAt, jevAddedLockMs,
        });
        settle("failed");
        return "failed";
      }
      if (genResult === "unchanged") {
        logger.info(`${TAG} [L3] Persona generation skipped (no changes, ${a.label})`);
        await writeNoOutputLog("succeeded", { emptyReason: runDetail?.code ?? "unchanged" });
        await checkpoint.markPersonaGenerated(personaMarker);
        const after = await checkpoint.read();
        emitCheckpointDiagnostic({
          logger, cfg, instanceId, context, gateId, scopeIsolation, projectHash,
          generationResult: "unchanged", checkpointBefore: cp.last_persona_time,
          checkpointAfter: after.last_persona_time, advanceReason: "generator_unchanged",
          personaBeforeHash,
          personaAfterHash: await readPersonaBodyHash(dataDir, store),
          scopeStartedAt, jevAddedLockMs,
        });
        settle("unchanged");
        return "unchanged";
      }

      const l3FinishedAt = Date.now();
      const localProfiles = await listLocalProfiles(dataDir, store, profileOptions);
      let changedProfiles = localProfiles
        .filter((profile) => profileBaseline.get(profile.id)?.contentMd5 !== profile.contentMd5 || !profileBaseline.has(profile.id));
      if (vectorStore && supportsProfileSyncWrite(vectorStore)) {
        changedProfiles = (await syncLocalProfilesToStore(
          dataDir, vectorStore, profileBaseline, logger, store, profileOptions,
        )) ?? changedProfiles;
      }
      if (changedProfiles.length === 0) {
        logger.debug?.(`${TAG} [L3] No changed Persona profiles, skipping generation provenance`);
        await writeNoOutputLog("succeeded", { emptyReason: "no_profile_change" });
        await checkpoint.markPersonaGenerated(personaMarker);
        const checkpointAfterSync = await checkpoint.read();
        emitCheckpointDiagnostic({
          logger, cfg, instanceId, context, gateId, scopeIsolation, projectHash,
          generationResult: "generated",
          checkpointBefore: cp.last_persona_time,
          checkpointAfter: checkpointAfterSync.last_persona_time,
          advanceReason: "generation_succeeded_no_profile_diff",
          personaBeforeHash,
          personaAfterHash: await readPersonaBodyHash(dataDir, store),
          scopeStartedAt,
          jevAddedLockMs,
        });
        settle("generated");
        return "generated";
      }
      const l3Identity = buildGenerationLogIdentity("l3", l3FinishedAt, changedProfiles[0]?.id, "succeeded", generationId);
      const l3Provenance = buildGenerationProvenance(l3Identity, l3PromptRef);
      const rootStorage = storage ?? new StorageAdapter(new LocalStorageBackend(pluginDataDir));
      const l3Log: MemoryGenerationLog = {
        schema_version: 1,
        log_id: l3Identity.logId,
        generation_id: l3Identity.generationId,
        instance_id: instanceId ?? "standalone",
        layer: "l3",
        status: "succeeded",
        team_id: scopeIsolation.teamId,
        agent_id: scopeIsolation.agentId,
        user_id: scopeIsolation.userId,
        session_id: scopeIsolation.sessionId,
        prompt: l3PromptRef,
        anchor_memory_id: changedProfiles[0]?.id,
        input_refs: a.inputSceneIds.map((recordId) => ({ layer: "l2" as const, record_id: recordId })),
        output_refs: changedProfiles.map((profile) => ({ layer: "l3", record_id: profile.id })),
        added_lines: addedLines(personaTextsBefore, documentTexts(localProfiles, "l3")),
        model: cfg.persona.model,
        // A project document has one prompt for every prompt mode, so the
        // configured mode does not describe it.
        ...(projectHash ? { variant: "project" as const } : { prompt_mode: cfg.persona.promptMode }),
        started_at_ms: a.l3StartMs,
        finished_at_ms: l3FinishedAt,
        latency_ms: l3FinishedAt - a.l3StartMs,
        ...(scopeCheck ? { scope_check: scopeCheck } : {}),
      };
      const l3LogStore = new MemoryGenerationLogStore(rootStorage, instanceId ?? "standalone");
      await writeGenerationProvenanceBestEffort({
        layer: "l3",
        logger,
        writeLog: () => l3LogStore.write(l3Log, l3Identity.key),
        writeSessions: sessionRowsWriter(vectorStore, l3Log, l3Identity.key, L3_SESSION_ROWS),
        writeRefs: vectorStore?.upsertMemoryGenerationRefs && changedProfiles.length > 0
          ? () => vectorStore.upsertMemoryGenerationRefs!(changedProfiles.map((profile) => ({
              generation_ref_id: buildMemoryGenerationRefId("l3", profile.id),
              layer: "l3" as const,
              memory_id: profile.id,
              ...l3Provenance,
              created_at_ms: l3FinishedAt,
            })))
          : undefined,
      });

      await checkpoint.markPersonaGenerated(personaMarker);
      const checkpointAfterGeneration = await checkpoint.read();
      emitCheckpointDiagnostic({
        logger, cfg, instanceId, context, gateId, scopeIsolation, projectHash,
        generationResult: "generated", checkpointBefore: cp.last_persona_time,
        checkpointAfter: checkpointAfterGeneration.last_persona_time,
        advanceReason: "generation_succeeded",
        personaBeforeHash,
        personaAfterHash: await readPersonaBodyHash(dataDir, store),
        scopeStartedAt,
        jevAddedLockMs,
      });
      logger.info(`${TAG} [L3] Persona generation succeeded (${a.label})`);
      settle("generated");
      return "generated";
    };

    /**
     * The user-global run of one scope. Returns false when no LLM is available
     * at all, so the caller stops; any other early exit returns true. A failed
     * generation throws.
     */
    const runUserGlobalScope = async (scope: string): Promise<boolean> => {
      const scopeStartedAt = Date.now();
      const scopedDir = scopedDataDirForScope(pluginDataDir, scope);
      const scopedStore = scopedStorageForScope(storage, scope);
      // The user-global persona is built from the scenes of every project.
      // This view widens only the scene index; persona, checkpoint and profile
      // sync keep using `scopedStore`, so they still address user-global files.
      const sceneStore = scopedStore ? createAllProjectsSceneView(scopedStore) : undefined;
      const profileOptions = profileOptionsForScope(scope);
      const personaBeforeHash = (cfg.persona.jev?.diagnostics?.mode ?? "off") === "off"
        ? undefined
        : await readPersonaBodyHash(scopedDir, scopedStore);

      const trigger = new PersonaTrigger({
        dataDir: scopedDir,
        interval: cfg.persona.triggerEveryN,
        logger,
        storage: scopedStore,
      });

      // A manual regeneration skips the trigger and the JEV gate.
      const triggerResult = forced
        ? { should: true, reason: `manual regeneration: ${forced.reason}` }
        : await trigger.shouldGenerate();
      let shouldGenerate = triggerResult.should;
      let generationReason = triggerResult.reason;
      let jevAddedLockMs = 0;
      let gateId = context?.jevGateId;
      const scopeIsolation = parseProfileIsolationScope(scope) ?? {};
      if (!shouldGenerate && cfg.persona.triggerMode === "jev") {
        const gateStartedAt = Date.now();
        const gate = await evaluateL3JevGate({
          dataDir: scopedDir,
          cfg,
          logger,
          instanceId,
          storage: sceneStore,
          checkpointLock: opts.checkpointLock,
          triggerReason: triggerResult.reason,
          context: {
            ...context,
            teamId: scopeIsolation.teamId ?? context?.teamId,
            userId: scopeIsolation.userId ?? context?.userId,
            agentId: scopeIsolation.agentId ?? context?.agentId,
            sessionId: scopeIsolation.sessionId ?? context?.sessionId,
          },
        });
        jevAddedLockMs = Date.now() - gateStartedAt;
        gateId = gate.gateId;
        shouldGenerate = gate.shouldGenerate;
        generationReason = gate.label
          ? `JEV(${JEV_PROMPT_VERSION}): ${gate.label}`
          : `JEV(${JEV_PROMPT_VERSION}) deferred: ${gate.reason}`;
      } else if (cfg.persona.triggerMode === "jev") {
        // Existing trigger policy has priority and bypasses JEV.
        emitJevDiagnostic(logger, cfg.persona.jev.diagnostics.mode, "memory.l3_jev.eligibility", {
          instance_id: instanceId,
          team_id: scopeIsolation.teamId ?? context?.teamId,
          user_id: scopeIsolation.userId ?? context?.userId,
          agent_id: scopeIsolation.agentId ?? context?.agentId,
          session_id: scopeIsolation.sessionId ?? context?.sessionId,
          l2_task_id: context?.l2TaskId,
          l3_task_id: context?.l3TaskId,
          jev_gate_id: gateId ?? "not-created",
          prompt_version: "l3-memory-change-v1",
        }, {
          trigger_mode: cfg.persona.triggerMode,
          persona_trigger_should: true,
          persona_trigger_reason: triggerResult.reason,
          call_expected: false,
          suppression_reason: "persona_trigger_bypass",
        });
      }
      if (!shouldGenerate) {
        logger.debug?.(`${TAG} [L3] Persona generation not needed (scope=${scope}, reason=${generationReason})`);
        if ((cfg.persona.jev?.diagnostics?.mode ?? "off") !== "off") {
          const skippedCheckpoint = await new CheckpointManager(scopedDir, logger, scopedStore, opts.checkpointLock).read();
          emitCheckpointDiagnostic({
            logger, cfg, instanceId, context, gateId,
            scopeIsolation: parseProfileIsolationScope(scope) ?? {},
            generationResult: "not_invoked",
            checkpointBefore: skippedCheckpoint.last_persona_time,
            checkpointAfter: skippedCheckpoint.last_persona_time,
            advanceReason: generationReason,
            personaBeforeHash,
            personaAfterHash: personaBeforeHash,
            scopeStartedAt,
            jevAddedLockMs,
          });
        }
        return true;
      }

      if (!openclawConfig && !llmRunner) {
        logger.warn(`${TAG} [L3] No OpenClaw config and no LLM runner, skipping persona generation`);
        report({ scope: "user-global", outcome: "skipped", skippedReason: "no LLM runner is configured" });
        return false;
      }

      // Guard: no scene files → nothing to generate from. Skip without marking
      // checkpoint so cold-start trigger remains available for the next attempt.
      const { readSceneIndex } = await import("../core/scene/scene-index.js");
      const sceneIndex = await readSceneIndex(scopedDir, sceneStore);
      if (sceneIndex.length === 0) {
        logger.info(`${TAG} [L3] No scene files available for scope=${scope}, skipping (checkpoint unchanged)`);
        report({ scope: "user-global", outcome: "skipped", skippedReason: "no scene files" });
        return true;
      }

      // Pull remote profiles to establish fresh baseline before generation.
      // This ensures syncLocalProfilesToStore() has correct baselineVersion
      // for the optimistic-lock check instead of defaulting to 0.
      let profileBaseline = new Map<string, { version: number; contentMd5: string; createdAtMs: number }>();
      if (vectorStore?.pullProfiles && !vectorStore.isDegraded()) {
        profileBaseline = await pullProfilesToLocal(scopedDir, vectorStore, logger, scopedStore, profileOptions);
      }

      if (context?.signal?.aborted) {
        throw context.signal.reason instanceof Error
          ? context.signal.reason
          : new Error(`${TAG} [L3] Task aborted before persona generation`);
      }
      // A forced run keeps a copy of the document it is about to rewrite. If the
      // copy cannot be made, the run stops before it changes anything.
      const backupKey = forced
        ? await backupPersonaFile({ storage: scopedStore, dataDir: scopedDir })
        : undefined;
      if (backupKey !== undefined) context?.onBackupMade?.(backupKey);
      logger.info(`${TAG} [L3] Starting persona generation: ${generationReason} (scope=${scope})`);
      // 反解 scope 拿回 teamId/userId/agentId/sessionId 给 langfuse trace 用。
      // 默认 scope ("global") 解不出维度，按空 isolation 处理。
      const l3StartMs = Date.now();
      const resolvedL3Prompt = l3Prompts.get(memoryPromptResolveKey({
        teamId: scopeIsolation.teamId,
        agentId: scopeIsolation.agentId,
        layer: "l3",
      }));
      const generator = new PersonaGenerator({
        dataDir: scopedDir,
        config: openclawConfig,
        model: cfg.persona.model,
        promptMode: cfg.persona.promptMode,
        memoryPrompt: resolvedL3Prompt,
        backupCount: cfg.persona.backupCount,
        logger,
        instanceId,
        llmRunner,
        scopeJudge: scopeJudgeRunner,
        storage: sceneStore,
        traceContext: scopeIsolation,
        forceFullRewrite: !!forced,
        generationId: forced?.generationId,
      });
      const outcome = await settleGeneration({
        generator, generationReason, label: `scope=${scope}`, scopeIsolation,
        dataDir: scopedDir, store: scopedStore, profileOptions, profileBaseline,
        inputSceneIds: sceneIndex.map((scene) => scene.filename),
        resolvedL3Prompt, l3StartMs, gateId, personaBeforeHash, scopeStartedAt, jevAddedLockMs, backupKey,
      });
      if (outcome === "failed") throw new Error(`${TAG} [L3] Persona generation failed (scope=${scope})`);
      if (outcome === "generated") generatedAny = true;
      return true;
    };

    /**
     * One project of one scope: same trigger rules as the user-global run
     * (explicit request, cold start, threshold), counted on the project's own
     * checkpoint. The project view keeps the scenes, the checkpoint, the
     * backups and the document inside the project.
     */
    const runProjectPersona = async (a: {
      scope: string;
      scopedDir: string;
      scopedStore: StorageAdapter;
      projectHash: string;
      scopeIsolation: Partial<ProfileIsolation>;
      resolvedL3Prompt: ReturnType<typeof l3Prompts.get>;
    }): Promise<void> => {
      const { scope, scopedDir, scopedStore, projectHash, scopeIsolation, resolvedL3Prompt } = a;
      const scopeStartedAt = Date.now();
      const label = `scope=${scope}, project=${projectHash}`;
      const projectStore = createProjectScopedStorage(scopedStore, projectHash);
      // Only a fallback path: the storage view is authoritative.
      const projectDir = path.join(scopedDir, "projects", projectHash);
      const projectProfileOptions: ProfileScopeOptions = { ...profileOptionsForScope(scope), projectHash };
      const diagnosticsOn = (cfg.persona.jev?.diagnostics?.mode ?? "off") !== "off";
      const personaBeforeHash = diagnosticsOn ? await readPersonaBodyHash(projectDir, projectStore) : undefined;

      const trigger = new PersonaTrigger({
        dataDir: projectDir,
        interval: cfg.persona.triggerEveryN,
        logger,
        storage: projectStore,
        variant: "project",
      });
      const triggerResult = forced
        ? { should: true, reason: `manual regeneration: ${forced.reason}` }
        : await trigger.shouldGenerate();
      if (!triggerResult.should) {
        logger.debug?.(`${TAG} [L3] Project persona generation not needed (${label})`);
        if (diagnosticsOn) {
          const skippedCheckpoint = await new CheckpointManager(projectDir, logger, projectStore, opts.checkpointLock).read();
          emitCheckpointDiagnostic({
            logger, cfg, instanceId, context, scopeIsolation, projectHash,
            generationResult: "not_invoked",
            checkpointBefore: skippedCheckpoint.last_persona_time,
            checkpointAfter: skippedCheckpoint.last_persona_time,
            advanceReason: triggerResult.reason,
            personaBeforeHash,
            personaAfterHash: personaBeforeHash,
            scopeStartedAt,
            jevAddedLockMs: 0,
          });
        }
        return;
      }

      if (!openclawConfig && !llmRunner) {
        logger.warn(`${TAG} [L3] No OpenClaw config and no LLM runner, skipping project persona generation (${label})`);
        report({ scope: "project", projectHash, outcome: "skipped", skippedReason: "no LLM runner is configured" });
        return;
      }

      const { readSceneIndex } = await import("../core/scene/scene-index.js");
      const sceneIndex = await readSceneIndex(projectDir, projectStore);
      if (sceneIndex.length === 0) {
        logger.info(`${TAG} [L3] No scene files available for project persona, skipping (checkpoint unchanged, ${label})`);
        report({ scope: "project", projectHash, outcome: "skipped", skippedReason: "no scene files" });
        return;
      }

      // Same baseline pull as the user-global run, so the optimistic-lock check
      // of the profile sync starts from the stored version of this project.
      let profileBaseline = new Map<string, { version: number; contentMd5: string; createdAtMs: number }>();
      if (vectorStore?.pullProfiles && !vectorStore.isDegraded()) {
        profileBaseline = await pullProfilesToLocal(projectDir, vectorStore, logger, projectStore, projectProfileOptions);
      }

      if (context?.signal?.aborted) throw abortError();
      const backupKey = forced
        ? await backupPersonaFile({ storage: projectStore, dataDir: projectDir })
        : undefined;
      if (backupKey !== undefined) context?.onBackupMade?.(backupKey);
      logger.info(`${TAG} [L3] Starting project persona generation: ${triggerResult.reason} (${label})`);
      const l3StartMs = Date.now();
      const generator = new PersonaGenerator({
        dataDir: projectDir,
        config: openclawConfig,
        model: cfg.persona.model,
        promptMode: cfg.persona.promptMode,
        memoryPrompt: resolvedL3Prompt,
        backupCount: cfg.persona.backupCount,
        logger,
        instanceId,
        llmRunner,
        storage: projectStore,
        traceContext: scopeIsolation,
        variant: "project",
        forceFullRewrite: !!forced,
        generationId: forced?.generationId,
      });
      const outcome = await settleGeneration({
        generator, generationReason: triggerResult.reason, label, scopeIsolation,
        dataDir: projectDir, store: projectStore, profileOptions: projectProfileOptions, profileBaseline,
        // Row filenames of project scenes carry the project prefix.
        inputSceneIds: sceneIndex.map((scene) => `${projectSceneFilenamePrefix(projectHash)}${scene.filename}`),
        resolvedL3Prompt, l3StartMs, projectHash, personaBeforeHash, scopeStartedAt, jevAddedLockMs: 0, backupKey,
      });
      if (outcome === "failed") {
        logger.error(`${TAG} [L3] Project persona generation failed; the checkpoint is unchanged (${label})`);
      }
    };

    /**
     * Project personas of one scope, after the user-global run. A failing
     * project is logged and skipped, so it cannot stop the other projects. An
     * abort of the task stops everything. Needs a storage adapter: the project
     * view maps keys by prefix, so there is no plain-filesystem variant.
     */
    const runProjectPersonas = async (scope: string): Promise<void> => {
      const scopedStore = scopedStorageForScope(storage, scope);
      if (!scopedStore) return;
      let projectHashes: string[];
      try {
        projectHashes = await listProjectHashes(scopedStore);
      } catch (err) {
        logger.warn(`${TAG} [L3] Could not list projects, skipping project personas (scope=${scope}): ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (forced?.projectHash) {
        if (!projectHashes.includes(forced.projectHash)) {
          report({ scope: "project", projectHash: forced.projectHash, outcome: "skipped", skippedReason: "project has no scene files" });
          return;
        }
        projectHashes = [forced.projectHash];
      }
      if (projectHashes.length === 0) return;
      const scopeIsolation = parseProfileIsolationScope(scope) ?? {};
      const resolvedL3Prompt = l3Prompts.get(memoryPromptResolveKey({
        teamId: scopeIsolation.teamId,
        agentId: scopeIsolation.agentId,
        layer: "l3",
      }));
      const scopedDir = scopedDataDirForScope(pluginDataDir, scope);
      for (const projectHash of projectHashes) {
        if (context?.signal?.aborted) throw abortError();
        try {
          await runProjectPersona({ scope, scopedDir, scopedStore, projectHash, scopeIsolation, resolvedL3Prompt });
        } catch (err) {
          // A manual run has one caller waiting for the answer: tell it.
          if (context?.signal?.aborted || forced) throw err;
          logger.error(
            `${TAG} [L3] Project persona run failed; other projects continue (scope=${scope}, project=${projectHash}): ` +
            `${err instanceof Error ? err.stack ?? err.message : String(err)}`,
          );
        }
      }
    };

    for (const scope of executionScopes) {
      // A failed user-global run throws at once and skips the projects of the
      // scope: the task's LLM credit is reported when the runner returns, so
      // work done after a failure would not be billed.
      if (forced?.projectHash) {
        // Manual run of one project document: the user-global document is left alone.
        await runProjectPersonas(scope);
        continue;
      }
      if (!(await runUserGlobalScope(scope))) return;
      if (!forced) await runProjectPersonas(scope);
    }

    if (!generatedAny) {
      logger.debug?.(`${TAG} [L3] No scoped persona generated`);
    }
  };
}

function emitCheckpointDiagnostic(input: {
  logger: PipelineLogger;
  cfg: MemoryTdaiConfig;
  instanceId?: string;
  context?: L3JevExecutionContext;
  gateId?: string;
  scopeIsolation: Partial<ProfileIsolation>;
  /** Set for a project persona run; absent for the user-global run. */
  projectHash?: string;
  generationResult: "generated" | "unchanged" | "failed" | "not_invoked";
  checkpointBefore: string;
  checkpointAfter: string;
  advanceReason: string;
  personaBeforeHash?: string;
  personaAfterHash?: string;
  scopeStartedAt: number;
  jevAddedLockMs: number;
}): void {
  emitJevDiagnostic(input.logger, input.cfg.persona.jev?.diagnostics?.mode ?? "off", "memory.l3.checkpoint", {
    instance_id: input.instanceId,
    team_id: input.scopeIsolation.teamId ?? input.context?.teamId,
    user_id: input.scopeIsolation.userId ?? input.context?.userId,
    agent_id: input.scopeIsolation.agentId ?? input.context?.agentId,
    session_id: input.scopeIsolation.sessionId ?? input.context?.sessionId,
    l2_task_id: input.context?.l2TaskId,
    l3_task_id: input.context?.l3TaskId,
    jev_gate_id: input.gateId ?? "not-created",
    prompt_version: "l3-memory-change-v1",
  }, {
    ...(input.projectHash ? { project_hash: input.projectHash } : {}),
    generator_entered: input.generationResult !== "not_invoked",
    generator_result: input.generationResult,
    checkpoint_before: input.checkpointBefore,
    checkpoint_after: input.checkpointAfter,
    checkpoint_advanced: input.checkpointBefore !== input.checkpointAfter,
    advance_reason: input.advanceReason,
    persona_before_sha256: input.personaBeforeHash ?? null,
    persona_after_sha256: input.personaAfterHash ?? null,
    l3_lock_duration_ms: Date.now() - input.scopeStartedAt,
    jev_added_lock_duration_ms: input.jevAddedLockMs,
  });
}

async function readPersonaBodyHash(
  dataDir: string,
  storage?: StorageAdapter,
): Promise<string | undefined> {
  try {
    let raw: string | null;
    if (storage) {
      raw = await storage.readFile(StoragePaths.persona);
    } else {
      raw = await fs.promises.readFile(path.join(dataDir, "persona.md"), "utf-8");
    }
    if (!raw) return undefined;
    const body = stripSceneNavigation(raw).trim();
    return body ? createHash("sha256").update(body).digest("hex") : undefined;
  } catch {
    return undefined;
  }
}

// ============================
// Pipeline Manager factory
// ============================

/**
 * Create a MemoryPipelineManager with the standard config mapping.
 */
export function createPipelineManager(
  cfg: MemoryTdaiConfig,
  logger: PipelineLogger,
  sessionFilter?: SessionFilter,
): MemoryPipelineManager {
  return new MemoryPipelineManager(
    {
      everyNConversations: cfg.pipeline.everyNConversations,
      enableWarmup: cfg.pipeline.enableWarmup,
      l1: { idleTimeoutSeconds: cfg.pipeline.l1IdleTimeoutSeconds },
      l2: {
        delayAfterL1Seconds: cfg.pipeline.l2DelayAfterL1Seconds,
        minIntervalSeconds: cfg.pipeline.l2MinIntervalSeconds,
        maxIntervalSeconds: cfg.pipeline.l2MaxIntervalSeconds,
        sessionActiveWindowHours: cfg.pipeline.sessionActiveWindowHours,
      },
    },
    logger,
    sessionFilter ?? new SessionFilter([]),
  );
}

// ============================
// Full pipeline factory
// ============================

/**
 * Create a fully wired pipeline instance: VectorStore + EmbeddingService +
 * MemoryPipelineManager with L1 runner and persister attached.
 *
 * This is the high-level entry point used by both `index.ts` and `seed-runtime.ts`.
 * Callers should attach L2/L3 runners after creation using `createL2Runner()`
 * and `createL3Runner()` from this module.
 */
export async function createPipeline(opts: PipelineFactoryOptions): Promise<PipelineInstance> {
  const { pluginDataDir, cfg, openclawConfig, logger, sessionFilter, l1LlmRunner } = opts;

  // Ensure data directories exist
  initDataDirectories(pluginDataDir);

  // Initialize stores (once-async: reuses cached result if already initialized)
  const stores = await initStores(cfg, pluginDataDir, logger);
  const { vectorStore, embeddingService } = stores;

  // Create pipeline manager
  const scheduler = createPipelineManager(cfg, logger, sessionFilter);

  // Wire L1 runner
  scheduler.setL1Runner(createL1Runner({
    pluginDataDir,
    cfg,
    openclawConfig,
    vectorStore,
    embeddingService,
    logger,
    llmRunner: l1LlmRunner,
  }));

  // Wire persister
  scheduler.setPersister(createPersister(pluginDataDir, logger));

  // Destroy function
  const destroy = async () => {
    logger.info(`${TAG} Destroying pipeline...`);
    await scheduler.destroy();
    if (vectorStore) {
      logger.info(`${TAG} Closing VectorStore`);
      vectorStore.close();
    }
    if (embeddingService?.close) {
      try {
        logger.info(`${TAG} Closing EmbeddingService`);
        await embeddingService.close();
      } catch (err) {
        logger.warn(`${TAG} Error closing EmbeddingService: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    resetStores(pluginDataDir);
    logger.info(`${TAG} Pipeline destroyed`);
  };

  return { scheduler, vectorStore, embeddingService, destroy };
}

// ============================
// V2: StateBackend-based pipeline factory (需求 #8)
// ============================

import type { IStateBackend } from "../core/state/types.js";
import { StatefulPipelineManager } from "./stateful-pipeline-manager.js";

/**
 * Create a StatefulPipelineManager that uses IStateBackend for all state.
 *
 * Drop-in replacement for createPipelineManager() when running with an
 * externalized state backend.
 */
export function createStatefulPipelineManager(
  cfg: MemoryTdaiConfig,
  stateBackend: IStateBackend,
  instanceId: string,
  logger: PipelineLogger,
  sessionFilter?: SessionFilter,
): StatefulPipelineManager {
  return new StatefulPipelineManager(
    {
      everyNConversations: cfg.pipeline.everyNConversations,
      enableWarmup: cfg.pipeline.enableWarmup,
      l1: { idleTimeoutSeconds: cfg.pipeline.l1IdleTimeoutSeconds },
      l2: {
        delayAfterL1Seconds: cfg.pipeline.l2DelayAfterL1Seconds,
        minIntervalSeconds: cfg.pipeline.l2MinIntervalSeconds,
        maxIntervalSeconds: cfg.pipeline.l2MaxIntervalSeconds,
        sessionActiveWindowHours: cfg.pipeline.sessionActiveWindowHours,
      },
    },
    stateBackend,
    instanceId,
    logger,
    sessionFilter ?? new SessionFilter([]),
  );
}
