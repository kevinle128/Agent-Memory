/**
 * Runs the sessions that are due on a timer of its own: up to `READS_AT_ONCE` of them are read and split at the same time,
 * and the steps after the read run for one session at a time, because they write to tasks of other sessions. It is never part
 * of the capture drain: a slow or failing run delays only the search.
 */

import type { DeviceCaptureStore, TurnRecord } from "../device-capture/store.js";
import type { TimelineItem } from "../device-capture/timeline.js";
import { CallError, failureReason, HeldError, PROVIDER_WAIT_MS, WaitError, type Provider } from "./model.js";
import { nextPass } from "./next-pass.js";
import { FIRST_RUN_MS, MAX_TRIES, RUN_EVERY_MS, SkillSuggestionStore, type SessionRow, type TurnRead } from "./store.js";

const TICK_MS = 60_000;
/** A read holds its place for the model calls of its split only, so that a long step run does not make other sessions late. */
const READS_AT_ONCE = 3;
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

export type TurnItem = SessionItem & {
  /** When its turn ended. */
  endedAt: number;
  /** An item that a split read before lies between this new item and the new item before it. */
  apart?: true;
};

/** The items of one team in a session, in order. A session with turns of several teams gives one entry for each. */
export interface TeamSession {
  teamId: string;
  items: TurnItem[];
}

/** What of a turn a split has stored: the ids of its read items, or, without a record, whether all of it is new. */
type Stored = ReadonlySet<string> | boolean;

const isNew = (stored: Stored, itemId: string): boolean => (typeof stored === "boolean" ? stored : !stored.has(itemId));

/** The new items of one team in the part of a run, and what each of their turns then has as read. */
export interface TeamPart extends TeamSession {
  read: TurnRead[];
}

export interface DueSession {
  userId: string;
  sessionId: string;
  agentKey: string | null;
  /** When the search was first turned on: no earlier turn counts. */
  since: number;
  /** The end of the newest turn that this run reads. */
  partEnd: number;
  /** The teams that are on and have a turn that counts in the part, each with its new items. */
  teams: TeamPart[];
  /** The items of a team in the turns that count and end between these times; `from` null: from the first. */
  itemsBetween: (teamId: string, from: number | null, to: number) => Promise<TurnItem[]>;
  /** The run stops the work of a team: it is off, or, with the fault, its switch cannot be read. */
  leaveOut: (teamId: string, fault?: unknown) => void;
  /** False once the run lost its row, or the worker stopped: the run spends and writes no more. */
  current: () => boolean;
  /** A failure of this run is not tried again. */
  lastTry: () => boolean;
  /** The run ends when the split is stored: the steps run later, one session at a time. */
  splitOnly: boolean;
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
  /** Ends the wait of the pass for a run to end, so that it looks for due sessions again. */
  private wake: (() => void) | undefined;
  /**
   * The sessions whose split is stored and whose steps are left, each with the time its read took it. It is in memory only:
   * after a restart such a session goes through a read once more, which asks nothing, and only its next read comes later.
   */
  private readonly split = new Map<string, { partEnd: number; readAt: number }>();

  constructor(private readonly o: SkillSuggestionOptions) {
    this.store = new SkillSuggestionStore(o.capture.connection());
  }

  start(): void {
    this.store.init({ judge: this.o.capture.mayKeep("skill_use_judgements"), now: this.o.now() });
    this.store.carryStart();
    this.startedAt = this.store.startedAt(this.o.now());
    this.store.recover(this.o.now(), RETRY_BACKOFF_MS);
    this.o.capture.onTurnsChanged = (turns) => this.store.noteTurns(turns, this.o.now(), FIRST_RUN_MS);
    this.timer = setInterval(() => void this.runDue(), TICK_MS);
    this.timer.unref();
  }

