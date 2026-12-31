/**
 * When a session is split while it runs: first after one hour, then at each third hour, and at once no more for each turn. A
 * new part that holds little work waits until it holds enough, or until the session rests.
 */

import { describe, expect, it } from "vitest";
import { asked, busyTurn, captureTurn, running, scripted, sentLines, splitByLetter } from "./run-test-support.js";
import { T0 } from "./test-support.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Running = ReturnType<typeof running>;

const byLetter = () => scripted({ split: (p) => splitByLetter(p.prompt) });
/** Runs what is due at this time. */
const at = async (h: Running, time: number) => {
  h.clock.now = time;
  await h.worker.runDue();
};
/** A turn that completes at this time, with these lines of its own. */
const capture = (h: Running, id: string, texts: string[], time: number) => {
  h.clock.now = time;
  captureTurn(h, id, texts, { endedAt: time, calls: true });
};
/** A turn with enough model calls that a part of it alone runs at once. */
const turn = (h: Running, id: string, texts: string[], time: number) => {
  h.clock.now = time;
  busyTurn(h, id, texts, { endedAt: time });
};
const state = (h: Running) => h.state("sess-long");
const labels = (h: Running) => h.tasks("team-1", "sess-long").map((t) => t.label);

describe("the times of the runs of a session", () => {
  it("runs one hour after the first turn ended, and turns that follow do not move that time", async () => {
    const h = running(byLetter());
    turn(h, "t0", ["A start"], T0);
    for (let i = 1; i <= 5; i++) turn(h, `t${i}`, [`A step ${i}`], T0 + i * 10 * MINUTE);

    await at(h, T0 + HOUR - 1);
    expect(h.model.of("split")).toHaveLength(0);
    await at(h, T0 + HOUR);

    expect(asked(h.model)).toHaveLength(6);
    expect(state(h)).toMatchObject({ status: "done", next_at: T0 + 4 * HOUR, covered_turn_end: T0 + 50 * MINUTE, unread_from: null, part_from: null, part_end: null });
  });

  it("runs again three hours after that run, and only for a new turn", async () => {
    const h = running(byLetter());
    turn(h, "t0", ["A start"], T0);
    await at(h, T0 + HOUR);
    turn(h, "t1", ["A second"], T0 + 90 * MINUTE);
    expect(state(h)).toMatchObject({ status: "waiting", next_at: T0 + 4 * HOUR, covered_turn_end: null, unread_from: T0 + 90 * MINUTE });

    await at(h, T0 + 4 * HOUR - 1);
    expect(h.model.of("split")).toHaveLength(1);
    await at(h, T0 + 4 * HOUR);
    expect(asked(h.model)).toEqual(["A start", "A second"]);

    await at(h, T0 + 40 * HOUR);
    expect(h.model.of("split")).toHaveLength(2);
    expect(state(h)).toMatchObject({ status: "done" });
  });

  it("takes the next of the three hour steps after a long rest", async () => {
    const h = running(byLetter());
    turn(h, "t0", ["A start"], T0);
    await at(h, T0 + HOUR);
    turn(h, "t1", ["A much later"], T0 + 14 * HOUR + 30 * MINUTE);
    expect(state(h)).toMatchObject({ status: "waiting", next_at: T0 + 16 * HOUR });
  });

  it("does not stop for a turn that arrives during the split, and reads that turn in the next part", async () => {
    let h!: Running;
    const model = scripted({
      split: (p, nth) => {
        if (nth === 1) turn(h, "t1", ["B while it runs"], h.clock.now + MINUTE);
        return splitByLetter(p.prompt);
      },
    });
    h = running(model);
    turn(h, "t0", ["A start"], T0);
    await at(h, T0 + HOUR);

    expect(labels(h)).toEqual(["task A of the service"]);
    expect(state(h)).toMatchObject({ status: "waiting", next_at: T0 + 4 * HOUR, covered_turn_end: null, unread_from: T0 + HOUR + MINUTE, part_from: null });
    await at(h, T0 + 4 * HOUR);
    expect(asked(model)).toEqual(["A start", "B while it runs"]);
    expect(labels(h)).toEqual(["task A of the service", "task B of the service"]);
    expect(state(h)).toMatchObject({ status: "done", covered_turn_end: T0 + HOUR + MINUTE });
  });
});

describe("a new part with little work", () => {
  /** A question and this many model calls. */
  const work = (calls: number) => ["A ask", ...Array.from({ length: calls }, (_, i) => `looked at file ${i} for A`)];

  it("waits with nine model calls, and runs when the tenth is there", async () => {
    const h = running(byLetter());
    capture(h, "t0", work(9), T0);
    await at(h, T0 + HOUR);
    expect(h.model.of("split")).toHaveLength(0);
    expect(state(h)).toMatchObject({ status: "waiting", next_at: T0 + 4 * HOUR, unread_from: T0, part_from: null, part_end: null });

    capture(h, "t1", ["looked once more for A"], T0 + 3 * HOUR);
    await at(h, T0 + 4 * HOUR);
    expect(sentLines(h.model)).toHaveLength(11);
    expect(state(h)).toMatchObject({ status: "done" });
  });

  it("runs with nine model calls when no turn came for three hours", async () => {
    const h = running(byLetter());
    capture(h, "t0", work(9), T0);
    await at(h, T0 + HOUR);
    await at(h, T0 + 4 * HOUR);
    expect(sentLines(h.model)).toHaveLength(10);
    expect(state(h)).toMatchObject({ status: "done" });
  });
});
