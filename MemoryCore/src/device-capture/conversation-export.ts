/**
 * Sends the conversations of the sessions to the Langfuse of their team and proves that it holds them: when a session is
 * quiet, the records of its new calls and then the record of the whole conversation; then a question without the text. The
 * times and the version on the way are in memory only, so after a start Langfuse is asked first.
 */

import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { conversationProof } from "./conversation-proof.js";
import { askRecords, type LangfuseConnection, type LangfuseRecord } from "./langfuse-client.js";
import type { LangfuseSender } from "./langfuse-export.js";
import {
  bodyPacker, callRecordId, conversationRecordId, conversationSpan, conversationTraceId, conversationTurnSpans, pause,
  type CallRef, type ConversationSpan, type TurnExchange, type TurnSpan,
} from "./langfuse-trace.js";
import { RowsGone, type ConversationKey, type ConversationVersion, type DeviceCaptureStore, type KeptConversations, type TurnRecord } from "./store.js";

const gunzipAsync = promisify(gunzip);

/** A session is sent when it got no new call for this long. */
const QUIET_MS = 30 * 60_000;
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
  /** The exchanges of a turn; one that holds a row of `calls` comes with all its rows. All reads of a version share `kept`. */
  exchanges(turn: TurnRecord, calls: Set<number>, kept: KeptConversations): Promise<TurnExchange[]>;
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
  /** Not sent before this. */
  due: number;
  /** Ask Langfuse before the send: Core started, and does not know what it sent. */
  askFirst: boolean;
  /** The calls that Langfuse showed as held at that question; they do not go again. */
  held?: Set<number>;
  /** The version that went up and is not proved. No newer one goes up before it is. */
  sent?: { n: number; askAt: number; againAt: number; wait: number; unproved: number };
  /** The wait after the next send or question that fails for this session alone. */
  wait: number;
  warned?: boolean;
}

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

  constructor(private readonly d: ConversationExportDeps) {
    for (const c of d.store.unprovedConversations()) this.sessions.set(c.id, { teamId: c.teamId, due: d.now() + RESTART_MS, askFirst: true, wait: AGAIN_MS });
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** A call was added to a conversation: it is sent when it has been quiet. */
  note(id: number, teamId: string): void {
    const due = this.d.now() + QUIET_MS;
    const s = this.sessions.get(id);
    if (s) s.due = due;
    else this.sessions.set(id, { teamId, due, askFirst: false, wait: AGAIN_MS });
  }

  /** The sessions of one team whose time has come, one at a time. `hold` is the wait of the team, for both exports. */
  async *team(teamId: string, connect: () => Promise<ExportConnection | undefined>, hold: { blockedUntil: number }): AsyncGenerator<void, void> {
    const { store, log } = this.d;
    try {
      if (this.d.now() < hold.blockedUntil) return;
      // A session can lose its proof without a new call: a late reply, a late mark.
      for (const c of store.unprovedConversations(teamId)) {
        if (!this.sessions.has(c.id)) this.sessions.set(c.id, { teamId, due: this.d.now() + QUIET_MS, askFirst: false, wait: AGAIN_MS });
      }
      const team = await connect();
      if (!team) return;
      await this.ask(teamId, team.connection);
      yield;
      for (const [id, s] of [...this.sessions]) {
        if (this.d.stopped() || this.d.now() < hold.blockedUntil) return;
        if (s.teamId !== teamId) continue;
        if (s.sent ? this.d.now() < s.sent.againAt : s.askFirst || this.d.now() < s.due) continue;
        await this.send(id, s, connect, hold);
        yield;
      }
    } catch (e) {
      log.warn(`device-capture: export of conversations failed: ${(e as Error).name}`);
    }
  }

  /** For each version of a team whose time has come, one question: the highest cursor, and each call record. */
  private async ask(teamId: string, connection: LangfuseConnection): Promise<void> {
    const { store, log } = this.d;
    const asked: { id: number; s: Pending; v: ConversationVersion; trace: string }[] = [];
    const now = this.d.now();
    for (const [id, s] of this.sessions) {
      if (s.teamId !== teamId || (s.sent ? now < s.sent.askAt : !s.askFirst || now < s.due)) continue;
      const v = store.conversationVersion(id, s.sent?.n);
      if (!v || v.n <= v.from) this.sessions.delete(id);
      // The conversation is taken apart and built again: what went up is no version of it any more.
      else if (v.calls.at(-1)?.n !== v.n) Object.assign(s, { sent: undefined, held: undefined, askFirst: false });
      // Of a version of which nothing was sent there is nothing to ask for.
      else if (!s.sent && v.calls.every((c) => c.answer === null)) s.askFirst = false;
      else asked.push({ id, s, v, trace: conversationTraceId(v.key) });
    }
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
          if (this.d.stopped()) return;
          for (const r of await askRecords(connection, ids.slice(at, at + ASK_IDS), from, to)) (records.get(r.id) ?? records.set(r.id, []).get(r.id)!).push(r);
        }
      } catch (e) {
        // No answer does not say that a record is not there. This session waits, so that it cannot hold back the others,
        // and the round ends: a Langfuse that is down does not get a question for each session.
        const until = this.d.now() + a.s.wait;
        if (a.s.sent) {
          a.s.sent.askAt = until;
          // Nor does its version go again before that question.
          a.s.sent.againAt = Math.max(a.s.sent.againAt, until);
        } else a.s.due = until;
        a.s.wait = Math.min(a.s.wait * 2, MAX_WAIT_MS);
        log.warn(`device-capture: Langfuse question for conversations failed: ${(e as Error).message}`);
        break;
      }
      answered.push(a);
    }
    for (const { id, s, v, trace } of answered) {
      // Two versions of a record come back both: the highest cursor counts, so an old one cannot hide a missing new one.
      const cursor = Math.max(0, ...(records.get(conversationRecordId(trace)) ?? []).filter((r) => r.traceId === trace).map((r) => Number(r.metadata.cursor) || 0));
      const held = v.calls.filter((c) => c.answer !== null && (records.get(callRecordId(c.traceId, c.seq)) ?? []).some((r) => r.traceId === c.traceId && r.metadata.answer_sha256 === c.answer));
      const fresh = !s.sent || s.sent.unproved === store.lostProofs(id);
      if (cursor === v.n && held.length === v.calls.length && fresh && store.proveConversation(id, v.n)) {
        const left = store.conversationVersion(id)!;
        if (left.from >= left.n) this.sessions.delete(id);
        else Object.assign(s, { sent: undefined, held: undefined, askFirst: false, wait: AGAIN_MS, warned: false });
      } else if (s.sent) s.sent.askAt = this.d.now() + ASK_MS;
      else Object.assign(s, { askFirst: false, held: new Set(held.map((c) => c.seq)) });
    }
  }

  /** One version of a session: the records of its turns first, the conversation alone and last. */
  private async send(id: number, s: Pending, connect: () => Promise<ExportConnection | undefined>, hold: { blockedUntil: number }): Promise<void> {
    const { store, log } = this.d;
    const key = store.conversationVersion(id)?.key;
    if (!key) return void this.sessions.delete(id);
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
    const wait = s.sent?.n === built.n ? Math.min(s.sent.wait * 2, MAX_WAIT_MS) : AGAIN_MS;
    const now = this.d.now();
    s.held = undefined;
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
    if (s.sent) s.sent.againAt = until;
    else s.due = until;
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
    const unproved = store.lostProofs(id);
    const kept: KeptConversations = new Map();
    const spans: Built["spans"] = [];
    const answers: { n: number; sha256: string }[] = [];
    let last: ConversationSpan["call"];
    for (const { turn, calls } of found) {
      // The turn record and what is in no conversation go with the turn that this form took. Never with the conversation of
      // another user or team, also when that one could not be taken apart.
      const rest = store.exportMark(turn) === 2 && turn.userId === v.key.userId && (turn.teamId ?? "") === v.key.teamId;
      const here = new Map(calls.map((c) => [c.seq, c]));
      const own = new Set(store.callsOfTurn(calls[0]!.traceId));
      const refs = new Map<number, CallRef>();
      for (const c of calls) {
        // The last call goes always: the conversation takes its answer.
        if (s.held?.has(c.seq) && c.n !== v.n) continue;
        refs.set(c.seq, { n: c.n, conversation: trace, ranges: (await gunzipAsync(c.ranges)).toString("utf8"), sha256: c.sha256 });
      }
      const exchanges = await this.d.exchanges(turn, new Set([...here.keys(), ...own]), kept);
      // A call of another conversation goes with that one.
      const call = (seq: number) => refs.get(seq) ?? (own.has(seq) ? null : undefined);
      for await (const span of conversationTurnSpans(turn, exchanges, { sessionId: v.key.sessionId, call, rest })) {
        spans.push({ owner: calls[0]!.traceId, span });
        if (!span.call) continue;
        const { n } = here.get(span.call.seq)!;
        answers.push({ n, sha256: span.call.answerSha256 });
        if (n === v.n) last = span.call;
      }
    }
    const text = await store.conversationText(v.key, v.n);
    // Not after a proof was lost while the rows were read: what was read can be the answer of before.
    if (store.lostProofs(id) === unproved) store.setAnswers(id, answers);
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
