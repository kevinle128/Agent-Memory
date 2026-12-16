/**
 * The capture history on the Core metadata SQLite file. Its own connection and its own tables, like the login store.
 * What a tool sent and received goes in sealed (AES-256-GCM, the key ring of the device logins); only the columns that
 * the queries need (device, stream, number, owner, kind, tool, exchange, key, time) are plain, and none of them holds content.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { DeviceLoginKeyring } from "../device-logins/config.js";
import { openBlob, sealBlob } from "../device-logins/crypto.js";
import { buildProjectIdentity } from "./project-identity.js";

/** A turn that Langfuse refused this many times (not counting outages) is not sent again. */
export const LANGFUSE_MAX_TRIES = 5;

export interface CaptureRow {
  seq: number;
  t: number;
  kind: string;
  ex?: string;
  tool?: "claude" | "codex" | "agy";
  host?: string;
  agent?: string | null;
  pid?: number | null;
  login?: string | null;
  account?: string | null;
  status?: number;
  dir?: "c2s" | "s2c";
  hidden?: boolean;
  retry?: boolean;
  truncated?: boolean;
  /** base64 of what went over the wire (a request, a reply or one frame). */
  raw?: string;
  /** ws-open: the upgrade request and its answer, base64. */
  req?: string;
  res?: string;
}

export interface CaptureTurnMark {
  turn_id: string;
  session_id: string;
  tool: "claude" | "codex" | "agy";
  /** Whose rows belong to the turn: a Paseo agent id, or the process id of a native session. */
  key: { agent?: string | null; pid?: number | null };
  /** The turn holds the rows of its key up to this queue number. */
  end_seq: number;
  ended_at: number;
  /** The exact recall text that the plugin added to the prompt of this turn. */
  injected?: string | null;
  /** Git remote and toplevel of the folder the tool ran in. Core turns them into the project of the turn; it never stores them. */
  git_remote?: string | null;
  git_toplevel?: string | null;
}

export interface TurnRecord {
  deviceId: string;
  streamId: string;
  turnId: string;
  userId: string;
  sessionId: string;
  tool: "claude" | "codex" | "agy";
  agentKey: string | null;
  pid: number | null;
  startSeq: number;
  endSeq: number;
  endedAt: number;
  injected: string | null;
  /** The project of the turn, or null for a turn without git identity. */
  project: { key: string; hash: string; name: string | null } | null;
  complete: boolean;
  l0Done: boolean;
}

/**
 * The capture history has a file of its own beside the metadata file: it holds large sealed rows and takes write transactions
 * that must never hold the file the login path reads (a slow metadata file made every agent request fail with 401 once).
 */
export const captureDbPath = (metadataDbPath: string): string =>
  metadataDbPath === ":memory:" ? metadataDbPath : metadataDbPath.replace(/(\.[A-Za-z0-9]+)?$/, ".capture.db");

const nodeRequire = createRequire(import.meta.url);
const rowAad = (device: string, stream: string, seq: number, user: string) => `dc-row\u0000${device}\u0000${stream}\u0000${seq}\u0000${user}`;
const turnAad = (device: string, turn: string, user: string) => `dc-turn\u0000${device}\u0000${turn}\u0000${user}`;

export class DeviceCaptureStore {
  private db!: DatabaseSync;

  constructor(
    private readonly dbPath: string,
    private readonly keyring: DeviceLoginKeyring,
  ) {}

