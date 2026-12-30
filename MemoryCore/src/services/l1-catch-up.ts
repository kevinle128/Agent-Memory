/**
 * Run the work that a restart lost: the extractions of the sessions with unread messages, the scene runs of the sessions
 * with unread memories, then the open extraction failures. The timers and the parked tasks of the local state backend
 * are only in memory, so after a restart nothing reads such a session again until it gets a new message. The loop is
 * slow on purpose, so that old work does not crowd out new work: at most one start per tick, one old session at a time,
 * only while half of the worker slots are free, and not while a model is limited or was lately.
 */

import { MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import { isL1ProviderReason } from "../core/record/l1-failure.js";
import { lastProviderLimitEndMs, MAX_PROVIDER_PAUSE_MS, maxProviderPauseRemainingMs } from "../core/report/provider-pause.js";
import type { LocalStateBackend } from "../core/state/local-backend.js";
import type { StorageAdapter } from "../core/storage/adapter.js";
import type { IMemoryStore, L0WaitingSession, SessionsWithoutSceneRun } from "../core/store/types.js";
import { CheckpointManager, type L1FailureState } from "../utils/checkpoint.js";
import { buildProfileL2Key } from "../utils/pipeline-factory.js";
import type { SessionFilter } from "../utils/session-filter.js";
import type { WorkerPermitPool } from "./worker-permit-pool.js";

const TAG = "[l1-catch-up]";

/** `data.triggeredBy` of a catch-up task: the worker sets no retry timer when such a task fails. */
export const L1_CATCH_UP_TRIGGER = "l1_catch_up";

/** The base delay of the retry after a failure. */
const TICK_MS = 60_000;
/** After this time with no start the log says why, and then at most as often. */
const BLOCKED_LOG_MS = 3_600_000;
/** Longer than the longest retry timer in memory, so a session with a live timer is not due. */
const MIN_WAIT_MS = 3_600_000;
const PROVIDER_MAX_WAIT_MS = 86_400_000;
/** A session gets no scene run after this number of failures of the scene work itself. */
const MAX_SCENE_FAILURES = 3;
/** Causes of a failed call that say nothing about the scene work. */
const PROVIDER_REFUSALS: ReadonlySet<string> = new Set(["rate_limit", "quota_exhausted", "auth", "aborted"]);
/** Causes that an outage of the provider gives too. */
const OUTAGE_KINDS: ReadonlySet<string> = new Set(["timeout", "server_error", "overloaded", "network"]);

/** Scene and persona tasks of one agent share a lock; their keys differ only in the session part. */
const agentScope = (taskKey: string) => taskKey.split("|session:")[0];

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
  /** The slots of the pipeline worker. */
  pool: WorkerPermitPool;
  instanceId: string;
  resolveStorage: () => Promise<StorageAdapter>;
  resolveStore: () => Promise<IMemoryStore | undefined>;
  /** Current team policy used before scheduling lost scene runs. */
  isTeamExtractionOnNow?: (teamId: string) => Promise<boolean>;
  /** Historical team policy at the newest memory time. */
  wasTeamExtractionOnAt?: (teamId: string, userId: string, newestMemoryAt: number) => Promise<boolean>;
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
  /** The old session of the last start, and the key of its task. */
  private last: { sessionId: string; taskKey: string } | undefined;
  /** Since when no tick could start old work, and when the log next says so. */
  private blocked: { since: number; logAt: number } | undefined;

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
    if (this.stopped || this.ticking) return;
    const reason = this.blockedBy();
    if (reason) return this.noteBlocked(reason);
    this.ticking = true;
    try {
      await this.enqueueNext();
    } catch (err) {
      this.options.logger.warn(`${TAG} tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Why no old session can start now. Synchronous, so that no work arrives between this check and the enqueue. */
  private blockedBy(): string | undefined {
    const { backend, pool } = this.options;
    if (maxProviderPauseRemainingMs() > 0) return "model paused";
    // The work that the limit held back goes first.
    if (Date.now() - lastProviderLimitEndMs() < MAX_PROVIDER_PAUSE_MS) return "wait after a provider limit";
    if (backend.getSnapshot().queue > 0 || pool.waiting() > 0) return "tasks wait";
    if (pool.inFlight() >= pool.capacity / 2) return `slots in use: ${pool.inFlight()} of ${pool.capacity}`;
    if (this.last) {
      // The next batch is queued before the present one ends, and the scene and persona keys end with the session id.
      const { sessionId, taskKey } = this.last;
      const sessionPart = `|session:${encodeURIComponent(sessionId)}`;
      const open = backend.openTasks().some(({ sessionId: key }) =>
        key === sessionId || key === taskKey || key.endsWith(sessionPart));
      if (open) return "old session still runs";
    }
    return undefined;
  }

  /** Core works on this session now. A second task could run beside that one: their locks can differ (`/capture`). */
  private hasTask(sessionId: string): boolean {
    return this.options.backend.openTasks().some((task) => task.sessionId === sessionId);
  }

  private hasSceneTask(sceneKey: string): boolean {
    return this.options.backend.openTasks().some((task) => agentScope(task.sessionId) === agentScope(sceneKey));
  }

  private noteBlocked(reason: string): void {
    const now = Date.now();
    this.blocked ??= { since: now, logAt: now + BLOCKED_LOG_MS };
    if (now < this.blocked.logAt) return;
    this.blocked.logAt = now + BLOCKED_LOG_MS;
    const minutes = Math.floor((now - this.blocked.since) / 60_000);
    this.options.logger.info(`${TAG} no old session started for ${minutes} minutes: ${reason}`);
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
      // An open task also reads the unread messages, so the session leaves the list.
      if (!scoped?.conversation_count && !unscoped?.conversation_count && !this.hasTask(sessionKey)) {
        if (await this.enqueue("L1", sessionKey, teamId, agentId, "unread messages")) this.waiting.shift();
        return;
      }
      this.waiting.shift();
    }

    if (!this.sceneless) {
      // All entries of a scene key share its session id, so the filter keeps or drops them together.
      const list = await store?.listSessionsWithoutSceneRun?.();
      if (list) {
        const sessions = [] as SessionsWithoutSceneRun["sessions"];
        for (const session of list.sessions) {
          if (sessionFilter.shouldSkip(session.sessionId)) continue;
          if (this.options.isTeamExtractionOnNow && !(await this.options.isTeamExtractionOnNow(session.teamId))) continue;
          if (this.options.wasTeamExtractionOnAt) {
            if (!(await this.options.wasTeamExtractionOnAt(session.teamId, session.userId, session.newestMemoryAt))) continue;
          }
          sessions.push(session);
        }
        this.sceneless = { ...list, sessions };
      }
    }
    while (this.sceneless) {
      // The first entry whose agent is free; an entry of a busy agent stays in the list.
      const entry = this.sceneless.sessions.find((other) => !this.hasSceneTask(buildProfileL2Key(other)));
      if (!entry) break;
      const { failedLogKeys, ...session } = entry;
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
          const why = "memories without a scene run";
          if (await this.enqueue("L2", sceneKey, teamId, agentId, why, session.sessionId, data)) {
            this.sceneless.sessions = otherKeys;
          }
          return;
        }
        logger.warn(`${TAG} [${instanceId}/${sceneKey}] no scene run: it failed ${count} times, last kind=${lastKind}`);
      }
      this.sceneless.sessions = otherKeys;
    }

    const now = Date.now();
    const due = Object.entries(runner_states)
      .flatMap(([sessionId, { l1_failure: failure, last_l1_cursor: cursor }]) =>
        failure && this.tried.get(sessionId) !== failure.last_at && isL1CatchUpDue(failure, now)
          ? [{ sessionId, failure, cursor }]
          : [])
      .sort((a, b) => a.failure.last_at - b.failure.last_at);
    const next = due.find(({ sessionId }) => !this.hasTask(sessionId));
    if (!next) {
      // Entries that are left in the scene list have busy agents.
      if (this.sceneless?.sessions.length) this.noteBlocked("scene work of the same agents");
      else if (!due.length) this.blocked = undefined;
      return;
    }
    // Recorded before the run: a run that leaves `last_at` as it is must not start again each tick.
    this.tried.set(next.sessionId, next.failure.last_at);

    // Team and agent of the oldest unread message give the same lock as a run for a new message.
    const [row] = (await store?.queryL0GroupedBySessionId(next.sessionId, next.cursor || undefined, 1)) ?? [];
    if (!row || this.stopped) return;

    if (!(await this.enqueue("L1", next.sessionId, row.teamId, row.agentId, "open L1 failure"))) this.tried.delete(next.sessionId);
  }

  /** False when the start is no longer possible after the reads: the session then stays open for a later tick. */
  private async enqueue(
    type: "L1" | "L2",
    sessionId: string,
    teamId: string | undefined,
    agentId: string,
    why: string,
    oldSessionId = sessionId,
    extra?: { retryCount: number },
  ): Promise<boolean> {
    // No await from these checks to the enqueue.
    if (this.stopped) return false;
    const reason = this.blockedBy();
    if (reason) {
      this.noteBlocked(reason);
      return false;
    }
    if (type === "L1" ? this.hasTask(sessionId) : this.hasSceneTask(sessionId)) return false;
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
    this.last = { sessionId: oldSessionId, taskKey: sessionId };
    this.blocked = undefined;
    logger.info(`${TAG} [${instanceId}/${sessionId}] ${why}: ${type} task enqueued`);
    return true;
  }
}
