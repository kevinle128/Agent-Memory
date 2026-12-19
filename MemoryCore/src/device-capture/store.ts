/**
 * The capture history on its own SQLite file beside the Core metadata file. Its own connection and its own tables, like the
 * login store. Nothing here is encrypted: a row body is the gzip of the row JSON (any gzip tool opens it), and the injected
 * recall and the project of a turn are plain text.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { buildProjectIdentity } from "./project-identity.js";
import { READ_ALL, type ReadScope } from "./read-access.js";
import type { TimelineItem } from "./timeline.js";

// Async zlib only: a sync call on a row of tens of MiB would block the one event loop, and the proxy fails every agent request
// with 401 when Core's auth check takes more than 5 s.
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** The stored body of a row: the gzip of its JSON. */
export const packRow = (r: CaptureRow): Promise<Buffer> => gzipAsync(JSON.stringify(r), { level: 6 });

/** A turn that Langfuse refused this many times (not counting outages) is not sent again. */
export const LANGFUSE_MAX_TRIES = 5;

/** A value too large for one request: it went up as staged parts that Core joins and checks against this. */
export interface PartsRef {
  upload_id: string;
  /** Lowercase hex SHA-256 of the whole value in UTF-8. */
  sha256: string;
  /** UTF-8 bytes of the whole value. */
  size: number;
  total: number;
}

export interface CaptureRow {
  /** Set instead of every other field but `seq`: the row went up as parts. */
  parts?: PartsRef;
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
  /** ws-msg: 1 text, 2 binary, 8 close. */
  op?: number;
  /** ws-frame: the recorder could not decode this frame, so it is stored as it came. */
  undecoded?: boolean;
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
  /** The exact recall text that the plugin added to the prompt of this turn, or the reference to its staged parts (Core swaps it for the text). */
  injected?: string | { parts: PartsRef } | null;
  /** Git remote and toplevel of the folder the tool ran in. Core turns them into the project of the turn; it never stores them. */
  git_remote?: string | null;
  git_toplevel?: string | null;
  /** The Plane task of the pane, `null` when the pane had none; a missing field is an older plugin. Core checks it before it counts. */
  task_id?: string | null;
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
  /** False for a turn whose mark came with none of its rows: it is complete but holds nothing. */
  recorded: boolean;
  /** The task the mark named and how: `id`, `none` (the pane had no task) or `absent` (the mark has no field). */
  taskClaim: string | null;
  taskClaimKind: "id" | "none" | "absent";
  /** The checked task and the team of the turn; set once `resolved` is true. */
  taskId: string | null;
  teamId: string | null;
  resolved: boolean;
  /** How many human messages of the turn the L1 pipeline was told about, so a rewrite of the turn tells only the new ones. */
  l0Rounds: number;
  /** Goes up each time a late reply reopens the turn: a build that read an older revision does not mark the turn done. */
  rev: number;
}

/**
 * The capture history has a file of its own beside the metadata file: it holds large rows and takes write transactions
 * that must never hold the file the login path reads (a slow metadata file made every agent request fail with 401 once).
 */
export const captureDbPath = (metadataDbPath: string): string =>
  metadataDbPath === ":memory:" ? metadataDbPath : metadataDbPath.replace(/(\.[A-Za-z0-9]+)?$/, ".history.db");

const nodeRequire = createRequire(import.meta.url);
const TURN = "device_id = ? AND stream_id = ? AND turn_id = ?";

const marks = (n: number) => Array(n).fill("?").join(",");

/** The SQL condition of a read scope, on the turn columns; a scope that names nothing matches nothing. */
function scopeCondition(scope: ReadScope): { sql: string; args: string[] } {
  if ("all" in scope) return { sql: "1 = 1", args: [] };
  const parts: string[] = [];
  const args: string[] = [];
  if (scope.teams.length > 0) (parts.push(`team_id IN (${marks(scope.teams.length)})`), args.push(...scope.teams));
  if (scope.task && scope.task.teams.length > 0) (parts.push(`(task_id = ? AND team_id IN (${marks(scope.task.teams.length)}))`), args.push(scope.task.id, ...scope.task.teams));
  return parts.length > 0 ? { sql: `(${parts.join(" OR ")})`, args } : { sql: "1 = 0", args };
}

export class DeviceCaptureStore {
  private db!: DatabaseSync;

