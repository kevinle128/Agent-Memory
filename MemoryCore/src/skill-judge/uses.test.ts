/** The uses that a stored split gives: one skill in one task, one row that waits for its judgement. */
import { describe, expect, it, vi } from "vitest";
import { splitByQuestion } from "../skill-suggestions/run-test-support.js";
import { T0 } from "../skill-suggestions/test-support.js";
import { sessionTurnsOfTeam } from "../device-capture/test-support.js";
import { bodyText, edit, judged, oneTask, read, skillCall } from "./test-support.js";

describe("the uses of a stored split", () => {
  it("gives one row for two loads of one skill in one task, at the first load", async () => {
    const h = judged();
    await h.turn("write the notes", [read("c1", "notes"), read("c2", "notes")]);
    await h.due();
    expect(h.uses()).toEqual([
      expect.objectContaining({ team_id: "team-1", user_id: "user-a", session_id: "sess-ag1", item_key: await h.loadKey("c1"), task_id: h.taskOf("write the notes"), status: "waiting", tries: 0, replaced_at: null }),
    ]);
  });

  it("gives a row for each task that used the skill, also for a task too small for the search", async () => {
    const h = judged();
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.turn("explain the release", [read("c2", "notes")]);
    await h.due();
    expect(h.uses().map((r) => [r.item_key, r.task_id])).toEqual([
      [await h.loadKey("c1"), h.taskOf("write the notes")],
      [await h.loadKey("c2"), h.taskOf("explain the release")],
    ]);
  });

  it("gives no row for an edited skill or a name that is a variable, and one for a partial read", async () => {
    const h = judged();
    await h.turn("work", [read("c1", "mail"), edit("c2", "mail"), read("c3", "pages", { limit: 5 }), read("c4", "$name"), read("c5", "50%")]);
    await h.due();
    expect(h.uses().map((r) => r.item_key)).toEqual([await h.loadKey("c3")]);
  });

  it("takes no load from a time when the team was off, and the first load after it", async () => {
    const h = judged();
    h.team.wasOn = (time) => time < T0 + 200 || time >= T0 + 800;
    await h.turn("start", [], { endedAt: T0 + 100 });
    await h.turn("write the notes", [read("c1", "notes"), read("c2", "pages")], { endedAt: T0 + 500 });
    await h.turn("write more", [read("c3", "notes")], { at: T0 + 1000, endedAt: T0 + 1100 });
    h.split.answer = oneTask;
    await h.due();
    expect(h.uses().map((r) => r.item_key)).toEqual([await h.loadKey("c3")]);
  });

  it("puts a Skill call and a slash command each into the task that holds it", async () => {
    const h = judged();
    await h.turn("first question", [skillCall("c1", "notes")]);
    await h.turn("second question", [], { slash: bodyText("pages") });
    await h.due();
    const slash = h.store.skillLoadsOfSession("user-a", "team-1", "sess-ag1", await sessionTurnsOfTeam(h.store, "user-a", "team-1", "sess-ag1")).find((l) => l.load.name === "pages")!.load;
    expect(h.uses().map((r) => [r.item_key, r.task_id])).toEqual([
      [await h.loadKey("c1"), h.taskOf("first question")],
      [slash.itemKey, h.taskOf("second question")],
    ]);
  });

  it("gives rows to the team that is on only, in a session of two teams", async () => {
    const h = judged();
    await h.turn("work for one", [read("c1", "notes")]);
    await h.turn("work for two", [read("c2", "notes")], { task: "team-2/1" });
    await h.due();
    expect(h.tasks("team-2")).toEqual([]);
    expect(h.uses().map((r) => r.team_id)).toEqual(["team-1"]);
  });

  it("gives no row to a team that is off, also when it goes off while its session is split", async () => {
    const h = judged();
    h.split.answer = (body) => {
      h.team.on = false;
      return splitByQuestion(body);
    };
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    expect(h.tasks()).toEqual([]);
    expect(h.uses()).toEqual([]);
  });

  it("stores the tasks and their rows together or not at all", async () => {
    const h = judged();
    const db = h.store.connection();
    db.exec("CREATE TRIGGER no_use BEFORE INSERT ON skill_use_judgements BEGIN SELECT RAISE(ABORT, 'no'); END");
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    expect(h.tasks()).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", covered_turn_end: null });
    db.exec("DROP TRIGGER no_use");
    await h.due();
    expect(h.tasks()).toHaveLength(1);
    expect(h.live()).toHaveLength(1);
  });

  const broken = () => {
    throw new Error("a read that fails");
  };
  it.each([
    // A switch that cannot be read costs no try.
    ["the switch of the team", 0, (h: ReturnType<typeof judged>) => {
      h.split.answer = (body) => (vi.spyOn(h.team.ids, "has").mockImplementationOnce(broken), splitByQuestion(body));
    }],
    ["the loads of the session", 1, (h: ReturnType<typeof judged>) => void vi.spyOn(h.store, "skillLoadsOfSession").mockImplementationOnce(broken)],
  ])("stores the tasks and rows in the next run when the read of %s fails after a paid split, and pays no second split", async (_name, tries, breakOnce) => {
    const h = judged();
    await h.turn("write the notes", [read("c1", "notes")]);
    breakOnce(h);
    await h.due();
    expect(h.tasks()).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries });
    expect(h.model.of("split")).toHaveLength(1);
    await h.due();
    expect(h.tasks()).toHaveLength(1);
    expect(h.live()).toHaveLength(1);
    expect(h.model.of("split")).toHaveLength(1);
  });

  it("makes no table when the history file may get none, and still stores the tasks", async () => {
    const h = judged({ setup: { sessionsFile: false } });
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    expect(h.tasks()).toHaveLength(1);
    expect(h.store.connection().prepare("SELECT name FROM sqlite_master WHERE name = 'skill_use_judgements'").all()).toEqual([]);
  });
});

