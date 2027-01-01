import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ splits: 0, pass: 0, rowsStarted: false }));

vi.mock("./next-pass.js", () => {
  let last = Promise.resolve();
  return {
    nextPass: () => (last = last.then(() => new Promise<void>((resolve) => setImmediate(() => { state.pass++; resolve(); })))),
  };
});

vi.mock("./split.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./split.js")>();
  return {
    ...actual,
    splitHistory: async (...args: Parameters<typeof actual.splitHistory>) => {
      const result = await actual.splitHistory(...args);
      if (++state.splits === 3) state.pass = 0;
      return result;
    },
  };
});

import { running, scripted, splitByQuestion } from "./run-test-support.js";
import { SkillSuggestionStore } from "./store.js";

describe("split storage scheduling", () => {
  it("stores three ready splits in three event-loop passes", async () => {
    let ready = 0;
    let release!: () => void;
    const allReady = new Promise<void>((resolve) => { release = resolve; });
    const model = scripted({
      split: async ({ prompt }) => {
        if (++ready === 3) release();
        await allReady;
        const answer = JSON.parse(splitByQuestion(prompt)) as { tasks: { status: string }[] };
        answer.tasks.forEach((task) => { task.status = "ongoing"; });
        return JSON.stringify(answer);
      },
    });
    const h = running(model);
    await h.turns([["first session", 10]], "ag1");
    await h.turns([["second session", 10]], "ag2");
    await h.turns([["third session", 10]], "ag3");
    const writes: number[] = [];
    const originalTasks = SkillSuggestionStore.prototype.tasks;
    const original = SkillSuggestionStore.prototype.storeSplits;
    SkillSuggestionStore.prototype.tasks = function (...args: Parameters<typeof originalTasks>) {
      if (state.splits === 3 && !state.rowsStarted) {
        state.rowsStarted = true;
        state.pass = 0;
      }
      return originalTasks.apply(this, args);
    };
    SkillSuggestionStore.prototype.storeSplits = function (...args: Parameters<typeof original>) {
      writes.push(state.pass);
      return original.apply(this, args);
    };
    try {
      await h.due();
      expect(writes).toEqual([0, 1, 2]);
    } finally {
      SkillSuggestionStore.prototype.storeSplits = original;
      SkillSuggestionStore.prototype.tasks = originalTasks;
    }
  });
});
