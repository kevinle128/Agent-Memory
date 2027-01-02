/**
 * Device capture: what the recorder of a device kept, stored plain (rows gzip) per session and turn, and the L0 rows made from it.
 *
 * A batch holds queue rows (numbered by the recorder) and turn marks (a turn ended for a key: an agent or a process, up to
 * a queue number). A turn is complete when its mark is here and every row up to its end number is here. Then the exchanges
 * of the turn are read (one builder per provider format) into its timeline, and the timeline gives the L0 rows, which are
 * written under ids that depend on the turn alone, so a second write of the same turn changes nothing.
 */

import { isUtf8 } from "node:buffer";
import { createHash, hash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { MemoryCaptureBuffer, pieceKey, type CaptureBuffer } from "./capture-buffer.js";
import { resolveCaptureBodyLimits } from "../utils/env-config.js";
import { ConversationExport } from "./conversation-export.js";
import { Conversation, memberOf, provenRanges } from "./conversation.js";
import type { LangfuseConnection } from "./langfuse-client.js";
import { bodyPacker, groupByExchange, pause, socketOf, turnSpans, turnTraceId, type LastSocket, type TurnExchange } from "./langfuse-trace.js";
import { asRecord, codexAuxiliary, framesLast, jsonOf, parseJson, pathOf, readHttp, str } from "./parse.js";
import { copiedBytes, unpackRow } from "./row-pack.js";
import { YIELD_BYTES } from "./row-pieces.js";
import { findSkillLoads } from "./skill-loads.js";
import type { ObjectStore } from "./s3-client.js";
import { dayOf, SessionArchive } from "./session-archive.js";
import { buildTimeline, claudeCall, fillPendingFromNextTurn, GENERATE, isCompressedFrame, socketMessages, type TimelineItem } from "./timeline.js";
import type { LangfuseSender } from "./langfuse-export.js";
import type { IdentityResult, TaskClaim } from "./identity.js";
import type { Provisioner } from "./default-agent.js";
import { readScope, viewerScope, type ReadAccessDeps, type ReadScope, type Viewer, type ViewerDeps, type ViewerScope } from "./read-access.js";
import { DEFAULT_TASK_SENTINEL } from "../metadata/types.js";
import { rowMatchesIsolation } from "../core/store/isolation.js";
import type { IsolationFilter, L0QueryRow, MaybePromise } from "../core/store/types.js";
import { CopyPending, DeviceCaptureStore, type TurnKey, type ConversationKey, type KeptConversations, type ListedRow, GitBlobMissing, RowsGone, LANGFUSE_MAX_TRIES, mapGitBlobs, type CaptureRow, type CaptureTurnMark, type GapRecord, type GitBlob, type GitBlobChunk, type GitBlobRef, type GitMark, type LostMark, type PartsRef, type StreamRef, type TurnRecord, type SessionSummary, type TurnPosition } from "./store.js";

export type { CaptureRow, CaptureTurnMark, LostMark, PartsRef } from "./store.js";

const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);

export interface CaptureBatch {
  batch_id: string;
  stream_id: string;
  from_seq: number;
  to_seq: number;
  rows: CaptureRow[];
  turns: CaptureTurnMark[];
  /** Marks the plugin gave up on: their turns are lost, and the history shows where. */
  lost_marks?: LostMark[];
}

/** The reply to one capture message of the device channel. */
export interface CaptureResult {
  type: "capture-result";
  request_id: string;
  status: number;
  code?: string;
  data?: unknown;
}

/** The identity of the connection that sent a capture message: the key goes to the provisioner for the call only. */
export interface CaptureCaller {
  userKey: string;
  serviceId: string;
}

/** The L0 row, in the fields Core's store takes. */
export interface L0Row {
  id: string;
  sessionKey: string;
  sessionId: string;
  teamId: string;
  userId: string;
  agentId: string;
  taskId: string;
  role: "user" | "assistant";
  messageText: string;
  recordedAt: string;
  timestamp: number;
  /** The project of the turn. The three fields are set together and only for a turn that came with git identity. */
  projectKey?: string;
  projectHash?: string;
  projectName?: string;
}

export interface L0Sink {
  upsert(records: L0Row[]): Promise<void>;
  deleteIds(ids: string[]): Promise<void>;
}

/** One part of a value staged for a later batch. */
export interface CapturePart {
  stream_id: string;
  seq: number;
  upload_id: string;
  sha256: string;
  total: number;
  index: number;
  data: string;
}

