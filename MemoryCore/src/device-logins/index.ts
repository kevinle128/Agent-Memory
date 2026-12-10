import type { DeviceLoginConfig } from "./config.js";
import { createRedisRefreshKeys, MemoryRefreshKeys, type RefreshKeys } from "./refresh-keys.js";
import type { PoolPort } from "./pool-port.js";
import type { DeviceLoginService } from "./service.js";
import { DeviceLoginStore } from "./store.js";

export { deviceLoginsFlagOn, readDeviceLoginConfig } from "./config.js";
export type { DeviceIdentity, DeviceLoginService } from "./service.js";
export { poolPortOf } from "./pool-port.js";

/**
 * Builds and starts the service on the metadata SQLite file. The service module (and `ws`)
 * is loaded here, so a Core with the flag off never loads it.
 * Throws when the Redis URL is set but unreachable.
 */
export async function startDeviceLogins(opts: {
  dbPath: string;
  config: DeviceLoginConfig;
  /** What the logins write to the pool (see pool-port.ts). */
  pool: PoolPort;
  log: { info(msg: string): void; warn(msg: string): void };
}): Promise<DeviceLoginService> {
  const { config, log } = opts;
  const { DeviceLoginService: Service } = await import("./service.js");
  const store = new DeviceLoginStore(opts.dbPath);
  store.init();
  let keys: RefreshKeys | undefined;
  let service: DeviceLoginService | undefined;
  try {
    if (config.redisUrl) {
      keys = await createRedisRefreshKeys(config.redisUrl, config.redisPrefix, log);
    } else {
      log.warn("device-logins: DEVICE_LOGIN_REDIS_URL is not set; refresh timers run in this process only");
      keys = new MemoryRefreshKeys();
    }
    service = new Service(store, keys, config, log, opts.pool);
    await service.start();
    log.info("device-logins: started");
    return service;
  } catch (err) {
    // A start that fails leaves nothing open behind it.
    if (service) await service.stop().catch(() => {});
    else await keys?.close().catch(() => {});
    try { store.close(); } catch { /* already closed */ }
    throw err;
  }
}
