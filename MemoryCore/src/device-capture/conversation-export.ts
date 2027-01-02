/**
 * Sends the conversations of the sessions to the Langfuse of their team and proves that it holds them: when a session is
 * quiet, or did not rest for a long time, the records of its new calls and then the record of the whole conversation; then a
 * question without the text. The times and the version on the way are in memory only, so after a start Langfuse is asked first.
 */

import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { conversationProof } from "./conversation-proof.js";
import { askRecords, type LangfuseConnection, type LangfuseRecord } from "./langfuse-client.js";
import type { LangfuseSender } from "./langfuse-export.js";
import {
  bodyPacker, callRecordId, conversationRecordId, conversationSpan, conversationTraceId, conversationTurnSpans, pause,
  type CallRef, type ConversationSpan, type LastSocket, type TurnExchange, type TurnSpan,
} from "./langfuse-trace.js";
import { RowsGone, type ConversationKey, type ConversationVersion, type DeviceCaptureStore, type KeptConversations, type TurnRecord } from "./store.js";

const gunzipAsync = promisify(gunzip);

/** A session is sent when it got no new call for this long. */
const QUIET_MS = 30 * 60_000;
/** A session that gets calls all the time is sent this long after its first call that no sent version holds. */
const LONGEST_MS = 3 * 3_600_000;
/** After a start each session that is not proved is looked at after this long. */
const RESTART_MS = 60_000;
/** The first question after a send, and the least time between two questions for a version. */
const ASK_MS = 30_000;
/** A version that is not proved after this long goes again, then after twice the time, up to a day. */
const AGAIN_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const MAX_WAIT_MS = DAY_MS;
/** The record ids of one question. */
const ASK_IDS = 100;
/** After Langfuse could not take a body, its team is not asked for this long, as for the other export. */
const BACKOFF_MS = 2 * 60_000;

export interface ConversationExportDeps {
  store: DeviceCaptureStore;
  now(): number;
  log: { info(msg: string): void; warn(msg: string): void };
  /** Runs `fn` alone with the other work on the conversation of this key. */
  locked<T>(key: ConversationKey, fn: () => Promise<T>): Promise<T>;
  /** The exchanges of a turn; one that holds a row of `calls` comes with all its rows. All reads of a version share `kept` and `last`. */
  exchanges(turn: TurnRecord, calls: Set<number>, kept: KeptConversations, last?: LastSocket): Promise<TurnExchange[]>;
  /** Asks for a pass of the export. */
  wake(): void;
  stopped(): boolean;
}

/** The Langfuse of a team: where a body goes, and where the question goes. */
export interface ExportConnection {
  sender: LangfuseSender;
  connection: LangfuseConnection;
}

interface Pending {
  teamId: string;
  /** The session is quiet at this time. */
  due: number;
  /** It goes at this time also when it is not quiet; none while a sent version holds all its calls. */
  latest?: number;
  /** The end of the wait after an error of this session alone. A new call or a rebuild does not end it; a proof does. */
  notBefore?: number;
  /** Ask Langfuse before the send: Core started, and does not know what it sent. */
  askFirst: boolean;
  /** Number and answer of the calls that Langfuse showed as held at that question; one does not go again while both hold. */
  held?: Map<number, string>;
  /** The version that went up and is not proved. No newer one goes up before it is. */
  sent?: { n: number; askAt: number; againAt: number; wait: number; unproved: number };
  /** The wait after the next send or question that fails for this session alone. */
  wait: number;
  warned?: boolean;
  /** The place in the queue of the questions: the lowest one is asked first. */
  askPlace: number;
  /** The place in the queue of the sends, which is another one: the lowest one is sent first. */
  sendPlace: number;
}

/** When a session that is not on the way is sent, or asked for. */
const readyAt = (s: Pending): number => Math.max(s.notBefore ?? 0, Math.min(s.due, s.latest ?? Infinity));

interface Built {
  n: number;
  spans: { owner: string; span: TurnSpan }[];
  conversation: TurnSpan;
  /** How often the conversation had lost a proof when it was read. */
  unproved: number;
}

