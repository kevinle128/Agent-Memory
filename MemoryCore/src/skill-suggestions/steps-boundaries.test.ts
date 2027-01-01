import { describe, expect, it } from "vitest";
import { running } from "./run-test-support.js";
import { SkillSuggestionStore } from "./store.js";

describe("split storage boundaries", () => {
  it("stores rows without yielding between the row read and split write", async () => {
    const h = running();
    await h.turns([["one session", 10]]);
    const writes: boolean[] = [];
    let latest = { otherWork: false };
    const originalTasks = SkillSuggestionStore.prototype.tasks;
    const originalSplits = SkillSuggestionStore.prototype.storeSplits;
    SkillSuggestionStore.prototype.tasks = function (...args: Parameters<typeof originalTasks>) {
      const read = (latest = { otherWork: false });
      setImmediate(() => { read.otherWork = true; });
      return originalTasks.apply(this, args);
    };
    SkillSuggestionStore.prototype.storeSplits = function (...args: Parameters<typeof originalSplits>) {
      writes.push(latest.otherWork);
      return originalSplits.apply(this, args);
    };
    try {
      await h.due();
      expect(writes).toEqual([false]);
    } finally {
      SkillSuggestionStore.prototype.tasks = originalTasks;
      SkillSuggestionStore.prototype.storeSplits = originalSplits;
    }
  });

  it("does not store a split when the session stops during the wait", async () => {
    const h = running();
    await h.turns([["one session", 10]]);
    const team = h.p.team;
    h.p.team = async (...args) => {
      const result = await team(...args);
      if (h.model.of("split").length) h.worker.stop();
      return result;
    };
    await h.due();
    expect(h.tasks()).toEqual([]);
  });
});
