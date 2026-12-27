/** What `init` does to a capture file that exists: it runs on every start of Core, while nothing else is served. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceCaptureStore } from "./store.js";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "store-start-"));
  file = path.join(dir, "capture.history.db");
  const store = new DeviceCaptureStore(file);
  store.init();
  store.close();
  // Two blobs that are stored, two whose chunks a crash left without the mark.
  const db = new DatabaseSync(file);
  const chunk = db.prepare("INSERT INTO device_capture_git_blob_chunks (sha256, idx, off, len, data) VALUES (?, ?, ?, 1, x'00')");
  for (const sha of ["stored-1", "left-1", "stored-2", "left-2"]) for (let i = 0; i < 3; i++) chunk.run(sha, i, i);
  for (const sha of ["stored-1", "stored-2"]) db.prepare("INSERT INTO device_capture_git_blobs (sha256, size, total) VALUES (?, 3, 3)").run(sha);
  db.close();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("init on an existing file", () => {
  it("removes the chunks of blobs that were never stored and keeps the others", () => {
    const store = new DeviceCaptureStore(file);
    store.init();
    const left = store.connection().prepare("SELECT sha256, COUNT(*) AS n FROM device_capture_git_blob_chunks GROUP BY sha256").all();
    store.close();
    expect(left.map((r) => ({ ...r }))).toEqual([{ sha256: "stored-1", n: 3 }, { sha256: "stored-2", n: 3 }]);
  });

  it("reads no table that holds bodies row by row", () => {
    const statements: string[] = [];
    const { exec, prepare } = DatabaseSync.prototype;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) { statements.push(sql); return exec.call(this, sql); });
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) { statements.push(sql); return prepare.call(this, sql); });
    const store = new DeviceCaptureStore(file);
    store.init();
    vi.restoreAllMocks();
    const db = store.connection();
    const queries = statements.filter((sql) => /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(sql));
    expect(queries.some((sql) => sql.includes("device_capture_git_blob_chunks"))).toBe(true);
    const scans = queries.flatMap((sql) => {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) ?? []).length).fill(1)) as { detail: string }[];
      return plan.filter((p) => /^SCAN (device_capture_rows|device_capture_git|device_capture_git_blob_chunks|device_capture_parts)\b(?!.*COVERING INDEX)/.test(p.detail)).map((p) => `${p.detail}: ${sql}`);
    });
    store.close();
    expect(scans).toEqual([]);
  });
});