export class ConversationExport {
  private readonly sessions = new Map<number, Pending>();
  private readonly timers = new Set<NodeJS.Timeout>();
  /** The last place that was given, in either queue. */
  private places = 0;

  constructor(private readonly d: ConversationExportDeps) {
    for (const c of d.store.unprovedConversations()) {
      // Also `latest`, so that new calls do not put off the question after a start.
      const at = d.now() + RESTART_MS;
      this.sessions.set(c.id, { teamId: c.teamId, due: at, latest: at, askFirst: true, wait: AGAIN_MS, askPlace: ++this.places, sendPlace: ++this.places });
    }
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** A call was added to a conversation: it is sent when it has been quiet, or `LONGEST_MS` after its first unsent call. */
  note(id: number, teamId: string): void {
    const s = this.sessions.get(id);
    if (!s) return void this.sessions.set(id, this.unsent(teamId));
    const now = this.d.now();
    s.due = now + QUIET_MS;
    s.latest ??= now + LONGEST_MS;
  }

  private unsent(teamId: string): Pending {
    const now = this.d.now();
    return { teamId, due: now + QUIET_MS, latest: now + LONGEST_MS, askFirst: false, wait: AGAIN_MS, askPlace: ++this.places, sendPlace: ++this.places };
  }

  /** The sessions of one team whose time has come, one at a time. `hold` is the wait of the team, for both exports. */
  async *team(teamId: string, connect: () => Promise<ExportConnection | undefined>, hold: { blockedUntil: number }): AsyncGenerator<void, void> {
    const { store, log } = this.d;
    try {
      if (this.d.now() < hold.blockedUntil) return;
      // A session can lose its proof without a new call: a late reply, a late mark.
      for (const c of store.unprovedConversations(teamId)) {
        if (!this.sessions.has(c.id)) this.sessions.set(c.id, this.unsent(teamId));
      }
      const team = await connect();
      if (!team) return;
      const answered = await this.ask(teamId, team.connection);
      yield;
      for (const [id, s] of [...this.sessions].sort((a, b) => a[1].sendPlace - b[1].sendPlace)) {
        if (this.d.stopped() || this.d.now() < hold.blockedUntil) return;
        if (s.teamId !== teamId) continue;
        // A version on the way goes again only after an answer to its own question in this pass: Langfuse may hold it.
        if (s.sent ? !answered.has(s) || this.d.now() < s.sent.againAt : s.askFirst || this.d.now() < readyAt(s)) continue;
        await this.send(id, s, connect, hold);
        yield;
      }
    } catch (e) {
      log.warn(`device-capture: export of conversations failed: ${(e as Error).name}`);
    }
  }

  /**
   * For each version of a team whose time has come, one question: the highest cursor, and each call record. Returns the
   * sessions that got an answer.
   */
  private async ask(teamId: string, connection: LangfuseConnection): Promise<Set<Pending>> {
    const { store, log } = this.d;
    const asked: { id: number; s: Pending; v: ConversationVersion; trace: string; unproved: number }[] = [];
    const now = this.d.now();
    for (const [id, s] of this.sessions) {
      if (s.teamId !== teamId || (s.sent ? now < s.sent.askAt : !s.askFirst || now < readyAt(s))) continue;
      const v = store.conversationVersion(id, s.sent?.n);
      if (!v || v.n <= v.from) this.sessions.delete(id);
      // The conversation is taken apart and built again: what went up is no version of it any more.
      else if (v.calls.at(-1)?.n !== v.n) Object.assign(s, { sent: undefined, held: undefined, askFirst: false });
      // Of a version of which nothing was sent there is nothing to ask for.
      else if (!s.sent && v.calls.every((c) => c.answer === null)) s.askFirst = false;
      // A proof that one of these calls loses after this point counts against the answer.
      else asked.push({ id, s, v, trace: conversationTraceId(v.key), unproved: s.sent?.unproved ?? store.lostProofs(id, v.n) });
    }
    asked.sort((a, b) => a.s.askPlace - b.s.askPlace);
    const records = new Map<string, LangfuseRecord[]>();
    const answered: typeof asked = [];
    const to = new Date(now + DAY_MS).toISOString();
    // Each session by itself: the range of one whose records are old does not make the question of another one long.
    for (const a of asked) {
      const ids = [conversationRecordId(a.trace), ...a.v.calls.map((c) => callRecordId(c.traceId, c.seq))];
      // The start of a record is a time of the device, so a day on each side.
      const from = new Date(Math.max(0, a.v.earliest - DAY_MS)).toISOString();
      try {
        for (let at = 0; at < ids.length; at += ASK_IDS) {
          if (this.d.stopped()) return new Set();
          for (const r of await askRecords(connection, ids.slice(at, at + ASK_IDS), from, to)) (records.get(r.id) ?? records.set(r.id, []).get(r.id)!).push(r);
        }
      } catch (e) {
        // No answer does not say that a record is not there. This session waits, so that it cannot hold back the others,
        // and the round ends: a Langfuse that is down does not get a question for each session.
        const until = this.d.now() + a.s.wait;
        a.s.notBefore = until;
        if (a.s.sent) a.s.sent.askAt = until;
        a.s.wait = Math.min(a.s.wait * 2, MAX_WAIT_MS);
        // Behind each session that is in the list now, and before each one that comes later: none waits for ever.
        a.s.askPlace = ++this.places;
        log.warn(`device-capture: Langfuse question for conversations failed: ${(e as Error).message}`);
        break;
      }
      answered.push(a);
    }
    for (const { id, s, v, trace, unproved } of answered) {
      // Two versions of a record come back both: the highest cursor counts, so an old one cannot hide a missing new one.
      const cursor = Math.max(0, ...(records.get(conversationRecordId(trace)) ?? []).filter((r) => r.traceId === trace).map((r) => Number(r.metadata.cursor) || 0));
      // The id of a record has no number of the call in it: a record of before a rebuild has the id of the call of now.
      const held = v.calls.filter((c) => c.answer !== null && (records.get(callRecordId(c.traceId, c.seq)) ?? []).some((r) => r.traceId === c.traceId && Number(r.metadata.call) === c.n && r.metadata.answer_sha256 === c.answer));
      const fresh = unproved === store.lostProofs(id, v.n);
      if (cursor === v.n && held.length === v.calls.length && fresh && store.proveConversation(id, v.n)) {
        const left = store.conversationVersion(id)!;
        if (left.from >= left.n) this.sessions.delete(id);
        else {
          // After a start: the calls that are left came while this question ran.
          if (!s.sent) s.latest = now + LONGEST_MS;
          Object.assign(s, { sent: undefined, held: undefined, notBefore: undefined, askFirst: false, wait: AGAIN_MS, warned: false });
        }
      } else if (s.sent) s.sent.askAt = this.d.now() + ASK_MS;
      else Object.assign(s, { askFirst: false, held: fresh ? new Map(held.map((c) => [c.n, c.answer!])) : undefined });
    }
    return new Set(answered.map((a) => a.s));
  }

  /** One version of a session: the records of its turns first, the conversation alone and last. */
  private async send(id: number, s: Pending, connect: () => Promise<ExportConnection | undefined>, hold: { blockedUntil: number }): Promise<void> {
    const { store, log } = this.d;
    const key = store.conversationVersion(id)?.key;
    if (!key) return void this.sessions.delete(id);
    const began = this.d.now();
    let built: Built | undefined;
    try {
      built = await this.d.locked(key, () => this.build(id, s));
    } catch (e) {
      // A row that moved while it was read: the next pass lists it again. Rows that cannot be read: only this session waits.
      return e instanceof RowsGone ? undefined : this.later(id, s, `unreadable: ${(e as Error).name}`, 0);
    }
    if (!built) return;
    const packer = bodyPacker<string>();
    let part = 0;
    /** Sends what the packer holds. False when the version cannot go on. */
    const post = async (): Promise<boolean> => {
      if (packer.owners().length === 0) return true;
      const team = await connect();
      if (!team || this.d.stopped()) return false;
      const { body } = packer.take();
      const size = Buffer.byteLength(body);
      const at = performance.now();
      const r = await team.sender.send(body);
      const why = r.outcome === "sent" ? "" : "status" in r && r.status ? ` HTTP ${r.status}` : ` ${("error" in r && r.error) || "error"}`;
      if (r.outcome !== "down") log.info(`device-capture: Langfuse POST conversation=${id} part=${++part} bytes=${size} ms=${Math.round(performance.now() - at)} outcome=${r.outcome}${why}`);
      if (r.outcome === "sent") return true;
      if (r.outcome === "permanent") this.later(id, s, why.trim(), size);
      else {
        hold.blockedUntil = this.d.now() + BACKOFF_MS;
        log.warn(`device-capture: Langfuse export waits (${why.trim()})`);
        // Behind each session that is in the list now, and before each later one: none waits for ever for its turn.
        s.sendPlace = ++this.places;
        // Langfuse can keep a body whose answer did not come, so the same one does not go again soon.
        if (r.outcome === "broken") this.later(id, s, why.trim(), size);
      }
      return false;
    };
    for (const { owner, span } of built.spans) {
      if (!packer.fits(span)) {
        if (!(await post())) return;
        await pause();
      }
      packer.add(owner, span);
    }
    if (!(await post())) return;
    packer.add("conversation", built.conversation);
    if (!(await post())) return;
    const before = s.sent?.n === built.n ? s.sent : undefined;
    const wait = before ? Math.min(before.wait * 2, MAX_WAIT_MS) : AGAIN_MS;
    // The calls after a new version came while it went up. The same version again holds no new call.
    if (!before) s.latest = store.conversationCursor(key) > built.n ? began + LONGEST_MS : undefined;
    const now = this.d.now();
    s.held = s.notBefore = undefined;
    s.sent = { n: built.n, askAt: now + ASK_MS, againAt: now + wait, wait, unproved: built.unproved };
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.d.wake();
    }, ASK_MS);
    timer.unref?.();
    this.timers.add(timer);
  }

  /** The send of this session cannot be made now; no other session waits for it. There is no last try. */
  private later(id: number, s: Pending, why: string, size: number): void {
    const until = this.d.now() + s.wait;
    s.notBefore = until;
    if (s.sent) s.sent.againAt = until;
    s.askFirst = false;
    s.wait = Math.min(s.wait * 2, MAX_WAIT_MS);
    if (!s.warned) this.d.log.warn(`device-capture: Langfuse does not take conversation=${id} (${why}, ${size} bytes); it is tried again later`);
    s.warned = true;
  }

  /**
   * Everything of one version, read while nothing is added to the conversation. Nothing when the session waits: a turn of
   * its calls is still to be looked at, so none of its calls goes up whole and small at the same time; or the conversation
   * is being built again, so its record must not get a part of its text.
   */
  private async build(id: number, s: Pending): Promise<Built | undefined> {
    const { store } = this.d;
    const v = store.conversationVersion(id, s.sent?.n);
    if (!v || v.n <= v.from) return void this.sessions.delete(id);
    if (v.calls.at(-1)?.n !== v.n) return void Object.assign(s, { sent: undefined, held: undefined });
    if (store.waitsForRebuild(id)) return undefined;
    const trace = conversationTraceId(v.key);
    const turns = new Map<string, typeof v.calls>();
    for (const c of v.calls) (turns.get(c.traceId) ?? turns.set(c.traceId, []).get(c.traceId)!).push(c);
    const found: { turn: TurnRecord; calls: typeof v.calls }[] = [];
    for (const calls of turns.values()) {
      const turn = store.turnOfCall(calls[0]!.deviceId, calls[0]!.streamId, calls[0]!.seq, calls[0]!.traceId);
      // A call whose turn is not found was moved to another one, which is still to be looked at.
      if (!turn || store.waitsForStep(turn)) return undefined;
      found.push({ turn, calls });
    }
    const unproved = store.lostProofs(id, v.n);
    const kept: KeptConversations = new Map();
    const socket: LastSocket = {};
    const spans: Built["spans"] = [];
    const answers: { n: number; sha256: string }[] = [];
    let last: ConversationSpan["call"];
    // Replies that this version holds while the turn of their request waits for the step.
    let early = 0;
    // The hash of the reply in each record that this build made, by the row of its request.
    const made = new Map<string, string>();
    for (const { turn, calls } of found) {
      const request = (seq: number) => `${turn.deviceId} ${turn.streamId} ${seq}`;
      const lost = (seq: number) => store.unproveCall(turn.deviceId, turn.streamId, seq);
      // A turn on a socket that was read already can be built without a wait of its own.
      await pause();
      const inCall = (seq: number, answerSha256: string): boolean => {
        // No turn waits for another: the reply goes up here and the call keeps its proof. Its tokens can count twice later.
        if (!store.rowsWaitForStep(turn, seq)) {
          if (!store.callTakesReply(turn.deviceId, turn.streamId, seq, answerSha256)) return false;
          // The record of this build can hold less of the reply: the call must not be proved with it.
          if ((made.get(request(seq)) ?? answerSha256) !== answerSha256) lost(seq);
          return true;
        }
        early += 1;
        return false;
      };
      // A turn that is not complete may never go up, so it holds no row.
      const heldTo = store.heldTo(turn);
      // The turn record and what is in no conversation go with the turn that this form took. Never with the conversation of
      // another user or team, also when that one could not be taken apart.
      const rest = store.exportMark(turn) === 2 && turn.userId === v.key.userId && (turn.teamId ?? "") === v.key.teamId;
      const here = new Map(calls.map((c) => [c.seq, c]));
      const own = new Set(store.callsOfTurn(calls[0]!.traceId));
      const refs = new Map<number, CallRef>();
      for (const c of calls) {
        // The last call goes always: the conversation takes its answer.
        if (s.held?.get(c.n) === c.answer && c.n !== v.n) continue;
        refs.set(c.seq, { n: c.n, conversation: trace, ranges: (await gunzipAsync(c.ranges)).toString("utf8"), sha256: c.sha256 });
      }
      const exchanges = await this.d.exchanges(turn, new Set([...here.keys(), ...own]), kept, socket);
      // A call of another conversation goes with that one.
      const call = (seq: number) => refs.get(seq) ?? (own.has(seq) ? null : undefined);
      for await (const span of conversationTurnSpans(turn, exchanges, { sessionId: v.key.sessionId, call, rest, inCall, heldTo, lost, last: socket })) {
        spans.push({ owner: calls[0]!.traceId, span });
        if (!span.call) continue;
        const { n } = here.get(span.call.seq)!;
        answers.push({ n, sha256: span.call.answerSha256 });
        made.set(request(span.call.seq), span.call.answerSha256);
        if (n === v.n) last = span.call;
      }
    }
    if (early > 0) this.d.log.info(`device-capture: the built version holds replies=${early} whose request is in a turn that still waits for the step`);
    const text = await store.conversationText(v.key, v.n);
    // Not after a proof was lost while the rows were read: what was read can be the answer of before.
    if (store.lostProofs(id, v.n) === unproved) store.setAnswers(id, answers);
    const conversation = await conversationSpan({
      traceId: trace, userId: v.key.userId, sessionId: v.key.sessionId, text, answer: last?.answer, cursor: v.n, proof: await this.proof(id, v.n, text, answers), startedAt: v.startedAt, endedAt: last?.endedAt ?? v.startedAt,
    });
    return { n: v.n, spans, conversation, unproved };
  }

  /** The hash over all that Langfuse holds of the conversation once this version is there; none while an answer is unknown. */
  private async proof(id: number, n: number, text: Buffer, answers: { n: number; sha256: string }[]): Promise<string | undefined> {
    const sent = new Map(answers.map((a) => [a.n, a.sha256]));
    const calls = [];
    for (const c of this.d.store.provedCalls(id, n)) {
      const answerSha256 = sent.get(c.n) ?? c.answerSha256;
      if (!answerSha256) return undefined;
      calls.push({ n: c.n, ranges: (await gunzipAsync(c.ranges)).toString("utf8"), sha256: c.sha256, answerSha256 });
    }
    return conversationProof(text, calls);
  }
}
