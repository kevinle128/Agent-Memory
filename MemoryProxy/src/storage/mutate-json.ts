/**
 * Atomic read-modify-write of one JSON value. `fn` returns the new value, or undefined to
 * leave the key as it is, or null to delete it. SQLite does it in one IMMEDIATE transaction (safe across processes);
 * the other backends fall back to a per-key lock, which only covers one process.
 */
import type { ProxyStorage } from "./proxy-storage.js";
import { withPerKeyLock } from "./per-key-mutex.js";

export function mutateJSON<T>(
  storage: ProxyStorage,
  key: string,
  fn: (current: T | null) => T | null | undefined,
): Promise<void> {
  if (storage.mutateJSON) return storage.mutateJSON<T>(key, fn);
  return withPerKeyLock(`mutate:${key}`, async () => {
    const next = fn(await storage.getJSON<T>(key));
    if (next === null) await storage.del(key);
    else if (next !== undefined) await storage.putJSON(key, next);
  });
}