  constructor(private readonly dbPath: string) {}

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
        body BLOB NOT NULL,
        PRIMARY KEY (device_id, stream_id, seq)
      );
      CREATE INDEX IF NOT EXISTS device_capture_rows_t ON device_capture_rows (t);
      CREATE INDEX IF NOT EXISTS device_capture_rows_ex ON device_capture_rows (device_id, stream_id, ex, seq) WHERE ex IS NOT NULL;
      CREATE INDEX IF NOT EXISTS device_capture_rows_key ON device_capture_rows (device_id, stream_id, agent_key, pid, seq);
      CREATE TABLE IF NOT EXISTS device_capture_turns (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, user_id TEXT NOT NULL,
        session_id TEXT NOT NULL, tool TEXT NOT NULL, agent_key TEXT, pid INTEGER,
        start_seq INTEGER NOT NULL DEFAULT 0, end_seq INTEGER NOT NULL, ended_at INTEGER NOT NULL,
        injected TEXT, project TEXT,
        complete INTEGER NOT NULL DEFAULT 0, l0_done INTEGER NOT NULL DEFAULT 0, recorded INTEGER NOT NULL DEFAULT 1,
        langfuse_done INTEGER NOT NULL DEFAULT 0, langfuse_tries INTEGER NOT NULL DEFAULT 0, langfuse_next_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (device_id, stream_id, turn_id)
      );
      CREATE INDEX IF NOT EXISTS device_capture_turns_ended ON device_capture_turns (ended_at);
      CREATE INDEX IF NOT EXISTS device_capture_turns_pending_l0 ON device_capture_turns (ended_at) WHERE complete = 1 AND l0_done = 0;
      CREATE INDEX IF NOT EXISTS device_capture_turns_stream_end ON device_capture_turns (device_id, stream_id, end_seq);
      CREATE INDEX IF NOT EXISTS device_capture_turns_user_ended ON device_capture_turns (user_id, ended_at);
      CREATE INDEX IF NOT EXISTS device_capture_turns_pending_langfuse ON device_capture_turns (ended_at) WHERE complete = 1 AND langfuse_done = 0;
      CREATE TABLE IF NOT EXISTS device_capture_turn_l0 (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, l0_id TEXT NOT NULL,
        PRIMARY KEY (device_id, stream_id, turn_id, l0_id)
      );
      CREATE TABLE IF NOT EXISTS device_capture_items (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, idx INTEGER NOT NULL, item TEXT NOT NULL,
        PRIMARY KEY (device_id, stream_id, turn_id, idx)
      );
      CREATE TABLE IF NOT EXISTS device_capture_parts (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, seq INTEGER NOT NULL, upload_id TEXT NOT NULL,
        idx INTEGER NOT NULL, sha256 TEXT NOT NULL, total INTEGER NOT NULL, data TEXT NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, stream_id, seq, upload_id, idx)
      );
      CREATE INDEX IF NOT EXISTS device_capture_parts_received ON device_capture_parts (received_at);
      CREATE INDEX IF NOT EXISTS device_capture_parts_upload ON device_capture_parts (device_id, stream_id, upload_id);
    `);
    // A file made before a column existed gets it here: its complete turns get a timeline, a task and a team from the drain.
    this.addMissingColumns("device_capture_turns", {
      timeline_done: "INTEGER NOT NULL DEFAULT 0",
      task_claim: "TEXT",
      task_claim_kind: "TEXT",
      task_id: "TEXT",
      team_id: "TEXT",
      resolved: "INTEGER NOT NULL DEFAULT 0",
      l0_rounds: "INTEGER NOT NULL DEFAULT 0",
      rev: "INTEGER NOT NULL DEFAULT 0",
    });
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_user_task ON device_capture_turns (user_id, task_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_user_team ON device_capture_turns (user_id, team_id, ended_at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_unresolved ON device_capture_turns (ended_at) WHERE complete = 1 AND resolved = 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_agent_end ON device_capture_turns (device_id, stream_id, agent_key, end_seq) WHERE agent_key IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_pid_end ON device_capture_turns (device_id, stream_id, pid, end_seq) WHERE agent_key IS NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_pending_timeline ON device_capture_turns (device_id, stream_id, end_seq) WHERE complete = 1 AND recorded = 1 AND timeline_done = 0");
  }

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

  /** The number up to which the stream is held, or null when Core does not know the stream. */
  throughSeq(deviceId: string, streamId: string): number | null {
    const row = this.db.prepare("SELECT through_seq FROM device_capture_streams WHERE device_id = ? AND stream_id = ?").get(deviceId, streamId) as { through_seq: number } | undefined;
    return row ? row.through_seq : null;
  }

  /**
   * One transaction: the batch, its rows (a number already held is kept as it is), the new through number, the marks, and the
   * turns that this batch makes ready. `bodies[i]` is `packRow(rows[i])`, made before the transaction opens.
   * Returns the ready turns that hold rows (the caller writes their L0), the count of all turns completed, and how many numbers
   * of the batch range the batch does not hold.
   */
  insertBatch(o: { deviceId: string; userId: string; streamId: string; batchId: string; fromSeq: number; toSeq: number; rows: CaptureRow[]; bodies: Buffer[]; marks: CaptureTurnMark[]; now: number; usedUploads?: { seq: number; uploadId: string }[] }): { stored: number; through: number; missing: number; completed: TurnRecord[]; completedCount: number } {
    return this.tx(() => {
      // A stream that Core does not know starts at the first batch: what the device pruned before it is gone and never comes.
      this.db.prepare("INSERT OR IGNORE INTO device_capture_streams (device_id, stream_id, user_id, through_seq) VALUES (?, ?, ?, ?)").run(o.deviceId, o.streamId, o.userId, Math.max(o.fromSeq - 1, 0));
      const insertRow = this.db.prepare(
        "INSERT OR IGNORE INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let stored = 0;
      const replies: CaptureRow[] = [];
      o.rows.forEach((r, i) => {
        const res = insertRow.run(o.deviceId, o.streamId, r.seq, o.userId, r.kind, r.tool ?? null, r.ex ?? null, r.agent || null, r.pid ?? null, r.t, o.bodies[i]!) as { changes: number | bigint };
        stored += Number(res.changes);
        if (Number(res.changes) > 0 && r.kind === "res" && r.ex) replies.push(r);
      });
      // The staged parts of a rebuilt value go with the batch that used them, so a crash leaves both or neither.
      for (const u of o.usedUploads ?? []) this.db.prepare("DELETE FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ?").run(o.deviceId, o.streamId, u.seq, u.uploadId);
      for (const r of replies) this.reopenTurnOfReply(o.deviceId, o.streamId, r);
      const insertTurn = this.db.prepare(
        "INSERT OR IGNORE INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, pid, end_seq, ended_at, injected, project, task_claim, task_claim_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const m of o.marks) {
        // Only the derived project is kept: the key still holds the remote path or the local folder.
        const p = buildProjectIdentity({ gitRemote: m.git_remote, gitToplevel: m.git_toplevel, deviceId: o.deviceId });
        const project = p.projectKey && p.projectHash ? JSON.stringify({ key: p.projectKey, hash: p.projectHash, name: p.projectName }) : null;
        const claim = m.task_id || null;
        const kind = m.task_id === undefined ? "absent" : claim ? "id" : "none";
        insertTurn.run(o.deviceId, o.streamId, m.turn_id, o.userId, m.session_id, m.tool, m.key.agent || null, m.key.pid ?? null, m.end_seq, m.ended_at, typeof m.injected === "string" ? m.injected || null : null, project, claim, kind);
      }
      let through = this.throughSeq(o.deviceId, o.streamId)!;
      let missing = 0;
      if (o.rows.length > 0) {
        // The batch range counts as held: a number of it that the batch lacks was pruned on the device or sat on a damaged line.
        through = Math.max(through, o.toSeq);
        missing = o.toSeq - o.fromSeq + 1 - new Set(o.rows.map((r) => r.seq)).size;
      }
      const has = this.db.prepare("SELECT 1 FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?");
      // Rows stored after a hole count as soon as the hole is filled, even past this batch's range.
      while (Number.isSafeInteger(through + 1) && has.get(o.deviceId, o.streamId, through + 1)) through += 1;
      this.db.prepare("UPDATE device_capture_streams SET through_seq = ? WHERE device_id = ? AND stream_id = ?").run(through, o.deviceId, o.streamId);
      this.db.prepare("INSERT INTO device_capture_batches (device_id, batch_id, stream_id, user_id, from_seq, to_seq, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(o.deviceId, o.batchId, o.streamId, o.userId, o.fromSeq, o.toSeq, o.now);
      // Completion shares the transaction: a crash cannot leave the batch stored with its turns open.
      const completed: TurnRecord[] = [];
      let completedCount = 0;
      for (const t of this.readyTurns(o.deviceId, o.streamId, through)) {
        const startSeq = this.previousEnd(t);
        if (this.hasRowsOfKey(t, startSeq)) {
          this.markComplete(t, startSeq);
          completed.push({ ...t, startSeq, complete: true });
        } else {
          this.markNotRecorded(t, startSeq);
        }
        completedCount += 1;
      }
      return { stored, through, missing, completed, completedCount };
    });
  }

  // ── staged parts of a value too large for one request ────────────────────────────────────────

  /** A part that was put already is kept as it is, so a resend changes nothing. */
  putPart(o: { deviceId: string; streamId: string; seq: number; uploadId: string; idx: number; sha256: string; total: number; data: string; now: number }): void {
    this.db.prepare("INSERT OR IGNORE INTO device_capture_parts (device_id, stream_id, seq, upload_id, idx, sha256, total, data, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(o.deviceId, o.streamId, o.seq, o.uploadId, o.idx, o.sha256, o.total, o.data, o.now);
  }

  /**
   * What is staged for one cut, counted by SQL alone so no part body is read: how many parts, the lowest and highest index, their
   * UTF-8 bytes, and how many carry another hash or total than the reference. `bytes` is a number even for 96 MiB (a double holds it).
   */
  partStats(deviceId: string, streamId: string, seq: number, uploadId: string, sha256: string, total: number): { n: number; minIdx: number | null; maxIdx: number | null; bytes: number; bad: number } {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n, MIN(idx) AS minIdx, MAX(idx) AS maxIdx, COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS bytes, COALESCE(SUM(sha256 <> ? OR total <> ?), 0) AS bad FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ?")
      .get(sha256, total, deviceId, streamId, seq, uploadId) as { n: number | bigint; minIdx: number | null; maxIdx: number | null; bytes: number | bigint; bad: number | bigint };
    return { n: Number(r.n), minIdx: r.minIdx, maxIdx: r.maxIdx, bytes: Number(r.bytes), bad: Number(r.bad) };
  }

  /** The part bodies of one cut, in order. */
  partsOf(deviceId: string, streamId: string, seq: number, uploadId: string): string[] {
    return (this.db.prepare("SELECT data FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ? ORDER BY idx").all(deviceId, streamId, seq, uploadId) as { data: string }[]).map((r) => r.data);
  }

  deleteUpload(deviceId: string, streamId: string, seq: number, uploadId: string): void {
    this.db.prepare("DELETE FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ?").run(deviceId, streamId, seq, uploadId);
  }

  deletePartsBefore(cutoffMs: number): number {
    return Number((this.db.prepare("DELETE FROM device_capture_parts WHERE received_at < ?").run(cutoffMs) as { changes: number | bigint }).changes);
  }

  /**
   * A reply row belongs to the turn that holds the request row of its exchange, not to the turn whose number range it falls in:
   * a long reply body is appended only when it ends, which can be after the next turn began. When that turn is built already, it
   * is built again, and its L0 and Langfuse trace follow, so the reply is not lost.
   */
  private reopenTurnOfReply(deviceId: string, streamId: string, reply: CaptureRow): void {
    const request = this.db.prepare("SELECT MIN(seq) AS s FROM device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND ex = ? AND kind = 'req'").get(deviceId, streamId, reply.ex!) as { s: number | null };
    if (request.s === null) return;
    const keyed = reply.agent ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    this.db
      .prepare(
        `UPDATE device_capture_turns SET timeline_done = 0, l0_done = 0, langfuse_done = 0, langfuse_tries = 0, langfuse_next_at = 0, rev = rev + 1
         WHERE device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND recorded = 1 AND start_seq < ? AND end_seq >= ? AND end_seq < ?`,
      )
      .run(deviceId, streamId, reply.agent ? reply.agent : (reply.pid ?? null), request.s, request.s, reply.seq);
  }

  // ── turns ────────────────────────────────────────────────────────────────────────────────────

  private turnOf(r: Record<string, unknown>): TurnRecord {
    return {
      deviceId: String(r.device_id), streamId: String(r.stream_id), turnId: String(r.turn_id), userId: String(r.user_id), sessionId: String(r.session_id),
      tool: r.tool as TurnRecord["tool"], agentKey: (r.agent_key as string | null) || null, pid: r.pid === null ? null : Number(r.pid),
      startSeq: Number(r.start_seq), endSeq: Number(r.end_seq), endedAt: Number(r.ended_at), injected: r.injected ? String(r.injected) : null,
      project: r.project ? (JSON.parse(String(r.project)) as TurnRecord["project"]) : null,
      complete: !!r.complete, l0Done: !!r.l0_done, recorded: !!r.recorded,
      taskClaim: (r.task_claim as string | null) ?? null, taskClaimKind: (r.task_claim_kind as TurnRecord["taskClaimKind"] | null) ?? "absent",
      taskId: (r.task_id as string | null) ?? null, teamId: (r.team_id as string | null) ?? null, resolved: !!r.resolved, l0Rounds: Number(r.l0_rounds ?? 0),
      rev: Number(r.rev ?? 0),
    };
  }

  /** Marks whose rows have all arrived and that are not complete yet, oldest end first. */
  readyTurns(deviceId: string, streamId: string, through: number): TurnRecord[] {
    return (this.db.prepare("SELECT * FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND complete = 0 AND end_seq <= ? ORDER BY end_seq, ended_at").all(deviceId, streamId, through) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** Complete turns with a timeline and a checked task whose L0 is not written yet (the owner had no default agent when it was complete). */
  /**
   * `after` is the last turn of the previous page: the order is fixed (end time, then key), so a turn that a pass could not
   * finish is paged past and a turn finished in the pass never shifts the ones behind it.
   */
  turnsWithoutL0(limit: number, after: TurnRecord | null = null): TurnRecord[] {
    const cursor = after ? "AND (ended_at, device_id, stream_id, turn_id) > (?, ?, ?, ?)" : "";
    const args = after ? [after.endedAt, after.deviceId, after.streamId, after.turnId] : [];
    return (
      this.db
        .prepare(
          `SELECT * FROM device_capture_turns WHERE complete = 1 AND l0_done = 0 AND timeline_done = 1 AND resolved = 1 ${cursor}
           ORDER BY ended_at, device_id, stream_id, turn_id LIMIT ?`,
        )
        .all(...args, limit) as Record<string, unknown>[]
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

  /** True when the stream holds at least one row of the turn's key in `(startSeq, endSeq]`. */
  hasRowsOfKey(t: TurnRecord, startSeq: number): boolean {
    const keyed = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    const r = this.db.prepare(`SELECT 1 FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND ${keyed} AND seq > ? AND seq <= ? LIMIT 1`).get(t.deviceId, t.streamId, t.agentKey ? t.agentKey : t.pid, startSeq, t.endSeq);
    return !!r;
  }

  private async open(rows: { body: Buffer }[]): Promise<CaptureRow[]> {
    return Promise.all(rows.map(async (r) => JSON.parse((await gunzipAsync(r.body)).toString("utf8")) as CaptureRow));
  }

  /**
   * The rows of a turn, in order. A reply row (`res`) goes by its exchange: it belongs to the turn that holds the request row of
   * the exchange, so a reply that ends after the next turn began stays with its request, and the next turn does not take it.
   */
  async rowsOfTurn(t: TurnRecord, startSeq: number): Promise<CaptureRow[]> {
    const key = t.agentKey ? t.agentKey : t.pid;
    const keyed = (a: string) => (t.agentKey ? `${a}.agent_key = ?` : `${a}.agent_key IS NULL AND ${a}.pid IS ?`);
    const sql = `SELECT body FROM (
        SELECT r.body, r.seq FROM device_capture_rows r
        WHERE r.device_id = ? AND r.stream_id = ? AND r.seq > ? AND r.seq <= ? AND ${keyed("r")}
          AND NOT (r.kind = 'res' AND EXISTS (SELECT 1 FROM device_capture_rows q INDEXED BY device_capture_rows_ex WHERE q.device_id = r.device_id AND q.stream_id = r.stream_id AND q.ex = r.ex AND q.kind = 'req' AND q.seq <= ?))
        UNION ALL
        SELECT late.body, late.seq FROM device_capture_rows q
        JOIN device_capture_rows late INDEXED BY device_capture_rows_ex ON late.device_id = q.device_id AND late.stream_id = q.stream_id AND late.ex = q.ex
        WHERE q.device_id = ? AND q.stream_id = ? AND q.kind = 'req' AND q.seq > ? AND q.seq <= ? AND ${keyed("q")} AND late.kind = 'res' AND late.seq > ?
      ) ORDER BY seq`;
    const args = [t.deviceId, t.streamId, startSeq, t.endSeq, key, startSeq, t.deviceId, t.streamId, startSeq, t.endSeq, key, t.endSeq];
    return this.open(this.db.prepare(sql).all(...args) as { body: Buffer }[]);
  }

  /**
   * The rows of the given exchanges (sockets) of a turn's key up to `upToSeq`, in order. A socket that lives over
   * several turns needs its upgrade and its first frames to be read again: the deflate context runs from the first frame.
   */
  async rowsOfExchanges(t: TurnRecord, exchanges: string[], upToSeq: number): Promise<CaptureRow[]> {
    if (exchanges.length === 0 || upToSeq <= 0) return [];
    const marks = exchanges.map(() => "?").join(", ");
    const keyed = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    // Without the hint SQLite walks the key's whole stream up to `upToSeq` to skip the ORDER BY sort.
    const sql = `SELECT body FROM device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND seq <= ? AND ex IN (${marks}) AND ${keyed} ORDER BY seq`;
    return this.open(this.db.prepare(sql).all(t.deviceId, t.streamId, upToSeq, ...exchanges, t.agentKey ? t.agentKey : t.pid) as { body: Buffer }[]);
  }

  markComplete(t: TurnRecord, startSeq: number): void {
    this.db.prepare(`UPDATE device_capture_turns SET complete = 1, start_seq = ?, langfuse_done = 0 WHERE ${TURN}`).run(startSeq, t.deviceId, t.streamId, t.turnId);
  }

  /** A turn whose rows never arrived is complete but empty: nothing to write to L0 or to send to Langfuse. */
  private markNotRecorded(t: TurnRecord, startSeq: number): void {
    this.db.prepare(`UPDATE device_capture_turns SET complete = 1, start_seq = ?, recorded = 0, timeline_done = 1, l0_done = 1, langfuse_done = 1 WHERE ${TURN}`).run(startSeq, t.deviceId, t.streamId, t.turnId);
  }

  /** Complete turns not yet sent to Langfuse, oldest first: not waiting for a later time and not refused too often. */
  turnsWithoutLangfuse(limit: number, now: number): TurnRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM device_capture_turns WHERE complete = 1 AND langfuse_done = 0 AND langfuse_next_at <= ? AND langfuse_tries < ? ORDER BY ended_at LIMIT ?")
        .all(now, LANGFUSE_MAX_TRIES, limit) as Record<string, unknown>[]
    ).map((r) => this.turnOf(r));
  }

  /** Marks the turn sent unless a late reply reopened it since `t` was read. */
  setLangfuseDone(t: TurnRecord): void {
    this.db.prepare(`UPDATE device_capture_turns SET langfuse_done = 1 WHERE ${TURN} AND rev = ?`).run(t.deviceId, t.streamId, t.turnId, t.rev);
  }

  /** Langfuse could not be reached: the turn waits until `nextAt` and no try is counted. A turn reopened since `t` was read does not wait. */
  deferLangfuse(t: TurnRecord, nextAt: number): void {
    this.db.prepare(`UPDATE device_capture_turns SET langfuse_next_at = ? WHERE ${TURN} AND rev = ?`).run(nextAt, t.deviceId, t.streamId, t.turnId, t.rev);
  }

  /** Langfuse refused the turn: counts one try and returns the tries so far. A refusal of a revision a late reply replaced counts nothing. */
  addLangfuseTry(t: TurnRecord): number {
    this.db.prepare(`UPDATE device_capture_turns SET langfuse_tries = langfuse_tries + 1 WHERE ${TURN} AND rev = ?`).run(t.deviceId, t.streamId, t.turnId, t.rev);
    const r = this.db.prepare(`SELECT langfuse_tries AS n FROM device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { n: number } | undefined;
    return r?.n ?? LANGFUSE_MAX_TRIES;
  }

  /** True when the L0 of the turn is written. */
  isL0Done(t: TurnRecord): boolean {
    const r = this.db.prepare(`SELECT l0_done FROM device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { l0_done: number } | undefined;
    return !!r?.l0_done;
  }

  /** Complete turns whose task and team are not set yet, oldest first. */
  turnsWithoutResolve(limit: number): TurnRecord[] {
    return (this.db.prepare("SELECT * FROM device_capture_turns WHERE complete = 1 AND resolved = 0 ORDER BY ended_at LIMIT ?").all(limit) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** The turn as it is stored now, or null when it is gone. */
  turnOfKey(t: TurnRecord): TurnRecord | null {
    const r = this.db.prepare(`SELECT * FROM device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as Record<string, unknown> | undefined;
    return r ? this.turnOf(r) : null;
  }

  /** The checked task and the team of the turn; the step is done whatever they are, so the turn is not tried again. */
  setTaskAndTeam(t: TurnRecord, taskId: string | null, teamId: string | null): void {
    this.db.prepare(`UPDATE device_capture_turns SET task_id = ?, team_id = ?, resolved = 1 WHERE ${TURN}`).run(taskId, teamId, t.deviceId, t.streamId, t.turnId);
  }

  /**
   * `rounds` is how many human messages the turn holds now; the largest count seen stays, so a rewrite never counts a round twice.
   * The turn stays pending when a late reply reopened it since `t` was read; returns false then.
   */
  setL0(t: TurnRecord, ids: string[], rounds = 0): boolean {
    return this.tx(() => {
      const ins = this.db.prepare("INSERT OR IGNORE INTO device_capture_turn_l0 (device_id, stream_id, turn_id, l0_id) VALUES (?, ?, ?, ?)");
      for (const id of ids) ins.run(t.deviceId, t.streamId, t.turnId, id);
      const res = this.db.prepare(`UPDATE device_capture_turns SET l0_done = 1, l0_rounds = MAX(l0_rounds, ?) WHERE ${TURN} AND rev = ?`).run(rounds, t.deviceId, t.streamId, t.turnId, t.rev) as { changes: number | bigint };
      return Number(res.changes) > 0;
    });
  }

  // ── timeline ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Complete turns with no timeline, oldest end first per device and stream. A turn is listed only when no earlier turn of its
   * key waits for a timeline, so each key's turns are built in order (agy fills the results of one turn from the next).
   */
  turnsWithoutTimeline(limit: number): TurnRecord[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM device_capture_turns t WHERE complete = 1 AND recorded = 1 AND timeline_done = 0
             AND NOT EXISTS (
               SELECT 1 FROM device_capture_turns p WHERE p.device_id = t.device_id AND p.stream_id = t.stream_id
                 AND p.complete = 1 AND p.recorded = 1 AND p.timeline_done = 0 AND p.end_seq < t.end_seq
                 AND ((t.agent_key IS NOT NULL AND p.agent_key = t.agent_key) OR (t.agent_key IS NULL AND p.agent_key IS NULL AND p.pid IS t.pid)))
           ORDER BY device_id, stream_id, end_seq LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[]
    ).map((r) => this.turnOf(r));
  }

  /** The newest earlier turn of the same key that holds rows. */
  previousTurnOfKey(t: TurnRecord): TurnRecord | null {
    const keyed = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    const r = this.db
      .prepare(`SELECT * FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND recorded = 1 AND end_seq < ? ORDER BY end_seq DESC LIMIT 1`)
      .get(t.deviceId, t.streamId, t.agentKey ? t.agentKey : t.pid, t.endSeq) as Record<string, unknown> | undefined;
    return r ? this.turnOf(r) : null;
  }

  /** The items of a turn in order. */
  itemsOf(t: TurnRecord): TimelineItem[] {
    return (this.db.prepare("SELECT item FROM device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ? ORDER BY idx").all(t.deviceId, t.streamId, t.turnId) as { item: string }[]).map((r) => JSON.parse(r.item) as TimelineItem);
  }

  private replaceItems(t: TurnRecord, items: TimelineItem[]): void {
    this.db.prepare("DELETE FROM device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
    const ins = this.db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES (?, ?, ?, ?, ?)");
    items.forEach((item, i) => ins.run(t.deviceId, t.streamId, t.turnId, i, JSON.stringify(item)));
  }

  /**
   * The turn's items replace any earlier ones, in one transaction; `previous` rewrites the items of the turn before it. The turn
   * stays pending when a late reply reopened it since `t` was read: the next drain builds it again from all its rows.
   */
  setTimeline(t: TurnRecord, items: TimelineItem[], previous?: { turn: TurnRecord; items: TimelineItem[] }): void {
    this.tx(() => {
      this.replaceItems(t, items);
      if (previous) this.replaceItems(previous.turn, previous.items);
      this.db.prepare(`UPDATE device_capture_turns SET timeline_done = 1 WHERE ${TURN} AND rev = ?`).run(t.deviceId, t.streamId, t.turnId, t.rev);
    });
  }

  // ── reads ────────────────────────────────────────────────────────────────────────────────────

  /** The turns of one owner inside `scope`, newest first. The owner is part of every query; a row of another owner never matches. */
  turnsOf(userId: string, limit: number, offset: number, filter: { sessionId?: string; turnId?: string; scope?: ReadScope } = {}): TurnRecord[] {
    const where = ["user_id = ?", "complete = 1"];
    const args: (string | number)[] = [userId];
    if (filter.sessionId) (where.push("session_id = ?"), args.push(filter.sessionId));
    if (filter.turnId) (where.push("turn_id = ?"), args.push(filter.turnId));
    const scoped = scopeCondition(filter.scope ?? READ_ALL);
    where.push(scoped.sql);
    args.push(...scoped.args);
    return (this.db.prepare(`SELECT * FROM device_capture_turns WHERE ${where.join(" AND ")} ORDER BY ended_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** The teams of a user's turns (a turn with no team has none), or only those of turns with this checked task. */
  teamIdsOf(userId: string, taskId?: string): string[] {
    const rows = taskId
      ? this.db.prepare("SELECT DISTINCT team_id FROM device_capture_turns WHERE user_id = ? AND task_id = ? AND team_id IS NOT NULL").all(userId, taskId)
      : this.db.prepare("SELECT DISTINCT team_id FROM device_capture_turns WHERE user_id = ? AND team_id IS NOT NULL").all(userId);
    return (rows as { team_id: string }[]).map((r) => r.team_id);
  }

  /** The rows of a turn of this owner; none for a turn of another owner or a turn that was not recorded. */
  async rowsOfTurnFor(userId: string, t: TurnRecord): Promise<CaptureRow[]> {
    if (t.userId !== userId || !t.recorded) return [];
    return this.rowsOfTurn(t, t.startSeq);
  }

  oldestTurnAt(userId: string, scope: ReadScope = READ_ALL): number | null {
    const scoped = scopeCondition(scope);
    const r = this.db.prepare(`SELECT MIN(ended_at) AS m FROM device_capture_turns WHERE user_id = ? AND complete = 1 AND ${scoped.sql}`).get(userId, ...scoped.args) as { m: number | null };
    return r.m;
  }

  countRows(deviceId: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM device_capture_rows WHERE device_id = ?").get(deviceId) as { n: number | bigint }).n);
  }

  counts(): { rows: number; turns: number; turnL0: number; batches: number } {
    const n = (t: string) => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number | bigint }).n);
    return { rows: n("device_capture_rows"), turns: n("device_capture_turns"), turnL0: n("device_capture_turn_l0"), batches: n("device_capture_batches") };
  }

  // ── retention ────────────────────────────────────────────────────────────────────────────────

  expiredTurns(cutoffMs: number, limit: number): TurnRecord[] {
    return (this.db.prepare("SELECT * FROM device_capture_turns WHERE ended_at < ? ORDER BY ended_at LIMIT ?").all(cutoffMs, limit) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  l0IdsOfTurn(t: TurnRecord): string[] {
    return (this.db.prepare("SELECT l0_id FROM device_capture_turn_l0 WHERE device_id = ? AND stream_id = ? AND turn_id = ?").all(t.deviceId, t.streamId, t.turnId) as { l0_id: string }[]).map((r) => r.l0_id);
  }

  /** The turn, its rows, its items, its L0 links, in one transaction. The L0 rows themselves are the caller's, and go first. */
  deleteTurn(t: TurnRecord): number {
    return this.tx(() => {
      // A reply that came after the turn's end belongs to it (see rowsOfTurn) and goes with it: left behind, a later turn would
      // take it once its request is gone.
      const keyedQ = t.agentKey ? "q.agent_key = ?" : "q.agent_key IS NULL AND q.pid IS ?";
      const late = this.db
        .prepare(
          `DELETE FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND kind = 'res' AND seq > ? AND ex IN (
             SELECT q.ex FROM device_capture_rows q WHERE q.device_id = ? AND q.stream_id = ? AND q.kind = 'req' AND q.ex IS NOT NULL AND q.seq > ? AND q.seq <= ? AND ${keyedQ})`,
        )
        .run(t.deviceId, t.streamId, t.endSeq, t.deviceId, t.streamId, t.startSeq, t.endSeq, t.agentKey ? t.agentKey : t.pid) as { changes: number | bigint };
      // A reply in the turn's range whose request is in an earlier turn is that turn's, and stays while its request does.
      const keyed = t.agentKey ? "r.agent_key = ?" : "r.agent_key IS NULL AND r.pid IS ?";
      const sql = `DELETE FROM device_capture_rows AS r WHERE r.device_id = ? AND r.stream_id = ? AND r.seq > ? AND r.seq <= ? AND ${keyed}
          AND NOT (r.kind = 'res' AND EXISTS (SELECT 1 FROM device_capture_rows q INDEXED BY device_capture_rows_ex WHERE q.device_id = r.device_id AND q.stream_id = r.stream_id AND q.ex = r.ex AND q.kind = 'req' AND q.seq <= ?))`;
      const removed = Number(late.changes) + Number((this.db.prepare(sql).run(t.deviceId, t.streamId, t.startSeq, t.endSeq, t.agentKey ? t.agentKey : t.pid, t.startSeq) as { changes: number | bigint }).changes);
      this.db.prepare("DELETE FROM device_capture_turn_l0 WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare(`DELETE FROM device_capture_turns WHERE ${TURN}`).run(t.deviceId, t.streamId, t.turnId);
      return removed;
    });
  }

  /**
   * Rows that no turn took (background calls) age out by their own time. A row in the range of a turn of its key stays with
   * that turn, and so does a reply whose request stays: a retained turn that began before the cutoff keeps its request, so its
   * late reply never moves to a later turn (see rowsOfTurn).
   */
  deleteRowsBefore(cutoffMs: number): number {
    // One lookup per key kind, each on an index led by the key, so a row whose key has no turn costs one probe, not a scan of
    // every later turn in the stream.
    const inTurn = (a: string) =>
      `(EXISTS (SELECT 1 FROM device_capture_turns u INDEXED BY device_capture_turns_agent_end WHERE u.device_id = ${a}.device_id AND u.stream_id = ${a}.stream_id
           AND u.agent_key = ${a}.agent_key AND u.end_seq >= ${a}.seq AND u.start_seq < ${a}.seq)
        OR (${a}.agent_key IS NULL AND EXISTS (SELECT 1 FROM device_capture_turns u INDEXED BY device_capture_turns_pid_end WHERE u.device_id = ${a}.device_id
           AND u.stream_id = ${a}.stream_id AND u.agent_key IS NULL AND u.pid IS ${a}.pid AND u.end_seq >= ${a}.seq AND u.start_seq < ${a}.seq)))`;
    const sql = `DELETE FROM device_capture_rows AS r WHERE r.t < ? AND NOT ${inTurn("r")}
        AND NOT (r.kind = 'res' AND EXISTS (SELECT 1 FROM device_capture_rows q INDEXED BY device_capture_rows_ex
          WHERE q.device_id = r.device_id AND q.stream_id = r.stream_id AND q.ex = r.ex AND q.kind = 'req' AND q.seq < r.seq AND (q.t >= ? OR ${inTurn("q")})))`;
    return Number((this.db.prepare(sql).run(cutoffMs, cutoffMs) as { changes: number | bigint }).changes);
  }

  deleteBatchesBefore(cutoffMs: number): number {
    return Number((this.db.prepare("DELETE FROM device_capture_batches WHERE received_at < ?").run(cutoffMs) as { changes: number | bigint }).changes);
  }
}
