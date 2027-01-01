/**
 * The search takes only the work of teams that are on: a turn counts for its team when the team was on as the turn ended.
 */

import { describe, expect, it, vi } from "vitest";
import type { LLMRunParams } from "../core/types.js";
import { judging, oneTask, read as readSkill, skillCall } from "../skill-judge/test-support.js";
import { readSkillSuggestions, type SkillReader } from "./read.js";
import { captureTurn, providers, running, scripted, splitByQuestion, type JevBody } from "./run-test-support.js";
import { SkillSuggestionStore } from "./store.js";
import { IDLE_MS, OTHER_USER, T0, USER, parentLinkCases } from "./test-support.js";
import { itemsByTeam, startSkillSuggestions } from "./worker.js";

const MINUTE = 60_000;
const JOB = "fix the failing build";
const OTHER = "rename every customer column";

/** A switch for each team, on from the start, with the times it was on. The key `<team> <user>` is the switch of one person. */
function switches(now: () => number) {
  const periods = new Map<string, { from: number; to: number | null }[]>();
  const of = (team: string) => periods.get(team) ?? periods.set(team, [{ from: 0, to: null }]).get(team)!;
  const unread = new Set<string>();
  const asked: string[] = [];
  const wasOn = (team: string) => (time: number) => of(team).some((p) => time >= p.from && (p.to === null || time < p.to));
  return {
    unread,
    asked,
    wasOn,
    never: (team: string) => void periods.set(team, []),
    on: (team: string, at = now()) => void (of(team).at(-1)?.to === null || of(team).push({ from: at, to: null })),
    off: (team: string, at = now()) => {
      const last = of(team).at(-1);
      if (last && last.to === null) last.to = at;
    },
    team: async (team: string, userId: string) => {
      asked.push(team);
      if (unread.has(team)) throw new Error("no answer for the word secret");
      const key = periods.has(`${team} ${userId}`) ? `${team} ${userId}` : team;
      return { on: of(key).at(-1)?.to === null, wasOn: wasOn(key) };
    },
  };
}

type Script = ReturnType<typeof scripted>;

function started(model: Script = scripted(), p = providers()) {
  const h = running(model, p);
  // After the end of each captured turn, so that "off now" leaves them in the on time.
  h.clock.now = T0 + 3_600_000;
  const sw = switches(() => h.clock.now);
  p.team = sw.team;
  const reader = (): SkillReader => ({ capture: h.store, store: new SkillSuggestionStore(h.store.connection()), team: sw.team });
  const view = (team = "team-1", session = "sess-ag1") => readSkillSuggestions(reader(), USER.userId, team, session);
  /** One turn of each of two teams in one session; team-1 comes first. */
  const both = (agent = "ag1", calls = 10) => h.turns([[JOB, calls, "team-1/a"], [OTHER, calls, "team-2/b"]], agent);
  /** The session and the team of each call of the server model. */
  const called = () => h.model.calls.map((c) => c.llmCall?.teamId);
  const owed = () => h.rows("owed").map((r) => `${r.session_id} ${r.team_id}`).sort();
  const stops = () => h.rows("providers").filter((r) => r.next_at != null);
  return { ...h, sw, reader, view, both, called, owed, stops };
}

type Running = ReturnType<typeof started>;

const labels = (h: Running, team: string, session = "sess-ag1") => h.tasks(team, session).map((t) => t.label);
const stepsOf = (h: Running, team: string, session = "sess-ag1") => h.tasks(team, session).map((t) => [...t.steps.keys()].sort());
const said = (items: { type: string }[]) => items.filter((i) => i.type === "user_message").map((i) => (i as unknown as { text: string }).text);

