/**
 * The capture history on its own SQLite file beside the Core metadata file. Its own connection and its own tables, like the
 * login store. Nothing here is encrypted: a row body is the gzip of the row JSON (any gzip tool opens it), and the injected
 * recall and the project of a turn are plain text.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { promisify } from "node:util";
import { gunzip, gunzipSync, gzip, gzipSync } from "node:zlib";
import { buildProjectIdentity } from "./project-identity.js";
import { READ_ALL, type ReadScope } from "./read-access.js";
import type { SkillLoad, SkillLoadHow } from "./skill-loads.js";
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

/** A git value too large for one request: its chunks are staged as parts under `upload_id = sha256`, and Core streams them into the blob store. */
export interface GitBlobRef {
  /** Lowercase hex SHA-256 of the whole blob. */
  sha256: string;
  /** Bytes of the whole blob. */
  size: number;
  /** Number of staged chunks (each at most one part of base64 text). */
  total: number;
}

/** A git value: base64 inline when small, else a reference to a stored blob. */
export type GitBlob = string | GitBlobRef;

export interface GitUntracked {
  path: string;
  mode: number;
  /** Set for a symlink: its target, with no data. */
  link?: string;
  data?: GitBlob;
}

/** The git state a turn mark may carry. Core stores it as it is and never reads inside a patch or a file. */
export interface GitMark {
  /** The Paseo agent id: the chain of checkpoints is per pane. */
  pane: string;
  checkpoint?: {
    taken_at: number;
    top_remote: string;
    repos: { path: string; head: string; anchor?: string; patch: GitBlob }[];
    submodules: Record<string, string>;
    /** Paths of the submodules that were initialised on the machine of the pane. Absent from older plugins: every submodule then counts as initialised. */
    initialized?: string[];
  };
  changes?: { repos: { path: string; diff: GitBlob; untracked: GitUntracked[] }[] };
  /** SHA-256 of the tracked workspace at the end of the turn; set whenever there is a checkpoint or changes. */
  tree_hash?: string;
  /** The snapshot failed; nothing else is set then. */
  error?: string;
  /**
   * The checkpoint and the changes as one JSON blob `{ checkpoint?, changes? }`, for a state too large for one message. Set instead of
   * both of them; the blobs the content names are staged and linked to the turn like the ones of an inline state.
   */
  manifest?: GitBlobRef;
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
  /** Lowercase hex SHA-256 of the redacted row JSON, set by the plugin: a second row under the same number must carry the same digest. */
  d?: string;
  /** kind "gap": the plugin proves the numbers `seq` to `gap_to` are gone, and why. */
  gap_to?: number;
  /** Also kind "dropped": why Core kept only the number and the digest of the row. */
  reason?: string;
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
  /** Git checkpoint, uncommitted changes or snapshot error of the turn. A mark of an older plugin has none. */
  git?: GitMark;
  /** Lowercase hex SHA-256 of the mark JSON without this field. */
  d?: string;
}

/** A mark the plugin gave up on: its turn is lost, and the history shows where. */
export interface LostMark {
  turn_id: string;
  end_seq: number;
  ended_at: number;
  reason: string;
}

