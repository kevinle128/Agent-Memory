/**
 * Device capture: what the recorder of a device kept, stored plain (rows gzip) per session and turn, and the L0 rows made from it.
 *
 * A batch holds queue rows (numbered by the recorder) and turn marks (a turn ended for a key: an agent or a process, up to
 * a queue number). A turn is complete when its mark is here and every row up to its end number is here. Then the exchanges
 * of the turn are read (one builder per provider format) into its timeline, and the timeline gives the L0 rows, which are
 * written under ids that depend on the turn alone, so a second write of the same turn changes nothing.
 */

import { createHash } from "node:crypto";
import { resolveCaptureBodyLimits } from "../utils/env-config.js";
import { buildTurnPayload, groupByExchange } from "./langfuse-trace.js";
import { buildTimeline, fillPendingFromNextTurn, isCompressedFrame, type TimelineItem } from "./timeline.js";
import type { LangfuseSender } from "./langfuse-export.js";
import type { IdentityResult, TaskClaim } from "./identity.js";
import type { Provisioner } from "./default-agent.js";
import { readScope, type ReadAccessDeps, type ReadScope, type Viewer } from "./read-access.js";
import { DEFAULT_TASK_SENTINEL } from "../metadata/types.js";
import { DeviceCaptureStore, LANGFUSE_MAX_TRIES, packRow, type CaptureRow, type CaptureTurnMark, type PartsRef, type TurnRecord } from "./store.js";

export type { CaptureRow, CaptureTurnMark, PartsRef } from "./store.js";

/** What the HTTP layer measured while it read the upload: it goes to the log line of the batch. */
export interface CaptureReceiveMeta {
  wireBytes: number;
  decodedBytes: number;
  receiveMs: number;
}

export interface CaptureBatch {
  batch_id: string;
  stream_id: string;
  from_seq: number;
  to_seq: number;
  rows: CaptureRow[];
  turns: CaptureTurnMark[];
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
    readonly code: "bad_request" | "gap" | "parts_missing" | "too_large",
    message: string,
    readonly through?: number,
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
  /** After the L0 of a turn is written: the pipeline of L1 extraction is told, as for any other L0 write. `rounds` counts only the new ones. */
  afterL0?(info: { sessionId: string; teamId: string; agentId: string; userId: string; rounds: number }): Promise<void>;
  now(): number;
  log: { info(msg: string): void; warn(msg: string): void };
  /** Turns per retention step (1000). */
  retentionBatch?: number;
  /** Sends each completed turn to Langfuse as it was received. Without it nothing is sent. */
  langfuse?: LangfuseSender;
}

const MAX_ROWS = 5000;
const MAX_MARKS = 500;
const DAY_MS = 86_400_000;
/** A provisioning job that has not started within this time is dropped with its key. */
const JOB_MAX_WAIT_MS = 2 * 60_000;
/** A pass sends at most this many turns and this many bytes (the first turn of a pass goes whole, however large). */
const LANGFUSE_PASS_TURNS = 50;
const LANGFUSE_PASS_BYTES = 32 * 1024 * 1024;
/** After Langfuse could not be reached, no pass asks it again for this long. */
const LANGFUSE_BACKOFF_MS = 2 * 60_000;
const LANGFUSE_TICK_MS = 5 * 60_000;
/** One answer of history or export stays under this many bytes (the first turn goes whole, however large). */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

/** The largest row or mark text Core rebuilds from parts: the decoded limit of one capture request. */
const MAX_ROW_BYTES = resolveCaptureBodyLimits().decoded;
/**
 * The largest part the plugin sends, and the most parts one cut can have (at its smallest part size, 16 KiB). The plugin never cuts
 * inside a UTF-8 character, so a part that is not the last can hold up to 3 bytes less.
 */
