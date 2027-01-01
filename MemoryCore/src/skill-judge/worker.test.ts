/** Which waiting use the judge takes: of a team that is on, while each of the five models it needs is there. */
import { describe, expect, it } from "vitest";
import { OTHER_USER } from "../skill-suggestions/test-support.js";
import { RUNTIME, bodyText, judged, judging, read, skillCall } from "./test-support.js";
import type { UseRow } from "./store.js";
import { SkillJudgeWorker, startSkillJudge, type SkillJudgeOptions } from "./worker.js";

const MODELS = ["model", "pair", "embedding", "judge", "group"] as const;

function gated(o: { judge?: (use: UseRow) => Promise<void> } = {}) {
  const h = judged();
  const state = Object.fromEntries(MODELS.map((m) => [m, "ready"])) as Record<(typeof MODELS)[number], string>;
  const taken: UseRow[] = [];
  const logs: string[] = [];
  const options: SkillJudgeOptions = {
    capture: h.store,
    team: async (teamId, userId) => ({ on: h.team.on && h.team.ids.has(teamId) && !h.team.out.has(userId), wasOn: h.team.wasOn }),
    models: async () => Object.fromEntries(MODELS.map((m) => [m, { state: state[m] }])),
    runtime: async () => RUNTIME,
    judge: async (use) => {
      taken.push(use);
      await o.judge?.(use);
      h.store.connection().prepare("UPDATE skill_use_judgements SET status = 'judged' WHERE id = ?").run(use.id);
    },
    now: () => h.clock.now,
    log: { warn: (m) => logs.push(m) },
  };
  const judge = new SkillJudgeWorker(options);
  const keys = () => taken.map((u) => u.itemKey);
  return { ...h, state, taken, keys, options, judge, logs };
}

