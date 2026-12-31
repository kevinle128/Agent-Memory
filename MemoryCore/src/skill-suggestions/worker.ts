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
/** A session with a team whose switch cannot be read is looked at again after this long. */
const SWITCH_WAIT_MS = 10 * 60_000;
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
  /** The end of the first turn of the session, of any team. */
  began: number;
  /** The teams that are on, each with the turns that count for it. */
  teams: TeamSession[];
  /** The run stops the work of a team: it is off, or, with the fault, its switch cannot be read. */
  leaveOut: (teamId: string, fault?: unknown) => void;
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
  /** The switch of a team for one person: `on` now, and whether it was on at a time. */
  team: (teamId: string, userId: string) => Promise<{ on: boolean; wasOn: (time: number) => boolean }>;
  /** The state of the four models that the search needs. */
  analysisModels: () => Promise<Record<string, { state: string }>>;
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
      // While a model is missing no session is made due or taken: the work waits for it.
      if (!(await this.modelMissing()) && !this.stopped) await this.reopenOwed();
      while (!this.stopped) {
        if ((await this.modelMissing()) || this.stopped) break;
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

  private async modelMissing(): Promise<boolean> {
    return Object.values(await this.o.analysisModels()).some((m) => m.state === "missing");
  }

  /** Makes the sessions due that still owe a split to a team which is on again for their person. */
  private async reopenOwed(): Promise<void> {
    for (const owed of this.store.owedTeams()) {
      try {
        const { on } = await this.o.team(owed.teamId, owed.userId);
        if (this.stopped) return;
        if (on) this.store.reopenOwed(owed, this.o.now());
      } catch (e) {
        this.warnUnread(owed.teamId, e);
      }
    }
  }

  private warnUnread(teamId: string, fault: unknown): void {
    this.o.log.warn(`skill-suggestions: the switch of a team cannot be read team=${teamId}: ${failureReason(fault)}`);
  }

  private async runOne(row: SessionRow): Promise<void> {
    const { capture, now } = this.o;
    try {
      // The state row knows only the turns that completed while the feature was on, so the session's real first turn is looked up.
      const first = (await capture.firstSessionTurnEndAsync(row.userId, row.sessionId, row.firstTurnEnd)) ?? row.firstTurnEnd;
      if (this.stopped || !this.store.isRunning(row)) return;
      this.store.noteBegan(row, first);
      // Only new sessions: one whose first turn ended before the start gets no run.
      if (first < this.startedAt) return this.store.skip(row, "before_start");
      const turns = await capture.sessionTurns(row.userId, row.sessionId, first, row.lastTurnEnd);
      if (this.stopped || !this.store.isRunning(row)) return;
      // A turn with a team waits until its history is written; a turn without a team never gets one, so it does not wait.
      if (turns.some((t) => !t.resolved || (t.teamId && !t.l0Done))) return this.store.defer(row, now() + HISTORY_WAIT_MS);
      if (!turns.some((t) => t.teamId)) return this.store.skip(row, "no_team");
      const off = new Set<string>();
      const unread = new Set<string>();
      const leaveOut = (teamId: string, fault?: unknown) => {
        if (fault === undefined) return void off.add(teamId);
        if (unread.has(teamId)) return;
        unread.add(teamId);
        this.warnUnread(teamId, fault);
      };
      const on = new Map<string, { wasOn: (time: number) => boolean }>();
      for (const teamId of new Set(turns.flatMap((t) => t.teamId || []))) {
        try {
          const team = await this.o.team(teamId, row.userId);
          if (team.on) on.set(teamId, team);
          // A team that is off is owed a split only for turns that count.
          else if (turns.some((t) => t.teamId === teamId && countsFor(team.wasOn, first, t.endedAt))) leaveOut(teamId);
        } catch (e) {
          leaveOut(teamId, e);
        }
      }
      const teams = await itemsByTeam(capture, turns.filter((t) => on.has(t.teamId!)), () => this.stopped, first, async (teamId) => on.get(teamId)!);
      // A turn that arrived while the items were read makes this run stale before it spends anything.
      if (this.stopped || !this.store.isRunning(row)) return;
      if (teams.length) {
        await this.o.run({
          userId: row.userId, sessionId: row.sessionId, agentKey: row.agentKey, began: first, teams, leaveOut, fresh: row.coveredTurnEnd === null,
          current: () => !this.stopped && this.store.isRunning(row),
          lastTry: () => this.store.tries(row) + 1 >= MAX_TRIES,
        });
      }
      if (this.stopped) return;
      if (unread.size) this.store.wait(row, "team_switch_unread", now() + SWITCH_WAIT_MS);
      else if (off.size || !teams.length) this.store.finishOff(row, [...off]);
      else this.store.finish(row);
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

/** A turn counts for its team when the team was on as the session began and as the turn ended. */
export const countsFor = (wasOn: (time: number) => boolean, began: number, endedAt: number): boolean => wasOn(began) && wasOn(endedAt);

/**
 * The items of each team, from the turns of that team that count, each with the keys that the tasks refer to. A task holds its
 * first and last item only, so the split, the judge and the read route must all leave out the same turns.
 */
export async function itemsByTeam(
  capture: Pick<DeviceCaptureStore, "itemsOf">, turns: readonly TurnRecord[], stopped: () => boolean, began: number,
  team: (teamId: string) => Promise<{ wasOn: (time: number) => boolean }>,
): Promise<TeamSession[]> {
  const teams = new Map<string, SessionItem[]>();
  const switches = new Map<string, Awaited<ReturnType<typeof team>>>();
  for (const turn of turns) {
    if (!turn.teamId) continue;
    let own = switches.get(turn.teamId);
    if (!own) switches.set(turn.teamId, (own = await team(turn.teamId)));
    if (!countsFor(own.wasOn, began, turn.endedAt)) continue;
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