const PART_MAX_BYTES = 256 * 1024;
const PARTS_MAX = Math.ceil(MAX_ROW_BYTES / (16 * 1024 - 3));
/** A batch that carries a reference stays small: the value it points to is not in the request. */
const REF_BATCH_MAX_DECODED = 1024 * 1024;
const MAX_INJECTED_CHARS = 200_000;
/** Staged parts that no batch used are dropped after this long. */
const PART_TTL_MS = 86_400_000;
const UPLOAD_ID = /^[A-Za-z0-9-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** A remote URL or a folder path; longer values are not real. */
const MAX_GIT_VALUE = 2048;

/** Safe integers only: past 2^53 `n + 1 === n`, and the stream cursor walk in the store would never end. */
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function checkRef(p: unknown, maxSize: number, bad: (why: string) => never): PartsRef {
  const r = p as Partial<PartsRef> | null;
  if (!r || typeof r !== "object" || typeof r.upload_id !== "string" || !UPLOAD_ID.test(r.upload_id) || typeof r.sha256 !== "string" || !SHA256.test(r.sha256)) bad("parts");
  if (!isInt(r!.size) || r!.size < 1 || r!.size > maxSize || !isInt(r!.total) || r!.total < 1 || r!.total > PARTS_MAX || r!.total > r!.size) bad("parts");
  return r as PartsRef;
}

function validateRow(r: CaptureRow, b: { from_seq: number; to_seq: number }, bad: (why: string) => never): void {
  if (!r || !isInt(r.seq) || r.seq < 1 || !isInt(r.t) || typeof r.kind !== "string") bad("row");
  if (r.seq < b.from_seq || r.seq > b.to_seq) bad("row outside the range");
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
      refs.push({ ref: checkRef(r.parts, MAX_ROW_BYTES, bad), seq: r.seq, row: true });
    } else validateRow(r, b, bad);
  }
  for (const m of b.turns) {
    if (!m || typeof m.turn_id !== "string" || m.turn_id.length > 100 || typeof m.session_id !== "string" || m.session_id.length > 200) bad("mark");
    if (!["claude", "codex", "agy"].includes(m.tool) || !isInt(m.end_seq) || !isInt(m.ended_at) || !m.key || (!m.key.agent && !isInt(m.key.pid))) bad("mark");
    if (m.task_id !== undefined && m.task_id !== null && (typeof m.task_id !== "string" || m.task_id.length > 100)) bad("task_id");
    if (m.injected != null && typeof m.injected === "object") {
      // Text of 200,000 characters is at most 600,000 bytes in UTF-8.
      if (Object.keys(m.injected).length !== 1) bad("injected");
      refs.push({ ref: checkRef(m.injected.parts, MAX_INJECTED_CHARS * 3, bad), seq: m.end_seq, row: false });
    } else if (m.injected != null && (typeof m.injected !== "string" || m.injected.length > MAX_INJECTED_CHARS)) bad("injected");
    for (const v of [m.git_remote, m.git_toplevel]) if (v != null && (typeof v !== "string" || v.length > MAX_GIT_VALUE)) bad("git identity");
  }
  if (refs.length > 1) bad("one reference per batch");
  return refs[0] ?? null;
}

const turnKey = (t: TurnRecord) => `${t.deviceId}\u0000${t.streamId}\u0000${t.turnId}`;

const l0Id = (device: string, stream: string, session: string, turn: string, index: number) =>
  `l0-${createHash("sha256").update(`${device}\u0000${stream}\u0000${session}\u0000${turn}\u0000${index}`).digest("hex").slice(0, 40)}`;

export class DeviceCaptureService {
  private timer: NodeJS.Timeout | undefined;
  /** Turns whose L0 is being written now: a second writer (an upload, the retry tick) skips them. */
  private readonly inFlight = new Set<string>();
  private langfuseTimer: NodeJS.Timeout | undefined;
  /** The pass that runs now: a second ask joins it instead of starting another. */
  private langfuseRun: Promise<void> | undefined;
  private langfuseBlockedUntil = 0;
  /** The drain that runs now, and whether it is asked for again while it runs. */
  private drainRun: Promise<void> | undefined;
  private drainAgain = false;
  /** Sockets already reported as unreadable (device, stream, exchange, reason): each is logged once. */
  private readonly reportedSockets = new Set<string>();
  /** The uploader's key and the turns of its last upload, per user, until the drain has made the user's default agents. Memory only. */
  private readonly jobs = new Map<string, { userKey: string; serviceId: string; turns: TurnRecord[]; at: number }>();
  /** Identity per user and task team for the pass that runs now: one lookup, not one per turn. */
  private identities = new Map<string, Promise<IdentityResult>>();

  constructor(private readonly d: DeviceCaptureDeps) {}

