/**
 * `/v3/session-history/raw-calls` and `raw-call`: the model calls of a session, read from the Langfuse of the team. Only a
 * call of a turn that Core knows as a turn of this team, user and session is given; one Langfuse project can hold more.
 */
import type { ZodType } from "zod";

import { langfuseReads, readLangfuseCall } from "../device-capture/conversation-read.js";
import { LangfuseError, listCalls, type LangfuseConnection, type RawCall } from "../device-capture/langfuse-client.js";
import { pause, turnTraceId } from "../device-capture/langfuse-trace.js";
import type { DeviceCaptureStore, TurnRecord } from "../device-capture/store.js";
import type { TeamLangfuseEntity } from "../metadata/types.js";
import { sessionHistoryRawCallRequestSchema, sessionHistoryRawCallsRequestSchema } from "./session-history-schemas.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";
import { formatZodError, type ApiResponseEnvelope, type V2AuthContext } from "./v2-schemas.js";

export interface SessionRawCallDeps {
  getTeamLangfuse?: (instanceId: string, teamId: string) => Promise<TeamLangfuseEntity | null>;
  getCaptureStore?: () => DeviceCaptureStore | null;
}

/** The first page with a call of the session ends the walk; so many pages without one end it too. */
const MAX_PAGES = 5;
/** The trace ids of one question to Langfuse. */
const MAX_TRACES = 100;
const DAY_MS = 86_400_000;
const STATUS: Record<LangfuseError["code"], number> = { LANGFUSE_ADDRESS_INVALID: 400, LANGFUSE_KEYS_REFUSED: 422, LANGFUSE_UNREACHABLE: 503 };

type Session = { team_id: string; user_id: string; session_id: string };
type Found = { connection: LangfuseConnection; store: DeviceCaptureStore; turns: TurnRecord[]; traces: Set<string>; fromStartTime: string };

/** Checks the request and the connection of the team, then runs `run` with the trace ids of the turns of the session. */
function rawRoute<T extends Session>(schema: ZodType<T>, run: (data: T, found: Found, requestId: string) => Promise<ApiResponseEnvelope>) {
  return async (body: unknown, auth: V2AuthContext, requestId: string, rawDeps: unknown): Promise<ApiResponseEnvelope> => {
    const parsed = schema.safeParse(body);
    if (!parsed.success) return errorEnvelope(400, formatZodError(parsed.error), requestId);
    const deps = rawDeps as SessionRawCallDeps;
    const { team_id, user_id, session_id } = parsed.data;
    const row = await deps.getTeamLangfuse?.(auth.serviceId, team_id);
    if (!row?.enabled) return errorEnvelope(409, "LANGFUSE_NOT_ENABLED", requestId);
    const store = deps.getCaptureStore?.();
    if (!store) return errorEnvelope(503, "Store not available", requestId);
    const turns = (await store.sessionTurns(user_id, session_id, 0, Number.MAX_SAFE_INTEGER)).filter((turn) => turn.teamId === team_id);
    const found: Found = {
      connection: { host: row.host, publicKey: row.public_key, secretKey: row.secret_key },
      store,
      turns,
      traces: new Set(turns.map(turnTraceId)),
      // A call of a turn can start long before the turn ended. The turns are oldest first.
      fromStartTime: turns.length ? new Date(turns[0]!.endedAt - DAY_MS).toISOString() : "",
    };
    try {
      return await run(parsed.data, found, requestId);
    } catch (e) {
      if (e instanceof LangfuseError) return errorEnvelope(STATUS[e.code], e.code, requestId);
      throw e;
    }
  };
}

type TurnPlace = Pick<TurnRecord, "endedAt" | "turnId">;
/** Newest first: by end time, then by turn id. */
const newerFirst = (a: TurnPlace, b: TurnPlace) => b.endedAt - a.endedAt || (a.turnId < b.turnId ? 1 : a.turnId > b.turnId ? -1 : 0);

/** The cursor of a list that is asked by trace ids: the newest turn of its group of turns, and the cursor of Langfuse in it. */
const cursorOf = (turn: TurnPlace, inGroup: string | null) => Buffer.from(JSON.stringify([1, turn.endedAt, turn.turnId, inGroup])).toString("base64url");

