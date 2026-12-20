/**
 * The clock that says "this login must be refreshed now". Redis key expiry is the
 * trigger: `refresh:<account>` is set with a TTL and Core listens for the expired event.
 * The in-process variant keeps the same contract for tests and for a Core without Redis.
 * Presence mirrors (`device:<id>`) are for the Panel only and never drive a decision.
 */

export interface RefreshKeys {
  /** (Re)sets the account's refresh key. It replaces an earlier key of the same account. */
  arm(accountId: string, ttlMs: number): Promise<void>;
  disarm(accountId: string): Promise<void>;
  onExpired(cb: (accountId: string) => void): void;
  /**
   * Called when the expired-event subscription is (re)connected. Events sent while it was down
   * are lost, so the caller reconciles its pending records then.
   */
  onReady(cb: () => void): void;
  /** False when Redis cannot be trusted to send the expired event (the caller adds its own timer). */
  eventsGuaranteed(): boolean;
  mirrorPresence(deviceId: string, ttlMs: number): Promise<void>;
  /**
   * Keeps the Devices bound to an account that have a live session, most recent first, next to the refresh
   * key. An empty list removes it. This Core also holds the list in memory (commands go only to a device with a
   * socket here), so the copy is for other readers and never drives a decision.
   */
  mirrorSessions(accountId: string, deviceIds: string[], ttlMs: number): Promise<void>;
  close(): Promise<void>;
}

