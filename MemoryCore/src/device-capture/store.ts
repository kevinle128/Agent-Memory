/**
 * The capture history on its own SQLite file beside the Core metadata file. Its own connection and its own tables, like the
 * login store. Nothing here is encrypted: a row body is gzip (any gzip tool opens it), and the injected recall and the project
 * of a turn are plain text.
 *
 * There can be a second file, `sessions.db`, with the same tables. A switch names the file that takes the writes (`main`); the
 * other one is attached read-only as `other`. Reads use both files. A row of `sessions.db` has the form of `row-form.ts`.
 */

import { CLOSED_DB } from "../utils/closed-db.js";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { promisify } from "node:util";
import { gunzip, gunzipSync, gzip, gzipSync } from "node:zlib";
import { turnTraceId } from "./langfuse-trace.js";
import { isConversationRow, openConversationRow, packConversationRow, readConversationRow, type ConversationRow, type Range as CallRange, type StoredRequest } from "./conversation.js";
import { buildProjectIdentity } from "./project-identity.js";
import { READ_ALL, type ReadScope, type ViewerScope } from "./read-access.js";
import type { ArchivedPiece, ArchivedRow } from "./archive-object.js";
import { openRow, packSessionRow } from "./row-form.js";
import { gzipPiece, isPieced, openPieces, packPieces, piecesOf, readPieces, type PiecedBody, type ReadBody } from "./row-pieces.js";
import type { RowPack } from "./row-pack.js";
import { copyRows, deleteRows, Step, type Range } from "./stepped-copy.js";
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
  /** Set instead of every other field but `seq` and `d`: the row went up packed. */
  pack?: RowPack;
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

/** The second capture file, beside the history file. */
export const sessionsDbPath = (historyDbPath: string): string => path.join(path.dirname(historyDbPath), "sessions.db");

export interface CaptureStoreOptions {
  /** Writes go to `sessions.db`. Off (the default), they go to the history file as before. */
  sessionsFile?: boolean;
  /** New large rows are stored in pieces, each piece once (see row-pieces.ts). Off (the default), each row is stored whole. Rows in pieces are read in both cases. */
  rowPieces?: boolean;
  /**
   * The request of a chat call is stored once more as ranges of the one text of its session (see conversation.ts). It needs
   * the sessions file. Off (the default), no table, column or row is different. Rows stored so are read in both cases.
   */
  conversations?: boolean;
  /**
   * The chat calls of a turn go to Langfuse as one record of their conversation and a small record each, not whole with the
   * turn. It needs `conversations`.
   */
  conversationExport?: boolean;
  /** The text of a quiet session can move to an object store. It adds one table; off, the table is not made. It needs `conversations`. */
  sessionArchive?: boolean;
  /** Gets one line with the time of each step of `init`. */
  log?: { info(message: string): void };
}

type Sqlite = typeof import("node:sqlite").DatabaseSync;

/**
 * Records which file takes the writes, in a short connection of its own, and returns the generation: it goes up at each change.
 * `complete` says whether the schema of the sessions file is whole; a crash while it was made leaves it without its last index.
 */
function recordSwitch(Db: Sqlite, sessionsFile: string, to: "sessions" | "old"): { gen: number; complete: boolean } {
  const db = new Db(sessionsFile);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
    // The file is attached read-only next, so no commit may stay in its write-ahead log only.
    if (to === "old") db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("CREATE TABLE IF NOT EXISTS device_capture_switch (id INTEGER PRIMARY KEY CHECK (id = 1), write_file TEXT NOT NULL, gen INTEGER NOT NULL, changed_at INTEGER NOT NULL)");
    const complete = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'device_capture_turns_open'").get();
    const row = db.prepare("SELECT write_file, gen FROM device_capture_switch WHERE id = 1").get() as { write_file: string; gen: number } | undefined;
    if (row?.write_file === to) return { gen: Number(row.gen), complete };
    const gen = Number(row?.gen ?? 0) + 1;
    db.prepare("INSERT OR REPLACE INTO device_capture_switch (id, write_file, gen, changed_at) VALUES (1, ?, ?, ?)").run(to, gen, Date.now());
    return { gen, complete };
  } finally {
    db.close();
  }
}

/** A journal that a crash left is rolled back by one read of a writable connection; a read-only attach cannot do that. */
function rollBackJournal(Db: Sqlite, file: string): void {
  if (!existsSync(`${file}-journal`)) return;
  const db = new Db(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } finally {
    db.close();
  }
}

const nodeRequire = createRequire(import.meta.url);
/** The session of a harness whose chat one conversation holds. */
export interface ConversationKey {
  userId: string;
  /** Empty for a user without a team. */
  teamId: string;
  tool: string;
  /** The id that the harness gives, not the one of the turn mark. */
  sessionId: string;
  /** Empty for the main agent. */
  subagentId: string;
}

/** A conversation up to the call `n`, and its calls after the one that Langfuse is proved to hold (`from`). */
export interface ConversationVersion {
  key: ConversationKey;
  startedAt: number;
  /** No record of these calls or of the conversation starts before this time; 0 when a request row is gone. */
  earliest: number;
  from: number;
  n: number;
  calls: { n: number; seq: number; deviceId: string; streamId: string; traceId: string; sha256: string; ranges: Uint8Array; answer: string | null }[];
}

/** A call of a turn that stands in a conversation: its number there, its request row, and when the conversation began. */
export interface TurnCall {
  n: number;
  seq: number;
  startedAt: number;
}

/** One call of a chat, to be added to its conversation. */
export interface ConversationCall {
  key: ConversationKey;
  /** The number of the last piece when this one was made. */
  cursor: number;
  traceId: string;
  /** The number of the request row in its stream. */
  seq: number;
  /** The time of the request, and the day after which the text may go (YYYYMMDD). */
  t: number;
  deleteDay: number;
  /** Where the new text stands in the conversation, its length, and its gzip (empty when nothing is new). */
  at: number;
  length: number;
  text: Buffer;
  /** The gzip of the ranges as JSON, and the SHA-256 of the request. */
  ranges: Buffer;
  sha256: string;
  deviceId: string;
  streamId: string;
  /** The request row as ranges; null when it keeps the form it has. */
  form: { row: CaptureRow; head: Buffer; requestBytes: number } | null;
}

/** What one read of rows keeps of a conversation, so that each piece is unzipped once for all the rows that touch it. */
interface KeptConversation {
  /** The number of its first piece. A conversation that was built again has another one, and its places begin anew. */
  first: number;
  text: Buffer;
  /** The last piece that was read, and the place up to which the pieces read so far reach. */
  last: number;
  end: number;
  /** Pieces that were read and are not unzipped yet. */
  pending: { at: number; length: number; text: Uint8Array }[];
  unzipped: Promise<void>;
}
/** Shared by the reads of one turn; it holds no more than the text of the conversations that they touch. */
export type KeptConversations = Map<string, KeptConversation>;
/** A stored body with what it needs to be opened. */
type ReadRow = ReadBody & { src: string; request?: { stored: ConversationRow; ranges: CallRange[]; sha256: string; conversation: KeptConversation } };

/** The stored bytes of a turn that one step of a read takes. */
const READ_STEP_BYTES = 4 * 1024 * 1024;
/** The rows that one window of the list of a socket takes at most from each file. */
const LIST_ROWS = 1000;
/** Small rows unpacked at once by a read that keeps none: each one takes memory of its own, and more are not faster. */
const UNPACK_ROWS = 64;
/** A step also yields after this time so other requests can run on a busy event loop. */
const READ_STEP_MS = 50;
/** How long one step of the raw rows of a session that moves or comes back holds the event loop. */
const ROW_STEP_MS = 50;
/** A step of rows that come back ends at this many bytes too, since its commit takes longer the more it writes. */
const PUT_BACK_STEP_BYTES = 1 << 20;
/** The size of a gzip body unpacked, from its last four bytes. */
const unpackedSize = (gz: Uint8Array) => new DataView(gz.buffer, gz.byteOffset, gz.byteLength).getUint32(gz.byteLength - 4, true);

/** A stored row without its body: the file that holds it, its number and stored size, and what groups it. */
export interface ListedRow {
  src: string;
  seq: number;
  bytes: number;
  ex: string | null;
  kind: string;
}

/** A quiet conversation that may move, as it was read; the transaction of the move checks it again. */
export interface MoveCandidate {
  id: number;
  key: ConversationKey;
  day: number;
  cursor: number;
  /** How often the conversation had lost a proof. */
  lostProofs: number;
  calls: NumberedCall[];
}

/** One call of a conversation: its number, its request row, and the trace that Langfuse holds its record under. */
export interface NumberedCall {
  n: number;
  seq: number;
  deviceId: string;
  streamId: string;
  traceId: string;
}

export interface RowRef {
  deviceId: string;
  streamId: string;
  seq: number;
}

/** The rows of one exchange or socket. */
export interface ExchangeRows {
  deviceId: string;
  streamId: string;
  rows: ListedRow[];
}

/** Where the text of a conversation is: in Core, in the object store, or only in Langfuse. */
export type ConversationPlace = "core" | "s3" | "langfuse";

/** A listed row is not there any more: its turn was deleted, or it moved to the other file. */
export class RowsGone extends Error {}

const TURN = "device_id = ? AND stream_id = ? AND turn_id = ?";
const ROW = "device_id = ? AND stream_id = ? AND seq = ?";

const keyOfRow = (c: Record<string, unknown>): ConversationKey => ({
  userId: String(c.user_id), teamId: String(c.team_id), tool: String(c.tool), sessionId: String(c.session_id), subagentId: String(c.subagent_id),
});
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
/**
 * The Langfuse step reads one team at a time, so that the turns of a team without a connection, which wait, are not read.
 * The attached read-only file can lack this index.
 */
const TEAM_WAITING_INDEX = "device_capture_turns_waiting_langfuse_team";
/** What a turn needs to be taken up by a step (`t`), and what makes an earlier turn (`p`) hold it back: the earlier turn has not finished the same step. */
const STEP_SQL: Record<TurnStep, { ready: string; waits: string }> = {
  timeline: { ready: "t.recorded = 1 AND t.timeline_done = 0", waits: "p.recorded = 1 AND p.timeline_done = 0" },
  task: { ready: "t.resolved = 0", waits: "p.resolved = 0" },
  l0: { ready: "t.l0_done = 0 AND t.timeline_done = 1 AND t.resolved = 1", waits: "p.l0_done = 0" },
  langfuse: { ready: "t.langfuse_done = 0 AND t.langfuse_failed = 0 AND t.langfuse_next_at <= ?", waits: "p.langfuse_done = 0 AND p.langfuse_failed = 0" },
};

/** A turn `t` that does not wait for its calls to be added to their conversations. */
const NOT_DUE = "NOT EXISTS (SELECT 1 FROM main.device_capture_conversation_due d WHERE d.device_id = t.device_id AND d.stream_id = t.stream_id AND d.turn_id = t.turn_id)";

/** A capture file as a statement names it: the one that takes the writes, or the one attached read-only. */
type File = "main" | "other";
const otherOf = (file: File): File => (file === "main" ? "other" : "main");

/** The names a turn is found by. */
export type TurnKey = Pick<TurnRecord, "deviceId" | "streamId" | "turnId">;

/** A write met a stream or a turn whose copy from the other file is not complete. Nothing is stored; the next try completes it. */
export class CopyPending extends Error {
  /** `turn` is the turn to copy before the next try; the take-over of a stream needs no name, a write starts with it. */
  constructor(readonly turn?: TurnKey) {
    super("the copy from the other capture file is not complete");
  }
}

const TURN_FIELDS = [
  "device_id", "stream_id", "turn_id", "user_id", "session_id", "tool", "agent_key", "pid", "start_seq", "end_seq", "ended_at", "injected", "project",
  "complete", "l0_done", "recorded", "langfuse_done", "langfuse_tries", "langfuse_next_at", "timeline_done", "task_claim", "task_claim_kind", "task_id",
  "team_id", "resolved", "l0_rounds", "rev", "digest", "langfuse_failed",
];
const TURN_COLUMNS = TURN_FIELDS.join(", ");

/** Leaves out a copy of the turn `a` of `file` that the other file replaced. A move raises `rev`, so two copies never have the same one. */
const isCurrent = (file: File, a = "t") =>
  `NOT EXISTS (SELECT 1 FROM ${otherOf(file)}.device_capture_turns c WHERE c.device_id = ${a}.device_id AND c.stream_id = ${a}.stream_id AND c.turn_id = ${a}.turn_id AND c.rev ${file === "main" ? ">" : ">="} ${a}.rev)`;

/** The turn `t` of the notice `q`. */
const NOTICE_TURN = "t.device_id = q.device_id AND t.stream_id = q.stream_id AND t.turn_id = q.turn_id";

/** The phases of the take-over of a stream and of the copy of a turn; the last one of each says that its last step may run. */
const STREAM_PHASES = [1, 2, 3, 4, 5];
const TURN_PHASES = [1, 2, 3, 4, 100];
const COPY_STREAM = "copy-stream:";
const COPY_TURN = "copy-turn:";
/** Marks, in the batches table of a file, the generation of the switch in which the file took a stream over. No real device id starts so. */
const HANDOVER = "handover:";

/** A statement after the last step of a move changes one turn; no row means the write would report what it did not do. */
function changedOne(changes: number | bigint): void {
  if (Number(changes) !== 1) throw new Error("a turn that moved was not marked");
}

/** Which heads `headTurns` lists; see there. */
export interface HeadOptions {
  now?: number;
  after?: StreamRef | null;
  stream?: StreamRef;
  tried?: boolean;
}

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

/**
 * The conditions that open turns of one owner to a viewer, narrowed to a team or a task. No turn matches two of them, so
 * nothing counts twice. Each names the index that bounds it.
 */
function ownerParts(ownerId: string, scope: ViewerScope, teamId?: string, taskId?: string): { where: string; args: string[]; index: string }[] {
  type Condition = [string, string[]];
  const part = (byTask: boolean, ...conditions: Condition[]) => ({
    where: ["user_id = ?", ...conditions.map(([sql]) => sql)].join(" AND "),
    args: [ownerId, ...conditions.flatMap(([, args]) => args)],
    index: byTask ? "device_capture_turns_user_task" : "device_capture_turns_user_team",
  });
  const onTask: Condition[] = taskId ? [["task_id = ?", [taskId]]] : [];
  if (ownerId === scope.userId) return [part(!!taskId, ...(teamId ? [["team_id = ?", [teamId]] as Condition] : []), ...onTask)];
  const parts: ReturnType<typeof part>[] = [];
  const admin = scope.adminTeams.filter((t) => !teamId || t === teamId);
  if (admin.length > 0) parts.push(part(!!taskId, [`team_id IN (${marks(admin.length)})`, admin], ...onTask));
  // A team that the viewer administers is open as a whole already.
  const tasks = scope.tasks.filter((t) => !scope.adminTeams.includes(t.teamId) && (!teamId || t.teamId === teamId) && (!taskId || t.id === taskId));
  for (const team of new Set(tasks.map((t) => t.teamId))) {
    const ids = tasks.filter((t) => t.teamId === team).map((t) => t.id);
    parts.push(part(true, [`task_id IN (${marks(ids.length)})`, ids], ["team_id = ?", [team]]));
  }
  return parts;
}

/** Which of a viewer's turns of one owner a read takes. */
export interface ScopedFilter {
  sessionId?: string;
  /** A part of the session id, as plain characters. */
  sessionContains?: string;
  teamId?: string;
  taskId?: string;
  /** Only turns that ended at or before this time. */
  endedBy?: number;
  /** Only turns at or after this position in the newest-first order. */
  from?: TurnPosition;
}

/** A position in the newest-first order of turns. */
export interface TurnPosition {
  ended_at: number;
  stream_id: string;
  turn_id: string;
}

/** One session of one owner, counted over the turns that the viewer may read. */
export interface SessionSummary {
  session_id: string;
  tool: string;
  team_ids: string[];
  task_ids: string[];
  first_at: number;
  last_at: number;
  turns: number;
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
/** Made last by `createSkillLoadTables`: its presence says that the load tables of a file are whole. */
const SKILL_LOAD_NAME_INDEX = "device_capture_skill_loads_name";

/** The most one step of a read of a session's turns takes, and the pause before the next step. */
const SESSION_STEP_MS = 15;

/** The tables of the skill loads. Only the sessions file gets them. */
function createSkillLoadTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_capture_skill_loads_start (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS device_capture_skill_loads (
      device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_key TEXT NOT NULL,
      call_id TEXT, how TEXT NOT NULL, skill_name TEXT NOT NULL, skill_path TEXT,
      partial INTEGER NOT NULL, edited INTEGER NOT NULL, sha256 TEXT, loaded_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, stream_id, turn_id, item_key)
    );
    CREATE INDEX IF NOT EXISTS ${SKILL_LOAD_NAME_INDEX} ON device_capture_skill_loads (${SHORT_SKILL_NAME});
  `);
}

/** One row for each conversation whose text is in the object store. `delete_day` is the day after which it goes there too. */
function createArchiveTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_capture_archived (
      conversation INTEGER PRIMARY KEY, path TEXT NOT NULL, hash TEXT NOT NULL,
      -- Empty while raw rows of the move are still to be removed.
      moved_at INTEGER, delete_day INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS device_capture_archived_delete_day ON device_capture_archived (delete_day);
    -- Every read of stored rows asks whether a move is unfinished.
    CREATE INDEX IF NOT EXISTS device_capture_archived_moving ON device_capture_archived (conversation) WHERE moved_at IS NULL;
  `);
}

