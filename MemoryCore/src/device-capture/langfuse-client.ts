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
}

const PROJECT_TIMEOUT_MS = 5_000;
const READ_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 20 * 1024 * 1024;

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

async function get(cfg: LangfuseConnection, path: string, timeoutMs: number): Promise<Record<string, unknown>> {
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
        if ((size += part.byteLength) > MAX_ANSWER_BYTES) throw unreachable("the answer is too large");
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

/** One page of the model calls of a session and user, newest first, each call once. */
export async function listCalls(cfg: LangfuseConnection, q: { sessionId: string; userId: string; fromStartTime: string; cursor?: string }): Promise<{ calls: RawCall[]; cursor: string | null }> {
  const body = await observations(cfg, {
    fields: "core,basic,usage,model,metadata",
    sessionId: q.sessionId,
    userId: q.userId,
    fromStartTime: q.fromStartTime,
    limit: "100",
    ...(q.cursor ? { cursor: q.cursor } : {}),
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
    })),
    cursor: str((body.meta as { cursor?: unknown } | undefined)?.cursor) || null,
  };
}

/** The request and response of one call; null when Langfuse does not have it. */
export async function readCall(cfg: LangfuseConnection, q: { traceId: string; id: string }): Promise<{ id: string; traceId: string; request: string; response: string; cut: boolean } | null> {
  // Two, for the two copies of a call that was sent again.
  const o = latestCopies(rows(await observations(cfg, {
    fields: "core,io,metadata",
    traceId: q.traceId,
    filter: JSON.stringify([{ type: "string", column: "id", operator: "=", value: q.id }]),
    limit: "2",
  })))[0];
  if (!o) return null;
  const text = (v: unknown) => (typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v));
  // The export writes the mark as the text "true".
  const cut = (o.metadata as { cut?: unknown } | null | undefined)?.cut;
  return { id: str(o.id), traceId: str(o.traceId), request: text(o.input), response: text(o.output), cut: cut === "true" || cut === true };
}