/** A split that goes on with the first known task. */
const goOn = (body: string) => splitByQuestion(body, { continues: "k1" });
/** The capture holds the load of this call no more. */
function noLoad(h: ReturnType<typeof judged>, callId: string) {
  const loads = h.store.skillLoadsOfSession.bind(h.store);
  vi.spyOn(h.store, "skillLoadsOfSession").mockImplementation((...args) => loads(...args).filter((l) => l.load.callId !== callId));
}

describe("a new split of a session that has rows", () => {
  const twoUses = async () => {
    const h = judged();
    await h.turn("write the notes", [read("c1", "notes"), read("c2", "pages")]);
    await h.due();
    h.answer(h.uses()[0]!.id);
    return { h, before: h.uses() };
  };

  it("keeps the id and the rows of a task that did not change", async () => {
    const { h, before } = await twoUses();
    await h.turn("fix the build");
    await h.due();
    expect(h.taskOf("write the notes")).toBe(before[0]!.task_id);
    expect(h.uses()).toEqual(before);
  });

  it("replaces the row of a task that went on, keeps the old answer and waits again", async () => {
    const h = judged();
    h.split.answer = oneTask;
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    h.answer(h.uses()[0]!.id);
    await h.turn("and more");
    await h.due();
    const [old, now] = h.uses();
    expect(old).toMatchObject({ status: "judged", goal: "yes", follow: "full", task_id: null, replaced_at: expect.any(Number) });
    expect(now).toMatchObject({ status: "waiting", goal: null, item_key: await h.loadKey("c1"), task_id: h.taskOf("all"), replaced_at: null });
    expect(now!.digest).not.toBe(old!.digest);
  });

  it("keeps the rows when a turn of the task is rebuilt with the same items", async () => {
    const { h, before } = await twoUses();
    h.store.connection().exec("UPDATE device_capture_turns SET rev = rev + 1 WHERE turn_id = 't-1'");
    await h.turn("fix the build");
    await h.due();
    expect(h.uses()).toEqual(before);
  });

  it("replaces the rows of a use that is gone, when the person goes on with its task", async () => {
    const { h, before } = await twoUses();
    noLoad(h, "c2");
    h.split.answer = goOn;
    await h.turn("no, write them shorter");
    await h.due();
    expect(h.live().map((r) => [r.item_key, r.task_id, r.status])).toEqual([[before[0]!.item_key, h.taskOf("write the notes"), "waiting"]]);
    expect(h.astray()).toEqual([]);
  });

  it("keeps the answer over off and on, and gives a load from the off time no row", async () => {
    const h = judged();
    h.team.wasOn = (time) => time < T0 + 1000 || time >= T0 + 2000;
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    h.answer(h.uses()[0]!.id);
    h.team.on = false;
    await h.turn("work while off", [read("c2", "pages")], { at: T0 + 1000, endedAt: T0 + 1100 });
    await h.due();
    h.team.on = true;
    await h.turn("work again", [read("c3", "mail")], { at: T0 + 2000, endedAt: T0 + 2100 });
    await h.due();
    expect(h.live().map((r) => [r.item_key, r.status])).toEqual([[await h.loadKey("c1"), "judged"], [await h.loadKey("c3"), "waiting"]]);
  });
});

