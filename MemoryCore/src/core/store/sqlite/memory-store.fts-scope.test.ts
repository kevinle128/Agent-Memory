/**
 * A keyword search with an isolation filter returns the best rows of that scope, and never a row of another one.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { VectorStore, buildFtsQuery } from "./memory-store.js";
import { rowMatchesIsolation } from "../types.js";
import type { IsolationFilter } from "../types.js";
import { buildIsolationWhere } from "../isolation.js";

const TEXT = "deploy the memory proxy";
const QUERY = buildFtsQuery(TEXT)!;
// Longer, so it ranks below the bare text.
const LONG = `${TEXT} with a long note about many other unrelated things of this week`;

type Scope = { teamId: string; userId: string; agentId: string; sessionId: string; taskId: string; sessionKey: string };
const ME: Scope = { teamId: "t", userId: "me", agentId: "a", sessionId: "s", taskId: "k", sessionKey: "sk" };

let dir: string;
let store: VectorStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fts-scope-"));
  store = new VectorStore(path.join(dir, "v.db"), 0);
  store.init();
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const layers = [
  {
    name: "L1",
    fts: "l1_fts",
    put: (id: string, content: string, scope: Scope) =>
      store.upsertL1({ id, content, type: "episodic", priority: 50, scene_name: "", source_message_ids: [], metadata: {},
        timestamps: [], createdAt: "", updatedAt: "", ...scope } as never, undefined),
    search: (limit: number, filter?: IsolationFilter) => store.searchL1Fts(QUERY, limit, filter).map((r) => r.record_id),
  },
  {
    name: "L0",
    fts: "l0_fts",
    put: (id: string, content: string, scope: Scope) =>
      store.upsertL0({ id, messageText: content, role: "user", recordedAt: "2026-01-01T00:00:00.000Z", timestamp: 1, ...scope }, undefined),
    search: (limit: number, filter?: IsolationFilter) => store.searchL0Fts(QUERY, limit, filter).map((r) => r.record_id),
  },
];

describe.each(layers)("$name keyword search", ({ fts, put, search }) => {
  const db = () => (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;

  it("finds the rows of the scope when many rows of another user rank higher", () => {
    for (let i = 0; i < 100; i++) put(`other-${i}`, TEXT, { ...ME, userId: "other" });
    for (let i = 0; i < 5; i++) put(`own-${i}`, LONG, ME);
    expect(search(5, { teamId: "t", userId: "me", agentId: "a" }).sort()).toEqual([0, 1, 2, 3, 4].map((i) => `own-${i}`));
  });

  it("accepts the same rows as the isolation check, for each combination of filter fields", () => {
    const fields = Object.keys(ME) as Array<keyof Scope>;
    const column: Record<keyof Scope, string> = { teamId: "team_id", userId: "user_id", agentId: "agent_id", sessionId: "session_id", taskId: "task_id", sessionKey: "session_key" };
    let scopes: Array<Partial<Scope>> = [{}];
    let filters: IsolationFilter[] = [{}];
    for (const f of fields) {
      scopes = scopes.flatMap((s) => ["x", "default"].map((v) => ({ ...s, [f]: v })));
      filters = filters.flatMap((s) => [s, { ...s, [f]: "x" }, { ...s, [f]: "default" }]);
    }
    const rows = scopes.map((scope, i) => {
      put(`r-${i}`, TEXT, scope as Scope);
      return { id: `r-${i}`, row: Object.fromEntries(fields.map((f) => [column[f], scope[f]!])) };
    });
    for (const filter of filters) {
      const expected = rows.filter((r) => rowMatchesIsolation(r.row, filter)).map((r) => r.id).sort();
      expect(search(rows.length, filter).sort(), JSON.stringify(filter)).toEqual(expected);
      // The statement clause alone, without the second check of each returned row.
      const where = buildIsolationWhere(filter, `${fts}.`);
      const raw = db().prepare(`SELECT record_id FROM ${fts} ${where.clause ? `WHERE ${where.clause}` : ""}`).all(...where.params);
      expect(raw.map((r) => r.record_id as string).sort(), JSON.stringify(filter)).toEqual(expected);
    }
  });

  it("follows a memory that moves to another user", () => {
    put("m", TEXT, { ...ME, userId: "a-user" });
    put("m", TEXT, { ...ME, userId: "b-user" });
    expect(search(5, { userId: "a-user" })).toEqual([]);
    expect(search(5, { userId: "b-user" })).toEqual(["m"]);
    expect(db().prepare(`SELECT team_id, user_id, agent_id, session_id, task_id, session_key FROM ${fts}`).all()).toEqual([
      { team_id: "t", user_id: "b-user", agent_id: "a", session_id: "s", task_id: "k", session_key: "sk" },
    ]);
  });

  it("never shows a moved memory to its old user when the text index write fails", () => {
    put("m", TEXT, { ...ME, userId: "a-user" });
    const broken = { run: () => { throw new Error("index write failed"); } };
    const layer = fts === "l1_fts" ? "L1" : "L0";
    Object.assign(store, { [`stmt${layer}FtsDelete`]: broken, [`stmt${layer}FtsDeleteRowid`]: broken });
    put("m", TEXT, { ...ME, userId: "b-user" });
    // The text index still names the old user.
    expect(db().prepare(`SELECT user_id FROM ${fts}`).all()).toEqual([{ user_id: "a-user" }]);
    expect(search(5, { userId: "a-user" })).toEqual([]);
    // Accepted: the new user does not find it by text until the index row is written again.
    expect(search(5, { userId: "b-user" })).toEqual([]);
  });

  it("fills the limit with valid rows when stale text index rows of moved memories rank higher", () => {
    for (let i = 0; i < 3; i++) put(`moved-${i}`, TEXT, { ...ME, userId: "a-user" });
    put("own", LONG, { ...ME, userId: "a-user" });
    const broken = { run: () => { throw new Error("index write failed"); } };
    const layer = fts === "l1_fts" ? "L1" : "L0";
    Object.assign(store, { [`stmt${layer}FtsDelete`]: broken, [`stmt${layer}FtsDeleteRowid`]: broken });
    for (let i = 0; i < 3; i++) put(`moved-${i}`, TEXT, { ...ME, userId: "b-user" });
    expect(search(1, { userId: "a-user" })).toEqual(["own"]);
  });

  it("does not return a text index row to a filtered search when its record is gone", () => {
    put("m", TEXT, ME);
    db().exec(`DELETE FROM ${fts === "l1_fts" ? "l1_records" : "l0_conversations"}`);
    expect(search(5, { userId: "me" })).toEqual([]);
    expect(search(5)).toEqual(["m"]);
  });

  it("returns the same rows in the same order for a search without a filter", () => {
    put("long", LONG, ME);
    put("short", TEXT, { ...ME, userId: "other" });
    put("middle", `${TEXT} today again`, ME);
    expect(search(2)).toEqual(["short", "middle"]);
    expect(search(5)).toEqual(["short", "middle", "long"]);
  });
});