/** Longest delay Node's setTimeout takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class MemoryRefreshKeys implements RefreshKeys {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private cb: (accountId: string) => void = () => {};

  async arm(accountId: string, ttlMs: number): Promise<void> {
    clearTimeout(this.timers.get(accountId));
    const slice = Math.max(1, Math.min(ttlMs, MAX_TIMER_MS));
    const rest = ttlMs - slice;
    const t = setTimeout(() => {
      this.timers.delete(accountId);
      if (rest > 0) void this.arm(accountId, rest);
      else this.cb(accountId);
    }, slice);
    t.unref?.();
    this.timers.set(accountId, t);
  }

  async disarm(accountId: string): Promise<void> {
    clearTimeout(this.timers.get(accountId));
    this.timers.delete(accountId);
  }

  onExpired(cb: (accountId: string) => void): void {
    this.cb = cb;
  }

  onReady(): void {}

  eventsGuaranteed(): boolean {
    return true;
  }

  async mirrorPresence(): Promise<void> {}

  readonly sessionLists = new Map<string, string[]>();

  async mirrorSessions(accountId: string, deviceIds: string[]): Promise<void> {
    if (deviceIds.length === 0) this.sessionLists.delete(accountId);
    else this.sessionLists.set(accountId, [...deviceIds]);
  }

  async close(): Promise<void> {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}

interface RedisLike {
  set(key: string, value: string, mode: "PX", ttl: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  config(op: "GET", name: string): Promise<string[]>;
  config(op: "SET", name: string, value: string): Promise<unknown>;
  duplicate(): RedisLike;
  psubscribe(pattern: string): Promise<unknown>;
  on(event: "pmessage", cb: (pattern: string, channel: string, message: string) => void): unknown;
  on(event: "ready", cb: () => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  quit(): Promise<unknown>;
  disconnect(): void;
}

export class RedisRefreshKeys implements RefreshKeys {
  private cb: (accountId: string) => void = () => {};
  private readyCb: () => void = () => {};
  private subscriber: RedisLike | null = null;
  private events = false;

  constructor(
    private readonly client: RedisLike,
    private readonly prefix: string,
    private readonly log: { warn(msg: string): void },
  ) {}

  /** Connects the expired-event subscriber. Call once before the first arm. */
  async start(): Promise<void> {
    this.events = await this.enableExpiredEvents();
    const sub = this.client.duplicate();
    sub.on("error", (err) => this.log.warn(`device-logins: redis subscriber error err=${err.message}`));
    const keyPrefix = `${this.prefix}refresh:`;
    sub.on("pmessage", (_pattern, _channel, key) => {
      if (key.startsWith(keyPrefix)) this.cb(key.slice(keyPrefix.length));
    });
    // At every (re)connect the event setting is checked again, then the caller rebuilds its keys.
    sub.on("ready", () => {
      void this.enableExpiredEvents().then((ok) => { this.events = ok; }).finally(() => this.readyCb());
    });
    this.subscriber = sub;
    await sub.psubscribe("__keyevent@*__:expired");
  }

  /** Adds the E and x flags to notify-keyspace-events and keeps every flag already set. */
  private async enableExpiredEvents(): Promise<boolean> {
    const has = (current: string): boolean => {
      const f = new Set(current.split(""));
      return f.has("E") && (f.has("x") || f.has("A"));
    };
    try {
      const current = (await this.client.config("GET", "notify-keyspace-events"))[1] ?? "";
      if (has(current)) return true;
      const flags = new Set(current.split(""));
      flags.add("E");
      flags.add("x");
      await this.client.config("SET", "notify-keyspace-events", [...flags].join(""));
      return has((await this.client.config("GET", "notify-keyspace-events"))[1] ?? "");
    } catch {
      // Managed Redis can forbid CONFIG. The setting must then be made in the Redis config.
      this.log.warn("device-logins: cannot set notify-keyspace-events; set it to include Ex on the Redis server");
      return false;
    }
  }

  onReady(cb: () => void): void {
    this.readyCb = cb;
  }

  eventsGuaranteed(): boolean {
    return this.events;
  }

  async arm(accountId: string, ttlMs: number): Promise<void> {
    await this.client.set(`${this.prefix}refresh:${accountId}`, "1", "PX", Math.max(1, Math.floor(ttlMs)));
  }

  async disarm(accountId: string): Promise<void> {
    await this.client.del(`${this.prefix}refresh:${accountId}`);
  }

  onExpired(cb: (accountId: string) => void): void {
    this.cb = cb;
  }

  async mirrorPresence(deviceId: string, ttlMs: number): Promise<void> {
    await this.client.set(`${this.prefix}device:${deviceId}`, String(Date.now()), "PX", ttlMs);
  }

  async mirrorSessions(accountId: string, deviceIds: string[], ttlMs: number): Promise<void> {
    const key = `${this.prefix}sessions:${accountId}`;
    if (deviceIds.length === 0) await this.client.del(key);
    else await this.client.set(key, JSON.stringify(deviceIds), "PX", Math.max(1, Math.floor(ttlMs)));
  }

  async close(): Promise<void> {
    this.subscriber?.disconnect();
    await this.client.quit().catch(() => this.client.disconnect());
  }
}

/**
 * An ioredis client with the connect options every Core Redis user shares. Until `started()` is called a failed connection is
 * final (no endless offline queue), so an unreachable Redis makes the start fail instead of hanging it. After that, ioredis reconnects.
 */
export async function newRedisClient(url: string, log: { warn(msg: string): void }): Promise<{ client: import("ioredis").Redis; started: () => void }> {
  const { Redis } = await import("ioredis");
  let up = false;
  const client = new Redis(url, {
    lazyConnect: true,
    retryStrategy: (times: number) => (up ? Math.min(times * 200, 2_000) : null),
  });
  client.on("error", (err: Error) => log.warn(`device-logins: redis error err=${err.message}`));
  return { client, started: () => void (up = true) };
}

/** Builds the Redis variant from a URL. ioredis is loaded only when a URL is set. */
export async function createRedisRefreshKeys(
  url: string,
  prefix: string,
  log: { warn(msg: string): void },
): Promise<RedisRefreshKeys> {
  const { client, started } = await newRedisClient(url, log);
  const keys = new RedisRefreshKeys(client as unknown as RedisLike, prefix, log);
  try {
    await client.connect();
    await keys.start();
    started();
    return keys;
  } catch (err) {
    await keys.close().catch(() => {});
    throw err;
  }
}
