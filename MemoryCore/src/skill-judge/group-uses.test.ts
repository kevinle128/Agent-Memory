/** The uses of one resolved skill: the known problems that a call gets, and the count of each problem in each version. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { skillTextSha, type SkillLoad } from "../device-capture/skill-loads.js";
import { DeviceCaptureStore } from "../device-capture/store.js";
import { resolver } from "../gateway/skill-load-handlers.js";
import { createGroupTable, GroupStore } from "./group-store.js";
import { knownProblems, problemCounts, type Resolve } from "./group-uses.js";
import { groupInput } from "./group.js";
import { createJudgeTable } from "./store.js";
import { oneName } from "./test-support.js";

const T0 = Date.parse("2026-03-01T00:00:00Z");
const BY = { sourceName: "Test source", model: "model-a", promptVersion: "p1" };
const ALPHA = { kind: "core", skill_id: "a" };
const BETA = { kind: "core", skill_id: "b" };
const UNKNOWN = { kind: "unknown" };

let dir: string;
let store: DeviceCaptureStore;
let turnNo = 0;
let harness: SkillHarness | undefined;
/** The skill that the fake resolver knows for a hash; any other load is of an unknown one. */
let skills: Record<string, { kind: string; skill_id?: string }>;
let resolved: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "group-uses-"));
  store = new DeviceCaptureStore(path.join(dir, "capture.db"), { sessionsFile: true });
  store.init();
  store.enableSkillLoads(T0);
  createJudgeTable(store.connection());
  skills = { a: ALPHA, b: BETA };
  resolved = [];
});
afterEach(() => {
  store.close();
  harness?.dispose();
  harness = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const fake = oneName(async ({ load }) => {
  resolved.push(load.sha256!);
  return { skill: skills[load.sha256!] ?? UNKNOWN, version: 1 };
});

interface Use {
  team?: string;
  user?: string;
  session?: string;
  name?: string;
  sha?: string;
  how?: SkillLoad["how"];
  edited?: boolean;
  status?: string;
  follow?: string;
  problem?: string | null;
  line?: string;
}

/** One stored turn with a load, and the judgement of that use. Each use is later than the one before; gives its id. */
function use(o: Use = {}): number {
  const n = ++turnNo;
  const [team, user, session] = [o.team ?? "team-1", o.user ?? "ana", o.session ?? `sess-${n}`];
  const db = store.connection();
  db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, team_id) VALUES ('d', 's1', ?, ?, ?, 'claude', 1, ?, 1, ?)")
    .run(`t${n}`, user, session, T0 + n, team);
  const load: SkillLoad = { itemKey: "s1.0", callId: null, how: o.how ?? "body", name: o.name ?? "alpha", path: "/home/u1/.claude/skills/alpha/SKILL.md", partial: false, edited: o.edited ?? false, sha256: o.sha ?? "a", ts: T0 + n * 1000 };
  expect(store.setTimeline(store.turnsOf(user, 1, 0, { turnId: `t${n}` })[0]!, [], undefined, [load])).toBeUndefined();
  const problem = o.problem === undefined ? `problem ${n}` : o.problem;
  const row = db.prepare(`INSERT INTO skill_use_judgements (team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, digest, next_at, status, follow, problem_step, problem_text, judged_at)
    VALUES (?, ?, ?, 'd', 's1', ?, 's1.0', 'x', 0, ?, ?, ?, ?, ?)`)
    .run(team, user, session, `t${n}`, o.status ?? "judged", o.follow ?? (problem === null ? "full" : "broken"), problem === null ? null : JSON.stringify({ id: "S4", line: o.line ?? "## Build" }), problem, T0 + n);
  return Number(row.lastInsertRowid);
}

/** Takes over all judged uses and puts each into its group, at the given time or in the order of the list. */
function group(...links: [id: number, groupId: number, at?: number][]) {
  createGroupTable(store.connection());
  const groups = new GroupStore(store.connection());
  groups.takeOver(T0);
  for (const [i, [id, groupId, at]] of links.entries()) groups.group(id, groupId, BY, at ?? T0 + i);
}
const replace = (id: number) => store.connection().prepare("UPDATE skill_use_judgements SET replaced_at = ? WHERE id = ?").run(T0, id);
const known = (skill: object = ALPHA, team = "team-1", resolve = fake) => knownProblems({ capture: store, resolve }, team, "alpha", skill);
const texts = async (skill?: object, team?: string) => (await known(skill, team)).map((p) => p.text);
const counts = (skill: { kind: string } = ALPHA, resolve = fake) => problemCounts({ capture: store, resolve }, "team-1", "alpha", skill);

describe("the reads without the table", () => {
  it("give no link and make no table and no index", async () => {
    use();
    const schema = () => store.connection().prepare("SELECT name FROM sqlite_master ORDER BY name").all();
    const before = schema();
    expect(await known()).toEqual([]);
    expect(await counts()).toEqual([]);
    expect(schema()).toEqual(before);
  });
});

describe("the list of the known problems", () => {
  it("holds no use of another team, of another skill, with the edit flag or replaced", async () => {
    const mine = use({ problem: "mine" });
    const others = [use({ team: "team-2", problem: "other team" }), use({ sha: "b", problem: "other skill" }), use({ name: "beta", problem: "other name" }), use({ edited: true, problem: "edited" }), use({ problem: "replaced" })];
    group([mine, mine], ...others.map((id) => [id, id] as [number, number]));
    replace(others.at(-1)!);
    expect(await texts()).toEqual(["mine"]);
  });

  it("gives the text of the oldest use of a group, and of the next one when that is replaced", async () => {
    const [first, second, third] = [use({ problem: "first" }), use({ problem: "second" }), use({ problem: "third" })];
    group([first, first], [second, first], [third, first]);
    expect(await known()).toEqual([{ groupId: first, step: "## Build", text: "first" , userId: "ana", sessionId: expect.stringMatching(/^sess-/) }]);
    replace(first);
    expect(await known()).toEqual([{ groupId: first, step: "## Build", text: "second" , userId: "ana", sessionId: expect.stringMatching(/^sess-/) }]);
  });

  it("names the user and the session of the use whose text it gives", async () => {
    const [first, second] = [use({ problem: "first", user: "bo", session: "sess-first" }), use({ problem: "second", user: "cy", session: "sess-second" })];
    group([first, first], [second, first]);
    expect(await known()).toMatchObject([{ text: "first", userId: "bo", sessionId: "sess-first" }]);
  });

  it("orders the groups by their newest link, and by the higher group for one time", async () => {
    const [one, two, three] = [use({ problem: "one" }), use({ problem: "two" }), use({ problem: "three" })];
    const again = use({ problem: "one again" });
    group([one, one, T0], [two, two, T0 + 5], [three, three, T0 + 5], [again, one, T0 + 9]);
    expect(await texts()).toEqual(["one", "three", "two"]);
  });

  it("has no finished link of a replaced use in the list, in its order or in the count", async () => {
    const [one, two] = [use({ problem: "one" }), use({ problem: "two" })];
    const [again, alone] = [use({ problem: "one again" }), use({ problem: "alone" })];
    group([one, one, T0], [two, two, T0 + 5], [again, one, T0 + 9], [alone, alone, T0 + 9]);
    replace(again);
    replace(alone);
    new GroupStore(store.connection()).takeOver(T0);
    expect(await texts()).toEqual(["two", "one"]);
    expect((await counts()).map((c) => [c.groupId, c.uses, c.judged])).toEqual([[one, 1, 2], [two, 1, 2]]);
    expect(store.connection().prepare("SELECT COUNT(*) AS n FROM skill_problem_links").get()).toEqual({ n: 4 });
  });

  it("does not move a group up for a newer link of a use of another skill", async () => {
    const [one, two] = [use({ problem: "one" }), use({ problem: "two" })];
    const other = use({ sha: "b", problem: "other skill" });
    group([one, one, T0], [two, two, T0 + 5], [other, one, T0 + 9]);
    expect(await texts()).toEqual(["two", "one"]);
  });

  it("has at most 50 groups, without the one whose last link is the oldest", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => use({ problem: `p${i}` }));
    // The first use has the oldest load; a later use of the second group is what keeps the first one in.
    const again = use({ problem: "p0 again" });
    group(...ids.map((id, i) => [id, id, T0 + i] as [number, number, number]), [again, ids[0]!, T0 + 100]);
    const list = await texts();
    expect(list).toHaveLength(50);
    expect(list[0]).toBe("p0");
    expect(list).not.toContain("p1");
  });

  it.each([["equal", "Lệnh build không còn"], ["different", "Thiếu quyền ghi"]])("holds no text of another skill with the same short name, with an %s problem", async (_, other) => {
    const a = use({ name: "one:alpha", sha: "a", problem: "Lệnh build không còn" });
    const b = use({ name: "two:alpha", sha: "b", problem: other, line: "## Other" });
    group([a, a], [b, b]);
    expect(await known(ALPHA)).toEqual([{ groupId: a, step: "## Build", text: "Lệnh build không còn" , userId: "ana", sessionId: expect.stringMatching(/^sess-/) }]);
    expect(await known(BETA)).toEqual([{ groupId: b, step: "## Other", text: other , userId: "ana", sessionId: expect.stringMatching(/^sess-/) }]);
  });

  it("holds the text of its own skill for a group that two unknown skills got", async () => {
    skills = {};
    const ofB = use({ sha: "b", problem: "of B" });
    const ofA = use({ sha: "a", problem: "of A" });
    group([ofB, ofB], [ofA, ofB]);
    expect(await texts(UNKNOWN)).toEqual(["of B"]);
    skills = { a: ALPHA };
    expect(await known(ALPHA)).toEqual([{ groupId: ofB, step: "## Build", text: "of A" , userId: "ana", sessionId: expect.stringMatching(/^sess-/) }]);
    expect(await texts(UNKNOWN)).toEqual(["of B"]);
  });

  it("gives the line of the step without its id, in the form of the input of the call", async () => {
    const id = use({ problem: "Lỗi", line: "## 4. Build" });
    group([id, id]);
    const list = await known();
    expect(groupInput({ step: "x", text: "y" }, list)).toContain("1. Step: ## 4. Build\n   Problem: Lỗi");
    expect(JSON.stringify(list)).not.toContain("S4");
  });

  it("resolves only the loads of a live judgement with a problem that has a group", async () => {
    const id = use();
    use({ sha: "b", problem: null });
    use({ sha: "b", status: "waiting" });
    use({ sha: "b" });
    group([id, id]);
    await known();
    expect(resolved).toEqual(["a"]);
  });

  it("lets other work run between the parts of many loads", async () => {
    const ids = Array.from({ length: 101 }, () => use());
    group(...ids.map((id) => [id, ids[0]!] as [number, number]));
    let ran = false;
    setImmediate(() => (ran = true));
    await known(ALPHA, "team-1", oneName(async () => ({ skill: ALPHA, version: 1 })));
    expect(ran).toBe(true);
  });
});

