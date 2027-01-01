/**
 * Reads from the Langfuse of a team: the project of its keys, and the model calls that the export sent there. A team admin
 * chooses the address, so no redirect is followed, an answer has a size limit, and an error carries a fixed code and
 * never the address, a key or the text of an answer.
 * API: https://api.reference.langfuse.com (public API v2, observations)
 */

export interface LangfuseConnection {
  host: string;
  publicKey: string;
  secretKey: string;
}

export type LangfuseErrorCode = "LANGFUSE_ADDRESS_INVALID" | "LANGFUSE_KEYS_REFUSED" | "LANGFUSE_UNREACHABLE";

export class LangfuseError extends Error {
  constructor(readonly code: LangfuseErrorCode, text: string) {
    super(text);
    this.name = "LangfuseError";
  }
}

export interface RawCall {
  id: string;
  trace_id: string;
  started_at: string;
  ended_at: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  /** Of a record of the new form only: the number of its call, and the id that the old form has for the same exchange. */
  call?: number;
  exchange?: string;
}

const PROJECT_TIMEOUT_MS = 5_000;
const READ_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 20 * 1024 * 1024;
/** For the two reads of the form of the conversations: the text of one chat can be tens of megabytes. */
const RECORD_TIMEOUT_MS = 120_000;
const MAX_RECORD_BYTES = 200 * 1024 * 1024;

/** The address as it is stored and compared: http or https without user info, query or fragment, and no trailing slash. */
export function langfuseAddress(host: string): string {
  const invalid = () => new LangfuseError("LANGFUSE_ADDRESS_INVALID", "the address must be http or https without user info, query or fragment");
  let url: URL;
  try {
    url = new URL(host.trim());
  } catch {
    throw invalid();
  }
  // `href` also shows an empty query or fragment.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || /[?#]/.test(url.href)) throw invalid();
  return url.href.replace(/\/+$/, "");
}

const unreachable = (why: string) => new LangfuseError("LANGFUSE_UNREACHABLE", why);

async function get(cfg: LangfuseConnection, path: string, timeoutMs: number, maxBytes = MAX_ANSWER_BYTES): Promise<Record<string, unknown>> {
  const url = `${langfuseAddress(cfg.host)}${path}`;
  const authorization = `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64")}`;
  let status: number;
  let text = "";
  try {
    const res = await fetch(url, { headers: { authorization }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    status = res.status;
    if (status !== 200) await res.body?.cancel();
    else {
      const parts: Uint8Array[] = [];
      let size = 0;
      // Leaving the loop by a throw cancels the rest of the body.
      for await (const part of res.body ?? []) {
        if ((size += part.byteLength) > maxBytes) throw unreachable("the answer is too large");
        parts.push(part);
      }
      text = Buffer.concat(parts).toString("utf8");
    }
  } catch (e) {
    // The message of a fetch error can hold the address.
    throw e instanceof LangfuseError ? e : unreachable(`no answer (${(e as Error).name})`);
  }
  if (status === 401 || status === 403) throw new LangfuseError("LANGFUSE_KEYS_REFUSED", "Langfuse refused the keys");
  if (status !== 200) throw unreachable(`HTTP ${status}`);
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    if (Array.isArray(body?.data)) return body;
  } catch {
    // Not JSON: reported below.
  }
  throw unreachable("not the expected JSON");
}

const rows = (body: Record<string, unknown>) => body.data as Record<string, unknown>[];
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const metaOf = (o: Record<string, unknown>) => (o.metadata ?? {}) as Record<string, unknown>;
/** The export writes the mark as the text "true". */
const cutOf = (o: Record<string, unknown>) => metaOf(o).cut === "true" || metaOf(o).cut === true;

export async function langfuseProject(cfg: LangfuseConnection, timeoutMs = PROJECT_TIMEOUT_MS): Promise<{ name: string }> {
  const name = str(rows(await get(cfg, "/api/public/projects", timeoutMs))[0]?.name);
  if (!name) throw unreachable("not the expected JSON");
  return { name };
}

const observations = (cfg: LangfuseConnection, query: Record<string, string>) =>
  get(cfg, `/api/public/v2/observations?${new URLSearchParams({ type: "GENERATION", ...query })}`, READ_TIMEOUT_MS);

/** The sum of the usage details whose name holds `side`, as Langfuse counts its input and output usage. */
function tokens(details: unknown, side: "input" | "output"): number {
  return Object.entries((details ?? {}) as Record<string, unknown>).reduce((sum, [name, n]) => (name.includes(side) && typeof n === "number" ? sum + n : sum), 0);
}

const endOf = (o: Record<string, unknown>): string => str(o.endTime) || str(o.startTime);

/**
 * Langfuse holds both copies of an observation that was sent again until it merges its tables. Of each id the copy that
 * ended later is kept (it has the late reply), at the place of the first.
 */
function latestCopies(all: Record<string, unknown>[]): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const o of all) {
    const kept = byId.get(str(o.id));
    if (!kept || endOf(o) > endOf(kept)) byId.set(str(o.id), o);
  }
  return [...byId.values()];
}

