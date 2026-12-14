/**
 * Sends the outbox rows of the session webhooks.
 *
 * One timer per served instance. A tick claims one row, sends it, and finishes it before it claims the
 * next, so the lease on the row always covers the one request that is in flight. A row holds the newest
 * snapshot of one session, so a send never starts for an older snapshot after a newer one.
 *
 * Outcome of one send:
 *   2xx                      the row is done (deleted)
 *   4xx except 408 and 429   the receiver refused it; no retry, the row is kept as `dead`
 *   anything else            retried with backoff, `dead` after the last attempt
 */
import type { ClaimedOutboxRow, WebhookRecord } from "../types.js";
import { SIGNATURE_HEADER, signBody } from "./session-event.js";

/** What the worker needs from the metadata service of an instance. */
export interface DeliveryPort {
  claimNextOutbox(now: string, leaseMs: number): Promise<ClaimedOutboxRow | null>;
  completeOutbox(id: string, leaseToken: string, eventId: string): Promise<void>;
  failOutbox(id: string, leaseToken: string, eventId: string, error: string, nextAttemptAt: string, dead: boolean): Promise<void>;
  getWebhookForDelivery(webhookId: string): Promise<WebhookRecord | null>;
  getSessionForDelivery(sessionId: string): Promise<{ task_id: string } | null>;
  getTaskById(taskId: string): Promise<unknown | null>;
}

export interface DeliveryLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface DeliveryWorkerOptions {
  getService: (instanceId: string) => Promise<DeliveryPort>;
  logger: DeliveryLogger;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  batchSize?: number;
  requestTimeoutMs?: number;
  leaseMs?: number;
  /** After this many failed attempts the row becomes `dead`. */
  maxAttempts?: number;
  /** Delay before the next attempt, by the number of attempts made so far. */
  backoffMs?: (attempts: number) => number;
}

export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_BATCH_SIZE = 20;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_LEASE_MS = 30_000;
/** About one day with the schedule below: 5 short steps, then one hour each. */
export const DEFAULT_MAX_ATTEMPTS = 30;

const BACKOFF_STEPS_MS = [10_000, 30_000, 60_000, 300_000, 900_000];
const BACKOFF_LAST_MS = 3_600_000;

/** Delay after the `attempts`-th failed attempt: 10 s, 30 s, 1 min, 5 min, 15 min, then 1 h. */
export function defaultBackoffMs(attempts: number): number {
  return BACKOFF_STEPS_MS[Math.max(attempts, 1) - 1] ?? BACKOFF_LAST_MS;
}

/** A 4xx answer means the receiver refused the event for good, except for these two that ask for a retry. */
export function isPermanentRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

type Outcome = { kind: "done" } | { kind: "refused"; error: string } | { kind: "retry"; error: string };

export class WebhookDeliveryWorker {
  private readonly getService: DeliveryWorkerOptions["getService"];
  private readonly logger: DeliveryLogger;
  private readonly doFetch: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly requestTimeoutMs: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly backoffMs: (attempts: number) => number;

  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly stopController = new AbortController();
  private stopped = false;

  constructor(opts: DeliveryWorkerOptions) {
    this.getService = opts.getService;
    this.logger = opts.logger;
    this.doFetch = opts.fetch ?? fetch;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
    this.maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.backoffMs = opts.backoffMs ?? defaultBackoffMs;
  }

  /** Start the timer of an instance, and run one pass at once so rows left from before a restart go out. */
  registerInstance(instanceId: string): void {
    if (this.stopped || this.timers.has(instanceId)) return;
    const timer = setInterval(() => void this.tick(instanceId), this.pollIntervalMs);
    timer.unref();
    this.timers.set(instanceId, timer);
    void this.tick(instanceId);
  }

  unregisterInstance(instanceId: string): void {
    const timer = this.timers.get(instanceId);
    if (timer) clearInterval(timer);
    this.timers.delete(instanceId);
  }