/** A range of queue numbers that is not stored: `pending` waits for the rows, `missing` is proven gone, `conflict` holds other content than the stored row. */
export interface GapRecord {
  kind: "row" | "mark" | "conflict";
  fromSeq: number;
  toSeq: number;
  turnId: string;
  state: "pending" | "missing" | "filled" | "conflict";
  reason: string;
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

/** A blob a batch names is not in the blob store when the batch is written (it was removed after it was moved). The caller moves it again. */
export class GitBlobMissing extends Error {
  constructor(readonly sha256: string) {
    super("git blob is not stored");
  }
}

/** A chunk of a blob, packed and ready to be written. */
export interface GitBlobChunk {
  sha256: string;
  idx: number;
  off: number;
  len: number;
  gz: Buffer;
}

/** The blobs a git mark names, stored form: a reference keeps its hash and size only. */
export type StoredGitBlob = string | { sha256: string; size: number };

/** Applies `f` to every blob of a git mark and returns a copy that holds the results. */
export function mapGitBlobs(g: GitMark, f: (b: GitBlob) => GitBlob): GitMark {
  const out: GitMark = { pane: g.pane };
  if (g.tree_hash !== undefined) out.tree_hash = g.tree_hash;
  if (g.error !== undefined) out.error = g.error;
  if (g.manifest) out.manifest = f(g.manifest) as GitBlobRef;
  if (g.checkpoint) out.checkpoint = { ...g.checkpoint, repos: g.checkpoint.repos.map((r) => ({ ...r, patch: f(r.patch) })) };
  if (g.changes) out.changes = { repos: g.changes.repos.map((r) => ({ ...r, diff: f(r.diff), untracked: r.untracked.map((u) => (u.data === undefined ? u : { ...u, data: f(u.data) })) })) };
  return out;
}

/**
 * The capture history has a file of its own beside the metadata file: it holds large rows and takes write transactions
 * that must never hold the file the login path reads (a slow metadata file made every agent request fail with 401 once).
 */
export const captureDbPath = (metadataDbPath: string): string =>
  metadataDbPath === ":memory:" ? metadataDbPath : metadataDbPath.replace(/(\.[A-Za-z0-9]+)?$/, ".history.db");

const nodeRequire = createRequire(import.meta.url);
/** The stored bytes of a turn that one step of a read takes. */
const READ_STEP_BYTES = 4 * 1024 * 1024;
/** One stored body as its row. */
const decodeRow = async (body: Buffer) => JSON.parse((await gunzipAsync(body)).toString("utf8")) as CaptureRow;
const TURN = "device_id = ? AND stream_id = ? AND turn_id = ?";
/** What a turn gets when its rows changed after it was built: every step runs again, and a build that read the older rows does not mark it done. */
const REOPEN = "timeline_done = 0, l0_done = 0, langfuse_done = 0, langfuse_failed = 0, langfuse_tries = 0, langfuse_next_at = 0, rev = rev + 1, recorded = 1";
/** What a write that opens complete turns again returns for `onTurnsChanged`. */
const CHANGED = "RETURNING user_id, session_id, agent_key, ended_at";

/** The steps that run on a complete turn after the store, and where a turn waits for each. The same text is the condition of the partial index of the step. */
const WAITING_INDEXES = {
  timeline: "complete = 1 AND recorded = 1 AND timeline_done = 0",
  task: "complete = 1 AND resolved = 0",
  l0: "complete = 1 AND l0_done = 0",
  langfuse: "complete = 1 AND langfuse_done = 0 AND langfuse_failed = 0",
};
export type TurnStep = keyof typeof WAITING_INDEXES;
/** What a turn needs to be taken up by a step (`t`), and what makes an earlier turn (`p`) hold it back: the earlier turn has not finished the same step. */
const STEP_SQL: Record<TurnStep, { ready: string; waits: string }> = {
  timeline: { ready: "t.recorded = 1 AND t.timeline_done = 0", waits: "p.recorded = 1 AND p.timeline_done = 0" },
  task: { ready: "t.resolved = 0", waits: "p.resolved = 0" },
  l0: { ready: "t.l0_done = 0 AND t.timeline_done = 1 AND t.resolved = 1", waits: "p.l0_done = 0" },
  langfuse: { ready: "t.langfuse_done = 0 AND t.langfuse_failed = 0 AND t.langfuse_next_at <= ?", waits: "p.langfuse_done = 0 AND p.langfuse_failed = 0" },
};

/** Where a stream's processing stands, for paging over streams. */
export interface StreamRef {
  deviceId: string;
  streamId: string;
}

/** An L1 notice that is due: the rounds one write of a turn added, sent once under a key made of the turn and its round total. */
export interface NoticeRecord extends StreamRef {
  turnId: string;
  sessionId: string;
  userId: string;
  teamId: string;
  agentId: string;
  roundTotal: number;
  rounds: number;
}

/** The runs of consecutive numbers in `seqs`, as [first, last] pairs. */
function runsOf(seqs: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const n of [...new Set(seqs)].sort((x, y) => x - y)) {
    const last = out.at(-1);
    if (last && last[1] === n - 1) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}

/** The runs of numbers in `lo..hi` that `seqs` does not hold. Walks `seqs`, never the range, so a wild range costs nothing. */
function absentRuns(seqs: number[], lo: number, hi: number): [number, number][] {
  const out: [number, number][] = [];
  let next = lo;
  for (const n of [...new Set(seqs)].filter((x) => x >= lo && x <= hi).sort((x, y) => x - y)) {
    if (n > next) out.push([next, n - 1]);
    next = n + 1;
  }
  if (next <= hi) out.push([next, hi]);
  return out;
}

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

/** A turn that a write made complete, or opened again. */
export type TurnChange = Pick<TurnRecord, "userId" | "sessionId" | "agentKey" | "endedAt">;

/** A stored load with the turn it came in, which holds its user, team, session, project and tool. */
export interface StoredSkillLoad {
  turn: TurnRecord;
  load: SkillLoad;
}

/** A skill name without its plugin, the key that a read of one skill looks up; the index holds this expression. */
const SHORT_SKILL_NAME = "substr(skill_name, instr(skill_name, ':') + 1)";
const SKILL_LOAD_COLUMNS = "l.item_key, l.call_id, l.how, l.skill_name, l.skill_path, l.partial, l.edited, l.sha256, l.loaded_at";
const SKILL_LOAD_TURN = "l.device_id = t.device_id AND l.stream_id = t.stream_id AND l.turn_id = t.turn_id";

/**
 * The pids under which the rows of one agent are stored, NULL included. In the index of the rows `pid` stands before `seq`,
 * so a lookup needs both the agent and a pid to reach a range of numbers. Binds: device, stream, agent.
 */
const AGENT_PIDS = `WITH RECURSIVE pids(pid) AS (
    VALUES (NULL)
    UNION
    SELECT (SELECT MIN(k.pid) FROM device_capture_rows k INDEXED BY device_capture_rows_key
            WHERE k.device_id = ? AND k.stream_id = ? AND k.agent_key = ? AND k.pid > COALESCE(pids.pid, -9e999))
    FROM pids
  ) `;

/**
 * How a statement reaches the rows of a turn's key, so that it reads only those rows. The index is named: left to choose,
 * SQLite can take the primary key and read every row of the range.
 */
function rowsByKey(t: TurnRecord) {
  const indexed = (a: string) => `device_capture_rows ${a} INDEXED BY device_capture_rows_key`;
  return t.agentKey
    ? { pids: AGENT_PIDS, pidArgs: [t.deviceId, t.streamId, t.agentKey], key: t.agentKey, from: (a: string) => `pids CROSS JOIN ${indexed(a)}`, where: (a: string) => `${a}.agent_key = ? AND ${a}.pid IS pids.pid` }
    : { pids: "", pidArgs: [], key: t.pid, from: indexed, where: (a: string) => `${a}.agent_key IS NULL AND ${a}.pid IS ?` };
}

export class DeviceCaptureStore {
  private db!: DatabaseSync;
  /** When skill loads were first turned on; null while they are off. */
  private skillLoadsSince: number | null = null;
  private readonly events: string[] = [];
  private readonly changed: TurnChange[] = [];
  /**
   * Set by a feature that follows complete turns. It runs inside the write transaction of the turns, before the commit, so the
   * turns and what it writes are stored together. A throw rolls back only what it wrote: the capture write still commits.
   */
  onTurnsChanged?: (turns: TurnChange[]) => void;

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
      CREATE TABLE IF NOT EXISTS device_capture_gaps (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, kind TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL,
        turn_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reason TEXT NOT NULL, first_seen_at INTEGER NOT NULL, closed_at INTEGER,
        PRIMARY KEY (device_id, stream_id, kind, from_seq, turn_id)
      );
      CREATE INDEX IF NOT EXISTS device_capture_gaps_state ON device_capture_gaps (device_id, stream_id, state, from_seq);
      CREATE TABLE IF NOT EXISTS device_capture_pieces (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, piece_id TEXT NOT NULL, kind TEXT NOT NULL, start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL, payload INTEGER NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, stream_id, piece_id)
      );
      CREATE TABLE IF NOT EXISTS device_capture_blocks (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, step TEXT NOT NULL, turn_id TEXT NOT NULL, reason TEXT NOT NULL,
        since INTEGER NOT NULL, tries INTEGER NOT NULL,
        PRIMARY KEY (device_id, stream_id, step)
      );
      CREATE TABLE IF NOT EXISTS device_capture_l1_outbox (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, round_total INTEGER NOT NULL, rounds INTEGER NOT NULL,
        team_id TEXT NOT NULL, agent_id TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (device_id, stream_id, turn_id, round_total)
      );
      CREATE INDEX IF NOT EXISTS device_capture_l1_outbox_unsent ON device_capture_l1_outbox (device_id, stream_id) WHERE sent = 0;
      CREATE TABLE IF NOT EXISTS device_capture_git (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, kind TEXT NOT NULL,
        pane TEXT NOT NULL, taken_at INTEGER NOT NULL, body BLOB NOT NULL, digest TEXT,
        PRIMARY KEY (device_id, stream_id, turn_id, kind)
      );
      CREATE TABLE IF NOT EXISTS device_capture_git_blob_refs (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, sha256 TEXT NOT NULL,
        PRIMARY KEY (device_id, stream_id, turn_id, sha256)
      );
      CREATE INDEX IF NOT EXISTS device_capture_git_blob_refs_sha ON device_capture_git_blob_refs (sha256);
      CREATE TABLE IF NOT EXISTS device_capture_git_blobs (
        sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, total INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_capture_git_blob_chunks (
        sha256 TEXT NOT NULL, idx INTEGER NOT NULL, off INTEGER NOT NULL, len INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (sha256, idx)
      );
      CREATE INDEX IF NOT EXISTS device_capture_git_blob_chunks_off ON device_capture_git_blob_chunks (sha256, off);
      CREATE TABLE IF NOT EXISTS device_capture_skill_loads (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_key TEXT NOT NULL,
        call_id TEXT, how TEXT NOT NULL, skill_name TEXT NOT NULL, skill_path TEXT,
        partial INTEGER NOT NULL, edited INTEGER NOT NULL, sha256 TEXT, loaded_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, stream_id, turn_id, item_key)
      );
      CREATE INDEX IF NOT EXISTS device_capture_skill_loads_name ON device_capture_skill_loads (${SHORT_SKILL_NAME});
      CREATE TABLE IF NOT EXISTS device_capture_skill_loads_start (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL);
    `);
    // A turn or a row stored before digests existed has none; a missing digest is "unknown" and never a conflict.
    this.addMissingColumns("device_capture_rows", { digest: "TEXT" });
    this.addMissingColumns("device_capture_git", { tree_hash: "TEXT" });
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
      digest: "TEXT",
      langfuse_failed: "INTEGER NOT NULL DEFAULT 0",
    });
    // Chunks of a blob that was never marked stored are what a crash left in the middle of a move; no move runs at start.
    this.db.exec("DELETE FROM device_capture_git_blob_chunks WHERE sha256 NOT IN (SELECT sha256 FROM device_capture_git_blobs)");
    // A turn that Langfuse refused too often before the flag existed is finished: it must not hold up the turns behind it.
    this.db.prepare("UPDATE device_capture_turns SET langfuse_failed = 1 WHERE complete = 1 AND langfuse_done = 0 AND langfuse_failed = 0 AND langfuse_tries >= ?").run(LANGFUSE_MAX_TRIES);
    // One partial index per step, ordered like the turns of a stream: the "does an earlier turn still wait" probe of the gates reads the first entry.
    for (const [name, where] of Object.entries(WAITING_INDEXES)) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS device_capture_turns_waiting_${name} ON device_capture_turns (device_id, stream_id, end_seq, ended_at, turn_id) WHERE ${where}`);
    }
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

  /** Turns the recording of skill loads on. The first time, `now` is stored as its start; it is never written again. */
  enableSkillLoads(now: number): void {
    this.db.prepare("INSERT OR IGNORE INTO device_capture_skill_loads_start (id, started_at) VALUES (1, ?)").run(now);
    this.skillLoadsSince = this.skillLoadsStartedAt();
  }

  skillLoadsStartedAt(): number | null {
    const r = this.db.prepare("SELECT started_at FROM device_capture_skill_loads_start WHERE id = 1").get() as { started_at: number } | undefined;
    return r ? Number(r.started_at) : null;
  }

  /** For the tables of a feature that must commit with the turns. */
  connection(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.tellTurnsChanged();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.changed.length = 0;
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private tellTurnsChanged(): void {
    const turns = this.changed.splice(0);
    if (!this.onTurnsChanged || turns.length === 0) return;
    this.db.exec("SAVEPOINT turns_changed");
    try {
      this.onTurnsChanged(turns);
    } catch (error) {
      this.db.exec("ROLLBACK TO turns_changed");
      this.events.push(`device-capture: follow-up of ${turns.length} turns failed: ${(error as Error).message}`);
    }
    this.db.exec("RELEASE turns_changed");
  }

  private noteReopened(rows: unknown[]): void {
    for (const r of rows as { user_id: string; session_id: string; agent_key: string | null; ended_at: number }[]) {
      this.changed.push({ userId: r.user_id, sessionId: r.session_id, agentKey: r.agent_key || null, endedAt: Number(r.ended_at) });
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
   *
   * `ordered` is the socket path: the caller has checked that the rows start at or below `through + 1` and cover their range
   * with rows or gap markers, so `through` only moves to the end of the range, and a row whose digest differs from the stored
   * one stores nothing and answers `conflict`. The legacy path (`ordered` off) takes an unknown stream from its first batch,
   * keeps what it holds on a digest clash, and records the numbers a batch lacks as `missing` gaps.
   */
  insertBatch(o: { deviceId: string; userId: string; streamId: string; batchId: string; fromSeq: number; toSeq: number; rows: CaptureRow[]; bodies: Buffer[]; marks: CaptureTurnMark[]; lostMarks?: LostMark[]; now: number; usedUploads?: { seq: number; uploadId: string }[]; gitBlobs?: GitBlobRef[]; manifestBlobs?: Map<string, string[]>; ordered?: boolean }): {
    stored: number; through: number; missing: number; completed: TurnRecord[]; completedCount: number; conflict?: { seq: number; turnId?: string }; clash: boolean; lateMarks: number;
  } {
    return this.tx(() => {
      const { deviceId: dev, streamId: st, now } = o;
      let through0 = this.throughSeq(dev, st);
      if (through0 === null) {
        // A legacy stream that Core does not know starts at the first batch: what the device pruned before it is gone and never comes.
        through0 = o.ordered ? 0 : Math.max(o.fromSeq - 1, 0);
        this.db.prepare("INSERT INTO device_capture_streams (device_id, stream_id, user_id, through_seq) VALUES (?, ?, ?, ?)").run(dev, st, o.userId, through0);
        if (!o.ordered && o.rows.length > 0 && through0 > 0) this.addGap(dev, st, "row", 1, through0, "", "missing", "before_first_batch", now);
      }
      const clash = this.digestClash(o);
      if (clash && o.ordered) {
        this.addGap(dev, st, "conflict", clash.seq, clash.seq, clash.turnId ?? "", "conflict", "conflict", now);
        this.reopenRange(dev, st, clash.seq, clash.seq, []);
        return { stored: 0, through: through0, missing: 0, completed: [], completedCount: 0, conflict: clash, clash: true, lateMarks: 0 };
      }
      const insertRow = this.db.prepare(
        "INSERT OR IGNORE INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, body, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let stored = 0;
      const replies: CaptureRow[] = [];
      // Rows that land at or below `through`: a fill of a gap or of an old hole. The turns that read them are built again.
      const late: CaptureRow[] = [];
      o.rows.forEach((r, i) => {
        if (r.kind === "gap") return;
        const res = insertRow.run(dev, st, r.seq, o.userId, r.kind, r.tool ?? null, r.ex ?? null, r.agent || null, r.pid ?? null, r.t, o.bodies[i]!, r.d ?? null) as { changes: number | bigint };
        stored += Number(res.changes);
        if (Number(res.changes) > 0) {
          if (r.kind === "res" && r.ex) replies.push(r);
          if (r.seq <= through0) late.push(r);
        }
      });
      // The staged parts of a rebuilt value go with the batch that used them, so a crash leaves both or neither.
      for (const u of o.usedUploads ?? []) this.db.prepare("DELETE FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ?").run(dev, st, u.seq, u.uploadId);
      for (const r of replies) this.reopenTurnOfReply(dev, st, r);
      const reopen: [number, number][] = [];
      for (const run of runsOf(late.map((r) => r.seq))) {
        this.carve(dev, st, run[0], run[1], "filled", "", now);
        reopen.push(run);
      }
      for (const m of o.rows) {
        if (m.kind !== "gap") continue;
        const reason = m.reason ?? "not_in_queue";
        this.carve(dev, st, m.seq, m.gap_to!, "missing", reason, now);
        // The part above `through` is new ground: it is lost in sequence, and `through` moves over it with the batch.
        const lo = Math.max(m.seq, through0 + 1);
        if (lo <= m.gap_to!) this.addGap(dev, st, "row", lo, m.gap_to!, "", "missing", reason, now);
        reopen.push([m.seq, m.gap_to!]);
      }
      for (const l of o.lostMarks ?? []) {
        this.addGap(dev, st, "mark", l.end_seq, l.end_seq, l.turn_id, "missing", l.reason, now);
        reopen.push([l.end_seq, l.end_seq]);
      }
      const insertTurn = this.db.prepare(
        "INSERT OR IGNORE INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, pid, end_seq, ended_at, injected, project, task_claim, task_claim_kind, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let lateMarks = 0;
      for (const m of o.marks) {
        // Only the derived project is kept: the key still holds the remote path or the local folder.
        const p = buildProjectIdentity({ gitRemote: m.git_remote, gitToplevel: m.git_toplevel, deviceId: dev });
        const project = p.projectKey && p.projectHash ? JSON.stringify({ key: p.projectKey, hash: p.projectHash, name: p.projectName }) : null;
        const claim = m.task_id || null;
        const kind = m.task_id === undefined ? "absent" : claim ? "id" : "none";
        const res = insertTurn.run(dev, st, m.turn_id, o.userId, m.session_id, m.tool, m.key.agent || null, m.key.pid ?? null, m.end_seq, m.ended_at, typeof m.injected === "string" ? m.injected || null : null, project, claim, kind, m.d ?? null) as { changes: number | bigint };
        if (Number(res.changes) > 0 && this.reopenSuccessor(dev, st, m)) lateMarks += 1;
        // The git rows belong to the turn row: a turn stored already keeps the git state it has.
        if (Number(res.changes) > 0 && m.git) this.storeGit(dev, st, m, m.git, o.manifestBlobs?.get(m.turn_id));
      }
      // Chunks staged for this batch are used or not needed (a turn stored already): either way they go with it.
      for (const b of o.gitBlobs ?? []) this.db.prepare("DELETE FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND upload_id = ?").run(dev, st, b.sha256);
      let through = through0;
      let missing = 0;
      if (o.rows.length > 0) {
        // The batch range counts as held: a number of it that the batch lacks was pruned on the device, sat on a damaged line, or is a gap now.
        through = Math.max(through0, o.toSeq);
        const seqs = o.rows.filter((r) => r.kind !== "gap").map((r) => r.seq);
        missing = o.toSeq - o.fromSeq + 1 - new Set(seqs).size;
        if (!o.ordered) for (const [lo, hi] of absentRuns(seqs, Math.max(o.fromSeq, through0 + 1), o.toSeq)) this.addGap(dev, st, "row", lo, hi, "", "missing", "missing_in_batch", now);
      }
      this.setThrough(dev, st, through);
      if (o.ordered) {
        // A mark that proves rows above `through` counts as a piece of its own: it is stored already and waits for the rows.
        const piece = this.db.prepare("INSERT OR IGNORE INTO device_capture_pieces (device_id, stream_id, piece_id, kind, start_seq, end_seq, payload, received_at) VALUES (?, ?, ?, 'mark', ?, ?, 1, ?)");
        for (const m of o.marks) if (m.end_seq > through) piece.run(dev, st, `mark:${m.turn_id}`, m.end_seq, m.end_seq, now);
      }
      this.db.prepare("INSERT OR IGNORE INTO device_capture_batches (device_id, batch_id, stream_id, user_id, from_seq, to_seq, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(dev, o.batchId, st, o.userId, o.fromSeq, o.toSeq, now);
      const exs = [...new Set(late.map((r) => r.ex).filter((e): e is string => !!e))];
      for (const [lo, hi] of reopen) this.reopenRange(dev, st, lo, hi, exs);
      // Completion shares the transaction: a crash cannot leave the batch stored with its turns open.
      // Every mark at or below the old `through` is complete already, except a mark that this batch brought late.
      const done = this.completeReady(dev, st, through, o.marks.reduce((low, m) => Math.min(low, m.end_seq - 1), through0));
      return { stored, through, missing, completed: done.completed, completedCount: done.count, clash: !!clash, lateMarks };
    });
  }

  /**
   * Stores the git state of a new turn: one row per kind and the links to its blobs. The blobs are in the blob store already (the
   * caller moved them in small steps before this transaction), so this write stays short whatever the size of a blob.
   */
  private storeGit(dev: string, st: string, m: CaptureTurnMark, g: GitMark, inner: string[] = []): void {
    // `inner` are the blobs a manifest names: linked to the turn as well, so the blob route serves them under the turn's read scope.
    const used = new Set<string>(inner);
    mapGitBlobs(g, (b) => (typeof b !== "string" && used.add(b.sha256), b));
    const sizeCheck = this.db.prepare("SELECT 1 FROM device_capture_git_blobs WHERE sha256 = ?");
    for (const sha of inner) if (!sizeCheck.get(sha)) throw new GitBlobMissing(sha);
    // The size comes from the stored blob, not from the reference: a later reference may claim another size for the same hash.
    const sizeOf = this.db.prepare("SELECT size FROM device_capture_git_blobs WHERE sha256 = ?");
    const stored = mapGitBlobs(g, (b) => {
      if (typeof b === "string") return b;
      const meta = sizeOf.get(b.sha256) as { size: number | bigint } | undefined;
      if (!meta) throw new GitBlobMissing(b.sha256);
      return { sha256: b.sha256, size: Number(meta.size) } as unknown as GitBlob;
    });
    const put = this.db.prepare("INSERT OR IGNORE INTO device_capture_git (device_id, stream_id, turn_id, kind, pane, taken_at, body, digest, tree_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const row = (kind: "checkpoint" | "changes" | "error" | "manifest", takenAt: number, body: unknown) =>
      put.run(dev, st, m.turn_id, kind, g.pane, takenAt, gzipSync(JSON.stringify(body)), m.d ?? null, g.tree_hash ?? null);
    if (stored.checkpoint) row("checkpoint", stored.checkpoint.taken_at, stored.checkpoint);
    if (stored.changes) row("changes", m.ended_at, stored.changes);
    if (stored.error !== undefined) row("error", m.ended_at, { error: stored.error });
    if (stored.manifest) row("manifest", m.ended_at, { manifest: stored.manifest });
    const link = this.db.prepare("INSERT OR IGNORE INTO device_capture_git_blob_refs (device_id, stream_id, turn_id, sha256) VALUES (?, ?, ?, ?)");
    for (const sha of used) link.run(dev, st, m.turn_id, sha);
  }

  // The steps of moving a blob from its staged chunks into the blob store. The caller reads them one chunk at a time between
  // yields to the event loop and writes them in groups; a blob is stored (in `device_capture_git_blobs`) only after every chunk
  // is in and the whole checks out.

  /**
   * A reader of the staged chunks of one blob: the base64 text of chunk `idx`, or undefined when it is not staged. Where each
   * chunk lies is read once, so that a chunk is then found by its whole primary key: no index holds (upload, idx), and a look-up
   * by the two would walk the chunks of the blob from the first one each time.
   */
  gitBlobReader(dev: string, st: string, sha256: string): (idx: number) => string | undefined {
    const list = this.db.prepare("SELECT idx, seq FROM device_capture_parts INDEXED BY device_capture_parts_upload WHERE device_id = ? AND stream_id = ? AND upload_id = ?");
    const one = this.db.prepare("SELECT data FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ? AND idx = ?");
    const places = () => {
      const at = new Map<number, number>();
      // Of a chunk staged under two numbers, the first staged one is read.
      for (const r of list.all(dev, st, sha256) as { idx: number; seq: number }[]) if (!at.has(r.idx)) at.set(r.idx, r.seq);
      return at;
    };
    let at = places();
    const read = (idx: number) => {
      const seq = at.get(idx);
      return seq === undefined ? undefined : (one.get(dev, st, seq, sha256, idx) as { data: string } | undefined)?.data;
    };
    // A chunk can be removed, and staged again under another number, after its place was read: then the places are read again.
    return (idx) => read(idx) ?? ((at = places()), read(idx));
  }

  /** One chunk; a chunk written again (a retry after a crash) replaces the earlier one. */
  putGitBlobChunk(sha256: string, idx: number, off: number, len: number, gz: Buffer): void {
    this.db.prepare("INSERT OR REPLACE INTO device_capture_git_blob_chunks (sha256, idx, off, len, data) VALUES (?, ?, ?, ?, ?)").run(sha256, idx, off, len, gz);
  }

  /** Marks the blob stored. Called only after every chunk is in and the hash and size of the whole were checked. */
  finishGitBlob(ref: GitBlobRef): void {
    this.db.prepare("INSERT OR IGNORE INTO device_capture_git_blobs (sha256, size, total) VALUES (?, ?, ?)").run(ref.sha256, ref.size, ref.total);
  }

  /**
   * One transaction for a group of chunks: all of them, and for each blob in `done` (every chunk in, hash and size checked) the mark
   * that it is stored and one step of the delete of its staged chunks. Returns the blobs whose step was full, so more may be staged.
   */
  putGitBlobGroup(dev: string, st: string, chunks: GitBlobChunk[], done: GitBlobRef[], clearStep: number): string[] {
    return this.tx(() => {
      for (const c of chunks) this.putGitBlobChunk(c.sha256, c.idx, c.off, c.len, c.gz);
      const left: string[] = [];
      for (const ref of done) {
        this.finishGitBlob(ref);
        if (this.deleteGitBlobUploadStep(dev, st, ref.sha256, clearStep) === clearStep) left.push(ref.sha256);
      }
      return left;
    });
  }

  /** Removes chunks of a blob that is not marked stored (a wrong blob, or what a crash left). */
  dropGitBlobChunks(sha256: string): void {
    this.db.prepare("DELETE FROM device_capture_git_blob_chunks WHERE sha256 = ? AND NOT EXISTS (SELECT 1 FROM device_capture_git_blobs b WHERE b.sha256 = ?)").run(sha256, sha256);
  }

  /** Deletes at most `limit` staged chunks of a blob; returns how many went, so the caller loops with a yield in between. */
  deleteGitBlobUploadStep(dev: string, st: string, sha256: string, limit: number): number {
    const r = this.db.prepare("DELETE FROM device_capture_parts WHERE rowid IN (SELECT rowid FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND upload_id = ? LIMIT ?)").run(dev, st, sha256, limit) as { changes: number | bigint };
    return Number(r.changes);
  }

  /** True when the blob is stored whole. */
  hasGitBlob(sha256: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM device_capture_git_blobs WHERE sha256 = ?").get(sha256);
  }

  /** The git state of a turn as stored, or null when it has none. */
  gitOf(t: TurnRecord): { pane: string; tree_hash?: string; checkpoint?: unknown; changes?: unknown; error?: string; manifest?: unknown } | null {
    const rows = this.db.prepare("SELECT kind, pane, tree_hash, body FROM device_capture_git WHERE device_id = ? AND stream_id = ? AND turn_id = ?").all(t.deviceId, t.streamId, t.turnId) as { kind: string; pane: string; tree_hash: string | null; body: Uint8Array }[];
    if (rows.length === 0) return null;
    const out: { pane: string; tree_hash?: string; checkpoint?: unknown; changes?: unknown; error?: string; manifest?: unknown } = { pane: rows[0]!.pane };
    for (const r of rows) {
      if (r.tree_hash) out.tree_hash = r.tree_hash;
      const body = JSON.parse(gunzipSync(r.body).toString("utf8")) as Record<string, unknown>;
      if (r.kind === "error") out.error = String(body.error);
      else if (r.kind === "manifest") out.manifest = body.manifest;
      else out[r.kind as "checkpoint" | "changes"] = body;
    }
    return out;
  }

  /** True when the turn names this blob. */
  turnNamesGitBlob(t: TurnRecord, sha256: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM device_capture_git_blob_refs WHERE device_id = ? AND stream_id = ? AND turn_id = ? AND sha256 = ?").get(t.deviceId, t.streamId, t.turnId, sha256);
  }

  /** A slice of a stored blob: the bytes from `offset`, at most `length`, reading only the chunks that overlap it. Null when the blob is not stored. */
  gitBlobSlice(sha256: string, offset: number, length: number): { size: number; data: Buffer } | null {
    const meta = this.db.prepare("SELECT size FROM device_capture_git_blobs WHERE sha256 = ?").get(sha256) as { size: number | bigint } | undefined;
    if (!meta) return null;
    const size = Number(meta.size);
    const end = Math.min(size, offset + length);
    if (offset >= end) return { size, data: Buffer.alloc(0) };
    const chunks = this.db
      .prepare("SELECT off, len, data FROM device_capture_git_blob_chunks WHERE sha256 = ? AND off < ? AND off + len > ? ORDER BY idx")
      .all(sha256, end, offset) as { off: number | bigint; len: number | bigint; data: Uint8Array }[];
    const parts = chunks.map((c) => {
      const raw = gunzipSync(c.data);
      const from = Math.max(offset - Number(c.off), 0);
      const to = Math.min(end - Number(c.off), Number(c.len));
      return raw.subarray(from, to);
    });
    return { size, data: Buffer.concat(parts) };
  }

  /** Drops the git rows and links of a turn, and every blob that no turn names any more. Runs inside the turn's delete transaction. */
  private deleteGit(t: TurnRecord): void {
    const shas = (this.db.prepare("SELECT sha256 FROM device_capture_git_blob_refs WHERE device_id = ? AND stream_id = ? AND turn_id = ?").all(t.deviceId, t.streamId, t.turnId) as { sha256: string }[]).map((r) => r.sha256);
    this.db.prepare("DELETE FROM device_capture_git WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
    this.db.prepare("DELETE FROM device_capture_git_blob_refs WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
    const left = this.db.prepare("SELECT 1 FROM device_capture_git_blob_refs WHERE sha256 = ? LIMIT 1");
    for (const sha of shas) {
      if (left.get(sha)) continue;
      this.db.prepare("DELETE FROM device_capture_git_blob_chunks WHERE sha256 = ?").run(sha);
      this.db.prepare("DELETE FROM device_capture_git_blobs WHERE sha256 = ?").run(sha);
    }
  }

  /** The first row or mark whose digest differs from the stored one under the same number or turn id. A missing digest on either side is no clash. */
  private digestClash(o: { deviceId: string; streamId: string; rows: CaptureRow[]; marks: CaptureTurnMark[] }): { seq: number; turnId?: string } | null {
    const row = this.db.prepare("SELECT digest FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?");
    for (const r of o.rows) {
      if (r.kind === "gap" || !r.d) continue;
      const have = row.get(o.deviceId, o.streamId, r.seq) as { digest: string | null } | undefined;
      if (have?.digest && have.digest !== r.d) return { seq: r.seq };
    }
    const turn = this.db.prepare(`SELECT digest FROM device_capture_turns WHERE ${TURN}`);
    const gitRow = this.db.prepare("SELECT digest FROM device_capture_git WHERE device_id = ? AND stream_id = ? AND turn_id = ? LIMIT 1");
    for (const m of o.marks) {
      if (!m.d) continue;
      const have = turn.get(o.deviceId, o.streamId, m.turn_id) as { digest: string | null } | undefined;
      if (have?.digest && have.digest !== m.d) return { seq: m.end_seq, turnId: m.turn_id };
      // A turn stored before it carried a digest can still hold git rows under another one.
      if (m.git) {
        const g = gitRow.get(o.deviceId, o.streamId, m.turn_id) as { digest: string | null } | undefined;
        if (g?.digest && g.digest !== m.d) return { seq: m.end_seq, turnId: m.turn_id };
      }
    }
    return null;
  }

  /** Completes the marks whose rows are all here, oldest end first. A turn with no rows of its key is empty, unless a gap covers its range. */
  private completeReady(dev: string, st: string, through: number, after: number): { completed: TurnRecord[]; count: number } {
    const completed: TurnRecord[] = [];
    let count = 0;
    for (const t of this.readyTurns(dev, st, through, after)) {
      const startSeq = this.previousEnd(t);
      if (this.hasRowsOfKey(t, startSeq) || this.hasGap(dev, st, startSeq, t.endSeq)) {
        this.markComplete(t, startSeq);
        completed.push({ ...t, startSeq, complete: true });
      } else {
        this.markNotRecorded(t, startSeq);
      }
      count += 1;
    }
    return { completed, count };
  }

  /** A turn that arrives with a lower end than a complete turn of its key takes its place before it: the successor starts at the new end and is built again. */
  private reopenSuccessor(dev: string, st: string, m: CaptureTurnMark): boolean {
    const keyed = m.key.agent ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    const next = this.db
      .prepare(`SELECT turn_id FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND end_seq > ? ORDER BY end_seq, ended_at, turn_id LIMIT 1`)
      .get(dev, st, m.key.agent ? m.key.agent : (m.key.pid ?? null), m.end_seq) as { turn_id: string } | undefined;
    if (!next) return false;
    this.noteReopened(this.db.prepare(`UPDATE device_capture_turns SET start_seq = ?, ${REOPEN} WHERE ${TURN} ${CHANGED}`).all(m.end_seq, dev, st, next.turn_id));
    return true;
  }

  /** Builds again every complete turn that holds a number of `lo..hi`, or reads an exchange of `exs` from its own rows, and the turn after an agy turn that is built again. */
  private reopenRange(dev: string, st: string, lo: number, hi: number, exs: string[]): void {
    const marks = exs.map(() => "?").join(", ");
    const reads = exs.length === 0 ? "" : ` OR EXISTS (SELECT 1 FROM device_capture_rows r INDEXED BY device_capture_rows_ex WHERE r.device_id = t.device_id AND r.stream_id = t.stream_id AND r.ex IN (${marks})
        AND r.seq > t.start_seq AND r.seq <= t.end_seq AND r.agent_key IS t.agent_key AND (t.agent_key IS NOT NULL OR r.pid IS t.pid))`;
    const hit = this.db
      .prepare(`SELECT turn_id, tool, agent_key, pid, end_seq FROM device_capture_turns t WHERE device_id = ? AND stream_id = ? AND complete = 1 AND ((start_seq < ? AND end_seq >= ?)${reads})`)
      .all(dev, st, hi, lo, ...exs) as { turn_id: string; tool: string; agent_key: string | null; pid: number | null; end_seq: number }[];
    const ids = new Set(hit.map((h) => h.turn_id));
    for (const h of hit) {
      if (h.tool !== "agy") continue;
      const keyed = h.agent_key ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
      const next = this.db
        .prepare(`SELECT turn_id FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND end_seq > ? ORDER BY end_seq, ended_at, turn_id LIMIT 1`)
        .get(dev, st, h.agent_key ? h.agent_key : h.pid, h.end_seq) as { turn_id: string } | undefined;
      if (next) ids.add(next.turn_id);
    }
    const up = this.db.prepare(`UPDATE device_capture_turns SET ${REOPEN} WHERE ${TURN} ${CHANGED}`);
    for (const id of ids) this.noteReopened(up.all(dev, st, id));
  }

  // ── gaps, pieces and the two cursors ─────────────────────────────────────────────────────────

  /** Lines for the log, one per gap change of the last write: the store has no logger. */
  takeEvents(): string[] {
    return this.events.splice(0);
  }

  private addGap(dev: string, st: string, kind: GapRecord["kind"], from: number, to: number, turnId: string, state: GapRecord["state"], reason: string, now: number, firstSeen = now): void {
    this.db
      .prepare("INSERT OR REPLACE INTO device_capture_gaps (device_id, stream_id, kind, from_seq, to_seq, turn_id, state, reason, first_seen_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(dev, st, kind, from, to, turnId, state, reason, firstSeen, state === "pending" ? null : now);
    this.events.push(`device-capture: gap device=${dev} stream=${st} kind=${kind} range=${from}-${to} state=${state} reason=${reason}`);
  }

  /** Turns the part of every pending row gap inside `a..b` into `state`; what lies outside stays pending (a split). */
  private carve(dev: string, st: string, a: number, b: number, state: "filled" | "missing", reason: string, now: number): void {
    const hit = this.db
      .prepare("SELECT from_seq, to_seq, reason, first_seen_at FROM device_capture_gaps WHERE device_id = ? AND stream_id = ? AND kind = 'row' AND state = 'pending' AND from_seq <= ? AND to_seq >= ? ORDER BY from_seq")
      .all(dev, st, b, a) as { from_seq: number; to_seq: number; reason: string; first_seen_at: number }[];
    for (const g of hit) {
      this.db.prepare("DELETE FROM device_capture_gaps WHERE device_id = ? AND stream_id = ? AND kind = 'row' AND from_seq = ? AND turn_id = ''").run(dev, st, g.from_seq);
      if (g.from_seq < a) this.addGap(dev, st, "row", g.from_seq, a - 1, "", "pending", g.reason, now, g.first_seen_at);
      if (b < g.to_seq) this.addGap(dev, st, "row", b + 1, g.to_seq, "", "pending", g.reason, now, g.first_seen_at);
      this.addGap(dev, st, "row", Math.max(a, g.from_seq), Math.min(b, g.to_seq), "", state, state === "filled" ? g.reason : reason, now, g.first_seen_at);
    }
  }

  /**
   * True when a gap that is not filled lies in the number range `(start, end]`: a turn with no rows there is not empty, its rows
   * are lost or on their way. Numbers before the first batch of a legacy stream are not counted: the device pruned them before
   * Core knew the stream, so a turn in them held nothing Core could have had.
   */
  private hasGap(dev: string, st: string, start: number, end: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM device_capture_gaps WHERE device_id = ? AND stream_id = ? AND state <> 'filled' AND reason <> 'before_first_batch' AND from_seq <= ? AND to_seq > ? LIMIT 1").get(dev, st, end, start);
  }

  /** The gaps that show in a turn, oldest first: those that lie in its range, and a lost mark whose end is in it. */
  gapsOf(t: TurnRecord): GapRecord[] {
    const rows = this.db
      .prepare("SELECT kind, from_seq, to_seq, turn_id, state, reason FROM device_capture_gaps WHERE device_id = ? AND stream_id = ? AND state <> 'filled' AND from_seq <= ? AND to_seq > ? ORDER BY from_seq, kind")
      .all(t.deviceId, t.streamId, t.endSeq, t.startSeq) as { kind: GapRecord["kind"]; from_seq: number; to_seq: number; turn_id: string; state: GapRecord["state"]; reason: string }[];
    return rows.map((r) => ({ kind: r.kind, fromSeq: r.from_seq, toSeq: r.to_seq, turnId: r.turn_id, state: r.state, reason: r.reason }));
  }

  /** Moves the processing cursor. A mark piece the cursor reached has nothing left to wait for. */
  private setThrough(dev: string, st: string, through: number): void {
    this.db.prepare("UPDATE device_capture_streams SET through_seq = ? WHERE device_id = ? AND stream_id = ?").run(through, dev, st);
    this.db.prepare("DELETE FROM device_capture_pieces WHERE device_id = ? AND stream_id = ? AND kind = 'mark' AND end_seq <= ?").run(dev, st, through);
  }

  /**
   * The two cursors. `through` is where processing stands: every number up to it is a stored row or covered by a gap.
   * `stored` is where delivery is confirmed: it stops below the first pending gap, so the device keeps every row above it.
   */
  cursors(dev: string, st: string): { through: number; stored: number } {
    const through = this.throughSeq(dev, st) ?? 0;
    const g = this.db.prepare("SELECT MIN(from_seq) AS m FROM device_capture_gaps WHERE device_id = ? AND stream_id = ? AND kind = 'row' AND state = 'pending'").get(dev, st) as { m: number | null };
    return { through, stored: g.m === null ? through : Math.min(through, g.m - 1) };
  }

  pendingGaps(dev: string, st: string): { from: number; to: number }[] {
    return (this.db.prepare("SELECT from_seq, to_seq FROM device_capture_gaps WHERE device_id = ? AND stream_id = ? AND kind = 'row' AND state = 'pending' ORDER BY from_seq").all(dev, st) as { from_seq: number; to_seq: number }[]).map((r) => ({ from: r.from_seq, to: r.to_seq }));
  }

  /** Records a piece that arrived ahead of a hole. Returns true when the piece is new; a piece seen before is not counted again, and gets its payload back. */
  addPiece(o: { deviceId: string; streamId: string; pieceId: string; startSeq: number; endSeq: number; payload: boolean; now: number }): boolean {
    const res = this.db
      .prepare("INSERT OR IGNORE INTO device_capture_pieces (device_id, stream_id, piece_id, kind, start_seq, end_seq, payload, received_at) VALUES (?, ?, ?, 'batch', ?, ?, ?, ?)")
      .run(o.deviceId, o.streamId, o.pieceId, o.startSeq, o.endSeq, o.payload ? 1 : 0, o.now) as { changes: number | bigint };
    if (Number(res.changes) === 0 && o.payload) this.setPayload(o.deviceId, o.streamId, o.pieceId, true);
    return Number(res.changes) > 0;
  }

  setPayload(dev: string, st: string, pieceId: string, held: boolean): void {
    this.db.prepare("UPDATE device_capture_pieces SET payload = ? WHERE device_id = ? AND stream_id = ? AND piece_id = ?").run(held ? 1 : 0, dev, st, pieceId);
  }

  hasPiece(dev: string, st: string, pieceId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM device_capture_pieces WHERE device_id = ? AND stream_id = ? AND piece_id = ?").get(dev, st, pieceId);
  }

  deletePiece(dev: string, st: string, pieceId: string): void {
    this.db.prepare("DELETE FROM device_capture_pieces WHERE device_id = ? AND stream_id = ? AND piece_id = ?").run(dev, st, pieceId);
  }

  /** The lowest piece the cursor has reached: a batch that starts at or below `through + 1`. */
  nextReadyPiece(dev: string, st: string): { pieceId: string; startSeq: number; endSeq: number; payload: boolean } | null {
    const through = this.throughSeq(dev, st) ?? 0;
    const r = this.db
      .prepare("SELECT piece_id, start_seq, end_seq, payload FROM device_capture_pieces WHERE device_id = ? AND stream_id = ? AND kind = 'batch' AND start_seq <= ? ORDER BY start_seq, piece_id LIMIT 1")
      .get(dev, st, through + 1) as { piece_id: string; start_seq: number; end_seq: number; payload: number } | undefined;
    return r ? { pieceId: r.piece_id, startSeq: r.start_seq, endSeq: r.end_seq, payload: r.payload === 1 } : null;
  }

  /** How many pieces the stream holds, and the ranges whose payload is gone and must be sent again. */
  pieceState(dev: string, st: string): { count: number; resend: { from: number; to: number }[] } {
    const n = this.db.prepare("SELECT COUNT(*) AS n FROM device_capture_pieces WHERE device_id = ? AND stream_id = ?").get(dev, st) as { n: number | bigint };
    const lost = this.db.prepare("SELECT start_seq, end_seq FROM device_capture_pieces WHERE device_id = ? AND stream_id = ? AND kind = 'batch' AND payload = 0 ORDER BY start_seq").all(dev, st) as { start_seq: number; end_seq: number }[];
    return { count: Number(n.n), resend: lost.map((r) => ({ from: r.start_seq, to: r.end_seq })) };
  }

  /**
   * The open hole: the numbers after `through` up to the lowest piece, with the count of pieces that wait behind it. A batch
   * piece ends the range at its start minus one; a mark piece at its own end, when that is lower. Null when no piece waits.
   */
  hole(dev: string, st: string): { from: number; to: number; pieces: number } | null {
    const through = this.throughSeq(dev, st) ?? 0;
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n, MIN(CASE WHEN kind = 'batch' THEN start_seq END) AS rs, MIN(CASE WHEN kind = 'mark' THEN end_seq END) AS me FROM device_capture_pieces
         WHERE device_id = ? AND stream_id = ? AND ((kind = 'batch' AND start_seq > ?) OR (kind = 'mark' AND end_seq > ?))`,
      )
      .get(dev, st, through + 1, through) as { n: number | bigint; rs: number | null; me: number | null };
    if (Number(r.n) === 0) return null;
    const to = Math.min(r.rs === null ? Infinity : r.rs - 1, r.me ?? Infinity);
    return { from: through + 1, to, pieces: Number(r.n) };
  }

  /** Processes past the open hole: it becomes a pending gap, `through` moves to its end, and the marks that reach it complete. */
  forceHole(o: { deviceId: string; userId: string; streamId: string; now: number }): { from: number; to: number; completed: TurnRecord[]; completedCount: number } | null {
    return this.tx(() => {
      const h = this.hole(o.deviceId, o.streamId);
      if (!h) return null;
      this.db.prepare("INSERT OR IGNORE INTO device_capture_streams (device_id, stream_id, user_id, through_seq) VALUES (?, ?, ?, 0)").run(o.deviceId, o.streamId, o.userId);
      this.addGap(o.deviceId, o.streamId, "row", h.from, h.to, "", "pending", "not_received", o.now);
      this.setThrough(o.deviceId, o.streamId, h.to);
      const done = this.completeReady(o.deviceId, o.streamId, h.to, h.from - 1);
      return { from: h.from, to: h.to, completed: done.completed, completedCount: done.count };
    });
  }

  /**
   * Drops a waiting batch whose content cannot be stored (it differs from what is stored). Its range is not lost silently: the part
   * above `through` becomes a pending gap with the reason, `through` moves over it, and the turns that reach it complete.
   */
  skipPiece(o: { deviceId: string; streamId: string; pieceId: string; reason: string; now: number }): { from: number; to: number; completed: TurnRecord[] } | null {
    return this.tx(() => {
      const { deviceId: dev, streamId: st } = o;
      const piece = this.db.prepare("SELECT end_seq FROM device_capture_pieces WHERE device_id = ? AND stream_id = ? AND piece_id = ?").get(dev, st, o.pieceId) as { end_seq: number } | undefined;
      this.deletePiece(dev, st, o.pieceId);
      const through = this.throughSeq(dev, st) ?? 0;
      if (!piece || piece.end_seq <= through) return null;
      this.addGap(dev, st, "row", through + 1, piece.end_seq, "", "pending", o.reason, o.now);
      this.setThrough(dev, st, piece.end_seq);
      this.reopenRange(dev, st, through + 1, piece.end_seq, []);
      return { from: through + 1, to: piece.end_seq, completed: this.completeReady(dev, st, piece.end_seq, through).completed };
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

  /** The indexes staged for one cut, with no body read. */
  partIndexes(deviceId: string, streamId: string, seq: number, uploadId: string): number[] {
    return (this.db.prepare("SELECT idx FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ?").all(deviceId, streamId, seq, uploadId) as { idx: number }[]).map((r) => r.idx);
  }

  /**
   * The chunks of a git blob that are not staged yet, by SQL alone (no body read), at most `limit` indexes; `bad` counts chunks that
   * claim another hash or total than the reference.
   */
  gitBlobStaged(deviceId: string, streamId: string, ref: GitBlobRef, limit = 1000): { missing: number[]; bad: number } {
    // The hint keeps the cost to the chunks of this blob: the planner can prefer the primary key, which walks those of the whole stream.
    const staged = this.db
      .prepare("SELECT idx, sha256 <> ? OR total <> ? AS bad FROM device_capture_parts INDEXED BY device_capture_parts_upload WHERE device_id = ? AND stream_id = ? AND upload_id = ?")
      .all(ref.sha256, ref.total, deviceId, streamId, ref.sha256) as { idx: number; bad: number }[];
    const have = new Set(staged.map((r) => r.idx));
    const missing: number[] = [];
    for (let i = 0; i < ref.total && missing.length < limit; i++) if (!have.has(i)) missing.push(i);
    return { missing, bad: staged.filter((r) => r.bad).length };
  }

  /** The part bodies of one cut, in order. */
  partsOf(deviceId: string, streamId: string, seq: number, uploadId: string): string[] {
    return (this.db.prepare("SELECT data FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ? ORDER BY idx").all(deviceId, streamId, seq, uploadId) as { data: string }[]).map((r) => r.data);
  }

  deleteUpload(deviceId: string, streamId: string, seq: number, uploadId: string): void {
    this.db.prepare("DELETE FROM device_capture_parts WHERE device_id = ? AND stream_id = ? AND seq = ? AND upload_id = ?").run(deviceId, streamId, seq, uploadId);
  }

  /** Deletes at most `limit` staged parts received before the cutoff; returns how many went, so the caller loops with a yield in between. */
  deletePartsBeforeStep(cutoffMs: number, limit: number): number {
    const r = this.db.prepare("DELETE FROM device_capture_parts WHERE rowid IN (SELECT rowid FROM device_capture_parts WHERE received_at < ? LIMIT ?)").run(cutoffMs, limit) as { changes: number | bigint };
    return Number(r.changes);
  }

  /** True when the stored request of this exchange was dropped on receipt. */
  isDroppedExchange(deviceId: string, streamId: string, ex: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND ex = ? AND kind = 'dropped' LIMIT 1").get(deviceId, streamId, ex);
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
    const reopened = this.db
      .prepare(
        `UPDATE device_capture_turns SET timeline_done = 0, l0_done = 0, langfuse_done = 0, langfuse_failed = 0, langfuse_tries = 0, langfuse_next_at = 0, rev = rev + 1
         WHERE device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND recorded = 1 AND start_seq < ? AND end_seq >= ? AND end_seq < ? ${CHANGED}`,
      )
      .all(deviceId, streamId, reply.agent ? reply.agent : (reply.pid ?? null), request.s, request.s, reply.seq);
    this.noteReopened(reopened);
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

  /**
   * Marks whose rows have all arrived and that are not complete yet, oldest end first. Only marks that end above `after` are
   * read: each write that moves `through` or adds a mark completes its marks in the same transaction, so the ones below are done.
   */
  readyTurns(deviceId: string, streamId: string, through: number, after: number): TurnRecord[] {
    return (this.db.prepare("SELECT * FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND complete = 0 AND end_seq > ? AND end_seq <= ? ORDER BY end_seq, ended_at, turn_id").all(deviceId, streamId, after, through) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /**
   * The turns a step can take up now: for each stream the first turn, in `(end_seq, ended_at, turn_id)` order, that still waits for
   * the step, if it is ready for it. A turn behind one that waits is never listed, so a step never runs out of order in a stream.
   * `after` pages over streams (a stream is listed once, whatever the state of the others); `stream` asks for one stream only.
   * For the Langfuse step, `tried` keeps the heads with a counted try (true, the longest due first) or without one (false).
   */
  headTurns(step: TurnStep, limit: number, o: { now?: number; after?: StreamRef | null; stream?: StreamRef; tried?: boolean } = {}): TurnRecord[] {
    const { ready, waits } = STEP_SQL[step];
    const args: (string | number)[] = step === "langfuse" ? [o.now ?? 0] : [];
    let scope = o.tried === undefined ? "" : ` AND t.langfuse_tries ${o.tried ? ">" : "="} 0`;
    if (o.after) (scope += " AND (t.device_id, t.stream_id) > (?, ?)", args.push(o.after.deviceId, o.after.streamId));
    if (o.stream) (scope += " AND t.device_id = ? AND t.stream_id = ?", args.push(o.stream.deviceId, o.stream.streamId));
    // Sorted by the wait, SQLite would otherwise read an index that also holds the turns that are left out.
    const index = o.tried ? "INDEXED BY device_capture_turns_waiting_langfuse " : "";
    const sql = `SELECT t.* FROM device_capture_turns t ${index}WHERE t.complete = 1 AND ${ready}${scope}
        AND NOT EXISTS (SELECT 1 FROM device_capture_turns p WHERE p.device_id = t.device_id AND p.stream_id = t.stream_id AND p.complete = 1 AND ${waits}
          AND (p.end_seq, p.ended_at, p.turn_id) < (t.end_seq, t.ended_at, t.turn_id))
        ORDER BY ${o.tried ? "t.langfuse_next_at, " : ""}t.device_id, t.stream_id, t.end_seq, t.ended_at, t.turn_id LIMIT ?`;
    // One stream has one head, and the order of the stream's index finds it first.
    return (this.db.prepare(sql).all(...args, o.stream ? 1 : limit) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  turnsWithoutL0(limit: number): TurnRecord[] {
    return this.headTurns("l0", limit);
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
    const { pids, pidArgs, key, from, where } = rowsByKey(t);
    const r = this.db.prepare(`${pids}SELECT 1 FROM ${from("r")} WHERE r.device_id = ? AND r.stream_id = ? AND ${where("r")} AND r.seq > ? AND r.seq <= ? LIMIT 1`).get(...pidArgs, t.deviceId, t.streamId, key, startSeq, t.endSeq);
    return !!r;
  }

  /**
   * The rows that `list` names, in its order. `list` gives for each row `src`, the database that holds it (a fixed text of the
   * statement, never a value from outside), `seq` and the stored size. The bodies are then read by primary key in steps, and other
   * work of the process runs between two steps. A listed row that is gone means a turn was deleted meanwhile: the read begins
   * again, so a part of a turn is never returned.
   */
  private async readInSteps(t: TurnRecord, list: string, args: (string | number | null)[]): Promise<CaptureRow[]> {
    read: for (;;) {
      const listed = this.db.prepare(list).all(...args) as { src: string; seq: number; bytes: number }[];
      const bodyOf = new Map<string, StatementSync>();
      const rows: CaptureRow[] = [];
      for (let next = 0; next < listed.length; ) {
        if (next > 0) await new Promise<void>((r) => setImmediate(r));
        const bodies: Buffer[] = [];
        // A row over the size of a step is a step of its own.
        for (let size = 0; next < listed.length && (bodies.length === 0 || size + listed[next]!.bytes <= READ_STEP_BYTES); next++) {
          const { src, seq, bytes } = listed[next]!;
          let get = bodyOf.get(src);
          if (!get) bodyOf.set(src, (get = this.db.prepare(`SELECT body FROM ${src}.device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?`)));
          const row = get.get(t.deviceId, t.streamId, seq) as { body: Buffer } | undefined;
          if (!row) continue read;
          bodies.push(row.body);
          size += bytes;
        }
        for (const row of await Promise.all(bodies.map(decodeRow))) rows.push(row);
      }
      return rows;
    }
  }

  /**
   * The rows of a turn, in order. A reply row (`res`) goes by its exchange: it belongs to the turn that holds the request row of
   * the exchange, so a reply that ends after the next turn began stays with its request, and the next turn does not take it.
   */
  async rowsOfTurn(t: TurnRecord, startSeq: number): Promise<CaptureRow[]> {
    const { pids, pidArgs, key, from, where } = rowsByKey(t);
    const sql = `${pids}SELECT src, seq, bytes FROM (
        SELECT 'main' AS src, r.seq, length(r.body) AS bytes FROM ${from("r")}
        WHERE r.device_id = ? AND r.stream_id = ? AND r.seq > ? AND r.seq <= ? AND ${where("r")}
          AND NOT (r.kind = 'res' AND EXISTS (SELECT 1 FROM device_capture_rows q INDEXED BY device_capture_rows_ex WHERE q.device_id = r.device_id AND q.stream_id = r.stream_id AND q.ex = r.ex AND q.kind = 'req' AND q.seq <= ?))
        UNION ALL
        SELECT 'main' AS src, late.seq, length(late.body) AS bytes FROM ${from("q")}
        CROSS JOIN device_capture_rows late INDEXED BY device_capture_rows_ex ON late.device_id = q.device_id AND late.stream_id = q.stream_id AND late.ex = q.ex
        WHERE q.device_id = ? AND q.stream_id = ? AND q.kind = 'req' AND q.seq > ? AND q.seq <= ? AND ${where("q")} AND late.kind = 'res' AND late.seq > ?
      ) ORDER BY seq`;
    const args = [...pidArgs, t.deviceId, t.streamId, startSeq, t.endSeq, key, startSeq, t.deviceId, t.streamId, startSeq, t.endSeq, key, t.endSeq];
    return this.readInSteps(t, sql, args);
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
    const sql = `SELECT 'main' AS src, seq, length(body) AS bytes FROM device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND seq <= ? AND ex IN (${marks}) AND ${keyed} ORDER BY seq`;
    return this.readInSteps(t, sql, [t.deviceId, t.streamId, upToSeq, ...exchanges, t.agentKey ? t.agentKey : t.pid]);
  }

  markComplete(t: TurnRecord, startSeq: number): void {
    this.db.prepare(`UPDATE device_capture_turns SET complete = 1, start_seq = ?, langfuse_done = 0 WHERE ${TURN}`).run(startSeq, t.deviceId, t.streamId, t.turnId);
    this.changed.push({ userId: t.userId, sessionId: t.sessionId, agentKey: t.agentKey, endedAt: t.endedAt });
  }

  /** A turn whose rows never arrived is complete but empty: nothing to write to L0 or to send to Langfuse. */
  private markNotRecorded(t: TurnRecord, startSeq: number): void {
    this.db.prepare(`UPDATE device_capture_turns SET complete = 1, start_seq = ?, recorded = 0, timeline_done = 1, l0_done = 1, langfuse_done = 1 WHERE ${TURN}`).run(startSeq, t.deviceId, t.streamId, t.turnId);
  }

  turnsWithoutLangfuse(limit: number, now: number): TurnRecord[] {
    return this.headTurns("langfuse", limit, { now });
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
    // The last refusal ends the turn in place: `langfuse_failed` reads as done for the turns behind it.
    this.db.prepare(`UPDATE device_capture_turns SET langfuse_tries = langfuse_tries + 1, langfuse_failed = CASE WHEN langfuse_tries + 1 >= ? THEN 1 ELSE 0 END WHERE ${TURN} AND rev = ?`).run(LANGFUSE_MAX_TRIES, t.deviceId, t.streamId, t.turnId, t.rev);
    const r = this.db.prepare(`SELECT langfuse_tries AS n FROM device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { n: number } | undefined;
    return r?.n ?? LANGFUSE_MAX_TRIES;
  }

  /** True when the L0 of the turn is written. */
  isL0Done(t: TurnRecord): boolean {
    const r = this.db.prepare(`SELECT l0_done FROM device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { l0_done: number } | undefined;
    return !!r?.l0_done;
  }

  turnsWithoutResolve(limit: number): TurnRecord[] {
    return this.headTurns("task", limit);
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
   * `stale` are the L0 ids an earlier write made and this one does not: their links go, the caller has deleted the rows.
   * With `notice`, the rounds this write adds are queued for the L1 pipeline in the same transaction, so a crash leaves both or neither.
   * The turn stays pending when a late reply reopened it since `t` was read; returns false then.
   */
  setL0(t: TurnRecord, ids: string[], rounds = 0, o: { stale?: string[]; notice?: { teamId: string; agentId: string } } = {}): boolean {
    return this.tx(() => {
      // The links go in even when the turn was reopened: the rows are written, and the removal of the turn finds them by their links.
      const ins = this.db.prepare("INSERT OR IGNORE INTO device_capture_turn_l0 (device_id, stream_id, turn_id, l0_id) VALUES (?, ?, ?, ?)");
      for (const id of ids) ins.run(t.deviceId, t.streamId, t.turnId, id);
      const res = this.db.prepare(`UPDATE device_capture_turns SET l0_done = 1, l0_rounds = MAX(l0_rounds, ?) WHERE ${TURN} AND rev = ?`).run(rounds, t.deviceId, t.streamId, t.turnId, t.rev) as { changes: number | bigint };
      if (Number(res.changes) === 0) return false;
      const del = this.db.prepare("DELETE FROM device_capture_turn_l0 WHERE device_id = ? AND stream_id = ? AND turn_id = ? AND l0_id = ?");
      for (const id of o.stale ?? []) del.run(t.deviceId, t.streamId, t.turnId, id);
      if (o.notice && rounds > t.l0Rounds) {
        this.db
          .prepare("INSERT OR IGNORE INTO device_capture_l1_outbox (device_id, stream_id, turn_id, round_total, rounds, team_id, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(t.deviceId, t.streamId, t.turnId, rounds, rounds - t.l0Rounds, o.notice.teamId, o.notice.agentId);
      }
      return true;
    });
  }

  // ── L1 notice outbox ─────────────────────────────────────────────────────────────────────────

  /** The first unsent notice of each stream, in turn order (and round order within a turn): a notice never goes before an earlier one. Paging as in `headTurns`. */
  nextNotices(limit: number, o: { after?: StreamRef | null; stream?: StreamRef } = {}): NoticeRecord[] {
    const args: string[] = [];
    let scope = "";
    if (o.after) (scope += " AND (o.device_id, o.stream_id) > (?, ?)", args.push(o.after.deviceId, o.after.streamId));
    if (o.stream) (scope += " AND o.device_id = ? AND o.stream_id = ?", args.push(o.stream.deviceId, o.stream.streamId));
    const join = (a: string, t: string) => `JOIN device_capture_turns ${t} ON ${t}.device_id = ${a}.device_id AND ${t}.stream_id = ${a}.stream_id AND ${t}.turn_id = ${a}.turn_id`;
    const sql = `SELECT o.*, t.session_id, t.user_id FROM device_capture_l1_outbox o ${join("o", "t")} WHERE o.sent = 0${scope}
        AND NOT EXISTS (SELECT 1 FROM device_capture_l1_outbox q ${join("q", "u")} WHERE q.device_id = o.device_id AND q.stream_id = o.stream_id AND q.sent = 0
          AND (u.end_seq, u.ended_at, u.turn_id, q.round_total) < (t.end_seq, t.ended_at, t.turn_id, o.round_total))
        ORDER BY o.device_id, o.stream_id, t.end_seq, t.ended_at, t.turn_id, o.round_total LIMIT ?`;
    return (this.db.prepare(sql).all(...args, o.stream ? 1 : limit) as Record<string, unknown>[]).map((r) => ({
      deviceId: String(r.device_id), streamId: String(r.stream_id), turnId: String(r.turn_id), sessionId: String(r.session_id), userId: String(r.user_id),
      teamId: String(r.team_id), agentId: String(r.agent_id), roundTotal: Number(r.round_total), rounds: Number(r.rounds),
    }));
  }

  markNoticeSent(n: NoticeRecord): void {
    this.db.prepare("UPDATE device_capture_l1_outbox SET sent = 1 WHERE device_id = ? AND stream_id = ? AND turn_id = ? AND round_total = ?").run(n.deviceId, n.streamId, n.turnId, n.roundTotal);
  }

  // ── blocked heads ────────────────────────────────────────────────────────────────────────────

  /** A head that could not go on: one row per stream and step, kept until the step succeeds. Returns when the block began and how often the same turn failed. */
  recordBlock(b: StreamRef & { step: string; turnId: string; reason: string; now: number }): { since: number; tries: number } {
    this.db
      .prepare(
        `INSERT INTO device_capture_blocks (device_id, stream_id, step, turn_id, reason, since, tries) VALUES (?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT (device_id, stream_id, step) DO UPDATE SET reason = excluded.reason,
           tries = CASE WHEN turn_id = excluded.turn_id THEN tries + 1 ELSE 1 END,
           since = CASE WHEN turn_id = excluded.turn_id THEN since ELSE excluded.since END,
           turn_id = excluded.turn_id`,
      )
      .run(b.deviceId, b.streamId, b.step, b.turnId, b.reason, b.now);
    return this.db.prepare("SELECT since, tries FROM device_capture_blocks WHERE device_id = ? AND stream_id = ? AND step = ?").get(b.deviceId, b.streamId, b.step) as { since: number; tries: number };
  }

  clearBlock(s: StreamRef, step: string): void {
    this.db.prepare("DELETE FROM device_capture_blocks WHERE device_id = ? AND stream_id = ? AND step = ?").run(s.deviceId, s.streamId, step);
  }

  /** How many streams are blocked now: the value an alert reads. */
  blockCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM device_capture_blocks").get() as { n: number | bigint }).n);
  }

  // ── timeline ─────────────────────────────────────────────────────────────────────────────────

  /** The newest earlier turn of the same key that holds rows. */
  previousTurnOfKey(t: TurnRecord): TurnRecord | null {
    const keyed = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    const r = this.db
      .prepare(`SELECT * FROM device_capture_turns WHERE device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND recorded = 1 AND end_seq < ? ORDER BY end_seq DESC LIMIT 1`)
      .get(t.deviceId, t.streamId, t.agentKey ? t.agentKey : t.pid, t.endSeq) as Record<string, unknown> | undefined;
    return r ? this.turnOf(r) : null;
  }

  /**
   * The complete turns of one session in a time range, oldest first. The team of a session is not known before this read, so
   * the index on (user, end time) bounds it and not the one that starts with (user, team).
   */
  sessionTurns(userId: string, sessionId: string, from: number, to: number): TurnRecord[] {
    const sql = "SELECT * FROM device_capture_turns INDEXED BY device_capture_turns_user_ended WHERE user_id = ? AND ended_at >= ? AND ended_at <= ? AND session_id = ? AND complete = 1 ORDER BY ended_at, stream_id, end_seq";
    return (this.db.prepare(sql).all(userId, from, to, sessionId) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** The complete turns of one session that belong to one team, oldest first. The index on (user, team, end time) bounds it. */
  teamSessionTurns(userId: string, teamId: string, sessionId: string): TurnRecord[] {
    const sql = "SELECT * FROM device_capture_turns INDEXED BY device_capture_turns_user_team WHERE user_id = ? AND team_id = ? AND session_id = ? AND complete = 1 ORDER BY ended_at, stream_id, end_seq";
    return (this.db.prepare(sql).all(userId, teamId, sessionId) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /**
   * When the earliest turn of the session that ended before `before` ended; null when there is none. No index names the
   * session, so it walks the user's turns from the oldest and stops at the first one of the session.
   */
  firstSessionTurnEnd(userId: string, sessionId: string, before: number): number | null {
    const sql = "SELECT ended_at FROM device_capture_turns INDEXED BY device_capture_turns_user_ended WHERE user_id = ? AND ended_at < ? AND session_id = ? ORDER BY ended_at LIMIT 1";
    const r = this.db.prepare(sql).get(userId, before, sessionId) as { ended_at: number } | undefined;
    return r ? Number(r.ended_at) : null;
  }

  /** The items of a turn in order. */
  itemsOf(t: Pick<TurnRecord, "deviceId" | "streamId" | "turnId">): TimelineItem[] {
    return (this.db.prepare("SELECT item FROM device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ? ORDER BY idx").all(t.deviceId, t.streamId, t.turnId) as { item: string }[]).map((r) => JSON.parse(r.item) as TimelineItem);
  }

  private replaceItems(t: TurnRecord, items: TimelineItem[]): void {
    this.db.prepare("DELETE FROM device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
    const ins = this.db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES (?, ?, ?, ?, ?)");
    items.forEach((item, i) => ins.run(t.deviceId, t.streamId, t.turnId, i, JSON.stringify(item)));
  }

  private hasTurn(t: TurnRecord): boolean {
    return !!this.db.prepare(`SELECT 1 FROM device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId);
  }

  /**
   * The turn's items replace any earlier ones, in one transaction; `previous` rewrites the items of the turn before it. The turn
   * stays pending when a late reply reopened it since `t` was read: the next drain builds it again from all its rows. Other work
   * runs while the items are built, so a turn can be deleted meanwhile: nothing is stored for a turn that is gone.
   * The skill loads of each turn replace its earlier ones too. Returns why they could not be stored; the items are stored then.
   */
  setTimeline(t: TurnRecord, items: TimelineItem[], previous?: { turn: TurnRecord; items: TimelineItem[]; loads?: SkillLoad[] }, loads: SkillLoad[] = []): string | undefined {
    // A session that began before the start gets no loads. It is looked up before the write, so the write reads no other turn,
    // and only for a turn with loads: for a new session the lookup walks all earlier turns of the user.
    const since = this.skillLoadsSince;
    const writes = since === null ? [] : [{ turn: t, loads }, ...(previous ? [{ turn: previous.turn, loads: previous.loads ?? [] }] : [])]
      .map((w) => ({ turn: w.turn, loads: w.loads.length > 0 && this.firstSessionTurnEnd(w.turn.userId, w.turn.sessionId, since) !== null ? [] : w.loads }));
    return this.tx(() => {
      if (!this.hasTurn(t)) return undefined;
      this.replaceItems(t, items);
      const keptPrevious = previous && this.hasTurn(previous.turn);
      if (keptPrevious) this.replaceItems(previous.turn, previous.items);
      this.db.prepare(`UPDATE device_capture_turns SET timeline_done = 1 WHERE ${TURN} AND rev = ?`).run(t.deviceId, t.streamId, t.turnId, t.rev);
      if (writes.length === 0) return undefined;
      this.db.exec("SAVEPOINT skill_loads");
      let failure: string | undefined;
      try {
        for (const w of writes) if (w.turn === t || keptPrevious) this.replaceSkillLoads(w.turn, w.loads);
      } catch (error) {
        this.db.exec("ROLLBACK TO skill_loads");
        failure = (error as Error).message;
      }
      this.db.exec("RELEASE skill_loads");
      return failure;
    });
  }

  private replaceSkillLoads(t: TurnRecord, loads: SkillLoad[]): void {
    this.db.prepare(`DELETE FROM device_capture_skill_loads WHERE ${TURN}`).run(t.deviceId, t.streamId, t.turnId);
    const ins = this.db.prepare(
      `INSERT INTO device_capture_skill_loads (device_id, stream_id, turn_id, item_key, call_id, how, skill_name, skill_path, partial, edited, sha256, loaded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of loads) ins.run(t.deviceId, t.streamId, t.turnId, l.itemKey, l.callId, l.how, l.name, l.path, l.partial ? 1 : 0, l.edited ? 1 : 0, l.sha256, l.ts);
  }

  private storedSkillLoad(r: Record<string, unknown>): StoredSkillLoad {
    return {
      turn: this.turnOf(r),
      load: {
        itemKey: String(r.item_key), callId: (r.call_id as string | null) ?? null, how: r.how as SkillLoadHow, name: String(r.skill_name),
        path: (r.skill_path as string | null) ?? null, partial: !!r.partial, edited: !!r.edited, sha256: (r.sha256 as string | null) ?? null, ts: Number(r.loaded_at),
      },
    };
  }

  /** The skill loads of one session of one team, oldest first. */
  skillLoadsOfSession(userId: string, teamId: string, sessionId: string): StoredSkillLoad[] {
    const sql = `SELECT t.*, ${SKILL_LOAD_COLUMNS} FROM device_capture_turns t INDEXED BY device_capture_turns_user_team
      CROSS JOIN device_capture_skill_loads l ON ${SKILL_LOAD_TURN}
      WHERE t.user_id = ? AND t.team_id = ? AND t.session_id = ? ORDER BY l.loaded_at, t.stream_id, l.item_key`;
    return (this.db.prepare(sql).all(userId, teamId, sessionId) as Record<string, unknown>[]).map((r) => this.storedSkillLoad(r));
  }

  /** The loads in one team of the skills that have this name, whatever their plugin; oldest first. */
  skillLoadsByName(teamId: string, name: string): StoredSkillLoad[] {
    const sql = `SELECT t.*, ${SKILL_LOAD_COLUMNS} FROM device_capture_skill_loads l CROSS JOIN device_capture_turns t ON ${SKILL_LOAD_TURN}
      WHERE ${SHORT_SKILL_NAME} = ? AND t.team_id = ? ORDER BY l.loaded_at, t.stream_id, l.item_key`;
    return (this.db.prepare(sql).all(name, teamId) as Record<string, unknown>[]).map((r) => this.storedSkillLoad(r));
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

  // ── removal of a turn ────────────────────────────────────────────────────────────────────────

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
      this.deleteGit(t);
      this.db.prepare("DELETE FROM device_capture_turn_l0 WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare(`DELETE FROM device_capture_skill_loads WHERE ${TURN}`).run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_l1_outbox WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_blocks WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare(`DELETE FROM device_capture_turns WHERE ${TURN}`).run(t.deviceId, t.streamId, t.turnId);
      return removed;
    });
  }

  /** Closed gap items and waiting pieces that are older than the cutoff; a pending gap is never removed here, the device may still fill it. */
  deleteGapsAndPiecesBefore(cutoffMs: number): number {
    const gaps = this.db.prepare("DELETE FROM device_capture_gaps WHERE state <> 'pending' AND closed_at < ?").run(cutoffMs) as { changes: number | bigint };
    const pieces = this.db.prepare("DELETE FROM device_capture_pieces WHERE received_at < ?").run(cutoffMs) as { changes: number | bigint };
    return Number(gaps.changes) + Number(pieces.changes);
  }
}
