/** Similar tasks, their pairs, groups and the parent tree, on captured turns. */

import { describe, expect, it } from "vitest";
import type { TimelineItem } from "../device-capture/timeline.js";
import { childAgents } from "./parent-links.js";
import { providers, records, running, scripted, splitByQuestion, type JevBody } from "./run-test-support.js";
import { SkillSuggestionStore, type Task } from "./store.js";
import { parentLinkCases, type ToolBlocks } from "./test-support.js";

const JOB = "fix the failing build";
const DATABASE_JOB = "tune the database query";
const [PASEO] = parentLinkCases("paseo-create-agent");
const [SLP_CHOICE, SLP] = parentLinkCases("slp-seat-create");
const PASEO_CHILD = "a0000000-0000-4000-8000-000000000002";
const SLP_CHILD = "a0000000-0000-4000-8000-000000000001";

type Running = ReturnType<typeof running>;
/** One session with one task for each agent, in this order. */
const sessions = async (h: Running, agents: string[], calls = 10, question = JOB) => {
  for (const agent of agents) await h.turns([[question, calls]], agent);
  await h.due();
};
/** The records of the steps that compare and group. */
const later = (task: Task) => records(task).slice(3);
const groupOfThree = [[4, "passed", ""], [5, "passed", ""], [6, "passed", ""], [7, "passed", ""]];
const tooFew = [[4, "passed", ""], [5, "passed", ""], [6, "stopped", "fewer_than_3_sessions"]];
const stepStatus = (task: Task, step: number) => task.steps.get(step)?.status;
/** The two tasks of each pair that the decision provider was asked about. */
const askedPairs = (h: Running) => h.p.audit.filter((r) => r.question_version === "skill-suggestion-pair/v1").map((r) => [r.evidence.task_id, r.evidence.other_task_id]);
/** The session that the tasks of this one count under, as one team sees it. */
const rootOf = (h: Running, agent: string, team = "team-1") => new SkillSuggestionStore(h.store.connection()).ref(h.task(agent, team).taskId)!.root;
/** Each group as its team, the number of sessions it counts and its skill. */
const groupsOf = (h: Running) => h.rows("groups").map((g) => [g.team_id, g.sessions, g.skill]).sort();
/** One turn of work for each of two teams, the named team first. */
const bothTeams = (first = "team-1"): [string, number, string][] => {
  const turns: [string, number, string][] = [[JOB, 10, "team-1/a"], [JOB, 10, "team-2/b"]];
  return first === "team-1" ? turns : turns.reverse();
};

/**
 * A setup where the summary of each session ends with its letter, so that the decision provider can answer for one pair.
 * `answers` holds the probability of each pair of letters, 0.9 when a pair is not named.
 */
const lettered = (answers: Record<string, number>, fail: () => Response | undefined = () => undefined) => {
  const p = providers();
  p.fail = fail;
  p.answer = (id, body) => {
    const pair = body.state.pairs?.[Number(id.split("_")[1])];
    return pair ? (answers[[pair.task_a.detail.at(-1), pair.task_b.detail.at(-1)].sort().join("")] ?? 0.9) : 0.9;
  };
  const model = scripted({ summary: (params) => JSON.stringify({ summary: `Fix a failing build of a service. Variant ${/variant (\w)/.exec(params.prompt)![1]}` }) });
  const h = running(model, p);
  return { h, turn: (agent: string, letter: string) => h.turns([[`${JOB} variant ${letter}`, 10]], agent) };
};

/** A split that puts all new lines into the task that is known, and names it as database work. */
const oneTask = (body: string) => {
  const ids = [...body.matchAll(/^\[(t\d+)\] /gm)].map((m) => m[1]!);
  const continues = /^\[(k\d+)\] /m.exec(body)?.[1] ?? "";
  return JSON.stringify({ tasks: [{ label: "one job", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: "Tune a slow database query of a service: read the plan, change the index and measure again; most effort: finding the scan in a large plan", continues }] });
};

