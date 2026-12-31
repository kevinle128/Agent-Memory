/**
 * Random orders of turns, faults, restarts and switches on a session of two teams: no turn falls out of the range that the
 * next run reads, and each line that counts is stored by exactly one split.
 */

import { describe, expect, it } from "vitest";
import { captureTurn, captured, providers, rebuildTurn, running, scripted, splitByLetter } from "./run-test-support.js";
import { T0 } from "./test-support.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TEAMS = ["team-1", "team-2"] as const;
type Team = (typeof TEAMS)[number];

/** A seeded generator, so that a failing order can be run again. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Turn {
  id: string;
  team: Team;
  endedAt: number;
}

const EVENTS = [
  "turn", "turn", "turn", "late turn", "turn built again", "turn during a split", "fault", "provider wait", "failed step",
  "restart", "restart during a split", "team off or on", "hours pass", "hours pass", "hours pass", "hours pass",
] as const;

async function sequence(seed: number): Promise<void> {
  const next = random(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const turns: Turn[] = [];
  /** The times each team was off. */
  const off: Record<Team, [from: number, to: number | null][]> = { "team-1": [], "team-2": [] };
  const isOff = (team: Team) => off[team].at(-1)?.[1] === null;
  const wasOn = (team: Team) => (time: number) => !off[team].some(([from, to]) => time >= from && (to === null || time < to));
  /** A turn counts when it ended after the start of the search and its team was on then. */
  const counts = (t: Turn) => t.endedAt >= T0 && wasOn(t.team)(t.endedAt);
  /** The turn and the item of each line, by its text. */
  const lines = new Map<string, { turn: Turn; item: string }>();
  const violations: string[] = [];
  const todo = { fault: false, wait: false, summaries: 0, arrive: false, stop: false };
  const log: string[] = [];
  let lineNo = 0;

  const p = providers();
  p.team = async (teamId) => ({ on: !isOff(teamId as Team), wasOn: wasOn(teamId as Team) });
  const model = scripted({
    split: (params) => {
      if (todo.arrive) {
        todo.arrive = false;
        newTurn(h.clock.now);
      }
      if (todo.stop) {
        todo.stop = false;
        h.entry.worker.stop();
      }
      if (todo.fault) {
        todo.fault = false;
        throw new Error("a fault");
      }
      if (todo.wait) {
        todo.wait = false;
        throw Object.assign(new Error("a limit"), { statusCode: 429, responseHeaders: {} });
      }
      const sent = [...params.prompt.matchAll(/^\[t\d+\] [A-Z ]+: (.*)$/gm)].map((m) => m[1]!);
      if (new Set(sent).size !== sent.length) violations.push("a line twice in one call");
      for (const text of sent) {
        const { turn, item } = lines.get(text)!;
        if (!counts(turn)) violations.push(`sent a turn that does not count: ${text}`);
        if (readOf(turn).includes(item)) violations.push(`sent a stored line again: ${text}`);
      }
      return splitByLetter(params.prompt);
    },
    summary: () => {
      if (todo.summaries > 0) {
        todo.summaries--;
        throw new Error("a fault");
      }
      return JSON.stringify({ summary: "A task of a service." });
    },
  });
  const h = running(model, p);
  // No wait for the disk: a sequence has some hundred transactions.
  h.store.connection().exec("PRAGMA synchronous = OFF");
  const readOf = (turn: Turn): string[] => {
    const row = h.store.connection().prepare("SELECT items FROM skill_suggestion_read_turns WHERE turn_id = ?").get(turn.id) as { items: string } | undefined;
    return row ? (JSON.parse(row.items) as string[]) : [];
  };
  const line = (turn: Turn, item: string, letter: string, model: boolean) => {
    const text = `${model ? "looked at" : "asked"} line ${++lineNo} of task ${letter}`;
    lines.set(text, { turn, item });
    return text;
  };
  const newTurn = (endedAt: number) => {
    const turn: Turn = { id: `t${turns.length}`, team: pick(TEAMS), endedAt };
    turns.push(turn);
    const letter = pick(["A", "B", "C"]);
    const calls = pick([0, 0, 3, 11]);
    const texts = [line(turn, "s1.0", letter, false), ...Array.from({ length: calls }, (_, i) => line(turn, `s${i + 2}.0`, letter, true))];
    captureTurn(h, turn.id, texts, { endedAt, team: turn.team, calls: true });
  };
  const run = async () => {
    await h.entry.worker.runDue();
    // A worker that was stopped during a run starts again.
    if (model.of("split").length && h.rows("sessions").some((r) => r.status === "running")) restart();
  };
  const restart = () => {
    h.entry.worker.stop();
    h.entry.worker = h.start();
  };
  const check = (after: string) => {
    const s = h.state("sess-long") as Record<string, number | string | null> | undefined;
    if (!s) return;
    const where = `seed ${seed} after ${after} (${log.join(", ")})`;
    for (const turn of turns.filter(counts)) {
      const read = readOf(turn);
      if ([...lines.values()].filter((l) => l.turn === turn).every((l) => read.includes(l.item))) continue;
      const unread = s.unread_from !== null && turn.endedAt >= (s.unread_from as number);
      const inPart = s.part_from !== null && turn.endedAt >= (s.part_from as number) && turn.endedAt <= (s.part_end as number);
      expect(unread || inPart, `${where}: ${turn.id} is out of range ${JSON.stringify(s)}`).toBe(true);
    }
    if (s.covered_turn_end !== null) expect(s.unread_from, `${where}: covered with unread turns`).toBeNull();
    if (s.unread_from !== null && !["waiting", "running"].includes(s.status as string)) {
      expect({ status: s.status, reason: s.reason, owed: h.rows("owed").length > 0 }, `${where}: unread turns sleep`).toEqual({ status: "skipped", reason: "team_off", owed: true });
    }
    expect(violations, where).toEqual([]);
  };

  h.clock.now = T0;
  if (next() < 0.3) newTurn(T0 - HOUR);
  for (let i = 0; i < 30; i++) {
    const event = pick(EVENTS);
    log.push(event);
    h.clock.now += MINUTE;
    if (event === "turn") newTurn(h.clock.now);
    else if (event === "late turn") newTurn(T0 + Math.floor(next() * (h.clock.now - T0)));
    else if (event === "turn built again" && turns.length) {
      const turn = pick(turns);
      const item = `r${i}.0`;
      const text = line(turn, item, pick(["A", "B", "C"]), false);
      rebuildTurn(h, turn.id, (items) => [...items.slice(0, 1), captured(item, text), ...items.slice(1)], turn.endedAt);
    } else if (event === "turn during a split") todo.arrive = true;
    else if (event === "fault") todo.fault = true;
    else if (event === "provider wait") todo.wait = true;
    else if (event === "failed step") todo.summaries = 3;
    else if (event === "restart") restart();
    else if (event === "restart during a split") todo.stop = true;
    else if (event === "team off or on") {
      const team = pick(TEAMS);
      if (isOff(team)) off[team].at(-1)![1] = h.clock.now;
      else off[team].push([h.clock.now, null]);
    } else if (event === "hours pass") h.clock.now += 3 * HOUR;
    await run();
    check(event);
  }

  // All teams on and no fault: a new turn of each team wakes a failed session, and the runs finish.
  Object.assign(todo, { fault: false, wait: false, summaries: 0, arrive: false, stop: false });
  h.clock.now += MINUTE;
  for (const team of TEAMS) if (isOff(team)) off[team].at(-1)![1] = h.clock.now;
  h.clock.now += MINUTE;
  newTurn(h.clock.now);
  newTurn(h.clock.now);
  for (let i = 0; i < 12; i++) {
    h.clock.now += 3 * HOUR;
    await run();
    check("the end");
  }

  const where = `seed ${seed} (${log.join(", ")})`;
  expect(h.state("sess-long"), where).toMatchObject({ status: "done", unread_from: null, part_from: null });
  const notStored = [...lines.values()].filter((l) => counts(l.turn) && !readOf(l.turn).includes(l.item)).map((l) => `${l.turn.id} ${l.item}`);
  expect(notStored, where).toEqual([]);
}

describe("random orders of events on a session of two teams", () => {
  it.each(Array.from({ length: 10 }, (_, i) => i))("keeps each turn in range and stores each line once (block %i)", async (block) => {
    for (let seed = block * 20 + 1; seed <= block * 20 + 20; seed++) await sequence(seed);
  }, 600_000);
});