  /** Stop all timers, cancel requests in flight, and wait for the running ticks. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    this.stopController.abort();
    await Promise.allSettled([...this.running.values()]);
  }

  /**
   * One pass over an instance. Does nothing while the previous pass of that instance still runs.
   * Returns when the pass ends. Exposed for tests.
   */
  tick(instanceId: string): Promise<void> {
    const active = this.running.get(instanceId);
    if (active) return active;
    if (this.stopped) return Promise.resolve();
    const pass = this.runTick(instanceId).finally(() => this.running.delete(instanceId));
    this.running.set(instanceId, pass);
    return pass;
  }

  private async runTick(instanceId: string): Promise<void> {
    let port: DeliveryPort;
    try {
      port = await this.getService(instanceId);
    } catch (err) {
      this.logger.warn(`[webhook-delivery] service unavailable instance=${instanceId}: ${errorName(err)}`);
      return;
    }
    for (let sent = 0; sent < this.batchSize && !this.stopped; sent++) {
      try {
        const row = await port.claimNextOutbox(new Date().toISOString(), this.leaseMs);
        if (!row) return;
        await this.deliver(port, row);
      } catch (err) {
        // A store failure ends this pass; the next tick tries again, and an unfinished lease runs out.
        this.logger.warn(`[webhook-delivery] pass stopped instance=${instanceId}: ${errorName(err)}`);
        return;
      }
    }
  }

  private async deliver(port: DeliveryPort, row: ClaimedOutboxRow): Promise<void> {
    const webhook = await port.getWebhookForDelivery(row.webhook_id);
    if (!webhook) {
      // The webhook was deleted while the row waited: nothing to send to.
      await port.completeOutbox(row.id, row.lease_token, row.event_id);
      return;
    }
    // The session or its task was deleted while the row waited (for example by an older image that
    // knew nothing of the outbox): there is nothing left to report.
    const session = await port.getSessionForDelivery(row.session_id);
    if (!session || !(await port.getTaskById(session.task_id))) {
      await port.completeOutbox(row.id, row.lease_token, row.event_id);
      return;
    }
    const outcome = await this.send(webhook, row);
    // Stopping cancels the request in flight. That is not a failed attempt: the lease runs out and the row is sent again.
    if (this.stopped && outcome.kind === "retry") return;
    const attempt = row.attempts + 1;
    if (outcome.kind === "done") {
      await port.completeOutbox(row.id, row.lease_token, row.event_id);
      this.logger.info(`[webhook-delivery] delivered webhook=${row.webhook_id} session=${row.session_id} attempt=${attempt}`);
      return;
    }
    const dead = outcome.kind === "refused" || attempt >= this.maxAttempts;
    const nextAt = new Date(Date.now() + this.backoffMs(attempt)).toISOString();
    await port.failOutbox(row.id, row.lease_token, row.event_id, outcome.error, nextAt, dead);
    this.logger.warn(
      `[webhook-delivery] ${dead ? "dead" : "retry"} webhook=${row.webhook_id} session=${row.session_id} attempt=${attempt} error=${outcome.error}`,
    );
  }

  private async send(webhook: WebhookRecord, row: ClaimedOutboxRow): Promise<Outcome> {
    try {
      const res = await this.doFetch(webhook.url, {
        method: "POST",
        headers: { "content-type": "application/json", [SIGNATURE_HEADER]: signBody(webhook.secret, row.payload) },
        body: row.payload,
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(this.requestTimeoutMs), this.stopController.signal]),
      });
      // The answer body is not needed; free the connection.
      await res.body?.cancel().catch(() => undefined);
      if (res.status >= 200 && res.status < 300) return { kind: "done" };
      const error = `http ${res.status}`;
      return isPermanentRefusal(res.status) ? { kind: "refused", error } : { kind: "retry", error };
    } catch (err) {
      // Only the kind of failure is kept: a message could carry the URL.
      return { kind: "retry", error: `request failed: ${errorName(err)}` };
    }
  }
}

function errorName(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    return typeof code === "string" ? `${err.name} ${code}` : err.name;
  }
  return "unknown error";
}
