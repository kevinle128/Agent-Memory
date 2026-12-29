/**
 * Run the work that a restart lost: the extractions of the sessions with unread messages, the scene runs of the sessions
 * with unread memories, then the open extraction failures. The timers and the parked tasks of the local state backend
 * are only in memory, so after a restart nothing reads such a session again until it gets a new message. The loop is
 * slow on purpose: at most one session per tick, and only while the pipeline has nothing else to do.
 */

import { MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import { isL1ProviderReason } from "../core/record/l1-failure.js";
import { maxProviderPauseRemainingMs } from "../core/report/provider-pause.js";
import type { LocalStateBackend } from "../core/state/local-backend.js";
import type { StorageAdapter } from "../core/storage/adapter.js";
import type { IMemoryStore, L0WaitingSession, SessionsWithoutSceneRun } from "../core/store/types.js";
import { CheckpointManager, type L1FailureState } from "../utils/checkpoint.js";
import { buildProfileL2Key } from "../utils/pipeline-factory.js";
import type { SessionFilter } from "../utils/session-filter.js";

const TAG = "[l1-catch-up]";

/** `data.triggeredBy` of a catch-up task: the worker sets no retry timer when such a task fails. */
export const L1_CATCH_UP_TRIGGER = "l1_catch_up";

/** The base delay of the retry after a failure. */
const TICK_MS = 60_000;
/** Longer than the longest retry timer in memory, so a session with a live timer is not due. */
const MIN_WAIT_MS = 3_600_000;
const PROVIDER_MAX_WAIT_MS = 86_400_000;
/** A session gets no scene run after this number of failures of the scene work itself. */
const MAX_SCENE_FAILURES = 3;
/** Causes of a failed call that say nothing about the scene work. */
const PROVIDER_REFUSALS: ReadonlySet<string> = new Set(["rate_limit", "quota_exhausted", "auth", "aborted"]);
/** Causes that an outage of the provider gives too. */
const OUTAGE_KINDS: ReadonlySet<string> = new Set(["timeout", "server_error", "overloaded", "network"]);

/** The wait grows with the age of the failure and uses only stored times, so a restart does not reset it. */
export function isL1CatchUpDue(failure: L1FailureState, now: number): boolean {
  const age = Math.max(failure.last_at - failure.first_at, MIN_WAIT_MS);
  const wait = isL1ProviderReason(failure.reason) ? Math.min(age, PROVIDER_MAX_WAIT_MS) : age;
  return now - failure.last_at >= wait;
}

/**
 * The failures of the scene work itself in these run logs (newest first). A failure that an outage can cause counts only
 * when a good run of some session ended after it and before the next newer such failure, so one outage counts once at
 * most. A log that cannot be read counts.
 */
async function countSceneFailures(logs: MemoryGenerationLogStore, keys: string[], goodRunTimes: number[]) {
  let count = 0;
  let lastKind: string | undefined;
  let nextOutageAt = Infinity;
  for (const key of keys) {
    const log = await logs.getByKey(key).catch(() => null);
    if (log?.error_message?.startsWith("LLM provider paused") || PROVIDER_REFUSALS.has(log?.error_kind ?? "")) continue;
    if (log && OUTAGE_KINDS.has(log.error_kind ?? "")) {
      const before = nextOutageAt;
      nextOutageAt = log.finished_at_ms;
      if (!goodRunTimes.some((at) => at > log.finished_at_ms && at < before)) continue;
    }
    lastKind ??= log?.error_kind ?? "unknown";
    if (++count === MAX_SCENE_FAILURES) break;
  }
  return { count, lastKind };
}

export interface L1CatchUpOptions {
  backend: LocalStateBackend;
  instanceId: string;
  resolveStorage: () => Promise<StorageAdapter>;
  resolveStore: () => Promise<IMemoryStore | undefined>;
  /** A session that capture does not count gets no run here either. */
  sessionFilter: SessionFilter;
  logger: { info: (message: string) => void; warn: (message: string) => void };
}

export class L1CatchUp {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopped = false;
  /** Sessions that waited at the start and have not had their run; made once, at the first idle tick. */
  private waiting: L0WaitingSession[] | undefined;
  /** Sessions whose newest memory no scene run had read; made once, when no waiting session is left. */
  private sceneless: SessionsWithoutSceneRun | undefined;
  /** `last_at` of the failure that was already tried, per session: one try for each stored failure and start. */
  private readonly tried = new Map<string, number>();

  constructor(private readonly options: L1CatchUpOptions) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.stopped || this.ticking || this.isBusy()) return;
    this.ticking = true;
    try {
      await this.enqueueNext();
    } catch (err) {
      this.options.logger.warn(`${TAG} tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.ticking = false;
    }
  }

  private isBusy(): boolean {
    // `pending` holds every task from its delivery to its ACK: running, parked, or waiting for a permit or a lock.
    const { queue, pending } = this.options.backend.getSnapshot();
    return queue > 0 || pending > 0 || maxProviderPauseRemainingMs() > 0;
  }

  private async enqueueNext(): Promise<void> {
    const { backend, instanceId, resolveStorage, resolveStore, sessionFilter, logger } = this.options;
    const storage = await resolveStorage();
    const { runner_states } = await new CheckpointManager("", logger, storage).read();
    const store = await resolveStore();

    // A session with a failure follows the wait of the failure.
    this.waiting ??= (await store?.listL0SessionsWaiting?.((id) => runner_states[id]?.last_l1_cursor ?? 0))
      ?.filter(({ sessionKey }) => !runner_states[sessionKey]?.l1_failure && !sessionFilter.shouldSkip(sessionKey));
    while (this.waiting?.[0]) {
      const { sessionKey, teamId, agentId } = this.waiting[0];
      // A count in memory means a timer of this start, which runs the session. `/capture` counts without team and agent.
      const scoped = await backend.getSessionState(instanceId, sessionKey, teamId, agentId);
      const unscoped = await backend.getSessionState(instanceId, sessionKey);
      if (!scoped?.conversation_count && !unscoped?.conversation_count) {
        if (await this.enqueue("L1", sessionKey, teamId, agentId, "unread messages")) this.waiting.shift();
        return;
      }
      this.waiting.shift();
    }

    this.sceneless ??= await store?.listSessionsWithoutSceneRun?.();
    while (this.sceneless?.sessions[0]) {
      const { failedLogKeys, ...session } = this.sceneless.sessions[0];
      const { teamId, agentId } = session;
      const sceneKey = buildProfileL2Key(session);
      // The key has no user and its run reads every user of the key, so all entries of the key leave the list together.
      const otherKeys = this.sceneless.sessions.filter((entry) => buildProfileL2Key(entry) !== sceneKey);
      // State in memory means a scene timer of this start. The first scene run of a start reads all memories.
      const scoped = await backend.getSessionState(instanceId, sceneKey, teamId, agentId);
      if (!scoped && !(await backend.getSessionState(instanceId, sceneKey))) {
        const logs = new MemoryGenerationLogStore(storage, instanceId);
        const { count, lastKind } = await countSceneFailures(logs, failedLogKeys, this.sceneless.goodRunTimes);
        if (count < MAX_SCENE_FAILURES) {
          // The worker stops at its retry limit, so each earlier failure takes one try of this run.
          const data = { retryCount: 1 + count };
          if (await this.enqueue("L2", sceneKey, teamId, agentId, "memories without a scene run", data)) {
            this.sceneless.sessions = otherKeys;
          }
          return;
        }
        logger.warn(`${TAG} [${instanceId}/${sceneKey}] no scene run: it failed ${count} times, last kind=${lastKind}`);
      }
      this.sceneless.sessions = otherKeys;
    }

    const now = Date.now();
    const [next] = Object.entries(runner_states)
      .flatMap(([sessionId, { l1_failure: failure, last_l1_cursor: cursor }]) =>
        failure && this.tried.get(sessionId) !== failure.last_at && isL1CatchUpDue(failure, now)
          ? [{ sessionId, failure, cursor }]
          : [])
      .sort((a, b) => a.failure.last_at - b.failure.last_at);
    if (!next) return;
    // Recorded before the run: a run that leaves `last_at` as it is must not start again each tick.
    this.tried.set(next.sessionId, next.failure.last_at);

    // Team and agent of the oldest unread message give the same lock as a run for a new message.
    const [row] = (await store?.queryL0GroupedBySessionId(next.sessionId, next.cursor || undefined, 1)) ?? [];
    if (!row || this.stopped) return;

    if (!(await this.enqueue("L1", next.sessionId, row.teamId, row.agentId, "open L1 failure"))) this.tried.delete(next.sessionId);
  }

  /** False when the pipeline got work during the reads: the session then stays open for the next idle tick. */
  private async enqueue(
    type: "L1" | "L2",
    sessionId: string,
    teamId: string | undefined,
    agentId: string,
    why: string,
    extra?: { retryCount: number },
  ): Promise<boolean> {
    // No await from this check to the enqueue.
    if (this.stopped || this.isBusy()) return false;
    const { backend, instanceId, logger } = this.options;
    const now = Date.now();
    await backend.enqueueTask({
      id: `${type}-catch-up-${sessionId}-${now}`,
      type,
      instanceId,
      sessionId,
      teamId,
      agentId,
      priority: 0,
      data: { instanceId, teamId, agentId, triggeredBy: L1_CATCH_UP_TRIGGER, ...extra },
      createdAt: now,
    });
    logger.info(`${TAG} [${instanceId}/${sessionId}] ${why}: ${type} task enqueued`);
    return true;
  }
}
