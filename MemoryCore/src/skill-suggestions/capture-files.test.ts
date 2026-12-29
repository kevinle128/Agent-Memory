/**
 * The state of the search follows the capture file that takes the writes. With the second file on, only the start time comes
 * over from the history file; with it off, the history file gets no new table.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { sessionsDbPath } from "../device-capture/store.js";
import { readSkillSuggestions } from "./read.js";
import { SkillSuggestionStore } from "./store.js";
import { IDLE_MS, oneTurn, setup, T0, USER } from "./test-support.js";
import { startSkillSuggestions } from "./worker.js";

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0).reverse()) close();
});

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const tables = (h: ReturnType<typeof setup>) =>
  (h.store.connection().prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name LIKE 'skill_suggestion_%'").all() as { name: string }[]).map((t) => t.name);

describe("the search over two capture files", () => {
  it("keeps its start time after the switch and reads the whole session from both files", async () => {
    const before = setup();
    const worker = before.start();
    await before.ingest(oneTurn("t1", "ag1", 1, {}, "first question"));
    before.store.connection().exec(
      "INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind) VALUES ('old-task', 'team-1', 'user-a', 'sess-ag1', 'sess-ag1', 'from before', '[]', 'done', 'fix')",
    );
    before.store.connection().exec(
      "INSERT INTO skill_suggestion_groups (group_id, team_id, sessions) VALUES ('old-group', 'team-1', 2); INSERT INTO skill_suggestion_group_members (task_id, group_id, team_id) VALUES ('old-task', 'old-group', 'team-1'), ('old-task-of-another-session', 'old-group', 'team-1')",
    );
    worker.stop();
    before.store.close();
    const history = sha(before.file);

    const h = setup({ dir: before.dir, sessionsFile: true });
    open.push(h.cleanup);
    h.clock.now = T0 + 3_600_000;
    const next = h.start();
    open.push(() => next.stop());
    const own = new SkillSuggestionStore(h.store.connection());
    // A session that began before the switch is not taken as one from before the search was turned on.
    expect(own.firstStartedAt()).toBe(T0);
    await h.ingest(oneTurn("t2", "ag1", 4, { ended_at: T0 + 2000 }, "second question"));
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting" });
    h.clock.now += IDLE_MS;
    await next.runDue();
    const items = h.runs.flatMap((s) => s.teams.flatMap((t) => t.items.filter((i) => i.type === "user_message").map((i) => i.text)));
    expect(items).toEqual(["first question", "second question"]);
    const read = await readSkillSuggestions({ capture: h.store, store: own, team: async () => ({ wasOn: () => true }) }, USER.userId, "team-1", "sess-ag1");
    expect(read.tasks).toEqual([]);
    expect([own.groupOf("old-task"), own.group("old-group")]).toEqual([undefined, undefined]);
    expect(sha(before.file)).toBe(history);
  });

  it("does not start with the switch off when the history file has no tables of it", () => {
    const h = setup();
    open.push(h.cleanup);
    const warnings: string[] = [];
    const worker = startSkillSuggestions(true, { capture: h.store, run: async () => {}, team: async () => ({ on: true, wasOn: () => true }), analysisModels: async () => ({}), now: () => h.clock.now, log: { warn: (m) => warnings.push(m) } });
    expect(worker).toBeNull();
    expect(tables(h)).toEqual([]);
    expect(h.store.onTurnsChanged).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining("not started")]);
  });

  it("starts with the switch on in a new file, and writes nothing beside it", () => {
    const h = setup({ sessionsFile: true });
    open.push(h.cleanup);
    const worker = startSkillSuggestions(true, { capture: h.store, run: async () => {}, team: async () => ({ on: true, wasOn: () => true }), analysisModels: async () => ({}), now: () => h.clock.now, log: { warn: () => {} } });
    open.push(() => worker!.stop());
    expect(worker).not.toBeNull();
    expect(tables(h).length).toBeGreaterThan(0);
    expect([existsSync(sessionsDbPath(h.file)), existsSync(h.file)]).toEqual([true, false]);
  });
});