describe("which turns count", () => {
  const ON = T0 + 10_000;

  /** The items of the teams of a session whose turns are stored as captured, read as the search reads them. */
  async function read(h: Running, wasOn = h.sw.wasOn) {
    const turns = await h.store.sessionTurns("user-a", "sess-long", T0, T0 + 100_000);
    const itemsOf = vi.spyOn(h.store, "itemsOf");
    const teams = await itemsByTeam(h.store, turns, () => false, T0, async (team) => ({ wasOn: wasOn(team) }));
    const asked = itemsOf.mock.calls.map(([t]) => t.turnId);
    itemsOf.mockRestore();
    return { teams: teams.map((t) => [t.teamId, said(t.items)]), asked };
  }

  it.each(["team-1", "team-2"])("gives of a session that began 1 ms before on the turns that ended while on, also when the first turn is of %s", async (first) => {
    const h = started();
    h.sw.never("team-1");
    h.sw.on("team-1", ON);
    captureTurn(h, "t1", ["first"], { team: first, endedAt: ON - 1 });
    captureTurn(h, "t2", ["later"], { endedAt: ON + 500 });
    const found = await read(h);
    expect(found.teams.filter(([team]) => team === "team-1")).toEqual([["team-1", ["later"]]]);
    expect(found.asked.includes("t1")).toBe(first === "team-2");
  });

  it("counts a session that began as the team went on", async () => {
    const h = started();
    h.sw.never("team-1");
    h.sw.on("team-1", ON);
    captureTurn(h, "t1", ["first"], { endedAt: ON });
    expect((await read(h)).teams).toEqual([["team-1", ["first"]]]);
  });

  it("leaves out each turn that ended while the team was off, and reads no item of it", async () => {
    const h = started();
    h.sw.off("team-1", ON);
    h.sw.on("team-1", ON + 100);
    h.sw.off("team-1", ON + 200);
    const at = { before: ON - 1, atOff: ON, early: ON + 99, atOn: ON + 100, atOff2: ON + 200 };
    for (const [name, endedAt] of Object.entries(at)) captureTurn(h, name, [name], { endedAt });
    const found = await read(h);
    expect(found.teams).toEqual([["team-1", ["before", "atOn"]]]);
    expect(found.asked).toEqual(["before", "atOn"]);
  });
});

