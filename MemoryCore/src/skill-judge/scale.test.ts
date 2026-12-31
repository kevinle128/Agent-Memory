/** The queries of the judge use an index and walk no whole capture table, whatever the size of the capture. */
import { describe, expect, it } from "vitest";
import { JudgeStore, rowReader } from "./store.js";
import { failed, judgement, judging, reply, skillCall, timedOut } from "./test-support.js";

/** The statements that a run of the judge prepares, whatever the values they are given. */
async function prepared(h: ReturnType<typeof judging>, run: () => Promise<void>): Promise<string[]> {
  const db = h.store.connection();
  const sql = new Set<string>();
  const prepare = db.prepare.bind(db);
  db.prepare = ((text: string) => (sql.add(text), prepare(text))) as typeof db.prepare;
  try {
    await run();
  } finally {
    db.prepare = prepare;
  }
  return [...sql];
}

function plan(h: ReturnType<typeof judging>, sql: string): string[] {
  const params = (sql.match(/\?/g) ?? []).length;
  return (h.store.connection().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array(params).fill(1)) as { detail: string }[]).map((r) => r.detail);
}

describe("the queries of the judge", () => {
  it("uses an index for each of them, from the split to the read", async () => {
    const h = judging();
    h.team.ids.add("team-2");
    // The queries of the capture write are not the judge's and are not recorded.
    await h.turn("write the notes", [skillCall("c1", "notes"), skillCall("c2", "pages")]);
    await h.turn("work for two", [skillCall("c3", "mail")], { task: "team-2/1" });
    const all = await prepared(h, async () => {
      await h.due();
      // A time limit, a test call that fails, one that works, and a fault of each use until it stops.
      h.source.answering = () => timedOut();
      await h.pass(0);
      await h.pass();
      h.source.answering = (r) => (r.test ? reply(r, "OK") : failed(400, "bad input"));
      for (let i = 0; i < 4; i++) await h.pass();
      // A changed setting opens the stopped rows; the Langfuse of one team is gone.
      h.config.runtime = { ...h.config.runtime!, model: "model-b" };
      h.config.rowsGone.add("team-2");
      h.source.answering = (r) => reply(r, r.test ? "OK" : judgement());
      await h.pass();
      h.judge.recover();
      const [row] = h.rows();
      rowReader(h.store.connection())({ teamId: "team-1", userId: "user-a", sessionId: "sess-ag1" }, { deviceId: String(row!.device_id), streamId: String(row!.stream_id), turnId: String(row!.turn_id), itemKey: String(row!.item_key) });
      h.store.l0IdsOfTurn({ deviceId: String(row!.device_id), streamId: String(row!.stream_id), turnId: String(row!.turn_id) });
    });

    // The first statement left out is the one that this test reads the rows with.
    const reads = all.filter((s) => s !== "SELECT * FROM skill_use_judgements ORDER BY id" && /^\s*(SELECT|UPDATE|DELETE)/i.test(s) && !s.includes("sqlite_master") && !s.includes("pragma_"));
    const judgements = reads.filter((s) => s.includes("skill_use_judgements"));
    expect(judgements.length).toBeGreaterThanOrEqual(12);
    for (const sql of judgements) {
      for (const step of plan(h, sql).filter((p) => /^(SCAN|SEARCH) (main\.)?(skill_use_judgements|j)\b/.test(p))) expect(step, sql).toContain("USING");
    }
    for (const sql of reads) {
      for (const step of plan(h, sql).filter((p) => /^SCAN/.test(p) && /device_capture_|skill_suggestion_(tasks|steps)\b/.test(p))) expect.fail(`${step}: ${sql}`);
    }
  });

  it("finds the due and the stopped rows in indexes that hold only those", () => {
    const h = judging();
    const store = new JudgeStore(h.store.connection());
    const seen: string[] = [];
    const db = h.store.connection();
    const prepare = db.prepare.bind(db);
    db.prepare = ((text: string) => (seen.push(text), prepare(text))) as typeof db.prepare;
    store.dueMembers(1);
    store.nextDue([{ teamId: "team-1", userId: "user-a" }], 1);
    store.hasStopped();
    db.prepare = prepare;
    expect(seen.map((sql) => plan(h, sql).join(" | "))).toEqual([
      expect.stringContaining("skill_use_judgements_due (next_at<?)"),
      expect.stringContaining("skill_use_judgements_due (next_at<?)"),
      expect.stringContaining("skill_use_judgements_stopped"),
    ]);
    // Due rows come in the order of the index: no sort of the queue.
    expect(plan(h, seen[1]!).join(" | ")).not.toContain("TEMP B-TREE");
  });
});
