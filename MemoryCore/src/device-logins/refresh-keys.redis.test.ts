/**
 * Integration test against a real Redis container: the keyspace expired event is what
 * triggers a refresh, so a mock would prove nothing. Skipped when docker is not available.
 */

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRedisRefreshKeys, type RedisRefreshKeys } from "./refresh-keys.js";
import { runCleanup, setup } from "./test-gateway.js";

const IMAGE = process.env.TEST_REDIS_IMAGE ?? "redis:6.2-alpine";
const NAME = `dl-redis-test-${process.pid}`;

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let dockerOk = true;
try { docker("info", "--format", "{{.ServerVersion}}"); } catch { dockerOk = false; }

describe.skipIf(!dockerOk)("refresh keys on a real Redis", () => {
  let url = "";
  const opened: RedisRefreshKeys[] = [];

  beforeAll(async () => {
    docker("run", "-d", "--rm", "--name", NAME, "-p", "127.0.0.1::6379", IMAGE);
    const port = docker("port", NAME, "6379/tcp").split(":").pop()!;
    url = `redis://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try { if (docker("exec", NAME, "redis-cli", "ping") === "PONG") return; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("redis container did not start");
  }, 60_000);

  afterAll(async () => {
    for (const k of opened) await k.close().catch(() => {});
    if (dockerOk) try { docker("rm", "-f", NAME); } catch { /* already gone */ }
  });

  const open = async () => {
    const keys = await createRedisRefreshKeys(url, "test:dl:", { warn: () => {} });
    opened.push(keys);
    return keys;
  };

  it("fires the expired callback with the account id when the refresh key expires", async () => {
    const keys = await open();
    const fired = new Promise<string>((resolve) => keys.onExpired(resolve));
    const started = Date.now();
    await keys.arm("claude:a@x.com", 400);
    expect(await fired).toBe("claude:a@x.com");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("does not fire for an account whose key was removed, and ignores other keys", async () => {
    const keys = await open();
    const fired: string[] = [];
    keys.onExpired((id) => fired.push(id));
    await keys.arm("gone", 300);
    await keys.disarm("gone");
    await keys.mirrorPresence("device-1", 300); // a presence key expires too, but is not a refresh key
    await new Promise((r) => setTimeout(r, 1500));
    expect(fired).toEqual([]);
  });

  it("replaces an earlier key of the same account with the new time", async () => {
    const keys = await open();
    const fired: string[] = [];
    keys.onExpired((id) => fired.push(id));
    await keys.arm("acc", 300);
    await keys.arm("acc", 60_000);
    await new Promise((r) => setTimeout(r, 1200));
    expect(fired).toEqual([]);
    await keys.disarm("acc");
  });

  it("reports a guaranteed event stream and signals ready again after the subscriber connection drops", async () => {
    const keys = await open();
    expect(keys.eventsGuaranteed()).toBe(true);
    let ready = 0;
    keys.onReady(() => { ready += 1; });
    docker("exec", NAME, "redis-cli", "client", "kill", "type", "pubsub");
    const until = Date.now() + 10_000;
    while (ready === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    expect(ready).toBeGreaterThan(0);
    // The restored subscription still delivers events.
    const fired = new Promise<string>((resolve) => keys.onExpired(resolve));
    await keys.arm("after-drop", 300);
    expect(await fired).toBe("after-drop");
  });

  it("rebuilds a lost future schedule at reconnect: the key is deleted before it is due and the refresh still fires on time", async () => {
    const keys = await open();
    const g = await setup({ keys, config: { refreshLeadMs: 500 } });
    const sent: string[] = [];
    g.store.upsertDevice({ deviceId: "m1", userId: g.userA, installId: "i-m1", keyId: "k-m1" }, Date.now());
    g.store.setAssignment("m1", "claude", "claude:a@x.com", Date.now());
    g.service.registry.add({ deviceId: "m1", userId: g.userA, send: (m) => sent.push(m.type), close: () => {}, ping: () => {} }, Date.now());
    g.service.registry.heartbeat("m1", Date.now(), { tools: ["claude"], sessions: { claude: 1 } });
    await g.seedLogin("a", "claude:a@x.com", "claude", { expiresAt: Date.now() + 4000 }); // due in about 3.5 s
    docker("exec", NAME, "redis-cli", "del", "test:dl:refresh:claude:a@x.com");
    docker("exec", NAME, "redis-cli", "client", "kill", "type", "pubsub"); // the subscriber reconnects and the coordinator re-arms
    const due = g.store.getPending("claude:a@x.com")!;
    await new Promise((r) => setTimeout(r, Math.max(0, due - Date.now()) + 1500));
    expect(sent).toContain("refresh-now");
    await runCleanup();
  }, 30_000);

  it("keeps the list of devices with a session next to the refresh key, and removes it when the list is empty", async () => {
    const keys = await open();
    await keys.mirrorSessions("acc-1", ["d1", "d2"], 60_000);
    expect(docker("exec", NAME, "redis-cli", "get", "test:dl:sessions:acc-1")).toBe('["d1","d2"]');
    await keys.mirrorSessions("acc-1", [], 60_000);
    expect(docker("exec", NAME, "redis-cli", "exists", "test:dl:sessions:acc-1")).toBe("0");
  });

  it("keeps the notify flags that were already set", async () => {
    docker("exec", NAME, "redis-cli", "config", "set", "notify-keyspace-events", "K$");
    await open();
    const flags = docker("exec", NAME, "redis-cli", "config", "get", "notify-keyspace-events").split("\n")[1]!;
    expect(flags).toContain("K");
    expect(flags).toContain("$");
    expect(flags).toContain("E");
    expect(flags).toContain("x");
  });
});
