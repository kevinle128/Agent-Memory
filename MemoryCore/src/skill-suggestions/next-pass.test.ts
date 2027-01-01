/** Several runs pause at the same time: other work of Core gets a turn after each single piece of their work. */

import { describe, expect, it } from "vitest";
import type { TurnRecord } from "../device-capture/store.js";
import { findSimilar } from "./compare.js";
import { yieldToCore } from "./split.js";
import type { SkillSuggestionStore, TaskRef } from "./store.js";
import { itemsByTeam } from "./worker.js";

const RUNS = 4;
const PIECES = 5;

/** Runs the loops at once beside other work that takes each turn of the event loop, and gives the order of what ran. */
async function order(loop: (piece: () => void) => Promise<unknown>): Promise<string> {
  const log: string[] = [];
  let on = true;
  const other = () => {
    log.push("o");
    if (on) setImmediate(other);
  };
  setImmediate(other);
  await Promise.all(Array.from({ length: RUNS }, () => loop(() => log.push("P"))));
  on = false;
  return log.join("");
}

function expectOneAtATime(ran: string, pieces: number): void {
  expect(ran.replaceAll("o", "")).toHaveLength(RUNS * pieces);
  expect(ran).not.toContain("PP");
}

describe("the pauses of several runs", () => {
  it("lets other work in after each piece of a long loop", async () => {
    const ran = await order(async (piece) => {
      let time = 0;
      const pause = yieldToCore(() => (time += 100));
      for (let i = 0; i < PIECES; i++) {
        await pause();
        piece();
      }
    });
    expectOneAtATime(ran, PIECES);
  });

  it("lets other work in after each turn whose items are read", async () => {
    const turns = Array.from({ length: PIECES }, (_, i) => ({ deviceId: "d", streamId: "s", turnId: `t${i}`, rev: 1, teamId: "team-1", endedAt: 1 }) as TurnRecord);
    const ran = await order((piece) =>
      itemsByTeam({ itemsOf: () => (piece(), []) }, turns, () => false, 0, async () => ({ wasOn: () => true })),
    );
    expectOneAtATime(ran, PIECES);
  });

  it("lets other work in after each group of scored tasks", async () => {
    const task = { taskId: "a", workKind: "k", summary: "s" } as TaskRef;
    const vector = Float32Array.from([1, 0]);
    const ran = await order((piece) => {
      // A piece is 500 scored tasks; the one before the first pause runs without a pause of its own.
      let reads = 0;
      const peers = Array.from({ length: 500 * PIECES }, (_, i) => ({
        taskId: `p${i}`,
        get vectors() {
          // A score reads the vectors of a task twice.
          if (i % 500 === 499 && reads++ % 2 === 0) piece();
          return { workKind: vector, summary: vector };
        },
      }));
      const store = { peers: () => peers, ref: () => undefined, recordSimilar: () => {} } as unknown as SkillSuggestionStore;
      return findSimilar(store, async () => ({ model: "m", vectors: [vector, vector] }), task, () => ({}) as never, () => true);
    });
    expectOneAtATime(ran, PIECES);
  });
});
