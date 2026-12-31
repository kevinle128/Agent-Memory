/**
 * What of a session a run reads: each line once, also when a run is cut off, a turn comes late or is built again, or a team
 * is off for a while.
 */

import { describe, expect, it } from "vitest";
import {
  asked, busyTurn, captured, providers, rebuildTurn, running, scripted, sentLines, splitByLetter, splitByQuestion,
} from "./run-test-support.js";
import { T0, batch, claudeCall, mark, toolResult, toolUse, userText } from "./test-support.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Running = ReturnType<typeof running>;
type Answer = (p: { prompt: string }, nth: number) => string;

const failure = (fields: Record<string, unknown> = {}) => Object.assign(new Error("a fault"), fields);
const refused = () => failure({ statusCode: 429, responseHeaders: {} });
const byLetter = (before?: (nth: number) => void): Answer => (p, nth) => {
  before?.(nth);
  return splitByLetter(p.prompt);
};

const at = async (h: Running, time: number) => {
  h.clock.now = time;
  await h.entry.worker.runDue();
};
/** A turn that ends at this time; a time in the past is a turn that the capture tells late. */
const turn = (h: Running, id: string, texts: string[], time: number, team = "team-1") => {
  h.clock.now = Math.max(h.clock.now, time);
  busyTurn(h, id, texts, { endedAt: time, team });
};
const state = (h: Running) => h.state("sess-long") as Record<string, unknown>;
/** The team is on or off now; it was on when each turn ended. */
const switches = () => {
  const off = new Set<string>();
  const p = providers();
  p.team = async (teamId) => ({ on: !off.has(teamId), wasOn: () => true });
  return { off, p };
};
const restart = (h: Running) => {
  h.entry.worker.stop();
  h.entry.worker = h.start();
};

/** A run cut off before its store, in each way that keeps its part. */
const CUTS = ["a fault", "a provider wait", "a switch that cannot be read", "a turn that is not ready", "a restart of Core"] as const;
type Cut = (typeof CUTS)[number];

/** A session of one turn whose first run is cut off; `during` runs while that run goes on. */
async function cut(kind: Cut | "the last fault", during: (h: Running) => void = () => {}) {
  let h!: Running;
  const p = providers();
  const team = p.team;
  const first = kind === "the last fault" ? 3 : 1;
  const model = scripted({
    split: byLetter((nth) => {
      if (nth < first) throw failure();
      if (nth !== first) return;
      if (kind !== "a turn that is not ready") during(h);
      if (kind === "a fault" || kind === "the last fault") throw failure();
      if (kind === "a provider wait") throw refused();
      if (kind === "a switch that cannot be read") {
        p.team = async () => {
          p.team = team;
          throw failure();
        };
      }
      if (kind === "a restart of Core") h.entry.worker.stop();
    }),
  });
  h = running(model, p);
  turn(h, "t0", ["A start"], T0);
  const ready = (on: 0 | 1) => h.store.connection().prepare("UPDATE device_capture_turns SET resolved = ? WHERE turn_id = 't0'").run(on);
  if (kind === "a turn that is not ready") {
    ready(0);
    const read = h.store.sessionTurns.bind(h.store);
    h.store.sessionTurns = async (...args) => {
      h.store.sessionTurns = read;
      const out = await read(...args);
      during(h);
      return out;
    };
  }
  await at(h, T0 + HOUR);
  if (kind === "the last fault") {
    await h.due(h.entry.worker);
    await h.due(h.entry.worker);
  }
  if (kind === "a turn that is not ready") ready(1);
  if (kind === "a restart of Core") h.entry.worker = h.start();
  return { h, model };
}

const finish = async (h: Running) => {
  for (let i = 0; i < 4 && state(h).status !== "done"; i++) await h.due(h.entry.worker);
};

