/**
 * /api/v1/session-history/* — data of the Session History page: what one
 * session gave to memory and to skills.
 *
 * Access: team admins only, the gate of the Processing History page. An admin
 * reads all history of the team. Every Core request is built from checked
 * fields with the gated team id; the request body is never passed on.
 *
 * A session is one (user, agent, session id) of the team. `get` and `messages`
 * answer 404 when the team has no message of it, so the same session id in
 * another team gives no rows.
 *
 * Routes (POST, headers like /meta/*):
 *   /session-history/list      sessions of the team, each with its number of change proposals
 *   /session-history/get       memory runs and change proposals of one session
 *   /session-history/messages  one page of the messages of one session
 *   /session-history/raw-calls one page of the model calls of one session, read from Langfuse
 *   /session-history/raw-call  request and response of one of these calls
 *   /session-history/skill-loads  skills that one session loaded
 */
import type { Context, Hono } from 'hono';
import type { PanelDeps } from '../../panel-deps.js';
import { toKernelCredentials, type MetaCallContext } from '../../kernel/types.js';
import { validatePanelMetaHeaders } from '../middleware/validate-panel-headers.js';
import { respondControlError, respondEnvelope } from '../envelope.js';
import { logFailure } from '../log-failure.js';
import { buildCtx, okEnvelope, readJson, str } from './knowledge/common.js';
import { requireTeamAdmin } from './team-admin.js';
import { fetchSessionMessages } from './chat-memory.js';

const CORE_TIMEOUT_MS = 30_000;
/** Core reads Langfuse for a raw call, and can read more than one page of it; a read of skill loads can also be long. */
const RAW_TIMEOUT_MS = 60_000;
/** Longest cursor, trace id and call id of a raw read. */
const MAX_RAW_ID = 2000;
/** Largest list page of Core. */
const MAX_LIST_LIMIT = 100;
const MAX_MESSAGE_LIMIT = 200;
/** Largest page of the Core proposal list. */
const PROPOSAL_PAGE = 1000;
/** Longest team, user and agent id, and longest session id, that Core accepts. */
const MAX_SCOPE_ID = 128;
const MAX_SESSION_ID = 256;
/** Bucket of messages that have no session; it is never a session. */
const NO_SESSION = 'default';

interface SessionKey {
  team_id: string;
  user_id: string;
  agent_id: string;
  session_id: string;
}

interface Proposal {
  team_id?: string;
  source_session_id?: string;
  /** User whose run made the proposal: the user of the source session. */
  created_by?: string;
}

/** Key of one session of a user; session ids are unique only per user. */
const userSession = (userId: string, sessionId: string) => `${userId}\u0000${sessionId}`;

/** An id within the Core length limit, `undefined` when not sent, `null` when not usable. */
function optionalId(body: Record<string, unknown>, key: string, max: number): string | undefined | null {
  if (body[key] === undefined || body[key] === '') return undefined;
  const v = str(body, key);
  return v && v.length <= max ? v : null;
}

