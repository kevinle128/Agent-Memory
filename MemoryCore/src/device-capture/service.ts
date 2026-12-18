/**
 * Device capture: what the recorder of a device kept, stored plain (rows gzip) per session and turn, and the L0 rows made from it.
 *
 * A batch holds queue rows (numbered by the recorder) and turn marks (a turn ended for a key: an agent or a process, up to
 * a queue number). A turn is complete when its mark is here and every row up to its end number is here. Then the exchanges
 * of the turn are read (one builder per provider format) into its timeline, and the timeline gives the L0 rows, which are
 * written under ids that depend on the turn alone, so a second write of the same turn changes nothing.
 */

import { createHash } from "node:crypto";
import { buildTurnPayload, groupByExchange } from "./langfuse-trace.js";
import { buildTimeline, fillPendingFromNextTurn, isCompressedFrame, type TimelineItem } from "./timeline.js";
import type { LangfuseSender } from "./langfuse-export.js";
import { DeviceCaptureStore, LANGFUSE_MAX_TRIES, packRow, type CaptureRow, type CaptureTurnMark, type TurnRecord } from "./store.js";

export type { CaptureRow, CaptureTurnMark } from "./store.js";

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

export class CaptureError extends Error {
  constructor(
    readonly code: "bad_request" | "gap",
    message: string,
    readonly through?: number,
  ) {
    super(message);
  }
}

