/**
 * The capture history can write a second file, `sessions.db`, beside the old one. The switch is read at start: it names the file
 * that takes the writes, and the other file is attached read-only.
 */

import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceCaptureStore } from "./store.js";

const dirs: string[] = [];
const stores: DeviceCaptureStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folder() {
  const dir = mkdtempSync(path.join(tmpdir(), "sessions-"));
  dirs.push(dir);
  return { dir, old: path.join(dir, "metadata.history.db"), sessions: path.join(dir, "sessions.db") };
}

function open(file: string, sessionsFile = false): DeviceCaptureStore {
  const store = new DeviceCaptureStore(file, { sessionsFile });
  store.init();
  stores.push(store);
  return store;
}

const close = (store: DeviceCaptureStore) => (stores.splice(stores.indexOf(store), 1), store.close());

const query = <T = Record<string, unknown>>(file: string, sql: string): T[] => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
};

const switchRow = (file: string) => query<{ write_file: string; gen: number }>(file, "SELECT write_file, gen FROM device_capture_switch").map((r) => [r.write_file, Number(r.gen)]);
const schema = (file: string) => query<{ name: string }>(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);

describe("the sessions file and its switch", () => {
  it("with the switch off and no sessions file, the folder holds only the old file and nothing is attached", () => {
    const f = folder();
    const store = open(f.old);
    expect(readdirSync(f.dir)).toEqual(["metadata.history.db"]);
    expect((store.connection().prepare("PRAGMA database_list").all() as { name: string }[]).map((r) => r.name)).toEqual(["main"]);
    expect(schema(f.old)).not.toContain("device_capture_switch");
    expect(schema(f.old)).not.toContain("device_capture_turns_open");
  });

  it("with the switch on, the sessions file takes the writes with WAL, full sync and one switch record that a restart keeps", () => {
    const f = folder();
    const store = open(f.old, true);
    const db = store.connection();
    expect((db.prepare("PRAGMA main.journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    expect(Number((db.prepare("PRAGMA main.synchronous").get() as { synchronous: number }).synchronous)).toBe(2);
    expect((db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((r) => r.name === "main")!.file.endsWith("sessions.db")).toBe(true);
    expect(switchRow(f.sessions)).toEqual([["sessions", 1]]);
    expect(schema(f.sessions)).toContain("device_capture_turns_open");
    close(store);
    close(open(f.old, true));
    expect(switchRow(f.sessions)).toEqual([["sessions", 1]]);
  });

  it("each change of the switch makes a new generation, and switching off leaves no commit in the write-ahead log", () => {
    const f = folder();
    open(f.old);
    close(stores[0]!);
    close(open(f.old, true));
    const off = open(f.old);
    expect(switchRow(f.sessions)).toEqual([["old", 2]]);
    expect(existsSync(`${f.sessions}-wal`) ? statSync(`${f.sessions}-wal`).size : 0).toBe(0);
    expect((off.connection().prepare("PRAGMA database_list").all() as { name: string }[]).map((r) => r.name)).toEqual(["main", "other"]);
    close(off);
    close(open(f.old, true));
    expect(switchRow(f.sessions)).toEqual([["sessions", 3]]);
    close(open(f.old, true));
    expect(switchRow(f.sessions)).toEqual([["sessions", 3]]);
  });

  it("the file that does not take the writes refuses every write", () => {
    const f = folder();
    close(open(f.old));
    const on = open(f.old, true);
    expect(() => on.connection().exec("DELETE FROM other.device_capture_blocks")).toThrow(/readonly/);
    close(on);
    const off = open(f.old);
    expect(() => off.connection().exec("DELETE FROM other.device_capture_blocks")).toThrow(/readonly/);
  });

  it("with the switch on, an old file that does not exist is not made", () => {
    const f = folder();
    const store = open(f.old, true);
    expect(existsSync(f.old)).toBe(false);
    expect((store.connection().prepare("PRAGMA database_list").all() as { name: string }[]).map((r) => r.name)).toEqual(["main"]);
  });

  it("a sessions file that a stop left half made is not attached with the switch off, and is completed with it on", () => {
    const f = folder();
    close(open(f.old));
    const half = new DatabaseSync(f.sessions);
    half.exec("CREATE TABLE device_capture_batches (device_id TEXT NOT NULL, batch_id TEXT NOT NULL, stream_id TEXT NOT NULL, user_id TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY (device_id, batch_id))");
    half.close();
    const off = open(f.old);
    expect((off.connection().prepare("PRAGMA database_list").all() as { name: string }[]).map((r) => r.name)).toEqual(["main"]);
    close(off);
    close(open(f.old, true));
    expect(schema(f.sessions)).toContain("device_capture_turns_open");
  });

  it("a write of the old file that a crash left half done is rolled back at the start with the switch on", () => {
    const f = folder();
    close(open(f.old));
    const writer = new DatabaseSync(f.old);
    writer.exec("CREATE TABLE filler (x BLOB)");
    const put = writer.prepare("INSERT INTO filler VALUES (zeroblob(3000))");
    for (let i = 0; i < 200; i++) put.run();
    // A tiny cache makes the open transaction reach the database file, so a copy taken now is what a kill would leave.
    writer.exec("PRAGMA cache_size = 1");
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("UPDATE filler SET x = randomblob(3000)");
    const crashed = folder();
    copyFileSync(f.old, crashed.old);
    copyFileSync(`${f.old}-journal`, `${crashed.old}-journal`);
    writer.exec("ROLLBACK");
    writer.close();

    const store = open(crashed.old, true);
    expect(existsSync(`${crashed.old}-journal`)).toBe(false);
    expect(Number((store.connection().prepare("SELECT COUNT(*) AS n FROM other.filler WHERE x = zeroblob(3000)").get() as { n: number }).n)).toBe(200);
  });
});
