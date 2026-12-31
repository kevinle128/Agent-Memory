/** What the page of a team reads from the search: its sessions by state, and the start of a stop. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { running } from "./run-test-support.js";
import { SkillSuggestionStore, type SessionRow } from "./store.js";

const LATER = 1_000_000;

describe("the sessions of a team by state", () => {
  let db: DatabaseSync;
  let store: SkillSuggestionStore;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    store = new SkillSuggestionStore(db);
    store.init();
  });
  afterEach(() => db.close());

  /** A session that the search took for these teams, and that `end` then leaves in a state. */
  function session(sessionId: string, teamIds: string[], end: (row: SessionRow) => void = () => {}): void {
    store.noteTurns([{ userId: "u", sessionId, agentKey: "a", endedAt: 1_000 }], 1_000, 0);
    const row = store.takeDue(2_000)!;
    for (const teamId of teamIds) store.openWork(row, teamId, "digest", "version", false);
    end(row);
  }

  const cases: [string, (row: SessionRow) => void, "done" | "waiting" | "failed" | null][] = [
    ["failed", (row) => store.fail(row, "model_call_failed", 2_000, 0, true), "failed"],
    ["done", (row) => store.finish(row), "done"],
    ["skipped for a team that is off, and this team is owed nothing", (row) => store.finishOff(row, ["other"]), "done"],
    ["waiting", (row) => store.defer(row, LATER), "waiting"],
    ["running", () => {}, "waiting"],
    ["skipped for a team that is off, and this team is owed a split", (row) => store.finishOff(row, ["team"]), "waiting"],
    ["skipped for another reason", (row) => store.skip(row, "no_history"), null],
  ];

  it.each(cases)("counts a session that is %s", (_name, end, kind) => {
    session("s1", ["team"], end);
    expect(store.teamSessions("team")).toEqual({ done: 0, waiting: 0, failed: 0, ...(kind && { [kind]: 1 }) });
  });

  it("counts a session of two teams by what each team is owed", () => {
    session("s1", ["team", "other"], (row) => store.finishOff(row, ["other"]));
    expect(store.teamSessions("team")).toEqual({ done: 1, waiting: 0, failed: 0 });
    expect(store.teamSessions("other")).toEqual({ done: 0, waiting: 1, failed: 0 });
  });

  // A run opens no work row for a team that is off: the session is only in what the team is owed.
  it("counts a session that the search took while the team was off as waiting, also once it is due again", () => {
    session("s1", [], (row) => store.finishOff(row, ["team"]));
    expect(store.teamSessions("team")).toEqual({ done: 0, waiting: 1, failed: 0 });
    store.reopenOwed({ teamId: "team", userId: "u" }, 3_000);
    expect(store.teamSessions("team")).toEqual({ done: 0, waiting: 1, failed: 0 });
  });

  it("counts an owed session that also has a work row once", () => {
    session("s1", ["team"], (row) => store.finishOff(row, ["team"]));
    expect(store.teamSessions("team")).toEqual({ done: 0, waiting: 1, failed: 0 });
  });

  it("counts no session that only another team is owed", () => {
    session("s1", [], (row) => store.finishOff(row, ["other"]));
    expect(store.teamSessions("team")).toEqual({ done: 0, waiting: 0, failed: 0 });
  });

  it("counts no session of another team", () => {
    session("s1", ["team"], (row) => store.finish(row));
    session("s2", ["other"], (row) => store.finish(row));
    session("s3", ["other"], (row) => store.fail(row, "model_call_failed", 2_000, 0, true));
    session("s4", ["team"], (row) => store.finish(row));
    expect(store.teamSessions("team")).toEqual({ done: 2, waiting: 0, failed: 0 });
  });

  it("gives three zeros for a team with no session", () => {
    expect(store.teamSessions("team")).toEqual({ done: 0, waiting: 0, failed: 0 });
  });

  it("gives the start of a stop, and keeps it at a second fault", () => {
    store.stopProvider("pair", "judge", "fetch_failed provider=jev step=judge", 1_000, 2_000);
    store.stopProvider("pair", "judge", "http_500 provider=jev step=judge", 3_000, 4_000);
    expect(store.stopOf("pair")).toMatchObject({ since: 1_000, nextAt: 4_000 });
    store.answered("pair", 5_000);
    store.stopProvider("pair", "judge", "fetch_failed provider=jev step=judge", 6_000, 7_000);
    expect(store.stopOf("pair")).toMatchObject({ since: 6_000 });
  });
});

describe("the sessions of a team that the search took while it was off", () => {
  it("are waiting until the search splits them", async () => {
    const h = running();
    await h.turns([["fix the failing build", 10]]);
    h.p.team = async () => ({ on: false, wasOn: () => true });
    await h.due();
    const count = () => new SkillSuggestionStore(h.store.connection()).teamSessions("team-1");
    expect([h.rows("work"), h.rows("owed").length]).toEqual([[], 1]);
    expect(count()).toEqual({ done: 0, waiting: 1, failed: 0 });
    h.p.team = async () => ({ on: true, wasOn: () => true });
    await h.worker.runDue();
    expect(count()).toEqual({ done: 1, waiting: 0, failed: 0 });
  });
});