describe("a run while the team is off", () => {
  const offWithRows = async (first: (body: string) => string = splitByQuestion) => {
    const h = judged();
    h.split.answer = first;
    await h.turn("write the notes", [read("c1", "notes"), read("c2", "pages")]);
    await h.due();
    h.answer(h.uses()[0]!.id);
    h.team.on = false;
    return { h, before: h.uses() };
  };

  it("keeps the rows of a task, and adds no row for a new load", async () => {
    const { h, before } = await offWithRows();
    await h.turn("fix the build", [read("c3", "mail")]);
    await h.due();
    expect(h.uses()).toEqual(before.map((r) => ({ ...r, task_id: h.taskOf("write the notes") })));
    expect(h.astray()).toEqual([]);
  });

  it("keeps a task that went on, and judges it as it is once back on", async () => {
    const { h, before } = await offWithRows(oneTask);
    await h.turn("and more");
    await h.due();
    expect(h.uses()).toEqual(before.map((r) => ({ ...r, task_id: h.taskOf("all") })));
    expect(h.astray()).toEqual([]);
    // Back on: the content is not the one of the rows, so both wait for a judgement of the task as it is now.
    h.team.on = true;
    await h.turn("and the last");
    await h.due();
    expect(h.live().map((r) => [r.status, r.goal])).toEqual([["waiting", null], ["waiting", null]]);
    expect(h.uses()).toHaveLength(4);
  });

  it("replaces the rows of a use that is gone only once the team is on again", async () => {
    const { h, before } = await offWithRows();
    noLoad(h, "c2");
    h.split.answer = goOn;
    await h.turn("no, write them shorter");
    await h.due();
    expect(h.uses()).toEqual(before);
    h.team.on = true;
    await h.due();
    expect(h.live().map((r) => r.item_key)).toEqual([before[0]!.item_key]);
    expect(h.astray()).toEqual([]);
  });
});

describe("a skill load of a turn that no split read yet", () => {
  it("is no use of an earlier task", async () => {
    const h = judged();
    let late = false;
    // The turn arrives while the split call runs: it is not in the part of this run.
    h.split.answer = async (body) => {
      if (!late) {
        late = true;
        await h.turn("run it", [], { slash: bodyText("pages") });
      }
      return splitByQuestion(body);
    };
    await h.turn("write the notes");
    await h.due();
    expect(h.uses()).toEqual([]);

    await h.due();

    expect(h.live()).toEqual([expect.objectContaining({ turn_id: expect.not.stringMatching(/^t-1$/) })]);
  });
});