describe("a run that is cut off", () => {
  it.each(CUTS)("keeps its part after %s, and reads the same part again", async (kind) => {
    const { h, model } = await cut(kind);
    expect(state(h)).toMatchObject({ status: "waiting", part_from: T0, part_end: T0, unread_from: null, covered_turn_end: null });

    await finish(h);

    expect(new Set(asked(model))).toEqual(new Set(["A start"]));
    expect(state(h)).toMatchObject({ status: "done", part_from: null, part_end: null, unread_from: null, covered_turn_end: T0 });
    expect(h.tasks("team-1", "sess-long").map((t) => t.label)).toEqual(["task A of the service"]);
  });

  it.each(CUTS)("sends a turn that arrived before %s once, in the part after", async (kind) => {
    const later = T0 + HOUR + MINUTE;
    const { h, model } = await cut(kind, (h) => turn(h, "t1", ["B new"], later));
    expect(state(h)).toMatchObject({ status: "waiting", part_from: T0, part_end: T0, unread_from: later, covered_turn_end: null });

    await h.due(h.entry.worker);
    expect(state(h)).toMatchObject({ status: "waiting", part_from: null, unread_from: later, covered_turn_end: null });
    await finish(h);

    expect(asked(model).filter((line) => line === "B new")).toHaveLength(1);
    expect(state(h)).toMatchObject({ status: "done", unread_from: null, covered_turn_end: later });
    expect(h.tasks("team-1", "sess-long").map((t) => t.label)).toEqual(["task A of the service", "task B of the service"]);
  });

  it("gives its part back after the last fault with a new turn, so the next part holds both", async () => {
    const later = T0 + HOUR + MINUTE;
    const { h, model } = await cut("the last fault", (h) => turn(h, "t1", ["B new"], later));
    expect(state(h)).toMatchObject({ status: "waiting", tries: 0, part_from: null, part_end: null, unread_from: T0, covered_turn_end: null });
    const before = asked(model).length;

    await finish(h);

    expect(asked(model).slice(before)).toEqual(["A start", "B new"]);
    expect(state(h)).toMatchObject({ status: "done", covered_turn_end: later });
  });

  it("keeps the part of a failed session for a new model", async () => {
    const { h, model } = await cut("the last fault");
    expect(state(h)).toMatchObject({ status: "failed", part_from: T0, part_end: T0, unread_from: null });

    h.use(scripted({ split: byLetter() }, "another-model"));
    await finish(h);

    expect(asked(model)).toHaveLength(3);
    expect(state(h)).toMatchObject({ status: "done", covered_turn_end: T0 });
  });

  it("gives the part of a failed session back to a new turn", async () => {
    const { h, model } = await cut("the last fault");
    turn(h, "t1", ["B new"], T0 + 10 * HOUR);
    expect(state(h)).toMatchObject({ status: "waiting", tries: 0, part_from: null, part_end: null, unread_from: T0 });

    await finish(h);

    expect(asked(model).slice(3)).toEqual(["A start", "B new"]);
  });

  /** A history that the split reads in three windows of 800 lines, each with its own question. */
  const PARTS = ["alpha job", "bravo work", "charlie task"];

  it.each(["a fault", "a stop of Core"])("does not ask a paid window again after %s, and does not move the bookmark", async (kind) => {
    let h!: Running;
    const model = scripted({
      split: (p, nth) => {
        if (nth !== 3) return splitByQuestion(p.prompt);
        if (kind === "a stop of Core") h.entry.worker.stop();
        throw failure();
      },
    });
    h = running(model);
    busyTurn(h, "t0", Array.from({ length: 1700 }, (_, i) => (i % 800 === 0 ? `${PARTS[i / 800]!} of A` : "looked")), { endedAt: T0 });
    await at(h, T0 + HOUR);
    expect(state(h)).toMatchObject({ part_from: T0, part_end: T0, unread_from: null, covered_turn_end: null });
    expect(h.rows("read_turns")).toEqual([]);
    if (kind === "a stop of Core") h.entry.worker = h.start();

    await finish(h);

    expect(model.of("split").map((c) => PARTS.findIndex((part) => c.prompt.includes(`USER: ${part}`)))).toEqual([0, 1, 2, 2]);
    expect(state(h)).toMatchObject({ status: "done" });
  });
});

describe("a team that is off", () => {
  it("gives the part back, and reads only its own turns when it is on again", async () => {
    const { off, p } = switches();
    const model = scripted({ split: byLetter() });
    const h = running(model, p);
    turn(h, "t0", ["A start"], T0);
    turn(h, "t1", ["C other team"], T0 + MINUTE, "team-2");
    off.add("team-2");
    await at(h, T0 + HOUR);
    expect(state(h)).toMatchObject({ status: "skipped", reason: "team_off", part_from: null, part_end: null, unread_from: T0, covered_turn_end: null });
    expect(asked(model)).toEqual(["A start"]);

    off.clear();
    await at(h, T0 + 4 * HOUR);

    expect(asked(model)).toEqual(["A start", "C other team"]);
    expect(state(h)).toMatchObject({ status: "done", unread_from: null });
  });

  it.each(["before the split returns", "between the store and the end", "directly after the end"])("loses no turn of the other team that comes %s", async (moment) => {
    let h!: Running;
    const { off, p } = switches();
    const later = T0 + HOUR + MINUTE;
    let told = false;
    const arrive = () => {
      if (told) return;
      told = true;
      turn(h, "t2", ["B new"], later);
    };
    const model = scripted({
      split: byLetter(() => moment === "before the split returns" && arrive()),
      summary: () => {
        if (moment === "between the store and the end") arrive();
        return JSON.stringify({ summary: "A task of a service." });
      },
    });
    h = running(model, p);
    turn(h, "t0", ["A start"], T0);
    turn(h, "t1", ["C other team"], T0 + MINUTE, "team-2");
    off.add("team-2");
    await at(h, T0 + HOUR);
    if (moment === "directly after the end") arrive();

    expect(told).toBe(true);
    expect(state(h)).toMatchObject({ status: "waiting", next_at: T0 + 4 * HOUR, part_from: null, part_end: null, unread_from: T0, covered_turn_end: null });
    expect(h.rows("owed")).toMatchObject([{ team_id: "team-2" }]);

    off.clear();
    await at(h, T0 + 4 * HOUR);

    expect([...asked(model)].sort()).toEqual(["A start", "B new", "C other team"]);
    expect(state(h)).toMatchObject({ status: "done", unread_from: null, covered_turn_end: later });
  });

  it("sends no turn from before the search was on, or from while the team was off", async () => {
    const p = providers();
    const wasOn = (time: number) => time < T0 + 2 * HOUR || time >= T0 + 3 * HOUR;
    p.team = async () => ({ on: true, wasOn });
    const model = scripted({ split: byLetter() });
    const h = running(model, p);
    turn(h, "t0", ["A before the start"], T0 - HOUR);
    turn(h, "t1", ["B after the start"], T0 + MINUTE);
    await at(h, T0 + HOUR + MINUTE);
    turn(h, "t2", ["C while off"], T0 + 2 * HOUR + 30 * MINUTE);
    turn(h, "t3", ["D on again"], T0 + 3 * HOUR + 30 * MINUTE);
    await at(h, T0 + 10 * HOUR);

    expect(asked(model)).toEqual(["B after the start", "D on again"]);
    expect(sentLines(model).join("\n")).not.toMatch(/of t0 |of t2 /);
    expect(state(h)).toMatchObject({ status: "done" });
  });
});

