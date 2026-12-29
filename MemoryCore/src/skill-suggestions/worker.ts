/**
 * Runs the sessions that are due, one at a time, on a timer of its own. It is never part of the capture drain: a slow or failing
 * run delays only the search.
 */

import type { DeviceCaptureStore, TurnRecord } from "../device-capture/store.js";
import type { TimelineItem } from "../device-capture/timeline.js";
import { CallError, failureReason, HeldError, PROVIDER_WAIT_MS, WaitError, type Provider } from "./model.js";
import { MAX_TRIES, SkillSuggestionStore, type SessionRow } from "./store.js";

const TICK_MS = 60_000;
/** A session is split when it has had no new turn for this long. */
const IDLE_MS = 3 * 60 * 60_000;
/** The wait for our own write of a turn's history, not for the person. */
const HISTORY_WAIT_MS = 10 * 60_000;
/** The wait after the first failed try; it doubles with each try. */
const RETRY_BACKOFF_MS = 2 * 60_000;
/** A task with fewer model calls is too small to be worth a skill. */
export const MIN_MODEL_CALLS = 10;

export type SessionItem = TimelineItem & {
  /** The row the item came from. A row number is unique in its stream only, so it names the stream too. */
  call: string;
  /** The item in the whole capture: its device, its stream and its id in the stream. */
  key: string;
  /** The turn of the item and its revision: a rebuilt turn has another. */
  turn: string;
};

/** The items of one team in a session, in order. A session with turns of several teams gives one entry for each. */
export interface TeamSession {
  teamId: string;
  items: SessionItem[];
}

export interface DueSession {
  userId: string;
  sessionId: string;
  agentKey: string | null;
  teams: TeamSession[];
  /** True while no stored split covers these turns: the run splits them again, and the earlier tasks stay until it has. */
  fresh: boolean;
  /** False once a turn arrived for the session, or the worker stopped: the run spends and writes no more. */
  current: () => boolean;
  /** A failure of this run is not tried again. */
  lastTry: () => boolean;
}

/**
 * The items of one model answer share its row, so the number of model calls is the number of different rows of what the model
 * made. An empty text or reasoning item holds no answer and is not counted.
 */
export function modelCalls(items: readonly SessionItem[]): number {
  const rows = new Set<string>();
  for (const i of items) if (i.type === "tool_call" || ((i.type === "assistant_message" || i.type === "reasoning") && i.text.trim())) rows.add(i.call);
  return rows.size;
}

export interface SkillSuggestionOptions {
  capture: DeviceCaptureStore;
  run: (session: DueSession) => Promise<void>;
  /** The model of each provider now; a failed session gets new tries when one changes. */
  models?: () => Promise<Partial<Record<Provider, string | null>>>;
  now: () => number;
  log: { warn(message: string): void };
}

export class SkillSuggestionWorker {
  private readonly store: SkillSuggestionStore;
  private timer: ReturnType<typeof setInterval> | undefined;
  private startedAt = 0;
  private busy = false;
  private stopped = false;

  constructor(private readonly o: SkillSuggestionOptions) {
    this.store = new SkillSuggestionStore(o.capture.connection());
  }

  start(): void {
    this.store.init({ judge: this.o.capture.mayKeep("skill_use_judgements") });
    this.store.carryStart();
    this.startedAt = this.store.startedAt(this.o.now());
    this.store.recover(this.o.now(), RETRY_BACKOFF_MS);
    this.o.capture.onTurnsChanged = (turns) => this.store.noteTurns(turns, this.o.now(), IDLE_MS);
    this.timer = setInterval(() => void this.runDue(), TICK_MS);
    this.timer.unref();
  }

