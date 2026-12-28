/**
 * One process has the data of Core open at a time. The lock is an exclusive transaction on a small SQLite file of its own in the
 * data folder: the kernel drops it when the process ends, also after a kill, so no owner row and no heartbeat are needed. Nothing
 * is ever written to the file.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const nodeRequire = createRequire(import.meta.url);
const LOCK_FILE = "core.lock.db";
const RETRY_MS = 100;
const SQLITE_BUSY = 5;

export interface DataLock {
  release(): void;
}

/** Takes the lock of `dataDir`, and waits while another process has it. Null when `giveUp` says so before the lock is free. */
export async function acquireDataLock(dataDir: string, giveUp: () => boolean = () => false, onWait?: () => void): Promise<DataLock | null> {
  const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, LOCK_FILE));
  for (let waited = false; !giveUp(); waited = true) {
    try {
      // Nothing is written, so no journal file is needed beside the lock file. The setting reads the file, so it can be busy too.
      db.exec("PRAGMA journal_mode = MEMORY");
      db.exec("BEGIN EXCLUSIVE");
      return { release: () => db.close() };
    } catch (err) {
      if ((err as { errcode?: number }).errcode !== SQLITE_BUSY) {
        db.close();
        throw err;
      }
    }
    if (!waited) onWait?.();
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
  db.close();
  return null;
}
