/**
 * The move of a quiet session and its way back. The move: the pieces of its conversation and the raw rows of its calls go
 * into one object, after Langfuse is proved to hold what Core holds. The object store and Langfuse are asked with no lock
 * held, so chats go on; the one transaction of the move reads everything again, and any change ends the move with nothing
 * done. The way back begins with a chat of the session: the text comes from the object, or from Langfuse when the store
 * says that it has no such object, and the chat that waits for it goes on where the session was.
 */

import { hash } from "node:crypto";
import { hashOfRows, openSession, packSession, proofOfPieces, type ArchivedRow, type SessionObject } from "./archive-object.js";
import { conversationProof, type ProvedCall } from "./conversation-proof.js";
import { readCallRecord, readCallRecords, readConversation, type LangfuseConnection } from "./langfuse-client.js";
import { callRecordId, conversationRecordId, conversationTraceId, pause } from "./langfuse-trace.js";
import { asRecord, parseJson, str } from "./parse.js";
import type { ObjectStore } from "./s3-client.js";
import type { CaptureRow, DeviceCaptureStore, ConversationKey, ExchangeRows, KeptConversations, MoveCandidate, NumberedCall, RowRef } from "./store.js";
import { socketMessages } from "./timeline.js";

const DAY_MS = 86_400_000;
/** How long an object stays in the store after its session moved there. */
const OBJECT_DAYS = 30;
/** After a text did not come back, it is asked for again after this time, then after twice the time, up to an hour. */
const FIRST_WAIT_MS = 60_000;
const MAX_WAIT_MS = 3_600_000;
/** Conversations read at once by the daily look at the names in the store. */
const PAGE = 500;
/** Call records asked with one question. */
const ASK_CALLS = 50;

