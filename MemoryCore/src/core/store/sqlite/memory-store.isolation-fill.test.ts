/**
 * The start fills empty isolation columns. It finds those rows through an index,
 * so that a start with a cold disk cache does not read every stored message.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VectorStore } from "./memory-store.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const TABLES = ["l1_records", "l0_conversations"] as const;
const COLUMNS = ["team_id", "user_id", "agent_id", "session_id"] as const;

/** Tables of an earlier release: every isolation column takes NULL and there is no index. */
const OLD_SCHEMA = `
  CREATE TABLE l1_records (
    record_id TEXT PRIMARY KEY, content TEXT NOT NULL, type TEXT DEFAULT '', priority INTEGER DEFAULT 50,
    scene_name TEXT DEFAULT '', session_key TEXT DEFAULT '', session_id TEXT, team_id TEXT, user_id TEXT, agent_id TEXT,
    timestamp_str TEXT DEFAULT '', timestamp_start TEXT DEFAULT '', timestamp_end TEXT DEFAULT '',
    created_time TEXT DEFAULT '', updated_time TEXT DEFAULT '', metadata_json TEXT DEFAULT '{}'
  );
  CREATE TABLE l0_conversations (
    record_id TEXT PRIMARY KEY, session_key TEXT NOT NULL, session_id TEXT, team_id TEXT, user_id TEXT, agent_id TEXT,
    role TEXT NOT NULL DEFAULT '', message_text TEXT NOT NULL, recorded_at TEXT DEFAULT '', timestamp INTEGER DEFAULT 0
  );
`;

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "isolation-fill-"));
  file = path.join(dir, "vectors.db");
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function start(): void {
  const store = new VectorStore(file, 0);
  store.init();
  expect(store.isDegraded()).toBe(false);
  store.close();
}

function sql<T>(run: (db: InstanceType<typeof DatabaseSync>) => T): T {
  const db = new DatabaseSync(file);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

/** One row for each column with the given value in that column, and one row with values everywhere. */
function seed(value: (table: string, column: string) => string | null | undefined): void {
  sql((db) => {
    for (const table of TABLES) {
      const insert = db.prepare(`INSERT INTO ${table} (record_id, ${table === "l1_records" ? "content" : "session_key, message_text"}, ${COLUMNS.join(", ")})
        VALUES (?, ${table === "l1_records" ? "'x'" : "'k', 'x'"}, ?, ?, ?, ?)`);
      for (const empty of [...COLUMNS, "none"]) {
        const values = COLUMNS.map((column) => (column === empty ? value(table, column) : `kept-${column}`));
        if (values.includes(undefined)) continue;
        insert.run(`${empty}-${value(table, empty) === null ? "null" : "empty"}`, ...(values as (string | null)[]));
      }
    }
  });
}

function expectFilled(): void {
  sql((db) => {
    for (const table of TABLES) {
      for (const row of db.prepare(`SELECT record_id, ${COLUMNS.join(", ")} FROM ${table}`).all() as Record<string, string>[]) {
        for (const column of COLUMNS) {
          expect(row[column], `${table} ${row.record_id} ${column}`).toBe(row.record_id.startsWith(`${column}-`) ? "default" : `kept-${column}`);
        }
      }
    }
  });
}

describe("empty isolation columns at start", () => {
  it("are filled from '' and, where the column takes it, from NULL", () => {
    start();
    const notNull = sql((db) => new Set(TABLES.flatMap((table) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[])
        .filter((c) => c.notnull).map((c) => `${table}.${c.name}`))));
    seed(() => "");
    seed((table, column) => (notNull.has(`${table}.${column}`) ? undefined : null));
    start();
    expectFilled();
  });

  it("are filled at the first start of a file from before the indexes", () => {
    sql((db) => db.exec(OLD_SCHEMA));
    seed(() => "");
    seed(() => null);
    start();
    expectFilled();
  });

  it("are looked up by index at a later start, without a read of the whole table", () => {
    start();
    seed(() => "");
    start();

    const ran: { statement: string; parameters: unknown[] }[] = [];
    const { exec, prepare } = DatabaseSync.prototype;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: InstanceType<typeof DatabaseSync>, source: string) {
      ran.push({ statement: source, parameters: [] });
      return exec.call(this, source);
    });
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: InstanceType<typeof DatabaseSync>, source: string) {
      const prepared = prepare.call(this, source);
      for (const method of ["run", "all", "get", "iterate"] as const) {
        const real = (prepared[method] as (...args: unknown[]) => unknown).bind(prepared);
        (prepared as unknown as Record<string, unknown>)[method] = (...parameters: unknown[]) => {
          ran.push({ statement: source, parameters });
          return real(...parameters);
        };
      }
      return prepared;
    });
    start();
    vi.restoreAllMocks();

    const onTables = ran.filter((r) => /^\s*(SELECT|UPDATE|DELETE)\b/i.test(r.statement) && /\b(l1_records|l0_conversations)\b/.test(r.statement));
    const fills = onTables.filter((r) => /^\s*UPDATE/.test(r.statement));
    expect(fills.length).toBeGreaterThanOrEqual(8);
    sql((db) => {
      for (const { statement, parameters } of onTables) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...(parameters as string[])) as { detail: string }[]).map((r) => r.detail);
        expect(plan.filter((line) => /^SCAN (l1_records|l0_conversations)\b(?!.*COVERING INDEX)/.test(line)), statement).toEqual([]);
        if (!/^\s*UPDATE/.test(statement)) continue;
        const table = /UPDATE (\w+)/.exec(statement)![1]!;
        expect(plan, statement).toEqual(expect.arrayContaining([
          expect.stringMatching(new RegExp(`^SEARCH ${table} USING INTEGER PRIMARY KEY \\(rowid=\\?\\)`)),
          expect.stringMatching(new RegExp(`^SEARCH ${table} USING (COVERING )?INDEX \\w+ \\(\\w+=\\?\\)`)),
        ]));
      }
    });
  });
});
