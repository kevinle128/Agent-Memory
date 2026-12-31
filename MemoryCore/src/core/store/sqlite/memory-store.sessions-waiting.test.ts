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
const putAs = (id: string, sessionKey: string, at: number, teamId = "team-a", agentId = "agent-a") =>
  store.upsertL0({
    id, sessionKey, sessionId: "s", teamId, agentId, userId: "user-a",
    role: "user", messageText: "I keep a kite in the shed.", recordedAt: new Date(at).toISOString(), timestamp: at,
  }, undefined);
const put = (sessionKey: string, at: number, teamId = "team-a", agentId = "agent-a") => putAs(`${sessionKey}-${at}`, sessionKey, at, teamId, agentId);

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

    const keySql = sql.filter((text) => text.includes("session_key >= ''") || text.includes("session_key > ?"));
    expect(keySql).toHaveLength(2);
    for (const text of keySql) {
      expect(text).toContain("LIMIT 1");
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...(text.includes("?") ? [""] : [])) as Array<{ detail: string }>;
      expect(plan.map((row) => row.detail)).toEqual([expect.stringMatching(/^SEARCH .*COVERING INDEX idx_l0_session/)]);
    }
    const pageSql = sql.find((text) => text.includes("rowid > ?"));
    expect(pageSql).toContain("INDEXED BY idx_l0_session");
    expect(pageSql).toContain("LIMIT 20");
  });

  it("lists a session with an empty key and each other session once", async () => {
    put("b", 1_000);
    put("", 2_000);
    put("a", 3_000);
    put("a", 4_000);

    expect((await store.listL0SessionsWaiting(unread)).map((s) => s.sessionKey)).toEqual(["b", "", "a"]);
  });

  it("gives other work a turn after 50 ms of session reads", async () => {
    for (let i = 0; i < 10; i++) put(`s-${i}`, 1_000 + i);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    let read = 0;
    let readAtTurn: number | undefined;
    setImmediate(() => { readAtTurn = read; });

    const list = await store.listL0SessionsWaiting(() => { read++; clock += 20; return 0; });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(readAtTurn).toBeLessThanOrEqual(3);
    expect(read).toBe(10);
    expect(list).toHaveLength(10);
  });

  it("gives other work a turn while one session has many messages", async () => {
    for (let i = 0; i < 1_000; i++) put("long", 1_000 + i);
    put("other", 10_000);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const db = store.getRawDb();
    const prepare = db.prepare.bind(db);
    let pages = 0;
    let pagesAtTurn: number | undefined;
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("rowid > ?")) {
        const all = statement.all.bind(statement);
        statement.all = ((...args: never[]) => {
          pages += 1;
          clock += 20;
          return all(...args);
        }) as typeof statement.all;
      }
      return statement;
    }) as typeof db.prepare;
    setImmediate(() => { pagesAtTurn = pages; });

    const list = await store.listL0SessionsWaiting(unread);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(pagesAtTurn).toBeGreaterThan(0);
    expect(pagesAtTurn).toBeLessThan(pages);
    expect(pages).toBe(52);
    expect(list.map((s) => s.sessionKey)).toEqual(["long", "other"]);
  });

  it("pauses repeatedly while reading pages", async () => {
    for (let i = 0; i < 1_000; i++) put("long", 1_000 + i);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const db = store.getRawDb();
    const prepare = db.prepare.bind(db);
    let readsInRound = 0;
    const readsPerRound: number[] = [];
    let finished = false;
    const countRound = () => {
      readsPerRound.push(readsInRound);
      readsInRound = 0;
      if (!finished) setImmediate(countRound);
    };
    setImmediate(countRound);
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("rowid > ?")) {
        const all = statement.all.bind(statement);
        statement.all = ((...args: never[]) => {
          readsInRound += 1;
          clock += 20;
          return all(...args);
        }) as typeof statement.all;
      }
      return statement;
    }) as typeof db.prepare;

    const list = await store.listL0SessionsWaiting(unread);
    finished = true;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(Math.max(...readsPerRound)).toBeLessThanOrEqual(3);
    expect(readsPerRound.length).toBeGreaterThan(2);
    expect(readsPerRound.reduce((sum, reads) => sum + reads, 0)).toBe(51);
    expect(list).toHaveLength(1);
  });

  it("keeps the present list and first unread message", async () => {
    for (let i = 0; i < 25; i++) put("paged", 5_000 - i);
    put("paged", 1_000);
    put("", 2_000);
    putAs("tie-1", "ties", 3_000, "team-low", "agent-low");
    putAs("tie-2", "ties", 3_000, "team-high", "agent-high");
    putAs("rewrite", "rewritten", 4_000);
    putAs("rewrite", "rewritten", 6_000);
    const cursors: Record<string, number> = { paged: 4_000, rewritten: 5_000 };
    const db = store.getRawDb();
    const sessionKeys = db.prepare("SELECT session_key FROM l0_conversations GROUP BY session_key").all() as Array<{ session_key: string }>;
    const expected = sessionKeys.flatMap(({ session_key }) => {
      const after = cursors[session_key] ?? 0;
      const row = db.prepare(`SELECT team_id, agent_id, recorded_at FROM l0_conversations WHERE session_key = ? AND recorded_at > ? ORDER BY recorded_at ASC, rowid ASC LIMIT 1`).get(session_key, new Date(after).toISOString()) as { team_id: string; agent_id: string; recorded_at: string } | undefined;
      return row ? [{ recordedAt: row.recorded_at, session: { sessionKey: session_key, teamId: row.team_id || undefined, agentId: row.agent_id || "" } }] : [];
    }).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)).map(({ session }) => session);

    expect(await store.listL0SessionsWaiting((key) => cursors[key] ?? 0)).toEqual(expected);
    expect(expected).toHaveLength(4);
  });

  it("leaves a message without a recording time out after a cursor", async () => {
    put("nullable", 1_000);
    store.getRawDb().prepare("UPDATE l0_conversations SET recorded_at = NULL WHERE record_id = ?").run("nullable-1000");

    expect(await store.listL0SessionsWaiting(() => 500)).toEqual([]);
    expect(await store.listL0SessionsWaiting(unread)).toEqual([
      { sessionKey: "nullable", teamId: "team-a", agentId: "agent-a" },
    ]);
  });

  it("continues when a session changes between pages", async () => {
    for (let i = 0; i < 20; i++) putAs(`target-first-${i}`, "target", 2_000 + i);
    putAs("target-unread", "target", 1_000);
    for (let i = 0; i < 19; i++) putAs(`target-later-${i}`, "target", 3_000 + i);
    put("other", 10_000);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const db = store.getRawDb();
    const prepare = db.prepare.bind(db);
    let changed = false;
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("rowid > ?")) {
        const all = statement.all.bind(statement);
        statement.all = ((...args: never[]) => {
          const rows = all(...args) as Array<{ rowid: number }>;
          if (!changed && rows.length === 20) {
            changed = true;
            const firstUnread = db.prepare("SELECT rowid FROM l0_conversations WHERE session_key = ? AND recorded_at = ?").get("target", new Date(1_000).toISOString()) as { rowid: number };
            db.prepare("DELETE FROM l0_conversations WHERE rowid = ?").run(firstUnread.rowid);
            putAs("target-arrived", "target", 500, "team-new", "agent-new");
            clock = 60;
          }
          return rows;
        }) as typeof statement.all;
      }
      return statement;
    }) as typeof db.prepare;

    const list = await store.listL0SessionsWaiting(unread);

    expect(changed).toBe(true);
    expect(list.map((s) => s.sessionKey)).toEqual(["target", "other"]);
    expect(list[0]).toEqual({ sessionKey: "target", teamId: "team-new", agentId: "agent-new" });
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
