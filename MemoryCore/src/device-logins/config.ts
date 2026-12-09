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
  /** How long before access-token expiry the refresh key expires. */
  refreshLeadMs: number;
  /** First lease on a refresh command. */
  leaseMs: number;
  /** Longest lease, including `refreshing` pings. */
  leaseMaxMs: number;
  /** A device with no heartbeat for this long is offline. */
  heartbeatTimeoutMs: number;
  /** When true, no candidate answering within its lease moves the account to needs_login. */
  noRefreshGrace: boolean;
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

/** Returns null when the feature is off. Throws when it is on without a usable key. */
export function readDeviceLoginConfig(env: NodeJS.ProcessEnv = process.env): DeviceLoginConfig | null {
  if (!TRUE.has((env.DEVICE_LOGINS_ENABLED ?? "").toLowerCase())) return null;
  const ms = (name: string, fallback: number): number => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    enabled: true,
    keyring: parseKeyring(env.DEVICE_LOGIN_KEYS, env.DEVICE_LOGIN_ACTIVE_KEY_ID),
    redisUrl: env.DEVICE_LOGIN_REDIS_URL?.trim() || undefined,
    redisPrefix: env.DEVICE_LOGIN_REDIS_PREFIX?.trim() || "am:dl:",
    refreshLeadMs: ms("DEVICE_LOGIN_REFRESH_LEAD_MS", 10 * 60_000),
    leaseMs: ms("DEVICE_LOGIN_LEASE_MS", 30_000),
    leaseMaxMs: ms("DEVICE_LOGIN_LEASE_MAX_MS", 120_000),
    heartbeatTimeoutMs: ms("DEVICE_LOGIN_HEARTBEAT_TIMEOUT_MS", 45_000),
    noRefreshGrace: TRUE.has((env.DEVICE_LOGIN_NO_REFRESH_GRACE ?? "").toLowerCase()),
  };
}
