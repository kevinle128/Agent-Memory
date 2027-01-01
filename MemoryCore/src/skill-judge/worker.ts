/**
 * Takes the waiting rows of a step one at a time, on a timer of its own. It is never part of the capture drain: a slow or
 * failing call delays only that step. A source that is stopped gets one short test call after its wait, and no row until it
 * answers.
 */

import type { DeviceCaptureStore } from "../device-capture/store.js";
import { failureReason, pause } from "../skill-suggestions/model.js";
import { nextPass } from "../skill-suggestions/next-pass.js";
import { SkillSuggestionStore } from "../skill-suggestions/store.js";
import type { SubscriptionFetch } from "../subscription-pool/providers/types.js";
import { faultClass, stopReason } from "./judge.js";
import { callSource, SourceCallError, type SourceCall } from "./source-call.js";
import { JudgeStore, type JudgedBy, type UseRow, type Member } from "./store.js";

const TICK_MS = 60_000;
const TEST_TIMEOUT_MS = 45_000;

/** The source, model and level of the judge now. */
export interface JudgeRuntime {
  source: SourceCall["source"] & { source_name: string };
  model: string;
  level: string;
}

/** The rows that wait for the call of a step. */
export interface WorkerQueue<Row> {
  /** Takes in the work that is new, at the start of each pass. */
  takeOver?(now: number): void;
  recover(now: number): void;
  hasStopped(): boolean;
  reopen(by: Omit<JudgedBy, "promptVersion">, now: number): void;
  dueMembers(now: number): Member[];
  nextDue(members: readonly Member[], now: number): Row | undefined;
}

export interface SkillJudgeOptions<Row = UseRow> {
  /** Without it, the queue of the judge. */
  queue?: WorkerQueue<Row>;
  /** The key of the stop of the step; without it, that of the judge. */
  stop?: "judge" | "group" | "author";
  capture: DeviceCaptureStore;
  /** The switch of a team for one person. */
  team: (teamId: string, userId: string) => Promise<{ on: boolean; wasOn: (time: number) => boolean }>;
  /** The state of the models that a step needs. */
  models: () => Promise<Record<string, { state: string }>>;
  /** Null while the judge has no source that can be used. */
  runtime: () => Promise<JudgeRuntime | null>;
  /** Done in each pass before the rows are taken; it needs no model. `current` turns false once the worker stopped. */
  beforeRows?: (current: () => boolean) => Promise<void>;
  /** Judges one use. `current` turns false once the worker stopped. It moves the row: judged, stopped or due later. */
  judge: (use: Row, runtime: JudgeRuntime, current: () => boolean) => Promise<void>;
  /** The fetch of the test call of a stopped source. */
  fetch?: SubscriptionFetch;
  now: () => number;
  log: { warn(message: string): void };
}

export class SkillJudgeWorker<Row = UseRow> {
  private readonly store: WorkerQueue<Row>;
  private readonly key: "judge" | "group" | "author";
  private readonly sources: SkillSuggestionStore;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private stopped = false;

  constructor(private readonly o: SkillJudgeOptions<Row>) {
    this.store = o.queue ?? (new JudgeStore(o.capture.connection()) as unknown as WorkerQueue<Row>);
    this.key = o.stop ?? "judge";
    this.sources = new SkillSuggestionStore(o.capture.connection());
  }

  start(): void {
    this.recover();
    this.timer = setInterval(() => void this.runDue(), TICK_MS);
    this.timer.unref();
  }

