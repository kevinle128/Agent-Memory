import { currentSignal, ReplayError } from "./git.js";
import type { HistoryApi } from "./source.js";

/** The history routes over HTTP, with a bounded retry for network failures and gateway errors. */

const RETRY_STATUS = new Set([502, 503, 504]);

/** The reason of a failed `fetch`: Node hides it in `cause` behind the message "fetch failed". */
export function describeFetchError(e: unknown): string {
  const err = e as Error & { cause?: Error & { code?: string } };
  const cause = err.cause;
  return cause ? `${err.message}: ${cause.message}${cause.code && !cause.message.includes(cause.code) ? ` (${cause.code})` : ""}` : err.message;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function httpApi(o: { url: string; userKey: string; token?: string; serviceId: string; acting?: string; retries?: number; delayMs?: number }): HistoryApi {
  const retries = o.retries ?? 3;
  const delayMs = o.delayMs ?? 500;
  const post = async (route: string, body: Record<string, unknown>) => {
    for (let attempt = 0; ; attempt++) {
      const signal = currentSignal();
      let res: Response;
      try {
        res = await fetch(`${o.url.replace(/\/+$/, "")}/v1/devices/${route}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-tdai-service-id": o.serviceId,
            "x-tdai-user-key": o.userKey,
            ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
          },
          signal,
          body: JSON.stringify({ ...body, ...(o.acting ? { acting_user_id: o.acting } : {}) }),
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        if (attempt < retries) {
          await sleep(delayMs * 2 ** attempt);
          continue;
        }
        throw new ReplayError(`${route}: network error after ${attempt + 1} tries: ${describeFetchError(e)}`);
      }
      if (RETRY_STATUS.has(res.status) && attempt < retries) {
        await res.arrayBuffer().catch(() => undefined);
        await sleep(delayMs * 2 ** attempt);
        continue;
      }
      const json = (await res.json().catch(() => null)) as { code?: number; message?: string; data?: unknown } | null;
      if (!res.ok || !json || json.code !== 0) throw new ReplayError(`${route}: ${json?.message ?? `HTTP ${res.status}`}`);
      return json.data as never;
    }
  };
  return { history: (q) => post("history", q), blob: (q) => post("history-git-blob", q) };
}
