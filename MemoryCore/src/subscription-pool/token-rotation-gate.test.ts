import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubscriptionPoolScheduler } from "./pool-scheduler.js";
import { createPoolFixture, fakeAdapter, usageReading, type PoolFixture } from "./test-support.js";

const HOUR = 60 * 60 * 1000;

/**
 * Every Core path that could rotate a pool token goes through `runSubscriptionTokenRefresh`.
 * While Devices own the refresh, none of them may reach the provider's token endpoint.
 */
describe("token rotation gate", () => {
  let fx: PoolFixture;
  let adapter: ReturnType<typeof fakeAdapter>;

  async function setup(devicesRefreshTokens: boolean) {
    fx = await createPoolFixture();
    adapter = fakeAdapter({ fetchModels: async () => [{ id: "m1", display_name: "m1" } as never] });
    fx.svc.setSubscriptionPoolHooks({ adapterFor: () => adapter, devicesRefreshTokens });
  }

  afterEach(async () => {
    await fx.store.close();
  });

  /** An account whose access token is about to expire, so each path would refresh it. */
  const expiring = () => fx.addAccount({ token_expires_at: Date.now() + 30_000 });

  type Path = [name: string, run: (id: string) => Promise<unknown>];
  const paths: Path[] = [
    ["scheduler refresh calls", async (id) => {
      // The two calls the scheduler timers and the interval pass make.
      await fx.svc.runSubscriptionTokenRefresh(id, { ifExpiresWithinMs: 11 * 60_000 });
      await fx.svc.runSubscriptionTokenRefresh(id);
    }],
    ["usage check", (id) => fx.svc.runSubscriptionUsageCheck(id, { refreshModels: false })],
    ["proxy 401 refresh", (id) => fx.svc.refreshSubscriptionAccount(id)],
    ["reset credit redeem", (id) => fx.svc.redeemSubscriptionResetCredit(id, "credit-1", "req-1").catch(() => undefined)],
    ["pool model list read", async () => fx.svc.refreshPoolModelsOfGroups([fx.groupId])],
  ];

  it.each(paths)("with devices refreshing: %s makes no provider refresh call and keeps the stored login", async (_name, run) => {
    await setup(true);
    adapter.fetchUsage.mockResolvedValue(usageReading());
    const account = await expiring();
    await run(account.account_id);
    expect(adapter.refresh).not.toHaveBeenCalled();
    const after = await fx.store.getSubscriptionAccount(account.account_id);
    expect(after).toMatchObject({ access_token: account.access_token, refresh_token: account.refresh_token, token_expires_at: account.token_expires_at });
  });

  it.each(paths.slice(0, 4))("without the flag: %s still refreshes as before", async (name, run) => {
    await setup(false);
    adapter.fetchUsage.mockResolvedValue(usageReading());
    const account = await expiring();
    await run(account.account_id);
    expect(adapter.refresh, name).toHaveBeenCalled();
  });

  it("the scheduler interval pass makes no refresh call with devices refreshing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await setup(true);
      await expiring();
      const scheduler = new SubscriptionPoolScheduler({ getService: async () => fx.svc, checkIntervalMs: 24 * HOUR, logger: {}, accountGapMs: 0 });
      fx.svc.setSubscriptionPoolHooks({ onAccountChanged: (id, change) => scheduler.syncAccount(id, change) });
      const done = scheduler.registerInstance("default");
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      scheduler.stop();
      expect(adapter.refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("token rotation call sites", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "node_modules" ? [] : sources(full);
    return /\.ts$/.test(name) && !/\.(test|contract)\.ts$/.test(name) && !name.endsWith("test-support.ts") ? [full] : [];
  });
  const hits = (needle: RegExp) => sources(root).flatMap((file) => readFileSync(file, "utf8").split("\n")
    .map((text, i) => ({ file: path.relative(root, file), line: i + 1, text }))
    .filter((l) => needle.test(l.text) && !l.text.trim().startsWith("*") && !l.text.trim().startsWith("//")));

  it("only token-refresher.ts calls the provider's refresh, and only metadata-service calls the refresher", () => {
    expect(hits(/\badapter\.refresh\(/).map((h) => h.file)).toEqual(["subscription-pool/token-refresher.ts"]);
    expect(hits(/\brefreshAccountTokens\(/).map((h) => h.file).filter((f) => f !== "subscription-pool/token-refresher.ts"))
      .toEqual(["metadata/service/metadata-service.ts"]);
  });

  it("every caller of the refresher method is a known path behind the gate", () => {
    const callers = hits(/\brunSubscriptionTokenRefresh\(/).map((h) => `${h.file}`);
    const counts = callers.reduce<Record<string, number>>((acc, f) => ({ ...acc, [f]: (acc[f] ?? 0) + 1 }), {});
    // metadata-service: definition, usage check, redeem, proxy 401, pool model read (two calls).
    // pool-scheduler: the target interface, the interval pass, the refresh timer, the retry timer. Adding a caller must be a conscious change here.
    expect(counts).toEqual({ "metadata/service/metadata-service.ts": 6, "subscription-pool/pool-scheduler.ts": 4 });
  });

  it("the gate sits inside runSubscriptionTokenRefresh before the provider call", () => {
    const text = readFileSync(path.join(root, "metadata/service/metadata-service.ts"), "utf8");
    const start = text.indexOf("async runSubscriptionTokenRefresh(");
    const body = text.slice(start, text.indexOf("\n  }\n", start));
    expect(body.indexOf("devicesRefreshTokens")).toBeGreaterThan(-1);
    expect(body.indexOf("devicesRefreshTokens")).toBeLessThan(body.indexOf("refreshAccountTokens("));
    expect(body.indexOf("devicesRefreshTokens")).toBeLessThan(body.indexOf("notifySubscriptionAccount("));
  });
});