describe("the count of each problem", () => {
  it("counts sessions by user and session, and each version apart", async () => {
    const version = oneName(async ({ load }) => ({ skill: ALPHA, version: load.sha256 === "v4" ? 4 : 3 }));
    const uses = [use({ sha: "v3", session: "one" }), use({ sha: "v3", session: "one" }), use({ sha: "v3", session: "two" }), use({ sha: "v3", session: "one", user: "ben" }), use({ sha: "v4" })];
    use({ sha: "v3", problem: null });
    group(...uses.map((id) => [id, uses[0]!] as [number, number]));
    expect(await counts(ALPHA, version)).toEqual([
      { groupId: uses[0], version: 3, sessions: 3, uses: 4, judged: 5, rate: 4 / 5 },
      { groupId: uses[0], version: 4, sessions: 1, uses: 1, judged: 1, rate: 1 },
    ]);
  });

  it("counts full, broken and not used as judged, without unknown, edited, replaced and waiting uses", async () => {
    const id = use();
    use({ follow: "not_used", problem: null });
    use({ follow: "full", problem: null });
    use({ follow: "unknown", problem: null });
    use({ follow: "full", problem: null, edited: true });
    use({ status: "waiting", problem: null });
    const gone = use({ follow: "full", problem: null });
    group([id, id]);
    replace(gone);
    expect(await counts()).toEqual([{ groupId: id, version: 1, sessions: 1, uses: 1, judged: 3, rate: 1 / 3 }]);
  });

  it("puts a use with an unknown version in no row", async () => {
    const version = oneName(async ({ load }) => ({ skill: ALPHA, version: load.sha256 === "a" ? 2 : "unknown" }));
    const [seen, unknown] = [use(), use({ sha: "b" })];
    group([seen, seen], [unknown, seen]);
    expect(await counts(ALPHA, version)).toEqual([{ groupId: seen, version: 2, sessions: 1, uses: 1, judged: 1, rate: 1 }]);
  });

  it("counts a body load and a file read of one version together, and an unknown skill only once it is stored", async () => {
    harness = createSkillHarness();
    const content = skillMd("alpha", "First.");
    const [asBody, asRead] = [use({ sha: skillTextSha("First."), how: "body" }), use({ sha: skillTextSha(content), how: "read" })];
    const rows = () => store.connection().prepare("SELECT * FROM skill_use_judgements ORDER BY id").all();
    const before = rows();
    group([asBody, asBody], [asRead, asBody]);
    const real = () => resolver(harness!.core, "team-1", async () => null, async () => null);
    expect(await counts(UNKNOWN, real())).toEqual([]);
    const { skill_id } = await harness.core.create({ team_id: "team-1", agent_id: "agent-1", user_id: "ana", name: "alpha", content });
    const added = { kind: "core", skill_id };
    expect(await counts(added, real())).toEqual([{ groupId: asBody, version: 1, sessions: 2, uses: 2, judged: 2, rate: 1 }]);
    // The score is made from these rows and the loads: grouping and counting change neither.
    expect(rows()).toEqual(before);
  });

  it("resolves only the loads of a live judged use", async () => {
    use();
    use({ sha: "b", status: "waiting" });
    replace(use({ sha: "b" }));
    group();
    await counts();
    expect(resolved).toEqual(["a"]);
  });
});

describe("the query plans of the reads", () => {
  it("finds the judgement of a load and its link by their keys", async () => {
    const id = use();
    group([id, id]);
    const db = store.connection();
    const seen: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => (seen.push(sql), prepare(sql))) as typeof db.prepare;
    await known();
    db.prepare = prepare;
    const [sql, ...rest] = seen.filter((s) => s.includes("skill_problem_links"));
    expect(rest).toEqual([]);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array(sql!.match(/\?/g)!.length).fill(1)) as { detail: string }[]).map((r) => r.detail);
    expect(plan).toEqual([expect.stringContaining("SEARCH j USING INDEX skill_use_judgements_use"), expect.stringContaining("SEARCH l USING INTEGER PRIMARY KEY")]);
  });
});