  /** A run in flight writes nothing after this: its row stays `running` and the next start takes it up. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.o.capture.onTurnsChanged = undefined;
  }

  /**
   * Runs every session that is due, and ends when no run is active and nothing is due. A call during a pass only makes the
   * pass look for due sessions again, so that a free place does not wait for the run that holds another one.
   */
  async runDue(): Promise<void> {
    if (this.busy) return this.wake?.();
    this.busy = true;
    /** The active runs, each with whether it holds the step place. */
    const runs = new Map<Promise<void>, boolean>();
    // The models and the owed teams are looked at when the pass starts and when a tick wakes it, never because a run ended:
    // that look can make a row due again at once, and the pass would then go round without a pause.
    let tick = true;
    try {
      for (;;) {
        // Made before the fill: a tick that comes during it is not lost.
        const woken = new Promise<void>((resolve) => (this.wake = () => ((tick = true), resolve())));
        const look = tick;
        tick = false;
        try {
          await this.fill(runs, look);
        } catch (e) {
          this.warnStopped(e);
        }
        if (!runs.size) break;
        await Promise.race([woken, ...runs.keys()]);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Takes due sessions into the free places; with `look`, first makes due what a changed model or team switch allows again. */
  private async fill(runs: Map<Promise<void>, boolean>, look: boolean): Promise<void> {
    if (this.stopped) return;
    if (look) {
      const models = await this.o.models?.();
      if (models && !this.stopped) this.store.noteModels(models, this.o.now());
      // While a model is missing no session is made due or taken: the work waits for it.
      if (!(await this.modelMissing()) && !this.stopped) await this.reopenOwed();
    }
    if (this.stopped || (await this.modelMissing()) || this.stopped) return;
    const take = (ofSplit: boolean): boolean => {
      const row = this.store.takeDue(this.o.now(), [...this.split.keys()], ofSplit);
      if (!row) return false;
      const run: Promise<void> = this.runPlaced(row).catch((e: unknown) => this.warnStopped(e)).finally(() => runs.delete(run));
      runs.set(run, ofSplit);
      return true;
    };
    const steps = () => [...runs.values()].filter(Boolean).length;
    while (runs.size - steps() < READS_AT_ONCE && take(false));
    if (!steps()) take(true);
  }

  /** A step run counts its next read from the time its split was read, and an entry stays while the row waits with that split. */
  private async runPlaced(row: SessionRow): Promise<void> {
    const key = JSON.stringify([row.userId, row.sessionId]);
    const stored = this.split.get(key);
    await this.runOne(stored ? { ...row, takenAt: stored.readAt } : row, !stored);
    const entry = this.split.get(key);
    if (entry && !this.stopped && this.store.waitingPart(row) !== entry.partEnd) this.split.delete(key);
  }

  private warnStopped(fault: unknown): void {
    this.o.log.warn(`skill-suggestions: the worker stopped a pass: ${failureReason(fault)}`);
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

  /** Reads once for each turn what a split has stored of it. A turn without a record that an earlier version read is not new. */
  private freshness(row: SessionRow): (turn: TurnRecord) => Stored {
    const known = new Map<TurnRecord, Stored>();
    return (turn) => {
      let state = known.get(turn);
      if (state !== undefined) return state;
      state = this.store.readItems(turn);
      if (!state) {
        const before = this.store.readBefore(row.userId, row.sessionId, turn.teamId!);
        state = before === null || turn.endedAt > before;
      }
      known.set(turn, state);
      return state;
    };
  }

  /** The new items of a team, and for each turn that has one, all the items that are read once they are stored. */
  private newPart(team: TeamSession, turns: readonly TurnRecord[], fresh: (turn: TurnRecord) => Stored): TeamPart {
    const byName = new Map(turns.map((t) => [turnOfItem(t), t]));
    const items: TurnItem[] = [];
    const changed = new Set<TurnRecord>();
    const ofTurn = new Map<TurnRecord, string[]>();
    let passed = false;
    for (const item of team.items) {
      const turn = byName.get(item.turn)!;
      (ofTurn.get(turn) ?? ofTurn.set(turn, []).get(turn)!).push(item.id);
      if (!isNew(fresh(turn), item.id)) {
        passed = true;
        continue;
      }
      items.push(passed ? { ...item, apart: true } : item);
      changed.add(turn);
      passed = false;
    }
    const read = [...changed].map((turn) => {
      const { deviceId, streamId, turnId } = turn;
      const before = this.store.readItems(turn) ?? [];
      return { deviceId, streamId, turnId, items: [...new Set([...before, ...ofTurn.get(turn)!])] };
    });
    return { teamId: team.teamId, items, read };
  }

  private warnUnread(teamId: string, fault: unknown): void {
    this.o.log.warn(`skill-suggestions: the switch of a team cannot be read team=${teamId}: ${failureReason(fault)}`);
  }

  private async runOne(row: SessionRow, splitOnly: boolean): Promise<void> {
    const { capture, now } = this.o;
    const since = this.startedAt;
    try {
      const turns = await capture.sessionTurns(row.userId, row.sessionId, row.partFrom, row.partEnd);
      if (this.stopped || !this.store.isRunning(row)) return;
      // A turn with a team waits until its history is written; a turn without a team never gets one, so it does not wait.
      if (turns.some((t) => !t.resolved || (t.teamId && !t.l0Done))) return this.store.defer(row, now() + HISTORY_WAIT_MS);
      const off = new Set<string>();
      const unread = new Set<string>();
      const leaveOut = (teamId: string, fault?: unknown) => {
        if (fault === undefined) return void off.add(teamId);
        if (unread.has(teamId)) return;
        unread.add(teamId);
        this.warnUnread(teamId, fault);
      };
      const fresh = this.freshness(row);
      const on = new Map<string, { wasOn: (time: number) => boolean }>();
      for (const teamId of new Set(turns.flatMap((t) => t.teamId || []))) {
        try {
          const team = await this.o.team(teamId, row.userId);
          if (team.on) on.set(teamId, team);
          else {
            // A team that is off is owed a run only when a turn of it counts and there is something left to do: an open step
            // of a finished task, or a line to read. Only a turn that a split read before is opened to find such a line.
            const counting = turns.filter((t) => t.teamId === teamId && countsFor(team.wasOn, since, t.endedAt));
            const unreadLine = (t: TurnRecord) => {
              const stored = fresh(t);
              return typeof stored === "boolean" ? stored : capture.itemsOf(t).some((i) => isNew(stored, i.id));
            };
            if (counting.length && (this.store.openTasks(teamId, row.userId, row.sessionId).length || counting.some(unreadLine))) leaveOut(teamId);
          }
        } catch (e) {
          leaveOut(teamId, e);
        }
      }
      const counted = await itemsByTeam(capture, turns.filter((t) => on.has(t.teamId!)), () => this.stopped, since, async (teamId) => on.get(teamId)!);
      // The run can have lost its row while the items were read: then it spends nothing.
      if (this.stopped || !this.store.isRunning(row)) return;
      const teams = counted.map((team) => this.newPart(team, turns, fresh));
      const items = teams.flatMap((t) => t.items);
      // A part with little work waits to grow while the session is busy. A part that has paid windows runs again as it is.
      const small = items.length > 0 && modelCalls(items) < MIN_MODEL_CALLS && now() - row.lastTurnEnd < RUN_EVERY_MS;
      if (small && !unread.size && !this.store.hasPaidWindows(row)) return this.store.tooSmall(row, now());
      if (teams.length) {
        await this.o.run({
          userId: row.userId, sessionId: row.sessionId, agentKey: row.agentKey, since, partEnd: row.partEnd, teams, leaveOut,
          itemsBetween: async (teamId, from, to) => {
            const own = (await capture.sessionTurns(row.userId, row.sessionId, Math.max(from ?? since, since), to)).filter((t) => t.teamId === teamId);
            const [found] = await itemsByTeam(capture, own, () => this.stopped, since, async () => on.get(teamId)!);
            return found?.items ?? [];
          },
          current: () => !this.stopped && this.store.isRunning(row),
          lastTry: () => this.store.tries(row) + 1 >= MAX_TRIES,
          splitOnly,
        });
      }
      if (this.stopped) return;
      const stepsLeft = (teamId: string) => !off.has(teamId) && !unread.has(teamId) && this.store.openTasks(teamId, row.userId, row.sessionId).length > 0;
      if (splitOnly && teams.some((t) => stepsLeft(t.teamId))) {
        this.split.set(JSON.stringify([row.userId, row.sessionId]), { partEnd: row.partEnd, readAt: row.takenAt });
        return this.store.defer(row, now());
      }
      if (unread.size) this.store.wait(row, "team_switch_unread", now() + SWITCH_WAIT_MS);
      else if (off.size) this.store.finishOff(row, [...off]);
      else if (teams.length || this.store.hasWork(row)) this.store.finish(row);
      else this.store.skip(row, !turns.some((t) => t.teamId) ? "no_team" : turns.every((t) => t.endedAt < since) ? "before_start" : "team_off");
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

/** A turn counts for its team when it ended at or after the start of the search, and the team was on for the person then. */
export const countsFor = (wasOn: (time: number) => boolean, since: number, endedAt: number): boolean => endedAt >= since && wasOn(endedAt);

/**
 * The items of each team, from the turns of that team that count, each with the keys that the tasks refer to. A task holds its
 * first and last item only, so the split, the judge and the read route must all leave out the same turns.
 */
export async function itemsByTeam(
  capture: Pick<DeviceCaptureStore, "itemsOf">, turns: readonly TurnRecord[], stopped: () => boolean, since: number,
  team: (teamId: string) => Promise<{ wasOn: (time: number) => boolean }>,
): Promise<TeamSession[]> {
  const teams = new Map<string, TurnItem[]>();
  const switches = new Map<string, Awaited<ReturnType<typeof team>>>();
  for (const turn of turns) {
    if (!turn.teamId) continue;
    let own = switches.get(turn.teamId);
    if (!own) switches.set(turn.teamId, (own = await team(turn.teamId)));
    if (!countsFor(own.wasOn, since, turn.endedAt)) continue;
    // One turn for each pass of the event loop: a long session must not hold the requests of the agents.
    await nextPass();
    if (stopped()) break;
    let items = teams.get(turn.teamId);
    if (!items) teams.set(turn.teamId, (items = []));
    const stream = `${turn.deviceId}/${turn.streamId}`;
    const at = turnOfItem(turn);
    for (const item of capture.itemsOf(turn)) {
      items.push({ ...item, call: `${stream}/${item.id.split(".")[0]}`, key: `${stream}/${item.id}`, turn: at, endedAt: turn.endedAt });
    }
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
