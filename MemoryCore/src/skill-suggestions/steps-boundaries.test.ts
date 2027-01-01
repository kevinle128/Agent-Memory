import { describe, expect, it } from "vitest";
import { oldSkillLoadsOfSession } from "../device-capture/test-support.js";
import { DeviceCaptureStore } from "../device-capture/store.js";
import { bodyText, judged, oneTask, skillCall } from "../skill-judge/test-support.js";
import { running, scripted, splitByQuestion } from "./run-test-support.js";
import { T0 } from "./test-support.js";
import { SkillSuggestionStore, type TurnRead } from "./store.js";

const calls = () => Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, name: "Bash", input: { command: "ls" } }));

type ExpectedUse = { turnId: string; skill: string; task: string };

const useValues = (h: ReturnType<typeof judged>): ExpectedUse[] => h.uses().filter((row) => row.replaced_at == null).map((row) => {
  const load = h.store.connection().prepare("SELECT skill_name FROM device_capture_skill_loads WHERE device_id = ? AND stream_id = ? AND turn_id = ? AND item_key = ?").get(row.device_id, row.stream_id, row.turn_id, row.item_key) as { skill_name: string };
  const task = h.store.connection().prepare("SELECT label FROM skill_suggestion_tasks WHERE task_id = ?").get(row.task_id) as { label: string };
  return { turnId: String(row.turn_id), skill: load.skill_name.slice(load.skill_name.indexOf(":") + 1), task: task.label };
});

async function sameUsesAsEarlierRead(expected: ExpectedUse[], scenario: (h: ReturnType<typeof judged>, oldRead: boolean) => Promise<void>) {
  const run = async (oldRead: boolean) => {
    const h = judged();
    if (oldRead) {
      h.store.skillLoadsOfSession = ((userId, teamId, sessionId) => oldSkillLoadsOfSession(h.store, userId, teamId, sessionId)) as typeof h.store.skillLoadsOfSession;
    }
    await scenario(h, oldRead);
    await h.due();
    const values = useValues(h);
    expect(values).toEqual(expected);
    return values;
  };
  expect(await run(false)).toEqual(await run(true));
}

