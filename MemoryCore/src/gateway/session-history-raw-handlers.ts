/**
 * `/v3/session-history/raw-calls` and `raw-call`: the model calls of a session, read from the Langfuse of the team. Only a
 * call of a turn that Core knows as a turn of this team, user and session is given; one Langfuse project can hold more.
 */
import type { ZodType } from "zod";

import { LangfuseError, listCalls, readCall, type LangfuseConnection, type RawCall } from "../device-capture/langfuse-client.js";
import { turnTraceId } from "../device-capture/langfuse-trace.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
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
const DAY_MS = 86_400_000;
const STATUS: Record<LangfuseError["code"], number> = { LANGFUSE_ADDRESS_INVALID: 400, LANGFUSE_KEYS_REFUSED: 422, LANGFUSE_UNREACHABLE: 503 };

type Session = { team_id: string; user_id: string; session_id: string };
type Found = { connection: LangfuseConnection; traces: Set<string>; fromStartTime: string };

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
    const turns = store.teamSessionTurns(user_id, team_id, session_id);
    const found: Found = {
      connection: { host: row.host, publicKey: row.public_key, secretKey: row.secret_key },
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

export const handleRawCalls = rawRoute(sessionHistoryRawCallsRequestSchema, async (data, found, requestId) => {
  const calls: RawCall[] = [];
  let cursor: string | null = data.cursor ?? null;
  if (found.traces.size === 0) return successEnvelope({ calls, next_cursor: null }, requestId);
  for (let page = 0; page < MAX_PAGES && calls.length === 0; page++) {
    const answer = await listCalls(found.connection, {
      sessionId: data.session_id, userId: data.user_id, fromStartTime: found.fromStartTime, ...(cursor ? { cursor } : {}),
    });
    calls.push(...answer.calls.filter((c) => found.traces.has(c.trace_id)));
    cursor = answer.cursor;
    if (!cursor) break;
  }
  return successEnvelope({ calls, next_cursor: cursor }, requestId);
});

export const handleRawCall = rawRoute(sessionHistoryRawCallRequestSchema, async (data, found, requestId) => {
  const missing = errorEnvelope(404, "RAW_CALL_NOT_FOUND", requestId);
  if (!found.traces.has(data.trace_id)) return missing;
  const call = await readCall(found.connection, { traceId: data.trace_id, id: data.id });
  if (!call || call.id !== data.id || call.traceId !== data.trace_id) return missing;
  return successEnvelope({ request: call.request, response: call.response, cut: call.cut }, requestId);
});