/** Null for a cursor that `cursorOf` did not make, as one of Langfuse. */
function placeOf(cursor: string | undefined): (TurnPlace & { inGroup: string | null }) | null {
  try {
    const [version, endedAt, turnId, inGroup] = JSON.parse(Buffer.from(cursor ?? "", "base64url").toString("utf8")) as unknown[];
    const made = version === 1 && typeof endedAt === "number" && typeof turnId === "string" && (inGroup === null || typeof inGroup === "string");
    return made ? { endedAt, turnId, inGroup } : null;
  } catch {
    return null;
  }
}

type Page = { calls: RawCall[]; next: string | null };
/** A record of the new form has the session id of its harness, which Core does not hold: it is asked by the trace of its turn. */
async function byTraces(found: Found, cursor: string | undefined): Promise<Page> {
  const newest = [...found.turns].sort(newerFirst);
  const place = placeOf(cursor);
  let at = place ? newest.findIndex((t) => newerFirst(t, place) >= 0) : 0;
  let inGroup = place?.inGroup ?? null;
  const calls: RawCall[] = [];
  for (let page = 0; page < MAX_PAGES && calls.length === 0 && at >= 0 && at < newest.length; page++) {
    const answer = await listCalls(found.connection, {
      traceIds: newest.slice(at, at + MAX_TRACES).map(turnTraceId), fromStartTime: found.fromStartTime, ...(inGroup ? { cursor: inGroup } : {}),
    });
    calls.push(...answer.calls.filter((c) => found.traces.has(c.trace_id)));
    inGroup = answer.cursor;
    if (!inGroup) at += MAX_TRACES;
  }
  return { calls, next: at >= 0 && at < newest.length ? cursorOf(newest[at]!, inGroup) : null };
}

/** The way for a session with no call in a conversation: by session and user, with the cursor of Langfuse handed through. */
async function bySession(found: Found, data: Session, cursor: string | undefined): Promise<Page> {
  const calls: RawCall[] = [];
  // A cursor of the other way is never sent to Langfuse.
  let next: string | null = placeOf(cursor) ? null : (cursor ?? null);
  for (let page = 0; page < MAX_PAGES && calls.length === 0; page++) {
    const answer = await listCalls(found.connection, {
      sessionId: data.session_id, userId: data.user_id, fromStartTime: found.fromStartTime, ...(next ? { cursor: next } : {}),
    });
    calls.push(...answer.calls.filter((c) => found.traces.has(c.trace_id)));
    next = answer.cursor;
    if (!next) break;
  }
  return { calls, next };
}

export const handleRawCalls = rawRoute(sessionHistoryRawCallsRequestSchema, async (data, found, requestId) => {
  if (found.traces.size === 0) return successEnvelope({ calls: [], next_cursor: null }, requestId);
  const { calls, next } = await (found.store.anyInConversations(found.traces) ? byTraces(found, data.cursor) : bySession(found, data, data.cursor));
  // A call can have a record of each form, the new one naming the old one. With the export off a new one may never get its text.
  const newCounts = found.store.exportsConversations;
  const named = new Set(calls.map((c) => (newCounts ? c.exchange : c.id)));
  const shown = calls.filter((c) => !named.has(newCounts ? c.id : c.exchange)).map(({ call: _call, exchange: _exchange, ...c }) => c);
  return successEnvelope({ calls: shown, next_cursor: next }, requestId);
});

export const handleRawCall = rawRoute(sessionHistoryRawCallRequestSchema, async (data, found, requestId) => {
  const missing = errorEnvelope(404, "RAW_CALL_NOT_FOUND", requestId);
  if (!found.traces.has(data.trace_id)) return missing;
  const call = await readLangfuseCall(found.connection, langfuseReads(), { traceId: data.trace_id, id: data.id });
  // The page shows "try again" for it, and never an empty request.
  if (call === "not_ready") return errorEnvelope(STATUS.LANGFUSE_UNREACHABLE, "LANGFUSE_UNREACHABLE", requestId);
  if (!call) return missing;
  // Two pauses before the long write of the answer: the first after a network read ends in the same turn of the event loop.
  await pause();
  await pause();
  return successEnvelope(call, requestId);
});
