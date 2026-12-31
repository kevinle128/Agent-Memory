/**
 * Sends one body of a trace (OTLP/HTTP JSON) to Langfuse and says what to do next. It asks for the health of Langfuse before
 * each POST, so that a connection that breaks during the POST can be told from a Langfuse that is down. It does not use the global OpenTelemetry SDK:
 * that one forwards only `ai.*` spans and swallows export errors, and here every id is set by the caller and the
 * HTTP status decides whether a turn counts as sent.
 */

import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { MAX_BODY_BYTES } from "./langfuse-trace.js";

const gzipAsync = promisify(gzip);

export interface LangfuseSettings {
  enabled: boolean;
  host: string;
  publicKey: string;
  secretKey: string;
}

export type SendOutcome =
  /** 2xx: Langfuse has the body. */
  | { outcome: "sent" }
  /** Langfuse refused this trace (400, 413, 422): sending it again will not help, so it counts as a try. */
  | { outcome: "permanent"; status: number }
  /** 408, 429, 5xx and anything else: Langfuse or the key is the problem, not the trace. Try later. */
  | { outcome: "transient"; status?: number; error?: string }
  /** Health was good and then the POST threw (connection closed or time limit): this body may be the cause, so it counts as a try. */
  | { outcome: "broken"; error: string }
  /** The health ask did not answer 200: nothing was sent. */
  | { outcome: "down"; status?: number; error?: string };

export interface LangfuseSender {
  send(json: string): Promise<SendOutcome>;
}

const PERMANENT = new Set([400, 413, 422]);
const TIMEOUT_MS = 60_000;
/** A body over the size that a text is cut for holds a record that is never cut: its POST gets this long. */
const LARGE_TIMEOUT_MS = 120_000;
const HEALTH_TIMEOUT_MS = 5_000;

/** A sender, or null when Langfuse is off or the host or a key is missing. */
export function createLangfuseSender(cfg: LangfuseSettings, fetchImpl: typeof fetch = fetch, timeoutMs = TIMEOUT_MS, healthTimeoutMs = HEALTH_TIMEOUT_MS): LangfuseSender | null {
  if (!cfg.enabled || !cfg.host || !cfg.publicKey || !cfg.secretKey) return null;
  const host = cfg.host.replace(/\/+$/, "");
  const url = `${host}/api/public/otel/v1/traces`;
  const auth = `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64")}`;
  /** The outcome when Langfuse is down, or nothing when it is up. */
  const down = async (): Promise<SendOutcome | undefined> => {
    try {
      const res = await fetchImpl(`${host}/api/public/health`, { redirect: "manual", signal: AbortSignal.timeout(healthTimeoutMs) });
      await res.body?.cancel().catch(() => undefined);
      return res.status === 200 ? undefined : { outcome: "down", status: res.status };
    } catch (e) {
      return { outcome: "down", error: (e as Error).name };
    }
  };
  return {
    async send(json) {
      const body = await gzipAsync(Buffer.from(json));
      const unhealthy = await down();
      if (unhealthy) return unhealthy;
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          // A team admin chooses the address, so a turn and its keys go there and nowhere else.
          redirect: "manual",
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            authorization: auth,
            // Without version 4 Langfuse can hold the data for up to ten minutes before it shows.
            "x-langfuse-ingestion-version": "4",
          },
          body,
          signal: AbortSignal.timeout(Buffer.byteLength(json) > MAX_BODY_BYTES ? LARGE_TIMEOUT_MS : timeoutMs),
        });
        // The answer is not read: free the connection.
        await res.body?.cancel().catch(() => undefined);
        if (res.status >= 200 && res.status < 300) return { outcome: "sent" };
        if (PERMANENT.has(res.status)) return { outcome: "permanent", status: res.status };
        return { outcome: "transient", status: res.status };
      } catch (e) {
        // The name only: the message of a fetch error can hold the URL.
        return { outcome: "broken", error: (e as Error).name };
      }
    },
  };
}
