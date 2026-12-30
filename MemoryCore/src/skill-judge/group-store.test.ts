/** Which judged uses get a link that waits for its group, and what a write of a group changes. */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createGroupTable, GroupStore, hasGroupTable } from "./group-store.js";
import { createJudgeTable } from "./store.js";

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-03-01T00:00:00Z");
const BY = { sourceName: "Test source", model: "model-a", promptVersion: "p1" };

let db: DatabaseSync;
let groups: GroupStore;
let turns = 0;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  createJudgeTable(db);
  createGroupTable(db);
  groups = new GroupStore(db);
});

function judgement(o: { status?: string; problem?: string | null; judgedAt?: number; replaced?: boolean } = {}): number {
  const row = db.prepare(`INSERT INTO skill_use_judgements (team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, digest, next_at, status, problem_text, judged_at, replaced_at)
    VALUES ('team-1', 'ana', 's', 'd', 's1', ?, 'k', 'x', 0, ?, ?, ?, ?)`)
    .run(`t${++turns}`, o.status ?? "judged", o.problem === undefined ? "Lệnh build không còn" : o.problem, o.judgedAt ?? T0, o.replaced ? T0 : null);
  return Number(row.lastInsertRowid);
}
const replace = (id: number) => db.prepare("UPDATE skill_use_judgements SET replaced_at = ? WHERE id = ?").run(T0, id);
const links = () => db.prepare("SELECT * FROM skill_problem_links ORDER BY judgement_id").all() as Record<string, unknown>[];
const linked = () => links().map((l) => l.judgement_id);

describe("the taking over of judged uses", () => {
  it("gives one waiting link to each live judged use with a problem, and to no other", () => {
    const id = judgement();
    judgement({ problem: null });
    judgement({ status: "waiting" });
    judgement({ status: "stopped" });
    judgement({ replaced: true });
    groups.takeOver(T0 + 5);
    expect(links()).toEqual([expect.objectContaining({ judgement_id: id, group_id: null, status: "waiting", reason: "", tries: 0, next_at: T0 + 5, at: null, model: null })]);
  });

  it("adds nothing on a second pass, and changes no link", () => {
    const id = judgement();
    groups.takeOver(T0);
    groups.group(id, id, BY, T0 + 1);
    const before = links();
    groups.takeOver(T0 + HOUR);
    expect(links()).toEqual(before);
  });

  it("takes a use of the same time as the newest one that is judged after the pass", () => {
    const first = judgement();
    groups.takeOver(T0);
    const second = judgement();
    groups.takeOver(T0);
    expect(linked()).toEqual([first, second]);
  });

  it("takes a use up to a day older than the newest one, and no older one", () => {
    const newest = judgement({ judgedAt: T0 });
    groups.takeOver(T0);
    const hour = judgement({ judgedAt: T0 - HOUR });
    const day = judgement({ judgedAt: T0 - DAY });
    judgement({ judgedAt: T0 - DAY - 1 });
    groups.takeOver(T0);
    expect(linked()).toEqual([newest, hour, day]);
  });

  it("takes a use of any time in a new store object, as after a start of Core", () => {
    const newest = judgement({ judgedAt: T0 });
    groups.takeOver(T0);
    const old = judgement({ judgedAt: T0 - 30 * DAY });
    groups.takeOver(T0);
    expect(linked()).toEqual([newest]);
    new GroupStore(db).takeOver(T0);
    expect(linked()).toEqual([newest, old]);
  });

  it("deletes the waiting link of a use that is judged again, and keeps a finished one", () => {
    const [waits, done] = [judgement(), judgement()];
    groups.takeOver(T0);
    groups.group(done, done, BY, T0);
    replace(waits);
    replace(done);
    groups.takeOver(T0);
    expect(linked()).toEqual([done]);
  });
});

describe("the write of a group", () => {
  it("puts a waiting link into the group, with its time and who gave the answer", () => {
    const [first, second] = [judgement(), judgement()];
    groups.takeOver(T0);
    db.prepare("UPDATE skill_problem_links SET reason = 'timeout', asked_at = 1, fault_at = 1").run();
    groups.group(second, first, BY, T0 + 7);
    expect(links()[1]).toMatchObject({ group_id: first, status: "grouped", reason: "", asked_at: null, fault_at: null, source_name: "Test source", model: "model-a", prompt_version: "p1", at: T0 + 7 });
    expect(links()[0]).toMatchObject({ group_id: null, status: "waiting" });
  });

  it("writes nothing for a use that was replaced meanwhile, or for a link that does not wait", () => {
    const [replaced, done] = [judgement(), judgement()];
    groups.takeOver(T0);
    groups.group(done, done, BY, T0);
    replace(replaced);
    groups.group(replaced, replaced, BY, T0 + 1);
    groups.group(done, 999, BY, T0 + 1);
    expect(links().map((l) => [l.group_id, l.status, l.at])).toEqual([[null, "waiting", null], [done, "grouped", T0]]);
  });
});

describe("the query plans of the statements that change the links", () => {
  it("uses an index for each of them", () => {
    const seen: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => (seen.push(sql), prepare(sql))) as typeof db.prepare;
    groups.takeOver(T0);
    groups.group(1, 1, BY, T0);
    db.prepare = prepare;
    const plans = seen.filter((sql) => !sql.includes("sqlite_master")).map((sql) => {
      const params = new Array((sql.match(/\?/g) ?? []).length).fill(1);
      return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail).join(" | ");
    });
    expect(plans).toHaveLength(4);
    for (const plan of plans) expect(plan).not.toMatch(/SCAN \w+( \||$)/);
    expect(plans[0]).toContain("skill_use_judgements_problem");
    expect(plans[1]).toContain("skill_use_judgements_problem");
    expect(plans[2]).toContain("skill_problem_links_due");
    expect(plans[3]).toContain("SEARCH skill_problem_links USING INTEGER PRIMARY KEY");
  });

  it("makes the table and the three indexes, also when they are there", () => {
    createGroupTable(db);
    expect(hasGroupTable(db)).toBe(true);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND (name LIKE 'skill_problem_links_%' OR name = 'skill_use_judgements_problem') ORDER BY name").all();
    expect(names.map((r) => (r as { name: string }).name)).toEqual(["skill_problem_links_due", "skill_problem_links_stopped", "skill_use_judgements_problem"]);
  });
});
