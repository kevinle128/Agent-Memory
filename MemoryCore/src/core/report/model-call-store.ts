/** Model calls in an own file, secrets masked; each record names whose text it holds, so that a deletion reaches it. */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, statfsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";

import { mask } from "../../skill-judge/mask.js";
import type { Logger } from "../types.js";
import type {
  LlmCallStore, ModelCallDeletion, ModelCallDeletionOptions, ModelCallMark, ModelCallOwner, ModelCallRecord,
} from "./llm-call-types.js";

const require = createRequire(import.meta.url);

export const MODEL_CALLS_FILE = "model-calls.db";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS model_calls (
    id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, stage TEXT NOT NULL, model TEXT NOT NULL, duration_ms INTEGER NOT NULL,
    team_id TEXT NOT NULL, user_id TEXT NOT NULL, system_sha TEXT NOT NULL, prompt BLOB NOT NULL, answer BLOB NOT NULL,
    max_output_tokens INTEGER, thinking TEXT, tokens_in INTEGER, tokens_out INTEGER, tokens_thinking INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_model_calls_stage ON model_calls(stage, created_at_ms);
  CREATE INDEX IF NOT EXISTS idx_model_calls_team ON model_calls(team_id);
  CREATE INDEX IF NOT EXISTS idx_model_calls_user ON model_calls(user_id);
  CREATE INDEX IF NOT EXISTS idx_model_calls_system ON model_calls(system_sha);
  CREATE TABLE IF NOT EXISTS model_call_sessions (
    call_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (call_id, user_id, session_id)
  );
  CREATE INDEX IF NOT EXISTS idx_model_call_sessions_session ON model_call_sessions(session_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_model_call_sessions_user ON model_call_sessions(user_id);
  CREATE TABLE IF NOT EXISTS model_call_texts (sha256 TEXT PRIMARY KEY, text TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS model_call_deleted (
    kind TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, PRIMARY KEY (kind, id, user_id)
  );
`;

/** A deletion takes this many records, then lets other work run: one team can have gigabytes. */
const PART = 200;
/** A full disk would stop the main database, so the records stop well before. */
const MIN_FREE_BYTES = 20 * 1024 ** 3;
const DISK_LOOK_MS = 60_000;
/** Core does no other work during a write, so one that takes longer is said. */
const SLOW_WRITE_MS = 50;
/** One state for each folder: a gateway opens one file through two stores, and the log says each change once. */
const disks = new Map<string, { low: boolean; seenAt: number }>();
const keyOf = (kind: ModelCallDeletion, id: string, userId = ""): string => JSON.stringify([kind, id, userId]);
const codeOf = (e: unknown): string => (e as { code?: string })?.code ?? (e as Error)?.name ?? "unknown";

/** A message id in its two forms, or a git or file hash: words that the mask would take for keys. */
const KEPT = /(?<![\w-])(?:l0-[0-9a-f]{40}|l0_([\w:.-]{1,200})_\d{13}_\d+_[0-9a-f]{6}|[0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?![\w-])/g;
/** A line that says this before a hex word can hold a key in the place of a hash. */
const NAMES_A_SECRET = /key|token|secret|passw|_pass\b|\bpass\b|pwd|credential|auth(?!or(?!iz))|cookie|signature|mật khẩu|(?:^|\s)(?:-u|--user)\s/i;

const unmasked = (text: string): boolean => mask(text) === text;

/** The text without its secrets; message ids and hashes stay. */
export function maskKeepingIds(text: string): string {
  // The sign must be long enough for each mask that reads a value, and must not be in the text.
  let sign = "keptword";
  while (text.includes(sign)) sign += "k";
  const kept: string[] = [];
  const marked = text.replace(KEPT, (word: string, session: string | undefined, at: number) => {
    if (session !== undefined) {
      // The session part of an id can be a key; `_` would hide its start from the masks.
      if (!unmasked(session) || !unmasked(session.replace(/[_.]/g, " "))) return word;
    } else if (!word.startsWith("l0-")) {
      // `key@host` in an address, or a line that names a secret.
      if (text[at + word.length] === "@" || NAMES_A_SECRET.test(text.slice(text.lastIndexOf("\n", at) + 1, at))) return word;
    }
    return `${sign}${kept.push(word) - 1}q`;
  });
  return mask(marked).replace(new RegExp(`${sign}(\\d+)q`, "g"), (_, i: string) => kept[Number(i)]!);
}

/** The file of one store, opened at its first use. No call waits for a lock: a wait would stop the whole of Core. */
export class ModelCallFile {
  private db: DatabaseSync | undefined;
  private closed = false;
  /** How many deletions of an id run now; the pass for open marks leaves it alone until the last one ends. */
  private readonly deleting = new Map<string, number>();

  constructor(private readonly file: string, private readonly logger?: Pick<Logger, "info" | "warn">) {}

  /** Reads the free space at most once a minute, and says each change once. */
  state(): "on" | "stopped_low_disk" {
    if (this.file === ":memory:") return "on";
    const folder = dirname(this.file);
    const disk = disks.get(folder) ?? { low: false, seenAt: -Infinity };
    if (Date.now() - disk.seenAt >= DISK_LOOK_MS) {
      const { bavail, bsize } = statfsSync(folder);
      const free = bavail * bsize;
      const said = `${(free / 1024 ** 3).toFixed(1)} GB of disk is free`;
      if (free < MIN_FREE_BYTES !== disk.low) {
        if (free < MIN_FREE_BYTES) this.logger?.warn(`[model-calls] no more calls are kept: ${said}, less than 20 GB`);
        else this.logger?.info(`[model-calls] calls are kept again: ${said}`);
      }
      disks.set(folder, { low: free < MIN_FREE_BYTES, seenAt: Date.now() });
    }
    return disks.get(folder)!.low ? "stopped_low_disk" : "on";
  }

  keep(record: ModelCallRecord): void {
    if (this.state() === "stopped_low_disk") return;
    const db = this.open();
    const began = performance.now();
    const system = maskKeepingIds(record.system);
    const sha = createHash("sha256").update(system).digest("hex");
    const prompt = gzipSync(maskKeepingIds(record.prompt));
    const answer = gzipSync(maskKeepingIds(record.answer));
    const id = `mc_${randomUUID().replace(/-/g, "")}`;
    this.write(db, () => {
      // In the transaction of the insert, so that no deletion comes between.
      const marked = db.prepare("SELECT 1 FROM model_call_deleted WHERE kind = ? AND id = ? AND user_id IN (?, '')");
      if (marked.get("team", record.teamId, "")
        || [record.userId, ...record.sessions.map((s) => s.userId)].some((userId) => marked.get("user", userId, ""))
        || record.sessions.some((s) => marked.get("session", s.sessionId, s.userId))) return;
      db.prepare("INSERT OR IGNORE INTO model_call_texts (sha256, text) VALUES (?, ?)").run(sha, system);
      db.prepare(`INSERT INTO model_calls (id, created_at_ms, stage, model, duration_ms, team_id, user_id, system_sha, prompt, answer,
          max_output_tokens, thinking, tokens_in, tokens_out, tokens_thinking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, record.createdAtMs, record.stage, record.model, record.durationMs, record.teamId, record.userId, sha, prompt, answer,
        record.maxOutputTokens ?? null, record.thinking ?? null, record.tokensIn ?? null, record.tokensOut ?? null, record.tokensThinking ?? null,
      );
      const session = db.prepare("INSERT OR IGNORE INTO model_call_sessions (call_id, user_id, session_id) VALUES (?, ?, ?)");
      for (const { userId, sessionId } of record.sessions) if (sessionId) session.run(id, userId, sessionId);
    });
    const ms = performance.now() - began;
    if (ms > SLOW_WRITE_MS) {
      const sizes = `input_chars=${record.system.length + record.prompt.length} answer_chars=${record.answer.length}`;
      this.logger?.warn(`[model-calls] slow write stage=${record.stage} ms=${Math.round(ms)} ${sizes}`);
    }
  }

  /** Writes the marks first, so that no record comes after them, then removes the records in parts. */
  async delete(kind: ModelCallDeletion, ids: string[], { userId = "", teamId = "", create }: ModelCallDeletionOptions): Promise<void> {
    const wanted = ids.filter(Boolean);
    if (wanted.length === 0 || (!create && !this.exists())) return;
    const db = this.open();
    const owner = kind === "session" ? userId : "";
    const mark = db.prepare(`INSERT INTO model_call_deleted (kind, id, user_id, state) VALUES (?, ?, ?, 'open')
      ON CONFLICT (kind, id, user_id) DO UPDATE SET state = 'open'`);
    this.writeSafely(db, () => wanted.forEach((id) => mark.run(kind, id, owner)));
    const keys = wanted.map((id) => keyOf(kind, id, owner));
    keys.forEach((key) => this.deleting.set(key, (this.deleting.get(key) ?? 0) + 1));
    let done = false;
    try {
      for (const id of wanted) {
        let removed: number;
        do {
          await new Promise((resolve) => setImmediate(resolve));
          const now = this.open();
          removed = this.writeSafely(now, () => this.removePart(now, kind, id, owner, teamId));
        } while (removed === PART);
        if (kind === "session") this.writeSafely(this.open(), () => this.markDone(this.open(), kind, id, owner));
      }
      done = true;
    } finally {
      // A removal of a team or a user goes on in its store; `end` closes it.
      if (!done || kind === "session") keys.forEach((key) => this.release(key));
    }
  }

  end(kind: ModelCallOwner, removed: string[], kept: string[], open: string[] = []): void {
    try {
      if (!this.exists()) return;
      const db = this.open();
      this.writeSafely(db, () => {
        for (const id of removed) this.markDone(db, kind, id, "");
        const drop = db.prepare("DELETE FROM model_call_deleted WHERE kind = ? AND id = ? AND state = 'open'");
        for (const id of kept) drop.run(kind, id);
      });
    } finally {
      // The count of an id that stays open goes down too, else no later pass in this process sees its mark.
      for (const id of [...removed, ...kept, ...open]) this.release(keyOf(kind, id));
    }
  }

  openMarks(): ModelCallMark[] {
    if (!this.exists()) return [];
    return this.open().prepare("SELECT kind, id, user_id FROM model_call_deleted WHERE state = 'open'").all()
      .map((row) => ({ kind: row.kind as ModelCallDeletion, id: String(row.id), userId: String(row.user_id) }))
      .filter(({ kind, id, userId }) => !this.deleting.has(keyOf(kind, id, userId)));
  }

  close(): void {
    this.closed = true;
    this.db?.close();
    this.db = undefined;
  }

  /** The pass calls `end` with no deletion of its own; it does so only when none runs, so the count is zero then. */
  private release(key: string): void {
    const left = (this.deleting.get(key) ?? 0) - 1;
    if (left > 0) this.deleting.set(key, left);
    else this.deleting.delete(key);
  }

  private exists(): boolean {
    return this.db !== undefined || (this.file !== ":memory:" && existsSync(this.file));
  }

  private markDone(db: DatabaseSync, kind: ModelCallDeletion, id: string, userId: string): void {
    db.prepare("UPDATE model_call_deleted SET state = 'done' WHERE kind = ? AND id = ? AND user_id = ?").run(kind, id, userId);
  }

  private removePart(db: DatabaseSync, kind: ModelCallDeletion, id: string, userId: string, teamId: string): number {
    const [where, args] = kind === "team" ? ["team_id = ?", [id]]
      : kind === "user" ? ["user_id = ? OR id IN (SELECT call_id FROM model_call_sessions WHERE user_id = ?)", [id, id]]
        : ["id IN (SELECT call_id FROM model_call_sessions WHERE session_id = ? AND ? IN ('', user_id)) AND ? IN ('', team_id)", [id, userId, teamId]];
    const rows = db.prepare(`SELECT id, system_sha FROM model_calls WHERE ${where} LIMIT ${PART}`).all(...args) as { id: string; system_sha: string }[];
    const call = db.prepare("DELETE FROM model_calls WHERE id = ?");
    const sessions = db.prepare("DELETE FROM model_call_sessions WHERE call_id = ?");
    for (const row of rows) {
      call.run(row.id);
      sessions.run(row.id);
    }
    // A system text can hold words of the session too, so it goes with its last record.
    const text = db.prepare("DELETE FROM model_call_texts WHERE sha256 = ? AND NOT EXISTS (SELECT 1 FROM model_calls WHERE system_sha = ?)");
    for (const sha of new Set(rows.map((row) => row.system_sha))) text.run(sha, sha);
    return rows.length;
  }

  private open(): DatabaseSync {
    if (this.closed) throw Object.assign(new Error("The store of the model calls is closed"), { code: "store_closed" });
    if (this.db) return this.db;
    const { DatabaseSync: Database } = require("node:sqlite") as typeof import("node:sqlite");
    const db = new Database(this.file);
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec(SCHEMA);
    } catch (e) {
      db.close();
      throw e;
    }
    return (this.db = db);
  }

  /** A power failure must not undo a deletion. No await may come between the two settings. */
  private writeSafely<T>(db: DatabaseSync, work: () => T): T {
    db.exec("PRAGMA synchronous = FULL");
    try {
      return this.write(db, work);
    } finally {
      db.exec("PRAGMA synchronous = NORMAL");
    }
  }

  private write<T>(db: DatabaseSync, work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = work();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch { /* a failed commit can leave no transaction to undo */ }
      throw e;
    }
  }
}

