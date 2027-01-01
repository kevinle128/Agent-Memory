import { describe, expect, it, vi } from "vitest";

const lineReads = vi.hoisted(() => ({ current: undefined as {
  collect: boolean;
  total: number;
  entriesCalls: number;
  scans: number;
  scanCalls: number;
} | undefined }));

vi.mock("./split.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./split.js")>();
  return {
    ...actual,
    historyLinesAsync: async (...args: Parameters<typeof actual.historyLinesAsync>) => {
      const lines = await actual.historyLinesAsync(...args);
      const count = lineReads.current;
      if (!count) return lines;
      return new Proxy(lines, {
        get(target, property, receiver) {
          if (count.collect && property === "entries") count.entriesCalls++;
          if (count.collect && (property === "map" || property === "filter")) {
            count.scans += target.length;
            count.scanCalls++;
          }
          if (count.collect && typeof property === "string" && /^\d+$/.test(property)) count.total++;
          return Reflect.get(target, property, receiver);
        },
      });
    },
    splitHistory: async (...args: Parameters<typeof actual.splitHistory>) => {
      const result = await actual.splitHistory(...args);
      if (lineReads.current) lineReads.current.collect = true;
      return result;
    },
  };
});

import { running, scripted, splitByQuestion, type SplitTaskReply } from "./run-test-support.js";

const questions = Array.from({ length: 8 }, (_, i) => [`task ${i}`, 1] as [string, number]);

function modelFor(taskCount: number) {
  return scripted({
    split: ({ prompt }) => {
      const answer = JSON.parse(splitByQuestion(prompt)) as { tasks: SplitTaskReply[] };
      answer.tasks.forEach((task) => { task.status = "done"; });
      const starts = answer.tasks.map((task) => task.segments[0]!.split("-", 1)[0]!);
      const ends = answer.tasks.map((task) => task.segments[0]!.split("-").at(-1)!);
      const groups = taskCount === 2 ? [[0, 3], [4, 7]] : Array.from({ length: taskCount }, (_, i) => [i, i]);
      answer.tasks = groups.map(([first, last], i) => ({
        ...answer.tasks[first]!, label: `task ${i}`, segments: [`${starts[first]}-${ends[last]}`], continues: "",
      }));
      return JSON.stringify(answer);
    },
  });
}

async function readsFor(taskCount: number) {
  const count = { collect: false, total: 0, entriesCalls: 0, scans: 0, scanCalls: 0 };
  lineReads.current = count;
  const h = running(modelFor(taskCount));
  await h.turns(questions);
  await h.due();
  h.store.connection().prepare("UPDATE skill_suggestion_tasks SET item_ranges = ? WHERE session_id = ?")
    .run(JSON.stringify([["missing/item", "missing/item"]]), "sess-ag1");
  await h.due();
  expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  return { ...count };
}

describe("lookup tables", () => {
  it("keeps indexed line reads within a fixed bound for two and eight tasks", async () => {
    const twoTasks = await readsFor(2);
    const eightTasks = await readsFor(8);

    expect(eightTasks.total).toBeLessThanOrEqual(twoTasks.total + 32);
    expect(eightTasks.scanCalls).toBeLessThanOrEqual(twoTasks.scanCalls + 2);
    expect(eightTasks.entriesCalls).toBeLessThanOrEqual(twoTasks.entriesCalls + 2);
  });
});