describe("split storage boundaries", () => {
  it("keeps a no-call load before the part and span in the same task as the earlier read", async () => {
    await sameUsesAsEarlierRead([{ turnId: `sess-ag1:${T0}:00000001`, skill: "notes", task: "/notes" }], async (h, earlierRead) => {
      const first = await h.turn("/notes", calls(), { slash: bodyText("notes"), endedAt: T0 + 100, deviceTurnId: true });
      const later = await h.turn("continue the notes", calls(), { endedAt: T0 + 200, deviceTurnId: true });
      if (!earlierRead) expect(h.store.skillLoadsOfSession("user-a", "team-1", "sess-ag1", [{ deviceId: "dev-a", streamId: "s1", turnId: later }]).map((load) => load.turn.turnId)).toContain(first);
    });
  });

  it("keeps the use of a rowed load in a turn that no longer counts", async () => {
    await sameUsesAsEarlierRead([{ turnId: `sess-ag1:${T0}:00000001`, skill: "notes", task: "write the notes" }], async (h) => {
      const seen: string[] = [];
      const read = h.store.skillLoadsOfSession.bind(h.store);
      h.store.skillLoadsOfSession = ((...args) => { seen.push(...args[3].map((turn) => turn.turnId)); return read(...args); }) as typeof h.store.skillLoadsOfSession;
      await h.turn("write the notes", [skillCall("c1", "notes"), ...calls()], { endedAt: T0 + 100, deviceTurnId: true });
      await h.due();
      h.team.wasOn = (time) => time < T0 + 1000 || time >= T0 + 2000;
      h.store.connection().prepare("UPDATE skill_suggestion_tasks SET status = 'ongoing' WHERE label = 'write the notes'").run();
      h.split.answer = (body) => {
        const ids = [...body.matchAll(/^\[(t\d+)\]/gm)].map((m) => m[1]!);
        const known = /^\[(k\d+)\] open: write the notes /m.exec(body)?.[1] ?? "k1";
        return JSON.stringify({ tasks: [{ label: "write the notes", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: "Diagnose a failing build: read the logs, find the root cause, patch the code and verify; most effort: tracing the cause across two modules", continues: known }] });
      };
      await h.turn("work again", calls(), { at: T0 + 2000, endedAt: T0 + 2100, deviceTurnId: true });
      h.clock.now += 1;
      await h.due();
      expect(seen).toContain(`sess-ag1:${T0}:00000001`);
    });
  });

  it("keeps a use when its turn copy moves during the split", async () => {
    const run = async (oldRead: boolean) => {
      const first = judged();
      const movedTurnId = await first.turn("/notes", [], { slash: bodyText("notes"), endedAt: T0 + 100, deviceTurnId: true });
      const otherTurnId = await first.turn("/pages", [], { slash: bodyText("pages"), endedAt: T0 + 200, deviceTurnId: true });
      const dir = first.dir;
      first.store.close();
      const history = new DeviceCaptureStore(first.file, { sessionsFile: false });
      history.init();
      const historyTurn = history.turnsOf("user-a", 1, 0, { turnId: movedTurnId })[0]!;
      await history.prepareMoves([historyTurn]);
      history.setL0(historyTurn, []);
      history.setTaskAndTeam(history.turnOfKey(historyTurn)!, null, "team-1");
      const historyOtherTurn = history.turnsOf("user-a", 1, 0, { turnId: otherTurnId })[0]!;
      await history.prepareMoves([historyOtherTurn]);
      history.setL0(historyOtherTurn, []);
      history.close();
      const h = judged({ setup: { dir, sessionsFile: true } });
      h.store.connection().prepare("DELETE FROM main.device_capture_turns WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run("dev-a", "s1", otherTurnId);
      h.store.onTurnsChanged?.([{ userId: "user-a", sessionId: "sess-ag1", agentKey: "ag1", endedAt: T0 + 200 }]);
      if (oldRead) h.store.skillLoadsOfSession = ((userId, teamId, sessionId) => oldSkillLoadsOfSession(h.store, userId, teamId, sessionId)) as typeof h.store.skillLoadsOfSession;
      const trace: string[] = [];
      const readTurns = h.store.sessionTurns.bind(h.store);
      h.store.sessionTurns = async (...args) => { trace.push("itemsBetween"); return readTurns(...args); };
      const readLoads = h.store.skillLoadsOfSession.bind(h.store);
      h.store.skillLoadsOfSession = ((...args) => { trace.push("loads"); return readLoads(...args); }) as typeof h.store.skillLoadsOfSession;
      const turn = h.store.turnsOf("user-a", 1, 0, { turnId: movedTurnId })[0]!;
      let teamCalls = 0;
      h.p.team = async () => {
        teamCalls += 1;
        trace.push(`team-${teamCalls}`);
        if (teamCalls === 4) {
          trace.push("change");
          await h.store.prepareMoves([turn]);
          h.store.setL0(turn, []);
          h.store.setTaskAndTeam(h.store.turnOfKey(turn)!, null, "team-1");
        }
        return { on: true, wasOn: () => true };
      };
      await h.due();
      expect(h.store.skillLoadsOfSession("user-a", "team-1", "sess-ag1", [
        { deviceId: "dev-a", streamId: "s1", turnId: movedTurnId },
        { deviceId: "dev-a", streamId: "s1", turnId: otherTurnId },
      ])).toHaveLength(2);
      const values = useValues(h);
      expect(values).toEqual([
        { turnId: movedTurnId, skill: "notes", task: "/notes" },
        { turnId: otherTurnId, skill: "pages", task: "/pages" },
      ]);
      const changeAt = trace.indexOf("change");
      expect(changeAt).toBeGreaterThan(trace.indexOf("itemsBetween"));
      expect(changeAt).toBeLessThan(trace.lastIndexOf("loads"));
      return values;
    };
    expect(await run(false)).toEqual(await run(true));
  });

  it("keeps a stream-A span load when the later part reads stream B", async () => {
    const turnId = `sess-ag1:${T0}:00000001`;
    await sameUsesAsEarlierRead([{ turnId, skill: "notes", task: "/notes" }], async (h) => {
      let done = false;
      h.use(scripted({ split: (p) => splitByQuestion(p.prompt, { label: "/notes", status: done ? "done" : "ongoing", ...(done ? { continues: "k1" } : {}) }) }));
      await h.turn("/notes", calls(), { slash: bodyText("notes"), endedAt: T0 + 100, stream: "a", deviceTurnId: true });
      await h.due();
      done = true;
      h.store.connection().prepare("UPDATE device_capture_skill_loads SET loaded_at = ? WHERE turn_id = ?").run(T0 + 2.5 * 60 * 60_000, turnId);
      await h.turn("continue the notes", calls(), { at: T0 + 2 * 60 * 60_000, endedAt: T0 + 3 * 60 * 60_000, stream: "b", deviceTurnId: true });
      h.clock.now += 1;
      await h.due();
    });
  });

  it("keeps a slash load across a stream id with a slash", async () => {
    await sameUsesAsEarlierRead([{ turnId: "t-1", skill: "notes", task: "/notes" }], async (h) => {
      let done = false;
      h.use(scripted({ split: (p) => splitByQuestion(p.prompt, { label: "/notes", status: done ? "done" : "ongoing", ...(done ? { continues: "k1" } : {}) }) }));
      await h.turn("/notes", calls(), { slash: bodyText("notes"), endedAt: T0 + 100, stream: "s/1" });
      await h.due();
      done = true;
      await h.turn("finish the notes", calls(), { endedAt: T0 + 200, stream: "s/1" });
      h.clock.now += 1;
      await h.due();
    });
  });

  it("keeps a rowed stream-A load when the later part reads stream B", async () => {
    const turnId = `sess-ag1:${T0}:00000001`;
    await sameUsesAsEarlierRead([
      { turnId: `sess-ag1:${T0 + 2 * 60 * 60_000}:00000004`, skill: "pages", task: "later work" },
      { turnId, skill: "notes", task: "later work" },
    ], async (h) => {
      await h.turn("/notes", [], { slash: bodyText("notes"), endedAt: T0 + 100, stream: "a", deviceTurnId: true });
      await h.due();
      h.team.wasOn = (time) => time >= T0 + 1000;
      h.store.connection().prepare("UPDATE device_capture_skill_loads SET loaded_at = ? WHERE turn_id = ?").run(T0 + 2.5 * 60 * 60_000, turnId);
      await h.turn("later work", [skillCall("c2", "pages")], { at: T0 + 2 * 60 * 60_000, endedAt: T0 + 3 * 60 * 60_000, stream: "b", deviceTurnId: true });
      h.clock.now += 1;
      await h.due();
    });
  });

  it("keeps a slash load that arrives between the item and load reads", async () => {
    const turnId = `sess-ag1:${T0 + 300}:00000022`;
    await sameUsesAsEarlierRead([{ turnId, skill: "notes", task: "all" }], async (h) => {
      h.split.answer = oneTask;
      let teamCalls = 0;
      const trace: string[] = [];
      const readTurns = h.store.sessionTurns.bind(h.store);
      h.store.sessionTurns = async (...args) => { trace.push("itemsBetween"); return readTurns(...args); };
      const readLoads = h.store.skillLoadsOfSession.bind(h.store);
      h.store.skillLoadsOfSession = ((...args) => { trace.push("loads"); return readLoads(...args); }) as typeof h.store.skillLoadsOfSession;
      h.p.team = async () => {
        teamCalls += 1;
        trace.push(`team-${teamCalls}`);
        if (teamCalls === 8) {
          trace.push("change");
          await h.turn("late slash", [], { slash: bodyText("notes"), at: T0 + 300, endedAt: T0 + 400, deviceTurnId: true });
        }
        return { on: true, wasOn: () => true };
      };
      await h.turn("work", calls(), { at: T0, endedAt: T0 + 1000, deviceTurnId: true });
      await h.due();
      const changeAt = trace.indexOf("change");
      expect(changeAt).toBeGreaterThan(trace.indexOf("itemsBetween"));
      expect(changeAt).toBeLessThan(trace.lastIndexOf("loads"));
    });
  });

  it("keeps a slash use from the open stream-B task in the done stream-A part", async () => {
    const slashTurnId = `sess-ag1:${T0 + 300}:00000001`;
    const run = async (oldRead: boolean) => {
      const h = judged();
      if (oldRead) h.store.skillLoadsOfSession = ((userId, teamId, sessionId) => oldSkillLoadsOfSession(h.store, userId, teamId, sessionId)) as typeof h.store.skillLoadsOfSession;
      let splitCount = 0;
      h.use(scripted({ split: (p) => {
        splitCount += 1;
        const answer = JSON.parse(splitByQuestion(p.prompt)) as { tasks: { label: string; status: string; segments: string[]; parent_task: string; pattern: string; work_kind: string; continues?: string }[] };
        answer.tasks[0]!.label = "work";
        if (splitCount === 1) answer.tasks[0]!.status = "ongoing";
        else {
          answer.tasks[0]!.status = "done";
          answer.tasks[0]!.continues = /^\[(k\d+)\] open: work /m.exec(p.prompt)?.[1] ?? "";
        }
        return JSON.stringify(answer);
      } }));
      await h.turn("/notes", calls(), { slash: bodyText("notes"), at: T0 + 300, endedAt: T0 + 400, stream: "b", deviceTurnId: true });
      let slashRead!: TurnRead;
      const firstSteps = h.h.handler;
      h.h.handler = async (session) => {
        slashRead = session.teams[0]!.read.find((turn) => turn.streamId === "b")!;
        await firstSteps(session);
      };
      await h.due();
      expect(h.tasks()[0]?.status).toBe("ongoing");
      const steps = h.h.handler;
      h.h.handler = async (session) => {
        const team = session.teams[0]!;
        const items = team.items.filter((item) => item.key.includes("/a/"));
        await steps({ ...session, itemsBetween: async () => items, teams: [{ ...team, items, read: [slashRead] }] });
      };
      await h.turn("work", calls(), { at: T0, endedAt: T0 + 1000, stream: "a", deviceTurnId: true });
      await h.due();
      const values = useValues(h);
      expect(values).toEqual([{ turnId: slashTurnId, skill: "notes", task: "work" }]);
      return values;
    };
    expect(await run(false)).toEqual(await run(true));
  });

  it("passes each span turn once when its id contains a slash", async () => {
    const h = running();
    await h.turns([["one session", 10]]);
    const db = h.store.connection();
    db.prepare("UPDATE device_capture_turns SET turn_id = ? WHERE turn_id = ?").run("turn/with/slash", "t-1");
    db.prepare("UPDATE device_capture_items SET turn_id = ? WHERE turn_id = ?").run("turn/with/slash", "t-1");
    h.store.enableSkillLoads(0);
    const seen: { deviceId: string; streamId: string; turnId: string }[][] = [];
    const original = h.store.skillLoadsOfSession.bind(h.store);
    h.store.skillLoadsOfSession = ((userId, teamId, sessionId, turns) => {
      seen.push([...turns]);
      return original(userId, teamId, sessionId, turns);
    }) as typeof h.store.skillLoadsOfSession;
    await h.due();
    expect(seen).toEqual([[{ deviceId: "dev-a", streamId: "s1", turnId: "turn/with/slash" }]]);
  });

  it("does not run a queued microtask before split storage", async () => {
    const h = running();
    await h.turns([["one session", 10]]);
    const queued: boolean[] = [];
    const originalLoads = h.store.skillLoadsOfSession.bind(h.store);
    const originalSplits = SkillSuggestionStore.prototype.storeSplits;
    h.store.skillLoadsOfSession = ((...args) => {
      queueMicrotask(() => queued.push(true));
      return originalLoads(...args);
    }) as typeof h.store.skillLoadsOfSession;
    SkillSuggestionStore.prototype.storeSplits = function (...args) {
      queued.push(false);
      return originalSplits.apply(this, args);
    };
    try {
      await h.due();
      expect(queued).toEqual([false, true]);
    } finally {
      SkillSuggestionStore.prototype.storeSplits = originalSplits;
    }
  });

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