describe("similar tasks and groups", () => {
  it("makes no group of two sessions, and the third changes the state of the first two", async () => {
    const h = running();
    await sessions(h, ["ag1", "ag2"]);
    expect([later(h.task("ag1")), later(h.task("ag2"))]).toEqual([tooFew, tooFew]);
    expect(h.rows("groups")).toMatchObject([{ sessions: 2, title: null, skill: null, skill_state: null }]);
    expect(h.model.of("name")).toHaveLength(0);

    await sessions(h, ["ag3"]);
    for (const agent of ["ag1", "ag2", "ag3"]) expect(later(h.task(agent))).toEqual(groupOfThree);
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, title: "Sửa build lỗi", reason: "Đều đọc log và vá nguyên nhân.", skill: "fix-build", skill_state: "checked", skill_reason: null, skill_by_name: 0 }]);
    expect(h.rows("group_members")).toHaveLength(3);
    expect(h.model.of("name")).toHaveLength(1);
    const [first, second, third] = ["ag1", "ag2", "ag3"].map((a) => h.task(a));
    expect(first!.steps.get(4)!.data!.candidates!.map((c) => [c.taskId, c.score]).sort()).toEqual([[second!.taskId, 1], [third!.taskId, 1]].sort());
    expect(first!.steps.get(7)!.data).toEqual({ guide: 0.9, fit: 0.9, skill: 0.9, judge: "jev-test" });
    // Each step names the model that it asked, and the version of its prompt.
    for (const task of [first!, second!, third!]) {
      expect([4, 5, 7].map((n) => task.steps.get(n)!.model)).toEqual(["test-embed:2", "jev-test", "scripted-model"]);
      expect([5, 7].map((n) => task.steps.get(n)!.promptVersion)).toEqual([expect.stringMatching(/^[0-9a-f]{12}$/), expect.stringMatching(/^[0-9a-f]{12}$/)]);
    }
  });

  it("keeps a 'no' about a pair with its probability, on both tasks and in the audit", async () => {
    const p = providers();
    p.answer = () => 0.2;
    const h = running(scripted(), p);
    await sessions(h, ["ag1", "ag2"]);
    for (const [agent, other] of [["ag1", "ag2"], ["ag2", "ag1"]]) {
      expect(later(h.task(agent!))).toEqual([[4, "passed", ""], [5, "stopped", "no_same_task"]]);
      expect(h.task(agent!).steps.get(5)!.data).toEqual({ answers: [{ taskId: h.task(other!).taskId, probability: 0.2, model: "jev-test" }] });
    }
    expect(h.rows("groups")).toEqual([]);
    expect(p.audit).toMatchObject([{ feature: "skill_suggestion", status: "ok", choice: "", probability: 0.2 }]);
  });

  it.each<[string, number, number, number]>([
    ["keeps out a task that is far from one member", 0.9, 0.24, 2],
    ["keeps out a task that is not the same kind of work on average", 0.6, 0.39, 2],
    ["takes a task in at both limits", 0.75, 0.25, 3],
  ])("%s of a group", async (_case, withFirst, withSecond, size) => {
    const { h, turn } = lettered({ AC: withFirst, BC: withSecond });
    for (const [agent, letter] of [["ag1", "A"], ["ag2", "B"], ["ag3", "C"]]) await turn(agent!, letter!);
    await h.due();
    expect(h.rows("groups")).toMatchObject([{ sessions: size }]);
    expect(later(h.task("ag3"))[2]).toEqual(size === 3 ? [6, "passed", ""] : [6, "stopped", "no_group"]);
  });

  it("settles a pair step that waited, when other sessions answered its pairs and checked the group meanwhile", async () => {
    let refuse = false;
    const p = providers();
    p.fail = () => (refuse ? new Response("", { status: 429 }) : undefined);
    const h = running(scripted(), p);
    await sessions(h, ["ag1"]);
    refuse = true;
    await sessions(h, ["ag2"]);
    expect(later(h.task("ag2"))).toEqual([[4, "passed", ""], [5, "waiting", "provider_quota status=429 provider=jev step=judge"]]);
    refuse = false;
    await h.turns([[JOB, 10]], "ag3");
    h.store.connection().exec("UPDATE skill_suggestion_sessions SET next_at = next_at + 1 WHERE session_id = 'sess-ag2'");
    await h.due();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done" });
    for (const agent of ["ag1", "ag2", "ag3"]) expect(later(h.task(agent))).toEqual(groupOfThree);
    expect(h.task("ag2").steps.get(5)!.model).toBe("jev-test");
  });

  it("checks a group again when a task joins it after the check", async () => {
    let refuse = false;
    // X is not the same kind of work as A and C, but with B it is close enough to join all three.
    const { h, turn } = lettered({ AX: 0.45, CX: 0.45 }, () => (refuse ? new Response("", { status: 429 }) : undefined));
    for (const [agent, letter] of [["ag0", "X"], ["ag1", "A"]]) await turn(agent!, letter!);
    await h.due();
    refuse = true;
    await turn("ag2", "B");
    await h.due();
    refuse = false;
    await turn("ag3", "C");
    h.store.connection().exec("UPDATE skill_suggestion_sessions SET next_at = next_at + 1 WHERE session_id = 'sess-ag2'");
    await h.due();
    expect(h.rows("groups")).toMatchObject([{ sessions: 4, skill: "fix-build" }]);
    for (const agent of ["ag0", "ag1", "ag2", "ag3"]) expect(later(h.task(agent)).slice(2)).toEqual([[6, "passed", ""], [7, "passed", ""]]);
  });

  it("goes on with a group step that waited, when its group was checked meanwhile", async () => {
    let refuse = true;
    const { h, turn } = lettered({});
    // B is close to A, C, D and Y. Y is close to B only, so nobody asked about Y and the others before B joins them.
    h.p.embedding = async () => ({
      model: "test-embed:2",
      embed: async (texts) => texts.map((t) => Float32Array.from(t.includes("Variant Y") ? [0, 1] : t.includes("Variant B") ? [1, 1] : [1, 0])),
    });
    const fetcher = h.p.fetcher;
    h.p.fetcher = (async (url: string, init: RequestInit) => {
      const { state } = JSON.parse(String(init.body)) as JevBody;
      const letters = (state.pairs ?? []).map((p) => `${p.task_a.detail.at(-1)}${p.task_b.detail.at(-1)}`);
      return refuse && letters.some((l) => l.includes("Y") && !l.includes("B")) ? new Response("", { status: 429 }) : fetcher(url, init);
    }) as typeof fetch;
    const catalog = h.p.catalog;
    h.p.catalog = async () => null;
    const all = [["ag1", "A"], ["ag2", "C"], ["ag3", "D"], ["ag4", "Y"], ["ag5", "B"]];
    for (const [agent, letter] of all) await turn(agent!, letter!);
    await h.due();
    expect(stepStatus(h.task("ag3"), 7)).toBe("waiting");
    expect(stepStatus(h.task("ag5"), 6)).toBe("waiting");

    refuse = false;
    h.p.catalog = catalog;
    await h.due();
    expect(h.rows("groups")).toMatchObject([{ sessions: 5, skill: "fix-build" }]);
    for (const [agent] of all) expect([stepStatus(h.task(agent!), 6), stepStatus(h.task(agent!), 7)]).toEqual(["passed", "passed"]);
  });

  it("compares only tasks that one embedding model read", async () => {
    const h = running();
    await sessions(h, ["ag1"]);
    const embedding = h.p.embedding;
    h.p.embedding = async () => ({ ...(await embedding())!, model: "other-embed:2" });
    await sessions(h, ["ag2"]);
    expect(later(h.task("ag2"))).toEqual([[4, "stopped", "no_similar_task"]]);
    await sessions(h, ["ag3"]);
    expect(askedPairs(h)).toEqual([[h.task("ag3").taskId, h.task("ag2").taskId]]);
  });

  it("stops a task that is close to no other", async () => {
    const h = running();
    await sessions(h, ["ag1"]);
    await sessions(h, ["ag2"], 10, DATABASE_JOB);
    expect([later(h.task("ag1")), later(h.task("ag2"))]).toEqual([[[4, "stopped", "no_similar_task"]], [[4, "stopped", "no_similar_task"]]]);
    expect(h.p.judged).toEqual([]);
  });

  it("keeps two teams with the same task apart", async () => {
    const h = running();
    await h.turns([[JOB, 10, "team-1/x"]], "ag1");
    await h.turns([[JOB, 10, "team-2/y"]], "ag2");
    await h.due();
    expect([later(h.task("ag1")), later(h.task("ag2", "team-2"))]).toEqual([[[4, "stopped", "no_similar_task"]], [[4, "stopped", "no_similar_task"]]]);
    expect(h.p.judged).toEqual([]);
    await h.turns([[JOB, 10, "team-1/z"]], "ag3");
    await h.due();
    expect(askedPairs(h)).toEqual([[h.task("ag3").taskId, h.task("ag1").taskId]]);
  });

  it("gives a task that the person goes on with a new id, in its group too", async () => {
    const h = running(scripted({ split: (p, nth) => splitByQuestion(p.prompt, nth === 4 ? { continues: "k1" } : {}) }));
    await sessions(h, ["ag1", "ag2", "ag3"]);
    const before = h.task("ag3").taskId;
    await h.turns([["and what changed?", 1]], "ag3");
    await h.due();
    const ids = h.rows("tasks").map((r) => r.task_id);
    expect(ids).toHaveLength(3);
    expect(ids).not.toContain(before);
    const members = h.rows("group_members").map((r) => r.task_id);
    expect(members.sort()).toEqual(["ag1", "ag2", "ag3"].map((a) => h.task(a).taskId).sort());
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, skill: "fix-build" }]);
    for (const agent of ["ag1", "ag2", "ag3"]) expect(later(h.task(agent))).toEqual(groupOfThree);
    expect(h.rows("steps").filter((r) => !ids.includes(r.task_id as string))).toEqual([]);
  });

  it("takes the result from a group that loses a session when its new tasks are of another kind", async () => {
    const h = running(scripted({ split: (p, nth) => (nth === 4 ? oneTask(p.prompt) : splitByQuestion(p.prompt)) }));
    await sessions(h, ["ag1", "ag2", "ag3"]);
    await h.turns([[DATABASE_JOB, 10]], "ag3");
    await h.due();
    for (const agent of ["ag1", "ag2"]) expect(later(h.task(agent))).toEqual(tooFew);
    expect(later(h.task("ag3"))).toEqual([[4, "stopped", "no_similar_task"]]);
    expect(h.rows("groups")).toMatchObject([{ sessions: 2, title: null, reason: null, skill: null, skill_state: null }]);
    expect(h.rows("group_members")).toHaveLength(2);
  });
});

