/**
 * Drain an HTTP server on shutdown: stop accepting connections, let in-flight requests
 * (SSE streams included) finish, and give up at a deadline.
 */
import type { Server } from "node:http";

/** Used when the config has no upstream timeout (`forwardTimeoutMs` 0 or unset). */
export const DEFAULT_DRAIN_MS = 600_000;
/** How often keep-alive sockets that went idle after their last response are closed. */
const IDLE_SWEEP_MS = 250;

/**
 * How long a shutdown waits for open requests. A request lives at most `server.forwardTimeoutMs`,
 * so that is the single source: a deploy then never cuts a request that the proxy would still allow.
 * `PROXY_SHUTDOWN_DRAIN_MS` (a non-negative integer) overrides it; an invalid value is ignored.
 */
export function resolveDrainMs(raw: string | undefined, forwardTimeoutMs: number | undefined): number {
  const fromConfig = forwardTimeoutMs && forwardTimeoutMs > 0 ? forwardTimeoutMs : DEFAULT_DRAIN_MS;
  if (raw === undefined || raw.trim() === "") return fromConfig;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fromConfig;
}

export interface DrainResult {
  /** True when the deadline hit while a connection was still open. */
  forced: boolean;
}

/**
 * Resolves when every connection has ended or `deadlineMs` has passed. It never closes a
 * connection that is serving a request; at the deadline the caller exits the process.
 * Upgraded sockets (the Codex WebSocket) keep the server open, so they end at the deadline too.
 */
export function drainServer(server: Server, deadlineMs: number): Promise<DrainResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (forced: boolean): void => {
      if (settled) return;
      settled = true;
      clearInterval(sweep);
      clearTimeout(deadline);
      resolve({ forced });
    };
    // close() refuses new connections at once and calls back when the last one has ended.
    server.close(() => finish(false));
    // An idle keep-alive socket would hold close() open until its timeout.
    server.closeIdleConnections();
    const sweep = setInterval(() => server.closeIdleConnections(), IDLE_SWEEP_MS);
    const deadline = setTimeout(() => finish(true), deadlineMs);
    // The caller owns the process lifetime; these timers must not keep it alive.
    sweep.unref();
    deadline.unref();
  });
}