describe("late turns and turns that are built again", () => {
  /** A session whose one turn is split. */
  async function split() {
    const model = scripted({ split: byLetter() });
    const h = running(model);
    turn(h, "t0", ["A one", "A two"], T0);
    await at(h, T0 + HOUR);
    const before = sentLines(model).length;
    return { h, model, since: () => sentLines(model).slice(before) };
  }

  it("reads a turn that is older than the bookmark alone", async () => {
    const { h, since } = await split();
    turn(h, "t1", ["B later"], T0 + 90 * MINUTE);
    await at(h, T0 + 4 * HOUR);
    turn(h, "t2", ["C late"], T0 + 30 * MINUTE);
    const read = since().length;

    await at(h, T0 + 20 * HOUR);

    expect(since().slice(read).filter((line) => !line.startsWith("looked"))).toEqual(["C late"]);
    expect(state(h)).toMatchObject({ status: "done", unread_from: null, covered_turn_end: T0 + 90 * MINUTE });
  });

  it("reads of a turn that is built again only the items that are new, wherever they are", async () => {
    const { h, since } = await split();
    rebuildTurn(h, "t0", (items) => [
      captured("n1.0", "A before all"), items[0]!, captured("n2.0", "A in the middle"), ...items.slice(1), captured("n3.0", "looked at the new end for A"),
    ], T0 + 2 * HOUR);

    await at(h, T0 + 10 * HOUR);

    expect(since()).toEqual(["A before all", "A in the middle", "looked at the new end for A"]);
    await at(h, T0 + 20 * HOUR);
    expect(since()).toHaveLength(3);
  });

  it.each<[string, (items: ReturnType<typeof captured>[]) => ReturnType<typeof captured>[]]>([
    ["with the same items", (items) => items],
    ["without an item that was read", (items) => items.slice(0, -1)],
  ])("makes no call for a turn that is built again %s", async (_name, edit) => {
    const { h, model } = await split();
    rebuildTurn(h, "t0", edit, T0 + 2 * HOUR);

    await at(h, T0 + 10 * HOUR);

    expect(model.of("split")).toHaveLength(1);
    expect(state(h)).toMatchObject({ status: "done", unread_from: null, part_from: null, covered_turn_end: T0 + 2 * HOUR });
  });

  it("reads of a turn that a late reply builds again only that reply", async () => {
    const model = scripted({ split: byLetter() });
    const h = running(model);
    const rows = [
      ...claudeCall(1, "ag1", [userText("A ask")], { tool: { id: "tool-1", name: "Bash", input: { command: "ls" } } }),
      ...claudeCall(4, "ag1", [userText("A ask"), toolUse("tool-1"), toolResult("tool-1")], { text: "A late reply." }),
    ];
    await h.ingest(batch("b1", 1, 5, rows.slice(0, 5), [mark("t1", "ag1", 5)]));
    await at(h, T0 + 4 * HOUR);
    const first = sentLines(model);
    expect(first).toContain("A ask");

    await h.ingest(batch("b2", 6, 6, rows.slice(5)));
    await at(h, T0 + 10 * HOUR);

    expect(sentLines(model).slice(first.length)).toEqual(["A late reply."]);
  });
});

describe("a session of many hours", () => {
  it("sends each line once to the split, over all its parts", async () => {
    const model = scripted({ split: byLetter() });
    const h = running(model);
    const lines: string[] = [];
    for (let i = 0; i < 45; i++) {
      const time = T0 + i * 40 * MINUTE;
      await at(h, time);
      turn(h, `t${i}`, [`A step ${i}`], time);
      lines.push(`A step ${i}`);
    }
    await at(h, T0 + 40 * HOUR);

    expect(model.of("split").length).toBeGreaterThan(5);
    expect(asked(model)).toEqual(lines);
    const sent = sentLines(model);
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent).toHaveLength(45 * 11);
    expect(state(h)).toMatchObject({ status: "done", unread_from: null });
  });
});
