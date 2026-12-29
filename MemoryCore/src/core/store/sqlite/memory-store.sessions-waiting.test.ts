/**
 * The list of sessions that have a message after their L1 cursor.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VectorStore } from "./memory-store.js";

let dir: string;
let store: VectorStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-waiting-"));
  store = new VectorStore(path.join(dir, "v.db"), 0);
  store.init();
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A message of `sessionKey` that was recorded `at` ms after the epoch. */
const put = (sessionKey: string, at: number, teamId = "team-a", agentId = "agent-a") =>
  store.upsertL0({
    id: `${sessionKey}-${at}`, sessionKey, sessionId: "s", teamId, agentId, userId: "user-a",
    role: "user", messageText: "I keep a kite in the shed.", recordedAt: new Date(at).toISOString(), timestamp: at,
  }, undefined);

const unread = () => 0;

describe("listL0SessionsWaiting", () => {
  it("lists only sessions with a message after their cursor", async () => {
    put("all-read", 1_000);
    put("part-read", 2_000);
    put("part-read", 3_000);
    put("no-cursor", 4_000);
    const cursors: Record<string, number> = { "all-read": 1_000, "part-read": 2_000 };

    const list = await store.listL0SessionsWaiting((key) => cursors[key] ?? 0);

    expect(list.map((s) => s.sessionKey)).toEqual(["part-read", "no-cursor"]);
  });

  it("gives the team and agent of the first unread message", async () => {
    put("moved", 1_000, "team-read", "agent-read");
    put("moved", 2_000, "team-first", "agent-first");
    put("moved", 3_000, "team-later", "agent-later");

    expect(await store.listL0SessionsWaiting(() => 1_000)).toEqual([
      { sessionKey: "moved", teamId: "team-first", agentId: "agent-first" },
    ]);
  });

  it("puts the session with the oldest unread message first", async () => {
    put("a-newest", 3_000);
    put("b-oldest-read", 100);
    put("b-oldest-read", 4_000);
    put("c-oldest", 2_000);

    const list = await store.listL0SessionsWaiting((key) => (key === "b-oldest-read" ? 100 : 0));

    expect(list.map((s) => s.sessionKey)).toEqual(["c-oldest", "a-newest", "b-oldest-read"]);
  });

  it("reads one session key at a time, from the session index alone", async () => {
    put("one", 1_000);
    const db = store.getRawDb();
    const prepare = vi.spyOn(db, "prepare");
    await store.listL0SessionsWaiting(unread);
    const sql = prepare.mock.calls.map(([text]) => text);
    prepare.mockRestore();

    expect(sql).toHaveLength(2);
    for (const text of sql) {
      expect(text).toContain("LIMIT 1");
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...(text.includes("?") ? [""] : [])) as Array<{ detail: string }>;
      expect(plan.map((row) => row.detail)).toEqual([expect.stringMatching(/^SEARCH .*COVERING INDEX idx_l0_session/)]);
    }
  });

  it("lists a session with an empty key and each other session once", async () => {
    put("b", 1_000);
    put("", 2_000);
    put("a", 3_000);
    put("a", 4_000);

    expect((await store.listL0SessionsWaiting(unread)).map((s) => s.sessionKey)).toEqual(["b", "", "a"]);
  });

  it("gives other work a turn after 100 sessions", async () => {
    for (let i = 0; i < 150; i++) put(`s-${i}`, 1_000 + i);
    let read = 0;
    let readAtTurn: number | undefined;
    setImmediate(() => { readAtTurn = read; });

    const list = await store.listL0SessionsWaiting(() => { read++; return 0; });

    expect(readAtTurn).toBe(100);
    expect(list).toHaveLength(150);
  });

  it("throws when a read fails", async () => {
    store.getRawDb().exec("DROP TABLE l0_conversations");
    await expect(store.listL0SessionsWaiting(unread)).rejects.toThrow("no such table");
  });

  it("throws when the store is degraded", async () => {
    put("one", 1_000);
    (store as unknown as { degraded: boolean }).degraded = true;
    await expect(store.listL0SessionsWaiting(unread)).rejects.toThrow("degraded");
  });
});
