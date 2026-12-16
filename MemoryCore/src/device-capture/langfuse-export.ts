/**
 * Sends one trace (OTLP/HTTP JSON) to Langfuse and says what to do next. It does not use the global OpenTelemetry SDK:
 * that one forwards only `ai.*` spans and swallows export errors, and here every id is set by the caller and the
 * HTTP status decides whether a turn counts as sent.
 */

import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

export interface LangfuseSettings {
  enabled: boolean;
  host: string;
  publicKey: string;
  secretKey: string;
}

export type SendOutcome =
  /** 2xx: Langfuse has the trace. */
  | { outcome: "sent" }
  /** Langfuse refused this trace (400, 413, 422): sending it again will not help, so it counts as a try. */
  | { outcome: "permanent"; status: number }
  /** Network error, timeout, 408, 429, 5xx and anything else: Langfuse or the key is the problem, not the trace. Try later. */
  | { outcome: "transient"; status?: number; error?: string };

export interface LangfuseSender {
  send(json: string): Promise<SendOutcome>;
}

const PERMANENT = new Set([400, 413, 422]);
const TIMEOUT_MS = 60_000;

/** A sender, or null when Langfuse is off or the host or a key is missing. */
export function createLangfuseSender(cfg: LangfuseSettings, fetchImpl: typeof fetch = fetch, timeoutMs = TIMEOUT_MS): LangfuseSender | null {
  if (!cfg.enabled || !cfg.host || !cfg.publicKey || !cfg.secretKey) return null;
  const url = `${cfg.host.replace(/\/+$/, "")}/api/public/otel/v1/traces`;
  const auth = `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64")}`;
  return {
    async send(json) {
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            authorization: auth,
            // Without version 4 Langfuse can hold the data for up to ten minutes before it shows.
            "x-langfuse-ingestion-version": "4",
          },
          body: await gzipAsync(Buffer.from(json)),
          signal: AbortSignal.timeout(timeoutMs),
        });
        // The answer is not read: free the connection.
        await res.body?.cancel().catch(() => undefined);
        if (res.status >= 200 && res.status < 300) return { outcome: "sent" };
        if (PERMANENT.has(res.status)) return { outcome: "permanent", status: res.status };
        return { outcome: "transient", status: res.status };
      } catch (e) {
        // The name only: the message of a fetch error can hold the URL.
        return { outcome: "transient", error: (e as Error).name };
      }
    },
  };
}
