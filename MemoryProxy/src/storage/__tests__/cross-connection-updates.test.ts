/**
 * Two pods of a rolling update share one SQLite file. Each test opens two independent
 * connections (and, for the repo, a second copy of the module with its own in-process locks),
 * which is what two processes look like.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStorage } from "../sqlite-storage.js";
import { MemoryStorage } from "../memory-storage.js";
import {
  advanceCursor, bindSession, getBinding, getCursor, rebindSession, sessionBindingKey, touchBinding,
} from "../../subscription-pool/binding-store.js";
import type { KvBindingRepo as KvBindingRepoType } from "../../db/kv-binding-repo.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

let dir: string;
let dbs: Array<{ close(): void }> = [];
function open(): SqliteStorage {
  const db = new Database(path.join(dir, "proxy.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 2000");
  dbs.push(db);
  return new SqliteStorage(db);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "xconn-"));
});
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function twoRepos(): Promise<{ a: KvBindingRepoType; b: KvBindingRepoType; storage: SqliteStorage }> {
  const storageA = open();
  const storageB = open();
  const { KvBindingRepo: RepoA } = await import("../../db/kv-binding-repo.js");
  vi.resetModules(); // a fresh module copy has its own per-key locks, like a second process
  const { KvBindingRepo: RepoB } = await import("../../db/kv-binding-repo.js");
  return { a: new RepoA(storageA), b: new RepoB(storageB), storage: storageA };
}

describe("KvBindingRepo across two connections", () => {
  it("touchLastSeen of one pod keeps the team change another pod wrote", async () => {
    const { a, b } = await twoRepos();
    await a.putBinding("sp", "s1", { outcome: "initialized", userId: "u", teamId: "team-0", agentId: "ag" });
    for (let i = 1; i <= 50; i++) {
      const touch = () => a.touchLastSeen("sp", "s1");
      const change = () => b.putBinding("sp", "s1", { outcome: "initialized", userId: "u", teamId: `team-${i}`, agentId: "ag" });
      // Both start orders: the touch of the old pod can read before and write after the change.
      await Promise.all(i % 2 ? [touch(), change()] : [change(), touch()]);
      expect((await a.getBinding("sp", "s1"))?.teamId).toBe(`team-${i}`);
    }
  });

  it("putBinding keeps created_at and touchLastSeen moves only last_seen", async () => {
    const { a, b, storage } = await twoRepos();
    await a.putBinding("sp", "s1", { outcome: "initialized", teamId: "t1" });
    const read = async () => {
      const names = await storage.listNames("");
      const raw = await storage.getJSON<{ created_at: number; last_seen: number; teamId: string }>(names.find((n) => n.endsWith("binding.json"))!);
      return raw!;
    };
    const first = await read();
    await new Promise((r) => setTimeout(r, 5));
    await b.touchLastSeen("sp", "s1");
    const touched = await read();
    expect(touched.teamId).toBe("t1");
    expect(touched.created_at).toBe(first.created_at);
    expect(touched.last_seen).toBeGreaterThan(first.last_seen);
    await b.putBinding("sp", "s1", { outcome: "initialized", teamId: "t2" });
    expect((await read()).created_at).toBe(first.created_at);
  });

  it("touchLastSeen on a missing binding writes nothing", async () => {
    const { a, storage } = await twoRepos();
    await a.touchLastSeen("sp", "none");
    expect(await storage.listNames("")).toEqual([]);
  });
});

describe("round-robin cursor across two connections", () => {
  it("a stale advance does not move the cursor back", async () => {
    const a = open();
    const b = open();
    await advanceCursor(a, "sp", "codex", "g", 0, 1);
    await advanceCursor(b, "sp", "codex", "g", 1, 2);
    await advanceCursor(a, "sp", "codex", "g", 1, 3); // read the old value 1; the cursor is 2 now
    expect(await getCursor(b, "sp", "codex", "g")).toBe(2);
  });

  it("two requests that read the same cursor leave one winner", async () => {
    const a = open();
    const b = open();
    await Promise.all([advanceCursor(a, "sp", "codex", "g", 0, 1), advanceCursor(b, "sp", "codex", "g", 0, 2)]);
    expect([1, 2]).toContain(await getCursor(a, "sp", "codex", "g"));
  });
});

describe("session binding across two connections", () => {
  const NOW = 1_800_000_000_000;
  const key = sessionBindingKey("sp", "codex", "s1");

  it("a touch from one pod keeps the account that another pod switched to", async () => {
    const a = open();
    const b = open();
    await bindSession(a, key, "acc-1", NOW);
    await rebindSession(b, key, "acc-2", NOW + 1_000); // a /sub switch through the other pod
    await touchBinding(a, key, NOW + 2_000); // the refresh read acc-1 before the switch
    const stored = await getBinding(a, key, NOW + 2_000);
    expect(stored?.account_id).toBe("acc-2");
    expect(stored?.last_used_at).toBe(NOW + 2_000);
  });

  it("a touch does not bring back a binding that is gone", async () => {
    const a = open();
    await touchBinding(a, key, NOW);
    expect(await getBinding(a, key, NOW)).toBeNull();
  });
});

describe("deleteBinding on a backend without transactions", () => {
  it("is not undone by a touchLastSeen that was started before it", async () => {
    const { KvBindingRepo } = await import("../../db/kv-binding-repo.js");
    // The delete arrives at every point of the touch: before its read, between read and write, after.
    for (let ticks = 0; ticks <= 6; ticks++) {
      const repo = new KvBindingRepo(new MemoryStorage());
      await repo.putBinding("sp", "s1", { outcome: "initialized", teamId: "t" });
      const touch = repo.touchLastSeen("sp", "s1");
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      await Promise.all([touch, repo.deleteBinding("sp", "s1")]);
      expect(await repo.getBinding("sp", "s1"), `delete after ${ticks} ticks`).toBeNull();
    }
  });
});