export class CaptureError extends Error {
  constructor(
    readonly code: "bad_request" | "gap" | "parts_missing" | "too_large" | "invalid_batch" | "conflict",
    message: string,
    readonly through?: number,
    /** What the reply carries for the plugin: the missing part indexes, a restart, or where the content differs. */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface DeviceCaptureDeps {
  store: DeviceCaptureStore;
  sink: L0Sink;
  /** The team and agent of a user's turns: those of the turn's task team, else the session default, else the user's only team. */
  resolveIdentity(userId: string, taskTeamId: string | null): Promise<IdentityResult>;
  /** The task a mark may carry, checked against the session's binding history. Without it no claim counts. */
  checkTask?(claim: TaskClaim): Promise<{ taskId: string | null; teamId: string | null; refused: boolean }>;
  /** Makes the default agents that the turns of an upload need; it gets the uploader's key for the call only. */
  provisioner?: Provisioner;
  /**
   * After the L0 of a turn is written: the pipeline of L1 extraction is told, as for any other L0 write. `rounds` counts only the new ones.
   * `key` names this notice and never changes between tries: the pipeline counts a key once, so a notice sent again after a crash adds nothing.
   */
  afterL0?(info: { sessionId: string; teamId: string; agentId: string; userId: string; rounds: number; key: string }): Promise<void>;
  now(): number;
  log: { info(msg: string): void; warn(msg: string): void };
  /**
   * The teams that have a Langfuse connection now, each with its sender. Each completed turn of such a team goes to its
   * Langfuse as it was received; a turn of another team, or of none, is not sent. Without this nothing is sent. The export
   * of the conversations also reads there, so it needs `connection`.
   */
  langfuseTeams?(): Promise<{ teamId: string; sender: LangfuseSender; connection?: LangfuseConnection }[]>;
  /** Holds the pieces that arrive ahead of a hole. Without it they wait in this process only. */
  buffer?: CaptureBuffer;
  /** The object store of quiet sessions. Given whenever its values are set, also with both settings off, so that what is there can be read. */
  archive?: { objects: ObjectStore; prefix: string; move: boolean; expiry: boolean };
}

/** What a team keeps from pass to pass: until when its Langfuse is not asked, the kind of its next pass, and the turns that go up alone. */
interface LangfuseTeamState {
  blockedUntil: number;
  retryNext: boolean;
  alone: Set<string>;
}

/** What one pass of a team has done so far. */
interface LangfusePass {
  turns: number;
  bytes: number;
  halted: boolean;
  posted: boolean;
}

/** A turn of a batch and the count of the bodies with its spans that Langfuse took. */
interface BatchTurn {
  turn: TurnRecord;
  parts: number;
}

const MAX_ROWS = 5000;
const MAX_MARKS = 500;
const DAY_MS = 86_400_000;
/** A provisioning job that has not started within this time is dropped with its key. */
const JOB_MAX_WAIT_MS = 2 * 60_000;
/** A batch takes turns of a session until its bodies hold this many bytes, and then goes to the end of the turn in hand. */
const LANGFUSE_BATCH_BYTES = 10 * 1024 * 1024;
/** The most bytes of one batch; a turn that would take it over goes on in the next one. */
const LANGFUSE_BATCH_MAX_BYTES = 50 * 1024 * 1024;
/** A pass begins no batch after this many turns or this many bytes (a turn that began goes whole, however large). */
const LANGFUSE_PASS_TURNS = 50;
const LANGFUSE_PASS_BYTES = 32 * 1024 * 1024;
/** After Langfuse could not take a body, no pass asks it again for this long. A turn whose POST broke waits twice as long after each try. */
const LANGFUSE_BACKOFF_MS = 2 * 60_000;
/** The drain asks again this often with no upload: it retries what a block held back and has no part in the rule for holes. */
const DRAIN_TICK_MS = 60_000;
/** A blocked stream is logged when it first blocks and then once per this time. */
const BLOCK_LOG_EVERY_MS = 3_600_000;
/** Streams read per page of heads, and turns of one stream a round runs before the next stream gets its turn. */
const HEAD_PAGE = 200;
const HEAD_SLICE = 20;
/** The read before the notices runs this long, then pauses as long: other work gets the loop and the disk. */
const NOTICE_READ_MS = 15;
/** A search for the next notice that is slower than this is followed by a pause. */
const SLOW_SEARCH_MS = 2;
const SLOW_SEARCH_PAUSE_MS = 5;
/** One answer of history or export stays under this many bytes (the first turn goes whole, however large). */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

/** Where the next page of a session search starts. `as_of` is the time of the first page. */
export interface SearchCursor {
  as_of: number;
  last_at: number;
  user_id: string;
  session_id: string;
}

export interface SessionSearch {
  sessionContains?: string;
  /** A user id or a username. */
  user?: string;
  teamId?: string;
  taskId?: string;
  limit: number;
  after?: SearchCursor;
}

export interface SessionRead {
  sessionId: string;
  /** A user id or a username, when two owners have the session id. */
  user?: string;
  from?: TurnPosition;
  limit: number;
  maxBytes?: number;
}

/** Newest first, by last turn, owner and session id. The key is whole, so two sessions never share a position. */
function newerFirst(a: { last_at: number; user_id: string; session_id: string }, b: { last_at: number; user_id: string; session_id: string }): number {
  const compare = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return b.last_at - a.last_at || compare(b.user_id, a.user_id) || compare(b.session_id, a.session_id);
}

/** The largest row or mark text Core rebuilds from parts: the decoded limit of one capture request. */
const MAX_ROW_BYTES = resolveCaptureBodyLimits().decoded;
/**
 * The largest part the plugin sends, and the most parts one cut can have (at its smallest part size, 16 KiB). The plugin never cuts
 * inside a UTF-8 character, so a part that is not the last can hold up to 3 bytes less.
 */
const PART_MAX_BYTES = 256 * 1024;
const PARTS_MAX = Math.ceil(MAX_ROW_BYTES / (16 * 1024 - 3));
/** The frame of a capture message: version, kind, a 32 character request id, then the gzip of the JSON body. */
const FRAME_VERSION = 1;
const FRAME_HEADER_BYTES = 34;
/** The JSON of one capture message inflates to at most this much; a larger one is refused before it is read. */
const INFLATE_CAP_BYTES = 1024 * 1024;
const REQUEST_ID = /^[\x21-\x7e]{32}$/;
/** After this many pieces behind a hole, the reply names the missing range; at this many, Core processes past it. */
const NOTICE_AT_PIECES = 5;
const FORCE_AT_PIECES = 10;
const GAP_REASONS = new Set(["damaged_line", "not_in_queue", "invalid_row"]);
/** Staged parts that no batch used are dropped after this long. */
const PART_TTL_MS = 86_400_000;
const UPLOAD_ID = /^[A-Za-z0-9-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** A remote URL or a folder path; longer values are not real. */
const MAX_GIT_VALUE = 2048;

/** A blob is cut into chunks of one part each; this only keeps the chunk count a safe integer, a blob has no size limit. */
const BLOB_PARTS_MAX = 10_000_000;
const GIT_SHA = /^[0-9a-f]{40,64}$/;
const MAX_GIT_PATH = 4096;
/** Staged chunks deleted per statement while a blob is cleared or old parts are removed, so no single delete holds the loop for long. */
const CLEAR_STEP = 16;
/** Moved chunks are written in one transaction up to this many, or this many unpacked bytes: one disk flush for the whole group. */
const GROUP_CHUNKS = 64;
const GROUP_BYTES = 4 * 1024 * 1024;
/** At most this many missing chunk indexes are named in one answer. */
const MISSING_LISTED = 1000;
/** One answer of the blob route carries at most this many bytes of the blob (base64 makes it a third larger). */
const BLOB_SLICE_MAX = 4 * 1024 * 1024;

/** Safe integers only: past 2^53 `n + 1 === n`, and the stream cursor walk in the store would never end. */
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function checkRef(p: unknown, maxSize: number, bad: (why: string) => never): PartsRef {
  const r = p as Partial<PartsRef> | null;
  if (!r || typeof r !== "object" || typeof r.upload_id !== "string" || !UPLOAD_ID.test(r.upload_id) || typeof r.sha256 !== "string" || !SHA256.test(r.sha256)) bad("parts");
  if (!isInt(r!.size) || r!.size < 1 || r!.size > maxSize || !isInt(r!.total) || r!.total < 1 || r!.total > PARTS_MAX || r!.total > r!.size) bad("parts");
  return r as PartsRef;
}

function checkGitBlob(b: unknown, bad: (why: string) => never): GitBlob {
  if (typeof b === "string") return b;
  const r = b as Partial<GitBlobRef> | null;
  if (!r || typeof r !== "object" || typeof r.sha256 !== "string" || !SHA256.test(r.sha256)) bad("git blob");
  if (!isInt(r!.size) || r!.size < 1 || !isInt(r!.total) || r!.total < 1 || r!.total > BLOB_PARTS_MAX || r!.total > r!.size) bad("git blob");
  return { sha256: r!.sha256!, size: r!.size!, total: r!.total! };
}

const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** Checks the shape of the git state of a mark; Core never reads inside a patch or a file, so only the structure and the blob references count. */
function checkGit(g: unknown, bad: (why: string) => never): GitMark {
  const m = g as GitMark | null;
  if (!m || typeof m !== "object" || !isText(m.pane, 200) || m.pane.length === 0) bad("git");
  if (m!.tree_hash !== undefined && (typeof m!.tree_hash !== "string" || !SHA256.test(m!.tree_hash))) bad("git tree_hash");
  if (m!.error !== undefined) {
    if (typeof m!.error !== "string" || m!.checkpoint !== undefined || m!.changes !== undefined || m!.manifest !== undefined) bad("git error");
    return m!;
  }
  if (m!.manifest !== undefined) {
    // The content is in the manifest blob; inline copies beside it would be two sources for one state.
    if (m!.checkpoint !== undefined || m!.changes !== undefined || m!.tree_hash === undefined || typeof m!.manifest === "string") bad("git manifest");
    checkGitBlob(m!.manifest, bad);
    return m!;
  }
  if ((m!.checkpoint !== undefined || m!.changes !== undefined) && m!.tree_hash === undefined) bad("git tree_hash");
  const c = m!.checkpoint;
  if (c !== undefined) {
    if (!c || typeof c !== "object" || !isInt(c.taken_at) || !isText(c.top_remote, MAX_GIT_VALUE) || !Array.isArray(c.repos) || !c.submodules || typeof c.submodules !== "object") bad("git checkpoint");
    for (const r of c.repos) {
      if (!r || !isText(r.path, MAX_GIT_PATH) || typeof r.head !== "string" || !GIT_SHA.test(r.head) || (r.anchor !== undefined && (typeof r.anchor !== "string" || !GIT_SHA.test(r.anchor)))) bad("git repo");
      checkGitBlob(r.patch, bad);
    }
    for (const [path, sha] of Object.entries(c.submodules)) if (path.length > MAX_GIT_PATH || typeof sha !== "string" || !GIT_SHA.test(sha)) bad("git submodules");
    // Optional: the submodules that were initialised, each one a submodule of this checkpoint.
    if (c.initialized !== undefined && (!Array.isArray(c.initialized) || c.initialized.some((p) => !isText(p, MAX_GIT_PATH) || p.length === 0 || !Object.hasOwn(c.submodules, p)))) bad("git initialized");
  }
  const ch = m!.changes;
  if (ch !== undefined) {
    if (!ch || typeof ch !== "object" || !Array.isArray(ch.repos)) bad("git changes");
    for (const r of ch.repos) {
      if (!r || !isText(r.path, MAX_GIT_PATH) || !Array.isArray(r.untracked)) bad("git repo changes");
      checkGitBlob(r.diff, bad);
      for (const u of r.untracked) {
        if (!u || !isText(u.path, MAX_GIT_PATH) || !isInt(u.mode) || (u.link !== undefined && !isText(u.link, MAX_GIT_PATH)) || (u.link !== undefined && u.data !== undefined)) bad("git untracked");
        if (u.data !== undefined) checkGitBlob(u.data, bad);
      }
    }
  }
  return m!;
}

/** The content of a manifest blob passes the rules of an inline state; the result is the state as if it had been sent inline. */
function checkManifestContent(content: unknown, pane: string, treeHash: string, bad: (why: string) => never): GitMark {
  if (!content || typeof content !== "object" || Array.isArray(content) || Object.keys(content).some((k) => k !== "checkpoint" && k !== "changes")) bad("git manifest content");
  return checkGit({ pane, tree_hash: treeHash, ...(content as object) }, bad);
}

/** The blobs a batch names, once each, in the order the marks name them. Marks are checked already. */
function gitBlobsOf(marks: CaptureTurnMark[]): GitBlobRef[] {
  const found = new Map<string, GitBlobRef>();
  for (const m of marks) {
    if (m.git) mapGitBlobs(m.git, (b) => (typeof b !== "string" && !found.has(b.sha256) && found.set(b.sha256, b), b));
  }
  return [...found.values()];
}

/** A request of a turn that is a call of a chat. */
interface ChatCall {
  /** The session id that the harness gives. */
  sessionId: string;
  /** Empty for the main agent. */
  subagentId: string;
  /** The request as the tool wrote it: the body of an HTTP message, or one message of a socket. */
  text: Buffer;
  /** Set for a request that holds only the new messages: the answer it goes on from, or null when that is not known. */
  earlier?: Answer | null;
}

/** A stored answer of a socket, and the row of the request that it answers. */
interface Answer {
  request: number;
  items: Buffer[];
}

/** A request of a turn: the row that holds it, and the call of a chat that it is, is not (null) or may be ("unknown"). */
interface TurnRequest {
  row: CaptureRow;
  call: ChatCall | null | "unknown";
}

/**
 * The call of a chat that an HTTP request holds; null when it is none, as for a title; "unknown" when nothing says for certain
 * which conversation it is of, or its body cannot be read. Such a row stays as it is.
 */
async function httpCall(turn: TurnRecord, raw: Buffer): Promise<ChatCall | null | "unknown"> {
  const req = await readHttp(raw);
  if (!req) return "unknown";
  if (turn.tool === "claude") {
    const call = claudeCall(req, turn.injected);
    if (!call || call.main?.internal) return null;
    const sessionId = req.headers["x-claude-code-session-id"];
    return sessionId ? { sessionId, subagentId: call.agent, text: req.body } : "unknown";
  }
  if (!/^POST /.test(req.start)) return null;
  if (turn.tool === "codex") {
    if (pathOf(req) !== "/backend-api/codex/responses") return null;
    const body = jsonOf(req);
    // No stored answer is looked up for a request over HTTP that holds only a part of the chat.
    return body ? codexCall(req.headers, body, req.body, () => null) : "unknown";
  }
  if (!GENERATE.test(pathOf(req))) return null;
  const body = jsonOf(req);
  const sessionId = str(asRecord(body?.labels).cascade_id);
  return body && sessionId && Array.isArray(body.contents) ? { sessionId, subagentId: "", text: req.body } : "unknown";
}

/** As `httpCall`, for one request of Codex; `headers` are those of the request or of the upgrade of its socket. */
function codexCall(headers: Record<string, string>, body: Record<string, unknown>, text: Buffer, answer: (responseId: string) => Answer | null): ChatCall | null | "unknown" {
  if (codexAuxiliary(headers, body)) return null;
  // A child agent carries the session id of its parent, and nothing here names the child.
  if (headers["x-openai-subagent"] || headers["x-codex-parent-thread-id"]) return "unknown";
  const sessionId = headers["session-id"];
  if (!sessionId || !Array.isArray(body.input)) return "unknown";
  const before = str(body.previous_response_id);
  return { sessionId, subagentId: "", text, ...(before ? { earlier: answer(before) } : {}) };
}

/** The day, as YYYYMMDD in Saigon, a week after `t`: from then on the text of a session that stayed quiet may go. */
const deleteDay = (t: number): number => dayOf(t + 7 * DAY_MS);

/** Calls of one pass of the conversation step: added as ranges, kept whole in the conversation, or left as they are. */
interface ConversationCounts {
  added: number;
  whole: number;
  left: number;
}

/** The conversations that the step of one turn holds open, each at the cursor it was stored at. */
type OpenConversations = Map<string, { cursor: number; conversation: Conversation }>;

const checkDigest = (d: unknown, bad: (why: string) => never): void => {
  if (d !== undefined && (typeof d !== "string" || !SHA256.test(d))) bad("digest");
};

function validateRow(r: CaptureRow, b: { from_seq: number; to_seq: number }, bad: (why: string) => never): void {
  if (!r || !isInt(r.seq) || r.seq < 1 || !isInt(r.t) || typeof r.kind !== "string") bad("row");
  if (r.seq < b.from_seq || r.seq > b.to_seq) bad("row outside the range");
  checkDigest(r.d, bad);
  if (r.kind === "gap" && (!isInt(r.gap_to) || r.gap_to < r.seq || r.gap_to > b.to_seq || !GAP_REASONS.has(r.reason ?? ""))) bad("gap marker");
}

/** Like a reference, a packed row has no `t` and `kind` of its own, so an older Core refuses it. */
function validatePack(r: CaptureRow, b: { from_seq: number; to_seq: number }, bad: (why: string) => never): void {
  if (copiedBytes(r.pack!) === null || r.pack!.row.seq !== r.seq || r.d === undefined) bad("packed row");
  if (r.pack!.base !== undefined && r.pack!.base >= r.seq) bad("packed row");
  // The digest covers the row without `d`, and a stored row is never packed or in parts: the inner row carries none of them.
  if (["d", "pack", "parts"].some((k) => Object.hasOwn(r.pack!.row, k))) bad("packed row");
  validateRow({ ...r.pack!.row, d: r.d }, b, bad);
}

/**
 * A `POST /api/event_logging...` request, or, on their exact paths, the usage report and the model list of Codex. Codex asks for
 * the same large list again and again, and Core does not read it. 64 base64 characters hold each of these request lines that far.
 */
const isTelemetry = (r: CaptureRow) => {
  if (r.kind !== "req" || typeof r.raw !== "string") return false;
  const line = Buffer.from(r.raw.slice(0, 64), "base64").toString("latin1");
  return line.startsWith("POST /api/event_logging") || (r.tool === "codex" && /^(POST \/backend-api\/codex\/analytics-events\/events|GET \/backend-api\/codex\/models)[ ?]/.test(line));
};

/** The socket takes a batch whose rows cover `from_seq..to_seq` one after the other, a gap marker standing for the numbers it names. */
function checkOrdered(b: CaptureBatch): void {
  if (b.rows.length === 0) return;
  let next = b.from_seq;
  for (const r of b.rows) {
    if (r?.seq !== next) throw new CaptureError("invalid_batch", "rows are not contiguous");
    next = (r.kind === "gap" ? r.gap_to! : r.seq) + 1;
  }
  if (next !== b.to_seq + 1) throw new CaptureError("invalid_batch", "rows do not reach the end of the range");
}

/** Throws for a bad batch; returns the one reference it holds (a row or a mark text that went up as parts), if any. */
function validate(b: CaptureBatch): { ref: PartsRef; seq: number; row: boolean } | null {
  const bad = (why: string): never => {
    throw new CaptureError("bad_request", why);
  };
  if (!b || typeof b.batch_id !== "string" || b.batch_id.length === 0 || b.batch_id.length > 200) bad("batch_id");
  if (typeof b.stream_id !== "string" || b.stream_id.length === 0 || b.stream_id.length > 100) bad("stream_id");
  if (!isInt(b.from_seq) || !isInt(b.to_seq)) bad("range");
  if (!Array.isArray(b.rows) || b.rows.length > MAX_ROWS) bad("rows");
  if (!Array.isArray(b.turns) || b.turns.length > MAX_MARKS) bad("turns");
  const refs: { ref: PartsRef; seq: number; row: boolean }[] = [];
  for (const r of b.rows) {
    // A reference has a number and its parts only; an older Core refuses it for the missing `t` and `kind`, never storing an empty row.
    if (r && r.parts !== undefined) {
      if (!isInt(r.seq) || r.seq < 1 || r.seq < b.from_seq || r.seq > b.to_seq) bad("row outside the range");
      checkDigest(r.d, bad);
      refs.push({ ref: checkRef(r.parts, MAX_ROW_BYTES, bad), seq: r.seq, row: true });
    } else if (r && r.pack !== undefined) validatePack(r, b, bad);
    else validateRow(r, b, bad);
  }
  for (const m of b.turns) {
    if (!m || typeof m.turn_id !== "string" || m.turn_id.length > 100 || typeof m.session_id !== "string" || m.session_id.length > 200) bad("mark");
    if (!["claude", "codex", "agy"].includes(m.tool) || !isInt(m.end_seq) || !isInt(m.ended_at) || !m.key || (!m.key.agent && !isInt(m.key.pid))) bad("mark");
    if (m.task_id !== undefined && m.task_id !== null && (typeof m.task_id !== "string" || m.task_id.length > 100)) bad("task_id");
    if (m.injected != null && typeof m.injected === "object") {
      if (Object.keys(m.injected).length !== 1) bad("injected");
      refs.push({ ref: checkRef(m.injected.parts, MAX_ROW_BYTES, bad), seq: m.end_seq, row: false });
    } else if (m.injected != null && typeof m.injected !== "string") bad("injected");
    checkDigest(m.d, bad);
    if (m.git !== undefined) checkGit(m.git, bad);
    for (const v of [m.git_remote, m.git_toplevel]) if (v != null && (typeof v !== "string" || v.length > MAX_GIT_VALUE)) bad("git identity");
  }
  if (b.lost_marks !== undefined) {
    if (!Array.isArray(b.lost_marks) || b.lost_marks.length > MAX_MARKS) bad("lost_marks");
    for (const l of b.lost_marks) if (!l || typeof l.turn_id !== "string" || l.turn_id.length > 100 || !isInt(l.end_seq) || !isInt(l.ended_at) || typeof l.reason !== "string" || l.reason.length > 50) bad("lost_marks");
  }
  if (refs.length > 1) bad("one reference per batch");
  return refs[0] ?? null;
}

const gitField = (g: unknown) => (g ? { git: g } : {});

/** The work on one conversation runs alone: adding a call, and reading it for Langfuse. */
const conversationLock = (key: ConversationKey) => `conversation\u0000${JSON.stringify(Object.values(key))}`;

const turnKey = (t: TurnRecord) => `${t.deviceId}\u0000${t.streamId}\u0000${t.turnId}`;

/** One socket of one agent: `listRowsOfExchange` gives the same rows for each turn with this name. */
const socketKey = (t: TurnRecord, ex: string) => JSON.stringify([t.deviceId, t.streamId, t.agentKey || null, t.agentKey ? null : t.pid, ex]);

/** The id of the message at this place of a turn: the same for every write of the turn. */
export const l0Id = (device: string, stream: string, session: string, turn: string, index: number) =>
  `l0-${createHash("sha256").update(`${device}\u0000${stream}\u0000${session}\u0000${turn}\u0000${index}`).digest("hex").slice(0, 40)}`;

export class DeviceCaptureService {
  private timer: NodeJS.Timeout | undefined;
  /** Turns whose L0 is being written now: a second writer (an upload, the retry tick) skips them. */
  private readonly inFlight = new Set<string>();
  private tickTimer: NodeJS.Timeout | undefined;
  /** Set by `stop`: work that runs in steps ends before its next one, as the store is closed after. */
  private stopped = false;
  /** When each blocked stream and step was last logged (memory only: a restart logs the block again once). */
  private readonly blockLogged = new Map<string, number>();
  /** The pass that runs now: a second ask joins it instead of starting another. */
  private langfuseRun: Promise<void> | undefined;
  /**
   * For each team: until when its Langfuse is not asked, whether its next pass begins with a turn that already has a counted
   * try, so new turns cannot keep that one waiting, and the turns that go up alone because a body they shared failed.
   */
  private readonly langfuseState = new Map<string, LangfuseTeamState>();
  /** Set while the chats of the conversations go to Langfuse in their own form. */
  private readonly conversations: ConversationExport | undefined;
  private readonly archive: SessionArchive | undefined;
  /** The drain that runs now, and whether it is asked for again while it runs. */
  private drainRun: Promise<void> | undefined;
  private drainAgain = false;
  /** Sockets already reported as unreadable (device, stream, exchange, reason): each is logged once. */
  private readonly reportedSockets = new Set<string>();
  /** The uploader's key and the turns of its last upload, per user, until the drain has made the user's default agents. Memory only. */
  private readonly jobs = new Map<string, { userKey: string; serviceId: string; turns: TurnRecord[]; at: number }>();
  /** Identity per user and task team for the pass that runs now: one lookup, not one per turn. */
  private identities = new Map<string, Promise<IdentityResult>>();

  /** The tail of each stream's chain of receive work: a batch, a part and the catch-up of one stream never run at the same time. */
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly buffer: CaptureBuffer;

  constructor(private readonly d: DeviceCaptureDeps) {
    this.buffer = d.buffer ?? new MemoryCaptureBuffer();
    if (d.store.exportsConversations && d.langfuseTeams) {
      this.conversations = new ConversationExport({
        store: d.store,
        now: d.now,
        log: d.log,
        locked: (key, fn) => this.locked(conversationLock(key), fn),
        exchanges: (turn, calls, kept, last) => this.exchangesWithCalls(turn, calls, kept, last),
        wake: () => void this.exportPass().catch(() => undefined),
        stopped: () => this.stopped,
      });
    }
    if (d.archive) {
      this.archive = new SessionArchive({
        ...d.archive,
        store: d.store,
        now: d.now,
        log: d.log,
        connection: async (teamId) => (await d.langfuseTeams?.())?.find((t) => t.teamId === teamId)?.connection,
        locked: (key, fn) => this.locked(conversationLock(key), fn),
        wake: () => this.requestDrain(),
        sends: this.conversations !== undefined,
        expiry: d.archive.expiry,
        stopped: () => this.stopped,
      });
    }
  }

  // ── the device channel ───────────────────────────────────────────────────────────────────────

  /**
   * One capture message of the device channel: a 34 byte header (version, kind 1 for a batch or 2 for a part, the request id)
   * and the gzip of the JSON body. Every message gets exactly one reply that carries its request id; a frame whose header cannot
   * be read has no id to answer to, so it is dropped (null).
   */
  async receiveFrame(device: { deviceId: string; userId: string }, frame: Buffer, caller: CaptureCaller): Promise<CaptureResult | null> {
    const kind = frame[1];
    if (frame.length <= FRAME_HEADER_BYTES || frame[0] !== FRAME_VERSION || (kind !== 1 && kind !== 2)) {
      this.d.log.warn(`device-capture: dropped a frame with an unreadable header device=${device.deviceId} bytes=${frame.length}`);
      return null;
    }
    const id = frame.toString("latin1", 2, FRAME_HEADER_BYTES);
    if (!REQUEST_ID.test(id)) {
      this.d.log.warn(`device-capture: dropped a frame with an unreadable request id device=${device.deviceId}`);
      return null;
    }
    const reply = (status: number, code?: string, data?: unknown): CaptureResult => ({ type: "capture-result", request_id: id, status, ...(code ? { code } : {}), ...(data !== undefined ? { data } : {}) });
    const payload = frame.subarray(FRAME_HEADER_BYTES);
    let body: unknown;
    try {
      body = JSON.parse((await gunzipAsync(payload, { maxOutputLength: INFLATE_CAP_BYTES })).toString("utf8"));
    } catch (e) {
      // zlib reports a body over the cap with this code; anything else is bytes that are not gzip of JSON.
      if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return reply(413, "too_large");
      return reply(400, "invalid_batch");
    }
    try {
      if (kind === 1) {
        const out = await this.receiveBatch(device, body as CaptureBatch, payload, caller);
        return reply(out.status, out.status === 202 ? "buffered" : undefined, out.data);
      }
      await this.receivePart(device, body as CapturePart);
      return reply(200, undefined, { ack: true });
    } catch (e) {
      if (e instanceof CaptureError) {
        if (e.code === "parts_missing") return reply(409, "parts_missing", e.data);
        if (e.code === "conflict") return reply(409, "conflict", e.data);
        if (e.code === "too_large") return reply(413, "too_large");
        if (e.code === "invalid_batch") return reply(400, "invalid_batch");
        if (e.code === "gap") return reply(409, "gap", { through: e.through });
        return reply(400, "invalid_param");
      }
      this.d.log.warn(`device-capture: receive failed device=${device.deviceId} err=${(e as Error).name}`);
      return reply(500, "internal_error");
    }
  }

  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }

  /** Copies what hangs on turns that are still in the history file, before the store moves them. One copy of a stream's turns runs at a time. */
  private async moveTurns(turns: TurnKey[]): Promise<void> {
    if (turns.length === 0) return;
    await this.locked(`move\u0000${turns[0]!.deviceId}\u0000${turns[0]!.streamId}`, () => this.d.store.prepareMoves(turns));
  }

  private moveTurn(t: TurnKey): Promise<void> {
    return this.moveTurns([t]);
  }

  /**
   * A write of a receipt. When it met a turn that was not copied, the copy is made before the error goes out, so the next try
   * of the upload stores; without it, the same look ahead would miss the same turn for ever.
   */
  private async preparing<T>(write: () => T): Promise<T> {
    try {
      return write();
    } catch (e) {
      if (e instanceof CopyPending && e.turn) await this.moveTurn(e.turn);
      throw e;
    }
  }

  private receivePart(device: { deviceId: string }, p: CapturePart): Promise<void> {
    const stream = typeof p?.stream_id === "string" ? p.stream_id : "";
    return this.locked(`${device.deviceId}\u0000${stream}`, async () => this.ingestPart(device, p));
  }

  /**
   * A batch over the socket (rules of the receive side): a batch at or below `through + 1` is stored, one ahead of it waits as a
   * piece, and after either the pieces that the stream has reached are applied. Replies with both cursors.
   */
  private async receiveBatch(device: { deviceId: string; userId: string }, batch: CaptureBatch, raw: Buffer, caller: CaptureCaller): Promise<{ status: number; data: Record<string, unknown> }> {
    const named = `device=${device.deviceId} stream=${String(batch?.stream_id).slice(0, 100)} batch=${String(batch?.batch_id).slice(0, 100)}`;
    let ref: ReturnType<typeof validate>;
    try {
      // The rows are laid out first: a number outside the range or out of order is `invalid_batch`, not a bad field.
      if (batch && Array.isArray(batch.rows) && isInt(batch.from_seq) && isInt(batch.to_seq)) checkOrdered(batch);
      ref = validate(batch);
    } catch (e) {
      if (e instanceof CaptureError) this.d.log.warn(`device-capture: refused ${named} reason=${e.message}`);
      throw e;
    }
    const dev = device.deviceId;
    const st = batch.stream_id;
    return this.locked(`${dev}\u0000${st}`, async () => {
      const { store, log } = this.d;
      await store.takeOver(dev, st, device.userId);
      const duplicate = store.batchSeen(dev, batch.batch_id);
      const ahead = batch.rows.length > 0 && batch.from_seq > (store.throughSeq(dev, st) ?? 0) + 1;
      if (ahead) {
        // The parts of a row are checked now, so a missing part is asked for before the batch waits.
        if (ref) await this.rebuild(dev, st, ref, named);
        await this.stagedGitBlobs(dev, st, batch.turns, named);
        const key = pieceKey(dev, st, batch.batch_id);
        const kept = await this.buffer.put(key, raw);
        const added = store.addPiece({ deviceId: dev, streamId: st, pieceId: batch.batch_id, startSeq: batch.from_seq, endSeq: batch.to_seq, payload: kept, now: this.d.now() });
        if (added) log.info(`device-capture: buffered batch ${named} range=${batch.from_seq}-${batch.to_seq} payload=${kept ? 1 : 0}`);
      } else {
        await this.commit(device, batch, ref, named, { ordered: true, caller });
        // A piece that waited under this id (sent again, and reached now) is stored by the batch itself.
        if (store.pieceState(dev, st).count > 0) {
          store.deletePiece(dev, st, batch.batch_id);
          await this.buffer.del(pieceKey(dev, st, batch.batch_id));
        }
      }
      await this.catchUp(device, st, caller);
      // 202 only while the batch still waits: the 10th piece behind a hole is applied before its reply.
      const waiting = ahead && store.hasPiece(dev, st, batch.batch_id);
      return { status: waiting ? 202 : 200, data: { ack: true, batch_id: batch.batch_id, duplicate, ...this.cursorsOf(dev, st) } };
    });
  }

  /** Both cursors, the pending gaps, what waits in the buffer, the ranges to send again, and, from the 5th piece behind a hole, the range that is missing. */
  private cursorsOf(dev: string, st: string) {
    const { store } = this.d;
    const c = store.cursors(dev, st);
    const pieces = store.pieceState(dev, st);
    const hole = store.hole(dev, st);
    return {
      stored_through: c.stored,
      through: c.through,
      gaps: store.pendingGaps(dev, st),
      buffered: pieces.count,
      resend: pieces.resend,
      // The plugin packs rows only for a Core that says so.
      packs: true,
      ...(hole && hole.pieces >= NOTICE_AT_PIECES ? { missing: [{ from: hole.from, to: hole.to }] } : {}),
    };
  }

  /**
   * Applies the pieces the stream has reached, in order, and processes past a hole once FORCE_AT_PIECES pieces wait behind it.
   * It repeats until a pass makes no progress. A piece whose payload is gone stops it: the piece stays indexed and is asked for again.
   * Runs inside the stream's lock, in the receive listener, with no timer.
   */
  private async catchUp(device: { deviceId: string; userId: string }, st: string, caller: CaptureCaller): Promise<void> {
    const { store, log } = this.d;
    const dev = device.deviceId;
    for (;;) {
      const piece = store.nextReadyPiece(dev, st);
      if (piece) {
        if (!piece.payload) {
          // Rows another batch has stored already leave nothing to ask for.
          if (piece.endSeq > store.cursors(dev, st).through) break;
          store.deletePiece(dev, st, piece.pieceId);
          continue;
        }
        if (!(await this.applyPiece(device, st, piece.pieceId, caller))) break;
        continue;
      }
      const hole = store.hole(dev, st);
      if (!hole || hole.pieces < FORCE_AT_PIECES) break;
      await this.moveTurns(store.movesOfHole(dev, st, hole.to));
      const forced = await this.preparing(() => store.forceHole({ deviceId: dev, userId: device.userId, streamId: st, now: this.d.now() }));
      for (const e of store.takeEvents()) log.info(e);
      if (!forced) break;
      log.warn(`device-capture: processed past a hole device=${dev} stream=${st} range=${forced.from}-${forced.to} pieces=${hole.pieces}`);
      this.queueJobs(device, caller, forced.completed);
      this.requestDrain();
    }
  }

  /** Reads one waiting batch back from the buffer and stores it. False when it could not be applied now: it waits for a resend. */
  private async applyPiece(device: { deviceId: string; userId: string }, st: string, pieceId: string, caller: CaptureCaller): Promise<boolean> {
    const { store, log } = this.d;
    const dev = device.deviceId;
    const key = pieceKey(dev, st, pieceId);
    const named = `device=${dev} stream=${st} batch=${pieceId.slice(0, 100)}`;
    const raw = await this.buffer.get(key);
    if (!raw) {
      store.setPayload(dev, st, pieceId, false);
      log.warn(`device-capture: buffered batch is gone ${named}; the device sends it again`);
      return false;
    }
    try {
      const batch = JSON.parse((await gunzipAsync(raw, { maxOutputLength: INFLATE_CAP_BYTES })).toString("utf8")) as CaptureBatch;
      await this.commit(device, batch, validate(batch), named, { ordered: true, caller });
    } catch (e) {
      // Content that differs from what is stored stays out; its gap item says so. Anything else is tried again from a resend.
      if (e instanceof CaptureError && e.code === "conflict") {
        // Its range becomes a pending gap, so the loss shows and the pieces behind it are not held for rows that will never match.
        await this.moveTurns(store.movesOfSkip(dev, st, pieceId));
        const skipped = await this.preparing(() => store.skipPiece({ deviceId: dev, streamId: st, pieceId, reason: "conflict", now: this.d.now() }));
        await this.buffer.del(key);
        for (const ev of store.takeEvents()) log.info(ev);
        if (skipped) {
          log.warn(`device-capture: a waiting batch differs from the stored rows ${named} range=${skipped.from}-${skipped.to}`);
          this.queueJobs(device, caller, skipped.completed);
          this.requestDrain();
        }
        return true;
      }
      store.setPayload(dev, st, pieceId, false);
      log.warn(`device-capture: buffered batch could not be stored ${named} err=${e instanceof CaptureError ? e.code : (e as Error).name}`);
      return false;
    }
    store.deletePiece(dev, st, pieceId);
    await this.buffer.del(key);
    return true;
  }

  /**
   * Stores one batch and answers, without the buffer of the socket path: a batch ahead of the stream is refused with `gap`. Its L0
   * and Langfuse work runs afterwards in the drain. Throws CaptureError for a bad batch or a gap.
   */
  ingest(device: { deviceId: string; userId: string }, batch: CaptureBatch, caller?: { userKey: string; serviceId: string }): Promise<{ duplicate: boolean; stored: number; turnsCompleted: number; through: number }> {
    // The same lock as the socket: this write never runs between the steps of one over the channel.
    return this.locked(`${device.deviceId}\u0000${String(batch?.stream_id)}`, () => this.ingestLocked(device, batch, caller));
  }

  private async ingestLocked(device: { deviceId: string; userId: string }, batch: CaptureBatch, caller?: { userKey: string; serviceId: string }): Promise<{ duplicate: boolean; stored: number; turnsCompleted: number; through: number }> {
    const id = device.deviceId;
    const named = `device=${id} stream=${String(batch?.stream_id).slice(0, 100)} batch=${String(batch?.batch_id).slice(0, 100)}`;
    let ref: ReturnType<typeof validate>;
    try {
      ref = validate(batch);
    } catch (e) {
      if (e instanceof CaptureError) this.d.log.warn(`device-capture: refused ${named} reason=${e.message}`);
      throw e;
    }
    const early = this.checkNew(id, batch, named);
    if (early) return early;
    await this.d.store.takeOver(id, batch.stream_id, device.userId);
    // The same batch can arrive twice while this one compresses (a retry after a timeout): look again before the write.
    return this.commit(device, batch, ref, named, { ordered: false, caller, recheck: () => this.checkNew(id, batch, named) });
  }

  /**
   * Packs, rebuilds and writes one batch in a single store transaction. `ordered` is the socket path: the caller has put the batch
   * at or below `through + 1`, and a digest that differs from the stored row is a conflict.
   */
  private async commit(
    device: { deviceId: string; userId: string },
    batch: CaptureBatch,
    ref: ReturnType<typeof validate>,
    named: string,
    o: { ordered: boolean; caller?: CaptureCaller; recheck?: () => { duplicate: true; stored: 0; turnsCompleted: 0; through: number } | null },
  ): Promise<{ duplicate: boolean; stored: number; turnsCompleted: number; through: number }> {
    const { store, log } = this.d;
    const id = device.deviceId;
    const started = performance.now();
    // Compressed before the transaction opens, so the write lock is not held while zlib runs. A reference has no body yet.
    let rows = batch.rows;
    let marks = batch.turns;
    // A rebuilt row, under the digest of its reference, and as it came up.
    let cut: { full: CaptureRow; row: CaptureRow } | undefined;
    if (ref) {
      // One value is rebuilt per batch, so memory holds at most that value plus a small request.
      const text = await this.rebuild(id, batch.stream_id, ref, named);
      if (ref.row) {
        const [row] = await this.unpack(id, batch.stream_id, [this.parseRebuilt(text, ref.seq, batch, named)], named) as [CaptureRow];
        const at = rows.findIndex((r) => r.parts);
        const full = { ...row, d: rows[at]!.d ?? row.d };
        cut = { full, row };
        rows = rows.map((r, i) => (i === at ? full : r));
      } else {
        marks = marks.map((m) => (m.injected && typeof m.injected === "object" ? { ...m, injected: text } : m));
      }
    }
    rows = this.dropTelemetry(id, batch.stream_id, await this.unpack(id, batch.stream_id, rows, named));
    // A few rows at a time: each compression holds its own memory until it ends, and thousands at once stall the process.
    const PACK_GROUP = 64;
    const bodies: Awaited<ReturnType<typeof store.pack>>[] = [];
    for (let i = 0; i < rows.length; i += PACK_GROUP) {
      const group = rows.slice(i, i + PACK_GROUP);
      bodies.push(...(await Promise.all(group.map((r) => (r.kind === "gap" ? Buffer.alloc(0) : store.pack(r === cut?.full ? cut.row : r))))));
    }
    // Of a rebuilt row only the columns the store reads stay: the body string is dropped with the rest.
    rows = rows.map((r) => (r === cut?.full ? { seq: r.seq, t: r.t, kind: r.kind, tool: r.tool, ex: r.ex, agent: r.agent, pid: r.pid, d: r.d } : r));
    cut = undefined;
    const late = o.recheck?.();
    if (late) return late;
    // A blob is moved into the blob store in small steps before the batch is written, so the write holds the file for a moment only.
    // One that the store lost in between (removed with the last turn that named it) is staged and moved again, once.
    let gitBlobs: GitBlobRef[] = [];
    let manifestBlobs = new Map<string, string[]>();
    let result: ReturnType<typeof store.insertBatch> | undefined;
    for (let attempt = 0; !result; attempt++) {
      ({ blobs: gitBlobs, inner: manifestBlobs } = await this.stagedGitBlobs(id, batch.stream_id, marks, named));
      await this.moveGitBlobs(id, batch.stream_id, gitBlobs, named);
      await this.moveTurns(store.movesOfBatch({ deviceId: id, streamId: batch.stream_id, fromSeq: batch.from_seq, toSeq: batch.to_seq, rows, marks, lostMarks: batch.lost_marks, ordered: o.ordered }));
      try {
        result = await this.preparing(() => store.insertBatch({ deviceId: id, userId: device.userId, streamId: batch.stream_id, batchId: batch.batch_id, fromSeq: batch.from_seq, toSeq: batch.to_seq, rows, bodies, marks, lostMarks: batch.lost_marks, now: this.d.now(), usedUploads: ref ? [{ seq: ref.seq, uploadId: ref.ref.upload_id }] : [], gitBlobs, manifestBlobs, ordered: o.ordered }));
      } catch (e) {
        if (!(e instanceof GitBlobMissing) || attempt > 0) throw e;
      }
    }
    for (const e of store.takeEvents()) log.info(e);
    if (result.conflict) {
      // The conflict is a gap item now: the turns that show it are built again.
      this.requestDrain();
      log.warn(`device-capture: conflict ${named} ${result.conflict.turnId ? `turn=${result.conflict.turnId}` : `seq=${result.conflict.seq}`}`);
      throw new CaptureError("conflict", "the stored content differs", undefined, { seq: result.conflict.seq, ...(result.conflict.turnId ? { turn_id: result.conflict.turnId } : {}) });
    }
    if (result.clash) log.warn(`device-capture: digest differs from the stored content ${named}; the stored content is kept`);
    if (result.lateMarks > 0) log.warn(`device-capture: late mark ${named} marks=${result.lateMarks}`);
    if (result.missing > 0 && !o.ordered) log.warn(`device-capture: hole device=${id} stream=${batch.stream_id} range=${batch.from_seq}-${batch.to_seq} missing=${result.missing}`);
    log.info(`device-capture: stored batch device=${id} stream=${batch.stream_id} via=socket range=${batch.from_seq}-${batch.to_seq} rows=${rows.length} marks=${marks.length}${ref ? " parts=1" : ""} through=${result.through} completed=${result.completedCount} ms=${Math.round(performance.now() - started)}`);
    // The turns this batch completed are already stored complete; the drain writes their L0 after the reply.
    this.queueJobs(device, o.caller, result.completed);
    // Every accepted upload also retries the turns that waited (no identity yet, a busy store).
    this.requestDrain();
    return { duplicate: false, stored: result.stored, turnsCompleted: result.completedCount, through: result.through };
  }

  /**
   * The rows with every packed one rebuilt. A pack whose base is gone (its turn was deleted), or that does not give the row of its
   * digest, refuses the batch: the plugin then sends it with whole rows.
   */
  private async unpack(id: string, stream: string, rows: CaptureRow[], named: string): Promise<CaptureRow[]> {
    const wanted = new Set(rows.flatMap((r) => r.pack?.base ?? []));
    const bases = new Map<number, Buffer>();
    const out: CaptureRow[] = [];
    // A small message can name many copies of a large row: together they stay below the largest row Core takes.
    let room = MAX_ROW_BYTES;
    for (const r of rows) {
      if (!r.pack) {
        if (wanted.has(r.seq) && r.raw !== undefined) bases.set(r.seq, Buffer.from(r.raw, "base64"));
        out.push(r);
        continue;
      }
      const from = r.pack.base;
      if (from !== undefined && !bases.has(from)) {
        const stored = await this.d.store.rawOf(id, stream, from);
        if (stored) bases.set(from, stored);
      }
      const whole = await unpackRow(r.pack, r.d!, from === undefined ? undefined : bases.get(from), room);
      if (!whole) return this.refuse("bad_request", named, `packed row ${r.seq} cannot be rebuilt from row ${from ?? "none"}`);
      room -= whole.raw.length;
      if (wanted.has(r.seq)) bases.set(r.seq, whole.raw);
      out.push(whole.row);
    }
    return out;
  }

  /**
   * The telemetry of a coding tool is not kept: the request and its reply become rows of kind `dropped`, which hold their numbers
   * and digests only. A reply can come in a later batch than its request. The recorder can give two exchanges one id, so a reply
   * is dropped only when no request of its id is kept, in this batch or in a file.
   */
  private dropTelemetry(id: string, stream: string, rows: CaptureRow[]): CaptureRow[] {
    const requests = new Set(rows.filter(isTelemetry));
    const exchanges = new Set([...requests].map((r) => r.ex));
    const kept = new Set(rows.filter((r) => r.kind === "req" && !requests.has(r)).map((r) => r.ex));
    const { store } = this.d;
    return rows.map((r) => {
      const reply = r.kind === "res" && !!r.ex && (exchanges.has(r.ex) || store.isDroppedExchange(id, stream, r.ex)) && !kept.has(r.ex) && store.requestSeq(id, stream, r.ex) === null;
      return reply || requests.has(r) ? { seq: r.seq, t: r.t, kind: "dropped", ex: r.ex, tool: r.tool, host: r.host, agent: r.agent, pid: r.pid, d: r.d, reason: "telemetry" } : r;
    });
  }

  private queueJobs(device: { userId: string }, caller: CaptureCaller | undefined, completed: TurnRecord[]): void {
    if (!caller || !this.d.provisioner || completed.length === 0) return;
    const waiting = this.jobs.get(device.userId);
    this.jobs.set(device.userId, { ...caller, turns: [...(waiting?.turns ?? []), ...completed], at: this.d.now() });
  }

  private refuse(code: CaptureError["code"], named: string, why: string, data?: Record<string, unknown>): never {
    this.d.log.warn(`device-capture: refused ${named} reason=${code}: ${why}`);
    throw new CaptureError(code, why, undefined, data);
  }

  /**
   * The text of a staged cut, joined and checked. Nothing is read from the bodies until SQL says the parts are all there and add up
   * to the size the reference states, so a reference that understates its size cannot make Core read more than it admits.
   * The hash yields between large groups so a large upload does not hold Core's event loop in one step.
   * A cut that lacks parts answers with their indexes; a cut that cannot be right answers with a restart.
   */
  private async rebuild(id: string, stream: string, { ref, seq }: { ref: PartsRef; seq: number }, named: string): Promise<string> {
    const { store } = this.d;
    const restart = { restart: true };
    const s = store.partStats(id, stream, seq, ref.upload_id, ref.sha256, ref.total);
    // Parts of an earlier cut under this id (another hash or total) would block the resend forever, since a put part is kept: drop them.
    if (s.bad > 0) {
      store.deleteUpload(id, stream, seq, ref.upload_id);
      this.refuse("parts_missing", named, "the staged parts do not match the reference", restart);
    }
    // Every part left has this total and an index below it, so the cut is whole when the count is. Parts may still be on their way: nothing is deleted.
    if (s.n !== ref.total) {
      const have = new Set(store.partIndexes(id, stream, seq, ref.upload_id));
      const missing: number[] = [];
      for (let i = 0; i < ref.total; i++) if (!have.has(i)) missing.push(i);
      this.refuse("parts_missing", named, `${s.n} of ${ref.total} parts are staged`, { missing });
    }
    if (s.bytes !== ref.size) {
      store.deleteUpload(id, stream, seq, ref.upload_id);
      this.refuse("parts_missing", named, "the staged parts do not match the reference", restart);
    }
    const parts = store.partsOf(id, stream, seq, ref.upload_id);
    const hash = createHash("sha256");
    let bytes = 0;
    let nextYield = YIELD_BYTES;
    for (const part of parts) {
      hash.update(part);
      bytes += Buffer.byteLength(part);
      if (bytes >= nextYield) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        while (nextYield <= bytes) nextYield += YIELD_BYTES;
      }
    }
    if (hash.digest("hex") !== ref.sha256) {
      store.deleteUpload(id, stream, seq, ref.upload_id);
      this.refuse("parts_missing", named, "the staged parts do not match the hash", restart);
    }
    const text = parts.join("");
    await new Promise<void>((resolve) => setImmediate(resolve));
    return text;
  }

  /**
   * The blobs the marks of a batch name, those inside a manifest too. A blob stored already needs no chunks; every other one must be
   * fully staged, or the answer names the missing chunk indexes (or asks for a restart when staged chunks belong to another cut).
   * The manifests come first, because the blobs they name are known only after a manifest is read. `inner` holds, per turn, the blobs
   * its manifest names, to link to the turn.
   */
  private async stagedGitBlobs(id: string, stream: string, marks: CaptureTurnMark[], named: string): Promise<{ blobs: GitBlobRef[]; inner: Map<string, string[]> }> {
    const manifests = gitBlobsOf(marks.filter((m) => m.git?.manifest).map((m) => ({ ...m, git: { pane: m.git!.pane, manifest: m.git!.manifest } })));
    await this.requireStaged(id, stream, manifests, named);
    const blobs = new Map(gitBlobsOf(marks).map((b) => [b.sha256, b]));
    const inner = new Map<string, string[]>();
    const read = new Map<string, GitMark>();
    for (const m of marks) {
      const ref = m.git?.manifest;
      if (!ref) continue;
      let content = read.get(ref.sha256);
      if (!content) {
        content = await this.readManifest(id, stream, ref, m.git!, named);
        read.set(ref.sha256, content);
      }
      const names = gitBlobsOf([{ ...m, git: content }]);
      for (const b of names) blobs.set(b.sha256, b);
      inner.set(m.turn_id, names.map((b) => b.sha256));
    }
    const all = [...blobs.values()];
    await this.requireStaged(id, stream, all, named);
    return { blobs: all, inner };
  }

  private async requireStaged(id: string, stream: string, blobs: GitBlobRef[], named: string): Promise<void> {
    const { store } = this.d;
    const report: { sha256: string; missing?: number[]; restart?: true }[] = [];
    for (const b of blobs) {
      // A batch can name thousands of blobs: other work runs between two of them. The lock of the stream holds its parts and batches back.
      await new Promise<void>((r) => setImmediate(r));
      if (store.hasGitBlob(b.sha256)) continue;
      const s = store.gitBlobStaged(id, stream, b, MISSING_LISTED);
      if (s.bad > 0) {
        await this.clearStagedBlob(id, stream, b.sha256);
        report.push({ sha256: b.sha256, restart: true });
      } else if (s.missing.length > 0) report.push({ sha256: b.sha256, missing: s.missing });
    }
    if (report.length > 0) this.refuse("parts_missing", named, `${report.length} git blobs are not fully staged`, { blobs: report });
  }

  /**
   * Reads a manifest, from the blob store when it is stored, else from its staged chunks (checking the hash and size of the whole),
   * and checks its content like an inline state. The manifest is the one blob held whole in memory; it is read chunk by chunk with the
   * loop given back between chunks, so only the parse itself runs in one step.
   */
  private async readManifest(id: string, stream: string, ref: GitBlobRef, mark: GitMark, named: string): Promise<GitMark> {
    const { store } = this.d;
    const pieces: Buffer[] = [];
    if (store.hasGitBlob(ref.sha256)) {
      for (let off = 0; off < ref.size; ) {
        const slice = store.gitBlobSlice(ref.sha256, off, BLOB_SLICE_MAX);
        if (!slice || slice.data.length === 0) break;
        pieces.push(slice.data);
        off += slice.data.length;
        await new Promise<void>((r) => setImmediate(r));
      }
    } else {
      const chunk = store.gitBlobReader(id, stream, ref.sha256);
      for (let idx = 0; idx < ref.total; idx++) {
        const part = chunk(idx);
        // A chunk that is gone leaves the manifest short, which the check below refuses.
        if (part === undefined) break;
        pieces.push(Buffer.from(part, "base64"));
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    const raw = Buffer.concat(pieces);
    if (raw.length !== ref.size || createHash("sha256").update(raw).digest("hex") !== ref.sha256) {
      await this.clearStagedBlob(id, stream, ref.sha256);
      return this.refuse("parts_missing", named, "the staged git manifest does not match its reference", { blobs: [{ sha256: ref.sha256, restart: true }] });
    }
    try {
      return checkManifestContent(JSON.parse(raw.toString("utf8")), mark.pane, mark.tree_hash!, (why) => {
        throw new CaptureError("bad_request", why);
      });
    } catch (e) {
      // A manifest that is not valid stays refused whatever is sent again; its chunks are not kept.
      await this.clearStagedBlob(id, stream, ref.sha256);
      return this.refuse("bad_request", named, e instanceof CaptureError ? e.message : "git manifest content");
    }
  }

  /** Deletes the staged chunks of a blob a few at a time, letting other work run in between: a blob has no size limit. */
  private async clearStagedBlob(id: string, stream: string, sha256: string): Promise<void> {
    while (this.d.store.deleteGitBlobUploadStep(id, stream, sha256, CLEAR_STEP) > 0) await new Promise<void>((r) => setImmediate(r));
  }

  /** Blobs being moved now, by hash: a second batch that names the same blob waits for the first instead of writing the same chunks. It never rejects. */
  private readonly blobMoves = new Map<string, Promise<void>>();

  /**
   * Moves blobs from their staged chunks into the blob store. Each chunk is read, hashed and compressed off the event loop, with the
   * loop given back after it; the chunks are written in groups, so memory holds one group and the disk is flushed once for many files.
   * A blob counts as stored only when every chunk is in and the hash and size of the whole match; otherwise its chunks go, and the
   * device is asked to send it again. A chunk written again after a crash replaces the earlier one.
   */
  private async moveGitBlobs(id: string, stream: string, blobs: GitBlobRef[], named: string): Promise<void> {
    const { store } = this.d;
    let chunks: GitBlobChunk[] = [];
    let done: GitBlobRef[] = [];
    let bytes = 0;
    // Blobs of this batch that count as being moved: each one until its last group is written, or the batch fails.
    const held = new Map<string, () => void>();
    const release = (sha256: string) => {
      this.blobMoves.delete(sha256);
      held.get(sha256)?.();
      held.delete(sha256);
    };
    const full = () => chunks.length >= GROUP_CHUNKS || bytes >= GROUP_BYTES;
    const write = async () => {
      if (chunks.length === 0 && done.length === 0) return;
      const written = done;
      const left = store.putGitBlobGroup(id, stream, chunks, written, CLEAR_STEP);
      [chunks, done, bytes] = [[], [], 0];
      for (const b of written) release(b.sha256);
      for (const sha256 of left) await this.clearStagedBlob(id, stream, sha256);
      await new Promise<void>((r) => setImmediate(r));
    };
    try {
      for (const b of blobs) {
        for (let running = this.blobMoves.get(b.sha256); running; running = this.blobMoves.get(b.sha256)) {
          // Written before the wait: two batches that each hold a blob the other one waits for would never end.
          await write();
          await running;
        }
        if (store.hasGitBlob(b.sha256)) {
          // Chunks a crash left staged after the blob was stored are not needed.
          await this.clearStagedBlob(id, stream, b.sha256);
          continue;
        }
        this.blobMoves.set(b.sha256, new Promise<void>((r) => held.set(b.sha256, r)));
        const hash = createHash("sha256");
        let off = 0;
        let ok = true;
        const chunk = store.gitBlobReader(id, stream, b.sha256);
        for (let idx = 0; idx < b.total; idx++) {
          const part = chunk(idx);
          const data = part === undefined ? undefined : Buffer.from(part, "base64");
          if (!data || data.length === 0) {
            ok = false;
            break;
          }
          hash.update(data);
          chunks.push({ sha256: b.sha256, idx, off, len: data.length, gz: await gzipAsync(data) });
          off += data.length;
          bytes += data.length;
          await new Promise<void>((r) => setImmediate(r));
          // The group of the last chunk is written after the whole was checked, so that it can mark the blob stored.
          if (idx < b.total - 1 && full()) await write();
        }
        if (ok && off === b.size && hash.digest("hex") === b.sha256) {
          done.push(b);
          if (full()) await write();
          continue;
        }
        // The blobs before the wrong one are right and are kept; nothing of the wrong one is.
        chunks = chunks.filter((c) => c.sha256 !== b.sha256);
        await write();
        store.dropGitBlobChunks(b.sha256);
        await this.clearStagedBlob(id, stream, b.sha256);
        this.refuse("parts_missing", named, "the staged git blob does not match its reference", { blobs: [{ sha256: b.sha256, restart: true }] });
      }
      await write();
    } finally {
      for (const sha256 of held.keys()) release(sha256);
    }
  }

  /** The row a reference stands for. It passes the same checks as an inline row, and keeps the number the reference gave. */
  private parseRebuilt(text: string, seq: number, batch: CaptureBatch, named: string): CaptureRow {
    let row: CaptureRow;
    try {
      row = JSON.parse(text) as CaptureRow;
    } catch {
      return this.refuse("bad_request", named, "rebuilt row");
    }
    if (!row || typeof row !== "object" || row.seq !== seq || row.parts !== undefined) this.refuse("bad_request", named, "rebuilt row");
    try {
      (row.pack === undefined ? validateRow : validatePack)(row, batch, (why) => {
        throw new CaptureError("bad_request", why);
      });
    } catch (e) {
      return this.refuse("bad_request", named, (e as Error).message);
    }
    return row;
  }

  /**
   * Stages one part of a value that is too large for one request. A part that was put already is a no-op. It runs whole in one
   * step, so it never splits a step of the work that holds the stream's lock.
   */
  ingestPart(device: { deviceId: string }, p: CapturePart): void {
    const bad = (why: string): never => {
      throw new CaptureError("bad_request", why);
    };
    if (!p || typeof p.stream_id !== "string" || p.stream_id.length === 0 || p.stream_id.length > 100) bad("stream_id");
    // A mark whose turn ended before the first row has number 0.
    if (!isInt(p.seq)) bad("seq");
    if (typeof p.upload_id !== "string" || !UPLOAD_ID.test(p.upload_id)) bad("upload_id");
    if (typeof p.sha256 !== "string" || !SHA256.test(p.sha256)) bad("sha256");
    // A chunk of a git blob is staged under its own hash as upload id; a blob has no size limit, so its chunk count is not held to the row limit.
    if (!isInt(p.total) || p.total < 1 || p.total > (p.upload_id === p.sha256 ? BLOB_PARTS_MAX : PARTS_MAX)) bad("total");
    if (!isInt(p.index) || p.index >= p.total) bad("index");
    if (typeof p.data !== "string" || p.data.length === 0 || Buffer.byteLength(p.data) > PART_MAX_BYTES) bad("data");
    this.d.store.putPart({ deviceId: device.deviceId, streamId: p.stream_id, seq: p.seq, uploadId: p.upload_id, idx: p.index, sha256: p.sha256, total: p.total, data: p.data, now: this.d.now() });
  }

  /** The answer for a batch that was stored already, or null; throws the gap error for a known stream that lacks rows before this batch. */
  private checkNew(id: string, batch: CaptureBatch, named: string): { duplicate: true; stored: 0; turnsCompleted: 0; through: number } | null {
    const { store, log } = this.d;
    const known = store.throughSeq(id, batch.stream_id);
    if (store.batchSeen(id, batch.batch_id)) return { duplicate: true, stored: 0, turnsCompleted: 0, through: known ?? 0 };
    // A stream that Core does not know is taken from its first batch; a known one must not skip rows that are still to come.
    if (batch.rows.length > 0 && known !== null && batch.from_seq > known + 1) {
      log.warn(`device-capture: gap ${named} through=${known}`);
      throw new CaptureError("gap", "rows are missing before this batch", known);
    }
    return null;
  }

  /**
   * Runs `run` on the first waiting turn of each stream, a few turns of a stream at a time, and goes round again while any stream
   * moved on. A stream is read by its head only, so a turn never runs before an earlier one of its stream, and a blocked head
   * holds back its own stream alone. Streams are paged by name, never by time: a blocked stream cannot hide a ready one.
   * `run` answers true when the step is done for the turn, false to leave the stream for the next pass without a block, or
   * the reason the head is blocked (a thrown error is a reason too). A head that did not finish is left out until the next pass (`skip`).
   * Returns how many turns it finished.
   */
  private async eachHead<T extends StreamRef & { turnId: string }>(
    step: string,
    heads: (o: { after: StreamRef | null; stream?: StreamRef }) => T[],
    run: (t: T) => Promise<boolean | string>,
    o: { skip: Set<string>; halt?: () => boolean },
  ): Promise<number> {
    const walk = this.walkHeads(step, heads, async function* (t: T) { return run(t); }, o);
    for (;;) {
      const next = await walk.next();
      if (next.done) return next.value;
    }
  }

  /** `eachHead` for a `run` that can stop in the middle of its work: the walk stops with it, at the same place. */
  private async *walkHeads<T extends StreamRef & { turnId: string }>(
    step: string,
    heads: (o: { after: StreamRef | null; stream?: StreamRef }) => T[],
    run: (t: T) => AsyncGenerator<void, boolean | string>,
    o: { skip: Set<string>; halt?: () => boolean },
  ): AsyncGenerator<void, number> {
    let done = 0;
    const halted = () => this.stopped || !!o.halt?.();
    for (let progress = 1; progress > 0 && !halted(); ) {
      progress = 0;
      for (let after: StreamRef | null = null; ; ) {
        const page = heads({ after });
        if (page.length === 0) break;
        after = { deviceId: page.at(-1)!.deviceId, streamId: page.at(-1)!.streamId };
        for (const first of page) {
          const stream = { deviceId: first.deviceId, streamId: first.streamId };
          const key = `${step}\u0000${stream.deviceId}\u0000${stream.streamId}`;
          let turn: T | undefined = first;
          for (let n = 0; turn && n < HEAD_SLICE && !o.skip.has(key) && !halted(); n++) {
            let out: boolean | string;
            try {
              out = yield* run(turn);
            } catch (e) {
              out = (e as Error).name || "error";
            }
            await new Promise<void>((r) => setImmediate(r));
            yield;
            if (out === true) {
              this.d.store.clearBlock(stream, step);
              this.blockLogged.delete(key);
              done += 1;
              progress += 1;
              turn = heads({ after: null, stream })[0];
              continue;
            }
            o.skip.add(key);
            if (typeof out === "string") this.noteBlock(step, turn, out);
          }
        }
      }
    }
    return done;
  }

  /** A head that could not go on is recorded, and logged at the first failure and once per hour after that. */
  private noteBlock(step: string, turn: StreamRef & { turnId: string }, reason: string): void {
    const now = this.d.now();
    const b = this.d.store.recordBlock({ deviceId: turn.deviceId, streamId: turn.streamId, step, turnId: turn.turnId, reason, now });
    const key = `${step}\u0000${turn.deviceId}\u0000${turn.streamId}`;
    const last = this.blockLogged.get(key);
    if (last !== undefined && now - last < BLOCK_LOG_EVERY_MS) return;
    this.blockLogged.set(key, now);
    this.d.log.warn(`device-capture: stream blocked device=${turn.deviceId} stream=${turn.streamId} turn=${turn.turnId} step=${step} since=${new Date(b.since).toISOString()} tries=${b.tries} reason=${reason}`);
  }

  /**
   * Finishes the L0 of complete turns, each stream in turn order, one turn at a time with a yield in between, so a long backlog
   * never blocks the event loop for more than one turn. A turn that cannot be finished now (no identity, a busy store) holds back
   * only the turns after it in its own stream. Returns how many turns it finished.
   */
  async retryPending(): Promise<number> {
    const skip = new Set<string>();
    const withoutIdentity = new Map<string, { userId: string; reason: string; turns: number }>();
    try {
      await this.buildTimelines(skip);
      await this.resolveTurns(skip);
      const { store } = this.d;
      const done = await this.eachHead("l0", (o) => store.headTurns("l0", HEAD_PAGE, o), (turn) => this.writeL0(turn, withoutIdentity), { skip });
      await this.sendNotices(skip);
      // Last, so that no L0 and no notice waits for it.
      await this.addToConversations(skip);
      return done;
    } finally {
      for (const n of withoutIdentity.values()) this.d.log.warn(`device-capture: no L0 identity user=${n.userId} reason=${n.reason} turns=${n.turns}`);
      this.identities.clear();
    }
  }

  /**
   * Tells the L1 pipeline the rounds that each L0 write added, in turn order per stream. A notice is marked sent only after the
   * pipeline took it, and carries a fixed key, so one that is sent again after a crash is counted once.
   */
  private async sendNotices(skip: Set<string>): Promise<number> {
    const { store, afterL0 } = this.d;
    if (!afterL0) return 0;
    // With the file not in memory, the search for the first notices reads one turn for each unsent notice from disk.
    const reads = store.noticeReads();
    for (let until = performance.now() + NOTICE_READ_MS; !this.stopped && !reads.next().done; ) {
      if (performance.now() < until) continue;
      await new Promise<void>((r) => setTimeout(r, NOTICE_READ_MS));
      until = performance.now() + NOTICE_READ_MS;
    }
    let searchMs = 0;
    const search = (o: { after: StreamRef | null; stream?: StreamRef }) => {
      const from = performance.now();
      const found = store.nextNotices(HEAD_PAGE, o);
      searchMs = performance.now() - from;
      return found;
    };
    return this.eachHead("notice", search, async (n) => {
      await afterL0({ sessionId: n.sessionId, teamId: n.teamId, agentId: n.agentId, userId: n.userId, rounds: n.rounds, key: `capture:${n.deviceId}:${n.streamId}:${n.turnId}:${n.roundTotal}` });
      await this.moveTurn(n);
      store.markNoticeSent(n);
      // The search reads all unsent notices of the stream. When they are many, a pause gives requests the loop between two sends.
      // It comes before the next search, so a stop or an earlier notice that arrives in it counts for the next send.
      if (searchMs > SLOW_SEARCH_MS) await new Promise<void>((r) => setTimeout(r, SLOW_SEARCH_PAUSE_MS));
      return true;
    }, { skip });
  }

  /** The identity of a user's turns, looked up once per user and task team in a pass. A failed lookup is not kept. */
  private identityOf(userId: string, taskTeamId: string | null): Promise<IdentityResult> {
    const key = `${userId}\u0000${taskTeamId ?? ""}`;
    let p = this.identities.get(key);
    if (!p) {
      p = this.d.resolveIdentity(userId, taskTeamId);
      this.identities.set(key, p);
      p.catch(() => this.identities.delete(key));
    }
    return p;
  }

  /**
   * Sets the task and the team of every complete turn that has none, each stream in turn order. The task is the mark's claim when
   * the session was bound to it at the turn's end; otherwise there is none. A turn is done whatever the outcome, so a user with
   * several teams is not looked at again. A lookup that fails blocks its own stream; the next drain starts there.
   */
  async resolveTurns(skip = new Set<string>()): Promise<number> {
    const { store } = this.d;
    const refused = new Map<string, number>();
    try {
      return await this.eachHead("task", (o) => store.headTurns("task", HEAD_PAGE, o), async (turn) => {
        if ((await this.resolveTurn(turn)).refused) refused.set(turn.userId, (refused.get(turn.userId) ?? 0) + 1);
        return true;
      }, { skip });
    } finally {
      for (const [userId, n] of refused) this.d.log.warn(`device-capture: task claim not accepted user=${userId} reason=task_not_bound turns=${n}`);
    }
  }

  private async resolveTurn(turn: TurnRecord): Promise<{ refused: boolean }> {
    const checked = this.d.checkTask
      ? await this.d.checkTask({ sessionId: turn.sessionId, userId: turn.userId, endedAt: turn.endedAt, claim: turn.taskClaim, kind: turn.taskClaimKind })
      : { taskId: null, teamId: null, refused: turn.taskClaimKind === "id" };
    const who = await this.identityOf(turn.userId, checked.taskId ? checked.teamId : null);
    await this.moveTurn(turn);
    this.d.store.setTaskAndTeam(turn, checked.taskId, who.teamId);
    return { refused: checked.refused };
  }

  /**
   * Adds the chat calls of each waiting turn to the conversation of their session, each stream in turn order. It comes after
   * the team of a turn is known, which is part of what names a conversation. L0 and the export do not wait for it.
   */
  private async addToConversations(skip: Set<string>): Promise<void> {
    const { store, log } = this.d;
    if (!store.keepsConversations) return;
    const counts: ConversationCounts = { added: 0, whole: 0, left: 0 };
    await this.eachHead("conversation", (o) => store.dueTurns(HEAD_PAGE, o), (turn) => this.addTurnCalls(turn, counts), { skip });
    if (counts.added + counts.left > 0) log.info(`device-capture: conversation calls added=${counts.added} kept_whole=${counts.whole} left_as_they_are=${counts.left}`);
  }

  /** Each request row of a turn that is a call of a chat and has no number yet, in the order of the rows. */
  private async addTurnCalls(turn: TurnRecord, counts: ConversationCounts): Promise<boolean | string> {
    const { store, log } = this.d;
    const traceId = turnTraceId(turn);
    const open: OpenConversations = new Map();
    const unreadable = (seq: number, e: unknown) => {
      log.warn(`device-capture: a request stays out of its conversation device=${turn.deviceId} stream=${turn.streamId} turn=${turn.turnId} seq=${seq}: ${(e as Error).name}`);
      counts.left += 1;
    };
    let rows: ListedRow[];
    try {
      rows = await store.listRowsOfTurn(turn, turn.startSeq);
    } catch (e) {
      // A block of a turn that is gone would never be cleared.
      if (e instanceof RowsGone && !store.turnOfKey(turn)) return true;
      throw e;
    }
    const own = new Set(rows.map((r) => r.seq));
    const stored = new Set<number>();
    for (const seq of store.storedCalls(turn.deviceId, turn.streamId, turn.startSeq, turn.endSeq)) {
      // The range of a turn holds rows of other agents too.
      const held = own.has(seq) ? store.keepCall(traceId, turn.deviceId, turn.streamId, seq) : undefined;
      if (!held) continue;
      stored.add(seq);
      // A late mark gave the call to a turn of another user or team: that conversation must not keep its text.
      if (held.key.userId === turn.userId && held.key.teamId === (turn.teamId ?? "")) continue;
      // This turn keeps waiting, and runs again after the earlier turns of those calls.
      if (await this.locked(`conversation\u0000${JSON.stringify(Object.values(held.key))}`, () => store.takeApart(held.id))) return true;
    }
    for await (const { row, call } of this.requestsOfTurn(turn, rows, stored, unreadable)) {
      if (!call) continue;
      // A byte that is not text changes where the conversation is read as a string, and every place after it would move.
      if (call === "unknown" || !isUtf8(call.text)) {
        counts.left += 1;
        continue;
      }
      // The turn waits and goes on after the next start.
      if (this.stopped) return false;
      const added = await this.addCall(turn, traceId, row, call, open, counts);
      if (added !== true) return added;
      await pause();
    }
    store.clearDue(turn);
    return true;
  }

  /** The requests of a turn that have no number yet, in the order of the rows. */
  private async *requestsOfTurn(turn: TurnRecord, rows: ListedRow[], stored: Set<number>, unreadable: (seq: number, e: unknown) => void): AsyncGenerator<TurnRequest> {
    const { store } = this.d;
    const sent = turn.tool === "codex" ? await this.socketRequests(turn, rows, unreadable) : new Map<number, TurnRequest>();
    for (const listed of rows) {
      if ((listed.kind !== "req" && !sent.has(listed.seq)) || stored.has(listed.seq)) continue;
      const message = sent.get(listed.seq);
      if (message) {
        yield message;
        continue;
      }
      let request: TurnRequest | undefined;
      try {
        for await (const row of store.readRows(turn, [listed])) request = { row, call: await httpCall(turn, Buffer.from(row.raw ?? "", "base64")) };
      } catch (e) {
        unreadable(listed.seq, e);
      }
      if (request) yield request;
    }
  }

  /**
   * The requests that Codex sent over the sockets of a turn, by the number of the row each began in. A request that holds only
   * the new messages gets the answer it names from the replies that the same socket stored before it.
   */
  private async socketRequests(turn: TurnRecord, rows: ListedRow[], unreadable: (seq: number, e: unknown) => void): Promise<Map<number, TurnRequest>> {
    const { store } = this.d;
    const out = new Map<number, TurnRequest>();
    for (const ex of new Set(rows.filter((r) => r.kind.startsWith("ws-")).map((r) => r.ex!))) {
      try {
        // The whole socket up to the end of the turn: its deflate context and its earlier replies start at the first frame.
        const socket: CaptureRow[] = [];
        for await (const r of store.readRows(turn, store.listRowsOfExchanges(turn, [ex], turn.endSeq))) socket.push(r);
        const upgrade = socket.find((r) => r.kind === "ws-open")?.req;
        const headers = (upgrade ? (await readHttp(Buffer.from(upgrade, "base64")))?.headers : undefined) ?? {};
        const at = new Map(socket.map((r) => [r.seq, r]));
        const answers = new Map<string, Answer>();
        let items: Buffer[] = [];
        // The row of the request that the next reply answers.
        let asked = 0;
        // The call of an earlier turn that got more of its reply after that turn ended.
        let told = 0;
        for (const m of await socketMessages(socket, { injected: null, startSeq: turn.startSeq })) {
          const v = m.unreadable ? null : parseJson(m.text);
          if (m.dir === "s2c" && m.seq > turn.startSeq && asked > 0 && asked <= turn.startSeq && asked !== told) {
            store.unproveCall(turn.deviceId, turn.streamId, asked);
            told = asked;
          }
          if (!v) continue;
          if (m.dir === "s2c") {
            if (v.type === "response.created") answers.set(str(asRecord(v.response).id), { request: asked, items: (items = []) });
            else if (v.type === "response.output_item.done") {
              const item = await memberOf(m.bytes, "item");
              if (item) items.push(item);
            }
          } else if (v.type === "response.create") {
            asked = m.seq;
            // An answer that is not text is as unknown as one that was never stored.
            if (m.seq > turn.startSeq) out.set(m.seq, { row: at.get(m.seq)!, call: codexCall(headers, v, m.bytes, (id) => (answers.get(id)?.items.every((item) => isUtf8(item)) ? answers.get(id)! : null)) });
          }
          await pause();
        }
      } catch (e) {
        unreadable(rows.find((r) => r.ex === ex)!.seq, e);
      }
    }
    return out;
  }

  /**
   * Not true when the call waits: the text of its session left Core, and nothing is cut against an empty one. False while
   * the text comes back; why it cannot come back otherwise.
   */
  private async addCall(turn: TurnRecord, traceId: string, row: CaptureRow, call: ChatCall, open: OpenConversations, counts: ConversationCounts): Promise<boolean | string> {
    const { store } = this.d;
    const raw = Buffer.from(row.raw ?? "", "base64");
    const key: ConversationKey = { userId: turn.userId, teamId: turn.teamId ?? "", tool: turn.tool, sessionId: call.sessionId, subagentId: call.subagentId };
    const name = conversationLock(key);
    return this.locked(name, async () => {
      while (!store.keepCall(traceId, turn.deviceId, turn.streamId, row.seq)) {
        const away = store.endSchedule(key, deleteDay(this.d.now()));
        if (away !== undefined) {
          if (!this.archive) return "the text of the session is not in Core and no object store is configured";
          // The turn keeps waiting, and asks again at each pass until the text is back.
          this.archive.comeBack(away);
          return false;
        }
        const cursor = store.conversationCursor(key);
        let held = open.get(name);
        if (held?.cursor !== cursor) held = { cursor, conversation: await Conversation.open(await store.conversationText(key, cursor)) };
        // What `add` changes is kept only when it is stored.
        open.delete(name);
        const c = held.conversation;
        const at = c.text.length;
        // An answer comes in only where its request stands: not from another team, a child agent or a request that was left out.
        const earlier = call.earlier && (store.isCallOf(key, turn.deviceId, turn.streamId, call.earlier.request) ? call.earlier.items : null);
        const ranges = await c.add(call.text, cursor + 1, earlier);
        const json = ranges && provenRanges(c.text, ranges, call.text);
        if (!ranges || !json) {
          counts.left += 1;
          return true;
        }
        const added = c.text.subarray(at);
        const head = raw.subarray(0, Math.max(raw.length - call.text.length, 0));
        const stored = store.addCall({
          key,
          cursor,
          traceId,
          seq: row.seq,
          t: row.t,
          deleteDay: deleteDay(row.t),
          at,
          length: added.length,
          text: added.length > 0 ? await gzipAsync(added) : Buffer.alloc(0),
          ranges: await gzipAsync(json),
          sha256: hash("sha256", call.text, "hex"),
          deviceId: turn.deviceId,
          streamId: turn.streamId,
          // A body that was sent compressed or in chunks, or a masked frame, is not the tail of its row: that row keeps its form.
          form: raw.subarray(head.length).equals(call.text) ? { row, head, requestBytes: call.text.length } : null,
        });
        if (!stored) continue;
        this.conversations?.note(stored, key.teamId);
        open.set(name, { cursor: cursor + 1, conversation: c });
        counts.added += 1;
        if (json !== JSON.stringify(ranges)) counts.whole += 1;
        break;
      }
      return true;
    });
  }

  /** Makes the default agents of the users who uploaded, before any backlog work, then forgets their keys. */
  private async runJobs(): Promise<void> {
    const { log } = this.d;
    const jobs = [...this.jobs.entries()];
    this.jobs.clear();
    for (const [userId, job] of jobs) {
      if (this.stopped) return;
      if (this.d.now() - job.at > JOB_MAX_WAIT_MS) {
        log.warn(`device-capture: default agent job of user=${userId} waited too long and was dropped`);
        continue;
      }
      try {
        const taskTeams = new Set<string>();
        for (const turn of job.turns) {
          await this.resolveTurn(turn);
          const now = this.d.store.turnOfKey(turn);
          if (now?.taskId && now.teamId) taskTeams.add(now.teamId);
        }
        this.identities.clear();
        await this.d.provisioner?.run({ userId, taskTeamIds: [...taskTeams], userKey: job.userKey, serviceId: job.serviceId });
      } catch (e) {
        log.warn(`device-capture: default agent job of user=${userId} failed: ${(e as Error).name}`);
      }
      this.identities.clear();
    }
  }

  /**
   * Builds the timeline of every complete turn that has none, each stream in turn order, one turn at a time with a yield in
   * between. A read error on the rows of a turn stores an unreadable item for it, so it does not hold back the turns behind it;
   * a failed write blocks its own stream (the next drain starts there). Returns how many turns it built.
   */
  async buildTimelines(skip = new Set<string>()): Promise<number> {
    const { store, log } = this.d;
    let failed = 0;
    const built = await this.eachHead("timeline", (o) => store.headTurns("timeline", HEAD_PAGE, o), async (turn) => {
      const unreadable = await this.buildTimelineOf(turn);
      failed += unreadable;
      return true;
    }, { skip });
    if (built > 0) log.info(`device-capture: timelines built=${built} unreadable_requests=${failed}`);
    return built;
  }

  /** Builds and stores one turn's timeline. Returns the count of exchanges it could not read. */
  private async buildTimelineOf(turn: TurnRecord): Promise<number> {
    const { store, log } = this.d;
    // A build from what is left of a turn would replace its items, and its L0, with less.
    const keep = async () => {
      await this.moveTurn(turn);
      store.setTimelineDone(turn);
      return 0;
    };
    if (store.leftCore(turn)) return keep();
    let rows: CaptureRow[];
    try {
      rows = await this.rowsForTurn(turn);
    } catch (e) {
      // Rows that cannot be opened stay so; the turn gets a mark of it and the turns behind it go on.
      log.warn(`device-capture: rows of a turn are unreadable device=${turn.deviceId} stream=${turn.streamId} turn=${turn.turnId}: ${(e as Error).name}`);
      const item: TimelineItem = { id: "s0.0", type: "error", ts: turn.endedAt, status: "unreadable", text: "unreadable request" };
      await this.moveTurn(turn);
      // Asked again with nothing awaited before the store: a move can end while the rows are read.
      if (store.leftCore(turn)) return keep();
      store.setTimeline(turn, [item]);
      return 1;
    }
    const built = await buildTimeline(turn.tool, rows, { injected: turn.injected, startSeq: turn.startSeq });
    for (const u of built.unreadable) {
      const key = `${turn.deviceId}\u0000${turn.streamId}\u0000${u.ex}\u0000${u.reason}`;
      if (this.reportedSockets.has(key)) continue;
      this.reportedSockets.add(key);
      log.warn(`device-capture: unreadable socket device=${turn.deviceId} stream=${turn.streamId} ex=${u.ex} reason=${u.reason}`);
    }
    // agy answers the calls of a turn's last reply in the next turn's first request: fill them into the turn before.
    const before = turn.tool === "agy" ? store.previousTurnOfKey(turn) : null;
    const filled = before ? await fillPendingFromNextTurn(store.itemsOf(before), rows) : null;
    const rewritten = before && filled ? { turn: before, items: filled, ...findSkillLoads("agy", filled) } : undefined;
    await this.moveTurn(turn);
    if (before && filled) await this.moveTurn(before);
    if (store.leftCore(turn)) return keep();
    const notStored = store.setTimeline(turn, [...built.items, ...this.gapItems(turn, rows)], rewritten, built.loads);
    const loadFailure = notStored ?? built.loadError ?? rewritten?.loadError;
    if (loadFailure) log.warn(`device-capture: skill loads of a turn were not stored device=${turn.deviceId} stream=${turn.streamId} turn=${turn.turnId}: ${loadFailure}`);
    return built.failed;
  }

  /** One error item for each gap in the range of the turn, and for each row the plugin replaced with a note: the history shows what is not in it. */
  private gapItems(turn: TurnRecord, rows: CaptureRow[]): TimelineItem[] {
    const status = { pending: "gap_pending", missing: "gap_missing", conflict: "gap_conflict", filled: "gap_missing" } as const;
    const items: TimelineItem[] = this.d.store.gapsOf(turn).map((g: GapRecord) => ({
      id: `gap.${g.kind}.${g.fromSeq}.${g.turnId}`,
      type: "error",
      ts: turn.endedAt,
      status: status[g.state],
      text: g.kind === "mark" ? `the end of turn ${g.turnId} was lost: ${g.reason}`
        : g.state === "pending" ? `rows ${g.fromSeq}-${g.toSeq} have not arrived`
        : g.state === "conflict" ? `row ${g.fromSeq} came with other content than the stored row`
        : `rows ${g.fromSeq}-${g.toSeq} are gone: ${g.reason}`,
    }));
    for (const r of rows) {
      if (r.kind === "skipped" && r.seq > turn.startSeq) items.push({ id: `gap.skipped.${r.seq}`, type: "error", ts: r.t, status: "gap_missing", text: `row ${r.seq} is gone: invalid_row` });
    }
    return items;
  }

  // ── background drain ─────────────────────────────────────────────────────────────────────────

  private requestDrain(): void {
    if (this.stopped) return;
    setImmediate(() => void this.drain().catch(() => undefined));
  }

  /** One drain runs at a time; a second ask makes the running one go round once more. Resolves when the drain is idle. */
  private drain(): Promise<void> {
    if (this.drainRun) this.drainAgain = true;
    else {
      this.drainRun = this.runDrain().finally(() => {
        this.drainRun = undefined;
      });
    }
    return this.drainRun;
  }

  private async runDrain(): Promise<void> {
    const started = performance.now();
    let turns = 0;
    do {
      this.drainAgain = false;
      await this.runJobs();
      turns += await this.retryPending().catch(() => 0);
      await this.exportPass().catch(() => undefined);
    } while (this.drainAgain && !this.stopped);
    if (turns > 0) this.d.log.info(`device-capture: drain finished turns=${turns} ms=${Math.round(performance.now() - started)}`);
  }

  /** Resolves when the drain that an earlier ingest asked for has finished (for tests). */
  async settle(): Promise<void> {
    await new Promise<void>((r) => setImmediate(r));
    while (this.drainRun) await this.drainRun;
  }

  private async writeL0(turn: TurnRecord, without: Map<string, { userId: string; reason: string; turns: number }>): Promise<boolean | string> {
    const key = turnKey(turn);
    if (this.inFlight.has(key)) return false;
    this.inFlight.add(key);
    try {
      return await this.writeL0Once(turn, without);
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * The rows of a turn. A socket of deflated frames that began in an earlier turn is read from its upgrade on (the deflate
   * context runs from its first frame); only the requests after startSeq belong to this turn.
   */
  async rowsForTurn(turn: TurnRecord): Promise<CaptureRow[]> {
    const { store } = this.d;
    const turnRows = await store.rowsOfTurn(turn, turn.startSeq);
    // Only frames packed with a shared deflate context need the socket's earlier frames; decoded messages and plain frames stand alone.
    const sockets = [...new Set(turnRows.filter((r) => r.kind === "ws-frame" && !r.undecoded && r.ex && isCompressedFrame(r)).map((r) => r.ex!))];
    const earlier = await store.rowsOfExchanges(turn, sockets, turn.startSeq);
    return earlier.length > 0 ? [...earlier, ...turnRows] : turnRows;
  }

  /**
   * The exchanges of `rowsForTurn` for the export, each read from the store while it is used. The list made here fixes which
   * rows belong to the export; a row that goes meanwhile makes the read of its exchange throw `RowsGone`.
   */
  private async exchangesForTurn(turn: TurnRecord): Promise<AsyncIterable<CaptureRow>[]> {
    // Each exchange is a read of its own, and all of them are one read of the turn.
    const kept: KeptConversations = new Map();
    return (await this.listExchanges(turn, kept)).map((group) => this.d.store.readRows(turn, framesLast(group), kept));
  }

  /**
   * The exchanges of a turn for the form of the conversations; a socket with a call of `calls` also with its later rows.
   * `kept` is shared by all reads of one version, so each piece of a conversation is unzipped once. With `last`, which is
   * shared too, the turns on one socket also share one list of its rows and one read of them.
   */
  private async exchangesWithCalls(turn: TurnRecord, calls: Set<number>, kept: KeptConversations, last?: LastSocket): Promise<TurnExchange[]> {
    const { store } = this.d;
    const groups = await this.listExchanges(turn, kept, last);
    // A late request would use another record name and leave that record behind.
    if (store.turnOfKey(turn)?.rev !== turn.rev) throw new RowsGone();
    return groups.map((group) => {
      const rows = () => store.readRows(turn, framesLast(group), kept);
      const own = group.some((r) => calls.has(r.seq));
      if (!group.some((r) => r.kind.startsWith("ws-"))) return own ? { rows, all: rows } : { rows };
      const ex = group[0]!.ex!;
      if (!own && !this.hasEarlierCalls(turn, ex)) return { rows };
      const key = socketKey(turn, ex);
      return { rows, key, all: () => this.wholeSocket(turn, ex, socketOf(last ?? {}, key), kept) };
    });
  }

  /** All rows of a socket of the agent of `turn`, also those after the turn. */
  private async *wholeSocket(turn: TurnRecord, ex: string, held: LastSocket, kept: KeptConversations): AsyncGenerator<CaptureRow, void, void> {
    yield* this.d.store.readRows(turn, framesLast(await this.heldList(turn, ex, held)), kept);
  }

  /** The list of the rows of a socket, made once while `held` has this socket. */
  private async heldList(turn: TurnRecord, ex: string, held: LastSocket): Promise<ListedRow[]> {
    if (!held.list) {
      const at = { deviceId: turn.deviceId, streamId: turn.streamId, ex };
      // The list ends at this number too: nothing runs between the two.
      const head = this.d.store.socketHead(at);
      held.grew = () => this.d.store.socketHead(at) > head;
      held.list = await this.d.store.listRowsOfExchange(turn, ex);
    }
    return held.list;
  }

  /** True when a request of the socket before the turn is a call of a conversation, or its turn still waits for the step. */
  private hasEarlierCalls(turn: TurnRecord, ex: string): boolean {
    const { store } = this.d;
    const earlier = store.exchangeStart(turn, ex, turn.startSeq);
    // A reply of a turn that waits goes up with the same bytes without this read. The read lets the log count each such
    // reply, and it is made only while an earlier turn waits.
    return !!earlier && (earlier.call || store.rowsWaitForStep(turn, earlier.first, turn.startSeq));
  }

  private async listExchanges(turn: TurnRecord, kept: KeptConversations, last?: LastSocket): Promise<ListedRow[][]> {
    const { store } = this.d;
    const turnRows = await store.listRowsOfTurn(turn, turn.startSeq);
    const sockets: string[] = [];
    for (const frames of groupByExchange(turnRows.filter((r) => r.kind === "ws-frame"))) {
      for await (const r of store.readRows(turn, frames, kept)) {
        if (r.undecoded || !isCompressedFrame(r)) continue;
        sockets.push(r.ex!);
        break;
      }
    }
    if (!last) return groupByExchange([...store.listRowsOfExchanges(turn, sockets, turn.startSeq), ...turnRows]);
    // The same rows, from the list of the whole socket: a list for each turn costs the socket again each time.
    const earlier: ListedRow[] = [];
    for (const ex of sockets) {
      const held = socketOf(last, socketKey(turn, ex));
      for (const r of await this.heldList(turn, ex, held)) if (r.seq <= turn.startSeq) earlier.push(r);
    }
    return groupByExchange([...earlier.sort((a, b) => a.seq - b.seq), ...turnRows]);
  }

  /** True when the turn's L0 is written; the reason when it cannot be now; false when it is left for the next pass (reopened meanwhile). */
  private async writeL0Once(turn: TurnRecord, without: Map<string, { userId: string; reason: string; turns: number }>): Promise<boolean | string> {
    const { store, sink } = this.d;
    // Another caller may have finished this turn since the list was read.
    if (store.isL0Done(turn)) return false;
    // The turn's stored team is where its history lives: its L0 goes there or waits, never into another team.
    const who = await this.identityOf(turn.userId, turn.teamId);
    if (!who.identity) {
      const reason = who.reason ?? "unknown";
      const n = without.get(`${turn.userId}\u0000${reason}`) ?? { userId: turn.userId, reason, turns: 0 };
      n.turns += 1;
      without.set(`${turn.userId}\u0000${reason}`, n);
      return `no L0 identity: ${reason}`;
    }
    // A checked task of the turn is its task; a turn without one carries no task.
    const identity = { ...who.identity, taskId: turn.taskId ?? DEFAULT_TASK_SENTINEL };
    const messages: { role: "user" | "assistant"; content: string }[] = [];
    let human = "";
    for (const item of store.itemsOf(turn)) {
      // One human message is one row, however many tool-loop steps repeat it.
      if (item.type === "user_message" && item.text !== human) {
        human = item.text;
        messages.push({ role: "user", content: human });
      } else if (item.type === "assistant_message" && item.text.trim()) messages.push({ role: "assistant", content: item.text });
    }
    const ids = messages.map((_, i) => l0Id(turn.deviceId, turn.streamId, turn.sessionId, turn.turnId, i));
    if (messages.length > 0) {
      const base = turn.endedAt - messages.length;
      await sink.upsert(
        messages.map((m, i) => ({
          id: ids[i]!,
          sessionKey: turn.sessionId, sessionId: turn.sessionId, teamId: identity.teamId, userId: turn.userId, agentId: identity.agentId, taskId: identity.taskId,
          role: m.role, messageText: m.content, recordedAt: new Date(base + i).toISOString(), timestamp: base + i,
          ...(turn.project ? { projectKey: turn.project.key, projectHash: turn.project.hash, ...(turn.project.name ? { projectName: turn.project.name } : {}) } : {}),
        })),
      );
    }
    // A write after a fill can hold fewer messages than the one before: the rows of the old write that the new one lacks go.
    const keep = new Set(ids);
    const stale = store.l0IdsOfTurn(turn).filter((id) => !keep.has(id));
    if (stale.length > 0) await sink.deleteIds(stale);
    const total = messages.filter((m) => m.role === "user").length;
    // A late reply that reopened the turn meanwhile leaves it pending: the next pass writes it with the reply.
    // The rounds this write adds are queued for L1 in the same step as the turn's state, and told to the pipeline afterwards in turn order.
    await this.moveTurn(turn);
    return store.setL0(turn, ids, total, { stale, notice: this.d.afterL0 ? { teamId: identity.teamId, agentId: identity.agentId } : undefined });
  }

  // ── Langfuse export ──────────────────────────────────────────────────────────────────────────

  /**
   * Sends complete turns that the Langfuse of their team does not have yet, one batch of each team in turn (see
   * `exportBatch`). A turn waits until it has its team; it does not depend on the L0. A pass that is asked while one runs joins
   * the running one. Resolves when the pass is over.
   */
  exportPass(): Promise<void> {
    if (!this.d.langfuseTeams) return Promise.resolve();
    this.langfuseRun ??= this.runLangfuse(this.d.langfuseTeams.bind(this.d)).finally(() => {
      this.langfuseRun = undefined;
    });
    return this.langfuseRun;
  }

  private async runLangfuse(teams: NonNullable<DeviceCaptureDeps["langfuseTeams"]>): Promise<void> {
    try {
      // One batch of each team in turn, until every team is finished.
      let running = (await teams()).flatMap(({ teamId }) => {
        const turns = this.exportTeam(teamId, teams);
        if (!this.conversations) return [turns];
        const connect = async () => {
          const team = (await teams()).find((t) => t.teamId === teamId);
          return team?.connection && { sender: team.sender, connection: team.connection };
        };
        return [turns, this.conversations.team(teamId, connect, this.teamState(teamId))];
      });
      while (running.length > 0) {
        const left: typeof running = [];
        for (const team of running) if (!(await team.next()).done) left.push(team);
        running = left;
      }
    } catch (e) {
      this.d.log.warn(`device-capture: Langfuse export failed: ${(e as Error).name}`);
    }
  }

  private teamState(teamId: string): LangfuseTeamState {
    let state = this.langfuseState.get(teamId);
    if (!state) this.langfuseState.set(teamId, (state = { blockedUntil: 0, retryNext: false, alone: new Set<string>() }));
    return state;
  }

  /**
   * A pass of one team takes its turns without a counted try, the first of each stream and with it the turns that follow it
   * in its batch. A retry pass first takes one turn with a counted try, the one that is due the longest; it is every other
   * pass while such a turn is due, and any pass with no other turn to take. It gives control back after each batch.
   */
  private async *exportTeam(teamId: string, teams: NonNullable<DeviceCaptureDeps["langfuseTeams"]>): AsyncGenerator<void, void> {
    const { store, log } = this.d;
    const state = this.teamState(teamId);
    try {
      if (this.d.now() < state.blockedUntil) return;
      const pass: LangfusePass = { turns: 0, bytes: 0, halted: false, posted: false };
      const skip = new Set<string>();
      // A turn with a counted try goes alone, so that its next failure is its own.
      const run = (heads: (o: { after: StreamRef | null; stream?: StreamRef }) => TurnRecord[], tried = false) =>
        this.walkHeads("langfuse", heads, (turn: TurnRecord) => this.exportBatch(turn, tried, teamId, teams, state, pass), { skip, halt: () => pass.halted });
      const good = (limit: number, o: { after?: StreamRef | null; stream?: StreamRef } = {}) => store.headTurns("langfuse", limit, { ...o, teamId, now: this.d.now(), tried: false });
      let retry: TurnRecord | undefined = store.headTurns("langfuse", 1, { teamId, now: this.d.now(), tried: true })[0];
      const retryPass = retry !== undefined && (state.retryNext || good(1).length === 0);
      if (retryPass) {
        yield* run(() => {
          const one = retry ? [retry] : [];
          retry = undefined;
          return one;
        }, true);
      }
      yield* run((o) => good(HEAD_PAGE, o));
      // Only a pass with a POST changes the kind of the next one, so an outage uses up no turn.
      if (pass.posted) state.retryNext = !retryPass;
    } catch (e) {
      log.warn(`device-capture: Langfuse export failed: ${(e as Error).name}`);
    }
  }

  /**
   * Sends one batch: `first` and the turns that follow it, until the bodies hold `LANGFUSE_BATCH_BYTES`. A batch that would
   * go over `LANGFUSE_BATCH_MAX_BYTES` gives control back before that body and goes on from there as a new one. A turn is
   * marked when the body with its last span is taken. Answers as a `run` of `eachHead` does.
   */
  private async *exportBatch(
    first: TurnRecord,
    tried: boolean,
    teamId: string,
    teams: NonNullable<DeviceCaptureDeps["langfuseTeams"]>,
    state: LangfuseTeamState,
    pass: LangfusePass,
  ): AsyncGenerator<void, boolean | string> {
    const { store, log } = this.d;
    if (pass.turns >= LANGFUSE_PASS_TURNS || (pass.turns > 0 && pass.bytes >= LANGFUSE_PASS_BYTES)) {
      pass.halted = true;
      return false;
    }
    const connection = async () => (await teams()).find((t) => t.teamId === teamId)?.sender;
    const packer = bodyPacker<BatchTurn>();
    let sentBytes = 0;
    let lastSize = 0;

    /** Sends the body in work, if it holds a span. Returns how the batch ends when it cannot go on. */
    const post = async function* (this: DeviceCaptureService): AsyncGenerator<void, boolean | string | undefined> {
      if (sentBytes > 0 && sentBytes + packer.bytes() > LANGFUSE_BATCH_MAX_BYTES) {
        yield;
        sentBytes = 0;
      }
      // Deleted before any span of it went up: no trace of it goes up.
      for (const t of packer.owners()) if (t.parts === 0 && !store.turnOfKey(t.turn)) packer.drop(t);
      if (packer.owners().length === 0) return undefined;
      // Asked for each body: a team that was turned off stops here, and a changed connection counts at once.
      const sender = await connection();
      if (!sender) {
        pass.halted = true;
        return false;
      }
      const { body, owners } = packer.take();
      const head = owners[0]!.owner;
      const part = head.parts + 1;
      const size = Buffer.byteLength(body);
      lastSize = size;
      pass.turns += owners.filter((o) => o.owner.parts === 0).length;
      pass.bytes += size;
      sentBytes += size;
      const at = performance.now();
      const r = await sender.send(body);
      const why = r.outcome === "sent" ? "" : "status" in r && r.status ? `HTTP ${r.status}` : (("error" in r && r.error) || "error");
      if (r.outcome !== "down") {
        pass.posted = true;
        log.info(`device-capture: Langfuse POST turn=${head.turn.turnId} part=${part} bytes=${size} ms=${Math.round(performance.now() - at)} outcome=${r.outcome}${why ? ` ${why}` : ""}`);
      }
      if (r.outcome === "sent") {
        for (const { owner, root } of owners) {
          owner.parts += 1;
          if (!root) continue;
          await this.moveTurn(owner.turn);
          store.setLangfuseDone(owner.turn);
          state.alone.delete(turnKey(owner.turn));
        }
        return undefined;
      }
      const several = owners.length > 1;
      if (r.outcome === "permanent" || r.outcome === "broken") {
        // Which of several turns is at fault is not known: none counts a try, and each goes up alone.
        if (several) for (const o of owners) state.alone.add(turnKey(o.owner.turn));
      }
      // The walk goes on in this stream, with these turns one by one.
      if (r.outcome === "permanent") return several ? true : this.countTry(head.turn, "refused", why, size, part - 1);
      const next = this.d.now() + LANGFUSE_BACKOFF_MS;
      state.blockedUntil = next;
      pass.halted = true;
      // Health was good and the connection broke: a turn that was alone may be the cause.
      if (r.outcome === "broken") {
        if (!several) return this.countTry(head.turn, "broke", why, size, part - 1);
        log.warn(`device-capture: Langfuse export waits (${why})`);
        return `Langfuse broke the connection: ${why}`;
      }
      // Langfuse is down or the keys are wrong: nothing is lost, the turn waits, no try is counted, and the stream waits with it.
      await this.moveTurn(head.turn);
      store.deferLangfuse(head.turn, next);
      log.warn(`device-capture: Langfuse export waits (${why})`);
      return `Langfuse unavailable: ${why}`;
    }.bind(this);

    for (let turn = first; ; ) {
      if (!(await connection())) {
        pass.halted = true;
        return false;
      }
      const entry: BatchTurn = { turn, parts: 0 };
      // The export of the turn starts again from its first exchange when one of its listed rows is gone while the turn is not.
      for (;;) {
        // Of a turn with a call that left Core, less than Langfuse holds would take the place of it.
        if (store.leftCore(turn)) {
          await this.moveTurn(turn);
          store.setLangfuseDone(turn);
          break;
        }
        // True while the next span is read from the rows and built.
        let building = true;
        try {
          const exchanges = await this.exchangesForTurn(turn);
          const stored = store.turnOfKey(turn);
          if (!stored) break;
          if (stored.rev !== turn.rev) {
            // A late chat request would go up under a name that it loses when it becomes a call. The next pass sends the turn.
            building = false;
            return (yield* post()) ?? false;
          }
          for await (const span of turnSpans(turn, exchanges)) {
            building = false;
            if (!packer.fits(span)) {
              const end = yield* post();
              if (end !== undefined) return end;
              await pause();
            }
            packer.add(entry, span);
            building = true;
          }
        } catch (e) {
          if (!building) throw e;
          // The spans of the turn that did not go up leave the body.
          packer.drop(entry);
          if (store.leftCore(turn)) continue;
          if (e instanceof RowsGone) {
            // Deleted: no mark. Moved or an earlier turn's rows deleted: listed again. A second send names the same spans.
            if (!store.turnOfKey(turn)) break;
            continue;
          }
          // Rows that cannot be opened stay unreadable: it counts like a refusal, after the turns before it went up.
          const end = yield* post();
          if (end !== undefined) return end;
          return this.countTry(turn, "refused", `unreadable: ${(e as Error).name}`, entry.parts ? lastSize : 0, entry.parts);
        }
        break;
      }
      await pause();
      if ((tried && turn === first) || state.alone.has(turnKey(turn)) || sentBytes + packer.bytes() >= LANGFUSE_BATCH_BYTES) break;
      const next = store.nextWaiting(turn, teamId, this.d.now());
      if (!next || next.sessionId !== turn.sessionId || state.alone.has(turnKey(next))) break;
      turn = next;
    }
    return (yield* post()) ?? true;
  }

  /**
   * Counts one try of a turn: a refusal or a broken connection. The last one ends the turn in place (true), so the turns behind
   * it go on; before that it blocks its stream. A refused turn is due again at once, a broken one after a wait that doubles.
   */
  private async countTry(turn: TurnRecord, how: "refused" | "broke", why: string, size: number, partsUp: number): Promise<boolean | string> {
    await this.moveTurn(turn);
    const tries = this.d.store.addLangfuseTry(turn);
    const what = how === "refused" ? "refused" : "broke the connection for";
    if (tries >= LANGFUSE_MAX_TRIES) {
      this.d.log.warn(`device-capture: Langfuse ${what} turn ${turn.turnId} ${tries} times (${why}, ${size} bytes, ${partsUp} parts went up); it is not sent again`);
      return true;
    }
    // The time of a refusal puts the turn behind a retry that has waited longer.
    this.d.store.deferLangfuse(turn, this.d.now() + (how === "broke" ? LANGFUSE_BACKOFF_MS * 2 ** tries : 0));
    return `Langfuse ${what} the turn: ${why}`;
  }

  // ── reads: the owner's ───────────────────────────────────────────────────────────────────────

  /** Turns of the owner inside `scope` from `offset`, until `maxBytes` of answer (the first turn always goes): the next offset, or null at the end. */
  private async page(userId: string, scope: ReadScope, o: { offset: number; limit: number; maxBytes: number; withRows: boolean; sessionId?: string; turnId?: string }) {
    const turns: { turn_id: string; stream_id: string; session_id: string; tool: string; ended_at: number; recorded: boolean; task_id: string | null; team_id: string | null; items: TimelineItem[]; git?: unknown; rows?: CaptureRow[] }[] = [];
    let bytes = 0;
    let taken = 0;
    for (;;) {
      const batch = this.d.store.turnsOf(userId, 25, o.offset + taken, { sessionId: o.sessionId, turnId: o.turnId, scope });
      if (batch.length === 0) return { turns, next: null as number | null };
      for (const t of batch) {
        if (turns.length >= o.limit) return { turns, next: o.offset + taken };
        const item = { ...this.turnView(t), ...gitField(this.d.store.gitOf(t)), ...(o.withRows ? { rows: await this.d.store.rowsOfTurnFor(userId, t) } : {}) };
        const size = JSON.stringify(item).length;
        if (turns.length > 0 && bytes + size > o.maxBytes) return { turns, next: o.offset + taken };
        turns.push(item);
        bytes += size;
        taken += 1;
      }
    }
  }

  /** What every read of a turn answers. */
  private turnView(t: TurnRecord) {
    return { turn_id: t.turnId, stream_id: t.streamId, session_id: t.sessionId, tool: t.tool, ended_at: t.endedAt, recorded: t.recorded, task_id: t.taskId, team_id: t.teamId, items: this.d.store.itemsOf(t) };
  }

  /** The turns of the owner that the scope opens, with their timeline items. */
  async history(userId: string, scope: ReadScope, q: { limit: number; offset: number; sessionId?: string; turnId?: string; maxBytes?: number }) {
    const out = await this.page(userId, scope, { offset: Math.max(q.offset, 0), limit: Math.min(Math.max(q.limit, 1), 200), maxBytes: q.maxBytes ?? MAX_REPLY_BYTES, withRows: false, sessionId: q.sessionId, turnId: q.turnId });
    return { turns: out.turns, next_offset: out.next };
  }

  /** Like `history`, as JSON lines that also hold each turn's raw rows (follow `next_offset`). */
  async exportAll(userId: string, scope: ReadScope, q: { offset: number; maxBytes?: number }): Promise<{ lines: string[]; next_offset: number | null }> {
    const out = await this.page(userId, scope, { offset: Math.max(q.offset, 0), limit: 200, maxBytes: q.maxBytes ?? MAX_REPLY_BYTES, withRows: true });
    return { lines: out.turns.map((t) => JSON.stringify(t)), next_offset: out.next };
  }

  /**
   * A slice of a git blob that the named turn references, inside the read scope. A hash alone opens nothing: blobs are shared by hash
   * across users, so the turn must be one the caller may read and must name the blob. Null when it is not.
   */
  gitBlobSlice(userId: string, scope: ReadScope, q: { turnId: string; sha256: string; offset: number; length?: number }): { sha256: string; size: number; offset: number; length: number; data: string } | null {
    const { store } = this.d;
    if (!SHA256.test(q.sha256) || !q.turnId) return null;
    const turn = store.turnsOf(userId, 25, 0, { turnId: q.turnId, scope }).find((t) => store.turnNamesGitBlob(t, q.sha256));
    if (!turn) return null;
    const offset = Math.max(Math.floor(q.offset), 0);
    const length = Math.min(Math.max(Math.floor(q.length ?? BLOB_SLICE_MAX), 1), BLOB_SLICE_MAX);
    const out = store.gitBlobSlice(q.sha256, offset, length);
    return out ? { sha256: q.sha256, size: out.size, offset, length: out.data.length, data: out.data.toString("base64") } : null;
  }

  /** The end time of the oldest stored turn of the owner inside the scope (for the Panel), or null. */
  oldestTurnAt(userId: string, scope: ReadScope): number | null {
    return this.d.store.oldestTurnAt(userId, scope);
  }

  /** What `viewer` may read of `ownerId`'s turns: the scope, or "forbidden". `roleOf` reads the live team membership. */
  readScope(viewer: Viewer, ownerId: string, taskId: string, roleOf: ReadAccessDeps["roleOf"]): Promise<ReadScope | "forbidden"> {
    return readScope(viewer, ownerId, taskId, { roleOf, teamIdsOf: (u, t) => this.d.store.teamIdsOf(u, t) });
  }

  // ── reads: over all owners ───────────────────────────────────────────────────────────────────

  /**
   * Calls `visit` for each owner that the viewer may search, with the scope of the viewer as it is now. Other work runs
   * between two owners, so the health check is answered during a long read. It stops when `gone` says that nobody waits.
   */
  private async eachOwner(viewerId: string, user: string | undefined, deps: ViewerDeps, gone: () => boolean, visit: (ownerId: string, scope: ViewerScope) => void): Promise<void> {
    const scope = await viewerScope(viewerId, { teamsOf: deps.teamsOf, roleOf: deps.roleOf, tasksOf: (u) => this.d.store.tasksOf(u) });
    for (const ownerId of this.d.store.ownerIds()) {
      await new Promise<void>((r) => setImmediate(r));
      if (gone()) return;
      // A name is compared with the owners of turns only, and an owner the scope does not reach gives no row.
      if (user !== undefined && ownerId !== user && (await deps.usernameOf(ownerId)) !== user) continue;
      visit(ownerId, scope);
    }
  }

  /** The sessions that `viewerId` may read, newest first. The rights are computed for each page, never taken from the cursor. */
  async sessionsFor(viewerId: string, deps: ViewerDeps, q: SessionSearch, gone: () => boolean = () => false) {
    const asOf = q.after?.as_of ?? this.d.now();
    const found: (SessionSummary & { user_id: string })[] = [];
    await this.eachOwner(viewerId, q.user, deps, gone, (ownerId, scope) => {
      for (const s of this.d.store.sessionsOf(ownerId, scope, { endedBy: asOf, sessionContains: q.sessionContains, teamId: q.teamId, taskId: q.taskId })) found.push({ user_id: ownerId, ...s });
    });
    const left = (q.after ? found.filter((s) => newerFirst(q.after!, s) < 0) : found).sort(newerFirst);
    const page = left.slice(0, q.limit);
    const sessions = await Promise.all(page.map(async ({ session_id, user_id, ...rest }) => ({ session_id, user_id, username: await deps.usernameOf(user_id), ...rest })));
    const last = page.at(-1);
    const next: SearchCursor | null = last && left.length > page.length ? { as_of: asOf, last_at: last.last_at, user_id: last.user_id, session_id: last.session_id } : null;
    return { sessions, next };
  }

  /** The turns of one session that `viewerId` may read, newest first; the same id can belong to more than one owner. */
  async sessionFor(viewerId: string, deps: ViewerDeps, q: SessionRead, gone: () => boolean = () => false) {
    const owners: { ownerId: string; scope: ViewerScope }[] = [];
    await this.eachOwner(viewerId, q.user, deps, gone, (ownerId, scope) => {
      if (this.d.store.scopedTurns(ownerId, scope, { sessionId: q.sessionId }, 1).length > 0) owners.push({ ownerId, scope });
    });
    const named = async (userId: string) => ({ user_id: userId, username: await deps.usernameOf(userId) });
    if (owners.length === 0) return { status: "not_found" as const };
    if (owners.length > 1) return { status: "ambiguous" as const, owners: await Promise.all(owners.map((o) => named(o.ownerId))) };
    const { ownerId, scope } = owners[0]!;
    const owner = await named(ownerId);
    const turns: ReturnType<DeviceCaptureService["turnView"]>[] = [];
    let next: TurnPosition | null = null;
    let bytes = 0;
    for (const t of this.d.store.scopedTurns(ownerId, scope, { sessionId: q.sessionId, from: q.from }, q.limit + 1)) {
      const full = turns.length >= q.limit;
      const item = full ? null : this.turnView(t);
      const size = item ? JSON.stringify(item).length : 0;
      // As in `history`, the first turn always goes, whatever its size.
      if (!item || (turns.length > 0 && bytes + size > (q.maxBytes ?? MAX_REPLY_BYTES))) {
        next = { ended_at: t.endedAt, stream_id: t.streamId, turn_id: t.turnId };
        break;
      }
      turns.push(item);
      bytes += size;
    }
    return { status: "ok" as const, ...owner, turns, next };
  }

  // ── cleanup ──────────────────────────────────────────────────────────────────────────────────

  /**
   * Drops the staged parts that no batch used within `PART_TTL_MS`. Turns, rows, batches and git state are kept: history is never
   * deleted by age.
   */
  async runRetention(): Promise<{ parts: number; ok: boolean }> {
    // One cutoff for the whole run: a part that arrives between two steps is not old.
    const cutoff = this.d.now() - PART_TTL_MS;
    let parts = 0;
    let ok = true;
    try {
      // A few at a time with other work in between, as a blob is cleared; what a stop leaves goes at the next start.
      while (!this.stopped) {
        const removed = this.d.store.deletePartsBeforeStep(cutoff, CLEAR_STEP);
        if (removed === 0) break;
        parts += removed;
        await new Promise<void>((r) => setImmediate(r));
      }
    } catch (error) {
      this.d.log.warn(`device-capture: cleanup of staged parts failed (${(error as Error).name}); it runs again at the next step`);
      ok = false;
    }
    if (parts > 0) this.d.log.info(`device-capture: dropped ${parts} staged parts that no batch used`);
    await this.archive?.run().catch((error) => this.d.log.warn(`device-capture: the archive of quiet sessions failed (${(error as Error).name}); it runs again at the next step`));
    return { parts, ok };
  }

  /**
   * A user deletes sessions, named by their turn marks: the object of each conversation that left Core and whose turns are
   * all of them goes at once. Called before their messages go, which say the agent and the task of a turn.
   */
  async deleteSessionObjects(sessionIds: string[], scope: IsolationFilter | undefined, messages: (sessionId: string) => MaybePromise<L0QueryRow[]>): Promise<void> {
    const { store, log } = this.d;
    if (!this.archive) return;
    // With the sessions file off, the rows of the moved sessions are in a file that is only read: nothing can be noted.
    if (!store.keepsArchive && store.hasArchivedSessions()) {
      log.warn("device-capture: a deletion does not remove the objects of moved sessions: the sessions file is off");
      return;
    }
    const found = store.movedConversationsOfSessions(sessionIds, { userId: scope?.userId, teamId: scope?.teamId });
    if (found.length === 0) return;
    const rows = new Map<string, L0QueryRow>();
    for (const sessionId of sessionIds) {
      for (const r of await messages(sessionId)) rows.set(r.record_id, r);
      // A store in this process reads without a break.
      await pause();
    }
    for (const { id, key, turns } of found) {
      let belongs = false;
      const stays = turns.some((turn) => {
        // A call whose turn is not found could be of another session.
        if (!turn || !sessionIds.includes(turn.sessionId) || (scope?.userId !== undefined && turn.userId !== scope.userId) || (scope?.teamId !== undefined && (turn.teamId ?? "") !== scope.teamId)) return true;
        // A turn without a message in the store does not say whose it is.
        const said = store.l0IdsOfTurn(turn).flatMap((l0) => rows.get(l0) ?? []);
        belongs ||= said.length > 0;
        return said.some((r) => !rowMatchesIsolation(r, scope));
      });
      if (stays) continue;
      if (belongs) this.archive.userDeletes(id, key);
      else log.info(`device-capture: a deletion leaves the object of conversation=${id}: no message says whose it is`);
      await pause();
    }
  }

  /** The staged-part cleanup once at start and then every `everyMs` (a day); also finishes L0 that waited for an identity. */
  startRetention(everyMs = DAY_MS): void {
    const tick = () => void this.runRetention().then(() => this.requestDrain()).catch(() => undefined);
    tick();
    this.timer = setInterval(tick, everyMs);
    this.timer.unref?.();
    // Work that a block held back (no identity yet, Langfuse down, a busy store) runs again with no upload to ask for it.
    this.tickTimer = setInterval(() => this.requestDrain(), DRAIN_TICK_MS);
    this.tickTimer.unref?.();
  }

  /** No new step starts after this. Resolves when the work that runs now has ended, so that the store can close. */
  async stop(): Promise<void> {
    this.conversations?.stop();
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    await Promise.allSettled([this.drainRun, this.langfuseRun, this.archive?.idle(), ...this.locks.values()]);
    await this.buffer.close().catch(() => undefined);
  }
}