  /** A call that the last stop of Core cut off counts one try of its use. */
  recover(): void {
    this.store.recover(this.o.now());
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** Judges every use that is due. A call while one runs does nothing. */
  async runDue(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.store.takeOver?.(this.o.now());
      try {
        await this.o.beforeRows?.(() => !this.stopped);
      } catch (e) {
        // The rows of this pass are taken all the same.
        this.o.log.warn(`skill-${this.key}: the look before the rows failed: ${failureReason(e)}`);
      }
      await this.reopenStopped();
      /** The teams that this pass already warned of. */
      const unread = new Set<string>();
      // The switch and the models are read again before each use: either can change while a call runs.
      while (!this.stopped) {
        // A row can end without any wait, so other work gets its turn here. Nothing that was read before is used after it.
        await nextPass();
        // Before the next read: a stop can close the database.
        if (this.stopped) break;
        const next = await this.next(unread);
        if (!next || this.stopped) break;
        await this.o.judge(next.use, next.runtime, () => !this.stopped);
      }
    } catch (e) {
      this.o.log.warn(`skill-${this.key}: the worker stopped a pass: ${failureReason(e)}`);
    } finally {
      this.busy = false;
    }
  }

  /** A row that stopped on another source, model or level than the one of now is asked again. */
  private async reopenStopped(): Promise<void> {
    if (!this.store.hasStopped()) return;
    const runtime = await this.o.runtime();
    if (runtime && !this.stopped) this.store.reopen({ sourceName: runtime.source.source_name, model: runtime.model, thinking: runtime.level }, this.o.now());
  }

  /** The next row of a person who is on; none while a needed model is missing or the source is stopped. */
  private async next(unread: Set<string>): Promise<{ use: Row; runtime: JudgeRuntime } | undefined> {
    const members = this.store.dueMembers(this.o.now());
    if (members.length === 0 || Object.values(await this.o.models()).some((m) => m.state === "missing")) return undefined;
    const on: Member[] = [];
    for (const member of members) {
      const { teamId } = member;
      try {
        if ((await this.o.team(teamId, member.userId)).on) on.push(member);
      } catch (e) {
        // Left out of this look only: its rows stay as they are, and the other teams go on.
        if (!unread.has(teamId)) this.o.log.warn(`skill-${this.key}: the switch of a team cannot be read team=${teamId}: ${failureReason(e)}`);
        unread.add(teamId);
      }
    }
    // Without a use of a person who is on there is nothing to test the source for.
    if (on.length === 0) return undefined;
    const runtime = await this.o.runtime();
    if (!runtime || this.stopped || !(await this.sourceAnswers(runtime)) || this.stopped) return undefined;
    const use = this.store.nextDue(on, this.o.now());
    return use && { use, runtime };
  }

  /** False while the source is stopped. After its wait, one fixed question without session text decides. */
  private async sourceAnswers(runtime: JudgeRuntime): Promise<boolean> {
    const stop = this.sources.stopOf(this.key);
    if (!stop) return true;
    if (stop.nextAt > this.o.now()) return false;
    let still: SourceCallError | undefined;
    try {
      await callSource({ ...runtime, system: "Reply with OK.", user: "answer OK", timeoutMs: TEST_TIMEOUT_MS }, this.o.fetch);
    } catch (e) {
      // Any other reply, also one that cannot be read, shows that the source works.
      if (!(e instanceof SourceCallError)) throw e;
      if (faultClass(e) !== "try") still = e;
    }
    if (this.stopped) return false;
    if (still) {
      // The stop names the fault of now, which can be another one than the one that stopped the source.
      this.sources.stopProvider(this.key, stop.step, stopReason(still), this.o.now(), this.o.now() + pause(still.waitMs), true, runtime.model);
      return false;
    }
    this.sources.answered(this.key, this.o.now());
    return true;
  }
}

/** Starts the judge with the search. Without the search, or without its table, there is nothing to take. */
export function startSkillJudge(enabled: boolean, o: SkillJudgeOptions): SkillJudgeWorker | null {
  if (!enabled) return null;
  if (!o.capture.mayKeep("skill_use_judgements")) {
    o.log.warn("skill-judge: not started: the capture sessions file is off and the history file has no table of the judge");
    return null;
  }
  const worker = new SkillJudgeWorker(o);
  worker.start();
  return worker;
}
