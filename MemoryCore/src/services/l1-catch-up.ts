/**
 * Try open L1 extraction failures again. The retry timers of the local state backend are only in memory, so after a
 * restart nothing reads such a session again until it gets a new message. The loop is slow on purpose: at most one
 * session per tick, and only while the pipeline has nothing else to do.
 */

import { isL1ProviderReason } from "../core/record/l1-failure.js";
import { maxProviderPauseRemainingMs } from "../core/report/provider-pause.js";
import type { LocalStateBackend } from "../core/state/local-backend.js";
import type { StorageAdapter } from "../core/storage/adapter.js";
import type { IMemoryStore } from "../core/store/types.js";
import { CheckpointManager, type L1FailureState } from "../utils/checkpoint.js";

const TAG = "[l1-catch-up]";

/** `data.triggeredBy` of a catch-up task: the worker sets no retry timer when such a task fails. */
export const L1_CATCH_UP_TRIGGER = "l1_catch_up";

/** The base delay of the retry after a failure. */
const TICK_MS = 60_000;
/** Longer than the longest retry timer in memory, so a session with a live timer is not due. */
const MIN_WAIT_MS = 3_600_000;
const PROVIDER_MAX_WAIT_MS = 86_400_000;

/** The wait grows with the age of the failure and uses only stored times, so a restart does not reset it. */
export function isL1CatchUpDue(failure: L1FailureState, now: number): boolean {
  const age = Math.max(failure.last_at - failure.first_at, MIN_WAIT_MS);
  const wait = isL1ProviderReason(failure.reason) ? Math.min(age, PROVIDER_MAX_WAIT_MS) : age;
  return now - failure.last_at >= wait;
}

export interface L1CatchUpOptions {
  backend: LocalStateBackend;
  instanceId: string;
  resolveStorage: () => Promise<StorageAdapter>;
  resolveStore: () => Promise<IMemoryStore | undefined>;
  logger: { info: (message: string) => void; warn: (message: string) => void };
}

export class L1CatchUp {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopped = false;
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
      await this.enqueueOldest();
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

  private async enqueueOldest(): Promise<void> {
    const { backend, instanceId, resolveStorage, resolveStore, logger } = this.options;
    const { runner_states } = await new CheckpointManager("", logger, await resolveStorage()).read();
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
    const store = await resolveStore();
    const [row] = (await store?.queryL0GroupedBySessionId(next.sessionId, next.cursor || undefined, 1)) ?? [];
    if (!row || this.stopped) return;

    const { sessionId } = next;
    const { teamId, agentId } = row;
    // The reads take time. No await from this check to the enqueue, and the session stays open for the next idle tick.
    if (this.isBusy()) {
      this.tried.delete(sessionId);
      return;
    }
    await backend.enqueueTask({
      id: `L1-catch-up-${sessionId}-${now}`,
      type: "L1",
      instanceId,
      sessionId,
      teamId,
      agentId,
      priority: 0,
      data: { instanceId, teamId, agentId, triggeredBy: L1_CATCH_UP_TRIGGER },
      createdAt: now,
    });
    logger.info(`${TAG} [${instanceId}/${sessionId}] open L1 failure: L1 task enqueued`);
  }
}