  /** Stores a batch and answers. Its L0 and Langfuse work runs afterwards in the drain. Throws CaptureError for a bad batch or a gap. */
  async ingest(device: { deviceId: string; userId: string }, batch: CaptureBatch, meta?: CaptureReceiveMeta, caller?: { userKey: string; serviceId: string }): Promise<{ duplicate: boolean; stored: number; turnsCompleted: number; through: number }> {
    const { store, log } = this.d;
    const id = device.deviceId;
    const named = `device=${id} stream=${String(batch?.stream_id).slice(0, 100)} batch=${String(batch?.batch_id).slice(0, 100)}`;
    let ref: ReturnType<typeof validate>;
    try {
      ref = validate(batch);
    } catch (e) {
      if (e instanceof CaptureError) log.warn(`device-capture: refused ${named} reason=${e.message}`);
      throw e;
    }
    const early = this.checkNew(id, batch, named);
    if (early) return early;
    const started = performance.now();
    if (ref && meta && meta.decodedBytes > REF_BATCH_MAX_DECODED) this.refuse("too_large", named, "a batch with a reference must be small");
    // Compressed before the transaction opens, so the write lock is not held while zlib runs. A reference has no body yet.
    let rows = batch.rows;
    let marks = batch.turns;
    const bodies = await Promise.all(rows.map((r) => (r.parts ? Buffer.alloc(0) : packRow(r))));
    if (ref) {
      // One value is rebuilt per batch, so memory holds at most that value plus a small request.
      const text = this.rebuild(id, batch.stream_id, ref, named);
      if (ref.row) {
        const row = this.parseRebuilt(text, ref.seq, batch, named);
        const at = rows.findIndex((r) => r.parts);
        bodies[at] = await packRow(row);
        // Only the columns the store reads stay: the body string is dropped with the rest.
        rows = rows.map((r, i) => (i === at ? { seq: row.seq, t: row.t, kind: row.kind, tool: row.tool, ex: row.ex, agent: row.agent, pid: row.pid } : r));
      } else {
        if (text.length > MAX_INJECTED_CHARS) this.refuse("bad_request", named, "injected");
        marks = marks.map((m) => (m.injected && typeof m.injected === "object" ? { ...m, injected: text } : m));
      }
    }
    // The same batch can arrive twice while this one compresses (a retry after a timeout): look again before the write.
    const late = this.checkNew(id, batch, named);
    if (late) return late;
    const result = store.insertBatch({ deviceId: id, userId: device.userId, streamId: batch.stream_id, batchId: batch.batch_id, fromSeq: batch.from_seq, toSeq: batch.to_seq, rows, bodies, marks, now: this.d.now(), usedUploads: ref ? [{ seq: ref.seq, uploadId: ref.ref.upload_id }] : [] });
    if (result.missing > 0) log.warn(`device-capture: hole device=${id} stream=${batch.stream_id} range=${batch.from_seq}-${batch.to_seq} missing=${result.missing}`);
    log.info(`device-capture: stored batch device=${id} stream=${batch.stream_id} range=${batch.from_seq}-${batch.to_seq} rows=${rows.length} marks=${marks.length}${ref ? " parts=1" : ""} through=${result.through} completed=${result.completedCount} ms=${Math.round(performance.now() - started)}${meta ? ` bytes=${meta.wireBytes} decoded=${meta.decodedBytes} receive_ms=${meta.receiveMs}` : ""}`);
    // The turns this batch completed are already stored complete; the drain writes their L0 after the reply.
    if (caller && this.d.provisioner && result.completed.length > 0) {
      const waiting = this.jobs.get(device.userId);
      this.jobs.set(device.userId, { ...caller, turns: [...(waiting?.turns ?? []), ...result.completed], at: this.d.now() });
    }
    // Every accepted upload also retries the turns that waited (no identity yet, a busy store).
    this.requestDrain();
    return { duplicate: false, stored: result.stored, turnsCompleted: result.completedCount, through: result.through };
  }

  private refuse(code: CaptureError["code"], named: string, why: string): never {
    this.d.log.warn(`device-capture: refused ${named} reason=${code}: ${why}`);
    throw new CaptureError(code, why);
  }

