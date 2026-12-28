/**
 * The start removes the chunks of a blob that was never marked stored. It walks
 * the primary key from blob to blob, because the chunks of stored blobs are many.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeviceCaptureStore } from "./store.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const CHUNKS = "device_capture_git_blob_chunks";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "left-chunks-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function start(name: string, sessionsFile = false): void {
  const store = new DeviceCaptureStore(path.join(dir, name), { sessionsFile });
  store.init();
  store.close();
}

function seed(name: string, blobs: { sha256: string; chunks: number; stored: boolean }[]): void {
  const db = new DatabaseSync(path.join(dir, name));
  db.exec("BEGIN");
  const chunk = db.prepare(`INSERT INTO ${CHUNKS} (sha256, idx, off, len, data) VALUES (?, ?, ?, 1, x'00')`);
  for (const blob of blobs) {
    for (let i = 0; i < blob.chunks; i++) chunk.run(blob.sha256, i, i);
    if (blob.stored) db.prepare("INSERT INTO device_capture_git_blobs (sha256, size, total) VALUES (?, ?, ?)").run(blob.sha256, blob.chunks, blob.chunks);
  }
  db.exec("COMMIT");
  db.close();
}

function chunkCounts(name: string): Record<string, number> {
  const db = new DatabaseSync(path.join(dir, name));
  const rows = db.prepare(`SELECT sha256, count(*) AS n FROM ${CHUNKS} GROUP BY sha256`).all() as { sha256: string; n: number }[];
  db.close();
  return Object.fromEntries(rows.map((r) => [r.sha256, r.n]));
}

/** Starts the store and returns how many rows its reads of the chunks table gave, with the plan of each statement on it. */
function measuredStart(name: string): { rows: number; plans: string[] } {
  const statements: string[] = [];
  let rows = 0;
  const prepare = DatabaseSync.prototype.prepare;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: InstanceType<typeof DatabaseSync>, source: string) {
    const statement = prepare.call(this, source);
    if (source.includes(`FROM ${CHUNKS}`)) {
      statements.push(source);
      for (const method of ["all", "get"] as const) {
        const real = statement[method].bind(statement) as (...args: unknown[]) => unknown;
        (statement as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
          const out = real(...args);
          rows += Array.isArray(out) ? out.length : out === undefined ? 0 : 1;
          return out;
        };
      }
    }
    return statement;
  });
  start(name);
  vi.restoreAllMocks();
  const db = new DatabaseSync(path.join(dir, name));
  const plans = statements.flatMap((s) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${s}`).all(...Array<string>(s.split("?").length - 1).fill("a")) as { detail: string }[]).map((r) => r.detail));
  db.close();
  return { rows, plans };
}

describe("left blob chunks at start", () => {
  it("are removed with one index step for each blob, however many chunks a blob has", () => {
    const visited = [20, 2000].map((chunks) => {
      const name = `${chunks}.db`;
      start(name);
      seed(name, [{ sha256: "a", chunks, stored: true }, { sha256: "b", chunks, stored: false }, { sha256: "c", chunks, stored: true }, { sha256: "", chunks: 2, stored: false }]);
      const { rows, plans } = measuredStart(name);
      expect(chunkCounts(name)).toEqual({ a: chunks, c: chunks });
      expect(plans.filter((line) => line.startsWith(`SCAN ${CHUNKS}`))).toEqual([]);
      return rows;
    });
    expect(visited).toEqual([4, 4]);
  });

  it("are removed from the file that takes the writes and left in the attached file", () => {
    start("capture.db");
    start("capture.db", true);
    seed("sessions.db", [{ sha256: "new", chunks: 2, stored: false }]);
    seed("capture.db", [{ sha256: "old2", chunks: 2, stored: false }]);
    start("capture.db", true);
    expect(chunkCounts("sessions.db")).toEqual({});
    expect(chunkCounts("capture.db")).toEqual({ old2: 2 });
  });
});
