import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SubscriptionQuotaWindow } from "../metadata/types.js";
import { SubscriptionProviderError } from "./providers/types.js";
import { RELOGIN_NEEDED } from "./token-refresher.js";
import { checkAccountUsage, rejectedMarker, USAGE_CHECK_FAILED } from "./usage-check.js";
import { createPoolFixture, fakeAdapter, tokens, usageReading, type PoolFixture } from "./test-support.js";

const MIN = 60 * 1000;
const NOW = 1_800_000_000_000;

function win(used_pct: number, resets_at: number | null, partial: Partial<SubscriptionQuotaWindow> = {}): SubscriptionQuotaWindow {
  return { name: "primary_window", model_scope: null, used_pct, resets_at, observed_at: NOW, source: "usage_api", ...partial };
}

describe("checkAccountUsage", () => {
  let fx: PoolFixture;

  beforeEach(async () => {
    fx = await createPoolFixture();
  });

  afterEach(async () => {
    await fx.store.close();
  });

  it("stores the usage reading and clears the failure count", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { usage_fail_count: 2, last_error: USAGE_CHECK_FAILED });
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(30, NOW + 60 * MIN)]) });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.failed).toBe(false);
    expect(result.account).toMatchObject({ usage_fail_count: 0, last_error: null, usage_updated_at: NOW });
    expect(result.account.usage.windows).toEqual([win(30, NOW + 60 * MIN)]);
  });

  it("replaces the old per-model windows with the quota group windows of the new reading", async () => {
    const account = await fx.addAccount();
    const perModel = win(30, NOW + 60 * MIN, { name: "quota", model_scope: "gemini-4-argon-high" });
    await fx.store.updateSubscriptionAccount(account.account_id, { usage: { windows: [perModel] } });
    const group = win(7, NOW + 60 * MIN, { name: "weekly", model_scope: "gemini", group_label: "Gemini Models", shared_models: ["gemini-4-argon-high"] });

    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([group]) }), 95, NOW);

    expect(result.account.usage.windows).toEqual([group]);
  });

  it("gives the adapter the account id and the windows stored before the check", async () => {
    const account = await fx.addAccount();
    const stored = win(7, NOW + 60 * MIN, { name: "weekly", model_scope: "gemini", group_label: "Gemini Models" });
    await fx.store.updateSubscriptionAccount(account.account_id, { usage: { windows: [stored] } });
    let seen: unknown;
    const adapter = fakeAdapter({ fetchUsage: async (_token, _id, options) => { seen = options; return usageReading([stored]); } });

    await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(seen).toMatchObject({ accountId: account.account_id, previousWindows: [stored] });
  });

  it("does not restore a stored window that a newer check removed while this check was in flight", async () => {
    const account = await fx.addAccount();
    const full = win(100, NOW + 60 * MIN, { name: "weekly", model_scope: "gemini", group_label: "Gemini Models", observed_at: NOW - MIN });
    await fx.store.updateSubscriptionAccount(account.account_id, { usage: { windows: [full] } });
    const newer = win(5, NOW + 60 * MIN, { name: "weekly", model_scope: "3p", group_label: "Other Models" });
    const adapter = fakeAdapter({
      fetchUsage: async (_token, _id, options) => {
        // A newer check stores a reading without the old full bucket before this fallback returns.
        await fx.store.updateSubscriptionAccount(account.account_id, { usage: { windows: [newer] } });
        return usageReading(options?.previousWindows ?? []);
      },
    });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account.usage.windows).toEqual([newer]);
    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
  });

  it("stores the plan of the reading and keeps it when a later reading has none", async () => {
    const account = await fx.addAccount();
    const plan = { type: "claude_max", rate_limit_tier: "default_claude_max_20x" };

    const stored = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => ({ ...usageReading([]), plan }) }), 95, NOW);
    expect(stored.account.plan).toEqual(plan);

    const kept = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([]) }), 95, NOW);
    expect(kept.account.plan).toEqual(plan);
  });

  it("stores the reset credits of the reading and clears them when the provider gives none", async () => {
    const account = await fx.addAccount();
    const resetCredits = {
      available: 1, usable_now: 1, note: null, observed_at: NOW,
      credits: [{ id: "credit-1", label: null, remaining: 1, total: null, expires_at: NOW + MIN, usable_now: true, unavailable_reason: null }],
    };

    const stored = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([], resetCredits) }), 95, NOW);
    expect(stored.account.reset_credits).toEqual(resetCredits);

    const cleared = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([]) }), 95, NOW);
    expect(cleared.account.reset_credits).toBeNull();
  });

  it("keeps the stored reset credits when the usage check fails", async () => {
    const account = await fx.addAccount();
    const resetCredits = { available: 0, usable_now: 0, note: "no_grant", observed_at: NOW, credits: [] };
    await fx.store.updateSubscriptionAccount(account.account_id, { reset_credits: resetCredits });

    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => { throw new Error("down"); } }), 95, NOW);

    expect(result.failed).toBe(true);
    expect(result.account.reset_credits).toEqual(resetCredits);
  });

  it("releases an exhausted account when every shared window is below the threshold", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { status: "exhausted", exhausted_until: NOW - 30_000 });
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(10, NOW + 5 * 60 * MIN), win(99, NOW + 60 * MIN, { name: "opus", model_scope: "gpt-5-codex" })]) });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
  });

  it("Check now replaces an old 429 hold with the latest 61 percent reading before reset", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "exhausted",
      exhausted_until: NOW + 7 * 24 * 60 * MIN,
      usage: { windows: [win(100, NOW + 7 * 24 * 60 * MIN, { name: "seven_day", source: "429", observed_at: NOW - MIN })] },
    });
    const reading = win(61, NOW + 7 * 24 * 60 * MIN, { name: "seven_day" });
    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([reading]) }), 95, NOW);

    expect(result.failed).toBe(false);
    expect(result.account).toMatchObject({ status: "active", exhausted_until: null, usage_updated_at: NOW });
    expect(result.account.usage.windows).toEqual([reading]);
  });

  it("drops an old synthetic 429 window absent from a successful usage response", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "exhausted",
      exhausted_until: NOW + 60 * MIN,
      usage: { windows: [win(100, NOW + 60 * MIN, { name: "five_hour", source: "429", observed_at: NOW - MIN })] },
    });
    const reading = win(61, NOW + 7 * 24 * 60 * MIN, { name: "seven_day" });
    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([reading]) }), 95, NOW);

    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
    expect(result.account.usage.windows).toEqual([reading]);
  });

  it("keeps an account exhausted until the reset the provider returns", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { status: "exhausted", exhausted_until: NOW - 30_000 });
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(100, NOW + 40 * MIN)]) });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account).toMatchObject({ status: "exhausted", exhausted_until: NOW + 40 * MIN });
  });

  it("checks again in 15 minutes when a window at the threshold has no future reset time", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { status: "exhausted", exhausted_until: NOW - 30_000 });
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(97, NOW - MIN)]) });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
    expect(result.account.usage.windows[0].resets_at).toBe(NOW + 15 * MIN);
  });

  it.each(["primary_window", "secondary_window", "five_hour", "seven_day"])("marks an active account exhausted when %s reaches 100 percent", async (name) => {
    const account = await fx.addAccount();
    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([win(100, NOW + MIN, { name })]) }), 95, NOW);
    expect(result.account).toMatchObject({ status: "exhausted", exhausted_until: NOW + MIN });
  });

  it("keeps an active account available below 100 percent, even above the threshold", async () => {
    const account = await fx.addAccount();
    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([win(99, NOW + MIN)]) }), 95, NOW);
    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
  });

  it("waits for both full shared windows to reset", async () => {
    const account = await fx.addAccount();
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(100, NOW + MIN), win(100, NOW + 60 * MIN, { name: "secondary_window" })]) });
    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);
    expect(result.account).toMatchObject({ status: "exhausted", exhausted_until: NOW + 60 * MIN });
  });

  it("rechecks a newly exhausted account when the reset is unknown", async () => {
    const account = await fx.addAccount();
    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([win(100, null)]) }), 95, NOW);
    expect(result.account).toMatchObject({ status: "exhausted", exhausted_until: NOW + 15 * MIN });
  });

  it("does not exhaust the whole account for a full per-model window", async () => {
    const account = await fx.addAccount();
    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([win(100, NOW + MIN, { model_scope: "opus" })]) }), 95, NOW);
    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
  });

  it.each(["auth_error", "disabled"] as const)("preserves %s when a usage reading is full", async (status) => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { status });
    const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter({ fetchUsage: async () => usageReading([win(100, NOW + MIN)]) }), 95, NOW);
    expect(result.account).toMatchObject({ status, exhausted_until: null });
  });

  it("marks an account plan_error when its plan is downgraded and restores active once renewed", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { status: "exhausted", exhausted_until: NOW + 30 * MIN, account_label: "acct-1@example.com (Ultra)" });

    const downgraded = await checkAccountUsage(
      fx.store,
      account.account_id,
      fakeAdapter({ fetchUsage: async () => ({ windows: [win(20, NOW + MIN)], resetCredits: null, accountLabel: "acct-1@example.com (Free)", planError: "Ultra subscription required (Free)" }) }),
      95,
      NOW,
    );
    expect(downgraded.failed).toBe(false);
    expect(downgraded.account).toMatchObject({
      status: "plan_error",
      exhausted_until: null,
      account_label: "acct-1@example.com (Free)",
      last_error: "Ultra subscription required (Free)",
    });

    const renewed = await checkAccountUsage(
      fx.store,
      account.account_id,
      fakeAdapter({ fetchUsage: async () => ({ windows: [win(20, NOW + MIN)], resetCredits: null, accountLabel: "acct-1@example.com (Ultra)", planError: null }) }),
      95,
      NOW + MIN,
    );
    expect(renewed.account).toMatchObject({
      status: "active",
      exhausted_until: null,
      account_label: "acct-1@example.com (Ultra)",
      last_error: null,
    });
  });

  it("counts a failure and keeps the stored usage", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { usage: { windows: [win(50, NOW + MIN)] } });
    const adapter = fakeAdapter({ fetchUsage: async () => { throw new Error("down"); } });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.failed).toBe(true);
    expect(result.account).toMatchObject({ usage_fail_count: 1, last_error: USAGE_CHECK_FAILED });
    expect(result.account.usage.windows).toEqual([win(50, NOW + MIN)]);
  });

  it("releases by time when the usage API fails after the reset", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { status: "exhausted", exhausted_until: NOW - 30_000 });
    const adapter = fakeAdapter({ fetchUsage: async () => { throw new Error("down"); } });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
  });

  it("does not release early when the usage API fails before the reset", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, { status: "exhausted", exhausted_until: NOW + 10 * MIN });
    const adapter = fakeAdapter({ fetchUsage: async () => { throw new Error("down"); } });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account).toMatchObject({ status: "exhausted", exhausted_until: NOW + 10 * MIN });
  });

  it("calls the provider with the stored token and account id", async () => {
    const account = await fx.addAccount();
    const adapter = fakeAdapter();
    await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);
    expect(adapter.fetchUsage).toHaveBeenCalledWith("access-1", "acct-1", expect.objectContaining({ projectId: null, previousWindows: [] }));
  });

  it("drops a stale window the provider no longer returns, so the account is released", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "exhausted",
      exhausted_until: NOW - 30_000,
      usage: { windows: [win(100, NOW - 30_000, { name: "primary", source: "429" }), win(100, NOW - 30_000, { name: "secondary_window", source: "429" })] },
    });
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(10, NOW + 5 * 60 * MIN)]) });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account).toMatchObject({ status: "active", exhausted_until: null });
    expect(result.account.usage.windows.map((w) => w.name)).toEqual(["primary_window"]);
  });

  it("drops an older usage API window that the new reading sends under another name", async () => {
    const account = await fx.addAccount();
    const weeklyReset = NOW + 4 * 24 * 60 * MIN;
    await fx.store.updateSubscriptionAccount(account.account_id, {
      usage: { windows: [
        win(14, weeklyReset, { observed_at: NOW - MIN }),
        win(50, NOW + 60 * MIN, { name: "header_only", source: "header", observed_at: NOW - MIN }),
      ] },
    });
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(15, weeklyReset, { name: "secondary_window" })]) });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account.usage.windows.map((w) => w.name).sort()).toEqual(["header_only", "secondary_window"]);
  });

  it("never sets an exhaustion time in the past", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "exhausted",
      exhausted_until: NOW - 30_000,
      usage: { windows: [win(100, NOW - MIN, { name: "weekly", source: "429" })] },
    });
    const adapter = fakeAdapter({ fetchUsage: async () => usageReading([win(100, NOW + 30 * MIN)]) });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.account.exhausted_until).toBe(NOW + 30 * MIN);
  });

  it("marks a window that is stuck at the limit at the threshold of the account", async () => {
    const low = await fx.addAccount({ threshold_pct: 70 });
    const high = await fx.addAccount({ threshold_pct: 95 });
    fx.svc.setSubscriptionPoolHooks({ adapterFor: () => fakeAdapter({ fetchUsage: async () => usageReading([win(80, null)]) }) });

    const lowResult = await fx.svc.runSubscriptionUsageCheck(low.account_id, { refreshModels: false });
    const highResult = await fx.svc.runSubscriptionUsageCheck(high.account_id, { refreshModels: false });

    // A window at or above the threshold with no known reset gets a next check; a window below it is stored as read.
    expect(lowResult.account.usage.windows[0]!.resets_at).not.toBeNull();
    expect(highResult.account.usage.windows[0]!.resets_at).toBeNull();
  });

  it("preserves the stored plan_error reason when a usage check fails", async () => {
    const account = await fx.addAccount();
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "plan_error",
      last_error: "Ultra subscription required (Free)",
    });
    const adapter = fakeAdapter({ fetchUsage: async () => { throw new Error("401"); } });

    const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

    expect(result.failed).toBe(true);
    expect(result.account).toMatchObject({
      status: "plan_error",
      usage_fail_count: 1,
      last_error: "Ultra subscription required (Free)",
    });
  });

  it("refreshes an expired token before checking usage so a plan_error account can recover", async () => {
    const account = await fx.addAccount({ token_expires_at: Date.now() - MIN });
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "plan_error",
      last_error: "Ultra subscription required (Free)",
    });
    const adapter = fakeAdapter({
      refresh: async () => tokens({ accessToken: "fresh-access", refreshToken: "fresh-refresh" }),
      fetchUsage: async (accessToken) => {
        if (accessToken !== "fresh-access") throw new SubscriptionProviderError("unauthorized", false, 401);
        return { windows: [win(10, NOW + MIN)], resetCredits: null, planError: null };
      },
    });
    fx.svc.setSubscriptionPoolHooks({ adapterFor: () => adapter });

    const result = await fx.svc.runSubscriptionUsageCheck(account.account_id, { refreshModels: false });

    expect(adapter.refresh).toHaveBeenCalledWith("refresh-1");
    expect(adapter.fetchUsage).toHaveBeenCalledWith("fresh-access", "acct-1", expect.objectContaining({ projectId: null, previousWindows: [] }));
    expect(result.failed).toBe(false);
    expect(result.account).toMatchObject({ status: "active", last_error: null });
  });

  it("stops before fetchUsage when pre-check refresh permanently fails into auth_error", async () => {
    const account = await fx.addAccount({ token_expires_at: Date.now() - MIN });
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "plan_error",
      last_error: "Ultra subscription required (Free)",
    });
    const adapter = fakeAdapter({
      refresh: async () => { throw new SubscriptionProviderError("invalid_grant", true, 400); },
    });
    fx.svc.setSubscriptionPoolHooks({ adapterFor: () => adapter });

    const result = await fx.svc.runSubscriptionUsageCheck(account.account_id, { refreshModels: false });

    expect(adapter.fetchUsage).not.toHaveBeenCalled();
    expect(result.failed).toBe(true);
    expect(result.account).toMatchObject({ status: "auth_error", last_error: RELOGIN_NEEDED });
  });

  it("preserves plan_error and skips fetchUsage when pre-check refresh transiently fails on an expired token", async () => {
    const account = await fx.addAccount({ token_expires_at: Date.now() - MIN });
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "plan_error",
      last_error: "Ultra subscription required (Free)",
    });
    const adapter = fakeAdapter({
      refresh: async () => { throw new SubscriptionProviderError("service unavailable", false, 503); },
    });
    fx.svc.setSubscriptionPoolHooks({ adapterFor: () => adapter });

    const result = await fx.svc.runSubscriptionUsageCheck(account.account_id, { refreshModels: false });

    expect(adapter.refresh).toHaveBeenCalledTimes(1);
    expect(adapter.fetchUsage).not.toHaveBeenCalled();
    expect(result.failed).toBe(true);
    expect(result.account).toMatchObject({
      status: "plan_error",
      usage_fail_count: 0,
      last_error: "Ultra subscription required (Free)",
    });
  });

  it("skips pre-check refresh and fetchUsage when the account is already in auth_error", async () => {
    const account = await fx.addAccount({ token_expires_at: Date.now() - MIN });
    await fx.store.updateSubscriptionAccount(account.account_id, {
      status: "auth_error",
      last_error: RELOGIN_NEEDED,
    });
    const adapter = fakeAdapter();
    fx.svc.setSubscriptionPoolHooks({ adapterFor: () => adapter });

    const result = await fx.svc.runSubscriptionUsageCheck(account.account_id, { refreshModels: false });

    expect(adapter.refresh).not.toHaveBeenCalled();
    expect(adapter.fetchUsage).not.toHaveBeenCalled();
    expect(result.failed).toBe(true);
    expect(result.account).toMatchObject({ status: "auth_error", last_error: RELOGIN_NEEDED });
  });

  it("skips fetchUsage on an expired token when refreshToken is false unless exhaustion is due for release", async () => {
    const active = await fx.addAccount({ token_expires_at: Date.now() - MIN });
    const futureExhausted = await fx.addAccount({ token_expires_at: Date.now() - MIN });
    const dueExhausted = await fx.addAccount({ token_expires_at: Date.now() - MIN });
    await fx.store.updateSubscriptionAccount(futureExhausted.account_id, {
      status: "exhausted",
      exhausted_until: Date.now() + 10 * MIN,
      last_error: "refresh failed",
    });
    await fx.store.updateSubscriptionAccount(dueExhausted.account_id, {
      status: "exhausted",
      exhausted_until: Date.now() - MIN,
    });
    const adapter = fakeAdapter({
      fetchUsage: async () => { throw new SubscriptionProviderError("unauthorized", false, 401); },
    });
    fx.svc.setSubscriptionPoolHooks({ adapterFor: () => adapter });

    const activeResult = await fx.svc.runSubscriptionUsageCheck(active.account_id, { refreshModels: false, refreshToken: false });
    const futureResult = await fx.svc.runSubscriptionUsageCheck(futureExhausted.account_id, { refreshModels: false, refreshToken: false });
    const dueResult = await fx.svc.runSubscriptionUsageCheck(dueExhausted.account_id, { refreshModels: false, refreshToken: false });

    expect(adapter.refresh).not.toHaveBeenCalled();
    expect(adapter.fetchUsage).toHaveBeenCalledTimes(1);
    expect(activeResult.failed).toBe(true);
    expect(activeResult.account.usage_fail_count).toBe(0);
    expect(futureResult.failed).toBe(true);
    expect(futureResult.account).toMatchObject({
      status: "exhausted",
      usage_fail_count: 0,
      last_error: "refresh failed",
    });
    expect(dueResult.failed).toBe(true);
    expect(dueResult.account).toMatchObject({
      status: "active",
      exhausted_until: null,
      usage_fail_count: 1,
    });
  });

  describe("a provider 401", () => {
    const refuse = (status = 401) => fakeAdapter({ fetchUsage: async () => { throw new SubscriptionProviderError("refused", status === 401, status); } });

    it("marks the refused token and expires it so one refresh runs, keeping the account active", async () => {
      const account = await fx.addAccount();

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);

      expect(result.failed).toBe(true);
      expect(result.account).toMatchObject({ status: "active", last_error: rejectedMarker(account.access_token), usage_fail_count: 1 });
      expect(result.account.token_expires_at).toBeLessThanOrEqual(Date.now());
    });

    it("counts the same refused token again without touching the account further", async () => {
      const account = await fx.addAccount();
      await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);
      const expires = (await fx.store.getSubscriptionAccount(account.account_id))!.token_expires_at;

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);

      expect(result.account).toMatchObject({ status: "active", last_error: rejectedMarker(account.access_token), usage_fail_count: 2, token_expires_at: expires });
    });

    it("needs a new login when the token stored by the refresh is refused too", async () => {
      const account = await fx.addAccount();
      await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);
      await fx.store.updateSubscriptionAccount(account.account_id, { access_token: "access-next", token_expires_at: Date.now() + 60 * MIN });

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);

      expect(result.account).toMatchObject({ status: "auth_error", last_error: RELOGIN_NEEDED });
    });

    it("needs a new login at once when the account has no refresh token", async () => {
      const account = await fx.addAccount({ refresh_token: "" });

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);

      expect(result.account).toMatchObject({ status: "auth_error", last_error: RELOGIN_NEEDED });
    });

    it("does not set auth_error when two checks of the same token finish in reverse order", async () => {
      const account = await fx.addAccount();
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const first = fakeAdapter({ fetchUsage: async () => { await gate; throw new SubscriptionProviderError("refused", true, 401); } });
      const slow = checkAccountUsage(fx.store, account.account_id, first, 95, NOW);
      await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);
      releaseFirst();

      const result = await slow;

      expect(result.account).toMatchObject({ status: "active", last_error: rejectedMarker(account.access_token) });
    });

    it("marks the old token and asks to check the stored one when a refresh stored a new token during the call", async () => {
      const account = await fx.addAccount();
      const expires = Date.now() + 60 * MIN;
      const adapter = fakeAdapter({
        fetchUsage: async () => {
          await fx.store.updateSubscriptionAccount(account.account_id, { access_token: "access-next", token_expires_at: expires });
          throw new SubscriptionProviderError("refused", true, 401);
        },
      });

      const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

      expect(result.verifyStored).toBe(true);
      expect(result.account).toMatchObject({ status: "active", last_error: rejectedMarker(account.access_token), token_expires_at: expires });
    });

    it("only counts the failure when a marker exists and a refresh stored a new token during the call", async () => {
      const account = await fx.addAccount();
      await fx.store.updateSubscriptionAccount(account.account_id, { last_error: rejectedMarker("older-token") });
      const adapter = fakeAdapter({
        fetchUsage: async () => {
          await fx.store.updateSubscriptionAccount(account.account_id, { access_token: "access-next" });
          throw new SubscriptionProviderError("refused", true, 401);
        },
      });

      const result = await checkAccountUsage(fx.store, account.account_id, adapter, 95, NOW);

      expect(result.verifyStored).toBeUndefined();
      expect(result.account).toMatchObject({ status: "active", last_error: rejectedMarker("older-token"), usage_fail_count: 1 });
    });

    it("clears the marker when the stored token other than the refused one reads fine", async () => {
      const account = await fx.addAccount();
      await fx.store.updateSubscriptionAccount(account.account_id, { last_error: rejectedMarker("older-token") });

      const result = await checkAccountUsage(fx.store, account.account_id, fakeAdapter(), 95, NOW);

      expect(result.account.last_error).toBeNull();
    });

    it("keeps the marker when a check of the refused token reads fine after another check got the 401", async () => {
      const account = await fx.addAccount();
      let releaseOk!: () => void;
      const gate = new Promise<void>((resolve) => { releaseOk = resolve; });
      const late = fakeAdapter({ fetchUsage: async () => { await gate; return usageReading(); } });
      const slow = checkAccountUsage(fx.store, account.account_id, late, 95, NOW);
      await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);
      releaseOk();

      const result = await slow;

      expect(result.failed).toBe(false);
      expect(result.account.last_error).toBe(rejectedMarker(account.access_token));
    });

    it("keeps the marker through a failure that is not a 401", async () => {
      const account = await fx.addAccount();
      await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(500), 95, NOW);

      expect(result.account.last_error).toBe(rejectedMarker(account.access_token));
    });

    it("does not mark an account on a 403", async () => {
      const account = await fx.addAccount();

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(403), 95, NOW);

      expect(result.account).toMatchObject({ status: "active", last_error: USAGE_CHECK_FAILED });
    });

    it("keeps re-login needed when a later check fails", async () => {
      const account = await fx.addAccount();
      await fx.store.updateSubscriptionAccount(account.account_id, { status: "auth_error", last_error: RELOGIN_NEEDED });

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(500), 95, NOW);

      expect(result.account).toMatchObject({ status: "auth_error", last_error: RELOGIN_NEEDED });
    });

    it("releases an exhausted account whose reset has passed and writes the marker", async () => {
      const account = await fx.addAccount();
      await fx.store.updateSubscriptionAccount(account.account_id, { status: "exhausted", exhausted_until: NOW - 30_000 });

      const result = await checkAccountUsage(fx.store, account.account_id, refuse(), 95, NOW);

      expect(result.account).toMatchObject({ status: "active", exhausted_until: null, last_error: rejectedMarker(account.access_token) });
    });
  });
});