/** One page of the model calls of a session and user, or of some traces, newest first, each call once. */
export async function listCalls(cfg: LangfuseConnection, q: { sessionId?: string; userId?: string; fromStartTime: string; cursor?: string; traceId?: string; traceIds?: string[] }): Promise<{ calls: RawCall[]; cursor: string | null }> {
  // Without one of them the question would give every call of the project.
  if (!q.sessionId && !q.userId && !q.traceId && !q.traceIds?.length) throw new Error("a list of calls needs a session, a user or a trace");
  const body = await observations(cfg, {
    fields: "core,basic,usage,model,metadata",
    ...(q.sessionId ? { sessionId: q.sessionId } : {}),
    ...(q.userId ? { userId: q.userId } : {}),
    fromStartTime: q.fromStartTime,
    limit: "100",
    ...(q.cursor ? { cursor: q.cursor } : {}),
    ...(q.traceId ? { traceId: q.traceId } : {}),
    ...(q.traceIds?.length ? { filter: JSON.stringify([{ type: "stringOptions", column: "traceId", operator: "any of", value: q.traceIds }]) } : {}),
  });
  return {
    calls: latestCopies(rows(body)).map((o) => ({
      id: str(o.id),
      trace_id: str(o.traceId),
      started_at: str(o.startTime),
      ended_at: endOf(o),
      model: str(o.model),
      input_tokens: tokens(o.usageDetails, "input"),
      output_tokens: tokens(o.usageDetails, "output"),
      ...(metaOf(o).call !== undefined && { call: Number(metaOf(o).call), exchange: String(metaOf(o).exchange) }),
    })),
    cursor: str((body.meta as { cursor?: unknown } | undefined)?.cursor) || null,
  };
}

export interface LangfuseRecord {
  id: string;
  traceId: string;
  metadata: Record<string, unknown>;
}

/**
 * The trace and metadata of the observations with these ids that start between the two times, without their text. Each copy
 * that Langfuse holds comes back. Langfuse cuts a metadata value at 200 characters here.
 */
export async function askRecords(cfg: LangfuseConnection, ids: string[], fromStartTime: string, toStartTime: string): Promise<LangfuseRecord[]> {
  const filter = JSON.stringify([{ type: "stringOptions", column: "id", operator: "any of", value: ids }]);
  const out: LangfuseRecord[] = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ fields: "core,metadata", limit: "1000", fromStartTime, toStartTime, filter, ...(cursor ? { cursor } : {}) });
    const body = await get(cfg, `/api/public/v2/observations?${query}`, READ_TIMEOUT_MS);
    for (const o of rows(body)) out.push({ id: str(o.id), traceId: str(o.traceId), metadata: (o.metadata ?? {}) as Record<string, unknown> });
    cursor = str((body.meta as { cursor?: unknown } | undefined)?.cursor);
  } while (cursor);
  return out;
}

const textOf = (v: unknown) => (typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v));

/** Every copy of one record of a conversation or a call, with its texts. A call is a generation; a conversation is a span, so it is asked without a type. */
async function copiesOf(cfg: LangfuseConnection, traceId: string, id: string, type?: "GENERATION"): Promise<Record<string, unknown>[]> {
  const filter = JSON.stringify([{ type: "string", column: "id", operator: "=", value: id }]);
  const query = new URLSearchParams({ fields: "core,io,metadata", traceId, filter, ...(type && { type }) });
  const found = rows(await get(cfg, `/api/public/v2/observations?${query}`, RECORD_TIMEOUT_MS, MAX_RECORD_BYTES));
  // Langfuse is not trusted to answer with the record that was asked for.
  return found.filter((o) => str(o.id) === id && str(o.traceId) === traceId);
}

/** The text of a conversation without its closing "]}", and the call it reaches; null when Langfuse does not have it. */
export async function readConversation(cfg: LangfuseConnection, q: { traceId: string; id: string; proof?: string }): Promise<{ cursor: number; text: Buffer; proof: string } | null> {
  // Two versions of a record can both come back: the one that reaches further counts, and of two that reach as far, the one with the asked proof.
  const asked = (o: Record<string, unknown>) => Number(metaOf(o).proof === q.proof);
  const found = (await copiesOf(cfg, q.traceId, q.id)).sort((a, b) => Number(metaOf(b).cursor) - Number(metaOf(a).cursor) || asked(b) - asked(a))[0];
  if (!found) return null;
  return { cursor: Number(metaOf(found).cursor), text: Buffer.from(textOf(found.input).slice(0, -2)), proof: str(metaOf(found).proof) };
}

/**
 * The record of one call: which record it is, its number, the trace of its conversation, its ranges, the hash of its
 * request and its answer; null when it is not there, also for the id of the root record of a turn. A record of the old form
 * has no number, and its input is the request.
 */
export async function readCallRecord(cfg: LangfuseConnection, q: { traceId: string; id: string }): Promise<{ id: string; traceId: string; n: number; conversation: string; ranges: string; sha256: string; answer: string; cut: boolean } | null> {
  const found = latestCopies(await copiesOf(cfg, q.traceId, q.id, "GENERATION"))[0];
  if (!found) return null;
  const meta = metaOf(found);
  return {
    id: str(found.id), traceId: str(found.traceId), n: Number(meta.call), conversation: str(meta.conversation),
    ranges: textOf(found.input), sha256: str(meta.sha256), answer: textOf(found.output), cut: cutOf(found),
  };
}

/** The request and response of one call; null when Langfuse does not have it. */
export async function readCall(cfg: LangfuseConnection, q: { traceId: string; id: string }): Promise<{ id: string; traceId: string; request: string; response: string; cut: boolean } | null> {
  const o = rows(await observations(cfg, {
    fields: "core,io,metadata",
    traceId: q.traceId,
    filter: JSON.stringify([{ type: "string", column: "id", operator: "=", value: q.id }]),
    limit: "1",
  }))[0];
  if (!o) return null;
  return { id: str(o.id), traceId: str(o.traceId), request: textOf(o.input), response: textOf(o.output), cut: cutOf(o) };
}