  /**
   * The text of a staged cut, joined and checked. Nothing is read from the bodies until SQL says the parts are all there and add up
   * to the size the reference states, so a reference that understates its size cannot make Core read more than it admits.
   */
  private rebuild(id: string, stream: string, { ref, seq }: { ref: PartsRef; seq: number }, named: string): string {
    const { store } = this.d;
    const s = store.partStats(id, stream, seq, ref.upload_id, ref.sha256, ref.total);
    // Parts of an earlier cut under this id (another hash or total) would block the resend forever, since a put part is kept: drop them.
    if (s.bad > 0) {
      store.deleteUpload(id, stream, seq, ref.upload_id);
      this.refuse("parts_missing", named, "the staged parts do not match the reference");
    }
    // Every part left has this total and an index below it, so the cut is whole when the count is. Parts may still be on their way: nothing is deleted.
    if (s.n !== ref.total || s.minIdx !== 0 || s.maxIdx !== ref.total - 1) this.refuse("parts_missing", named, `${s.n} of ${ref.total} parts are staged`);
    if (s.bytes !== ref.size) {
      store.deleteUpload(id, stream, seq, ref.upload_id);
      this.refuse("parts_missing", named, "the staged parts do not match the reference");
    }
    const text = store.partsOf(id, stream, seq, ref.upload_id).join("");
    if (createHash("sha256").update(text).digest("hex") !== ref.sha256) {
      store.deleteUpload(id, stream, seq, ref.upload_id);
      this.refuse("parts_missing", named, "the staged parts do not match the hash");
    }
    return text;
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
      validateRow(row, batch, (why) => {
        throw new CaptureError("bad_request", why);
      });
    } catch (e) {
      return this.refuse("bad_request", named, (e as Error).message);
    }
    return row;
  }

  /** Stages one part of a value that is too large for one request. A part that was put already is a no-op. */
  ingestPart(device: { deviceId: string }, p: CapturePart): void {
    const bad = (why: string): never => {
      throw new CaptureError("bad_request", why);
    };
    if (!p || typeof p.stream_id !== "string" || p.stream_id.length === 0 || p.stream_id.length > 100) bad("stream_id");
    // A mark whose turn ended before the first row has number 0.
    if (!isInt(p.seq)) bad("seq");
    if (typeof p.upload_id !== "string" || !UPLOAD_ID.test(p.upload_id)) bad("upload_id");
    if (typeof p.sha256 !== "string" || !SHA256.test(p.sha256)) bad("sha256");
    if (!isInt(p.total) || p.total < 1 || p.total > PARTS_MAX) bad("total");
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
   * Writes the L0 of complete turns that have none yet, one turn at a time with a yield in between, so a long backlog never
   * blocks the event loop for more than one turn. A turn that cannot be finished now (no identity, a busy store) is paged
   * past, so it never hides a later turn that can be. Returns how many turns it finished.
   */
  async retryPending(): Promise<number> {
    await this.buildTimelines();
    await this.resolveTurns();
    let done = 0;
    let last: TurnRecord | null = null;
    const withoutIdentity = new Map<string, { userId: string; reason: string; turns: number }>();
    try {
      for (;;) {
        const page = this.d.store.turnsWithoutL0(200, last);
        if (page.length === 0) break;
        for (const turn of page) {
          if (await this.writeL0(turn, withoutIdentity).catch((e: Error) => (this.d.log.warn(`device-capture: L0 of a turn failed: ${e.name}`), false))) done += 1;
          await new Promise<void>((r) => setImmediate(r));
        }
        last = page.at(-1)!;
      }
    } finally {
      for (const n of withoutIdentity.values()) this.d.log.warn(`device-capture: no L0 identity user=${n.userId} reason=${n.reason} turns=${n.turns}`);
      this.identities.clear();
    }
    return done;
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
   * Sets the task and the team of every complete turn that has none, oldest first. The task is the mark's claim when the
   * session was bound to it at the turn's end; otherwise there is none. A turn is done whatever the outcome, so a user with
   * several teams is not looked at again. A lookup that fails stops the pass; the next drain starts there.
   */
  async resolveTurns(): Promise<number> {
    const { store, log } = this.d;
    let resolved = 0;
    const refused = new Map<string, number>();
    try {
      for (;;) {
        const page = store.turnsWithoutResolve(200);
        if (page.length === 0) break;
        for (const turn of page) {
          try {
            if ((await this.resolveTurn(turn)).refused) refused.set(turn.userId, (refused.get(turn.userId) ?? 0) + 1);
          } catch (e) {
            log.warn(`device-capture: task of a turn failed: ${(e as Error).name}`);
            return resolved;
          }
          resolved += 1;
          await new Promise<void>((r) => setImmediate(r));
        }
      }
    } finally {
      for (const [userId, n] of refused) log.warn(`device-capture: task claim not accepted user=${userId} reason=task_not_bound turns=${n}`);
    }
    return resolved;
  }

  private async resolveTurn(turn: TurnRecord): Promise<{ refused: boolean }> {
    const checked = this.d.checkTask
      ? await this.d.checkTask({ sessionId: turn.sessionId, userId: turn.userId, endedAt: turn.endedAt, claim: turn.taskClaim, kind: turn.taskClaimKind })
      : { taskId: null, teamId: null, refused: turn.taskClaimKind === "id" };
    const who = await this.identityOf(turn.userId, checked.taskId ? checked.teamId : null);
    this.d.store.setTaskAndTeam(turn, checked.taskId, who.teamId);
    return { refused: checked.refused };
  }

  /** Makes the default agents of the users who uploaded, before any backlog work, then forgets their keys. */
  private async runJobs(): Promise<void> {
    const { log } = this.d;
    const jobs = [...this.jobs.entries()];
    this.jobs.clear();
    for (const [userId, job] of jobs) {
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
   * Builds the timeline of every complete turn that has none, one turn at a time with a yield in between. A key's turns go in
   * order. A read error on the rows of a turn stores an unreadable item for it, so it does not hold back the turns behind it;
   * a failed write stops the pass (the next drain starts there). Returns how many turns it built.
   */
  async buildTimelines(): Promise<number> {
    const { store, log } = this.d;
    let built = 0;
    let failed = 0;
    for (;;) {
      const page = store.turnsWithoutTimeline(200);
      if (page.length === 0) break;
      for (const turn of page) {
        try {
          failed += await this.buildTimelineOf(turn);
        } catch (e) {
          log.warn(`device-capture: timeline of a turn failed: ${(e as Error).name}`);
          return built;
        }
        built += 1;
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    if (built > 0) log.info(`device-capture: timelines built=${built} unreadable_requests=${failed}`);
    return built;
  }

  /** Builds and stores one turn's timeline. Returns the count of exchanges it could not read. */
  private async buildTimelineOf(turn: TurnRecord): Promise<number> {
    const { store, log } = this.d;
    let rows: CaptureRow[];
    try {
      rows = await this.rowsForTurn(turn);
    } catch (e) {
      // Rows that cannot be opened stay so; the turn gets a mark of it and the turns behind it go on.
      log.warn(`device-capture: rows of a turn are unreadable device=${turn.deviceId} stream=${turn.streamId} turn=${turn.turnId}: ${(e as Error).name}`);
      const item: TimelineItem = { id: "s0.0", type: "error", ts: turn.endedAt, status: "unreadable", text: "unreadable request" };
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
    const filled = before ? fillPendingFromNextTurn(store.itemsOf(before), rows) : null;
    store.setTimeline(turn, built.items, before && filled ? { turn: before, items: filled } : undefined);
    return built.failed;
  }

  // ── background drain ─────────────────────────────────────────────────────────────────────────

  private requestDrain(): void {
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
    } while (this.drainAgain);
    if (turns > 0) this.d.log.info(`device-capture: drain finished turns=${turns} ms=${Math.round(performance.now() - started)}`);
  }

  /** Resolves when the drain that an earlier ingest asked for has finished (for tests). */
  async settle(): Promise<void> {
    await new Promise<void>((r) => setImmediate(r));
    while (this.drainRun) await this.drainRun;
  }

  private async writeL0(turn: TurnRecord, without: Map<string, { userId: string; reason: string; turns: number }>): Promise<boolean> {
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
  private async rowsForTurn(turn: TurnRecord): Promise<CaptureRow[]> {
    const { store } = this.d;
    const turnRows = await store.rowsOfTurn(turn, turn.startSeq);
    // Only frames packed with a shared deflate context need the socket's earlier frames; decoded messages and plain frames stand alone.
    const sockets = [...new Set(turnRows.filter((r) => r.kind === "ws-frame" && !r.undecoded && r.ex && isCompressedFrame(r)).map((r) => r.ex!))];
    const earlier = await store.rowsOfExchanges(turn, sockets, turn.startSeq);
    return earlier.length > 0 ? [...earlier, ...turnRows] : turnRows;
  }

  private async writeL0Once(turn: TurnRecord, without: Map<string, { userId: string; reason: string; turns: number }>): Promise<boolean> {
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
      return false;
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
    if (messages.length > 0) {
      const base = turn.endedAt - messages.length;
      await sink.upsert(
        messages.map((m, i) => ({
          id: l0Id(turn.deviceId, turn.streamId, turn.sessionId, turn.turnId, i),
          sessionKey: turn.sessionId, sessionId: turn.sessionId, teamId: identity.teamId, userId: turn.userId, agentId: identity.agentId, taskId: identity.taskId,
          role: m.role, messageText: m.content, recordedAt: new Date(base + i).toISOString(), timestamp: base + i,
          ...(turn.project ? { projectKey: turn.project.key, projectHash: turn.project.hash, ...(turn.project.name ? { projectName: turn.project.name } : {}) } : {}),
        })),
      );
    }
    const total = messages.filter((m) => m.role === "user").length;
    // A late reply that reopened the turn meanwhile leaves it pending: the next pass writes it with the reply.
    if (!store.setL0(turn, messages.map((_, i) => l0Id(turn.deviceId, turn.streamId, turn.sessionId, turn.turnId, i)), total)) return false;
    // A turn written again (a late reply reopened it) tells the pipeline only the rounds it did not tell before.
    const rounds = total - turn.l0Rounds;
    if (rounds > 0) await this.d.afterL0?.({ sessionId: turn.sessionId, teamId: identity.teamId, agentId: identity.agentId, userId: turn.userId, rounds }).catch(() => undefined);
    return true;
  }

  // ── Langfuse export ──────────────────────────────────────────────────────────────────────────

  /**
   * Sends complete turns that Langfuse does not have yet, oldest first, one at a time. It does not depend on the L0 or on the
   * owner's session default. A pass that is asked while one runs joins the running one. Resolves when the pass is over.
   */
  exportPass(): Promise<void> {
    if (!this.d.langfuse) return Promise.resolve();
    this.langfuseRun ??= this.runLangfuse(this.d.langfuse).finally(() => {
      this.langfuseRun = undefined;
    });
    return this.langfuseRun;
  }

  private async runLangfuse(sender: LangfuseSender): Promise<void> {
    const { store, log } = this.d;
    try {
      if (this.d.now() < this.langfuseBlockedUntil) return;
      let tried = 0;
      let bytes = 0;
      for (const turn of store.turnsWithoutLangfuse(LANGFUSE_PASS_TURNS, this.d.now())) {
        let json: string;
        try {
          json = (await buildTurnPayload(turn, groupByExchange(await this.rowsForTurn(turn)))).json;
        } catch (e) {
          // Rows that cannot be opened stay unreadable: it counts like a refusal.
          this.refused(turn, 0, `unreadable: ${(e as Error).name}`);
          continue;
        }
        if (tried > 0 && bytes + json.length > LANGFUSE_PASS_BYTES) break;
        tried += 1;
        bytes += json.length;
        const r = await sender.send(json);
        if (r.outcome === "sent") store.setLangfuseDone(turn);
        else if (r.outcome === "permanent") this.refused(turn, json.length, `HTTP ${r.status}`);
        else {
          // Langfuse is down or the keys are wrong: nothing is lost, the turn waits and no try is counted.
          const next = this.d.now() + LANGFUSE_BACKOFF_MS;
          store.deferLangfuse(turn, next);
          this.langfuseBlockedUntil = next;
          log.warn(`device-capture: Langfuse export waits (${r.status ? `HTTP ${r.status}` : (r.error ?? "error")})`);
          break;
        }
      }
    } catch (e) {
      log.warn(`device-capture: Langfuse export failed: ${(e as Error).name}`);
    }
  }

  private refused(turn: TurnRecord, size: number, why: string): void {
    const tries = this.d.store.addLangfuseTry(turn);
    if (tries >= LANGFUSE_MAX_TRIES) this.d.log.warn(`device-capture: Langfuse refused turn ${turn.turnId} ${tries} times (${why}, ${size} bytes); it is not sent again`);
  }

  // ── reads: the owner's ───────────────────────────────────────────────────────────────────────

  /** Turns of the owner inside `scope` from `offset`, until `maxBytes` of answer (the first turn always goes): the next offset, or null at the end. */
  private async page(userId: string, scope: ReadScope, o: { offset: number; limit: number; maxBytes: number; withRows: boolean; sessionId?: string; turnId?: string }) {
    const turns: { turn_id: string; stream_id: string; session_id: string; tool: string; ended_at: number; recorded: boolean; task_id: string | null; team_id: string | null; items: TimelineItem[]; rows?: CaptureRow[] }[] = [];
    let bytes = 0;
    let taken = 0;
    for (;;) {
      const batch = this.d.store.turnsOf(userId, 25, o.offset + taken, { sessionId: o.sessionId, turnId: o.turnId, scope });
      if (batch.length === 0) return { turns, next: null as number | null };
      for (const t of batch) {
        if (turns.length >= o.limit) return { turns, next: o.offset + taken };
        const item = { turn_id: t.turnId, stream_id: t.streamId, session_id: t.sessionId, tool: t.tool, ended_at: t.endedAt, recorded: t.recorded, task_id: t.taskId, team_id: t.teamId, items: this.d.store.itemsOf(t), ...(o.withRows ? { rows: await this.d.store.rowsOfTurnFor(userId, t) } : {}) };
        const size = JSON.stringify(item).length;
        if (turns.length > 0 && bytes + size > o.maxBytes) return { turns, next: o.offset + taken };
        turns.push(item);
        bytes += size;
        taken += 1;
      }
    }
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

  /** The end time of the oldest stored turn of the owner inside the scope (for the Panel), or null. */
  oldestTurnAt(userId: string, scope: ReadScope): number | null {
    return this.d.store.oldestTurnAt(userId, scope);
  }

  /** What `viewer` may read of `ownerId`'s turns: the scope, or "forbidden". `roleOf` reads the live team membership. */
  readScope(viewer: Viewer, ownerId: string, taskId: string, roleOf: ReadAccessDeps["roleOf"]): Promise<ReadScope | "forbidden"> {
    return readScope(viewer, ownerId, taskId, { roleOf, teamIdsOf: (u, t) => this.d.store.teamIdsOf(u, t) });
  }

  // ── retention ────────────────────────────────────────────────────────────────────────────────

  /** Four calendar months before now, in UTC. */
  cutoff(): number {
    const d = new Date(this.d.now());
    d.setUTCMonth(d.getUTCMonth() - 4);
    return d.getTime();
  }

  /**
   * Deletes turns that ended more than four months ago, `retentionBatch` at a time: the L0 rows first, then the history, the
   * turn and its links in one transaction. A failure stops the run with the turn still whole; the next run starts there.
   */
  async runRetention(): Promise<{ turns: number; rows: number; ok: boolean }> {
    const { store, sink } = this.d;
    const cutoff = this.cutoff();
    const batch = this.d.retentionBatch ?? 1000;
    let turns = 0;
    let rows = 0;
    try {
      for (;;) {
        const expired = store.expiredTurns(cutoff, batch);
        if (expired.length === 0) break;
        for (const t of expired) {
          const ids = store.l0IdsOfTurn(t);
          if (ids.length > 0) await sink.deleteIds(ids);
          rows += store.deleteTurn(t);
          turns += 1;
        }
      }
      rows += store.deleteRowsBefore(cutoff);
      store.deleteBatchesBefore(cutoff);
      store.deletePartsBefore(this.d.now() - PART_TTL_MS);
      if (turns > 0 || rows > 0) this.d.log.info(`device-capture: retention removed ${turns} turns and ${rows} rows`);
      return { turns, rows, ok: true };
    } catch (error) {
      this.d.log.warn(`device-capture: retention failed (${(error as Error).name}); it runs again at the next step`);
      return { turns, rows, ok: false };
    }
  }

  /** Retention once at start and then every `everyMs` (a day); also finishes L0 that waited for an identity. */
  startRetention(everyMs = DAY_MS): void {
    const tick = () => void this.runRetention().then(() => this.requestDrain()).catch(() => undefined);
    tick();
    this.timer = setInterval(tick, everyMs);
    this.timer.unref?.();
    if (this.d.langfuse) {
      // Turns that no upload comes to send still go up.
      this.langfuseTimer = setInterval(() => this.requestDrain(), LANGFUSE_TICK_MS);
      this.langfuseTimer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.langfuseTimer) clearInterval(this.langfuseTimer);
    this.langfuseTimer = undefined;
  }
}