describe("the teams of a run", () => {
  it("spends calls, links, roots and tasks only on the team that is on", async () => {
    const h = started();
    h.sw.never("team-2");
    await h.both();
    await h.due();
    expect(new Set(h.called())).toEqual(new Set(["team-1"]));
    expect(h.model.calls.map((c) => c.prompt).join()).not.toContain(OTHER);
    expect(labels(h, "team-1")).toEqual([JOB]);
    expect(h.rows("tasks").map((t) => t.team_id)).toEqual(["team-1"]);
    expect(h.rows("work").map((t) => t.team_id)).toEqual(["team-1"]);
    // Off as the session began: nothing is owed to it.
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", reason: "" });
    expect(h.owed()).toEqual([]);
  });

  it("stores the helpers and their roots for the team that is on only", async () => {
    const [paseo] = parentLinkCases("paseo-create-agent");
    const [, seat] = parentLinkCases("slp-seat-create");
    const child = "a0000000-0000-4000-8000-000000000002";
    const h = started();
    await h.turns([[JOB, 10, "team-1/a", [paseo!]], [OTHER, 10, "team-2/b", [seat!]]], "lead");
    await h.turns([["write release notes", 10, "team-1/a"]], child);
    h.sw.never("team-2");
    await h.due();
    expect(h.rows("parent_links").map((r) => [r.team_id, r.child_agent_key])).toEqual([["team-1", child]]);
    expect(h.rows("tasks").map((r) => [r.team_id, r.root_session])).toEqual([["team-1", "sess-lead"], ["team-1", "sess-lead"]]);
  });

  it("makes no call and reads no item when no team is on", async () => {
    const h = started();
    await h.both();
    h.sw.off("team-1");
    h.sw.off("team-2");
    const itemsOf = vi.spyOn(h.store, "itemsOf");
    await h.due();
    expect(itemsOf).not.toHaveBeenCalled();
    expect([h.model.calls.length, h.p.embedded.length, h.p.judged.length]).toEqual([0, 0, 0]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off", covered_turn_end: null });
    expect(h.owed()).toEqual(["sess-ag1 team-1", "sess-ag1 team-2"]);
  });

  it("never calls for a turn from before on, also once the team is on", async () => {
    const h = started();
    h.sw.never("team-1");
    await h.turns([[JOB, 10]]);
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    h.sw.on("team-1");
    for (let i = 0; i < 3; i++) await h.due();
    expect(h.model.calls).toEqual([]);
    expect(h.owed()).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
  });

  it("splits of a session from before on the turns that ended after the team went on", async () => {
    const h = started();
    h.sw.never("team-1");
    await h.turns([[JOB, 10]]);
    await h.due();
    h.sw.on("team-1");
    captureTurn(h, "t-after", [OTHER], { session: "sess-ag1", endedAt: h.clock.now + 1 });
    await h.due();
    expect(h.model.of("split")).toHaveLength(1);
    expect(h.model.of("split")[0]!.prompt).toContain(OTHER);
    expect(h.model.of("split")[0]!.prompt).not.toContain(JOB);
    expect(labels(h, "team-1")).toEqual([OTHER]);
  });

  it("reads the turns of both on times of a session that began while on, and not those between", async () => {
    const h = started();
    captureTurn(h, "t1", ["alpha job"], { endedAt: T0 + 100 });
    h.sw.off("team-1", T0 + 200);
    captureTurn(h, "t2", ["bravo work"], { endedAt: T0 + 300 });
    h.sw.on("team-1", T0 + 400);
    captureTurn(h, "t3", ["charlie task"], { endedAt: T0 + 500 });
    await h.due();
    expect(h.model.of("split")).toHaveLength(1);
    expect(h.model.of("split")[0]!.prompt).toContain("alpha job");
    expect(h.model.of("split")[0]!.prompt).toContain("charlie task");
    expect(h.model.of("split")[0]!.prompt).not.toContain("bravo work");
  });
});

describe("work that is owed after on", () => {
  it("runs by itself at the next pass a session whose team was off at its first run", async () => {
    const h = started();
    await h.turns([[JOB, 10]]);
    h.sw.off("team-1");
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    h.sw.on("team-1");
    await h.worker.runDue();
    expect(labels(h, "team-1")).toEqual([JOB]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", reason: "", tries: 0 });
    expect(h.owed()).toEqual([]);
  });

  it("runs by itself a session that waited at the search for similar tasks", async () => {
    const h = started();
    const embedding = h.p.embedding;
    h.p.embedding = async () => null;
    await h.turns([[JOB, 10]]);
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting" });
    h.sw.off("team-1");
    h.p.embedding = embedding;
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    expect(h.p.embedded).toEqual([]);
    h.sw.on("team-1");
    await h.worker.runDue();
    // The test call of the stopped provider, then the call of the task.
    expect(h.p.embedded).toEqual([["ok"], expect.any(Array)]);
    expect([h.model.of("split").length, h.model.of("summary").length]).toEqual([1, 1]);
  });

  it("starts a session again only for the team that it owes, also after a restart", async () => {
    const h = started();
    await h.both();
    await h.turns([["write release notes", 10, "team-1/a"]], "ag2");
    h.sw.off("team-2");
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    expect(labels(h, "team-1")).toEqual([JOB]);
    expect(h.owed()).toEqual(["sess-ag1 team-2"]);
    const calls = h.model.calls.length;

    h.entry.worker.stop();
    h.entry.worker = h.start();
    for (let i = 0; i < 3; i++) await h.due(h.entry.worker);
    expect(h.model.calls.length).toBe(calls);
    expect(h.state("sess-ag2")).toMatchObject({ status: "done" });

    // The team that went on owes nothing to the other session.
    h.sw.off("team-1");
    h.sw.on("team-1");
    await h.entry.worker.runDue();
    expect(h.model.calls.length).toBe(calls);

    h.sw.on("team-2");
    await h.entry.worker.runDue();
    expect(h.model.calls.slice(calls).map((c) => c.llmCall?.teamId).filter((t) => t !== "team-2")).toEqual([]);
    expect(h.model.of("split").filter((c) => c.llmCall?.teamId === "team-1")).toHaveLength(2);
    expect(labels(h, "team-2")).toEqual([OTHER]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
    expect(h.owed()).toEqual([]);
    expect(h.state("sess-ag2")).toMatchObject({ status: "done" });
  });
});

describe("a team that goes off during a run", () => {
  /** team-1 goes off while its call of this step is out. */
  const offDuring = (h: () => Running, step: "split" | "summary") => scripted({
    [step]: (p: LLMRunParams) => {
      if (p.llmCall?.teamId === "team-1") h().sw.off("team-1");
      return step === "split" ? splitByQuestion(p.prompt) : JSON.stringify({ summary: "Fix a failing build of a service by reading its logs and patching the cause." });
    },
  });

  const untouched = (h: Running) => {
    expect(h.stops()).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off", tries: 0 });
    expect(h.rows("steps").filter((s) => s.status === "waiting" || s.status === "failed")).toEqual([]);
    expect(h.owed()).toEqual(["sess-ag1 team-1"]);
    expect(h.tasks("team-2").map((t) => [...t.steps.keys()].length)).toEqual([expect.any(Number)]);
  };
  const otherFinished = (h: Running) => expect(stepsOf(h, "team-2")[0]).toEqual([1, 2, 3, 4]);

  it("stores no split that was out, and stores it after on without a call", async () => {
    let h!: Running;
    h = started(offDuring(() => h, "split"));
    await h.both();
    await h.due();
    expect(h.called().filter((t) => t === "team-1")).toHaveLength(1);
    expect(h.tasks("team-1")).toEqual([]);
    expect(h.rows("work").find((w) => w.team_id === "team-1")).toMatchObject({ stored: 0, answers: expect.any(String) });
    untouched(h);
    otherFinished(h);

    h.sw.on("team-1");
    await h.worker.runDue();
    expect(h.model.of("split").filter((c) => c.llmCall?.teamId === "team-1")).toHaveLength(1);
    expect(labels(h, "team-1")).toEqual([JOB]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  });

  it("keeps the earlier tasks of a team whose new split is not stored", async () => {
    const h = started();
    await h.both();
    await h.due();
    const before = h.tasks("team-1").map((t) => t.taskId);
    h.use(offDuring(() => h, "split"));
    await h.turns([["second job", 10, "team-1/a"], ["third job", 10, "team-2/b"]]);
    await h.due();
    expect(h.tasks("team-1").map((t) => t.taskId)).toEqual(before);
    expect(labels(h, "team-2")).toEqual([OTHER, "third job"]);
  });

  it("asks no further call after a summary that was out, also on the last try", async () => {
    let h!: Running;
    h = started(offDuring(() => h, "summary"));
    await h.both();
    h.store.connection().exec("UPDATE skill_suggestion_sessions SET tries = 2");
    await h.due();
    // The summary that was out is paid and kept; the search for similar tasks is not started.
    expect(stepsOf(h, "team-1")).toEqual([[1, 2, 3]]);
    expect(h.p.embedded).toHaveLength(1);
    expect(h.stops()).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    otherFinished(h);
  });

  it("asks no further call after an embedding call that was out", async () => {
    let h!: Running;
    const p = providers();
    const real = p.embedding;
    let first = true;
    p.embedding = async () => {
      const embedder = (await real())!;
      return { model: embedder.model, embed: async (texts) => {
        if (first) h.sw.off("team-1");
        first = false;
        return embedder.embed(texts);
      } };
    };
    h = started(scripted(), p);
    await h.turns([[JOB, 10, "team-1/a"], ["write release notes", 10, "team-1/a"], [OTHER, 10, "team-2/b"]]);
    await h.due();
    // The second task of the team gets no summary.
    expect(stepsOf(h, "team-1")).toEqual([[1, 2, 3, 4], [1, 2]]);
    expect(h.model.of("summary").map((c) => c.llmCall?.teamId)).toEqual(["team-1", "team-2"]);
    expect(p.embedded).toHaveLength(2);
    expect(h.stops()).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    otherFinished(h);
  });

  it("asks no further question after a question to the decision provider that was out", async () => {
    let h!: Running;
    const p = providers();
    h = started(scripted(), p);
    // Two sessions of the team, so that a third one makes a group that is checked.
    for (const agent of ["ag0", "ag2"]) await h.turns([[JOB, 10, "team-1/a"]], agent);
    await h.due();
    const asked = p.judged.length;
    p.answer = () => {
      h.sw.off("team-1");
      return 0.9;
    };
    await h.both();
    await h.due();
    expect(p.judged).toHaveLength(asked + 1);
    // The group question and the check of the group are not asked.
    expect(h.model.of("name")).toEqual([]);
    expect(h.stops()).toEqual([]);
    expect(h.rows("steps").filter((s) => s.status === "waiting" || s.status === "failed")).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off", tries: 0 });
    otherFinished(h);
  });

  it.each([["answers", false], ["gives no answer", true]])("sends no real call when a stopped provider is tested as the team goes off and it %s", async (_name, down) => {
    let h!: Running;
    let tests = 0;
    const model = scripted({
      split: (p, nth) => {
        if (nth === 1) throw Object.assign(new Error("x"), { statusCode: 429 });
        return splitByQuestion(p.prompt);
      },
      test: () => {
        tests++;
        h.sw.off("team-1");
        if (down) throw Object.assign(new Error("x"), { statusCode: 429 });
        return "OK";
      },
    });
    h = started(model);
    await h.both();
    await h.due();
    await h.due();
    expect(tests).toBe(1);
    expect(h.called().filter((t) => t === "team-1")).toHaveLength(1);
    expect(h.rows("steps").filter((s) => s.status === "waiting" || s.status === "failed")).toEqual([]);
    expect(labels(h, "team-1")).toEqual([]);
    expect(labels(h, "team-2")).toEqual(down ? [] : [OTHER]);
  });

  it("uses the finished window of a split after on, and asks only for the rest", async () => {
    const parts = ["alpha job", "bravo work", "charlie task"];
    let h!: Running;
    const model = scripted({
      split: (p, nth) => {
        if (nth === 1) h.sw.off("team-1");
        return splitByQuestion(p.prompt);
      },
    });
    h = started(model);
    captureTurn(h, "t1", Array.from({ length: 1100 }, (_, i) => (i % 500 === 0 ? parts[i / 500]! : "looked")));
    await h.due();
    expect(model.of("split")).toHaveLength(1);
    h.sw.on("team-1");
    await h.worker.runDue();
    expect(model.of("split").map((c) => parts.findIndex((part) => c.prompt.includes(`USER: ${part}`)))).toEqual([0, 1, 2]);
    expect(labels(h, "team-1", "sess-long")).toEqual(parts);
  });
});

describe("a switch that cannot be read", () => {
  const otherDone = (h: Running) => {
    expect(labels(h, "team-2")).toEqual([OTHER]);
    expect(stepsOf(h, "team-2")[0]).toEqual([1, 2, 3, 4]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", reason: "team_switch_unread", tries: 0, next_at: h.clock.now + 10 * MINUTE });
    expect(h.stops()).toEqual([]);
    // The read and the later steps each look at the switch, so the same warning can stand twice.
    const warnings = [...new Set(h.logs.filter((l) => l.includes("cannot be read")))];
    expect(warnings).toEqual([expect.stringContaining("team=team-1")]);
    expect(warnings[0]).not.toContain("secret");
  };
  const restOnly = async (h: Running, splits: number) => {
    h.sw.unread.clear();
    await h.due();
    expect(labels(h, "team-1")).toEqual([JOB]);
    expect(h.model.of("split")).toHaveLength(splits);
    expect(h.model.of("summary").filter((c) => c.llmCall?.teamId === "team-2")).toHaveLength(1);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  };

  it("at the start of a run holds back only its team", async () => {
    const h = started();
    await h.both();
    h.sw.unread.add("team-1");
    await h.due();
    expect(h.called()).not.toContain("team-1");
    otherDone(h);
    await restOnly(h, 2);
  });

  it("before the store holds back only its team, and the paid split is stored without a call", async () => {
    let h!: Running;
    const model = scripted({
      split: (p) => {
        if (p.llmCall?.teamId === "team-2") h.sw.unread.add("team-1");
        return splitByQuestion(p.prompt);
      },
    });
    h = started(model);
    await h.both();
    await h.due();
    expect(h.tasks("team-1")).toEqual([]);
    otherDone(h);
    await restOnly(h, 2);
  });

  it("before a call holds back only its team", async () => {
    let h!: Running;
    const model = scripted({
      split: (p) => {
        if (p.llmCall?.teamId === "team-1") h.sw.unread.add("team-1");
        return splitByQuestion(p.prompt);
      },
    });
    h = started(model);
    await h.both();
    await h.due();
    otherDone(h);
    await restOnly(h, 2);
  });

  it("after a call that was out stops the work of its team with no record of a step", async () => {
    let h!: Running;
    const model = scripted({
      summary: (p) => {
        if (p.llmCall?.teamId === "team-1") h.sw.unread.add("team-1");
        return JSON.stringify({ summary: "Fix a failing build of a service by reading its logs and patching the cause." });
      },
    });
    h = started(model);
    await h.both();
    await h.due();
    // The summary that was out is paid and kept; team-1 gets no embedding call.
    expect(stepsOf(h, "team-1")).toEqual([[1, 2, 3]]);
    expect(h.p.embedded).toHaveLength(1);
    expect(h.rows("steps").filter((s) => s.status === "waiting" || s.status === "failed")).toEqual([]);
    otherDone(h);
    await restOnly(h, 2);
    expect(h.model.of("summary")).toHaveLength(2);
    expect(h.p.embedded).toHaveLength(2);
  });

  it("in the look for owed teams holds back only its sessions", async () => {
    const h = started();
    await h.turns([[JOB, 10, "team-1/a"]], "ag1");
    await h.turns([[OTHER, 10, "team-2/b"]], "ag2");
    h.sw.off("team-1");
    h.sw.off("team-2");
    await h.due();
    h.sw.on("team-1");
    h.sw.on("team-2");
    h.sw.unread.add("team-1");
    await h.worker.runDue();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done" });
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    // A pass looks for owed teams each time it fills its places.
    expect([...new Set(h.logs.filter((l) => l.includes("cannot be read")))]).toEqual([expect.stringContaining("team=team-1")]);
    expect(h.logs.join()).not.toContain("secret");
    h.sw.unread.clear();
    await h.worker.runDue();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  });
});

describe("the models that the search needs", () => {
  it.each(["split", "summary", "decision", "embedding"])("takes no session while the %s model is missing, and goes on once it is there", async (missing) => {
    const h = started();
    const states: Record<string, { state: string }> = { split: { state: "ready" }, summary: { state: "ready" }, decision: { state: "ready" }, embedding: { state: "ready" } };
    states[missing] = { state: "missing" };
    h.h.analysisModels = async () => states;
    await h.turns([[JOB, 10]]);
    h.clock.now += IDLE_MS;
    const before = h.state("sess-ag1");
    await h.worker.runDue();
    expect(h.model.calls).toEqual([]);
    expect(h.state("sess-ag1")).toEqual(before);
    states[missing] = { state: "ready" };
    await h.worker.runDue();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  });

  it("makes no owed session due while a model is missing", async () => {
    const h = started();
    await h.turns([[JOB, 10]]);
    h.sw.off("team-1");
    await h.due();
    h.sw.on("team-1");
    let state = "missing";
    h.h.analysisModels = async () => ({ split: { state } });
    const before = h.state("sess-ag1");
    await h.worker.runDue();
    expect(h.state("sess-ag1")).toEqual(before);
    expect(h.model.calls).toEqual([]);
    state = "ready";
    await h.worker.runDue();
    expect(labels(h, "team-1")).toEqual([JOB]);
  });

  it("takes a session while a model is stopped", async () => {
    const h = started();
    h.h.analysisModels = async () => ({ split: { state: "stopped" } });
    await h.turns([[JOB, 10]]);
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  });
});

describe("what a team sees of the run", () => {
  it("says team_off to a team with no turn that counts, and done to a team that is owed nothing", async () => {
    const h = started();
    h.sw.never("team-3");
    await h.turns([[JOB, 10, "team-1/a"], [OTHER, 10, "team-2/b"], ["write release notes", 10, "team-3/c"]]);
    h.sw.off("team-2");
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });

    expect((await h.view("team-1")).run).toEqual({ status: "done", reason: "", covered: true });
    expect((await h.view("team-2")).run).toEqual({ status: "skipped", reason: "team_off", covered: false });
    const never = await h.view("team-3");
    expect(never).toMatchObject({ run: { status: "skipped", reason: "team_off", covered: false }, tasks: [] });
    for (const [team, found] of [["team-1", await h.view("team-1")], ["team-3", never]] as const) {
      const others = JSON.stringify(found);
      expect(others).not.toMatch(new RegExp(["team-1", "team-2", "team-3"].filter((t) => t !== team).join("|")));
      expect(others).not.toContain("customer column");
    }
  });

  it("keeps the task and its places when a turn of an off time lies inside it, also after the team went off", async () => {
    const oneTask = scripted({
      split: (p) => {
        const ids = [...p.prompt.matchAll(/^\[(t\d+)\]/gm)].map((m) => m[1]);
        return JSON.stringify({ tasks: [{ label: "all", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: "work" }] });
      },
    });
    const h = started(oneTask);
    captureTurn(h, "t1", ["alpha job"], { endedAt: T0 + 100 });
    captureTurn(h, "t2", ["bravo work"], { endedAt: T0 + 300 });
    captureTurn(h, "t3", ["charlie task"], { endedAt: T0 + 500 });
    h.sw.off("team-1", T0 + 200);
    h.sw.on("team-1", T0 + 400);
    await h.due();
    expect((await h.view("team-1", "sess-long")).tasks[0]!.items).toEqual([[1, 2]]);
    h.sw.off("team-1");
    expect((await h.view("team-1", "sess-long")).tasks[0]!.items).toEqual([[1, 2]]);
  });

  it("answers as for a failed read when the switch cannot be read", async () => {
    const h = started();
    await h.turns([[JOB, 10]]);
    await h.due();
    h.sw.unread.add("team-1");
    await expect(h.view()).rejects.toThrow();
  });

  it("reads no switch and makes no table while the main switch is off", () => {
    const h = started();
    h.entry.worker.stop();
    h.store.connection().exec("DROP TABLE skill_suggestion_owed");
    const team = vi.fn(h.sw.team);
    expect(startSkillSuggestions(false, { capture: h.store, run: async () => {}, team, analysisModels: async () => ({}), now: () => h.clock.now, log: { warn: () => {} } })).toBeNull();
    expect(team).not.toHaveBeenCalled();
    expect(h.store.connection().prepare("SELECT name FROM sqlite_master WHERE name = 'skill_suggestion_owed'").get()).toBeUndefined();
  });
});

describe("the skill uses of a session", () => {
  const asked = (h: ReturnType<typeof judging>) => h.source.asked().map((r) => r.user);

  /** One task for the whole history, so that each later turn of the stream joins it. */
  async function counted() {
    const h = judging();
    h.split.answer = oneTask;
    // Off twice: between the turns of the tests, and again long after them.
    h.team.wasOn = (time) => (time < T0 + 1000 || time >= T0 + 2000) && (time < T0 + 5000 || time >= T0 + 6000);
    await h.turn("write the notes", [skillCall("c1", "notes")], { endedAt: T0 + 100 });
    return h;
  }

  const BODY = "Base directory for this skill: /work/skills/pages\n\n# pages\n- one";

  it.each([["ends in the off time", T0 + 1000, T0 + 1500], ["is sent before off and ends after it", T0 + 900, T0 + 1500]])(
    "gives a slash command whose turn %s no use and keeps its body out of the packet", async (_name, at, endedAt) => {
      const h = await counted();
      await h.turn("/pages", [], { slash: BODY, at, endedAt });
      await h.turn("go on", [], { at: T0 + 2000, endedAt: T0 + 2100 });
      await h.due();
      expect(h.live()).toHaveLength(1);
      await h.pass();
      expect(asked(h)).toHaveLength(1);
      expect(asked(h)[0]).not.toContain("skills/pages");
    });

  it("judges a task with the borders of the split when a turn of an off time lies inside it, also after a later off time", async () => {
    const h = await counted();
    await h.turn("work while off", [readSkill("c2", "pages")], { at: T0 + 1000, endedAt: T0 + 1100 });
    await h.turn("work again", [], { at: T0 + 2000, endedAt: T0 + 2100 });
    await h.due();
    const [row] = h.live();
    await h.pass();
    expect(h.live()).toMatchObject([{ status: "judged", digest: row!.digest }]);
    expect(asked(h)[0]).not.toContain("work while off");
  });

  it("judges a use of an owed team as its task is stored now, before the new split of the team", async () => {
    const h = judging();
    h.team.ids.add("team-2");
    await h.turn("write the notes", [skillCall("c1", "notes")], { task: "team-2/b" });
    await h.turn("check the pages", [skillCall("c2", "pages")], { task: "team-2/b" });
    await h.turn("send the mail", [skillCall("c3", "mail")], { task: "team-1/a" });
    await h.due();
    expect(h.uses()).toHaveLength(3);
    h.team.ids.delete("team-2");
    await h.turn("and more", [], { task: "team-2/b" });
    await h.due();
    h.team.ids.add("team-2");
    // The first turn of team-2 was built again: the task of the first use holds other content than was split.
    h.store.connection().prepare("UPDATE device_capture_turns SET rev = rev + 1 WHERE turn_id = 't-1'").run();

    await h.pass();
    const [c1Key, c2Key, c3Key] = await Promise.all([h.loadKey("c1", "team-2"), h.loadKey("c2", "team-2"), h.loadKey("c3")]);
    expect(h.live().map((r) => [r.item_key, r.status, r.reason])).toEqual([
      [c1Key, "judged", ""],
      [c2Key, "judged", ""],
      [c3Key, "judged", ""],
    ]);
  });

  // The reads of one use: the worker asks which teams are on, then the judge at its start and again before the claim.
  it.each([["at the start", 2], ["before the claim", 3]])(
    "lets a use wait at no try when the switch of its team cannot be read %s, and judges the other team", async (_name, nth) => {
      const h = judging();
      h.team.ids.add("team-2");
      await h.turn("write the notes", [skillCall("c1", "notes")], { task: "team-1/a" });
      await h.turn("check the pages", [skillCall("c2", "pages")], { task: "team-2/b" });
      await h.due();
      const has = h.team.ids.has.bind(h.team.ids);
      let reads = 0;
      vi.spyOn(h.team.ids, "has").mockImplementation((team) => {
        if (team === "team-1" && ++reads === nth) throw new Error("no answer for the word secret");
        return has(team);
      });
      const rows = () => h.uses().map((r) => [r.team_id, r.status, r.reason, r.tries]);

      await h.pass();
      expect(rows()).toEqual([["team-1", "waiting", "team_switch_unread", 0], ["team-2", "judged", "", 0]]);
      expect(asked(h)).toHaveLength(1);
      expect(h.logs).toEqual([expect.stringContaining("the switch of a team cannot be read team=team-1")]);
      expect(h.logs.join()).not.toContain("secret");

      await h.pass();
      expect(rows()[0]).toEqual(["team-1", "judged", "", 0]);
      expect(asked(h)).toHaveLength(2);
    });

  it("gives a use only to a load of a turn that ended while the team was on", async () => {
    const h = judging();
    h.team.wasOn = (time) => time >= T0 + 1000;
    await h.turn("write the notes", [skillCall("c1", "notes")], { endedAt: T0 + 100 });
    await h.turn("work after on", [skillCall("c2", "pages")], { at: T0 + 2000, endedAt: T0 + 2100 });
    await h.due();
    expect(h.uses().map((r) => r.item_key)).toEqual([await h.loadKey("c2")]);
    expect(h.model.calls.map((c) => c.prompt).join()).not.toContain("write the notes");
  });
});

describe("one person of a team", () => {
  const B = `team-1 ${OTHER_USER.userId}`;
  const NOTES = "write release notes";

  it("keeps the owed session of a person who is off as it is while the session of another runs, and runs it once they are on", async () => {
    const h = started();
    await h.turns([[JOB, 10]], "ag1", OTHER_USER);
    h.sw.off(B);
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off" });
    await h.turns([[NOTES, 10]], "ag2");
    await h.due();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done" });
    const waiting = h.state("sess-ag1");
    for (let i = 0; i < 3; i++) await h.due();
    expect(h.state("sess-ag1")).toEqual(waiting);
    h.sw.on(B);
    await h.worker.runDue();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", reason: "" });
    expect(h.owed()).toEqual([]);
  });

  it("opens again only the owed session of the person who is on again, not that of another who is still off", async () => {
    const h = started();
    const mine = `team-1 ${USER.userId}`;
    await h.turns([[JOB, 10]], "ag1", OTHER_USER);
    await h.turns([[NOTES, 10]], "ag2");
    h.sw.off(B);
    h.sw.off(mine);
    await h.due();
    expect(h.owed()).toEqual(["sess-ag1 team-1", "sess-ag2 team-1"]);
    const waiting = h.state("sess-ag1");
    // A later time, so that a row that is opened and skipped again does not look as before.
    h.clock.now += MINUTE;
    h.sw.on(mine);
    for (let i = 0; i < 3; i++) await h.worker.runDue();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done", reason: "" });
    expect(h.state("sess-ag1")).toEqual(waiting);
    expect(waiting).toMatchObject({ status: "skipped", reason: "team_off" });
    expect(h.owed()).toEqual(["sess-ag1 team-1"]);
  });

  it("asks no further call once the person is taken out during their run, and keeps the paid split for later", async () => {
    let h!: Running;
    const model = scripted({
      split: (p: LLMRunParams) => {
        h.sw.off(B);
        return splitByQuestion(p.prompt);
      },
    });
    h = started(model);
    await h.turns([[JOB, 10]], "ag1", OTHER_USER);
    await h.due();
    expect(h.model.calls).toHaveLength(1);
    expect(h.p.embedded).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "team_off", tries: 0 });
    h.sw.on(B);
    await h.worker.runDue();
    expect(h.model.of("split")).toHaveLength(1);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", reason: "" });
  });

  it.each([["off", false], ["on", true]])("makes no call for their session, and no test call of a stopped provider: the person is %s", async (state, calls) => {
    for (const stopped of [false, true]) {
      const h = started(scripted({ test: () => "OK" }));
      await h.turns([[JOB, 10]], "ag1", OTHER_USER);
      if (state === "off") h.sw.off(B);
      if (stopped) new SkillSuggestionStore(h.store.connection()).stopProvider("model", "split", "provider_quota status=429 provider=openai step=split", 0, 0);
      await h.due();
      expect(h.model.of("test").length).toBe(stopped && calls ? 1 : 0);
      expect(h.model.calls.length > 0 || h.p.embedded.length > 0 || h.p.judged.length > 0).toBe(calls);
    }
  });

  it("analyses of a session of theirs from before they were on only the turns that ended after", async () => {
    const h = started();
    h.sw.never(B);
    h.sw.on(B, T0 + 1000);
    await h.turns([[JOB, 10]], "ag1", OTHER_USER);
    await h.turns([[NOTES, 10]], "ag2");
    await h.due();
    await h.turns([[OTHER, 10]], "ag1", OTHER_USER);
    await h.due();
    const prompts = h.model.calls.map((c) => c.prompt).join();
    expect(prompts).toContain(NOTES);
    expect(prompts).toContain(OTHER);
    expect(prompts).not.toContain(JOB);
  });

  it("keeps their results readable after they are taken out, and says team_off for a session from a time they were not on", async () => {
    const h = started();
    const mine = `team-1 ${USER.userId}`;
    await h.turns([[JOB, 10]]);
    await h.due();
    h.sw.off(mine);
    const kept = await h.view();
    expect(kept.tasks.map((t) => t.label)).toEqual([JOB]);
    expect(kept.run).toMatchObject({ status: "done" });
    h.sw.never(mine);
    expect((await h.view()).run).toMatchObject({ status: "skipped", reason: "team_off" });
  });
});
