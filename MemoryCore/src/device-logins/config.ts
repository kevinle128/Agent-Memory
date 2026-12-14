/**
 * Device login settings. The feature is off unless DEVICE_LOGINS_ENABLED is true.
 * With the flag on, Core refuses to start without an encryption key.
 */

export interface DeviceLoginKeyring {
  /** Key id written with each blob. */
  activeId: string;
  /** id -> 32-byte AES-256 key. Old keys stay here so old blobs still open. */
  keys: Map<string, Buffer>;
}

export interface DeviceLoginConfig {
  enabled: boolean;
  keyring: DeviceLoginKeyring;
  redisUrl?: string;
  /** Prefix of every Redis key the feature writes. */
  redisPrefix: string;
  /**
   * How long before access-token expiry the refresh key expires. agy treats a token with under ~5 minutes left
   * as expired, and a run started on the previous token must still finish, so the default is 20 minutes.
   */
  refreshLeadMs: number;
  /** A Device must answer a refresh command (`refreshing` or `refresh-done`) within this time, or the next one is asked. */
  leaseMs: number;
  /** Longest lease, including `refreshing` pings. */
  leaseMaxMs: number;
  /** A device with no heartbeat for this long is offline. */
  heartbeatTimeoutMs: number;
}

const TRUE = new Set(["1", "true", "yes", "on"]);

export function parseKeyring(raw: string | undefined, activeId: string | undefined): DeviceLoginKeyring {
  const keys = new Map<string, Buffer>();
  for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const at = part.indexOf(":");
    const id = at > 0 ? part.slice(0, at).trim() : "";
    const key = Buffer.from(at > 0 ? part.slice(at + 1) : "", "base64");
    if (!id || key.length !== 32) {
      throw new Error("DEVICE_LOGIN_KEYS must be a comma list of <id>:<base64 of 32 bytes>");
    }
    // A reused id would silently replace the key that opens every blob sealed under it.
    if (keys.has(id)) throw new Error(`DEVICE_LOGIN_KEYS contains duplicate key id: ${id}`);
    keys.set(id, key);
  }
  if (keys.size === 0) throw new Error("DEVICE_LOGIN_KEYS is required when DEVICE_LOGINS_ENABLED is true");
  const active = activeId?.trim() || [...keys.keys()][0]!;
  if (!keys.has(active)) throw new Error("DEVICE_LOGIN_ACTIVE_KEY_ID does not match a key in DEVICE_LOGIN_KEYS");
  return { activeId: active, keys };
}

/** True when DEVICE_LOGINS_ENABLED is on. Reads the flag only; it never throws. */
export function deviceLoginsFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUE.has((env.DEVICE_LOGINS_ENABLED ?? "").toLowerCase());
}

/** Returns null when the feature is off. Throws when it is on without a usable key. */
export function readDeviceLoginConfig(env: NodeJS.ProcessEnv = process.env): DeviceLoginConfig | null {
  if (!deviceLoginsFlagOn(env)) return null;
  const ms = (name: string, fallback: number): number => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    enabled: true,
    keyring: parseKeyring(env.DEVICE_LOGIN_KEYS, env.DEVICE_LOGIN_ACTIVE_KEY_ID),
    redisUrl: env.DEVICE_LOGIN_REDIS_URL?.trim() || undefined,
    redisPrefix: env.DEVICE_LOGIN_REDIS_PREFIX?.trim() || "am:dl:",
    // agy treats a token with under ~5 min left as expired; the lead also covers a run that started on the previous token.
    refreshLeadMs: ms("DEVICE_LOGIN_REFRESH_LEAD_MS", 1_200_000),
    leaseMs: ms("DEVICE_LOGIN_LEASE_MS", 30_000),
    leaseMaxMs: ms("DEVICE_LOGIN_LEASE_MAX_MS", 120_000),
    heartbeatTimeoutMs: ms("DEVICE_LOGIN_HEARTBEAT_TIMEOUT_MS", 45_000),
  };
}