/** The tables of the conversations. Only the sessions file gets them, and only while they are on. */
function createConversationTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_capture_conversations (
      id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, team_id TEXT NOT NULL, tool TEXT NOT NULL, session_id TEXT NOT NULL, subagent_id TEXT NOT NULL,
      started_at INTEGER NOT NULL, current_cursor INTEGER NOT NULL, langfuse_cursor INTEGER NOT NULL DEFAULT 0,
      -- Empty when the text is no longer here to be deleted.
      delete_day INTEGER,
      UNIQUE (user_id, team_id, tool, session_id, subagent_id)
    );
    CREATE INDEX IF NOT EXISTS device_capture_conversations_delete_day ON device_capture_conversations (delete_day);
    CREATE TABLE IF NOT EXISTS device_capture_conversation_pieces (
      conversation INTEGER NOT NULL, n INTEGER NOT NULL, at INTEGER NOT NULL, length INTEGER NOT NULL, text BLOB NOT NULL, ranges BLOB NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY (conversation, n)
    );
    -- Stays when the text goes: which calls a turn has, and the number of each. A request row has one, whichever turn holds it.
    CREATE TABLE IF NOT EXISTS device_capture_turn_calls (
      device_id TEXT NOT NULL, stream_id TEXT NOT NULL, seq INTEGER NOT NULL, trace_id TEXT NOT NULL, conversation INTEGER NOT NULL, n INTEGER NOT NULL,
      PRIMARY KEY (device_id, stream_id, seq)
    );
    CREATE INDEX IF NOT EXISTS device_capture_turn_calls_trace ON device_capture_turn_calls (trace_id);
    CREATE INDEX IF NOT EXISTS device_capture_turn_calls_conversation ON device_capture_turn_calls (conversation);
    -- The turns whose calls are still to be added to their conversations.
    CREATE TABLE IF NOT EXISTS device_capture_conversation_due (
      device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      PRIMARY KEY (device_id, stream_id, turn_id)
    );
  `);
}

/**
 * The pids under which the rows of one agent are stored, NULL included. In the index of the rows `pid` stands before `seq`,
 * so a lookup needs both the agent and a pid to reach a range of numbers. Binds: device, stream, agent.
 */
const agentPids = (rows: string) => `WITH RECURSIVE pids(pid) AS (
    VALUES (NULL)
    UNION
    SELECT (SELECT MIN(k.pid) FROM ${rows} k INDEXED BY device_capture_rows_key
            WHERE k.device_id = ? AND k.stream_id = ? AND k.agent_key = ? AND k.pid > COALESCE(pids.pid, -9e999))
    FROM pids
  ) `;

/**
 * How a statement reaches the rows of a turn's key, so that it reads only those rows. The index is named: left to choose,
 * SQLite can take the primary key and read every row of the range.
 */
function rowsByKey(t: TurnRecord, file?: File, knownPids?: (string | null)[]) {
  const table = file ? `${file}.device_capture_rows` : "device_capture_rows";
  const indexed = (a: string) => `${table} ${a} INDEXED BY device_capture_rows_key`;
  if (!t.agentKey) return { pids: "", pidArgs: [], key: t.pid, from: indexed, where: (a: string) => `${a}.agent_key IS NULL AND ${a}.pid IS ?` };
  const pids = knownPids === undefined
    ? agentPids(table)
    : knownPids.length > 0 ? `WITH pids(pid) AS (VALUES ${knownPids.map(() => "(?)").join(", ")}) ` : "WITH pids(pid) AS (SELECT NULL WHERE 0) ";
  return { pids, pidArgs: knownPids === undefined ? [t.deviceId, t.streamId, t.agentKey] : knownPids, key: t.agentKey, from: (a: string) => `pids CROSS JOIN ${indexed(a)}`, where: (a: string) => `${a}.agent_key = ? AND ${a}.pid IS pids.pid` };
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
  /**
   * Set before `init` by a feature that keeps tables beside the capture tables of `sessions.db`; never run on the history file.
   * The skill loads are that feature; another one must call the function that is set here too.
   */
  sessionsSchema?: (db: DatabaseSync) => void = createSkillLoadTables;
  /** Runs inside the write transaction of a timeline, after its items, when `main` is `sessions.db`. */
  sessionsTimeline?: (turn: TurnRecord, items: TimelineItem[]) => void;
  /** `main` is `sessions.db`. */
  private sessions = false;
  /** The conversations are on: complete turns wait for their step. */
  private conversations = false;
  /** The turns with a call in a conversation of their team go to Langfuse in the form of the conversations. */
  private conversationExport = false;
  /** The files that have the table of the archive, as found at start. */
  private archiveFiles: File[] = [];
  /**
   * How often each conversation lost a proof since the start, by the number of the call (0: all calls): a send or question
   * that read one of these calls before counts for nothing.
   */
  private readonly proofsLost = new Map<number, Map<number, number>>();
  /** The file that takes no writes is attached as `other`. */
  private attached = false;
  /** The files that have the index of the waiting turns of a team, as found at start. */
  private teamIndexed = new Set<File>();
  /** The generation of the switch, when there is a sessions file. */
  private gen = 0;
  /** The end of the queue of the steps of `readSessionSkillLoads`, one queue for all requests. */
  private readSteps: Promise<void> = Promise.resolve();

  constructor(
    private readonly dbPath: string,
    private readonly options: CaptureStoreOptions = {},
  ) {}

  init(): void {
    let at = performance.now();
    const step = (name: string) => {
      const now = performance.now();
      this.options.log?.info(`capture-store init step=${name} ms=${Math.round(now - at)}`);
      at = now;
    };
    const { DatabaseSync: Db } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
    if (this.dbPath !== ":memory:") mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const sessionsFile = this.dbPath === ":memory:" ? null : sessionsDbPath(this.dbPath);
    this.sessions = sessionsFile !== null && this.options.sessionsFile === true;
    this.conversations = this.options.conversations === true;
    if (this.conversations && !this.sessions) throw new Error("CAPTURE_CONVERSATIONS=on needs CAPTURE_SESSIONS_FILE=on");
    this.conversationExport = this.options.conversationExport === true;
    if (this.conversationExport && !this.conversations) throw new Error("CAPTURE_CONVERSATION_EXPORT=on needs CAPTURE_CONVERSATIONS=on");
    let other: string | null = null;
    if (sessionsFile !== null && (this.sessions || existsSync(sessionsFile))) {
      const { gen, complete } = recordSwitch(Db, sessionsFile, this.sessions ? "sessions" : "old");
      this.gen = gen;
      if (!this.sessions) other = complete ? sessionsFile : null;
      else if (existsSync(this.dbPath)) other = this.dbPath;
    }
    if (this.sessions && other !== null) rollBackJournal(Db, other);
    this.db = new Db(this.sessions ? sessionsFile! : this.dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    // An acknowledged batch lets the device drop its copy, so a commit must survive a loss of power.
    if (this.sessions) this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
    step("open");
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
      CREATE TABLE IF NOT EXISTS device_capture_row_pieces (
        sha BLOB PRIMARY KEY, refs INTEGER NOT NULL, data BLOB NOT NULL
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
    `);
    step("tables");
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
    step("columns");
    // Chunks of a blob that was never marked stored are what a crash left in the middle of a move; no move runs at start.
    // One seek of the primary key for each blob: a read of the whole index takes one step for each chunk, and Core waits on it.
    const firstBlob = this.db.prepare("SELECT sha256 FROM device_capture_git_blob_chunks WHERE sha256 >= '' ORDER BY sha256 LIMIT 1");
    const nextBlob = this.db.prepare("SELECT sha256 FROM device_capture_git_blob_chunks WHERE sha256 > ? ORDER BY sha256 LIMIT 1");
    const stored = this.db.prepare("SELECT 1 FROM device_capture_git_blobs WHERE sha256 = ?");
    const dropChunks = this.db.prepare("DELETE FROM device_capture_git_blob_chunks WHERE sha256 = ?");
    type Blob = { sha256: string } | undefined;
    for (let row = firstBlob.get() as Blob; row; row = nextBlob.get(row.sha256) as Blob) {
      if (stored.get(row.sha256) === undefined) dropChunks.run(row.sha256);
    }
    step("blob-chunks");
    // A turn that Langfuse refused too often before the flag existed is finished: it must not hold up the turns behind it.
    this.db.prepare("UPDATE device_capture_turns SET langfuse_failed = 1 WHERE complete = 1 AND langfuse_done = 0 AND langfuse_failed = 0 AND langfuse_tries >= ?").run(LANGFUSE_MAX_TRIES);
    step("refused-turns");
    // One partial index per step, ordered like the turns of a stream: the "does an earlier turn still wait" probe of the gates reads the first entry.
    for (const [name, where] of Object.entries(WAITING_INDEXES)) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS device_capture_turns_waiting_${name} ON device_capture_turns (device_id, stream_id, end_seq, ended_at, turn_id) WHERE ${where}`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS ${TEAM_WAITING_INDEX} ON device_capture_turns (team_id, device_id, stream_id, end_seq, ended_at, turn_id) WHERE ${WAITING_INDEXES.langfuse}`);
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_user_task ON device_capture_turns (user_id, task_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_user_team ON device_capture_turns (user_id, team_id, ended_at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_unresolved ON device_capture_turns (ended_at) WHERE complete = 1 AND resolved = 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_agent_end ON device_capture_turns (device_id, stream_id, agent_key, end_seq) WHERE agent_key IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_pid_end ON device_capture_turns (device_id, stream_id, pid, end_seq) WHERE agent_key IS NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_pending_timeline ON device_capture_turns (device_id, stream_id, end_seq) WHERE complete = 1 AND recorded = 1 AND timeline_done = 0");
    if (this.sessions) {
      this.sessionsSchema?.(this.db);
      if (this.conversations) {
        createConversationTables(this.db);
        // Of the answer as it was sent to Langfuse; empty until the call is sent.
        this.addMissingColumns("device_capture_conversation_pieces", { answer_sha256: "TEXT" });
        this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_conversations_unproved ON device_capture_conversations (team_id) WHERE current_cursor <> langfuse_cursor");
        // The turns that the form of the conversations took, for the look at a start with that form off.
        this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_taken ON device_capture_turns (device_id, stream_id, turn_id) WHERE langfuse_done = 2");
        if (this.options.sessionArchive) createArchiveTable(this.db);
      }
      // Made last: its presence says that the schema is whole. The history file does not get it.
      this.db.exec("CREATE INDEX IF NOT EXISTS device_capture_turns_open ON device_capture_turns (device_id, stream_id, end_seq) WHERE complete = 0");
    }
    step("indexes");
    this.attached = other !== null;
    if (other !== null) this.db.prepare("ATTACH DATABASE ? AS other").run(`${pathToFileURL(other).href}?mode=ro`);
    this.teamIndexed = new Set(this.files().filter((f) => this.db.prepare(`SELECT 1 FROM ${f}.sqlite_master WHERE type = 'index' AND name = ?`).get(TEAM_WAITING_INDEX) !== undefined));
    this.archiveFiles = this.files().filter((f) => this.db.prepare(`SELECT 1 FROM ${f}.sqlite_master WHERE type = 'table' AND name = 'device_capture_archived'`).get() !== undefined);
    step("attach");
    this.giveBackUnproved();
    step("unproved");
  }

  /**
   * With the form of the conversations off, the turns that it took (2) and has not proved go up whole. A turn that went up
   * whole (1) is not set back, so no start sends it a second time.
   */
  private giveBackUnproved(): void {
    if (!this.sessions || this.conversationExport) return;
    // A turn gets the mark only while the conversations are on, and they make this index.
    if (!this.db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'index' AND name = 'device_capture_turns_taken'").get()) return;
    // A turn that waits to be added again, as after its conversation was taken apart, has no call in the list: it is not proved.
    this.db
      .prepare("UPDATE main.device_capture_turns SET langfuse_done = 0 WHERE langfuse_done = 2 AND (device_id, stream_id, turn_id) IN (SELECT device_id, stream_id, turn_id FROM main.device_capture_conversation_due)")
      .run();
    // Without such a turn, as when the form was never on, no call has to be followed to its turn.
    if (!this.db.prepare("SELECT 1 FROM main.device_capture_turns WHERE langfuse_done = 2 LIMIT 1").get()) return;
    const calls = this.db
      .prepare(
        `SELECT c.device_id, c.stream_id, c.seq, c.trace_id FROM main.device_capture_conversations v
           CROSS JOIN main.device_capture_turn_calls c ON c.conversation = v.id AND c.n > v.langfuse_cursor WHERE v.current_cursor <> v.langfuse_cursor`,
      )
      .all() as { device_id: string; stream_id: string; seq: number; trace_id: string }[];
    const back = this.db.prepare(`UPDATE main.device_capture_turns SET langfuse_done = 0 WHERE ${TURN} AND langfuse_done = 2`);
    this.tx(() => {
      const seen = new Set<string>();
      for (const c of calls) {
        if (seen.has(c.trace_id)) continue;
        seen.add(c.trace_id);
        const turn = this.turnOfCall(c.device_id, c.stream_id, c.seq, c.trace_id);
        if (turn) back.run(turn.deviceId, turn.streamId, turn.turnId);
      }
    });
  }

  /** The stored body of a new row, in the form of the file that takes the writes. */
  async pack(row: CaptureRow): Promise<Buffer | PiecedBody> {
    const pieced = this.options.rowPieces ? await packPieces(row, (sha) => (this.db.prepare("SELECT data FROM main.device_capture_row_pieces WHERE sha = ?").get(sha) as { data: Uint8Array } | undefined)?.data) : null;
    return pieced ?? (this.sessions ? packSessionRow(row) : packRow(row));
  }

  /** Counts one more row for each piece of a body, and stores the pieces that are new or were damaged. Part of the transaction that stores the row. */
  private keepPieces(pieces: PiecedBody["pieces"]): void {
    const more = this.db.prepare("UPDATE device_capture_row_pieces SET refs = refs + 1 WHERE sha = ?");
    const insert = this.db.prepare("INSERT INTO device_capture_row_pieces (sha, refs, data) VALUES (?, 1, ?)");
    const write = this.db.prepare("INSERT INTO device_capture_row_pieces (sha, refs, data) VALUES (?, 1, ?) ON CONFLICT (sha) DO UPDATE SET refs = refs + 1, data = excluded.data");
    for (const p of pieces) {
      if (p.packed) write.run(p.sha, p.packed);
      // A piece that was stored when the row was packed can be gone by now: `gzipPiece` packs it then.
      else if (Number(more.run(p.sha).changes) === 0) insert.run(p.sha, gzipPiece(p));
    }
  }

  /** The other way round, before rows are deleted: a piece that no row names any more goes too. */
  private dropPieces(bodies: { body: Uint8Array }[]): void {
    const less = this.db.prepare("UPDATE device_capture_row_pieces SET refs = refs - 1 WHERE sha = ?");
    const remove = this.db.prepare("DELETE FROM device_capture_row_pieces WHERE sha = ? AND refs <= 0");
    for (const { body } of bodies) {
      for (const sha of piecesOf(body)) {
        less.run(sha);
        remove.run(sha);
      }
    }
  }

  private addMissingColumns(table: string, columns: Record<string, string>): void {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(columns)) if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  /**
   * Turns skill loads on and remembers when that was first done. With the switch of the sessions file off it does nothing:
   * no file gets a row, and no load is written.
   */
  enableSkillLoads(now: number): void {
    if (!this.sessions) return;
    this.db.prepare("INSERT OR IGNORE INTO main.device_capture_skill_loads_start (id, started_at) VALUES (1, ?)").run(now);
    this.skillLoadsSince = this.skillLoadsStartedAt();
  }

  /** When skill loads were first turned on, or null. */
  skillLoadsStartedAt(): number | null {
    const file = this.loadsFile();
    if (!file) return null;
    const r = this.db.prepare(`SELECT started_at FROM ${file}.device_capture_skill_loads_start WHERE id = 1`).get() as { started_at: number } | undefined;
    return r ? Number(r.started_at) : null;
  }

  /** For the tables of a feature that must commit with the turns. */
  /** With the switch off, the history file takes the writes and gets no new table: a feature starts only when its table is there. */
  mayKeep(table: string): boolean {
    return this.sessions || !!this.db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(table);
  }

  connection(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
    this.db = CLOSED_DB;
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

  // ── the two capture files ────────────────────────────────────────────────────────────────────

  /** With the switch off the history file takes the writes and no skill load is written. */
  get keepsSkillLoads(): boolean {
    return this.sessions;
  }

  /**
   * The file that holds the load tables: the sessions file, when it is open and has them. With the switch off it is `other`,
   * which is read only. Every statement on a load table names it: a bare name would find the table of an attached file.
   */
  private loadsFile(): File | null {
    const file = this.sessions ? "main" : this.attached ? "other" : null;
    return file && this.db.prepare(`SELECT 1 FROM ${file}.sqlite_master WHERE type = 'index' AND name = ?`).get(SKILL_LOAD_NAME_INDEX) ? file : null;
  }

  private files(): File[] {
    return this.attached ? ["main", "other"] : ["main"];
  }

  /** One select of the turns `t` for each file, joined, of current copies only. */
  private turnSelect(where: string, args: (string | number | null)[], o: { columns?: string; index?: string } = {}): { sql: string; args: (string | number | null)[] } {
    const files = this.files();
    const sql = files
      .map((f) => `SELECT ${o.columns ?? TURN_COLUMNS} FROM ${f}.device_capture_turns t ${o.index ? `INDEXED BY ${o.index} ` : ""}WHERE ${where}${this.attached ? ` AND ${isCurrent(f)}` : ""}`)
      .join(" UNION ALL ");
    return { sql, args: files.flatMap(() => args) };
  }

  /** The generation in which `file` took the stream over. Without a marker the history file is at 0 and the sessions file at -1. */
  private markerGen(file: File, dev: string, st: string): number {
    const r = this.db.prepare(`SELECT from_seq FROM ${file}.device_capture_batches WHERE device_id = ? AND batch_id = ?`).get(HANDOVER + dev, st) as { from_seq: number } | undefined;
    if (r) return Number(r.from_seq);
    return (file === "main") === this.sessions ? -1 : 0;
  }

  /** The file that holds the state of the stream: its row, its pending gaps and its waiting pieces. */
  private live(dev: string, st: string): File {
    return this.attached && this.markerGen("other", dev, st) > this.markerGen("main", dev, st) ? "other" : "main";
  }

  /**
   * The phase that a copy of this generation reached; anything else starts the copy again. The row of a turn copy holds in
   * `received_at` the `rev` that the copy read, so a turn that changed in the other file since then is copied again too.
   */
  private phaseOf(device: string, id: string, phases: number[], rev?: number): number {
    const r = this.db.prepare("SELECT from_seq, to_seq, received_at FROM main.device_capture_batches WHERE device_id = ? AND batch_id = ?").get(device, id) as { from_seq: number; to_seq: number; received_at: number } | undefined;
    return r && Number(r.from_seq) === this.gen && (rev === undefined || Number(r.received_at) === rev) && phases.includes(Number(r.to_seq)) ? Number(r.to_seq) : 1;
  }

  private setPhase(device: string, id: string, st: string, userId: string, phase: number, receivedAt = Date.now()): void {
    this.db.prepare("INSERT OR REPLACE INTO main.device_capture_batches (device_id, batch_id, stream_id, user_id, from_seq, to_seq, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(device, id, st, userId, this.gen, phase, receivedAt);
  }

  private dropPhase(device: string, id: string): void {
    this.db.prepare("DELETE FROM main.device_capture_batches WHERE device_id = ? AND batch_id = ?").run(device, id);
  }

  private writeMarker(dev: string, st: string, userId: string): void {
    this.db
      .prepare(
        `INSERT INTO main.device_capture_batches (device_id, batch_id, stream_id, user_id, from_seq, to_seq, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (device_id, batch_id) DO UPDATE SET from_seq = excluded.from_seq, to_seq = excluded.to_seq`,
      )
      .run(HANDOVER + dev, st, st, userId, this.gen, this.gen, Date.now());
  }

  /**
   * Takes a stream over into the write file before its first write of this generation: copies its pending gaps, its waiting
   * pieces and what hangs on its open marks, in steps with other work between them. The last step is part of that write. The
   * caller holds the lock of the stream.
   */
  async takeOver(dev: string, st: string, userId: string): Promise<void> {
    if (!this.attached) {
      // With no history file to take from, the stream is marked so that a later switch finds its state here.
      if (this.sessions && this.markerGen("main", dev, st) < 0) this.tx(() => this.writeMarker(dev, st, userId));
      return;
    }
    if (this.live(dev, st) === "main") return;
    // Where the walk over the open marks stands; after a stop it starts again and passes over the marks that are ready.
    const marksAfter: { at: [number, string] } = { at: [-1, ""] };
    while (!this.tx(() => this.takeOverStep(dev, st, userId, marksAfter))) await new Promise<void>((r) => setImmediate(r));
  }

  private takeOverStep(dev: string, st: string, userId: string, marksAfter: { at: [number, string] }): boolean {
    const step = new Step();
    const gaps: Range = { table: "device_capture_gaps", columns: "device_id, stream_id, kind, from_seq, to_seq, turn_id, state, reason, first_seen_at, closed_at", where: "device_id = ? AND stream_id = ? AND state = 'pending'", args: [dev, st], key: ["from_seq", "kind", "turn_id"] };
    const pieces: Range = { table: "device_capture_pieces", columns: "device_id, stream_id, piece_id, kind, start_seq, end_seq, payload, received_at", where: "device_id = ? AND stream_id = ?", args: [dev, st], key: ["piece_id"] };
    const phases = [
      // What an earlier generation left in the write file.
      () => deleteRows(this.db, gaps, step) && deleteRows(this.db, pieces, step),
      () => copyRows(this.db, "other", gaps, step),
      () => copyRows(this.db, "other", pieces, step),
      () => this.copyOpenMarks(dev, st, step, marksAfter),
    ];
    let phase = this.phaseOf(COPY_STREAM + dev, st, STREAM_PHASES);
    while (phase <= phases.length && phases[phase - 1]!()) phase += 1;
    this.setPhase(COPY_STREAM + dev, st, st, userId, phase);
    return phase > phases.length;
  }

  /** An open mark stays where it is until it completes, so that its move needs no more than its last step then. */
  private copyOpenMarks(dev: string, st: string, step: Step, after: { at: [number, string] }): boolean {
    const open = this.db.prepare(
      "SELECT turn_id, end_seq FROM other.device_capture_turns INDEXED BY device_capture_turns_stream_end WHERE device_id = ? AND stream_id = ? AND end_seq > ? AND (end_seq, turn_id) > (?, ?) AND complete = 0 ORDER BY end_seq, turn_id",
    );
    for (const m of open.iterate(dev, st, this.throughSeq(dev, st) ?? 0, ...after.at) as Iterable<{ turn_id: string; end_seq: number }>) {
      if (!this.copyTurn({ deviceId: dev, streamId: st, turnId: m.turn_id }, step)) return false;
      after.at = [m.end_seq, m.turn_id];
    }
    return true;
  }

  /** Inside the transaction of a write of the stream state: the last step of the take-over, when the stream still lives in the other file. */
  private goLive(dev: string, st: string): void {
    if (this.live(dev, st) === "main") return;
    const done = this.db.prepare("SELECT user_id, from_seq, to_seq FROM main.device_capture_batches WHERE device_id = ? AND batch_id = ?").get(COPY_STREAM + dev, st) as { user_id: string; from_seq: number; to_seq: number } | undefined;
    if (!done || Number(done.from_seq) !== this.gen || Number(done.to_seq) !== STREAM_PHASES.at(-1)) throw new CopyPending();
    this.db.prepare("DELETE FROM main.device_capture_streams WHERE device_id = ? AND stream_id = ?").run(dev, st);
    this.db.prepare("INSERT INTO main.device_capture_streams (device_id, stream_id, user_id, through_seq) SELECT device_id, stream_id, user_id, through_seq FROM other.device_capture_streams WHERE device_id = ? AND stream_id = ?").run(dev, st);
    this.writeMarker(dev, st, done.user_id);
    this.dropPhase(COPY_STREAM + dev, st);
  }

  private writeStream<T>(dev: string, st: string, fn: () => T): T {
    if (this.live(dev, st) === "main") return fn();
    return this.tx(() => {
      this.goLive(dev, st);
      return fn();
    });
  }

  /** The copy of a turn that counts: the one with the highest `rev`. */
  private currentTurn(t: TurnKey): { file: File; rev: number; userId: string } | null {
    let best: { file: File; rev: number; userId: string } | null = null;
    for (const file of this.files()) {
      const r = this.db.prepare(`SELECT rev, user_id FROM ${file}.device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { rev: number; user_id: string } | undefined;
      if (r && (!best || Number(r.rev) > best.rev)) best = { file, rev: Number(r.rev), userId: r.user_id };
    }
    return best;
  }

  /** The file that holds what hangs on the current copy of a turn: its items, its L0 links and its notices. */
  private fileOfTurn(t: TurnKey): File {
    return this.attached ? (this.currentTurn(t)?.file ?? "main") : "main";
  }

  /**
   * Copies what hangs on turns of the other file, before a write that moves them. Call it before each mark of a step and before a
   * write that opens turns again or completes them; the caller runs one copy of a turn at a time. Turns share a step, so a write
   * that moves many turns does not wait for one transaction for each.
   */
  async prepareMoves(turns: TurnKey[]): Promise<void> {
    if (!this.attached) return;
    const left = turns.filter((t) => this.currentTurn(t)?.file === "other");
    for (let next = 0; next < left.length; ) {
      if (next > 0) await new Promise<void>((r) => setImmediate(r));
      this.tx(() => {
        const step = new Step();
        while (next < left.length && this.copyTurn(left[next]!, step)) next += 1;
      });
    }
  }

  /** One step of the copy of what hangs on a turn whose current copy is in the other file. True when the turn can move. */
  private copyTurn(t: TurnKey, step: Step): boolean {
    if (!step.takeTurn()) return false;
    const current = this.currentTurn(t);
    if (current?.file !== "other") return true;
    const id = JSON.stringify([t.streamId, t.turnId]);
    let phase = this.phaseOf(COPY_TURN + t.deviceId, id, TURN_PHASES, current.rev);
    if (phase === TURN_PHASES.at(-1)) return true;
    const of = { where: TURN, args: [t.deviceId, t.streamId, t.turnId] };
    const items: Range = { table: "device_capture_items", columns: "device_id, stream_id, turn_id, idx, item", key: ["idx"], large: "item", ...of };
    const links: Range = { table: "device_capture_turn_l0", columns: "device_id, stream_id, turn_id, l0_id", key: ["l0_id"], ...of };
    const notices: Range = { table: "device_capture_l1_outbox", columns: "device_id, stream_id, turn_id, round_total, rounds, team_id, agent_id, sent", key: ["round_total"], ...of };
    const phases = [
      // A stale copy of an earlier generation in the write file.
      () => deleteRows(this.db, items, step) && deleteRows(this.db, links, step) && deleteRows(this.db, notices, step),
      () => copyRows(this.db, "other", items, step),
      () => copyRows(this.db, "other", links, step),
      () => copyRows(this.db, "other", { ...notices, where: `${TURN} AND sent = 0` }, step),
    ];
    while (phase <= phases.length && phases[phase - 1]!()) phase += 1;
    const ready = phase > phases.length;
    this.setPhase(COPY_TURN + t.deviceId, id, t.streamId, current.userId, ready ? TURN_PHASES.at(-1)! : phase, current.rev);
    return ready;
  }

  /**
   * The last step of a move, inside the transaction of the write that needs it: the turn row goes to the write file with a higher
   * `rev`. Returns that `rev`, or null when the turn needed no move.
   */
  private move(t: TurnKey): number | null {
    if (!this.attached) return null;
    const current = this.currentTurn(t);
    if (current?.file !== "other") return null;
    const id = JSON.stringify([t.streamId, t.turnId]);
    if (this.phaseOf(COPY_TURN + t.deviceId, id, TURN_PHASES, current.rev) !== TURN_PHASES.at(-1)) throw new CopyPending({ deviceId: t.deviceId, streamId: t.streamId, turnId: t.turnId });
    const res = this.db
      .prepare(`INSERT OR REPLACE INTO main.device_capture_turns (${TURN_COLUMNS}) SELECT ${TURN_FIELDS.map((f) => (f === "rev" ? "rev + 1" : f)).join(", ")} FROM other.device_capture_turns WHERE ${TURN}`)
      .run(t.deviceId, t.streamId, t.turnId);
    changedOne(res.changes);
    this.dropPhase(COPY_TURN + t.deviceId, id);
    return current.rev + 1;
  }

  /** A mark of a step, with the move of the turn in the same transaction when the turn is in the other file. */
  private mark(t: TurnKey, fn: (moved: boolean) => void): void {
    if (!this.attached) return fn(false);
    this.tx(() => fn(this.move(t) !== null));
  }

  /** The open marks of the other file that end in `(through, upTo]`. */
  private openMarksOfOther(dev: string, st: string, upTo: number): string[] {
    if (!this.attached) return [];
    const sql = `SELECT turn_id FROM other.device_capture_turns t INDEXED BY device_capture_turns_stream_end WHERE device_id = ? AND stream_id = ? AND end_seq > ? AND end_seq <= ? AND complete = 0 AND ${isCurrent("other")}`;
    return (this.db.prepare(sql).all(dev, st, this.throughSeq(dev, st) ?? 0, upTo) as { turn_id: string }[]).map((r) => r.turn_id);
  }

  /** The turns of `ids` whose current copy a write must first copy. */
  private toMove(dev: string, st: string, ids: Iterable<string>): TurnKey[] {
    return [...new Set(ids)].map((turnId) => ({ deviceId: dev, streamId: st, turnId })).filter((t) => this.currentTurn(t)?.file === "other");
  }

  /**
   * The turns of the other file that `insertBatch` of this batch will open again or complete. It asks with the statements that
   * the write uses. A write that meets a turn that is not copied stores nothing, so a turn missed here costs one retry.
   */
  movesOfBatch(o: { deviceId: string; streamId: string; fromSeq: number; toSeq: number; rows: CaptureRow[]; marks: CaptureTurnMark[]; lostMarks?: LostMark[]; ordered?: boolean }): TurnKey[] {
    if (!this.attached) return [];
    const { deviceId: dev, streamId: st } = o;
    const through = this.throughSeq(dev, st) ?? (o.ordered ? 0 : Math.max(o.fromSeq - 1, 0));
    const clash = this.digestClash(o);
    if (clash && o.ordered) return this.toMove(dev, st, this.turnsInRange(dev, st, clash.seq, clash.seq, []));
    const ids: string[] = [];
    const fresh = o.rows.filter((r) => r.kind !== "gap" && !this.files().some((f) => this.db.prepare(`SELECT 1 FROM ${f}.device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?`).get(dev, st, r.seq)));
    for (const reply of fresh.filter((r) => r.kind === "res" && r.ex)) {
      const own = o.rows.filter((r) => r.kind === "req" && r.ex === reply.ex).map((r) => r.seq);
      const request = Math.min(this.requestSeq(dev, st, reply.ex!) ?? Infinity, ...own);
      if (request !== Infinity) ids.push(...this.turnsOfReply(dev, st, reply, request));
    }
    for (const m of o.marks) {
      if (this.currentTurn({ deviceId: dev, streamId: st, turnId: m.turn_id })) continue;
      const next = this.nextTurn(dev, st, { agentKey: m.key.agent || null, pid: m.key.pid ?? null }, m.end_seq);
      if (next) ids.push(next);
    }
    const late = fresh.filter((r) => r.seq <= through);
    const ranges = runsOf(late.map((r) => r.seq));
    for (const r of o.rows) if (r.kind === "gap") ranges.push([r.seq, r.gap_to!]);
    for (const l of o.lostMarks ?? []) ranges.push([l.end_seq, l.end_seq]);
    const exs = [...new Set(late.map((r) => r.ex).filter((e): e is string => !!e))];
    for (const [lo, hi] of ranges) ids.push(...this.turnsInRange(dev, st, lo, hi, exs));
    ids.push(...this.openMarksOfOther(dev, st, o.rows.length > 0 ? Math.max(through, o.toSeq) : through));
    return this.toMove(dev, st, ids);
  }

  /** The turns of the other file that a forced hole will complete. */
  movesOfHole(dev: string, st: string, upTo: number): TurnKey[] {
    return this.toMove(dev, st, this.openMarksOfOther(dev, st, upTo));
  }

  /** The turns of the other file that `skipPiece` will open again or complete. */
  movesOfSkip(dev: string, st: string, pieceId: string): TurnKey[] {
    if (!this.attached) return [];
    const piece = this.db.prepare(`SELECT end_seq FROM ${this.live(dev, st)}.device_capture_pieces WHERE device_id = ? AND stream_id = ? AND piece_id = ?`).get(dev, st, pieceId) as { end_seq: number } | undefined;
    const through = this.throughSeq(dev, st) ?? 0;
    if (!piece || piece.end_seq <= through) return [];
    return this.toMove(dev, st, [...this.turnsInRange(dev, st, through + 1, piece.end_seq, []), ...this.openMarksOfOther(dev, st, piece.end_seq)]);
  }

  // ── ingest ───────────────────────────────────────────────────────────────────────────────────

  batchSeen(deviceId: string, batchId: string): boolean {
    return this.files().some((f) => !!this.db.prepare(`SELECT 1 FROM ${f}.device_capture_batches WHERE device_id = ? AND batch_id = ?`).get(deviceId, batchId));
  }

  /** The number up to which the stream is held, or null when Core does not know the stream. */
  throughSeq(deviceId: string, streamId: string): number | null {
    const row = this.db.prepare(`SELECT through_seq FROM ${this.live(deviceId, streamId)}.device_capture_streams WHERE device_id = ? AND stream_id = ?`).get(deviceId, streamId) as { through_seq: number } | undefined;
    return row ? row.through_seq : null;
  }

  /**
   * One transaction: the batch, its rows (a number already held is kept as it is), the new through number, the marks, and the
   * turns that this batch makes ready. `bodies[i]` is `pack(rows[i])`, made before the transaction opens.
   * Returns the ready turns that hold rows (the caller writes their L0), the count of all turns completed, and how many numbers
   * of the batch range the batch does not hold.
   *
   * `ordered` is the socket path: the caller has checked that the rows start at or below `through + 1` and cover their range
   * with rows or gap markers, so `through` only moves to the end of the range, and a row whose digest differs from the stored
   * one stores nothing and answers `conflict`. The legacy path (`ordered` off) takes an unknown stream from its first batch,
   * keeps what it holds on a digest clash, and records the numbers a batch lacks as `missing` gaps.
   */
  insertBatch(o: { deviceId: string; userId: string; streamId: string; batchId: string; fromSeq: number; toSeq: number; rows: CaptureRow[]; bodies: (Buffer | PiecedBody)[]; marks: CaptureTurnMark[]; lostMarks?: LostMark[]; now: number; usedUploads?: { seq: number; uploadId: string }[]; gitBlobs?: GitBlobRef[]; manifestBlobs?: Map<string, string[]>; ordered?: boolean }): {
    stored: number; through: number; missing: number; completed: TurnRecord[]; completedCount: number; conflict?: { seq: number; turnId?: string }; clash: boolean; lateMarks: number;
  } {
    return this.tx(() => {
      const { deviceId: dev, streamId: st, now } = o;
      this.goLive(dev, st);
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
      // A number that the other file holds is held: a resend after a switch stores nothing twice.
      const inOther = this.attached ? this.db.prepare("SELECT 1 FROM other.device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?") : null;
      let stored = 0;
      const replies: CaptureRow[] = [];
      // Rows that land at or below `through`: a fill of a gap or of an old hole. The turns that read them are built again.
      const late: CaptureRow[] = [];
      o.rows.forEach((r, i) => {
        if (r.kind === "gap" || inOther?.get(dev, st, r.seq)) return;
        const packed = o.bodies[i]!;
        const pieced = "pieces" in packed ? packed : null;
        const res = insertRow.run(dev, st, r.seq, o.userId, r.kind, r.tool ?? null, r.ex ?? null, r.agent || null, r.pid ?? null, r.t, pieced ? pieced.body : (packed as Buffer), r.d ?? null) as { changes: number | bigint };
        stored += Number(res.changes);
        if (Number(res.changes) > 0) {
          if (pieced) this.keepPieces(pieced.pieces);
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
        // A turn is stored once, whichever file holds it.
        if (this.attached && this.currentTurn({ deviceId: dev, streamId: st, turnId: m.turn_id })) continue;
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
    for (const sha of inner) if (!this.hasGitBlob(sha)) throw new GitBlobMissing(sha);
    // The size comes from the stored blob, not from the reference: a later reference may claim another size for the same hash.
    const sizeOf = this.files().map((f) => this.db.prepare(`SELECT size FROM ${f}.device_capture_git_blobs WHERE sha256 = ?`));
    const stored = mapGitBlobs(g, (b) => {
      if (typeof b === "string") return b;
      const meta = sizeOf.reduce<{ size: number | bigint } | undefined>((found, q) => found ?? (q.get(b.sha256) as { size: number | bigint } | undefined), undefined);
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
    return this.files().some((f) => !!this.db.prepare(`SELECT 1 FROM ${f}.device_capture_git_blobs WHERE sha256 = ?`).get(sha256));
  }

  /** The git state of a turn as stored, or null when it has none. */
  gitOf(t: TurnRecord): { pane: string; tree_hash?: string; checkpoint?: unknown; changes?: unknown; error?: string; manifest?: unknown } | null {
    // The git rows stay in the file that stored the turn first.
    const rows = this.files().flatMap((f) => this.db.prepare(`SELECT kind, pane, tree_hash, body FROM ${f}.device_capture_git WHERE device_id = ? AND stream_id = ? AND turn_id = ?`).all(t.deviceId, t.streamId, t.turnId)) as { kind: string; pane: string; tree_hash: string | null; body: Uint8Array }[];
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
    return this.files().some((f) => !!this.db.prepare(`SELECT 1 FROM ${f}.device_capture_git_blob_refs WHERE device_id = ? AND stream_id = ? AND turn_id = ? AND sha256 = ?`).get(t.deviceId, t.streamId, t.turnId, sha256));
  }

  /** A slice of a stored blob: the bytes from `offset`, at most `length`, reading only the chunks that overlap it. Null when the blob is not stored. */
  gitBlobSlice(sha256: string, offset: number, length: number): { size: number; data: Buffer } | null {
    let found: { file: File; size: number | bigint } | undefined;
    for (const file of this.files()) {
      const r = this.db.prepare(`SELECT size FROM ${file}.device_capture_git_blobs WHERE sha256 = ?`).get(sha256) as { size: number | bigint } | undefined;
      if (r) found ??= { file, size: r.size };
    }
    if (!found) return null;
    const meta = found;
    const size = Number(meta.size);
    const end = Math.min(size, offset + length);
    if (offset >= end) return { size, data: Buffer.alloc(0) };
    const chunks = this.db
      .prepare(`SELECT off, len, data FROM ${meta.file}.device_capture_git_blob_chunks WHERE sha256 = ? AND off < ? AND off + len > ? ORDER BY idx`)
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
    const left = this.files().map((f) => this.db.prepare(`SELECT 1 FROM ${f}.device_capture_git_blob_refs WHERE sha256 = ? LIMIT 1`));
    for (const sha of shas) {
      if (left.some((q) => q.get(sha))) continue;
      this.db.prepare("DELETE FROM device_capture_git_blob_chunks WHERE sha256 = ?").run(sha);
      this.db.prepare("DELETE FROM device_capture_git_blobs WHERE sha256 = ?").run(sha);
    }
  }

  /** The first row or mark whose digest differs from the stored one under the same number or turn id. A missing digest on either side is no clash. */
  private digestClash(o: { deviceId: string; streamId: string; rows: CaptureRow[]; marks: CaptureTurnMark[] }): { seq: number; turnId?: string } | null {
    const rowIn = this.files().map((f) => this.db.prepare(`SELECT digest FROM ${f}.device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?`));
    for (const r of o.rows) {
      if (r.kind === "gap" || !r.d) continue;
      for (const row of rowIn) {
        const have = row.get(o.deviceId, o.streamId, r.seq) as { digest: string | null } | undefined;
        if (have?.digest && have.digest !== r.d) return { seq: r.seq };
      }
    }
    const gitRows = this.files().map((f) => this.db.prepare(`SELECT digest FROM ${f}.device_capture_git WHERE device_id = ? AND stream_id = ? AND turn_id = ? LIMIT 1`));
    for (const m of o.marks) {
      if (!m.d) continue;
      const file = this.fileOfTurn({ deviceId: o.deviceId, streamId: o.streamId, turnId: m.turn_id });
      const have = this.db.prepare(`SELECT digest FROM ${file}.device_capture_turns WHERE ${TURN}`).get(o.deviceId, o.streamId, m.turn_id) as { digest: string | null } | undefined;
      if (have?.digest && have.digest !== m.d) return { seq: m.end_seq, turnId: m.turn_id };
      // A turn stored before it carried a digest can still hold git rows under another one.
      if (!m.git) continue;
      for (const gitRow of gitRows) {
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
        const rev = this.markComplete(t, startSeq);
        completed.push({ ...t, startSeq, complete: true, rev });
      } else {
        this.markNotRecorded(t, startSeq);
      }
      count += 1;
    }
    return { completed, count };
  }

  /** The first complete turn of a key that ends after `endSeq`. */
  private nextTurn(dev: string, st: string, key: { agentKey: string | null; pid: number | null }, endSeq: number): string | undefined {
    const keyed = key.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    const q = this.turnSelect(`device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND end_seq > ?`, [dev, st, key.agentKey ? key.agentKey : key.pid, endSeq], { columns: "turn_id, end_seq, ended_at" });
    return (this.db.prepare(`${q.sql} ORDER BY end_seq, ended_at, turn_id LIMIT 1`).get(...q.args) as { turn_id: string } | undefined)?.turn_id;
  }

  /** The complete turns that hold a number of `lo..hi` or read an exchange of `exs` from their own rows, and the turn after each agy one. */
  private turnsInRange(dev: string, st: string, lo: number, hi: number, exs: string[]): Set<string> {
    const marks = exs.map(() => "?").join(", ");
    const reads = exs.length === 0 ? "" : this.files()
      .map((f) => ` OR EXISTS (SELECT 1 FROM ${f}.device_capture_rows r INDEXED BY device_capture_rows_ex WHERE r.device_id = t.device_id AND r.stream_id = t.stream_id AND r.ex IN (${marks})
        AND r.seq > t.start_seq AND r.seq <= t.end_seq AND r.agent_key IS t.agent_key AND (t.agent_key IS NOT NULL OR r.pid IS t.pid))`)
      .join("");
    const args = [dev, st, hi, lo, ...(exs.length === 0 ? [] : this.files().flatMap(() => exs))];
    const q = this.turnSelect(`device_id = ? AND stream_id = ? AND complete = 1 AND ((start_seq < ? AND end_seq >= ?)${reads})`, args, { columns: "turn_id, tool, agent_key, pid, end_seq" });
    const hit = this.db.prepare(q.sql).all(...q.args) as { turn_id: string; tool: string; agent_key: string | null; pid: number | null; end_seq: number }[];
    const ids = new Set(hit.map((h) => h.turn_id));
    for (const h of hit) {
      if (h.tool !== "agy") continue;
      const next = this.nextTurn(dev, st, { agentKey: h.agent_key, pid: h.pid }, h.end_seq);
      if (next) ids.add(next);
    }
    return ids;
  }

  /** Opens a complete turn again, after its move when the other file holds it. */
  private reopen(dev: string, st: string, turnId: string, set: string, args: number[] = []): void {
    const moved = this.move({ deviceId: dev, streamId: st, turnId });
    const rows = this.db.prepare(`UPDATE device_capture_turns SET ${set} WHERE ${TURN} ${CHANGED}`).all(...args, dev, st, turnId);
    if (moved !== null) changedOne(rows.length);
    this.noteReopened(rows);
    this.due(dev, st, turnId);
    // In this transaction: a proof that is on the way must not count what was sent before. Also with the form off, else the
    // reply would never go up after it is on again.
    if (this.conversations) for (const r of rows as { session_id: string }[]) this.unproveTurn(turnTraceId({ deviceId: dev, streamId: st, sessionId: r.session_id, turnId }));
  }

  /** A turn that arrives with a lower end than a complete turn of its key takes its place before it: the successor starts at the new end and is built again. */
  private reopenSuccessor(dev: string, st: string, m: CaptureTurnMark): boolean {
    const next = this.nextTurn(dev, st, { agentKey: m.key.agent || null, pid: m.key.pid ?? null }, m.end_seq);
    if (!next) return false;
    this.reopen(dev, st, next, `start_seq = ?, ${REOPEN}`, [m.end_seq]);
    return true;
  }

  /** Builds again every complete turn that holds a number of `lo..hi`, or reads an exchange of `exs` from its own rows, and the turn after an agy turn that is built again. */
  private reopenRange(dev: string, st: string, lo: number, hi: number, exs: string[]): void {
    for (const id of this.turnsInRange(dev, st, lo, hi, exs)) this.reopen(dev, st, id, REOPEN);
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
   * The gaps of a stream that are not filled and meet `where` (on `g`). The file that holds the stream has all its pending gaps;
   * of the other file only closed gaps count, and only those that the first does not hold.
   */
  private gapSelect(dev: string, st: string, where: string, args: number[]): { sql: string; args: (string | number)[] } {
    const one = (f: File) => `SELECT g.kind, g.from_seq, g.to_seq, g.turn_id, g.state, g.reason FROM ${f}.device_capture_gaps g WHERE g.device_id = ? AND g.stream_id = ? AND g.state <> 'filled' AND ${where}`;
    if (!this.attached) return { sql: one("main"), args: [dev, st, ...args] };
    const live = this.live(dev, st);
    const sql = `${one(live)} UNION ALL ${one(otherOf(live))} AND g.state <> 'pending'
      AND NOT EXISTS (SELECT 1 FROM ${live}.device_capture_gaps k WHERE k.device_id = g.device_id AND k.stream_id = g.stream_id AND k.kind = g.kind AND k.from_seq = g.from_seq AND k.turn_id = g.turn_id)`;
    return { sql, args: [dev, st, ...args, dev, st, ...args] };
  }

  /**
   * True when a gap that is not filled lies in the number range `(start, end]`: a turn with no rows there is not empty, its rows
   * are lost or on their way. Numbers before the first batch of a legacy stream are not counted: the device pruned them before
   * Core knew the stream, so a turn in them held nothing Core could have had.
   */
  private hasGap(dev: string, st: string, start: number, end: number): boolean {
    const q = this.gapSelect(dev, st, "g.reason <> 'before_first_batch' AND g.from_seq <= ? AND g.to_seq > ?", [end, start]);
    return !!this.db.prepare(`${q.sql} LIMIT 1`).get(...q.args);
  }

  /** The gaps that show in a turn, oldest first: those that lie in its range, and a lost mark whose end is in it. */
  gapsOf(t: TurnRecord): GapRecord[] {
    const q = this.gapSelect(t.deviceId, t.streamId, "g.from_seq <= ? AND g.to_seq > ?", [t.endSeq, t.startSeq]);
    const rows = this.db.prepare(`${q.sql} ORDER BY from_seq, kind`).all(...q.args) as { kind: GapRecord["kind"]; from_seq: number; to_seq: number; turn_id: string; state: GapRecord["state"]; reason: string }[];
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
    const g = this.db.prepare(`SELECT MIN(from_seq) AS m FROM ${this.live(dev, st)}.device_capture_gaps WHERE device_id = ? AND stream_id = ? AND kind = 'row' AND state = 'pending'`).get(dev, st) as { m: number | null };
    return { through, stored: g.m === null ? through : Math.min(through, g.m - 1) };
  }

  pendingGaps(dev: string, st: string): { from: number; to: number }[] {
    return (this.db.prepare(`SELECT from_seq, to_seq FROM ${this.live(dev, st)}.device_capture_gaps WHERE device_id = ? AND stream_id = ? AND kind = 'row' AND state = 'pending' ORDER BY from_seq`).all(dev, st) as { from_seq: number; to_seq: number }[]).map((r) => ({ from: r.from_seq, to: r.to_seq }));
  }

  /** Records a piece that arrived ahead of a hole. Returns true when the piece is new; a piece seen before is not counted again, and gets its payload back. */
  addPiece(o: { deviceId: string; streamId: string; pieceId: string; startSeq: number; endSeq: number; payload: boolean; now: number }): boolean {
    return this.writeStream(o.deviceId, o.streamId, () => {
      const res = this.db
        .prepare("INSERT OR IGNORE INTO device_capture_pieces (device_id, stream_id, piece_id, kind, start_seq, end_seq, payload, received_at) VALUES (?, ?, ?, 'batch', ?, ?, ?, ?)")
        .run(o.deviceId, o.streamId, o.pieceId, o.startSeq, o.endSeq, o.payload ? 1 : 0, o.now) as { changes: number | bigint };
      if (Number(res.changes) === 0 && o.payload) this.setPayload(o.deviceId, o.streamId, o.pieceId, true);
      return Number(res.changes) > 0;
    });
  }

  setPayload(dev: string, st: string, pieceId: string, held: boolean): void {
    this.writeStream(dev, st, () => void this.db.prepare("UPDATE device_capture_pieces SET payload = ? WHERE device_id = ? AND stream_id = ? AND piece_id = ?").run(held ? 1 : 0, dev, st, pieceId));
  }

  hasPiece(dev: string, st: string, pieceId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ${this.live(dev, st)}.device_capture_pieces WHERE device_id = ? AND stream_id = ? AND piece_id = ?`).get(dev, st, pieceId);
  }

  deletePiece(dev: string, st: string, pieceId: string): void {
    this.writeStream(dev, st, () => void this.db.prepare("DELETE FROM device_capture_pieces WHERE device_id = ? AND stream_id = ? AND piece_id = ?").run(dev, st, pieceId));
  }

  /** The lowest piece the cursor has reached: a batch that starts at or below `through + 1`. */
  nextReadyPiece(dev: string, st: string): { pieceId: string; startSeq: number; endSeq: number; payload: boolean } | null {
    const through = this.throughSeq(dev, st) ?? 0;
    const r = this.db
      .prepare(`SELECT piece_id, start_seq, end_seq, payload FROM ${this.live(dev, st)}.device_capture_pieces WHERE device_id = ? AND stream_id = ? AND kind = 'batch' AND start_seq <= ? ORDER BY start_seq, piece_id LIMIT 1`)
      .get(dev, st, through + 1) as { piece_id: string; start_seq: number; end_seq: number; payload: number } | undefined;
    return r ? { pieceId: r.piece_id, startSeq: r.start_seq, endSeq: r.end_seq, payload: r.payload === 1 } : null;
  }

  /** How many pieces the stream holds, and the ranges whose payload is gone and must be sent again. */
  pieceState(dev: string, st: string): { count: number; resend: { from: number; to: number }[] } {
    const file = this.live(dev, st);
    const n = this.db.prepare(`SELECT COUNT(*) AS n FROM ${file}.device_capture_pieces WHERE device_id = ? AND stream_id = ?`).get(dev, st) as { n: number | bigint };
    const lost = this.db.prepare(`SELECT start_seq, end_seq FROM ${file}.device_capture_pieces WHERE device_id = ? AND stream_id = ? AND kind = 'batch' AND payload = 0 ORDER BY start_seq`).all(dev, st) as { start_seq: number; end_seq: number }[];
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
        `SELECT COUNT(*) AS n, MIN(CASE WHEN kind = 'batch' THEN start_seq END) AS rs, MIN(CASE WHEN kind = 'mark' THEN end_seq END) AS me FROM ${this.live(dev, st)}.device_capture_pieces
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
      this.goLive(o.deviceId, o.streamId);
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
      this.goLive(dev, st);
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

  /** The decoded `raw` of a stored row, or null when no row with one is stored under this number. */
  async rawOf(deviceId: string, streamId: string, seq: number): Promise<Buffer | null> {
    for (const f of this.files()) {
      const row = this.db.prepare(`SELECT body FROM ${f}.device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ? AND length(body) > 0`).get(deviceId, streamId, seq) as { body: Buffer } | undefined;
      if (!row) continue;
      const { raw } = await this.open(this.read(f, row.body));
      return typeof raw === "string" ? Buffer.from(raw, "base64") : null;
    }
    return null;
  }

  /** True when the stored request of this exchange was dropped on receipt. */
  isDroppedExchange(deviceId: string, streamId: string, ex: string): boolean {
    return this.files().some((f) => !!this.db.prepare(`SELECT 1 FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND ex = ? AND kind = 'dropped' LIMIT 1`).get(deviceId, streamId, ex));
  }

  /** The number of the request row of an exchange, or null. */
  requestSeq(dev: string, st: string, ex: string): number | null {
    const seqs = this.files()
      .map((f) => (this.db.prepare(`SELECT MIN(seq) AS s FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND ex = ? AND kind = 'req'`).get(dev, st, ex) as { s: number | null }).s)
      .filter((s): s is number => s !== null);
    return seqs.length > 0 ? Math.min(...seqs) : null;
  }

  /** The complete turns that hold the request of a reply and ended before the reply came. */
  private turnsOfReply(dev: string, st: string, reply: CaptureRow, request: number): string[] {
    const keyed = reply.agent ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    const q = this.turnSelect(
      `device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND recorded = 1 AND start_seq < ? AND end_seq >= ? AND end_seq < ?`,
      [dev, st, reply.agent ? reply.agent : (reply.pid ?? null), request, request, reply.seq],
      { columns: "turn_id" },
    );
    return (this.db.prepare(q.sql).all(...q.args) as { turn_id: string }[]).map((r) => r.turn_id);
  }

  /**
   * A reply row belongs to the turn that holds the request row of its exchange, not to the turn whose number range it falls in:
   * a long reply body is appended only when it ends, which can be after the next turn began. When that turn is built already, it
   * is built again, and its L0 and Langfuse trace follow, so the reply is not lost.
   */
  private reopenTurnOfReply(deviceId: string, streamId: string, reply: CaptureRow): void {
    const request = this.requestSeq(deviceId, streamId, reply.ex!);
    if (request === null) return;
    for (const id of this.turnsOfReply(deviceId, streamId, reply, request)) {
      this.reopen(deviceId, streamId, id, "timeline_done = 0, l0_done = 0, langfuse_done = 0, langfuse_failed = 0, langfuse_tries = 0, langfuse_next_at = 0, rev = rev + 1");
    }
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
   * read, in each file: each write that moves `through` or adds a mark completes its marks in the same transaction, so the
   * ones below are done.
   */
  readyTurns(deviceId: string, streamId: string, through: number, after: number): TurnRecord[] {
    const files = this.files();
    const sql = files
      .map((f) => `SELECT ${TURN_COLUMNS} FROM ${f}.device_capture_turns t WHERE device_id = ? AND stream_id = ? AND complete = 0 AND end_seq > ? AND end_seq <= ?${this.attached ? ` AND ${isCurrent(f)}` : ""}`)
      .join(" UNION ALL ");
    return (this.db.prepare(`${sql} ORDER BY end_seq, ended_at, turn_id`).all(...files.flatMap(() => [deviceId, streamId, after, through])) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /**
   * The turns a step can take up now: for each stream the first turn, in `(end_seq, ended_at, turn_id)` order, that still waits for
   * the step, if it is ready for it. A turn behind one that waits is never listed, so a step never runs out of order in a stream.
   * `after` pages over streams (a stream is listed once, whatever the state of the others); `stream` asks for one stream only.
   * For the Langfuse step, `tried` keeps the heads with a counted try (true, the longest due first) or without one (false).
   * That step is of one team: only its turns are listed, and only its earlier turns hold one back.
   */
  headTurns(step: "langfuse", limit: number, o: HeadOptions & { teamId: string }): TurnRecord[];
  headTurns(step: Exclude<TurnStep, "langfuse">, limit: number, o?: HeadOptions): TurnRecord[];
  headTurns(step: TurnStep, limit: number, o: HeadOptions & { teamId?: string } = {}): TurnRecord[] {
    const { waits } = STEP_SQL[step];
    const ready = step === "langfuse" && this.conversationExport ? `${STEP_SQL[step].ready} AND ${NOT_DUE}` : STEP_SQL[step].ready;
    const team = step === "langfuse" ? [o.teamId!] : [];
    const ofTeam = (a: string) => (team.length ? ` AND ${a}.resolved = 1 AND ${a}.team_id = ?` : "");
    const args: (string | number)[] = step === "langfuse" ? [o.now ?? 0, ...team] : [];
    let scope = o.tried === undefined ? "" : ` AND t.langfuse_tries ${o.tried ? ">" : "="} 0`;
    if (o.after) (scope += " AND (t.device_id, t.stream_id) > (?, ?)", args.push(o.after.deviceId, o.after.streamId));
    if (o.stream) (scope += " AND t.device_id = ? AND t.stream_id = ?", args.push(o.stream.deviceId, o.stream.streamId));
    // SQLite would otherwise read an index that also holds the turns that are left out: of other teams, or, sorted by the wait, finished ones.
    const index = (f: File) => {
      if (team.length && this.teamIndexed.has(f)) return `INDEXED BY ${TEAM_WAITING_INDEX} `;
      return o.tried ? "INDEXED BY device_capture_turns_waiting_langfuse " : "";
    };
    const current = (f: File, a: string) => (this.attached ? ` AND ${isCurrent(f, a)}` : "");
    // An earlier turn of the stream that waits holds a turn back, whichever file holds it.
    const earlier = this.files()
      .map((f) => ` AND NOT EXISTS (SELECT 1 FROM ${f}.device_capture_turns p ${team.length && this.teamIndexed.has(f) ? `INDEXED BY ${TEAM_WAITING_INDEX} ` : ""}WHERE p.device_id = t.device_id AND p.stream_id = t.stream_id AND p.complete = 1 AND ${waits}${ofTeam("p")}
          AND (p.end_seq, p.ended_at, p.turn_id) < (t.end_seq, t.ended_at, t.turn_id)${current(f, "p")})`)
      .join("");
    const sql = `${this.files()
      .map((f) => `SELECT ${TURN_COLUMNS} FROM ${f}.device_capture_turns t ${index(f)}WHERE t.complete = 1 AND ${ready}${ofTeam("t")}${scope}${current(f, "t")}${earlier}`)
      .join(" UNION ALL ")} ORDER BY ${o.tried ? "langfuse_next_at, " : ""}device_id, stream_id, end_seq, ended_at, turn_id LIMIT ?`;
    // One stream has one head, and the order of the stream's index finds it first.
    // Each file binds what `t` takes, then the team of each `p` that can hold it back.
    return (this.db.prepare(sql).all(...this.files().flatMap(() => [...args, ...this.files().flatMap(() => team)]), o.stream ? 1 : limit) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /**
   * The turn that follows `t` among the turns of its stream that wait for the Langfuse of the team, in turn order, when it can
   * go up now with others: it has no counted try and does not wait for a time. Null otherwise. `headTurns` cannot give it,
   * because a turn that is not marked yet holds the later ones back.
   */
  nextWaiting(t: TurnRecord, teamId: string, now: number): TurnRecord | null {
    const sql = `${this.files()
      .map((f) => `SELECT ${TURN_COLUMNS} FROM ${f}.device_capture_turns t ${this.teamIndexed.has(f) ? `INDEXED BY ${TEAM_WAITING_INDEX} ` : ""}WHERE t.complete = 1 AND t.langfuse_done = 0 AND t.langfuse_failed = 0 AND t.resolved = 1 AND t.team_id = ?
        AND t.device_id = ? AND t.stream_id = ? AND (t.end_seq, t.ended_at, t.turn_id) > (?, ?, ?)${this.attached ? ` AND ${isCurrent(f)}` : ""}`)
      .join(" UNION ALL ")} ORDER BY end_seq, ended_at, turn_id LIMIT 1`;
    const row = this.db.prepare(sql).get(...this.files().flatMap(() => [teamId, t.deviceId, t.streamId, t.endSeq, t.endedAt, t.turnId])) as Record<string, unknown> | undefined;
    if (!row || Number(row.langfuse_tries) > 0 || Number(row.langfuse_next_at) > now) return null;
    const next = this.turnOf(row);
    return this.conversationExport && this.waitsForStep(next) ? null : next;
  }

  turnsWithoutL0(limit: number): TurnRecord[] {
    return this.headTurns("l0", limit);
  }

  /**
   * The end of the newest earlier turn of the same key: where this turn's rows start. A complete turn that ends at the
   * same number counts as earlier, so a turn that added no rows gets none instead of its predecessor's.
   */
  previousEnd(t: TurnRecord): number {
    const key = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    // Every copy of a turn has its end number, and a turn never opens again as a mark, so the stale copies change nothing.
    const ends = this.files().map((f) => (this.db.prepare(`SELECT MAX(end_seq) AS m FROM ${f}.device_capture_turns WHERE device_id = ? AND stream_id = ? AND ${key} AND turn_id != ? AND end_seq <= ? AND (end_seq < ? OR complete = 1)`).get(t.deviceId, t.streamId, t.agentKey ? t.agentKey : t.pid, t.turnId, t.endSeq, t.endSeq) as { m: number | null }).m ?? 0);
    return Math.max(...ends);
  }

  /** The last row that a complete turn of the key of `t` holds. */
  heldTo(t: TurnRecord): number {
    const key = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    const ends = this.files().map((f) => (this.db.prepare(`SELECT MAX(end_seq) AS m FROM ${f}.device_capture_turns WHERE device_id = ? AND stream_id = ? AND ${key} AND complete = 1`).get(t.deviceId, t.streamId, t.agentKey ? t.agentKey : t.pid) as { m: number | null }).m ?? 0);
    return Math.max(...ends);
  }

  /** True when the stream holds at least one row of the turn's key in `(startSeq, endSeq]`. */
  hasRowsOfKey(t: TurnRecord, startSeq: number): boolean {
    return this.files().some((f) => {
      const { pids, pidArgs, key, from, where } = rowsByKey(t, f);
      return !!this.db.prepare(`${pids}SELECT 1 FROM ${from("r")} WHERE r.device_id = ? AND r.stream_id = ? AND ${where("r")} AND r.seq > ? AND r.seq <= ? LIMIT 1`).get(...pidArgs, t.deviceId, t.streamId, key, startSeq, t.endSeq);
    });
  }

  /**
   * The next listed rows that fit a step, each with its stored body. A row over the size of a step is a step of its own.
   * Null when one of them is gone. A step always takes at least one row.
   */
  private stepOf(t: Pick<TurnRecord, "deviceId" | "streamId">, listed: ListedRow[], next: number, bodyOf: Map<string, StatementSync>, kept: KeptConversations): ReadRow[] | null {
    const bodies: ReadRow[] = [];
    const started = performance.now();
    for (let size = 0; next < listed.length; next++) {
      const { src, seq, bytes } = listed[next]!;
      if (bodies.length > 0 && (size + bytes > READ_STEP_BYTES || bodies.length >= UNPACK_ROWS || performance.now() - started >= READ_STEP_MS)) break;
      let get = bodyOf.get(src);
      if (!get) bodyOf.set(src, (get = this.db.prepare(`SELECT body FROM ${src}.device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?`)));
      const row = get.get(t.deviceId, t.streamId, seq) as { body: Buffer } | undefined;
      if (!row) return null;
      bodies.push(this.read(src, row.body, kept));
      // A row in pieces or in ranges is more than its body: it counts with its unpacked size.
      size += isPieced(row.body) || isConversationRow(row.body) ? unpackedSize(row.body) : bytes;
    }
    return bodies;
  }

  /** A stored body of the file `src` with the pieces it names. */
  private read(src: string, body: Uint8Array, kept: KeptConversations = new Map()): ReadRow {
    if (isConversationRow(body)) return { src, body, request: this.storedRequest(src, body, kept) };
    return {
      src,
      ...readPieces(body, () => {
        const get = this.db.prepare(`SELECT data FROM ${src}.device_capture_row_pieces WHERE sha = ?`);
        return (sha) => (get.get(sha) as { data: Uint8Array } | undefined)?.data;
      }),
    };
  }

  /** The ranges of the call that a row names. The pieces that they reach and no row before did are read with it. */
  private storedRequest(src: string, body: Uint8Array, kept: KeptConversations): NonNullable<ReadRow["request"]> {
    const stored = readConversationRow(body);
    const table = `${src}.device_capture_conversation_pieces`;
    const call = this.db.prepare(`SELECT ranges, sha256 FROM ${table} WHERE conversation = ? AND n = ?`).get(stored.conversation, stored.n) as { ranges: Uint8Array; sha256: string } | undefined;
    if (!call) throw new Error("the call of a stored row is missing");
    const ranges = JSON.parse(gunzipSync(call.ranges).toString("utf8")) as CallRange[];
    const key = `${src}\u0000${stored.conversation}`;
    const { n: first } = this.db.prepare(`SELECT n FROM ${table} WHERE conversation = ? ORDER BY n LIMIT 1`).get(stored.conversation) as { n: number };
    let conversation = kept.get(key);
    if (conversation?.first !== first) {
      // These columns stand before the text, so no text is read for them.
      const whole = this.db.prepare(`SELECT at + length AS size FROM ${table} WHERE conversation = ? ORDER BY n DESC LIMIT 1`).get(stored.conversation) as { size: number };
      kept.set(key, (conversation = { first, text: Buffer.alloc(Number(whole.size)), last: 0, end: 0, pending: [], unzipped: Promise.resolve() }));
    }
    const need = ranges.reduce((to, r) => (typeof r === "string" ? to : Math.max(to, r[0] + r[1])), 0);
    if (need > conversation.end) {
      // The places grow with the number of the piece, so the missing ones follow the last one that was read.
      const more = this.db.prepare(`SELECT n, at, length, text FROM ${table} WHERE conversation = ? AND n > ? AND at < ? ORDER BY n`).all(stored.conversation, conversation.last, need) as { n: number; at: number; length: number; text: Uint8Array }[];
      for (const piece of more) {
        conversation.pending.push(piece);
        conversation.last = piece.n;
        conversation.end = piece.at + piece.length;
      }
    }
    return { stored, ranges, sha256: call.sha256, conversation };
  }

  /** Unzips what was read of a conversation, a group at a time: thousands that end together hold the loop for seconds. */
  private unzip(c: KeptConversation): Promise<void> {
    return (c.unzipped = c.unzipped.then(async () => {
      for (let at = 0; at < c.pending.length; at += UNPACK_ROWS) {
        const group = c.pending.slice(at, at + UNPACK_ROWS);
        const data = await Promise.all(group.map((p) => (p.length > 0 ? gunzipAsync(p.text) : undefined)));
        const end = group.at(-1)!.at + group.at(-1)!.length;
        // Only a conversation that grew while it is read needs more room than it had.
        if (end > c.text.length) {
          const larger = Buffer.alloc(Math.max(end, 2 * c.text.length));
          c.text.copy(larger);
          c.text = larger;
        }
        group.forEach((p, i) => data[i]?.copy(c.text, p.at, 0, p.length));
      }
      c.pending = [];
    }));
  }

  private async open(b: ReadRow): Promise<CaptureRow> {
    if (b.request) {
      const { stored, ranges, sha256, conversation } = b.request;
      await this.unzip(conversation);
      return openConversationRow(stored, { ranges, sha256, text: conversation.text });
    }
    return b.pieces ? openPieces(b) : openRow((b.src === "main") === this.sessions, b.body as Buffer);
  }

  /**
   * The listed rows, one at a time, for a caller that keeps none of them. The stored bodies are read in steps, and no more of
   * them are unpacked at once than a step holds unpacked (see `unpackedSize`). Throws
   * `RowsGone` at a listed row that is gone. A caller that reads one turn in several calls gives each the same `kept`.
   */
  async *readRows(t: Pick<TurnRecord, "deviceId" | "streamId">, listed: ListedRow[], kept: KeptConversations = new Map()): AsyncGenerator<CaptureRow, void, void> {
    listed = this.openable(t, listed);
    const bodyOf = new Map<string, StatementSync>();
    for (let next = 0; next < listed.length; ) {
      if (next > 0) await new Promise<void>((r) => setImmediate(r));
      const bodies = this.stepOf(t, listed, next, bodyOf, kept);
      if (!bodies) throw new RowsGone();
      next += bodies.length;
      for (let at = 0; at < bodies.length; ) {
        let end = at + 1;
        for (let size = unpackedSize(bodies[at]!.body); end < bodies.length; end++) {
          size += unpackedSize(bodies[end]!.body);
          if (size > READ_STEP_BYTES) break;
        }
        yield* await Promise.all(bodies.slice(at, end).map((b) => this.open(b)));
        at = end;
      }
    }
  }

  /**
   * The rows that `list` names, in its order. The list runs in bounded windows, so a long turn gives the event loop a chance to run.
   * `list` gives for each row `src`, the database that holds it (a fixed text of the
   * statement, never a value from outside), `seq` and the stored size. The bodies are then read by `readRows`, and other work
   * of the process runs between steps. A listed row that is gone means a turn was deleted meanwhile: the read begins again,
   * so a part of a turn is never returned.
   */
  private async readInSteps(t: TurnRecord, list: () => ListedRow[] | Promise<ListedRow[]>): Promise<CaptureRow[]> {
    read: for (;;) {
      const rows: CaptureRow[] = [];
      try {
        const listed = await list();
        for await (const row of this.readRows(t, listed)) rows.push(row);
      } catch (error) {
        if (error instanceof RowsGone) continue read;
        throw error;
      }
      return rows;
    }
  }

  /**
   * The rows of a turn, in order. A reply row (`res`) goes by its exchange: it belongs to the turn that holds the request row of
   * the exchange, so a reply that ends after the next turn began stays with its request, and the next turn does not take it.
   */
  async rowsOfTurn(t: TurnRecord, startSeq: number): Promise<CaptureRow[]> {
    return this.readInSteps(t, () => this.listRowsOfTurn(t, startSeq));
  }

  /** The rows of `rowsOfTurn` without their bodies. */
  async listRowsOfTurn(t: TurnRecord, startSeq: number): Promise<ListedRow[]> {
    const files = this.files();
    const pids = files.map((f) => {
      if (!t.agentKey) {
        const found = this.db.prepare(`SELECT 1 FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_key
          WHERE device_id = ? AND stream_id = ? AND seq > ? AND seq <= ? AND agent_key IS NULL AND pid IS ? LIMIT 1`)
          .get(t.deviceId, t.streamId, startSeq, t.endSeq, t.pid);
        return found ? [t.pid === null ? null : String(t.pid)] : [];
      }
      const { pids: sql, pidArgs } = rowsByKey(t, f);
      // Read pids as text because 64-bit SQLite integers do not fit in a JavaScript number.
      return (this.db.prepare(`${sql}SELECT CAST(pid AS TEXT) AS pid FROM pids
        WHERE EXISTS (SELECT 1 FROM ${f}.device_capture_rows r INDEXED BY device_capture_rows_key
          WHERE r.device_id = ? AND r.stream_id = ? AND r.seq > ? AND r.seq <= ? AND r.agent_key = ? AND r.pid IS pids.pid)`)
        .all(...pidArgs, t.deviceId, t.streamId, startSeq, t.endSeq, t.agentKey) as { pid: string | null }[]).map((r) => r.pid);
    });
    const active = files.flatMap((file, i) => pids[i]!.length ? [{ file, pids: pids[i]! }] : []);
    if (active.length === 0) return [];
    const count = active.reduce((total, { pids: values }) => total + values.length, 0);
    // An agent key has one pid in practice, because the recorder stores none when it knows the agent. The share only keeps
    // a window small if that changes.
    const perPid = Math.max(1, Math.floor(128 / count));
    const bounds = active.map(({ file: f, pids: values }) => {
      const { pids: sql, pidArgs } = rowsByKey(t, f, values);
      const statement = t.agentKey
        ? this.db.prepare(`${sql}SELECT MIN((SELECT seq FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_key
            WHERE device_id = ? AND stream_id = ? AND seq > ? AND agent_key = ? AND pid IS pids.pid
            ORDER BY seq LIMIT 1 OFFSET ${perPid - 1})) AS seq FROM pids`)
        : this.db.prepare(`SELECT MIN(seq) AS seq FROM (
            SELECT seq FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_key
            WHERE device_id = ? AND stream_id = ? AND seq > ? AND agent_key IS NULL AND pid IS ?
            ORDER BY seq LIMIT 1 OFFSET ${perPid - 1}
          )`);
      const args = t.agentKey
        ? [...pidArgs, t.deviceId, t.streamId, t.agentKey]
        : [t.deviceId, t.streamId, t.pid];
      return { statement, args };
    });
    const parts = active.flatMap(({ file: f, pids: values }) => {
      const { pids: pidSql, from: fromRows, where } = rowsByKey(t, f, values);
      const asked = files
        .map((g) => `EXISTS (SELECT 1 FROM ${g}.device_capture_rows q INDEXED BY device_capture_rows_ex WHERE q.device_id = r.device_id AND q.stream_id = r.stream_id AND q.ex = r.ex AND q.kind = 'req' AND q.seq <= ?)`)
        .join(" OR ");
      const own = `SELECT * FROM (${pidSql}SELECT '${f}' AS src, r.seq AS seq, length(r.body) AS bytes, r.ex AS ex, r.kind AS kind FROM ${fromRows("r")}
        WHERE r.device_id = ? AND r.stream_id = ? AND r.seq > ? AND r.seq <= ? AND ${where("r")}
          AND NOT (r.kind = 'res' AND (${asked})))`;
      const late = files
        .map((g) => `SELECT '${g}' AS src, late.seq AS seq, length(late.body) AS bytes, late.ex AS ex, late.kind AS kind FROM requests
          CROSS JOIN ${g}.device_capture_rows late INDEXED BY device_capture_rows_ex ON late.device_id = ? AND late.stream_id = ? AND late.ex = requests.ex
          WHERE late.kind = 'res' AND late.seq > ?`)
        .join(" UNION ALL ");
      return [own, `SELECT * FROM (${pidSql ? `${pidSql.trimEnd()}, ` : "WITH "}requests(ex) AS MATERIALIZED (SELECT q.ex FROM ${fromRows("q")}
        WHERE q.device_id = ? AND q.stream_id = ? AND q.kind = 'req' AND q.seq > ? AND q.seq <= ? AND ${where("q")}) ${late})`];
    });
    const statement = this.db.prepare(this.oneRowEach(parts));
    const listed: ListedRow[] = [];
    let from = startSeq;
    let pausedAt = performance.now();
    let beforeLeft: boolean | undefined;
    let beforeTurn: boolean | undefined;
    while (from < t.endSeq) {
      const ends = bounds.map(({ statement, args }) => Number((statement.get(...args.slice(0, -1), from, args.at(-1)!) as { seq: number | null }).seq ?? t.endSeq));
      const upTo = Math.min(t.endSeq, ...ends);
      const args: (string | number | null)[] = [];
      for (const { file: f, pids: values } of active) {
        const { pidArgs } = rowsByKey(t, f, values);
        args.push(...pidArgs, t.deviceId, t.streamId, from, upTo, t.agentKey ? t.agentKey : t.pid, ...files.map(() => startSeq));
        args.push(...pidArgs, t.deviceId, t.streamId, from, upTo, t.agentKey ? t.agentKey : t.pid, ...files.flatMap(() => [t.deviceId, t.streamId, t.endSeq]));
      }
      // One by one: a window can have more late replies than a call can have arguments.
      for (const row of this.listed(statement, args)) listed.push(row);
      from = upTo;
      if (from < t.endSeq && performance.now() - pausedAt >= READ_STEP_MS) {
        beforeLeft ??= this.leftCore(t);
        beforeTurn ??= this.turnOfKey(t) !== null;
        await new Promise<void>((resolve) => setImmediate(resolve));
        pausedAt = performance.now();
      }
    }
    if (beforeLeft !== undefined && (this.leftCore(t) !== beforeLeft || (this.turnOfKey(t) !== null) !== beforeTurn)) throw new RowsGone();
    if (!this.attached) return listed.sort((a, b) => a.seq - b.seq);
    const unique = new Map<number, ListedRow>();
    for (const row of listed) {
      const previous = unique.get(row.seq);
      if (!previous || row.src < previous.src) unique.set(row.seq, row);
    }
    return [...unique.values()].sort((a, b) => a.seq - b.seq);
  }

  /**
   * The rows of a list statement, kept small: a turn can hold some hundred thousand of them. The object that SQLite returns is
   * several times the size of a plain one, and it holds its own copy of each text, so a plain object with shared texts is kept.
   */
  private listed(statement: StatementSync, args: (string | number | null)[]): ListedRow[] {
    const texts = new Map<string, string>();
    const shared = (s: string) => texts.get(s) ?? (texts.set(s, s), s);
    const rows: ListedRow[] = [];
    for (const r of statement.iterate(...args) as Iterable<ListedRow>) {
      rows.push({ src: shared(r.src), seq: r.seq, bytes: r.bytes, ex: r.ex === null ? null : shared(r.ex), kind: shared(r.kind) });
    }
    return rows;
  }

  /** A list of rows over the files: one row for each number, the copy of the write file when both hold it. */
  private oneRowEach(parts: string[]): string {
    const all = parts.join(" UNION ALL ");
    // With MIN(), SQLite takes the other columns from the row of that minimum.
    return this.attached ? `SELECT MIN(src) AS src, seq, bytes, ex, kind FROM (${all}) GROUP BY seq ORDER BY seq` : `SELECT src, seq, bytes, ex, kind FROM (${all}) ORDER BY seq`;
  }

  /**
   * The rows of the given exchanges (sockets) of a turn's key up to `upToSeq`, in order. A socket that lives over
   * several turns needs its upgrade and its first frames to be read again: the deflate context runs from the first frame.
   */
  async rowsOfExchanges(t: TurnRecord, exchanges: string[], upToSeq: number): Promise<CaptureRow[]> {
    return this.readInSteps(t, () => this.listRowsOfExchanges(t, exchanges, upToSeq));
  }

  /** The rows of `rowsOfExchanges` without their bodies, those after `after` only. */
  listRowsOfExchanges(t: TurnRecord, exchanges: string[], upToSeq: number, after = 0): ListedRow[] {
    if (exchanges.length === 0 || upToSeq <= 0) return [];
    const marks = exchanges.map(() => "?").join(", ");
    const keyed = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
    // Without the hint SQLite walks the key's whole stream up to `upToSeq` to skip the ORDER BY sort.
    const parts = this.files().map((f) => `SELECT '${f}' AS src, seq, length(body) AS bytes, ex, kind FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND seq > ? AND seq <= ? AND ex IN (${marks}) AND ${keyed}`);
    const statement = this.db.prepare(this.oneRowEach(parts));
    return this.listed(statement, this.files().flatMap(() => [t.deviceId, t.streamId, after, upToSeq, ...exchanges, t.agentKey ? t.agentKey : t.pid]));
  }

  /**
   * All rows of one exchange (socket) of a turn's key, listed in windows so that other work runs between them. The list
   * ends at the last row that the exchange has when it begins.
   */
  async listRowsOfExchange(t: TurnRecord, ex: string): Promise<ListedRow[]> {
    const rows = this.files().map((f) => `SELECT seq FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND ex = ?`);
    const last = this.socketHead({ deviceId: t.deviceId, streamId: t.streamId, ex });
    const ends = rows.map((sql) => this.db.prepare(`${sql} AND seq > ? ORDER BY seq LIMIT 1 OFFSET ${LIST_ROWS - 1}`));
    const state = () => [this.leftCore(t), this.turnOfKey(t)?.rev];
    const listed: ListedRow[] = [];
    let before: ReturnType<typeof state> | undefined;
    let pausedAt = performance.now();
    for (let from = 0; from < last; ) {
      const upTo = Math.min(last, ...ends.map((end) => Number((end.get(t.deviceId, t.streamId, ex, from) as { seq: number } | undefined)?.seq ?? last)));
      for (const row of this.listRowsOfExchanges(t, [ex], upTo, from)) listed.push(row);
      from = upTo;
      if (from < last && performance.now() - pausedAt >= READ_STEP_MS) {
        before ??= state();
        await new Promise<void>((resolve) => setImmediate(resolve));
        pausedAt = performance.now();
      }
    }
    if (before && state().some((now, i) => now !== before[i])) throw new RowsGone();
    return listed;
  }

  /**
   * Of the rows that `listRowsOfExchanges` gives for one exchange up to `upToSeq`: the number of the first one, and whether
   * one of them is the request of a call of a conversation. Undefined when there is none. Asked without a list: a socket
   * can hold hundreds of thousands of rows.
   */
  exchangeStart(t: TurnRecord, ex: string, upToSeq: number): { first: number; call: boolean } | undefined {
    const keyed = t.agentKey ? "r.agent_key = ?" : "r.agent_key IS NULL AND r.pid IS ?";
    const key = t.agentKey ? t.agentKey : t.pid;
    const files = this.files();
    const firsts = files.flatMap((f) => {
      const row = this.db.prepare(`SELECT r.seq AS seq FROM ${f}.device_capture_rows r INDEXED BY device_capture_rows_ex WHERE r.device_id = ? AND r.stream_id = ? AND r.ex = ? AND r.seq <= ? AND ${keyed} ORDER BY r.seq LIMIT 1`)
        .get(t.deviceId, t.streamId, ex, upToSeq, key) as { seq: number } | undefined;
      return row ? [Number(row.seq)] : [];
    });
    if (firsts.length === 0) return undefined;
    const first = Math.min(...firsts);
    const here = files.map((f) => `EXISTS (SELECT 1 FROM ${f}.device_capture_rows r WHERE r.device_id = c.device_id AND r.stream_id = c.stream_id AND r.seq = c.seq AND r.ex = ? AND ${keyed})`).join(" OR ");
    const call = this.db.prepare(`SELECT 1 FROM main.device_capture_turn_calls c WHERE c.device_id = ? AND c.stream_id = ? AND c.seq >= ? AND c.seq <= ? AND (${here}) LIMIT 1`)
      .get(t.deviceId, t.streamId, first, upToSeq, ...files.flatMap(() => [ex, key]));
    return { first, call: call !== undefined };
  }

  /** Returns the `rev` of the completed turn. */
  markComplete(t: TurnRecord, startSeq: number): number {
    const moved = this.move(t);
    const res = this.db.prepare(`UPDATE device_capture_turns SET complete = 1, start_seq = ?, langfuse_done = 0 WHERE ${TURN}`).run(startSeq, t.deviceId, t.streamId, t.turnId);
    if (moved !== null) changedOne(res.changes);
    this.changed.push({ userId: t.userId, sessionId: t.sessionId, agentKey: t.agentKey, endedAt: t.endedAt });
    this.due(t.deviceId, t.streamId, t.turnId);
    return moved ?? t.rev;
  }

  /** A turn whose rows never arrived is complete but empty: nothing to write to L0 or to send to Langfuse. */
  private markNotRecorded(t: TurnRecord, startSeq: number): void {
    const moved = this.move(t);
    const res = this.db.prepare(`UPDATE device_capture_turns SET complete = 1, start_seq = ?, recorded = 0, timeline_done = 1, l0_done = 1, langfuse_done = 1 WHERE ${TURN}`).run(startSeq, t.deviceId, t.streamId, t.turnId);
    if (moved !== null) changedOne(res.changes);
  }

  turnsWithoutLangfuse(teamId: string, limit: number, now: number): TurnRecord[] {
    return this.headTurns("langfuse", limit, { teamId, now });
  }

  /** Marks the turn sent unless a late reply reopened it since `t` was read. */
  setLangfuseDone(t: TurnRecord): void {
    this.mark(t, (moved) => void this.db.prepare(`UPDATE device_capture_turns SET langfuse_done = 1 WHERE ${TURN} AND rev = ?`).run(t.deviceId, t.streamId, t.turnId, t.rev + Number(moved)));
  }

  /** Langfuse could not be reached: the turn waits until `nextAt` and no try is counted. A turn reopened since `t` was read does not wait. */
  deferLangfuse(t: TurnRecord, nextAt: number): void {
    this.mark(t, (moved) => void this.db.prepare(`UPDATE device_capture_turns SET langfuse_next_at = ? WHERE ${TURN} AND rev = ?`).run(nextAt, t.deviceId, t.streamId, t.turnId, t.rev + Number(moved)));
  }

  /** Langfuse refused the turn: counts one try and returns the tries so far. A refusal of a revision a late reply replaced counts nothing. */
  addLangfuseTry(t: TurnRecord): number {
    let tries = LANGFUSE_MAX_TRIES;
    this.mark(t, (moved) => {
      // The wait after a try is marked for the same read of the turn, so `t` takes the `rev` that the move gave it.
      if (moved) t.rev += 1;
      // The last refusal ends the turn in place: `langfuse_failed` reads as done for the turns behind it.
      this.db.prepare(`UPDATE device_capture_turns SET langfuse_tries = langfuse_tries + 1, langfuse_failed = CASE WHEN langfuse_tries + 1 >= ? THEN 1 ELSE 0 END WHERE ${TURN} AND rev = ?`).run(LANGFUSE_MAX_TRIES, t.deviceId, t.streamId, t.turnId, t.rev);
      const r = this.db.prepare(`SELECT langfuse_tries AS n FROM device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { n: number } | undefined;
      tries = r?.n ?? LANGFUSE_MAX_TRIES;
    });
    return tries;
  }

  /** True when the L0 of the turn is written. */
  isL0Done(t: TurnRecord): boolean {
    const r = this.db.prepare(`SELECT l0_done FROM ${this.fileOfTurn(t)}.device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { l0_done: number } | undefined;
    return !!r?.l0_done;
  }

  turnsWithoutResolve(limit: number): TurnRecord[] {
    return this.headTurns("task", limit);
  }

  /** The turn as it is stored now, or null when it is gone. */
  turnOfKey(t: TurnRecord): TurnRecord | null {
    const r = this.db.prepare(`SELECT * FROM ${this.fileOfTurn(t)}.device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as Record<string, unknown> | undefined;
    return r ? this.turnOf(r) : null;
  }

  /** The checked task and the team of the turn; the step is done whatever they are, so the turn is not tried again. */
  setTaskAndTeam(t: TurnRecord, taskId: string | null, teamId: string | null): void {
    const write = (moved: boolean) => {
      const stored = this.conversations ? (this.db.prepare(`SELECT team_id, resolved FROM main.device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { team_id: string | null; resolved: number } | undefined) : undefined;
      const res = this.db.prepare(`UPDATE device_capture_turns SET task_id = ?, team_id = ?, resolved = 1 WHERE ${TURN}`).run(taskId, teamId, t.deviceId, t.streamId, t.turnId);
      if (moved) changedOne(res.changes);
      // A turn that had a team and gets another one: its calls can stand in a conversation of the first, so the step looks again.
      if (stored?.resolved && (stored.team_id ?? "") !== (teamId ?? "")) this.due(t.deviceId, t.streamId, t.turnId);
    };
    // One transaction also without the other file: the team that is read must be the one that is replaced.
    if (this.conversations) this.tx(() => write(this.move(t) !== null));
    else this.mark(t, write);
  }

  /**
   * `rounds` is how many human messages the turn holds now; the largest count seen stays, so a rewrite never counts a round twice.
   * `stale` are the L0 ids an earlier write made and this one does not: their links go, the caller has deleted the rows.
   * With `notice`, the rounds this write adds are queued for the L1 pipeline in the same transaction, so a crash leaves both or neither.
   * The turn stays pending when a late reply reopened it since `t` was read; returns false then.
   */
  setL0(t: TurnRecord, ids: string[], rounds = 0, o: { stale?: string[]; notice?: { teamId: string; agentId: string } } = {}): boolean {
    return this.tx(() => {
      const rev = t.rev + Number(this.move(t) !== null);
      // The links go in even when the turn was reopened: the rows are written, and the removal of the turn finds them by their links.
      const ins = this.db.prepare("INSERT OR IGNORE INTO device_capture_turn_l0 (device_id, stream_id, turn_id, l0_id) VALUES (?, ?, ?, ?)");
      for (const id of ids) ins.run(t.deviceId, t.streamId, t.turnId, id);
      const res = this.db.prepare(`UPDATE device_capture_turns SET l0_done = 1, l0_rounds = MAX(l0_rounds, ?) WHERE ${TURN} AND rev = ?`).run(rounds, t.deviceId, t.streamId, t.turnId, rev) as { changes: number | bigint };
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

  /** Reads what `nextNotices` reads for each unsent notice and yields after each one, so that the caller can load it in steps. */
  *noticeReads(): Generator<void> {
    for (const f of this.files()) {
      const unsentIndex = `${f}.device_capture_l1_outbox q INDEXED BY device_capture_l1_outbox_unsent`;
      const unsent = this.db.prepare(`SELECT device_id, stream_id, rowid AS id FROM ${unsentIndex} WHERE sent = 0`).all() as { device_id: string; stream_id: string; id: number }[];
      const read = this.db.prepare(`SELECT t.session_id${this.attached ? `, ${isCurrent(f)}` : ""} FROM ${unsentIndex} CROSS JOIN ${f}.device_capture_turns t ON ${NOTICE_TURN}
        WHERE q.sent = 0 AND q.device_id = ? AND q.stream_id = ? AND q.rowid = ?`);
      for (const n of unsent) {
        read.get(n.device_id, n.stream_id, n.id);
        yield;
      }
    }
  }

  /** The first unsent notice of each stream, in turn order (and round order within a turn): a notice never goes before an earlier one. Paging as in `headTurns`. */
  nextNotices(limit: number, o: { after?: StreamRef | null; stream?: StreamRef } = {}): NoticeRecord[] {
    const args: string[] = [];
    let scope = "";
    if (o.after) (scope += " AND (q.device_id, q.stream_id) > (?, ?)", args.push(o.after.deviceId, o.after.streamId));
    if (o.stream) (scope += " AND q.device_id = ? AND q.stream_id = ?", args.push(o.stream.deviceId, o.stream.streamId));
    // The unsent notices lead the join: a stream can have very many turns, and each notice needs only its own.
    const waiting = this.files()
      .map((f) => `SELECT q.device_id, q.stream_id, q.turn_id, q.round_total, q.rounds, q.team_id, q.agent_id, t.session_id, t.user_id, t.end_seq, t.ended_at
        FROM ${f}.device_capture_l1_outbox q INDEXED BY device_capture_l1_outbox_unsent CROSS JOIN ${f}.device_capture_turns t ON ${NOTICE_TURN}
        WHERE q.sent = 0${scope}${this.attached ? ` AND ${isCurrent(f)}` : ""}`)
      .join(" UNION ALL ");
    const sql = `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY device_id, stream_id ORDER BY end_seq, ended_at, turn_id, round_total) AS place FROM (${waiting}))
      WHERE place = 1 ORDER BY device_id, stream_id LIMIT ?`;
    return (this.db.prepare(sql).all(...this.files().flatMap(() => args), o.stream ? 1 : limit) as Record<string, unknown>[]).map((r) => ({
      deviceId: String(r.device_id), streamId: String(r.stream_id), turnId: String(r.turn_id), sessionId: String(r.session_id), userId: String(r.user_id),
      teamId: String(r.team_id), agentId: String(r.agent_id), roundTotal: Number(r.round_total), rounds: Number(r.rounds),
    }));
  }

  markNoticeSent(n: NoticeRecord): void {
    this.mark(n, (moved) => {
      const res = this.db.prepare("UPDATE device_capture_l1_outbox SET sent = 1 WHERE device_id = ? AND stream_id = ? AND turn_id = ? AND round_total = ?").run(n.deviceId, n.streamId, n.turnId, n.roundTotal);
      if (moved) changedOne(res.changes);
    });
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
    const q = this.turnSelect(`device_id = ? AND stream_id = ? AND ${keyed} AND complete = 1 AND recorded = 1 AND end_seq < ?`, [t.deviceId, t.streamId, t.agentKey ? t.agentKey : t.pid, t.endSeq]);
    const r = this.db.prepare(`${q.sql} ORDER BY end_seq DESC LIMIT 1`).get(...q.args) as Record<string, unknown> | undefined;
    return r ? this.turnOf(r) : null;
  }

  /**
   * The team of a session is unknown before this read, so the user/end-time index bounds each window.
   * One query over all turns of a person waits for the disk and holds the event loop; a window has at most 512 turns of a file, and turns with the same end time stay together.
   */
  private async *sessionTurnWindows(userId: string, from: number, to: number): AsyncGenerator<{ from: number; to: number }, void, void> {
    if (from > to) return;
    const boundary = this.files().map((src) => this.db.prepare(`SELECT ended_at FROM ${src}.device_capture_turns INDEXED BY device_capture_turns_user_ended WHERE user_id = ? AND ended_at >= ? AND ended_at <= ? ORDER BY ended_at LIMIT 1 OFFSET 511`));
    let next = from;
    let pausedAt = performance.now();
    while (next <= to) {
      const ends = boundary.map((statement) => Number((statement.get(userId, next, to) as { ended_at: number } | undefined)?.ended_at ?? to));
      const windowTo = Math.min(to, ...ends);
      yield { from: next, to: windowTo };
      if (performance.now() - pausedAt >= READ_STEP_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        pausedAt = performance.now();
      }
      next = windowTo + 1;
    }
  }

  async sessionTurns(userId: string, sessionId: string, from: number, to: number): Promise<TurnRecord[]> {
    if (from > to) return [];
    const q = this.turnSelect(
      "user_id = ? AND ended_at >= ? AND ended_at <= ? AND session_id = ? AND complete = 1",
      [userId, from, to, sessionId],
      { index: "device_capture_turns_user_ended" },
    );
    const read = this.db.prepare(`${q.sql} ORDER BY ended_at, stream_id, end_seq`);
    const turns: TurnRecord[] = [];
    for await (const window of this.sessionTurnWindows(userId, from, to)) {
      const args = this.files().flatMap(() => [userId, window.from, window.to, sessionId]);
      turns.push(...(read.all(...args) as Record<string, unknown>[]).map((r) => this.turnOf(r)));
    }
    return turns;
  }

  /** The items of a turn in order. */
  itemsOf(t: Pick<TurnRecord, "deviceId" | "streamId" | "turnId">): TimelineItem[] {
    return (this.db.prepare(`SELECT item FROM ${this.fileOfTurn(t)}.device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ? ORDER BY idx`).all(t.deviceId, t.streamId, t.turnId) as { item: string }[]).map((r) => JSON.parse(r.item) as TimelineItem);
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
   * stays pending when a late reply or late rows reopened it since `t` was read: the next drain builds it again from all its rows,
   * and `previous` is left to that build. Other work runs while the items are built, so a turn can be deleted meanwhile: nothing
   * is stored for a turn that is gone.
   * The skill loads of each turn replace its earlier ones too. Returns why they could not be stored; the items are stored then.
   */
  setTimeline(t: TurnRecord, items: TimelineItem[], previous?: { turn: TurnRecord; items: TimelineItem[]; loads?: SkillLoad[] }, loads: SkillLoad[] = []): string | undefined {
    const since = this.skillLoadsSince;
    const given = since === null ? [] : [{ turn: t, loads }, ...(previous ? [{ turn: previous.turn, loads: previous.loads ?? [] }] : [])];
    // A turn that ended before the start gets no loads, also when it is built again after the start.
    const writes = given.map((w) => (w.turn.endedAt < since! ? { turn: w.turn, loads: [] } : w));
    return this.tx(() => {
      const rev = t.rev + Number(this.move(t) !== null);
      if (!this.hasTurn(t)) return undefined;
      if (previous) this.move(previous.turn);
      this.replaceItems(t, items);
      const done = this.db.prepare(`UPDATE device_capture_turns SET timeline_done = 1 WHERE ${TURN} AND rev = ?`).run(t.deviceId, t.streamId, t.turnId, rev);
      // A turn that was reopened was built without some of its rows. A call that such a build filled in the turn before would
      // keep that result, because no later build fills a call that has one.
      const keptPrevious = previous && Number(done.changes) > 0 && this.hasTurn(previous.turn);
      if (keptPrevious) this.replaceItems(previous.turn, previous.items);
      if (this.sessions) this.sessionsTimeline?.(t, items);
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
    this.db.prepare(`DELETE FROM main.device_capture_skill_loads WHERE ${TURN}`).run(t.deviceId, t.streamId, t.turnId);
    const ins = this.db.prepare(
      `INSERT INTO main.device_capture_skill_loads (device_id, stream_id, turn_id, item_key, call_id, how, skill_name, skill_path, partial, edited, sha256, loaded_at)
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

  /** Gives all loads of the session in the streams of known turns. One range finds them because each device starts a turn id with the session's first 70 characters. */
  skillLoadsOfSession(userId: string, teamId: string, sessionId: string, turns: readonly TurnKey[]): StoredSkillLoad[] {
    const prefix = `${sessionId.slice(0, 70)}:`;
    const ranges = new Map<string, [string, string, string, string]>();
    for (const turn of turns) {
      const key = `${turn.deviceId}\u0000${turn.streamId}`;
      if (turn.turnId.startsWith(prefix)) ranges.set(key, [turn.deviceId, turn.streamId, prefix, `${sessionId.slice(0, 70)};`]);
      else ranges.set(`${key}\u0000${turn.turnId}`, [turn.deviceId, turn.streamId, turn.turnId, `${turn.turnId}\u0000`]);
    }
    const list = JSON.stringify([...ranges.values()]);
    return this.selectSkillLoads(
      (turns, loads) => `(SELECT json_extract(value, '$[0]') AS device_id, json_extract(value, '$[1]') AS stream_id,
          json_extract(value, '$[2]') AS from_turn, json_extract(value, '$[3]') AS to_turn FROM json_each(?)) r
        CROSS JOIN ${loads} ON l.device_id = r.device_id AND l.stream_id = r.stream_id AND l.turn_id >= r.from_turn AND l.turn_id < r.to_turn
        CROSS JOIN ${turns} ON ${SKILL_LOAD_TURN}
        WHERE t.user_id = ? AND t.team_id = ? AND t.session_id = ?`,
      [list, userId, teamId, sessionId],
    );
  }

  /** Resolves a pause after the step before, of any request: steps of several requests never run back to back. */
  private nextReadStep(): Promise<void> {
    return (this.readSteps = this.readSteps
      // The step before runs in the microtasks that follow its own turn, so the pause starts after them and not beside them.
      .then(() => new Promise<void>((done) => setImmediate(done)))
      .then(() => new Promise<void>((done) => setTimeout(done, SESSION_STEP_MS))));
  }

  /**
   * What the session route says: the loads of one session of one team, oldest first, and whether the team has turns of the
   * session from before the start, which have no record. No index names a session, so the turns of the user in the team are
   * read in steps with a pause between: no call here blocks for long.
   */
  async readSessionSkillLoads(userId: string, teamId: string, sessionId: string): Promise<{ loads: StoredSkillLoad[]; since: number | null; beganBefore: boolean }> {
    const since = this.skillLoadsStartedAt();
    if (since === null) return { loads: [], since, beganBefore: false };
    await this.nextReadStep();
    // One time limit for the whole request: the parts that follow each other without a pause share a step.
    let until = performance.now() + SESSION_STEP_MS;
    const spent = () => performance.now() >= until;
    const pause = async () => {
      await this.nextReadStep();
      until = performance.now() + SESSION_STEP_MS;
    };
    // Gives `see` the current turns of the session among those of the user in the team that ended in [from, to), until it
    // returns true. The file that takes no writes is read first: a turn that moves during a pause goes to the other one,
    // which is still to be read.
    const walk = async (from: number, to: number, see: (turn: TurnKey, complete: boolean) => boolean): Promise<void> => {
      for (const f of this.files().reverse()) {
        const sql = `SELECT rowid AS turn_row, ended_at, device_id, stream_id, turn_id, complete, session_id = ?${this.attached ? ` AND ${isCurrent(f)}` : ""} AS hit
          FROM ${f}.device_capture_turns t INDEXED BY device_capture_turns_user_team
          WHERE user_id = ? AND team_id = ? AND ended_at >= ? AND ended_at < ? AND (ended_at > ? OR rowid > ?) ORDER BY ended_at, rowid`;
        let ended = from;
        let turnRow = 0;
        for (let cut = true; cut; ) {
          cut = false;
          for (const r of this.db.prepare(sql).iterate(sessionId, userId, teamId, ended, to, ended, turnRow) as Iterable<Record<string, unknown>>) {
            ended = Number(r.ended_at);
            turnRow = Number(r.turn_row);
            if (r.hit && see({ deviceId: String(r.device_id), streamId: String(r.stream_id), turnId: String(r.turn_id) }, !!r.complete)) return;
            if ((cut = spent())) break;
          }
          if (cut) await pause();
        }
      }
    };

    const turns = new Map<string, TurnKey>();
    // A team that has no complete turn of the session learns nothing about it.
    let inTeam = false;
    let old = false;
    await walk(since, Number.MAX_SAFE_INTEGER, (turn, complete) => {
      turns.set(JSON.stringify([turn.deviceId, turn.streamId, turn.turnId]), turn);
      inTeam ||= complete;
      return false;
    });
    await walk(Number.MIN_SAFE_INTEGER, since, (_, complete) => {
      old = true;
      inTeam ||= complete;
      return inTeam;
    });

    const loads: StoredSkillLoad[] = [];
    for (const turn of turns.values()) {
      loads.push(...this.selectSkillLoads(
        (t, l) => `${l} CROSS JOIN ${t} ON ${SKILL_LOAD_TURN}
          WHERE l.device_id = ? AND l.stream_id = ? AND l.turn_id = ? AND t.user_id = ? AND t.team_id = ? AND t.session_id = ?`,
        [turn.deviceId, turn.streamId, turn.turnId, userId, teamId, sessionId],
      ));
      if (spent()) await pause();
    }
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    loads.sort((a, b) => a.load.ts - b.load.ts || order(a.turn.streamId, b.turn.streamId) || order(a.load.itemKey, b.load.itemKey));
    return { loads, since, beganBefore: old && inTeam };
  }

  /** The loads in one team of the skills that have this name, whatever their plugin; oldest first. */
  skillLoadsByName(teamId: string, ...names: string[]): StoredSkillLoad[] {
    return this.selectSkillLoads(
      (turns, loads) => `${loads} CROSS JOIN ${turns} ON ${SKILL_LOAD_TURN}
        WHERE ${SHORT_SKILL_NAME} IN (${names.map(() => "?").join(", ")}) AND t.team_id = ?`,
      [...names, teamId],
    );
  }

  /**
   * The loads with the current copy of their turn, which can lie in either capture file; the loads lie in one. `from` joins
   * the two tables in the order that SQLite must read them, and takes one `?` for each of `args`.
   */
  private selectSkillLoads(from: (turns: string, loads: string) => string, args: string[]): StoredSkillLoad[] {
    const file = this.loadsFile();
    if (!file) return [];
    const columns = TURN_FIELDS.map((f) => `t.${f}`).join(", ");
    const files = this.files();
    const sql = files
      .map((f) => `SELECT ${columns}, ${SKILL_LOAD_COLUMNS} FROM ${from(`${f}.device_capture_turns t`, `${file}.device_capture_skill_loads l`)}${this.attached ? ` AND ${isCurrent(f)}` : ""}`)
      .join(" UNION ALL ");
    // Ordered from outside, so that the names are those of the result and not of the two tables.
    const rows = this.db.prepare(`SELECT * FROM (${sql}) ORDER BY loaded_at, stream_id, item_key`).all(...files.flatMap(() => args));
    return (rows as Record<string, unknown>[]).map((r) => this.storedSkillLoad(r));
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
    const q = this.turnSelect(where.join(" AND "), args);
    return (this.db.prepare(`${q.sql} ORDER BY ended_at DESC LIMIT ? OFFSET ?`).all(...q.args, limit, offset) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** The teams of a user's turns (a turn with no team has none), or only those of turns with this checked task. */
  teamIdsOf(userId: string, taskId?: string): string[] {
    const q = this.turnSelect(`user_id = ?${taskId ? " AND task_id = ?" : ""} AND team_id IS NOT NULL`, taskId ? [userId, taskId] : [userId], { columns: "team_id" });
    const rows = this.db.prepare(`SELECT DISTINCT team_id FROM (${q.sql})`).all(...q.args);
    return (rows as { team_id: string }[]).map((r) => r.team_id);
  }

  /** Every user who has a turn. It seeks the next user in each file, so its cost grows with the users and not with the turns. */
  ownerIds(): string[] {
    const ids = new Set<string>();
    for (const f of this.files()) {
      const next = (after: string) => `SELECT user_id FROM ${f}.device_capture_turns INDEXED BY device_capture_turns_user_team WHERE user_id > ${after} ORDER BY user_id LIMIT 1`;
      const rows = this.db.prepare(`WITH RECURSIVE o(u) AS (SELECT (${next("''")}) UNION ALL SELECT (${next("o.u")}) FROM o WHERE o.u IS NOT NULL) SELECT u FROM o WHERE u IS NOT NULL`).all();
      for (const r of rows as { u: string }[]) ids.add(r.u);
    }
    return [...ids];
  }

  /** The (task, team) pairs of the user's own complete turns that have both. */
  tasksOf(userId: string): { id: string; teamId: string }[] {
    const q = this.turnSelect("user_id = ? AND task_id IS NOT NULL AND team_id IS NOT NULL AND complete = 1", [userId], { columns: "task_id, team_id", index: "device_capture_turns_user_task" });
    const rows = this.db.prepare(`SELECT DISTINCT task_id, team_id FROM (${q.sql})`).all(...q.args) as { task_id: string; team_id: string }[];
    return rows.map((r) => ({ id: r.task_id, teamId: r.team_id }));
  }

  /** The complete turns of one owner that the viewer may read; null when the scope opens none of them. */
  private scopedSelect(ownerId: string, scope: ViewerScope, f: ScopedFilter, columns: string): { sql: string; args: (string | number | null)[] } | null {
    const where = ["complete = 1"];
    const args: (string | number)[] = [];
    if (f.sessionId !== undefined) (where.push("session_id = ?"), args.push(f.sessionId));
    if (f.sessionContains !== undefined) (where.push("instr(session_id, ?) > 0"), args.push(f.sessionContains));
    if (f.endedBy !== undefined) (where.push("ended_at <= ?"), args.push(f.endedBy));
    if (f.from) (where.push("(ended_at, stream_id, turn_id) <= (?, ?, ?)"), args.push(f.from.ended_at, f.from.stream_id, f.from.turn_id));
    const parts = ownerParts(ownerId, scope, f.teamId, f.taskId).map((p) => this.turnSelect(`${p.where} AND ${where.join(" AND ")}`, [...p.args, ...args], { columns, index: p.index }));
    return parts.length > 0 ? { sql: parts.map((p) => p.sql).join(" UNION ALL "), args: parts.flatMap((p) => p.args) } : null;
  }

  /** One row for each session of the owner that has a turn the viewer may read. */
  sessionsOf(ownerId: string, scope: ViewerScope, filter: ScopedFilter): SessionSummary[] {
    const q = this.scopedSelect(ownerId, scope, filter, "session_id, tool, ended_at, team_id, task_id");
    if (!q) return [];
    const rows = this.db
      .prepare(`SELECT session_id, MAX(tool) AS tool, MIN(ended_at) AS first_at, MAX(ended_at) AS last_at, COUNT(*) AS turns, json_group_array(DISTINCT team_id) AS teams, json_group_array(DISTINCT task_id) AS tasks FROM (${q.sql}) GROUP BY session_id`)
      .all(...q.args) as { session_id: string; tool: string; first_at: number; last_at: number; turns: number; teams: string; tasks: string }[];
    const ids = (json: string) => (JSON.parse(json) as (string | null)[]).filter((v): v is string => v !== null).sort();
    return rows.map((r) => ({ session_id: r.session_id, tool: r.tool, team_ids: ids(r.teams), task_ids: ids(r.tasks), first_at: Number(r.first_at), last_at: Number(r.last_at), turns: Number(r.turns) }));
  }

  /** The turns of the owner that the viewer may read, newest first. */
  scopedTurns(ownerId: string, scope: ViewerScope, filter: ScopedFilter, limit: number): TurnRecord[] {
    const q = this.scopedSelect(ownerId, scope, filter, TURN_COLUMNS);
    if (!q) return [];
    return (this.db.prepare(`${q.sql} ORDER BY ended_at DESC, stream_id DESC, turn_id DESC LIMIT ?`).all(...q.args, limit) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /** The rows of a turn of this owner; none for a turn of another owner or a turn that was not recorded. */
  async rowsOfTurnFor(userId: string, t: TurnRecord): Promise<CaptureRow[]> {
    if (t.userId !== userId || !t.recorded) return [];
    return this.rowsOfTurn(t, t.startSeq);
  }

  oldestTurnAt(userId: string, scope: ReadScope = READ_ALL): number | null {
    const scoped = scopeCondition(scope);
    const q = this.turnSelect(`user_id = ? AND complete = 1 AND ${scoped.sql}`, [userId, ...scoped.args], { columns: "MIN(ended_at) AS m" });
    const r = this.db.prepare(`SELECT MIN(m) AS m FROM (${q.sql})`).get(...q.args) as { m: number | null };
    return r.m;
  }

  countRows(deviceId: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM device_capture_rows WHERE device_id = ?").get(deviceId) as { n: number | bigint }).n);
  }

  counts(): { rows: number; turns: number; turnL0: number; batches: number } {
    const n = (t: string) => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number | bigint }).n);
    return { rows: n("device_capture_rows"), turns: n("device_capture_turns"), turnL0: n("device_capture_turn_l0"), batches: n("device_capture_batches") };
  }

  // ── one conversation per session ─────────────────────────────────────────────────────────────

  /**
   * A conversation that was taken apart and built again has numbers that begin above 1 and nothing proved. It may lack calls
   * while a turn of its user, team and tool still waits to be added; a turn whose team is not known yet may be one. The
   * session of the harness is not known before the step.
   */
  waitsForRebuild(id: number): boolean {
    const sql = `SELECT 1 FROM main.device_capture_conversations v WHERE v.id = ? AND v.langfuse_cursor = 0
        AND (SELECT MIN(n) FROM main.device_capture_conversation_pieces WHERE conversation = v.id) > 1
        AND EXISTS (SELECT 1 FROM main.device_capture_conversation_due d CROSS JOIN main.device_capture_turns t
          ON t.device_id = d.device_id AND t.stream_id = d.stream_id AND t.turn_id = d.turn_id WHERE t.user_id = v.user_id AND t.tool = v.tool
            AND (t.resolved = 0 OR COALESCE(t.team_id, '') = v.team_id))`;
    return this.db.prepare(sql).get(id) !== undefined;
  }

  /** True when the chats of the conversations go to Langfuse in their own form. */
  get exportsConversations(): boolean {
    return this.conversationExport;
  }

  /** The conversations that Langfuse is not proved to hold up to their last call. */
  unprovedConversations(teamId?: string): { id: number; teamId: string }[] {
    const sql = `SELECT id, team_id FROM main.device_capture_conversations WHERE current_cursor <> langfuse_cursor${teamId === undefined ? "" : " AND team_id = ?"}`;
    return (this.db.prepare(sql).all(...(teamId === undefined ? [] : [teamId])) as { id: number; team_id: string }[]).map((r) => ({ id: Number(r.id), teamId: r.team_id }));
  }

  /** The conversation up to the call `n`, or up to its last call. */
  conversationVersion(id: number, n?: number): ConversationVersion | undefined {
    const c = this.db.prepare("SELECT * FROM main.device_capture_conversations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!c) return undefined;
    const to = n ?? Number(c.current_cursor);
    const from = Number(c.langfuse_cursor);
    // The record of a call starts at the time of its request row. Its stream can be older than the conversation.
    const requestTimes = this.files().map((f) => `(SELECT r.t FROM ${f}.device_capture_rows r WHERE r.device_id = t.device_id AND r.stream_id = t.stream_id AND r.seq = t.seq)`);
    // CROSS JOIN fixes the order: the calls first, then the piece of each by its key. Else SQLite can take the pieces first and
    // read all calls of the conversation for each one, which holds Core for seconds in a long session.
    const calls = this.db
      .prepare(
        `SELECT t.n, t.seq, t.device_id, t.stream_id, t.trace_id, p.sha256, p.ranges, p.answer_sha256, COALESCE(${requestTimes.join(", ")}, NULL) AS request_t FROM main.device_capture_turn_calls t
           CROSS JOIN main.device_capture_conversation_pieces p ON p.conversation = t.conversation AND p.n = t.n WHERE t.conversation = ? AND t.n > ? AND t.n <= ? ORDER BY t.n`,
      )
      .all(id, from, to) as Record<string, unknown>[];
    return {
      key: { userId: String(c.user_id), teamId: String(c.team_id), tool: String(c.tool), sessionId: String(c.session_id), subagentId: String(c.subagent_id) },
      startedAt: Number(c.started_at),
      // Number(null) is 0: with a request row gone, no start can be ruled out. Not spread: a long chat has more calls than a
      // function can take arguments.
      earliest: calls.reduce((earliest, r) => Math.min(earliest, Number(r.request_t)), Number(c.started_at)),
      from,
      n: to,
      calls: calls.map((r) => ({
        n: Number(r.n), seq: Number(r.seq), deviceId: String(r.device_id), streamId: String(r.stream_id), traceId: String(r.trace_id),
        sha256: String(r.sha256), ranges: r.ranges as Uint8Array, answer: (r.answer_sha256 as string | null) ?? null,
      })),
    };
  }

  /** The rows of the calls of a turn that stand in a conversation. */
  callsOfTurn(traceId: string): number[] {
    return (this.db.prepare("SELECT seq FROM main.device_capture_turn_calls WHERE trace_id = ?").all(traceId) as { seq: number }[]).map((r) => Number(r.seq));
  }

  /**
   * The condition on the calls that the readers count, over `c` joined with its conversation `v`. With the export off, a
   * call that is not proved has only its record of the old form, and a wait for one of the new form would never end.
   */
  private readableCalls(): string {
    return this.conversationExport ? "" : " AND c.n <= v.langfuse_cursor";
  }

  /**
   * The calls of a turn in a conversation of its team, without those of a subagent, the newest first. Empty where the
   * conversations were never on. With the export off, only those that Langfuse is proved to hold.
   */
  turnCalls(turn: TurnRecord): TurnCall[] {
    const file = this.conversationsFile();
    if (!file) return [];
    const sql = `SELECT c.n, c.seq, v.started_at FROM ${file}.device_capture_turn_calls c CROSS JOIN ${file}.device_capture_conversations v ON v.id = c.conversation
      WHERE c.trace_id = ? AND v.team_id = ? AND v.subagent_id = ''${this.readableCalls()} ORDER BY c.n DESC`;
    const rows = this.db.prepare(sql).all(turnTraceId(turn), turn.teamId ?? "") as { n: number; seq: number; started_at: number }[];
    return rows.map((r) => ({ n: Number(r.n), seq: Number(r.seq), startedAt: Number(r.started_at) }));
  }

  /**
   * True when a call of one of these turns stands in a conversation, of any team and also of a subagent. With the export off,
   * only a call that Langfuse is proved to hold counts.
   */
  anyInConversations(traceIds: Iterable<string>): boolean {
    const file = this.conversationsFile();
    if (!file) return false;
    const one = this.db.prepare(
      `SELECT 1 FROM ${file}.device_capture_turn_calls c CROSS JOIN ${file}.device_capture_conversations v ON v.id = c.conversation WHERE c.trace_id = ?${this.readableCalls()} LIMIT 1`,
    );
    for (const id of traceIds) if (one.get(id) !== undefined) return true;
    return false;
  }

  /** The file that holds the call list of the conversations: with the sessions file off it is `other`, as for the loads. */
  private conversationsFile(): File | null {
    const file = this.sessions ? "main" : this.attached ? "other" : null;
    return file && this.db.prepare(`SELECT 1 FROM ${file}.sqlite_master WHERE type = 'table' AND name = 'device_capture_turn_calls'`).get() ? file : null;
  }

  /** How the turn goes up: 0 waits, 1 went up whole, 2 is taken by the form of the conversations. */
  exportMark(t: TurnKey): number {
    const r = this.db.prepare(`SELECT langfuse_done FROM main.device_capture_turns WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) as { langfuse_done: number } | undefined;
    return Number(r?.langfuse_done ?? 0);
  }

  /** Keeps what was sent as the answer of each call. */
  setAnswers(conversation: number, answers: { n: number; sha256: string }[]): void {
    const set = this.db.prepare("UPDATE main.device_capture_conversation_pieces SET answer_sha256 = ? WHERE conversation = ? AND n = ?");
    this.tx(() => {
      for (const a of answers) set.run(a.sha256, conversation, a.n);
    });
  }

  /** The proofs that the calls up to `upTo` lost; those of the whole conversation without it. */
  lostProofs(conversation: number, upTo = Infinity): number {
    let lost = 0;
    for (const [n, times] of this.proofsLost.get(conversation) ?? []) if (n <= upTo) lost += times;
    return lost;
  }

  private loseProof(conversation: number, n: number): void {
    const calls = this.proofsLost.get(conversation) ?? new Map<number, number>();
    this.proofsLost.set(conversation, calls.set(n, (calls.get(n) ?? 0) + 1));
  }

  /**
   * Langfuse holds the conversation up to `n`. Not while a turn of these calls waits to be looked at again, and only while
   * call `n` stands in the list: a list that is empty while the conversation is built again is not "all there".
   */
  proveConversation(id: number, n: number): boolean {
    return this.tx(() => {
      const v = this.conversationVersion(id, n);
      if (!v || v.calls.at(-1)?.n !== n) return false;
      for (const c of v.calls) {
        const turn = this.turnOfCall(c.deviceId, c.streamId, c.seq, c.traceId);
        if (!turn || this.waitsForStep(turn)) return false;
      }
      return Number(this.db.prepare("UPDATE main.device_capture_conversations SET langfuse_cursor = ? WHERE id = ? AND langfuse_cursor < ? AND current_cursor >= ?").run(n, id, n, n).changes) > 0;
    });
  }

  /** True when complete turns are added to conversations. */
  get keepsConversations(): boolean {
    return this.conversations;
  }

  /** Part of the transaction that completes or opens a turn: from then on its calls wait to be added. */
  private due(dev: string, st: string, turnId: string): void {
    if (this.conversations) this.db.prepare("INSERT OR IGNORE INTO main.device_capture_conversation_due (device_id, stream_id, turn_id) VALUES (?, ?, ?)").run(dev, st, turnId);
  }

  /**
   * For each stream the first turn that waits for this step, once it has its team. A turn that waits holds back the later
   * ones of its stream, so the calls are added in the order they were made. Paging as in `headTurns`.
   */
  dueTurns(limit: number, o: { after?: StreamRef | null; stream?: StreamRef } = {}): TurnRecord[] {
    // Always a bound on the stream, so that the waiting turns are searched by their key and no table is scanned.
    const args = o.stream ? [o.stream.deviceId, o.stream.streamId] : [o.after?.deviceId ?? "", o.after?.streamId ?? ""];
    const scope = o.stream ? "d.device_id = ? AND d.stream_id = ?" : "(d.device_id, d.stream_id) > (?, ?)";
    const due = (d: string, t: string) => `main.device_capture_conversation_due ${d} CROSS JOIN main.device_capture_turns ${t} ON ${t}.device_id = ${d}.device_id AND ${t}.stream_id = ${d}.stream_id AND ${t}.turn_id = ${d}.turn_id`;
    const current = (a: string) => (this.attached ? ` AND ${isCurrent("main", a)}` : "");
    const sql = `SELECT ${TURN_FIELDS.map((f) => `t.${f}`).join(", ")} FROM ${due("d", "t")} WHERE ${scope} AND t.complete = 1 AND t.resolved = 1${current("t")}
      AND NOT EXISTS (SELECT 1 FROM ${due("e", "p")} WHERE e.device_id = d.device_id AND e.stream_id = d.stream_id AND p.complete = 1${current("p")} AND (p.end_seq, p.ended_at, p.turn_id) < (t.end_seq, t.ended_at, t.turn_id))
      ORDER BY d.device_id, d.stream_id LIMIT ?`;
    return (this.db.prepare(sql).all(...args, o.stream ? 1 : limit) as Record<string, unknown>[]).map((r) => this.turnOf(r));
  }

  /**
   * The step is done for the turn, unless a late reply opened it again since `t` was read. A turn with a call in a
   * conversation is then taken by the form of the conversations (2), when that form is on.
   */
  clearDue(t: TurnRecord): void {
    this.tx(() => {
      const done = this.db
        .prepare(`DELETE FROM main.device_capture_conversation_due WHERE ${TURN} AND NOT EXISTS (SELECT 1 FROM main.device_capture_turns WHERE ${TURN} AND rev <> ?)`)
        .run(t.deviceId, t.streamId, t.turnId, t.deviceId, t.streamId, t.turnId, t.rev);
      if (!this.conversationExport || Number(done.changes) === 0) return;
      if (this.callsOfTurn(turnTraceId(t)).length > 0) this.db.prepare(`UPDATE main.device_capture_turns SET langfuse_done = 2 WHERE ${TURN} AND langfuse_done = 0`).run(t.deviceId, t.streamId, t.turnId);
    });
  }

  /** True while the calls of the turn are still to be added to their conversations. */
  waitsForStep(t: TurnKey): boolean {
    return this.db.prepare(`SELECT 1 FROM main.device_capture_conversation_due WHERE ${TURN}`).get(t.deviceId, t.streamId, t.turnId) !== undefined;
  }

  /** True while a turn of the agent of `t` that holds a row from `first` to `last` still waits for the step. */
  rowsWaitForStep(t: TurnRecord, first: number, last = first): boolean {
    const key = t.agentKey ? "p.agent_key = ?" : "p.agent_key IS NULL AND p.pid IS ?";
    const sql = `SELECT 1 FROM main.device_capture_conversation_due d CROSS JOIN main.device_capture_turns p
        ON p.device_id = d.device_id AND p.stream_id = d.stream_id AND p.turn_id = d.turn_id
      WHERE d.device_id = ? AND d.stream_id = ? AND p.end_seq >= ? AND p.start_seq < ? AND ${key}`;
    return this.db.prepare(sql).get(t.deviceId, t.streamId, first, last, t.agentKey ? t.agentKey : t.pid) !== undefined;
  }

  /** The turn of a call: the one of its stream that holds the row of the request and has the trace id of the list. */
  turnOfCall(deviceId: string, streamId: string, seq: number, traceId: string): TurnRecord | null {
    const sql = "SELECT * FROM main.device_capture_turns WHERE device_id = ? AND stream_id = ? AND end_seq >= ? AND start_seq < ? ORDER BY end_seq";
    for (const r of this.db.prepare(sql).iterate(deviceId, streamId, seq, seq) as Iterable<Record<string, unknown>>) {
      const turn = this.turnOf(r);
      if (turnTraceId(turn) === traceId) return turn;
    }
    return null;
  }

  /** Langfuse is no longer proved to hold call `n`: the calls from it on are sent and proved again. */
  private unprove(conversation: number, n: number): boolean {
    // Such a call cannot be sent again, and without its proof the conversation would look as taken apart.
    if (this.archiveFiles.includes("main") && !this.canSendAgain(conversation, n)) return false;
    this.db.prepare("UPDATE main.device_capture_conversations SET langfuse_cursor = MIN(langfuse_cursor, ?) WHERE id = ?").run(n - 1, conversation);
    this.loseProof(conversation, n);
    return true;
  }

  /** The calls of a turn that was opened again: they are not proved, and what was sent as their answer may not be it. */
  private unproveTurn(traceId: string): void {
    const calls = this.db.prepare("SELECT conversation, n FROM main.device_capture_turn_calls WHERE trace_id = ?").all(traceId) as { conversation: number; n: number }[];
    for (const c of calls) this.unproveCallAt(Number(c.conversation), Number(c.n));
  }

  private unproveCallAt(conversation: number, n: number): boolean {
    const taken = this.unprove(conversation, n);
    if (taken) this.db.prepare("UPDATE main.device_capture_conversation_pieces SET answer_sha256 = NULL WHERE conversation = ? AND n = ?").run(conversation, n);
    return taken;
  }

  /**
   * The call whose request is the row `seq` got more of its answer, as from a socket after the end of its turn. False when
   * there is no proof to take: the request has no call, or the call cannot be sent again.
   */
  unproveCall(deviceId: string, streamId: string, seq: number): boolean {
    const call = this.db.prepare("SELECT conversation, n FROM main.device_capture_turn_calls WHERE device_id = ? AND stream_id = ? AND seq = ?").get(deviceId, streamId, seq) as { conversation: number; n: number } | undefined;
    return !!call && this.tx(() => this.unproveCallAt(Number(call.conversation), Number(call.n)));
  }

  /**
   * Whether the reply with the hash `answerSha256` to the request row `seq` goes with the record of its call. Not when the
   * text of the conversation left Core: that call does not go up again. Not when the request has no number. A call that
   * was sent with another reply loses its proof and so goes up again.
   */
  callTakesReply(deviceId: string, streamId: string, seq: number, answerSha256: string): boolean {
    const sql = `SELECT c.conversation, c.n, p.answer_sha256 FROM main.device_capture_turn_calls c
        LEFT JOIN main.device_capture_conversation_pieces p ON p.conversation = c.conversation AND p.n = c.n
      WHERE c.device_id = ? AND c.stream_id = ? AND c.seq = ?`;
    const call = this.db.prepare(sql).get(deviceId, streamId, seq) as { conversation: number; n: number; answer_sha256: string | null } | undefined;
    if (!call) return false;
    const conversation = Number(call.conversation), n = Number(call.n);
    if (this.archiveFiles.includes("main") && !this.canSendAgain(conversation, n)) return false;
    const sent = call.answer_sha256;
    // Also a call that is not proved: the old hash must not let a question at a start take the old record for the new one.
    if (sent && sent !== answerSha256) this.tx(() => this.unproveCallAt(conversation, n));
    return true;
  }

  /**
   * The conversation that holds the request row `seq`, when one does. The request then counts for the turn of `traceId`: the
   * mark of an earlier turn can arrive late and take rows from a later one.
   */
  keepCall(traceId: string, deviceId: string, streamId: string, seq: number): { id: number; key: ConversationKey } | undefined {
    const call = this.db.prepare("SELECT trace_id, conversation, n FROM main.device_capture_turn_calls WHERE device_id = ? AND stream_id = ? AND seq = ?").get(deviceId, streamId, seq) as { trace_id: string; conversation: number; n: number } | undefined;
    if (!call) return undefined;
    // Of a conversation that left Core, the way back needs the trace that Langfuse holds the call under.
    if (call.trace_id !== traceId && !this.moved("main", Number(call.conversation))) {
      // Langfuse holds the call under the trace of before, if at all.
      this.tx(() => {
        this.db.prepare("UPDATE main.device_capture_turn_calls SET trace_id = ? WHERE device_id = ? AND stream_id = ? AND seq = ?").run(traceId, deviceId, streamId, seq);
        this.unprove(Number(call.conversation), Number(call.n));
      });
    }
    const c = this.db.prepare("SELECT user_id, team_id, tool, session_id, subagent_id FROM main.device_capture_conversations WHERE id = ?").get(call.conversation) as { user_id: string; team_id: string; tool: string; session_id: string; subagent_id: string };
    return { id: Number(call.conversation), key: { userId: c.user_id, teamId: c.team_id, tool: c.tool, sessionId: c.session_id, subagentId: c.subagent_id } };
  }

  /** The numbers in `(after, upTo]` of a stream whose request row is in a conversation, whichever key of rows they have. */
  storedCalls(deviceId: string, streamId: string, after: number, upTo: number): number[] {
    const rows = this.db.prepare("SELECT seq FROM main.device_capture_turn_calls WHERE device_id = ? AND stream_id = ? AND seq > ? AND seq <= ? ORDER BY seq").all(deviceId, streamId, after, upTo) as { seq: number }[];
    return rows.map((r) => Number(r.seq));
  }

  /** True when the request row `seq` stands in this conversation. */
  isCallOf(k: ConversationKey, deviceId: string, streamId: string, seq: number): boolean {
    const c = this.conversationOf(k);
    return !!c && !!this.db.prepare("SELECT 1 FROM main.device_capture_turn_calls WHERE device_id = ? AND stream_id = ? AND seq = ? AND conversation = ?").get(deviceId, streamId, seq, c.id);
  }

  /**
   * Takes a conversation apart, so that the step builds it again from its rows: each request row gets its plain form back, then
   * the pieces and the calls go and the turns of the calls wait again. The conversation and its cursor stay, so no number is used
   * twice. False, and nothing changed, when a request row of it is no longer in Core.
   */
  async takeApart(id: number): Promise<boolean> {
    const calls = this.db.prepare("SELECT device_id, stream_id, seq FROM main.device_capture_turn_calls WHERE conversation = ? ORDER BY device_id, stream_id, seq").all(id) as { device_id: string; stream_id: string; seq: number }[];
    const at = (c: (typeof calls)[number]) => [c.device_id, c.stream_id, c.seq] as const;
    // While the raw rows of a move go, an exchange can have lost its reply and still have its request. So it is after a move
    // that was cut by a new chat, until the text is back.
    if (this.unfinishedMoves().some((m) => m.conversation === id) || this.awaitsText(id)) return false;
    if (!calls.every((c) => this.requestInCore(c.device_id, c.stream_id, c.seq, id))) return false;
    const kept: KeptConversations = new Map();
    for (const c of calls) {
      // A stop between two rows leaves rows that are read all the same.
      if (await this.plainRow(...at(c), kept)) await new Promise<void>((r) => setImmediate(r));
    }
    this.tx(() => {
      // The turn that holds each row now, by the key of the row.
      const wait = this.files().map((f) =>
        this.db.prepare(`INSERT OR IGNORE INTO main.device_capture_conversation_due (device_id, stream_id, turn_id)
          SELECT t.device_id, t.stream_id, t.turn_id FROM ${f}.device_capture_rows r CROSS JOIN main.device_capture_turns t
            ON t.device_id = r.device_id AND t.stream_id = r.stream_id AND t.end_seq >= r.seq AND t.start_seq < r.seq AND t.complete = 1
              AND t.agent_key IS r.agent_key AND (t.agent_key IS NOT NULL OR t.pid IS r.pid)
          WHERE r.device_id = ? AND r.stream_id = ? AND r.seq = ?`),
      );
      for (const c of calls) for (const q of wait) q.run(...at(c));
      this.db.prepare("DELETE FROM main.device_capture_conversation_pieces WHERE conversation = ?").run(id);
      this.db.prepare("DELETE FROM main.device_capture_turn_calls WHERE conversation = ?").run(id);
      this.db.prepare("UPDATE main.device_capture_conversations SET langfuse_cursor = 0 WHERE id = ?").run(id);
      // The text is in Core again: an object of this conversation has no row any more.
      if (this.archiveFiles.includes("main")) this.db.prepare("DELETE FROM main.device_capture_archived WHERE conversation = ?").run(id);
    });
    return true;
  }

  /** Gives a request row that is stored as ranges its plain form back. True when the row had that form. */
  async plainRow(deviceId: string, streamId: string, seq: number, kept: KeptConversations = new Map()): Promise<boolean> {
    // Only a row of the write file is ever stored as ranges.
    const old = this.db.prepare(`SELECT body FROM main.device_capture_rows WHERE ${ROW}`).get(deviceId, streamId, seq) as { body: Uint8Array } | undefined;
    if (!old || !isConversationRow(old.body)) return false;
    const plain = await this.pack(await this.open(this.read("main", old.body, kept)));
    this.tx(() => {
      const pieced = "pieces" in plain ? plain : null;
      this.db.prepare(`UPDATE main.device_capture_rows SET body = ? WHERE ${ROW}`).run(pieced ? pieced.body : (plain as Buffer), deviceId, streamId, seq);
      if (pieced) this.keepPieces(pieced.pieces);
    });
    return true;
  }

  /** The number of the last piece of a conversation, 0 when there is none. */
  conversationCursor(k: ConversationKey): number {
    return Number(this.conversationOf(k)?.current_cursor ?? 0);
  }

  private conversationOf(k: ConversationKey): { id: number; current_cursor: number } | undefined {
    return this.db
      .prepare("SELECT id, current_cursor FROM main.device_capture_conversations WHERE user_id = ? AND team_id = ? AND tool = ? AND session_id = ? AND subagent_id = ?")
      .get(k.userId, k.teamId, k.tool, k.sessionId, k.subagentId) as { id: number; current_cursor: number } | undefined;
  }

  /** The text of a conversation up to the piece `cursor`. */
  async conversationText(k: ConversationKey, cursor: number): Promise<Buffer> {
    const c = this.conversationOf(k);
    if (!c) return Buffer.alloc(0);
    const pieces = this.db.prepare("SELECT text FROM main.device_capture_conversation_pieces WHERE conversation = ? AND n <= ? AND length > 0 ORDER BY n").all(c.id, cursor) as { text: Uint8Array }[];
    const parts: Buffer[] = [];
    // Some at once: a long chat has thousands of pieces, and one wait for each of them takes most of the time.
    for (let at = 0; at < pieces.length; at += UNPACK_ROWS) parts.push(...(await Promise.all(pieces.slice(at, at + UNPACK_ROWS).map((p) => gunzipAsync(p.text)))));
    return Buffer.concat(parts);
  }

  /**
   * Adds one call to its conversation: the piece, the call of the turn and the request row as ranges, all in one transaction.
   * The id of the conversation; false, and nothing stored, when it is no longer at the cursor that the piece was made for.
   */
  addCall(o: ConversationCall): number | false {
    return this.tx(() => {
      const found = this.conversationOf(o.key);
      if (Number(found?.current_cursor ?? 0) !== o.cursor) return false;
      const { userId, teamId, tool, sessionId, subagentId } = o.key;
      const id = found
        ? Number(found.id)
        : Number(
            this.db
              .prepare("INSERT INTO main.device_capture_conversations (user_id, team_id, tool, session_id, subagent_id, started_at, current_cursor, delete_day) VALUES (?, ?, ?, ?, ?, ?, 0, ?)")
              .run(userId, teamId, tool, sessionId, subagentId, o.t, o.deleteDay).lastInsertRowid,
          );
      const n = o.cursor + 1;
      this.db.prepare("INSERT INTO main.device_capture_conversation_pieces (conversation, n, at, length, text, ranges, sha256) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, n, o.at, o.length, o.text, o.ranges, o.sha256);
      this.db.prepare("INSERT INTO main.device_capture_turn_calls (device_id, stream_id, seq, trace_id, conversation, n) VALUES (?, ?, ?, ?, ?, ?)").run(o.deviceId, o.streamId, o.seq, o.traceId, id, n);
      this.db.prepare("UPDATE main.device_capture_conversations SET current_cursor = ?, delete_day = MAX(COALESCE(delete_day, 0), ?) WHERE id = ?").run(n, o.deleteDay, id);
      if (o.form) {
        const at = [o.deviceId, o.streamId, o.seq] as const;
        // A row of the other file is read only and keeps its form.
        const old = this.db.prepare("SELECT body FROM main.device_capture_rows WHERE device_id = ? AND stream_id = ? AND seq = ?").get(...at) as { body: Uint8Array } | undefined;
        if (old) {
          if (isPieced(old.body)) this.dropPieces([old]);
          const body = packConversationRow({ row: o.form.row, head: o.form.head, conversation: id, n }, o.form.requestBytes);
          this.db.prepare("UPDATE main.device_capture_rows SET body = ? WHERE device_id = ? AND stream_id = ? AND seq = ?").run(body, ...at);
        }
      }
      return id;
    });
  }

  // ── removal of a turn ────────────────────────────────────────────────────────────────────────

  l0IdsOfTurn(t: Pick<TurnRecord, "deviceId" | "streamId" | "turnId">): string[] {
    return (this.db.prepare(`SELECT l0_id FROM ${this.fileOfTurn(t)}.device_capture_turn_l0 WHERE device_id = ? AND stream_id = ? AND turn_id = ?`).all(t.deviceId, t.streamId, t.turnId) as { l0_id: string }[]).map((r) => r.l0_id);
  }

  /** The turn, its rows, its items, its L0 links, in one transaction. The L0 rows themselves are the caller's, and go first. */
  deleteTurn(t: TurnRecord): number {
    return this.tx(() => {
      // A reply that came after the turn's end belongs to it (see rowsOfTurn) and goes with it: left behind, a later turn would
      // take it once its request is gone.
      const keyedQ = t.agentKey ? "q.agent_key = ?" : "q.agent_key IS NULL AND q.pid IS ?";
      // Replies are never in pieces, so only the rows of the second delete can name some.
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
      const args = [t.deviceId, t.streamId, t.startSeq, t.endSeq, t.agentKey ? t.agentKey : t.pid, t.startSeq] as const;
      this.dropPieces(this.db.prepare(sql.replace("DELETE FROM device_capture_rows AS r WHERE", "SELECT r.body FROM device_capture_rows AS r WHERE substr(r.body, 1, 1) = x'02' AND")).all(...args) as { body: Uint8Array }[]);
      const removed = Number(late.changes) + Number((this.db.prepare(sql).run(...args) as { changes: number | bigint }).changes);
      this.deleteGit(t);
      this.db.prepare("DELETE FROM device_capture_turn_l0 WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_items WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      // Only the write file can change. With the switch off the loads stay in the read-only sessions file.
      if (this.sessions) this.db.prepare(`DELETE FROM main.device_capture_skill_loads WHERE ${TURN}`).run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_l1_outbox WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      this.db.prepare("DELETE FROM device_capture_blocks WHERE device_id = ? AND stream_id = ? AND turn_id = ?").run(t.deviceId, t.streamId, t.turnId);
      // The conversation stays: later calls stand on its text.
      if (this.conversations) this.db.prepare(`DELETE FROM main.device_capture_conversation_due WHERE ${TURN}`).run(t.deviceId, t.streamId, t.turnId);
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

  // ── the archive of quiet sessions ────────────────────────────────────────────────────────────
  // A conversation is moved when it is proved (cursor above 0) and has no piece at all: a conversation that was taken apart
  // has cursor 0, and one that was built again can have pieces that all begin above its cursor.

  private moved(file: File, conversation: number): boolean {
    if (!this.archiveFiles.includes(file)) return false;
    const sql = `SELECT 1 FROM ${file}.device_capture_conversations c WHERE c.id = ? AND c.langfuse_cursor > 0
        AND NOT EXISTS (SELECT 1 FROM ${file}.device_capture_conversation_pieces WHERE conversation = c.id)`;
    return this.db.prepare(sql).get(conversation) !== undefined;
  }

  /**
   * False when the request row of a call is not stored, or holds only places in a text that left Core: nothing opens such a
   * row. `file` is the file of the conversation.
   */
  private requestInCore(deviceId: string, streamId: string, seq: number, conversation: number, file: File = "main"): boolean {
    for (const f of this.files()) {
      const row = this.db.prepare(`SELECT substr(body, 1, 1) AS mark FROM ${f}.device_capture_rows WHERE ${ROW}`).get(deviceId, streamId, seq) as { mark: Uint8Array } | undefined;
      if (row) return !(isConversationRow(row.mark) && this.moved(file, conversation));
    }
    return false;
  }

  private canSendAgain(conversation: number, n: number): boolean {
    if (this.moved("main", conversation)) return false;
    const call = this.db.prepare("SELECT device_id, stream_id, seq FROM main.device_capture_turn_calls WHERE conversation = ? AND n = ?").get(conversation, n) as { device_id: string; stream_id: string; seq: number } | undefined;
    return !call || this.requestInCore(call.device_id, call.stream_id, Number(call.seq), conversation);
  }

  /**
   * A request stored as ranges of a text that left Core cannot be opened: no reader gets it. That is so while the raw rows of
   * a move go, and after a move that was cut until the text is back.
   */
  private openable(t: Pick<TurnRecord, "deviceId" | "streamId">, listed: ListedRow[]): ListedRow[] {
    if (this.archiveFiles.length === 0) return listed;
    const moved = this.archiveFiles.map((f) => ({
      f,
      query: this.db.prepare(`SELECT c.id FROM ${f}.device_capture_turn_calls t CROSS JOIN ${f}.device_capture_conversations c ON c.id = t.conversation
        WHERE t.device_id = ? AND t.stream_id = ? AND t.seq = ? AND c.langfuse_cursor > 0
          AND NOT EXISTS (SELECT 1 FROM ${f}.device_capture_conversation_pieces WHERE conversation = c.id)`),
    }));
    return listed.filter((r) => moved.every(({ f, query }) => {
      const found = query.get(t.deviceId, t.streamId, r.seq) as { id: number } | undefined;
      return !found || this.requestInCore(t.deviceId, t.streamId, r.seq, Number(found.id), f);
    }));
  }

  /** True when a call of the turn left Core with its text: what is built from the rows of the turn now would lack it. */
  leftCore(t: TurnKey & { sessionId: string }): boolean {
    return this.archiveFiles.some((f) => {
      const calls = this.db.prepare(`SELECT device_id, stream_id, seq, conversation FROM ${f}.device_capture_turn_calls WHERE trace_id = ?`).all(turnTraceId(t)) as { device_id: string; stream_id: string; seq: number; conversation: number }[];
      return calls.some((c) => this.moved(f, Number(c.conversation)) || !this.requestInCore(c.device_id, c.stream_id, Number(c.seq), Number(c.conversation), f));
    });
  }

  /**
   * True when a session has its text in the object store, or a chat waits for a text that left Core and has no row of its
   * object: the chat ended its schedule, and the text is not back yet. Core then needs the store to start. A session that
   * lost its object for its age or by a deletion has a text outside Core too, and needs no store until a chat comes.
   */
  hasArchivedSessions(): boolean {
    return this.archiveFiles.some((f) => this.db.prepare(`SELECT 1 FROM ${f}.device_capture_archived LIMIT 1`).get() !== undefined
      // The day is the one of `awaitsText`: a move leaves none, and a chat that comes afterwards sets one.
      || this.db.prepare(`SELECT 1 FROM ${f}.device_capture_conversations c WHERE c.langfuse_cursor > 0 AND c.delete_day IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ${f}.device_capture_conversation_pieces WHERE conversation = c.id) LIMIT 1`).get() !== undefined);
  }

  conversationPlace(id: number): ConversationPlace {
    if (!this.moved("main", id)) return "core";
    return this.db.prepare("SELECT 1 FROM main.device_capture_archived WHERE conversation = ?").get(id) ? "s3" : "langfuse";
  }

  /**
   * A chat of a session: when its text left Core, the object in the store loses its schedule, the session gets the day
   * `day`, and the conversation is returned so that its text is brought back. Undefined when the text is in Core.
   */
  endSchedule(k: ConversationKey, day: number): number | undefined {
    const found = this.conversationOf(k);
    if (!found || !this.moved("main", Number(found.id))) return undefined;
    const id = Number(found.id);
    this.tx(() => {
      this.db.prepare("DELETE FROM main.device_capture_archived WHERE conversation = ?").run(id);
      // Only the first ask sets it: the day counts from the chat, not from the last try to bring the text back.
      this.db.prepare("UPDATE main.device_capture_conversations SET delete_day = ? WHERE id = ? AND delete_day IS NULL").run(day, id);
    });
    return id;
  }

  /** A move leaves no day; a chat that comes afterwards sets one. */
  private awaitsText(id: number): boolean {
    return this.moved("main", id) && this.db.prepare("SELECT 1 FROM main.device_capture_conversations WHERE id = ? AND delete_day IS NOT NULL").get(id) !== undefined;
  }

  /** A conversation whose text left Core, as its way back needs it. */
  away(id: number): { key: ConversationKey; cursor: number; calls: NumberedCall[] } | undefined {
    if (!this.moved("main", id)) return undefined;
    const c = this.db.prepare("SELECT * FROM main.device_capture_conversations WHERE id = ?").get(id) as Record<string, unknown>;
    const cursor = Number(c.langfuse_cursor);
    return { key: keyOfRow(c), cursor, calls: this.callsOf(id, cursor) };
  }

  /** The calls of a conversation up to `cursor`, in the order of their numbers. */
  private callsOf(conversation: number, cursor: number): NumberedCall[] {
    const rows = this.db.prepare("SELECT n, seq, device_id, stream_id, trace_id FROM main.device_capture_turn_calls WHERE conversation = ? AND n <= ? ORDER BY n").all(conversation, cursor) as Record<string, unknown>[];
    return rows.map((r) => ({ n: Number(r.n), seq: Number(r.seq), deviceId: String(r.device_id), streamId: String(r.stream_id), traceId: String(r.trace_id) }));
  }

  /**
   * The first step of a return that no chat asked for. The row stays, since no chat ended the schedule, and says again that
   * not all is done, since raw rows of the session come into Core. False when the row is gone or has another day.
   */
  beginReturn(conversation: number, day: number): boolean {
    const marked = this.db.prepare("UPDATE main.device_capture_archived SET moved_at = NULL WHERE conversation = ? AND delete_day = ? AND moved_at IS NOT NULL").run(conversation, day);
    return Number(marked.changes) > 0;
  }

  private returnGoesOn(conversation: number, day: number): boolean {
    return this.db.prepare("SELECT 1 FROM main.device_capture_archived WHERE conversation = ? AND delete_day = ? AND moved_at IS NULL").get(conversation, day) !== undefined;
  }

  /** True when each call has its request row, among `rows` or in Core. A session that came back from Langfuse lost some. */
  holdsRequests(conversation: number, calls: NumberedCall[], rows: ArchivedRow[]): boolean {
    const there = new Set(rows.map((r) => JSON.stringify([r.deviceId, r.streamId, r.seq])));
    return calls.every((c) => there.has(JSON.stringify([c.deviceId, c.streamId, c.seq])) || this.requestInCore(c.deviceId, c.streamId, c.seq, conversation));
  }

  /**
   * The raw rows of a way back, as many as one short transaction takes: how many of `rows` are in Core now. Null, and nothing
   * stored, when the conversation is no longer without the text of `cursor`, or when a return to send it again, named by the
   * `day` of its row, is not to go on. A row that is there is not written over.
   */
  putBackRows(id: number, cursor: number, rows: ArchivedRow[], day?: number): number | null {
    return this.tx(() => {
      if (!this.awayAt(id, cursor) || (day !== undefined && !this.returnGoesOn(id, day))) return null;
      const insert = this.db.prepare("INSERT OR IGNORE INTO main.device_capture_rows (device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, digest, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const started = performance.now();
      let done = 0;
      // At least one row, also a large one.
      for (let bytes = 0; done < rows.length && (done === 0 || (bytes < PUT_BACK_STEP_BYTES && performance.now() - started < ROW_STEP_MS)); done++) {
        const r = rows[done]!;
        insert.run(r.deviceId, r.streamId, r.seq, r.userId, r.kind, r.tool, r.ex, r.agentKey, r.pid, r.t, r.digest, r.body);
        bytes += r.body.length;
      }
      return done;
    });
  }

  /**
   * The text of a conversation is back, whole in one transaction: from then on it is not moved. False, and nothing stored,
   * when the conversation is no longer without the text of `cursor`. With `again`, the text comes back to be sent again: in
   * the same transaction it counts as not proved, the day of the conversation is today and the row of its object goes.
   */
  async takeBack(id: number, cursor: number, pieces: ArchivedPiece[], again?: { day: number; today: number }): Promise<boolean> {
    const packed: { piece: ArchivedPiece; text: Buffer; ranges: Buffer }[] = [];
    for (let from = 0; from < pieces.length; from += UNPACK_ROWS) {
      packed.push(...(await Promise.all(pieces.slice(from, from + UNPACK_ROWS).map(async (piece) => ({
        piece,
        // A call that adds nothing to the text has an empty one, which is not a gzip.
        text: piece.text.length > 0 ? await gzipAsync(piece.text) : Buffer.alloc(0),
        ranges: await gzipAsync(piece.ranges),
      })))));
    }
    return this.tx(() => {
      if (!this.awayAt(id, cursor) || (again && !this.returnGoesOn(id, again.day))) return false;
      const piece = this.db.prepare("INSERT INTO main.device_capture_conversation_pieces (conversation, n, at, length, text, ranges, sha256, answer_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const p of packed) piece.run(id, p.piece.n, p.piece.at, p.piece.text.length, p.text, p.ranges, p.piece.sha256, p.piece.answerSha256);
      if (again) {
        this.db.prepare("UPDATE main.device_capture_conversations SET langfuse_cursor = 0, delete_day = ? WHERE id = ?").run(again.today, id);
        this.db.prepare("DELETE FROM main.device_capture_archived WHERE conversation = ?").run(id);
      }
      return true;
    });
  }

  private awayAt(id: number, cursor: number): boolean {
    return this.moved("main", id) && this.db.prepare("SELECT 1 FROM main.device_capture_conversations WHERE id = ? AND langfuse_cursor = ?").get(id, cursor) !== undefined;
  }

  /** True when the sessions file has the table of the archive. */
  get keepsArchive(): boolean {
    return this.archiveFiles.includes("main");
  }

  /** The next conversations after `after` whose text is in Core and that have no row for an object: no object of theirs is needed. */
  sessionsWithText(after: number, limit: number): { id: number; key: ConversationKey }[] {
    const sql = `SELECT c.* FROM main.device_capture_conversations c WHERE c.id > ?
        AND NOT EXISTS (SELECT 1 FROM main.device_capture_archived WHERE conversation = c.id)
        AND (c.langfuse_cursor = 0 OR EXISTS (SELECT 1 FROM main.device_capture_conversation_pieces WHERE conversation = c.id))
      ORDER BY c.id LIMIT ?`;
    return (this.db.prepare(sql).all(after, limit) as Record<string, unknown>[]).map((c) => ({ id: Number(c.id), key: keyOfRow(c) }));
  }

  /**
   * The rows of the objects whose day is before `day`; a deletion that could not be done at once has the day 0. None of a
   * move that is not finished: its object goes after its raw rows.
   */
  objectsDue(day: number): { conversation: number; path: string; hash: string; day: number }[] {
    if (!this.keepsArchive) return [];
    const rows = this.db.prepare("SELECT conversation, path, hash, delete_day FROM main.device_capture_archived WHERE delete_day < ? AND moved_at IS NOT NULL ORDER BY delete_day").all(day) as { conversation: number; path: string; hash: string; delete_day: number }[];
    return rows.map((r) => ({ conversation: Number(r.conversation), path: r.path, hash: r.hash, day: Number(r.delete_day) }));
  }

  hasObjectRow(conversation: number, day: number): boolean {
    return this.db.prepare("SELECT 1 FROM main.device_capture_archived WHERE conversation = ? AND delete_day = ?").get(conversation, day) !== undefined;
  }

  /** Removes the row of an object that is deleted; with `day`, only while the row still has that day. */
  dropObjectRow(conversation: number, day?: number): void {
    this.db.prepare("DELETE FROM main.device_capture_archived WHERE conversation = ? AND (? IS NULL OR delete_day = ?)").run(conversation, day ?? null, day ?? null);
  }

  /**
   * The daily run is to delete the object of a row. A conversation without a row has none to note: a chat took it and
   * brings the session back, or the object went already.
   */
  noteDeletion(conversation: number): void {
    this.db.prepare("UPDATE main.device_capture_archived SET delete_day = 0 WHERE conversation = ?").run(conversation);
  }

  /**
   * The conversations whose text left Core and that have a call in a turn of one of these sessions, of the user and the
   * team when they are given; with each, every turn of its calls. The session ID is the one of the turn mark.
   */
  movedConversationsOfSessions(sessionIds: string[], scope: { userId?: string; teamId?: string }): { id: number; key: ConversationKey; turns: (TurnRecord | null)[] }[] {
    if (!this.keepsArchive) return [];
    const fits = (userId: string, teamId: string) => (scope.userId === undefined || userId === scope.userId) && (scope.teamId === undefined || teamId === scope.teamId);
    // One pass for all the sessions of the request: the turns have no index by session.
    const ofSessions = this.db.prepare(`SELECT * FROM main.device_capture_turns WHERE session_id IN (SELECT value FROM json_each(?))${scope.userId === undefined ? "" : " AND user_id = ?"}`);
    const ofTrace = this.db.prepare("SELECT DISTINCT conversation FROM main.device_capture_turn_calls WHERE trace_id = ?");
    const ids = new Set<number>();
    const asked = JSON.stringify(sessionIds);
    for (const r of ofSessions.all(...(scope.userId === undefined ? [asked] : [asked, scope.userId])) as Record<string, unknown>[]) {
      for (const c of ofTrace.all(turnTraceId(this.turnOf(r))) as { conversation: number }[]) ids.add(Number(c.conversation));
    }
    return [...ids].flatMap((id) => {
      const row = this.db.prepare("SELECT * FROM main.device_capture_conversations WHERE id = ?").get(id) as Record<string, unknown>;
      const key = keyOfRow(row);
      if (!fits(key.userId, key.teamId) || !this.moved("main", id)) return [];
      // One call of each turn finds it.
      const calls = this.db.prepare("SELECT device_id, stream_id, MIN(seq) AS seq, trace_id FROM main.device_capture_turn_calls WHERE conversation = ? GROUP BY trace_id").all(id) as { device_id: string; stream_id: string; seq: number; trace_id: string }[];
      const turns = calls.map((c) => this.turnOfCall(c.device_id, c.stream_id, Number(c.seq), c.trace_id));
      return [{ id, key, turns }];
    });
  }

  /** The conversations whose day has passed and that Langfuse is proved to hold. */
  moveCandidates(today: number): number[] {
    const sql = "SELECT id FROM main.device_capture_conversations WHERE delete_day < ? AND current_cursor = langfuse_cursor AND langfuse_cursor > 0 ORDER BY delete_day";
    return (this.db.prepare(sql).all(today) as { id: number }[]).map((r) => Number(r.id));
  }

  /**
   * The conversation as it may move now: its day passed, proved up to its last call, its text still here, and each turn of
   * its calls done with the step of the conversations and with its timeline, which cannot be built after the move.
   */
  moveCandidate(id: number, today: number): MoveCandidate | undefined {
    const c = this.db.prepare("SELECT * FROM main.device_capture_conversations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    const cursor = Number(c?.langfuse_cursor ?? 0);
    if (!c || c.delete_day === null || Number(c.delete_day) >= today || cursor === 0 || Number(c.current_cursor) !== cursor) return undefined;
    if (!this.db.prepare("SELECT 1 FROM main.device_capture_conversation_pieces WHERE conversation = ? LIMIT 1").get(id)) return undefined;
    const calls = this.callsOf(id, cursor);
    const built = this.db.prepare(`SELECT timeline_done FROM main.device_capture_turns WHERE ${TURN}`);
    const settled = calls.every((call) => {
      const turn = this.turnOfCall(call.deviceId, call.streamId, call.seq, call.traceId);
      // A call whose row is there but whose turn is not found went to a turn that is still to be looked at.
      if (!turn) return !this.requestInCore(call.deviceId, call.streamId, call.seq, id);
      return !this.waitsForStep(turn) && Number((built.get(turn.deviceId, turn.streamId, turn.turnId) as { timeline_done: number }).timeline_done) === 1;
    });
    if (!settled) return undefined;
    return { id, key: keyOfRow(c), day: Number(c.delete_day), cursor, lostProofs: this.lostProofs(id), calls };
  }

  /** The pieces up to `cursor`, their texts and ranges unzipped. */
  async archivedPieces(conversation: number, cursor: number): Promise<ArchivedPiece[]> {
    const rows = this.db.prepare("SELECT n, at, text, ranges, sha256, answer_sha256 FROM main.device_capture_conversation_pieces WHERE conversation = ? AND n <= ? ORDER BY n").all(conversation, cursor) as { n: number; at: number; text: Uint8Array; ranges: Uint8Array; sha256: string; answer_sha256: string | null }[];
    const out: ArchivedPiece[] = [];
    for (let from = 0; from < rows.length; from += UNPACK_ROWS) {
      out.push(...(await Promise.all(rows.slice(from, from + UNPACK_ROWS).map(async (r) => ({
        n: Number(r.n),
        at: Number(r.at),
        // A call that adds nothing to the text has an empty one, which is not a gzip.
        text: r.text.length > 0 ? await gunzipAsync(r.text) : Buffer.alloc(0),
        ranges: (await gunzipAsync(r.ranges)).toString("utf8"),
        sha256: r.sha256,
        answerSha256: r.answer_sha256,
      })))));
    }
    return out;
  }

  /**
   * Langfuse does not hold the conversation as Core does: its proof goes, so that all of it is sent and proved again. False,
   * and nothing changed, when a request of it cannot be sent again.
   */
  giveUpProof(conversation: number, cursor: number): boolean {
    return this.tx(() => {
      const calls = this.db.prepare("SELECT device_id, stream_id, seq FROM main.device_capture_turn_calls WHERE conversation = ?").all(conversation) as { device_id: string; stream_id: string; seq: number }[];
      if (!calls.every((c) => this.requestInCore(c.device_id, c.stream_id, Number(c.seq), conversation))) return false;
      const set = this.db.prepare("UPDATE main.device_capture_conversations SET langfuse_cursor = 0 WHERE id = ? AND current_cursor = ? AND langfuse_cursor = ?").run(conversation, cursor, cursor);
      if (Number(set.changes) > 0) this.loseProof(conversation, 0);
      return true;
    });
  }

  /** The exchange of a row; null when the row is gone or is of none. */
  exchangeOf(deviceId: string, streamId: string, seq: number): string | null {
    for (const f of this.files()) {
      const row = this.db.prepare(`SELECT ex FROM ${f}.device_capture_rows WHERE ${ROW}`).get(deviceId, streamId, seq) as { ex: string | null } | undefined;
      if (row) return row.ex;
    }
    return null;
  }

  /** Every row of one exchange or socket, in order, whichever turn holds it. */
  rowsOfExchange(deviceId: string, streamId: string, ex: string): ListedRow[] {
    const parts = this.files().map((f) => `SELECT '${f}' AS src, seq, length(body) AS bytes, ex, kind FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND ex = ?`);
    const statement = this.db.prepare(`${parts.join(" UNION ALL ")} ORDER BY seq`);
    return this.listed(statement, this.files().flatMap(() => [deviceId, streamId, ex]));
  }

  /** The conversation that the request row is a call of, and whether the row is stored as ranges. */
  callAt(deviceId: string, streamId: string, seq: number): { conversation: number; n: number; ranges: boolean } | undefined {
    const call = this.db.prepare(`SELECT conversation, n FROM main.device_capture_turn_calls WHERE ${ROW}`).get(deviceId, streamId, seq) as { conversation: number; n: number } | undefined;
    if (!call) return undefined;
    const row = this.db.prepare(`SELECT substr(body, 1, 1) AS mark FROM main.device_capture_rows WHERE ${ROW}`).get(deviceId, streamId, seq) as { mark: Uint8Array } | undefined;
    return { conversation: Number(call.conversation), n: Number(call.n), ranges: !!row && isConversationRow(row.mark) };
  }

  /** A row as it goes into the object of a session: a row in pieces whole, since its pieces can be gone when it comes back. */
  async archivedRow(deviceId: string, streamId: string, seq: number, kept: KeptConversations): Promise<ArchivedRow | undefined> {
    const r = this.db.prepare(`SELECT user_id, kind, tool, ex, agent_key, pid, t, digest, body FROM main.device_capture_rows WHERE ${ROW}`).get(deviceId, streamId, seq) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    const stored = r.body as Uint8Array;
    const body = isPieced(stored) ? await packSessionRow(await this.open(this.read("main", stored, kept))) : Buffer.from(stored);
    return {
      deviceId, streamId, seq,
      userId: String(r.user_id), kind: String(r.kind), tool: r.tool as string | null, ex: r.ex as string | null, agentKey: r.agent_key as string | null,
      pid: r.pid === null ? null : Number(r.pid), t: Number(r.t), digest: r.digest as string | null, body,
    };
  }

  /** The number of the last row of a socket, over the files and all agents. */
  socketHead(s: { deviceId: string; streamId: string; ex: string }): number {
    return Math.max(0, ...this.files().map((f) => Number((this.db.prepare(`SELECT MAX(seq) AS m FROM ${f}.device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND ex = ?`).get(s.deviceId, s.streamId, s.ex) as { m: number | null }).m ?? 0)));
  }

  /**
   * The one transaction of a move: the row of the object comes and the text goes. False, and nothing changed, when the
   * conversation, a turn of its calls or a row of an exchange that leaves is not as it was read.
   */
  moveToArchive(o: { read: MoveCandidate; today: number; path: string; proof: string; expiryDay: number; exchanges: ExchangeRows[] }): boolean {
    return this.tx(() => {
      const { id, day, cursor, lostProofs } = o.read;
      const now = this.moveCandidate(id, o.today);
      if (!now || now.day !== day || now.cursor !== cursor || now.lostProofs !== lostProofs) return false;
      const numbers = (rows: ListedRow[]) => rows.map((r) => `${r.src}:${r.seq}`).join();
      if (!o.exchanges.every((e) => numbers(this.rowsOfExchange(e.deviceId, e.streamId, e.rows[0]!.ex!)) === numbers(e.rows))) return false;
      this.db.prepare("INSERT INTO main.device_capture_archived (conversation, path, hash, moved_at, delete_day) VALUES (?, ?, ?, NULL, ?)").run(id, o.path, o.proof, o.expiryDay);
      this.db.prepare("DELETE FROM main.device_capture_conversation_pieces WHERE conversation = ?").run(id);
      this.db.prepare("UPDATE main.device_capture_conversations SET delete_day = NULL WHERE id = ?").run(id);
      return true;
    });
  }

  /** The moves whose raw rows are not all removed, each with the day of its object. */
  unfinishedMoves(): { conversation: number; cursor: number; path: string; day: number }[] {
    if (!this.archiveFiles.includes("main")) return [];
    const sql = "SELECT a.conversation, c.current_cursor, a.path, a.delete_day FROM main.device_capture_archived a JOIN main.device_capture_conversations c ON c.id = a.conversation WHERE a.moved_at IS NULL";
    const rows = this.db.prepare(sql).all() as { conversation: number; current_cursor: number; path: string; delete_day: number }[];
    return rows.map((r) => ({ conversation: Number(r.conversation), cursor: Number(r.current_cursor), path: r.path, day: Number(r.delete_day) }));
  }

  /** The request rows of the calls of a conversation up to `cursor`. */
  requestRows(conversation: number, cursor: number): RowRef[] {
    const rows = this.db.prepare("SELECT device_id, stream_id, seq FROM main.device_capture_turn_calls WHERE conversation = ? AND n <= ? ORDER BY n DESC").all(conversation, cursor) as { device_id: string; stream_id: string; seq: number }[];
    return rows.map((r) => ({ deviceId: r.device_id, streamId: r.stream_id, seq: Number(r.seq) }));
  }

  /**
   * One step of the removal of the raw rows of a move: groups of rows from the first one on, each group whole. The number of
   * groups that went, or null when the move is over, as when a new chat took its row: then no row is removed.
   */
  deleteArchivedRows(conversation: number, groups: RowRef[][]): number | null {
    return this.tx(() => {
      if (!this.db.prepare("SELECT 1 FROM main.device_capture_archived WHERE conversation = ? AND moved_at IS NULL").get(conversation)) return null;
      const started = performance.now();
      const get = this.db.prepare(`SELECT body FROM main.device_capture_rows WHERE ${ROW}`);
      const remove = this.db.prepare(`DELETE FROM main.device_capture_rows WHERE ${ROW}`);
      let done = 0;
      for (; done < groups.length && (done === 0 || performance.now() - started < ROW_STEP_MS); done++) {
        for (const r of groups[done]!) {
          const old = get.get(r.deviceId, r.streamId, r.seq) as { body: Uint8Array } | undefined;
          if (old && isPieced(old.body)) this.dropPieces([old]);
          remove.run(r.deviceId, r.streamId, r.seq);
        }
      }
      return done;
    });
  }

  setMoved(conversation: number, at: number): void {
    this.db.prepare("UPDATE main.device_capture_archived SET moved_at = ? WHERE conversation = ? AND moved_at IS NULL").run(at, conversation);
  }

  /** Marks the timeline of a turn done and writes nothing else, unless a late reply opened the turn again since `t` was read. */
  setTimelineDone(t: TurnRecord): void {
    this.mark(t, (moved) => void this.db.prepare(`UPDATE device_capture_turns SET timeline_done = 1 WHERE ${TURN} AND rev = ?`).run(t.deviceId, t.streamId, t.turnId, t.rev + Number(moved)));
  }

  /** The calls of a conversation up to `n`, for the proof of its record. */
  provedCalls(conversation: number, n: number): { n: number; ranges: Uint8Array; sha256: string; answerSha256: string | null }[] {
    const rows = this.db.prepare("SELECT n, ranges, sha256, answer_sha256 FROM main.device_capture_conversation_pieces WHERE conversation = ? AND n <= ? ORDER BY n").all(conversation, n) as { n: number; ranges: Uint8Array; sha256: string; answer_sha256: string | null }[];
    return rows.map((r) => ({ n: Number(r.n), ranges: r.ranges, sha256: r.sha256, answerSha256: r.answer_sha256 }));
  }
}