/** The day of `t`, as YYYYMMDD in Saigon. */
export function dayOf(t: number): number {
  const d = new Date(t + 7 * 3_600_000);
  return d.getUTCFullYear() * 10_000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/** The name of the object of a session: the same for every move of it. */
const objectPath = (prefix: string, k: ConversationKey): string => `${prefix}/${hash("sha256", JSON.stringify([k.userId, k.teamId, k.tool, k.sessionId, k.subagentId]), "hex")}`;

/** The rows of an object as groups to remove: the list comes from the object each time, so each row goes by itself. */
const groupsOfObject = (rows: ArchivedRow[]): RowRef[][] => rows.map((r) => [r]).reverse();

const rowKey = (r: RowRef) => `${r.deviceId}\u0000${r.streamId}\u0000${r.seq}`;

/** What must be equal between what went into an object and what comes out of it. */
const contentOf = (o: Omit<SessionObject, "cursor">) => JSON.stringify([o.pieces.map((p) => [p.n, p.at, p.text.length]), proofOfPieces(o.pieces), hashOfRows(o.rows)]);

const recordOf = (c: NumberedCall) => ({ traceId: c.traceId, id: callRecordId(c.traceId, c.seq) });

/**
 * The records of these calls that one question gives: a record starts near the end of the turn of its call, and a question
 * with a time range is much faster than one without. A call without a turn is left out.
 */
async function nearTheirTurns(store: DeviceCaptureStore, connection: LangfuseConnection, calls: NumberedCall[]) {
  const timed = calls.flatMap((c) => {
    const turn = store.turnOfCall(c.deviceId, c.streamId, c.seq, c.traceId);
    return turn ? [{ call: recordOf(c), end: turn.endedAt }] : [];
  });
  const ends = timed.map((t) => t.end);
  const time = (t: number) => new Date(t).toISOString();
  const found = ends.length === 0 ? [] : await readCallRecords(connection, timed.map((t) => t.call), time(Math.min(...ends) - DAY_MS), time(Math.max(...ends) + DAY_MS));
  return new Map(found.flatMap((r) => (r ? [[r.id, r] as const] : [])));
}

/**
 * What Langfuse holds of a conversation that reaches the call `cursor`: its text, the hash that was sent with it, and each
 * of its call records. "newer" when the record reaches further. Null when one is not there or is of another number, or when
 * `asked` is not the hash of the record.
 */
async function readRecords(store: DeviceCaptureStore, connection: LangfuseConnection, key: ConversationKey, cursor: number, calls: NumberedCall[], asked?: string): Promise<{ text: Buffer; proof: string; calls: ProvedCall[] } | "newer" | null> {
  const trace = conversationTraceId(key);
  const held = await readConversation(connection, { traceId: trace, id: conversationRecordId(trace), proof: asked });
  if (held && held.cursor > cursor) return "newer";
  if (!held || held.cursor !== cursor || (asked !== undefined && held.proof !== asked)) return null;
  const records: ProvedCall[] = [];
  for (let at = 0; at < calls.length; at += ASK_CALLS) {
    const group = calls.slice(at, at + ASK_CALLS);
    const near = await nearTheirTurns(store, connection, group);
    for (const c of group) {
      let r = near.get(callRecordId(c.traceId, c.seq)) ?? null;
      // Only the question about one record, which names no time, may say that the record is not there.
      if (r?.n !== c.n) r = await readCallRecord(connection, recordOf(c));
      if (r?.n !== c.n) return null;
      records.push({ n: c.n, ranges: r.ranges, sha256: r.sha256, answerSha256: hash("sha256", r.answer, "hex") });
    }
  }
  return { text: held.text, proof: held.proof, calls: records };
}

/**
 * What Langfuse has of a conversation and its calls, against what Core holds, or held when the session moved: exactly that,
 * a version that reaches further, or less, when a record is not there or has another content. No answer is an error.
 */
async function inLangfuse(store: DeviceCaptureStore, connection: LangfuseConnection, read: Pick<MoveCandidate, "key" | "cursor" | "calls">, proof: string): Promise<"held" | "newer" | "less"> {
  const held = await readRecords(store, connection, read.key, read.cursor, read.calls, proof);
  if (held === "newer") return held;
  return held && conversationProof(held.text, held.calls) === proof ? "held" : "less";
}

export interface SessionArchiveDeps {
  store: DeviceCaptureStore;
  objects: ObjectStore;
  /** The names of all objects begin with it and a "/". */
  prefix: string;
  /** Quiet sessions move. Off, only a move that was cut is ended. */
  move: boolean;
  /** The export of conversations is on: only then can a session that Langfuse lost go up again. */
  sends: boolean;
  /** Objects are deleted after their day. Off, only a deletion that a user asked for is done. */
  expiry: boolean;
  now(): number;
  log: { info(msg: string): void; warn(msg: string): void };
  connection(teamId: string): Promise<LangfuseConnection | undefined>;
  /** Runs `fn` while nothing is added to the conversation. */
  locked<T>(key: ConversationKey, fn: () => Promise<T>): Promise<T>;
  /** A text is back: the step that waits for it runs. */
  wake(): void;
  stopped(): boolean;
}

export class SessionArchive {
  private running: Promise<void> | undefined;
  private returning: Promise<void> | undefined;
  private deleting: Promise<void> = Promise.resolve();
  /** The conversations that a chat waits for, in the order they were asked. */
  private readonly asked = new Set<number>();
  /** When a text that did not come back is asked for again. */
  private readonly later = new Map<number, { at: number; wait: number }>();

  constructor(private readonly d: SessionArchiveDeps) {}

  /** The daily work. A second ask while it runs joins it. */
  run(): Promise<void> {
    this.running ??= this.pass().finally(() => (this.running = undefined));
    return this.running;
  }

  async idle(): Promise<void> {
    await Promise.all([this.running, this.returning, this.deleting]);
  }

  /** A chat waits for the text of this conversation: it comes back in the background, one conversation at a time. */
  comeBack(id: number): void {
    if ((this.later.get(id)?.at ?? 0) > this.d.now()) return;
    this.asked.add(id);
    this.returning ??= this.bringBack().finally(() => (this.returning = undefined));
  }

  /**
   * A user deletes the session: its object goes at once, at the name that its key gives, also when no row says so. The
   * deletion is noted first and nobody waits for the store, so a store that does not answer holds no request and a stop
   * of Core loses nothing: the daily run does what is noted.
   */
  userDeletes(id: number, key: ConversationKey): void {
    const { store } = this.d;
    const path = objectPath(this.d.prefix, key);
    store.noteDeletion(id);
    // The raw rows of a move that was cut go first: an object never goes while rows of its session are still in Core.
    if (store.unfinishedMoves().some((m) => m.conversation === id)) return;
    this.deleting = this.deleting.then(() => (this.d.stopped() ? undefined : this.deleteNoted(id, path)));
  }

  private async deleteNoted(id: number, path: string): Promise<void> {
    await this.d.objects
      .delete(path)
      .then(() => this.d.store.dropObjectRow(id))
      .catch((e) => this.d.log.warn(`device-capture: the object of conversation=${id} was not removed: ${(e as Error).message}`));
  }

  private async bringBack(): Promise<void> {
    // A set is walked in the order of adding, with what is added meanwhile.
    for (const id of this.asked) {
      if (this.d.stopped()) return;
      try {
        await this.giveBack(id);
        this.later.delete(id);
      } catch (e) {
        const wait = Math.min(2 * (this.later.get(id)?.wait ?? FIRST_WAIT_MS / 2), MAX_WAIT_MS);
        this.later.set(id, { at: this.d.now() + wait, wait });
        this.d.log.warn(`device-capture: the text of conversation=${id} did not come back: ${(e as Error).message}; the next try is in ${wait / 60_000} min`);
      }
      this.asked.delete(id);
    }
  }

  /**
   * The text of a moved conversation comes back, and its rows while the object is there. The rows come first, in short
   * steps: while the conversation has no piece its text is still away, so no request that came back is opened, and after a
   * stop the next try puts what is missing. The object goes only after the text.
   */
  private async giveBack(id: number): Promise<void> {
    const { store, objects, log } = this.d;
    const away = store.away(id);
    if (!away) return;
    const path = objectPath(this.d.prefix, away.key);
    // Only a store that says it has no such object sends Core to Langfuse: an error is tried again.
    const object = await objects.get(path);
    const { rows, pieces } = object ? await openSession(object, away.cursor) : await this.fromLangfuse(away.key, away.cursor, away.calls);
    if (!(await this.putBack(id, away.cursor, rows))) return;
    if (!(await this.d.locked(away.key, () => store.takeBack(id, away.cursor, pieces)))) return;
    log.info(`device-capture: the text of conversation=${id} is back from ${object ? "its object" : "Langfuse"}`);
    // An object that stays is removed by the daily look at the names in the store.
    if (object) await objects.delete(path).catch((e) => log.warn(`device-capture: the object of conversation=${id} was not removed: ${(e as Error).message}`));
    this.d.wake();
  }

  /** The raw rows of a way back go into Core in short steps. False when the way back is not to go on. */
  private async putBack(id: number, cursor: number, rows: ArchivedRow[], day?: number): Promise<boolean> {
    for (let at = 0; at < rows.length; ) {
      if (at > 0) await pause();
      if (this.d.stopped()) return false;
      const done = this.d.store.putBackRows(id, cursor, rows.slice(at), day);
      if (done === null) return false;
      at += done;
    }
    return true;
  }

  private async fromLangfuse(key: ConversationKey, cursor: number, calls: NumberedCall[]): Promise<SessionObject> {
    const connection = await this.d.connection(key.teamId);
    if (!connection) throw new Error("the team has no Langfuse");
    const held = await readRecords(this.d.store, connection, key, cursor, calls);
    // The hash that was sent with the conversation is the only one that is left to check it with.
    if (!held || held === "newer" || conversationProof(held.text, held.calls) !== held.proof) throw new Error("Langfuse does not have the session as it was sent");
    // The whole text stands in the first piece, since every reader takes it whole. No raw row comes back.
    return { cursor, rows: [], pieces: held.calls.map((c, i) => ({ ...c, at: i ? held.text.length : 0, text: i ? Buffer.alloc(0) : held.text })) };
  }

  /** Removes the objects that no session needs: of a session whose text is in Core and that has no row for one. */
  private async clean(): Promise<void> {
    const { store, objects } = this.d;
    if (!store.keepsArchive) return;
    const listed = new Set(await objects.list(`${this.d.prefix}/`));
    if (listed.size === 0) return;
    // A move writes its object before its row. It runs only in this pass, before this look.
    let page: ReturnType<DeviceCaptureStore["sessionsWithText"]>;
    for (let after = 0; (page = store.sessionsWithText(after, PAGE)).length > 0; after = page.at(-1)!.id) {
      for (const { key } of page) {
        if (this.d.stopped()) return;
        const path = objectPath(this.d.prefix, key);
        if (listed.has(path)) await objects.delete(path);
      }
      await pause();
    }
  }

  private async pass(): Promise<void> {
    const { store, log } = this.d;
    const failed = (id: number, e: unknown) => log.warn(`device-capture: move of conversation=${id} failed: ${(e as Error).message}`);
    for (const move of store.unfinishedMoves()) {
      if (this.d.stopped()) return;
      try {
        await this.removeRows(move.conversation, await this.rowsLeft(move));
      } catch (e) {
        failed(move.conversation, e);
      }
    }
    // What a user deleted goes before the moves, so that no old note meets a new object of the same name.
    for (const { conversation, path } of store.objectsDue(1)) {
      if (this.d.stopped()) return;
      await this.deleteNoted(conversation, path);
    }
    const today = dayOf(this.d.now());
    if (this.d.move) {
      for (const id of store.moveCandidates(today)) {
        if (this.d.stopped()) return;
        try {
          await this.move(id, today);
        } catch (e) {
          failed(id, e);
        }
        await pause();
      }
    }
    for (const row of this.d.expiry ? store.objectsDue(today) : []) {
      if (this.d.stopped()) return;
      // A day 0 that is left is a deletion that the store did not take just now.
      if (row.day === 0) continue;
      await this.expire(row).catch((e) => log.warn(`device-capture: the object of conversation=${row.conversation} stays: ${(e as Error).message}`));
      await pause();
    }
    await this.clean().catch((e) => log.warn(`device-capture: the look at the names in the object store failed: ${(e as Error).message}`));
  }

  /** The object of a session whose days are over goes, once Langfuse is proved to hold the session as it moved. */
  private async expire({ conversation, path, hash: proof, day }: ReturnType<DeviceCaptureStore["objectsDue"]>[number]): Promise<void> {
    const { store, objects } = this.d;
    const away = store.away(conversation);
    if (!away) return;
    const connection = await this.d.connection(away.key.teamId);
    if (!connection) throw new Error("the team has no Langfuse");
    const found = await inLangfuse(this.d.store, connection, away, proof);
    // A newer version keeps it: an old text is never put over a newer one.
    if (found === "newer") throw new Error("Langfuse holds a newer version of the session");
    // Asked again: a chat removes the row.
    if (!store.hasObjectRow(conversation, day)) return;
    if (found === "less") return this.sendAgain(conversation, path, proof, day, away);
    await objects.delete(path);
    store.dropObjectRow(conversation, day);
  }

  /**
   * Langfuse lost a session whose object has had its days: the session comes back to Core, so that the export sends it
   * again. Only when all of it can go up: the object holds what moved and, with Core, each request of the calls. No chat
   * ended the schedule, so the row stays until the text is back.
   */
  private async sendAgain(id: number, path: string, proof: string, day: number, away: NonNullable<ReturnType<DeviceCaptureStore["away"]>>): Promise<void> {
    const { store, objects, log } = this.d;
    if (!this.d.move || !this.d.sends) throw new Error("Langfuse does not hold the session as it moved, and it is not sent again while the move or the export of conversations is off");
    const object = await objects.get(path);
    // A user deletion can have taken the row and the object while the store answered.
    if (!store.hasObjectRow(id, day)) return;
    if (!object) throw new Error("Langfuse does not hold the session as it moved, and its object is not in the store");
    const { rows, pieces } = await openSession(object, away.cursor);
    if (proofOfPieces(pieces) !== proof) throw new Error("the object holds another text than the session had when it moved");
    if (!store.holdsRequests(id, away.calls, rows)) throw new Error("Langfuse does not hold the session as it moved, and a request of it is gone for good");
    const today = () => dayOf(this.d.now());
    if (!store.beginReturn(id, day)) return;
    if ((await this.putBack(id, away.cursor, rows, day)) && (await this.d.locked(away.key, () => store.takeBack(id, away.cursor, pieces, { day, today: today() })))) {
      log.info(`device-capture: the text of conversation=${id} is back from its object, to be sent again: Langfuse did not hold it`);
      await objects.delete(path).catch((e) => log.warn(`device-capture: the object of conversation=${id} was not removed: ${(e as Error).message}`));
      this.d.wake();
      return;
    }
    // A user deleted the session while it came: what came goes again, then the object. A chat that came took the row.
    if (this.d.stopped() || !store.hasObjectRow(id, 0)) return;
    await this.removeRows(id, groupsOfObject(rows));
    await this.deleteNoted(id, path);
  }

  private async move(id: number, today: number): Promise<void> {
    const { store, objects, log } = this.d;
    const found = store.moveCandidate(id, today);
    if (!found) return;
    const connection = await this.d.connection(found.key.teamId);
    if (!connection) return;
    const held = await this.d.locked(found.key, async () => {
      const read = store.moveCandidate(id, today);
      return read && { read, pieces: await store.archivedPieces(id, read.cursor) };
    });
    if (!held) return;
    const { read, pieces } = held;
    const proof = proofOfPieces(pieces);
    if ((await inLangfuse(this.d.store, connection, read, proof)) !== "held") {
      if (!(await this.d.locked(read.key, async () => store.giveUpProof(id, read.cursor)))) {
        log.warn(`device-capture: Langfuse does not hold conversation=${id} as Core does, and a request of it cannot be sent again: its text stays in Core`);
      }
      return;
    }
    const taken = await this.d.locked(read.key, () => this.take(id, read));
    if (!taken) return;
    const { exchanges, rows } = taken;
    const path = objectPath(this.d.prefix, read.key);
    await objects.put(path, await packSession({ cursor: read.cursor, pieces, rows }));
    let moved = false;
    try {
      const back = await objects.get(path);
      if (!back || contentOf(await openSession(back, read.cursor)) !== contentOf({ pieces, rows })) throw new Error("the object does not read back as it was made");
      moved = await this.d.locked(read.key, async () => store.moveToArchive({ read, today, path, proof, expiryDay: dayOf(this.d.now() + OBJECT_DAYS * DAY_MS), exchanges }));
    } finally {
      if (!moved) await objects.delete(path);
    }
    if (moved) await this.removeRows(id, this.groupsOf(id, exchanges));
  }

  /** The exchanges that leave and their rows. A request of the session that stays gets its own bytes back, as its text leaves. */
  private async take(id: number, read: MoveCandidate): Promise<{ exchanges: ExchangeRows[]; rows: ArchivedRow[] } | undefined> {
    const { store } = this.d;
    const exchanges = await this.leaving(id, read.cursor, false);
    const left = new Set(exchanges.flatMap((e) => e.rows.map((r) => rowKey({ ...e, seq: r.seq }))));
    const kept: KeptConversations = new Map();
    for (const c of read.calls) if (!left.has(rowKey(c))) await store.plainRow(c.deviceId, c.streamId, c.seq, kept);
    const rows: ArchivedRow[] = [];
    for (const e of exchanges) {
      for (const r of e.rows) {
        const row = await store.archivedRow(e.deviceId, e.streamId, r.seq, kept);
        if (!row) return undefined;
        rows.push(row);
        await pause();
      }
    }
    return { exchanges, rows: rows.sort((a, b) => a.seq - b.seq) };
  }

  /**
   * The raw rows that a move which is not finished still has to remove: those of the exchanges that leave. Where the day of
   * the object is over, or a user deleted the session, it can be a return that did not end. Then only the rows of the object
   * go, so that a reply that came after the move stays; they wait while the object cannot be read.
   */
  private async rowsLeft({ conversation, cursor, path, day }: ReturnType<DeviceCaptureStore["unfinishedMoves"]>[number]): Promise<RowRef[][]> {
    if (day >= dayOf(this.d.now())) return this.groupsOf(conversation, await this.leaving(conversation, cursor, true));
    const object = await this.d.objects.get(path);
    if (!object) throw new Error("the object of a move that did not end is not in the store: its rows stay");
    return groupsOfObject((await openSession(object, cursor)).rows);
  }

  /** The exchanges and sockets of the calls that leave Core whole, the latest first. */
  private async leaving(id: number, cursor: number, resumed: boolean): Promise<ExchangeRows[]> {
    const { store } = this.d;
    const seen = new Set<string>();
    const out: ExchangeRows[] = [];
    for (const r of store.requestRows(id, cursor)) {
      const ex = store.exchangeOf(r.deviceId, r.streamId, r.seq);
      if (ex === null) continue;
      const name = `${r.deviceId}\u0000${r.streamId}\u0000${ex}`;
      if (seen.has(name)) continue;
      seen.add(name);
      const e = { deviceId: r.deviceId, streamId: r.streamId, rows: store.rowsOfExchange(r.deviceId, r.streamId, ex) };
      if (await this.leaves(id, e, resumed)) out.push(e);
      await pause();
    }
    return out;
  }

  /** An exchange leaves when all its rows are in the sessions file and all its requests are calls of this conversation. */
  private async leaves(id: number, e: ExchangeRows, resumed: boolean): Promise<boolean> {
    const { store } = this.d;
    if (e.rows.some((r) => r.src !== "main")) return false;
    const calls = new Map(e.rows.flatMap((r) => {
      const call = store.callAt(e.deviceId, e.streamId, r.seq);
      return call ? [[r.seq, call] as const] : [];
    }));
    if ([...calls.values()].some((c) => c.conversation !== id)) return false;
    // After a stop the text is gone: a request still stored as ranges cannot be opened, and is of an exchange that leaves.
    if (resumed && [...calls.values()].some((c) => c.ranges)) return true;
    let requests = e.rows.filter((r) => r.kind === "req").map((r) => r.seq);
    if (e.rows.some((r) => r.kind.startsWith("ws-"))) {
      const socket: CaptureRow[] = [];
      for await (const row of store.readRows(e, e.rows)) socket.push(row);
      const sent = (await socketMessages(socket, { injected: null, startSeq: 0 })).filter((m) => m.dir === "c2s");
      // A message that cannot be read can be a request.
      if (sent.some((m) => m.unreadable)) return false;
      requests = sent.filter((m) => str(asRecord(parseJson(m.text)).type) === "response.create").map((m) => m.seq);
    }
    return requests.length > 0 && requests.every((seq) => calls.has(seq));
  }

  /**
   * The rows of the exchanges of a move, in the groups that each go whole. The last row goes first, so a reply goes before
   * its request; the rows up to the first call of an exchange go together, as without that call the exchange is not found
   * again after a stop.
   */
  private groupsOf(id: number, exchanges: ExchangeRows[]): RowRef[][] {
    const { store } = this.d;
    const groups: RowRef[][] = [];
    for (const { deviceId, streamId, rows } of exchanges) {
      const first = rows.findIndex((r) => store.callAt(deviceId, streamId, r.seq)?.conversation === id);
      const refs = rows.map((r) => ({ deviceId, streamId, seq: r.seq }));
      groups.push(...refs.slice(first + 1).reverse().map((r) => [r]), refs.slice(0, first + 1));
    }
    return groups;
  }

  /** Removes the raw rows of a move, in steps. */
  private async removeRows(id: number, groups: RowRef[][]): Promise<void> {
    const { store } = this.d;
    for (let at = 0; at < groups.length; ) {
      if (at > 0) await pause();
      const done = store.deleteArchivedRows(id, groups.slice(at));
      if (done === null) return;
      at += done;
    }
    store.setMoved(id, this.d.now());
  }
}