function intIn(v: unknown, def: number, min: number, max: number): number | null {
  if (v === undefined) return def;
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

function sessionKey(body: Record<string, unknown>): SessionKey | null {
  const team_id = optionalId(body, 'team_id', MAX_SCOPE_ID);
  const user_id = optionalId(body, 'user_id', MAX_SCOPE_ID);
  const agent_id = optionalId(body, 'agent_id', MAX_SCOPE_ID);
  const session_id = optionalId(body, 'session_id', MAX_SESSION_ID);
  return team_id && user_id && agent_id && session_id ? { team_id, user_id, agent_id, session_id } : null;
}

/** Messages of Core that go to the page as they are. */
const CORE_CODES = new Set([
  'GENERATION_LOG_STORE_UNAVAILABLE',
  'LANGFUSE_NOT_ENABLED',
  'LANGFUSE_KEYS_REFUSED',
  'LANGFUSE_UNREACHABLE',
  'RAW_CALL_NOT_FOUND',
]);

/** Fixed code of a read that Core refused. The page has a text for each. */
function readCode(code: number, message: string): string {
  if (CORE_CODES.has(message)) return message;
  return code === 501 ? 'STORE_UNSUPPORTED' : 'SESSION_HISTORY_FETCH_ERROR';
}

export function registerSessionHistoryRoutes(api: Hono, deps: PanelDeps): void {
  const corePost = <T>(path: string, body: Record<string, unknown>, ctx: MetaCallContext) =>
    deps.kernelHttp.postEnvelope<T>(path, body, toKernelCredentials(ctx, { timeoutMs: CORE_TIMEOUT_MS }));

  const logRead = (ctx: MetaCallContext, what: string, err: unknown) =>
    logFailure(deps.logger, `session-history: ${what} failed`, ctx.reqId, err, [ctx.userKey, ctx.gatewayApiKey]);

  /** Log a read that Core refused and give its fixed code. */
  const refused = (ctx: MetaCallContext, what: string, env: { code: number; message: string }) => {
    logRead(ctx, what, `${env.code} ${env.message}`);
    return readCode(env.code, env.message);
  };

  const coreError = (c: Context, ctx: MetaCallContext, err: unknown) => {
    logRead(ctx, 'Core call', err);
    return respondControlError(c, 502, 'SESSION_HISTORY_FETCH_ERROR');
  };

  /**
   * Change proposals of the team, or of one session of it. Core gets no viewer
   * id, so it does not filter by the rights of one user: the admin gate of the
   * route already ran. The filter here keeps the answer right for a Core that
   * does not know the session filter. A session is kept to its user by
   * `created_by`; a proposal does not record the agent of its session.
   */
  async function teamProposals(
    ctx: MetaCallContext,
    teamId: string,
    session?: { user_id: string; session_id: string },
  ): Promise<{ items: Proposal[] } | { error: string }> {
    const sessionId = session?.session_id;
    const items: Proposal[] = [];
    try {
      for (let offset = 0; ; offset += PROPOSAL_PAGE) {
        const env = await deps.skillKernel.invoke(
          'proposals/list',
          {
            team_id: teamId,
            ...(sessionId ? { source_session_id: sessionId } : {}),
            pagination: { limit: PROPOSAL_PAGE, offset },
          },
          ctx,
        );
        if (env.code !== 0) return { error: refused(ctx, 'proposal read', env) };
        const page = (env.data as { items?: Proposal[] } | null)?.items ?? [];
        items.push(...page);
        if (page.length < PROPOSAL_PAGE) break;
      }
    } catch (err) {
      logRead(ctx, 'proposal read', err);
      return { error: 'SESSION_HISTORY_FETCH_ERROR' };
    }
    return {
      items: items.filter(
        (p) =>
          p.team_id === teamId &&
          (!session || (p.source_session_id === session.session_id && p.created_by === session.user_id)),
      ),
    };
  }

  /** Gate, then check that the team has a message of this session. */
  async function openSession(
    c: Context,
    ctx: MetaCallContext,
    body: Record<string, unknown>,
    limit: number,
    offset: number,
  ) {
    const key = sessionKey(body);
    if (!key) return { response: respondControlError(c, 400, 'INVALID_SESSION_KEY') };
    const gate = await requireTeamAdmin(deps, c, ctx, key.team_id);
    if ('error' in gate) return { response: gate.error };
    const notFound = () => ({ response: respondControlError(c, 404, 'SESSION_NOT_FOUND') });
    if (key.session_id === NO_SESSION) return notFound();
    const { session_id, ...ids } = key;
    const page = await fetchSessionMessages(
      deps,
      toKernelCredentials(ctx, { timeoutMs: CORE_TIMEOUT_MS }),
      ids,
      session_id,
      limit,
      offset,
    );
    if ('envelope' in page) {
      const { envelope } = page;
      return { response: respondControlError(c, envelope.code, refused(ctx, 'message read', envelope)) };
    }
    if (page.total === 0) return notFound();
    return { key, page };
  }

  // body: { team_id, user_id?, session_id_contains?, limit?, offset? }
  api.post('/session-history/list', validatePanelMetaHeaders(deps), async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = optionalId(body, 'team_id', MAX_SCOPE_ID);
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const userId = optionalId(body, 'user_id', MAX_SCOPE_ID);
    const contains = optionalId(body, 'session_id_contains', MAX_SESSION_ID);
    const limit = intIn(body.limit, 50, 1, MAX_LIST_LIMIT);
    const offset = intIn(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    if (userId === null || contains === null || limit === null || offset === null) {
      return respondControlError(c, 400, 'INVALID_FILTER');
    }
    const gate = await requireTeamAdmin(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    try {
      const [list, proposals] = await Promise.all([
        corePost<{ sessions?: Array<{ session_id: string; user_id: string }> }>(
          '/v3/session-history/list',
          { team_id: teamId, user_id: userId, session_id_contains: contains, limit, offset },
          ctx,
        ),
        // One read for the whole page. The count stays absent when the read fails.
        teamProposals(ctx, teamId),
      ]);
      if (list.code !== 0) return respondControlError(c, list.code, refused(ctx, 'list', list));
      // The count stays absent when the proposals cannot be read.
      if (!list.data || 'error' in proposals) return respondEnvelope(c, list);
      const counts = new Map<string, number>();
      for (const p of proposals.items) {
        if (!p.source_session_id || !p.created_by) continue;
        const k = userSession(p.created_by, p.source_session_id);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      const sessions = (list.data.sessions ?? []).map((s) => ({
        ...s,
        proposal_count: counts.get(userSession(s.user_id, s.session_id)) ?? 0,
      }));
      return respondEnvelope(c, okEnvelope(c, { ...list.data, sessions }));
    } catch (err) {
      return coreError(c, ctx, err);
    }
  });

  // body: { team_id, user_id, agent_id, session_id }
  api.post('/session-history/get', validatePanelMetaHeaders(deps), async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    try {
      const open = await openSession(c, ctx, body, 1, 0);
      if ('response' in open) return open.response;
      const [memory, proposals] = await Promise.all([
        corePost<Record<string, unknown>>('/v3/session-history/get', { ...open.key }, ctx),
        teamProposals(ctx, open.key.team_id, open.key),
      ]);
      // Each part fails alone: the page shows the error on its own tab.
      const memoryError = memory.code === 0 ? null : refused(ctx, 'memory read', memory);
      return respondEnvelope(
        c,
        okEnvelope(c, {
          memory: memory.code === 0 ? memory.data : null,
          ...(memoryError ? { memory_error: memoryError } : {}),
          proposals: 'items' in proposals ? proposals.items : null,
          ...('error' in proposals ? { proposals_error: proposals.error } : {}),
        }),
      );
    } catch (err) {
      return coreError(c, ctx, err);
    }
  });

  // body: { team_id, user_id, agent_id, session_id, limit?, offset? }
  api.post('/session-history/messages', validatePanelMetaHeaders(deps), async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const limit = intIn(body.limit, 50, 1, MAX_MESSAGE_LIMIT);
    const offset = intIn(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    if (limit === null || offset === null) return respondControlError(c, 400, 'INVALID_PAGE');
    try {
      const open = await openSession(c, ctx, body, limit, offset);
      if ('response' in open) return open.response;
      const messages = open.page.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        time: m.message_time ?? m.timestamp,
      }));
      return respondEnvelope(c, okEnvelope(c, { messages, total: open.page.total }));
    } catch (err) {
      return coreError(c, ctx, err);
    }
  });

  /**
   * One raw read of a session. Core gets the three ids of the checked key that it knows, and the
   * named strings of the body; a `required` one must be there.
   */
  async function rawRead(c: Context, path: string, names: string[], required: boolean) {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const extra: Record<string, string> = {};
    for (const name of names) {
      const v = optionalId(body, name, MAX_RAW_ID);
      if (v === null || (required && v === undefined)) return respondControlError(c, 400, 'INVALID_FILTER');
      if (v !== undefined) extra[name] = v;
    }
    try {
      const open = await openSession(c, ctx, body, 1, 0);
      if ('response' in open) return open.response;
      const { team_id, user_id, session_id } = open.key;
      const env = await deps.kernelHttp.postEnvelope(
        path,
        { team_id, user_id, session_id, ...extra },
        toKernelCredentials(ctx, { timeoutMs: RAW_TIMEOUT_MS }),
      );
      if (env.code !== 0) return respondControlError(c, env.code, refused(ctx, 'raw read', env));
      return respondEnvelope(c, env);
    } catch (err) {
      return coreError(c, ctx, err);
    }
  }

  // body: { team_id, user_id, agent_id, session_id }
  api.post('/session-history/skill-loads', validatePanelMetaHeaders(deps), async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    try {
      const open = await openSession(c, ctx, body, 1, 0);
      if ('response' in open) return open.response;
      const { team_id, user_id, session_id } = open.key;
      const env = await deps.kernelHttp.postEnvelope(
        '/v3/session-history/skill-loads/session',
        // Core reads the key of the caller from the body of this route, not from the header.
        { user_key: ctx.userKey, team_id, user_id, session_id },
        toKernelCredentials(ctx, { timeoutMs: RAW_TIMEOUT_MS }),
      );
      if (env.code !== 0) return respondControlError(c, env.code, refused(ctx, 'skill load read', env));
      return respondEnvelope(c, env);
    } catch (err) {
      return coreError(c, ctx, err);
    }
  });

  // body: { team_id, user_id, agent_id, session_id, cursor? }
  api.post('/session-history/raw-calls', validatePanelMetaHeaders(deps), (c) =>
    rawRead(c, '/v3/session-history/raw-calls', ['cursor'], false),
  );

  // body: { team_id, user_id, agent_id, session_id, trace_id, id }
  api.post('/session-history/raw-call', validatePanelMetaHeaders(deps), (c) =>
    rawRead(c, '/v3/session-history/raw-call', ['trace_id', 'id'], true),
  );
}
