import { describe, expect, it, vi } from "vitest";
import { createGroupTable, GroupStore } from "./group-store.js";
import { createImproveTable, ImproveStore } from "./improve-store.js";
import { judged, judgement, judging, read, reply, RUNTIME, skillCall } from "./test-support.js";
import { JudgeStore } from "./store.js";
import { SkillJudgeWorker, type WorkerQueue } from "./worker.js";

type Step = "judge" | "group" | "author";
const STEPS: readonly Step[] = ["judge", "group", "author"];

async function twoRows(step: Step) {
  const h = judged();
  const db = () => h.store.connection();
  await h.turn("write the notes", [read("c1", "notes"), read("c2", "pages")]);
  await h.due();
  if (step !== "judge") {
    createGroupTable(db());
    createImproveTable(db());
    db().prepare("UPDATE skill_use_judgements SET status = 'judged', problem_text = 'x', problem_step = '{}', judged_at = ?").run(h.clock.now);
  }
  if (step === "author") db().prepare("INSERT INTO skill_problem_links (judgement_id, group_id, status, next_at, at) SELECT id, id, 'grouped', 0, ? FROM skill_use_judgements").run(h.clock.now);
  const queue = (step === "judge" ? new JudgeStore(db()) : step === "group" ? new GroupStore(db()) : new ImproveStore(db())) as unknown as WorkerQueue<{ id: number }>;
  const end = {
    judge: "UPDATE skill_use_judgements SET status = 'judged' WHERE id = ?",
    group: "UPDATE skill_problem_links SET status = 'grouped' WHERE judgement_id = ?",
    author: "UPDATE skill_improvements SET status = 'done' WHERE judgement_id = ?",
  }[step];
  const given: number[] = [];
  const logs: string[] = [];
  const first = { work: () => {} };
  const worker = new SkillJudgeWorker<{ id: number }>({
    capture: h.store,
    queue,
    stop: step,
    team: async (teamId, userId) => ({ on: h.team.on && h.team.ids.has(teamId) && !h.team.out.has(userId), wasOn: h.team.wasOn }),
    models: async () => ({}),
    runtime: async () => RUNTIME,
    judge: async (row) => {
      given.push(row.id);
      db().prepare(end).run(row.id);
      if (given.length === 1) setImmediate(() => first.work());
    },
    now: () => h.clock.now,
    log: { warn: (m) => logs.push(m) },
  });
  const ids = () => (db().prepare("SELECT id FROM skill_use_judgements ORDER BY id").all() as { id: number }[]).map((r) => r.id);
  return { ...h, db, queue, worker, given, logs, first, ids };
}

describe("the pause of the worker before each row", () => {
  it.each(STEPS)("runs the work that the first row of the %s step put into the event loop before the second one", async (step) => {
    const h = await twoRows(step);
    const seen: number[] = [];
    h.first.work = () => void seen.push(h.given.length);
    await h.worker.runDue();
    expect(seen).toEqual([1]);
    expect(h.given).toHaveLength(2);
  });

  it.each(STEPS)("does not give the %s step a row whose use is replaced meanwhile", async (step) => {
    const h = await twoRows(step);
    h.first.work = () => void h.db().prepare("UPDATE skill_use_judgements SET replaced_at = 1 WHERE id = ?").run(h.ids()[1]!);
    await h.worker.runDue();
    expect(h.given).toEqual([h.ids()[0]]);
  });

  it.each(STEPS)("does not give the %s step a row of a team that is switched off meanwhile", async (step) => {
    const h = await twoRows(step);
    h.first.work = () => void (h.team.on = false);
    await h.worker.runDue();
    expect(h.given).toHaveLength(1);
  });

  it("does not judge a use whose task is reopened meanwhile", async () => {
    const h = await twoRows("judge");
    h.first.work = () => void h.db().prepare("UPDATE skill_suggestion_tasks SET status = 'ongoing'").run();
    await h.worker.runDue();
    expect(h.given).toHaveLength(1);
  });

  it.each(STEPS)("takes no further row of the %s step and reads no queue once it is stopped meanwhile", async (step) => {
    const h = await twoRows(step);
    const reads = vi.spyOn(h.queue, "dueMembers");
    h.first.work = () => {
      reads.mockClear();
      h.worker.stop();
    };
    await h.worker.runDue();
    expect(h.given).toHaveLength(1);
    expect(reads).not.toHaveBeenCalled();
    expect(h.logs).toEqual([]);
  });

  it("makes no call of the judge for a use whose session is deleted meanwhile", async () => {
    const h = judging();
    await h.turn("write the notes", [skillCall("c1", "notes")]);
    const second = await h.turn("another job", [skillCall("c2", "notes")]);
    await h.due();
    const turns = h.store.turnsOf("user-a", 1, 0, { turnId: second });
    h.source.answering = (r) => {
      setImmediate(() => turns.forEach((turn) => h.store.deleteTurn(turn)));
      return reply(r, r.test ? "OK" : judgement());
    };
    await h.pass();
    expect(h.source.asked()).toHaveLength(1);
  });

  it("starts no second pass while one pauses", async () => {
    const h = await twoRows("judge");
    let atReturn = 0;
    h.first.work = () => void h.worker.runDue().then(() => (atReturn = h.given.length));
    await h.worker.runDue();
    expect(atReturn).toBe(1);
    expect(h.given).toEqual(h.ids());
  });
});