type Store = () => LlmCallStore | undefined | Promise<LlmCallStore | undefined>;
type Warn = { warn: (message: string) => void };

/** For the service that removes teams and users: marks and records go first; the returned function closes the marks. */
export function modelCallEraser({ getStore, create, logger, settle }: {
  getStore: Store;
  create: boolean;
  logger: Warn;
  /** Starts a pass of `settleModelCallMarks` for the marks that stay open. */
  settle: () => void;
}) {
  return async (kind: ModelCallOwner, ids: string[]): Promise<(removed: string[]) => void> => {
    const store = await getStore();
    if (!store) {
      if (create) throw new Error("The store of the model calls is not ready");
      return () => {};
    }
    try {
      await store.deleteModelCalls?.(kind, ids, { create });
    } catch (e) {
      settle();
      throw e;
    }
    return (removed) => {
      // Only a later read can prove that an id that was not removed is still there.
      const open = ids.filter((id) => !removed.includes(id));
      try {
        store.endModelCallDeletion?.(kind, ids.filter((id) => removed.includes(id)), [], open);
      } catch (e) {
        logger.warn(`[model-calls] a deletion mark is not closed (code=${codeOf(e)})`);
      }
      if (open.length > 0) settle();
    };
  };
}

/** Finishes the deletions that a stop or a fault left open; only the marks of its first look, so that it can end. */
export function settleModelCallMarks({ getStore, exists, logger, everyMs = 60_000 }: {
  getStore: Store;
  exists: (kind: ModelCallOwner, id: string) => Promise<boolean>;
  logger: Warn;
  everyMs?: number;
}): { stop: () => void; done: Promise<void> } {
  let stopped = false;
  let warned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let left: Set<string> | undefined;
  const fault = (e: unknown) => {
    if (warned || stopped) return;
    warned = true;
    logger.warn(`[model-calls] an open deletion mark is not settled yet (code=${codeOf(e)})`);
  };
  const open = (store: LlmCallStore) => new Map(store.openModelCallMarks?.().map((m) => [keyOf(m.kind, m.id, m.userId), m]) ?? []);

  const pass = async (): Promise<boolean> => {
    const store = await getStore();
    if (!store) return false;
    const marks = open(store);
    left ??= new Set(marks.keys());
    let settled = true;
    for (const [key, { kind, id, userId }] of marks) {
      if (!left.has(key)) continue;
      try {
        if (kind === "session") {
          await store.deleteModelCalls!(kind, [id], { userId, create: false });
          continue;
        }
        const there = await exists(kind, id);
        if (stopped) return true;
        // A repeat of the removal can have taken the mark while the read ran.
        if (!open(store).has(key)) continue;
        if (there) {
          store.endModelCallDeletion!(kind, [], [id]);
        } else {
          await store.deleteModelCalls!(kind, [id], { create: false });
          store.endModelCallDeletion!(kind, [id], []);
        }
      } catch (e) {
        settled = false;
        fault(e);
      }
    }
    return settled;
  };

  const run = async () => {
    while (!stopped) {
      let settled = false;
      try {
        settled = await pass();
      } catch (e) {
        fault(e);
      }
      if (settled || stopped) return;
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, everyMs);
        timer.unref();
      });
    }
  };

  let halt!: () => void;
  const halted = new Promise<void>((resolve) => (halt = resolve));
  return {
    done: Promise.race([run(), halted]),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      halt();
    },
  };
}