  init(): void {
    const { DatabaseSync: Db } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
    if (this.dbPath !== ":memory:") mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Db(this.dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_capture_batches (
        device_id TEXT NOT NULL, batch_id TEXT NOT NULL, stream_id TEXT NOT NULL, user_id TEXT NOT NULL,
        from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, batch_id)
      );
      CREATE TABLE IF NOT EXISTS device_capture_streams (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, user_id TEXT NOT NULL, through_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (device_id, stream_id)
      );
      CREATE TABLE IF NOT EXISTS device_capture_rows (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, seq INTEGER NOT NULL, user_id TEXT NOT NULL,
        kind TEXT NOT NULL, tool TEXT, ex TEXT, agent_key TEXT, pid INTEGER, t INTEGER NOT NULL,
        key_id TEXT NOT NULL, sealed BLOB NOT NULL,
        PRIMARY KEY (device_id, stream_id, seq)
      );
      CREATE INDEX IF NOT EXISTS device_capture_rows_t ON device_capture_rows (t);
      CREATE INDEX IF NOT EXISTS device_capture_rows_ex ON device_capture_rows (device_id, stream_id, ex, seq) WHERE ex IS NOT NULL;
      CREATE TABLE IF NOT EXISTS device_capture_turns (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, user_id TEXT NOT NULL,
        session_id TEXT NOT NULL, tool TEXT NOT NULL, agent_key TEXT, pid INTEGER,
        start_seq INTEGER NOT NULL DEFAULT 0, end_seq INTEGER NOT NULL, ended_at INTEGER NOT NULL,
        key_id TEXT NOT NULL, injected BLOB,
        complete INTEGER NOT NULL DEFAULT 0, l0_done INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (device_id, turn_id)
      );
      CREATE INDEX IF NOT EXISTS device_capture_turns_ended ON device_capture_turns (ended_at);
      CREATE INDEX IF NOT EXISTS device_capture_turns_pending_l0 ON device_capture_turns (ended_at) WHERE complete = 1 AND l0_done = 0;
      CREATE INDEX IF NOT EXISTS device_capture_turns_stream_end ON device_capture_turns (device_id, stream_id, end_seq);
      CREATE INDEX IF NOT EXISTS device_capture_turns_user_ended ON device_capture_turns (user_id, ended_at);
      CREATE TABLE IF NOT EXISTS device_capture_turn_l0 (
        device_id TEXT NOT NULL, turn_id TEXT NOT NULL, l0_id TEXT NOT NULL,
        PRIMARY KEY (device_id, turn_id, l0_id)
      );
      CREATE TABLE IF NOT EXISTS device_capture_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user_id TEXT NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
      );
    `);
    // Default 1: every turn that exists at upgrade time counts as exported, so there is no backfill and no UPDATE a crash could skip.
    // markComplete sets 0, so only turns that complete after the upgrade (also the ones open at that time) are pending.
    this.addMissingColumns("device_capture_turns", {
      project: "BLOB",
      langfuse_done: "INTEGER NOT NULL DEFAULT 1",
      langfuse_tries: "INTEGER NOT NULL DEFAULT 0",
      langfuse_next_at: "INTEGER NOT NULL DEFAULT 0",
    });
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_pending_langfuse ON device_capture_turns (ended_at) WHERE complete = 1 AND langfuse_done = 0");
  }

  /** Adds the columns a database from an older version lacks. It is safe to run at every start and it keeps all rows. */
  private addMissingColumns(table: string, columns: Record<string, string>): void {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(columns)) if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ── ingest ───────────────────────────────────────────────────────────────────────────────────

  batchSeen(deviceId: string, batchId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM device_capture_batches WHERE device_id = ? AND batch_id = ?").get(deviceId, batchId);
  }

  throughSeq(deviceId: string, streamId: string): number {
    const row = this.db.prepare("SELECT through_seq FROM device_capture_streams WHERE device_id = ? AND stream_id = ?").get(deviceId, streamId) as { through_seq: number } | undefined;
    return row?.through_seq ?? 0;
  }

  /** One transaction: the batch, its rows (a number already held is kept as it is), the new through number and the marks. */
  insertBatch(o: { deviceId: string; userId: string; streamId: string; batchId: string; fromSeq: number; toSeq: number; rows: CaptureRow[]; marks: CaptureTurnMark[]; now: number }): { stored: number; through: number } {
    return this.tx(() => {
      this.db.prepare("INSERT OR IGNORE INTO device_capture_streams (device_id, stream_id, user_id, through_seq) VALUES (?, ?, ?, 0)").run(o.deviceId, o.streamId, o.userId);
      const insertRow = this.db.prepare(
        "INSERT OR IGNORE INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, key_id, sealed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let stored = 0;
      for (const r of o.rows) {
        const sealed = sealBlob(this.keyring, JSON.stringify(r), rowAad(o.deviceId, o.streamId, r.seq, o.userId));
        const res = insertRow.run(o.deviceId, o.streamId, r.seq, o.userId, r.kind, r.tool ?? null, r.ex ?? null, r.agent || null, r.pid ?? null, r.t, sealed.keyId, sealed.data) as { changes: number | bigint };
        stored += Number(res.changes);
      }
      const insertTurn = this.db.prepare(
        "INSERT OR IGNORE INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, pid, end_seq, ended_at, key_id, injected, project) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const m of o.marks) {
        const sealed = m.injected ? sealBlob(this.keyring, m.injected, turnAad(o.deviceId, m.turn_id, o.userId)) : null;
        // Only the derived project is kept, and sealed: the key still holds the remote path or the local folder.
        const p = buildProjectIdentity({ gitRemote: m.git_remote, gitToplevel: m.git_toplevel, deviceId: o.deviceId });
        const project = p.projectKey && p.projectHash
          ? sealBlob(this.keyring, JSON.stringify({ key: p.projectKey, hash: p.projectHash, name: p.projectName }), turnAad(o.deviceId, m.turn_id, o.userId))
          : null;
        insertTurn.run(o.deviceId, o.streamId, m.turn_id, o.userId, m.session_id, m.tool, m.key.agent || null, m.key.pid ?? null, m.end_seq, m.ended_at, sealed?.keyId ?? this.keyring.activeId, sealed?.data ?? null, project?.data ?? null);
      }
      // The numbers are held up to the first hole.
      let through = this.throughSeq(o.deviceId, o.streamId);
      const has = this.db.prepare("SELECT 1 FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?");
      // Rows stored after a hole count as soon as the hole is filled, even past this batch's range.
      while (has.get(o.deviceId, o.streamId, through + 1)) through += 1;
      this.db.prepare("UPDATE device_capture_streams SET through_seq = ? WHERE device_id = ? AND stream_id = ?").run(through, o.deviceId, o.streamId);
      this.db.prepare("INSERT INTO device_capture_batches (device_id, batch_id, stream_id, user_id, from_seq, to_seq, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(o.deviceId, o.batchId, o.streamId, o.userId, o.fromSeq, o.toSeq, o.now);
      return { stored, through };
    });
  }

  // ── turns ────────────────────────────────────────────────────────────────────────────────────

  private turnOf(r: Record<string, unknown>): TurnRecord {
    const aad = turnAad(String(r.device_id), String(r.turn_id), String(r.user_id));
    const injected = r.injected ? openBlob(this.keyring, { keyId: String(r.key_id), data: r.injected as Buffer }, aad) : null;
    const project = r.project ? (JSON.parse(openBlob(this.keyring, { keyId: String(r.key_id), data: r.project as Buffer }, aad)) as TurnRecord["project"]) : null;
    return {
      deviceId: String(r.device_id), streamId: String(r.stream_id), turnId: String(r.turn_id), userId: String(r.user_id), sessionId: String(r.session_id),
      tool: r.tool as TurnRecord["tool"], agentKey: (r.agent_key as string | null) || null, pid: r.pid === null ? null : Number(r.pid),
      startSeq: Number(r.start_seq), endSeq: Number(r.end_seq), endedAt: Number(r.ended_at), injected,
      project,
      complete: !!r.complete, l0Done: !!r.l0_done,
    };
  }

  /** Marks whose rows have all arrived and that are not complete yet, oldest end first. */
  readyTurns(deviceId: string, streamId: string, through: number): TurnRecord[] {
    return (this.db.prepare("SELECT * FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND complete = 0 AND end_seq <= ? ORDER BY end_seq, ended_at").all(deviceId, streamId, through) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** Complete turns whose L0 is not written yet (the owner had no default agent when it was complete). */
  turnsWithoutL0(limit: number): TurnRecord[] {
    // Interleaved by owner: one owner without a default agent must not fill every batch.
    return (
      this.db
        .prepare(
          `SELECT * FROM (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY ended_at) AS rn
             FROM device_capture_turns WHERE complete = 1 AND l0_done = 0
           ) ORDER BY rn, ended_at LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[]
    ).map((r) => this.turnOf(r));
  }

  /**
   * The end of the newest earlier turn of the same key: where this turn's rows start. A complete turn that ends at the
   * same number counts as earlier, so a turn that added no rows gets none instead of its predecessor's.
   */
  previousEnd(t: TurnRecord): number {
    const r = (t.agentKey
      ? this.db.prepare("SELECT MAX(end_seq) AS m FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND agent_key = ? AND turn_id != ? AND (end_seq < ? OR (end_seq = ? AND complete = 1))").get(t.deviceId, t.streamId, t.agentKey, t.turnId, t.endSeq, t.endSeq)
      : this.db.prepare("SELECT MAX(end_seq) AS m FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND agent_key IS NULL AND pid IS ? AND turn_id != ? AND (end_seq < ? OR (end_seq = ? AND complete = 1))").get(t.deviceId, t.streamId, t.pid, t.turnId, t.endSeq, t.endSeq)) as { m: number | null };
    return r.m ?? 0;
  }

  /** The rows of a turn, opened, in order. */
  rowsOfTurn(t: TurnRecord, startSeq: number): CaptureRow[] {
    const sql = t.agentKey
      ? "SELECT seq, user_id, key_id, sealed FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq > ? AND seq <= ? AND agent_key = ? ORDER BY seq"
      : "SELECT seq, user_id, key_id, sealed FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq > ? AND seq <= ? AND agent_key IS NULL AND pid IS ? ORDER BY seq";
    const rows = this.db.prepare(sql).all(t.deviceId, t.streamId, startSeq, t.endSeq, t.agentKey ? t.agentKey : t.pid) as { seq: number; user_id: string; key_id: string; sealed: Buffer }[];
    return rows.map((r) => JSON.parse(openBlob(this.keyring, { keyId: r.key_id, data: r.sealed }, rowAad(t.deviceId, t.streamId, r.seq, r.user_id))) as CaptureRow);
  }

  /**
   * The rows of the given exchanges (sockets) of a turn's key up to `upToSeq`, opened, in order. A socket that lives over
   * several turns needs its upgrade and its first frames to be read again: the deflate context runs from the first frame.
   */
  rowsOfExchanges(t: TurnRecord, exchanges: string[], upToSeq: number): CaptureRow[] {
    if (exchanges.length === 0 || upToSeq <= 0) return [];
    const marks = exchanges.map(() => "?").join(", ");
    const keyed = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    // Without the hint SQLite walks the key's whole stream up to `upToSeq` to skip the ORDER BY sort.
    const sql = `SELECT seq, user_id, key_id, sealed FROM device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND seq <= ? AND ex IN (${marks}) AND ${keyed} ORDER BY seq`;
    const rows = this.db.prepare(sql).all(t.deviceId, t.streamId, upToSeq, ...exchanges, t.agentKey ? t.agentKey : t.pid) as { seq: number; user_id: string; key_id: string; sealed: Buffer }[];
    return rows.map((r) => JSON.parse(openBlob(this.keyring, { keyId: r.key_id, data: r.sealed }, rowAad(t.deviceId, t.streamId, r.seq, r.user_id))) as CaptureRow);
  }

  markComplete(t: TurnRecord, startSeq: number): void {
    this.db.prepare("UPDATE device_capture_turns SET complete = 1, start_seq = ?, langfuse_done = 0 WHERE device_id = ? AND turn_id = ?").run(startSeq, t.deviceId, t.turnId);
  }

  /** Complete turns not yet sent to Langfuse, oldest first: not waiting for a later time and not refused too often. */
  turnsWithoutLangfuse(limit: number, now: number): TurnRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM device_capture_turns WHERE complete = 1 AND langfuse_done = 0 AND langfuse_next_at <= ? AND langfuse_tries < ? ORDER BY ended_at LIMIT ?")
        .all(now, LANGFUSE_MAX_TRIES, limit) as Record<string, unknown>[]
    ).map((r) => this.turnOf(r));
  }

  setLangfuseDone(t: TurnRecord): void {
    this.db.prepare("UPDATE device_capture_turns SET langfuse_done = 1 WHERE device_id = ? AND turn_id = ?").run(t.deviceId, t.turnId);
  }

  /** Langfuse could not be reached: the turn waits until `nextAt` and no try is counted. */
  deferLangfuse(t: TurnRecord, nextAt: number): void {
    this.db.prepare("UPDATE device_capture_turns SET langfuse_next_at = ? WHERE device_id = ? AND turn_id = ?").run(nextAt, t.deviceId, t.turnId);
  }

  /** Langfuse refused the turn: counts one try and returns the tries so far. */
  addLangfuseTry(t: TurnRecord): number {
    this.db.prepare("UPDATE device_capture_turns SET langfuse_tries = langfuse_tries + 1 WHERE device_id = ? AND turn_id = ?").run(t.deviceId, t.turnId);
    const r = this.db.prepare("SELECT langfuse_tries AS n FROM device_capture_turns WHERE device_id = ? AND turn_id = ?").get(t.deviceId, t.turnId) as { n: number } | undefined;
    return r?.n ?? LANGFUSE_MAX_TRIES;
  }

  /** True when the L0 of the turn is written. */
  isL0Done(t: TurnRecord): boolean {
    const r = this.db.prepare("SELECT l0_done FROM device_capture_turns WHERE device_id = ? AND turn_id = ?").get(t.deviceId, t.turnId) as { l0_done: number } | undefined;
    return !!r?.l0_done;
  }

  setL0(t: TurnRecord, ids: string[]): void {
    this.tx(() => {
      const ins = this.db.prepare("INSERT OR IGNORE INTO device_capture_turn_l0 (device_id, turn_id, l0_id) VALUES (?, ?, ?)");
      for (const id of ids) ins.run(t.deviceId, t.turnId, id);
      this.db.prepare("UPDATE device_capture_turns SET l0_done = 1 WHERE device_id = ? AND turn_id = ?").run(t.deviceId, t.turnId);
    });
  }

  // ── reads ────────────────────────────────────────────────────────────────────────────────────

  /** The turns of one owner, newest first. The owner is part of every query; a row of another owner never matches. */
  turnsOf(userId: string, limit: number, offset: number, filter: { sessionId?: string; turnId?: string } = {}): TurnRecord[] {
    const where = ["user_id = ?", "complete = 1"];
    const args: (string | number)[] = [userId];
    if (filter.sessionId) (where.push("session_id = ?"), args.push(filter.sessionId));
    if (filter.turnId) (where.push("turn_id = ?"), args.push(filter.turnId));
    return (this.db.prepare(`SELECT * FROM device_capture_turns WHERE ${where.join(" AND ")} ORDER BY ended_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** Opens only rows that belong to this owner: a row copied to another owner fails the check of its own id. */
  rowsOfTurnFor(userId: string, t: TurnRecord): CaptureRow[] {
    if (t.userId !== userId) return [];
    try {
      return this.rowsOfTurn(t, t.startSeq);
    } catch {
      return [];
    }
  }

  oldestTurnAt(userId: string): number | null {
    const r = this.db.prepare("SELECT MIN(ended_at) AS m FROM device_capture_turns WHERE user_id = ? AND complete = 1").get(userId) as { m: number | null };
    return r.m;
  }

  countRows(deviceId: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM device_capture_rows WHERE device_id = ?").get(deviceId) as { n: number | bigint }).n);
  }

  counts(): { rows: number; turns: number; turnL0: number; batches: number } {
    const n = (t: string) => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number | bigint }).n);
    return { rows: n("device_capture_rows"), turns: n("device_capture_turns"), turnL0: n("device_capture_turn_l0"), batches: n("device_capture_batches") };
  }

  // ── audit ────────────────────────────────────────────────────────────────────────────────────

  audit(userId: string, actor: string, action: string, detail: string, at: number): void {
    this.db.prepare("INSERT INTO device_capture_audit (at, user_id, actor, action, detail) VALUES (?, ?, ?, ?, ?)").run(at, userId, actor, action, detail);
  }

  auditRows(userId: string): { at: number; actor: string; action: string; detail: string }[] {
    return this.db.prepare("SELECT at, actor, action, detail FROM device_capture_audit WHERE user_id = ? ORDER BY id").all(userId) as { at: number; actor: string; action: string; detail: string }[];
  }

  // ── retention ────────────────────────────────────────────────────────────────────────────────

  expiredTurns(cutoffMs: number, limit: number): TurnRecord[] {
    return (this.db.prepare("SELECT * FROM device_capture_turns WHERE ended_at < ? ORDER BY ended_at LIMIT ?").all(cutoffMs, limit) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  l0IdsOfTurn(t: TurnRecord): string[] {
    return (this.db.prepare("SELECT l0_id FROM device_capture_turn_l0 WHERE device_id = ? AND turn_id = ?").all(t.deviceId, t.turnId) as { l0_id: string }[]).map((r) => r.l0_id);
  }

  /** The turn, its rows, its L0 links, in one transaction. The L0 rows themselves are the caller's, and go first. */
  deleteTurn(t: TurnRecord): number {
    return this.tx(() => {
      const sql = t.agentKey
        ? "DELETE FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq > ? AND seq <= ? AND agent_key = ?"
        : "DELETE FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq > ? AND seq <= ? AND agent_key IS NULL AND pid IS ?";
      const removed = Number((this.db.prepare(sql).run(t.deviceId, t.streamId, t.startSeq, t.endSeq, t.agentKey ? t.agentKey : t.pid) as { changes: number | bigint }).changes);
      this.db.prepare("DELETE FROM device_capture_turn_l0 WHERE device_id = ? AND turn_id = ?").run(t.deviceId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_turns WHERE device_id = ? AND turn_id = ?").run(t.deviceId, t.turnId);
      return removed;
    });
  }

  /** Rows that no turn took (background calls) age out by their own time. */
  deleteRowsBefore(cutoffMs: number): number {
    return Number((this.db.prepare("DELETE FROM device_capture_rows WHERE t < ?").run(cutoffMs) as { changes: number | bigint }).changes);
  }

  deleteBatchesBefore(cutoffMs: number): number {
    return Number((this.db.prepare("DELETE FROM device_capture_batches WHERE received_at < ?").run(cutoffMs) as { changes: number | bigint }).changes);
  }
}