export interface DeviceCaptureDeps {
  store: DeviceCaptureStore;
  sink: L0Sink;
  /** The owner's default team, agent and task, or null when none is set (the L0 waits for it). */
  resolveIdentity(userId: string): Promise<{ teamId: string; agentId: string; taskId: string } | null>;
  /** After the L0 of a turn is written: the pipeline of L1 extraction is told, as for any other L0 write. */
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
/** A pass sends at most this many turns and this many bytes (the first turn of a pass goes whole, however large). */
const LANGFUSE_PASS_TURNS = 50;
const LANGFUSE_PASS_BYTES = 32 * 1024 * 1024;
/** After Langfuse could not be reached, no pass asks it again for this long. */
const LANGFUSE_BACKOFF_MS = 2 * 60_000;
const LANGFUSE_TICK_MS = 5 * 60_000;
/** One answer of history or export stays under this many bytes (the first turn goes whole, however large). */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

/** A remote URL or a folder path; longer values are not real. */
const MAX_GIT_VALUE = 2048;

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function validate(b: CaptureBatch): void {
  const bad = (why: string): never => {
    throw new CaptureError("bad_request", why);
  };
  if (!b || typeof b.batch_id !== "string" || b.batch_id.length === 0 || b.batch_id.length > 200) bad("batch_id");
  if (typeof b.stream_id !== "string" || b.stream_id.length === 0 || b.stream_id.length > 100) bad("stream_id");
  if (!isInt(b.from_seq) || !isInt(b.to_seq)) bad("range");
  if (!Array.isArray(b.rows) || b.rows.length > MAX_ROWS) bad("rows");
  if (!Array.isArray(b.turns) || b.turns.length > MAX_MARKS) bad("turns");
  for (const r of b.rows) {
    if (!r || !isInt(r.seq) || r.seq < 1 || !isInt(r.t) || typeof r.kind !== "string") bad("row");
    if (r.seq < b.from_seq || r.seq > b.to_seq) bad("row outside the range");
  }
  for (const m of b.turns) {
    if (!m || typeof m.turn_id !== "string" || m.turn_id.length > 100 || typeof m.session_id !== "string" || m.session_id.length > 200) bad("mark");
    if (!["claude", "codex", "agy"].includes(m.tool) || !isInt(m.end_seq) || !isInt(m.ended_at) || !m.key || (!m.key.agent && !isInt(m.key.pid))) bad("mark");
    if (m.injected != null && (typeof m.injected !== "string" || m.injected.length > 200_000)) bad("injected");
    for (const v of [m.git_remote, m.git_toplevel]) if (v != null && (typeof v !== "string" || v.length > MAX_GIT_VALUE)) bad("git identity");
  }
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

  constructor(private readonly d: DeviceCaptureDeps) {}

  /** Stores a batch and answers. Its L0 and Langfuse work runs afterwards in the drain. Throws CaptureError for a bad batch or a gap. */
  async ingest(device: { deviceId: string; userId: string }, batch: CaptureBatch, meta?: CaptureReceiveMeta): Promise<{ duplicate: boolean; stored: number; turnsCompleted: number; through: number }> {
    const { store, log } = this.d;
    const id = device.deviceId;
    const named = `device=${id} stream=${String(batch?.stream_id).slice(0, 100)} batch=${String(batch?.batch_id).slice(0, 100)}`;
    try {
      validate(batch);
    } catch (e) {
      if (e instanceof CaptureError) log.warn(`device-capture: refused ${named} reason=${e.message}`);
      throw e;
    }
    const early = this.checkNew(id, batch, named);
    if (early) return early;
    const started = performance.now();
    // Compressed before the transaction opens, so the write lock is not held while zlib runs.
    const bodies = await Promise.all(batch.rows.map(packRow));
    // The same batch can arrive twice while this one compresses (a retry after a timeout): look again before the write.
    const late = this.checkNew(id, batch, named);
    if (late) return late;
    const result = store.insertBatch({ deviceId: id, userId: device.userId, streamId: batch.stream_id, batchId: batch.batch_id, fromSeq: batch.from_seq, toSeq: batch.to_seq, rows: batch.rows, bodies, marks: batch.turns, now: this.d.now() });
    if (result.missing > 0) log.warn(`device-capture: hole device=${id} stream=${batch.stream_id} range=${batch.from_seq}-${batch.to_seq} missing=${result.missing}`);
    log.info(`device-capture: stored batch device=${id} stream=${batch.stream_id} range=${batch.from_seq}-${batch.to_seq} rows=${batch.rows.length} marks=${batch.turns.length} through=${result.through} completed=${result.completedCount} ms=${Math.round(performance.now() - started)}${meta ? ` bytes=${meta.wireBytes} decoded=${meta.decodedBytes} receive_ms=${meta.receiveMs}` : ""}`);
    // The turns this batch completed are already stored complete; the drain writes their L0 after the reply.
    // Every accepted upload also retries the turns that waited (no identity yet, a busy store).
    this.requestDrain();
    return { duplicate: false, stored: result.stored, turnsCompleted: result.completedCount, through: result.through };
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
    let done = 0;
    let unresolved = 0;
    for (;;) {
      const page = this.d.store.turnsWithoutL0(200, unresolved);
      if (page.length === 0) return done;
      for (const turn of page) {
        if (await this.writeL0(turn).catch((e: Error) => (this.d.log.warn(`device-capture: L0 of a turn failed: ${e.name}`), false))) done += 1;
        else unresolved += 1;
        await new Promise<void>((r) => setImmediate(r));
      }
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

  private async writeL0(turn: TurnRecord): Promise<boolean> {
    const key = turnKey(turn);
    if (this.inFlight.has(key)) return false;
    this.inFlight.add(key);
    try {
      return await this.writeL0Once(turn);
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

  private async writeL0Once(turn: TurnRecord): Promise<boolean> {
    const { store, sink } = this.d;
    // Another caller may have finished this turn since the list was read.
    if (store.isL0Done(turn)) return false;
    const identity = await this.d.resolveIdentity(turn.userId);
    if (!identity) return false;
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
    store.setL0(turn, messages.map((_, i) => l0Id(turn.deviceId, turn.streamId, turn.sessionId, turn.turnId, i)));
    const rounds = messages.filter((m) => m.role === "user").length;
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

  /** Turns of the owner from `offset`, until `maxBytes` of answer (the first turn always goes): the next offset, or null at the end. */
  private async page(userId: string, o: { offset: number; limit: number; maxBytes: number; sessionId?: string; turnId?: string }) {
    const turns: { turn_id: string; stream_id: string; session_id: string; tool: string; ended_at: number; recorded: boolean; rows: CaptureRow[] }[] = [];
    let bytes = 0;
    let taken = 0;
    for (;;) {
      const batch = this.d.store.turnsOf(userId, 25, o.offset + taken, { sessionId: o.sessionId, turnId: o.turnId });
      if (batch.length === 0) return { turns, next: null as number | null };
      for (const t of batch) {
        if (turns.length >= o.limit) return { turns, next: o.offset + taken };
        const item = { turn_id: t.turnId, stream_id: t.streamId, session_id: t.sessionId, tool: t.tool, ended_at: t.endedAt, recorded: t.recorded, rows: await this.d.store.rowsOfTurnFor(userId, t) };
        const size = JSON.stringify(item).length;
        if (turns.length > 0 && bytes + size > o.maxBytes) return { turns, next: o.offset + taken };
        turns.push(item);
        bytes += size;
        taken += 1;
      }
    }
  }

  async history(userId: string, q: { limit: number; offset: number; sessionId?: string; turnId?: string; maxBytes?: number }) {
    const out = await this.page(userId, { offset: Math.max(q.offset, 0), limit: Math.min(Math.max(q.limit, 1), 200), maxBytes: q.maxBytes ?? MAX_REPLY_BYTES, sessionId: q.sessionId, turnId: q.turnId });
    return { turns: out.turns, next_offset: out.next };
  }

  /** The owner's turns as JSON lines, newest first, one page at a time (follow `next_offset`). */
  async exportAll(userId: string, q: { offset: number; maxBytes?: number }): Promise<{ lines: string[]; next_offset: number | null }> {
    const out = await this.page(userId, { offset: Math.max(q.offset, 0), limit: 200, maxBytes: q.maxBytes ?? MAX_REPLY_BYTES });
    return { lines: out.turns.map((t) => JSON.stringify(t)), next_offset: out.next };
  }

  /** The end time of the oldest stored turn of the owner (for the Panel), or null. */
  oldestTurnAt(userId: string): number | null {
    return this.d.store.oldestTurnAt(userId);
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