describe("the waiting use that the judge takes", () => {
  it("takes one use at a time, also when a second pass starts while one runs", async () => {
    let running = 0;
    let most = 0;
    const h = gated({
      judge: async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setImmediate(resolve));
        running--;
      },
    });
    await h.turn("write the notes", [read("c1", "notes"), read("c2", "pages")]);
    await h.due();
    await Promise.all([h.judge.runDue(), h.judge.runDue()]);
    expect(h.keys()).toEqual([await h.loadKey("c1"), await h.loadKey("c2")]);
    expect(most).toBe(1);
  });

  it("takes nothing of a team that is off, and goes on when it is on again", async () => {
    const h = gated();
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    h.team.on = false;
    await h.judge.runDue();
    expect(h.taken).toEqual([]);
    expect(h.uses()).toEqual([expect.objectContaining({ status: "waiting", tries: 0 })]);
    h.team.on = true;
    await h.judge.runDue();
    expect(h.keys()).toEqual([await h.loadKey("c1")]);
  });

  it("takes the uses of the team that is on, past those of a team that went off", async () => {
    const h = gated();
    h.team.ids.add("team-2");
    await h.turn("work for two", [read("c1", "notes")], { task: "team-2/1" });
    await h.turn("another job", [read("c2", "notes")]);
    await h.due();
    h.team.ids.delete("team-2");
    await h.judge.runDue();
    expect(h.taken.map((u) => u.teamId)).toEqual(["team-1"]);
    expect(h.uses().map((r) => r.status).sort()).toEqual(["judged", "waiting"]);
  });

  it("takes the use of a person who is on past an older one of a person who is off, and that one once they are on", async () => {
    const h = gated();
    await h.turn("write the notes", [read("c1", "notes")], { who: OTHER_USER });
    await h.due();
    await h.turn("another job", [read("c2", "notes")]);
    await h.due();
    h.team.out.add(OTHER_USER.userId);
    await h.judge.runDue();
    expect(h.taken.map((u) => u.userId)).toEqual(["user-a"]);
    expect(h.uses().find((r) => r.user_id === OTHER_USER.userId)).toMatchObject({ status: "waiting", tries: 0 });
    h.team.out.clear();
    await h.judge.runDue();
    expect(h.taken.map((u) => u.userId)).toEqual(["user-a", OTHER_USER.userId]);
  });

  it.each([["off", 0], ["on", 1]])("makes no call for a use of a person who is off, and no test call of a stopped source: the person is %s", async (state, calls) => {
    for (const stopped of [false, true]) {
      const h = judging();
      await h.turn("write the notes", [skillCall("c1", "notes")], { who: OTHER_USER });
      await h.due();
      if (state === "off") h.team.out.add(OTHER_USER.userId);
      if (stopped) h.search.stopProvider("judge", "skill_judge", "rate_limit status=429 provider=other step=skill_judge", 0, 0);
      await h.pass();
      expect(h.source.requests.filter((r) => r.test)).toHaveLength(stopped ? calls : 0);
      expect(h.source.asked()).toHaveLength(calls);
    }
  });

  it.each(MODELS)("keeps a use while the model %s is missing, and takes it when the model is back", async (model) => {
    const h = gated();
    h.state[model] = "missing";
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    await h.judge.runDue();
    expect(h.taken).toEqual([]);
    expect(h.uses()).toEqual([expect.objectContaining({ status: "waiting", tries: 0 })]);
    h.state[model] = "ready";
    await h.judge.runDue();
    expect(h.keys()).toEqual([await h.loadKey("c1")]);
  });

  it("goes on while the models of the search are only stopped", async () => {
    const h = gated();
    await h.turn("write the notes", [read("c1", "notes")]);
    await h.due();
    h.state.pair = "stopped";
    h.state.embedding = "stopped";
    await h.judge.runDue();
    expect(h.keys()).toEqual([await h.loadKey("c1")]);
  });

  it("leaves out a team whose switch cannot be read, and takes the uses of the other teams", async () => {
    const h = gated();
    h.team.ids.add("team-2");
    await h.turn("work for two", [read("c1", "notes")], { task: "team-2/1" });
    await h.turn("another job", [read("c2", "notes")]);
    await h.turn("explain the release", [read("c3", "pages")]);
    await h.due();
    const real = h.options.team;
    let broken = true;
    h.options.team = async (teamId, userId) => {
      if (broken && teamId === "team-2") throw new TypeError("a read that fails");
      return real(teamId, userId);
    };
    await h.judge.runDue();
    expect(h.taken.map((u) => u.teamId)).toEqual(["team-1", "team-1"]);
    expect(h.uses().find((r) => r.team_id === "team-2")).toMatchObject({ status: "waiting", tries: 0 });
    // One line for the team in a pass, however many uses the pass takes, and no text of the fault.
    expect(h.logs).toEqual([expect.stringMatching(/^skill-judge: the switch of a team cannot be read team=team-2: internal_error TypeError/)]);
    expect(h.logs.join()).not.toContain("a read that fails");
    broken = false;
    await h.judge.runDue();
    expect(h.taken.map((u) => u.teamId)).toEqual(["team-1", "team-1", "team-2"]);
  });

  it("reads the switch again before each use", async () => {
    const h = gated({ judge: async () => void (h.team.on = false) });
    await h.turn("write the notes", [read("c1", "notes"), read("c2", "pages")]);
    await h.due();
    await h.judge.runDue();
    expect(h.keys()).toEqual([await h.loadKey("c1")]);
  });

  it("takes a use of a slash command like any other", async () => {
    const h = gated();
    await h.turn("run it", [], { slash: bodyText("notes") });
    await h.due();
    await h.judge.runDue();
    expect(h.taken).toHaveLength(1);
  });

  it("does not start without the search or without its table", async () => {
    const h = gated();
    expect(startSkillJudge(false, h.options)).toBeNull();
    expect(h.logs).toEqual([]);
    expect(startSkillJudge(true, { ...h.options, capture: { ...h.options.capture, mayKeep: () => false } as never })).toBeNull();
    // With the search running, a judge that does not start says so.
    expect(h.logs).toEqual(["skill-judge: not started: the capture sessions file is off and the history file has no table of the judge"]);
  });
});