  /** A run in flight writes nothing after this: its row stays `running` and the next start takes it up. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.o.capture.onTurnsChanged = undefined;
  }

  /** Runs every session that is due. A call while one runs does nothing. */
  async runDue(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const models = await this.o.models?.();
      if (models && !this.stopped) this.store.noteModels(models, this.o.now());
      while (!this.stopped) {
        const row = this.store.takeDue(this.o.now());
        if (!row) break;
        await this.runOne(row);
      }
    } catch (e) {
      this.o.log.warn(`skill-suggestions: the worker stopped a pass: ${failureReason(e)}`);
    } finally {
      this.busy = false;
    }
  }

  private async runOne(row: SessionRow): Promise<void> {
    const { capture, now } = this.o;
    try {
      // The state row knows only the turns that completed while the feature was on, so the session's real first turn is looked up.
      const first = capture.firstSessionTurnEnd(row.userId, row.sessionId, row.firstTurnEnd) ?? row.firstTurnEnd;
      // Only new sessions: one whose first turn ended before the start gets no run.
      if (first < this.startedAt) return this.store.skip(row, "before_start");
      const turns = capture.sessionTurns(row.userId, row.sessionId, first, row.lastTurnEnd);
      // A turn with a team waits until its history is written; a turn without a team never gets one, so it does not wait.
      if (turns.some((t) => !t.resolved || (t.teamId && !t.l0Done))) return this.store.defer(row, now() + HISTORY_WAIT_MS);
      if (!turns.some((t) => t.teamId)) return this.store.skip(row, "no_team");
      const teams = await itemsByTeam(capture, turns, () => this.stopped);
      // A turn that arrived while the items were read makes this run stale before it spends anything.
      if (this.stopped || !this.store.isRunning(row)) return;
      await this.o.run({
        userId: row.userId, sessionId: row.sessionId, agentKey: row.agentKey, teams, fresh: row.coveredTurnEnd === null,
        current: () => !this.stopped && this.store.isRunning(row),
        lastTry: () => this.store.tries(row) + 1 >= MAX_TRIES,
      });
      if (!this.stopped) this.store.finish(row);
    } catch (e) {
      if (this.stopped) return;
      const reason = failureReason(e);
      if (e instanceof WaitError) {
        this.store.wait(row, reason, now() + (e.waitMs || PROVIDER_WAIT_MS));
        // A missing or stopped provider made no call, and it shows in the state row; only the answer of a provider is logged.
        if (!(e instanceof HeldError) && e.code !== "provider_missing") this.o.log.warn(`skill-suggestions: run waits session=${row.sessionId}: ${reason}`);
        return;
      }
      const tries = this.store.fail(row, reason, now(), RETRY_BACKOFF_MS, e instanceof CallError && e.final);
      this.o.log.warn(`skill-suggestions: run failed session=${row.sessionId} try=${tries}: ${reason}`);
    }
  }
}

/** What an item holds of its turn: the turn and its revision. */
export const turnOfItem = (turn: TurnRecord): string => `${turn.deviceId}/${turn.streamId}/${turn.turnId}@${turn.rev}`;

/** The items of each team, from the turns of that team only, each with the keys that the tasks refer to. */
export async function itemsByTeam(capture: Pick<DeviceCaptureStore, "itemsOf">, turns: readonly TurnRecord[], stopped: () => boolean): Promise<TeamSession[]> {
  const teams = new Map<string, SessionItem[]>();
  for (const turn of turns) {
    if (!turn.teamId) continue;
    // One turn for each pass of the event loop: a long session must not hold the requests of the agents.
    await new Promise((resolve) => setImmediate(resolve));
    if (stopped()) break;
    let items = teams.get(turn.teamId);
    if (!items) teams.set(turn.teamId, (items = []));
    const stream = `${turn.deviceId}/${turn.streamId}`;
    const at = turnOfItem(turn);
    for (const item of capture.itemsOf(turn)) items.push({ ...item, call: `${stream}/${item.id.split(".")[0]}`, key: `${stream}/${item.id}`, turn: at });
  }
  return [...teams].map(([teamId, items]) => ({ teamId, items }));
}

/** Starts the search when `memory.skillSuggestions.enabled` is on. Off: no table, no state row and no run. */
export function startSkillSuggestions(enabled: boolean, o: SkillSuggestionOptions): SkillSuggestionWorker | null {
  if (!enabled) return null;
  if (!o.capture.mayKeep("skill_suggestion_start")) {
    o.log.warn("skill-suggestions: not started: the capture sessions file is off and the history file has no tables of the search");
    return null;
  }
  const worker = new SkillSuggestionWorker(o);
  worker.start();
  return worker;
}