describe("a session and its helpers", () => {
  it("counts a parent and its two helpers as one session and does not compare them", async () => {
    const h = running();
    await h.turns([["start two helpers", 10, undefined, [PASEO!, SLP!]]], "lead");
    await h.turns([[JOB, 10]], PASEO_CHILD);
    await h.turns([[JOB, 10]], SLP_CHILD);
    await h.due();
    expect(h.rows("parent_links").map((r) => [r.child_agent_key, r.parent_session_id]).sort()).toEqual([[SLP_CHILD, "sess-lead"], [PASEO_CHILD, "sess-lead"]]);
    const tree = ["lead", PASEO_CHILD, SLP_CHILD];
    expect(tree.map((a) => rootOf(h, a))).toEqual(["sess-lead", "sess-lead", "sess-lead"]);
    for (const agent of tree) expect(later(h.task(agent))).toEqual([[4, "stopped", "no_similar_task"]]);
    expect(h.p.judged).toEqual([]);

    // Another session does the same: with the tree it makes two sessions, not four.
    await sessions(h, ["other"]);
    expect(h.rows("group_members")).toHaveLength(4);
    expect(h.rows("groups")).toMatchObject([{ sessions: 2 }]);
    expect(later(h.task("other"))).toEqual(tooFew);
    const ofTree = new Set(tree.map((a) => h.task(a).taskId));
    for (const pair of askedPairs(h)) expect(pair.filter((id) => ofTree.has(id!))).toHaveLength(1);
  });

  it("makes no link for an id that is only in a text", async () => {
    const h = running();
    const inText: ToolBlocks = {
      tool_use: { type: "tool_use", id: "toolu_text", name: "Bash", input: { command: "echo" } } as ToolBlocks["tool_use"],
      tool_result: { type: "tool_result", tool_use_id: "toolu_text", content: [{ type: "text", text: JSON.stringify({ agentId: PASEO_CHILD }) }] },
    };
    await h.turns([[`start the helper ${PASEO_CHILD}`, 10, undefined, [inText]]], "lead");
    await h.turns([[JOB, 10]], PASEO_CHILD);
    await h.due();
    expect(h.rows("parent_links")).toEqual([]);
    expect(rootOf(h, PASEO_CHILD)).toBe(`sess-${PASEO_CHILD}`);
    expect(askedPairs(h)).toHaveLength(1);
  });

  it("reads the helper id from one field of the reply of a create-agent call", () => {
    const call = (name: string, result: string | undefined): TimelineItem => ({ type: "tool_call", id: "s1.0", ts: 0, call_id: "c", name, args: {}, status: "ok", result });
    const text = (blocks: ToolBlocks) => (blocks.tool_result as { content: { text: string }[] }).content[0]!.text;
    const of = (blocks: ToolBlocks) => childAgents([call(blocks.tool_use.name, text(blocks))]);
    expect([of(PASEO!), of(SLP!), of(SLP_CHOICE!)]).toEqual([[PASEO_CHILD], [SLP_CHILD], []]);
    // The desk can name an agent elsewhere in a reply; only `result.agentId` is the new one.
    expect(childAgents([call("mcp__slp_desk__slp_seat_create", JSON.stringify({ identity: { agentId: "x" }, result: { delivery: { agentId: "y" } } }))])).toEqual([]);
    expect(childAgents([
      call("mcp__paseo__create_agent", "Agent a0 started"),
      call("mcp__paseo__create_agent", undefined),
      call("mcp__paseo__list_agents", text(PASEO!)),
      { type: "assistant_message", id: "s1.1", ts: 0, text: text(PASEO!) },
    ])).toEqual([]);
  });

  it.each(["the session that started it", "the helper"])("makes no link to a helper of another team when %s runs first", async (first) => {
    const h = running();
    const lead = () => h.turns([["start a helper", 10, "team-1/a", [PASEO!]]], "lead");
    const helper = () => h.turns([[JOB, 10, "team-2/b"]], PASEO_CHILD);
    for (const turn of first === "the helper" ? [helper, lead] : [lead, helper]) {
      await turn();
      await h.due();
    }
    expect(h.rows("parent_links")).toMatchObject([{ team_id: "team-1" }]);
    expect(rootOf(h, PASEO_CHILD, "team-2")).toBe(`sess-${PASEO_CHILD}`);
  });

  it("moves a session whose split failed for good, with its helpers, under its parent", async () => {
    // It has no task, so nothing says which team it is of; its own helper still has to count with the chain.
    const h = running(scripted({ split: (p) => (p.prompt.includes("middle job") ? "not json" : splitByQuestion(p.prompt)) }));
    await h.turns([[JOB, 10]], SLP_CHILD);
    await h.due();
    await h.turns([["middle job", 10, undefined, [SLP!]]], PASEO_CHILD);
    for (let i = 0; i < 5; i++) await h.due();
    expect(h.state(`sess-${PASEO_CHILD}`)).toMatchObject({ status: "failed" });
    expect(rootOf(h, SLP_CHILD)).toBe(`sess-${PASEO_CHILD}`);
    await h.turns([["start a helper", 3, undefined, [PASEO!]]], "lead");
    await h.due();
    expect(rootOf(h, SLP_CHILD)).toBe("sess-lead");
  });

  it("moves helpers that ran first under their parent, and counts their group again", async () => {
    const h = running();
    await sessions(h, [PASEO_CHILD, SLP_CHILD, "ag3"]);
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, skill: "fix-build" }]);

    await h.turns([["start two helpers", 3, undefined, [PASEO!, SLP!]]], "lead");
    await h.due();
    expect([PASEO_CHILD, SLP_CHILD, "ag3"].map((a) => rootOf(h, a))).toEqual(["sess-lead", "sess-lead", "sess-ag3"]);
    expect(h.rows("groups")).toMatchObject([{ sessions: 2, title: null, reason: null, skill: null, skill_state: null }]);
    for (const agent of [PASEO_CHILD, SLP_CHILD, "ag3"]) expect(later(h.task(agent))).toEqual(tooFew);
  });

  it("moves the helpers of a helper with it", async () => {
    const h = running();
    // The helper of the helper ran first, then the helper, then the session that started the chain.
    await h.turns([[JOB, 10]], SLP_CHILD);
    await h.turns([[JOB, 10, undefined, [SLP!]]], PASEO_CHILD);
    await h.due();
    expect(rootOf(h, SLP_CHILD)).toBe(`sess-${PASEO_CHILD}`);
    await h.turns([["start a helper", 3, undefined, [PASEO!]]], "lead");
    await h.due();
    expect([SLP_CHILD, PASEO_CHILD].map((a) => rootOf(h, a))).toEqual(["sess-lead", "sess-lead"]);
  });
});

describe("one session with work for two teams", () => {
  it.each([
    ["team-1", "the session that started it"],
    ["team-1", "the helper"],
    ["team-2", "the session that started it"],
    ["team-2", "the helper"],
  ])("keeps the root of one team when only the other knows a parent (first turn of the helper in %s, %s runs first)", async (firstTeam, runsFirst) => {
    const h = running();
    const lead = () => h.turns([["start a helper", 3, "team-2/b", [PASEO!]]], "lead");
    const helper = () => h.turns(bothTeams(firstTeam), PASEO_CHILD);
    for (const turn of runsFirst === "the helper" ? [helper, lead] : [lead, helper]) {
      await turn();
      await h.due();
    }
    expect([rootOf(h, PASEO_CHILD, "team-1"), rootOf(h, PASEO_CHILD, "team-2")]).toEqual([`sess-${PASEO_CHILD}`, "sess-lead"]);
  });

  it("does not change the group of one team when a parent of another team is found later", async () => {
    const h = running();
    for (const child of [PASEO_CHILD, SLP_CHILD]) await h.turns(bothTeams(), child);
    await sessions(h, ["ag3"]);
    expect(groupsOf(h)).toEqual([["team-1", 3, "fix-build"], ["team-2", 2, null]]);

    await h.turns([["start two helpers", 3, "team-2/b", [PASEO!, SLP!]]], "lead");
    await h.due();
    // For the second team the two helpers are now one session; the first team still sees three.
    expect(groupsOf(h)).toEqual([["team-1", 3, "fix-build"], ["team-2", 1, null]]);
    for (const agent of [PASEO_CHILD, SLP_CHILD, "ag3"]) expect(later(h.task(agent))).toEqual(groupOfThree);
    expect([PASEO_CHILD, SLP_CHILD].map((a) => [rootOf(h, a, "team-1"), rootOf(h, a, "team-2")])).toEqual(
      [PASEO_CHILD, SLP_CHILD].map((a) => [`sess-${a}`, "sess-lead"]),
    );
  });

  it("makes a group for the team that sees three sessions, and none for the team that sees one tree", async () => {
    const h = running();
    await h.turns([[JOB, 10, "team-1/a"], ["start two helpers", 10, "team-2/b", [PASEO!, SLP!]]], "lead");
    for (const child of [PASEO_CHILD, SLP_CHILD]) await h.turns(bothTeams(), child);
    await h.due();
    expect(groupsOf(h)).toEqual([["team-1", 3, "fix-build"]]);
    const tree = ["lead", PASEO_CHILD, SLP_CHILD];
    for (const agent of tree) expect(later(h.task(agent))).toEqual(groupOfThree);
    expect(tree.map((a) => rootOf(h, a, "team-2"))).toEqual(["sess-lead", "sess-lead", "sess-lead"]);
  });
});
