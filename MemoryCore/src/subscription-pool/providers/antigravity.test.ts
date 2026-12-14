import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_OAUTH,
  ANTIGRAVITY_OAUTH_NOT_CONFIGURED,
  AntigravityOAuthNotConfiguredError,
  createAntigravityAdapter,
  evaluateAntigravityPlan,
  parseAntigravityModels,
  parseAntigravityQuotaSummary,
  parseAntigravityTier,
  parseAntigravityUsage,
  parseAntigravityTierId,
} from "./antigravity.js";
import type { SubscriptionQuotaWindow } from "../../metadata/types.js";
import { SubscriptionProviderError, type SubscriptionFetch } from "./types.js";

const MODELS_FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/antigravity-available-models.json", import.meta.url), "utf8"));
const QUOTA_SUMMARY_FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/antigravity-quota-summary.json", import.meta.url), "utf8"));

interface Captured { url: string; init?: RequestInit }
type Reply = { status?: number; body: unknown };

/** Answers each call from the queue in order and records every request. */
function scripted(replies: Reply[], calls: Captured[] = []): SubscriptionFetch {
  const queue = [...replies];
  return async (url, init) => {
    calls.push({ url, init });
    const reply = queue.shift();
    if (!reply) throw new Error(`unexpected call to ${url}`);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
}

const TOKEN_REPLY = { body: { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3599 } };
const USERINFO_REPLY = { body: { email: "pool-1@example.com" } };
const noSleep = async () => {};
const TEST_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
const TEST_CLIENT_SECRET = "test-secret";

beforeEach(() => {
  vi.stubEnv("ANTIGRAVITY_OAUTH_CLIENT_ID", TEST_CLIENT_ID);
  vi.stubEnv("ANTIGRAVITY_OAUTH_CLIENT_SECRET", TEST_CLIENT_SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("antigravity Cloud Code host", () => {
  it("uses the daily host for every Cloud Code call by default", async () => {
    const calls: Captured[] = [];
    const adapter = createAntigravityAdapter(scripted([
      TOKEN_REPLY, USERINFO_REPLY, { body: {} }, { body: { done: true, response: { cloudaicompanionProject: "p" } } },
      { body: MODELS_FIXTURE }, { body: QUOTA_SUMMARY_FIXTURE }, { body: { paidTier: { id: "g1-ultra-tier" } } }, { body: MODELS_FIXTURE },
    ], calls));
    await adapter.exchangeCode({ code: "c", codeVerifier: "", redirectUri: "", state: "s" });
    await adapter.fetchUsage("a", "x", { projectId: "p" });
    await adapter.fetchModels("a", "x", { projectId: "p" });
    expect(calls.slice(2).map((call) => call.url)).toEqual([
      "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    ]);
  });

  it("takes the host from ANTIGRAVITY_CLOUD_CODE_URL and ignores a trailing slash", async () => {
    vi.stubEnv("ANTIGRAVITY_CLOUD_CODE_URL", "https://cloudcode-pa.googleapis.com/");
    const calls: Captured[] = [];
    const adapter = createAntigravityAdapter(scripted([{ body: MODELS_FIXTURE }], calls));
    await adapter.fetchModels("a", "x", { projectId: "p" });
    expect(calls[0]!.url).toBe("https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
  });

  it("reports the current CLI version in the user agent", async () => {
    const calls: Captured[] = [];
    await createAntigravityAdapter(scripted([{ body: MODELS_FIXTURE }], calls)).fetchModels("a", "x");
    expect((calls[0]!.init!.headers as Record<string, string>)["user-agent"]).toContain("antigravity/cli/1.5.13 (aidev_client;");
    expect((calls[0]!.init!.headers as Record<string, string>)["user-agent"]).toContain("cl=1025641825;");
  });
});

describe("antigravity OAuth client from the environment", () => {
  it("reads the client id at call time", () => {
    expect(ANTIGRAVITY_OAUTH.CLIENT_ID).toBe(TEST_CLIENT_ID);
    vi.stubEnv("ANTIGRAVITY_OAUTH_CLIENT_ID", "other-id");
    expect(ANTIGRAVITY_OAUTH.CLIENT_ID).toBe("other-id");
  });

  it.each(["ANTIGRAVITY_OAUTH_CLIENT_ID", "ANTIGRAVITY_OAUTH_CLIENT_SECRET"])("fails with a clear error when %s is missing", async (name) => {
    vi.stubEnv(name, "");
    const adapter = createAntigravityAdapter(scripted([]));
    for (const failure of [
      adapter.exchangeCode({ code: "c", codeVerifier: "", redirectUri: "", state: "s" }),
      adapter.refresh("r"),
    ]) {
      const error = await failure.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AntigravityOAuthNotConfiguredError);
      expect((error as Error).message).toBe(ANTIGRAVITY_OAUTH_NOT_CONFIGURED);
      expect(error).toMatchObject({ permanent: false });
    }
  });

  it("names both variables in the message", () => {
    expect(ANTIGRAVITY_OAUTH_NOT_CONFIGURED).toBe("AntiGravity OAuth is not configured: set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET");
  });
});

describe("ANTIGRAVITY_OAUTH", () => {
  it("logs in without PKCE through the fixed local callback and asks for offline access", () => {
    expect(ANTIGRAVITY_OAUTH.PKCE).toBe(false);
    expect(ANTIGRAVITY_OAUTH.REDIRECT_URI).toBe("http://localhost:51121/callback");
    expect(ANTIGRAVITY_OAUTH.extraParams).toEqual({ access_type: "offline", prompt: "consent" });
    expect(ANTIGRAVITY_OAUTH.SCOPE).toContain("https://www.googleapis.com/auth/cloud-platform");
    expect(ANTIGRAVITY_OAUTH.SCOPE.split(" ")).toContain("https://www.googleapis.com/auth/flexible-api");
  });
});

describe("antigravity exchangeCode", () => {
  it("exchanges the code with the client secret, then reads the e-mail and the project", async () => {
    const calls: Captured[] = [];
    const adapter = createAntigravityAdapter(scripted([
      TOKEN_REPLY,
      USERINFO_REPLY,
      { body: { cloudaicompanionProject: "aicode-consumers", currentTier: { id: "free-tier" } } },
    ], calls));
    const result = await adapter.exchangeCode({ code: "code-1", codeVerifier: "", redirectUri: "http://localhost:51121/callback", state: "s" });
    expect(result).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      providerAccountId: "pool-1@example.com",
      accountLabel: "pool-1@example.com",
      projectId: "aicode-consumers",
      planError: "Ultra subscription required (Free)",
    });
    expect(result.expiresAt).toBeGreaterThan(Date.now());

    const form = new URLSearchParams(String(calls[0]!.init!.body));
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: "authorization_code",
      code: "code-1",
      redirect_uri: "http://localhost:51121/callback",
    });
    expect(form.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(form.get("client_secret")).toBe(TEST_CLIENT_SECRET);
    expect(form.has("code_verifier")).toBe(false);
    expect((calls[1]!.init!.headers as Record<string, string>).authorization).toBe("Bearer access-1");

    const load = calls[2]!;
    expect(load.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
    expect(JSON.parse(String(load.init!.body))).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    expect((load.init!.headers as Record<string, string>)["user-agent"]).toMatch(/^antigravity\/cli\/[\d.]+ \(aidev_client; os_type=\w+; arch=\w+; cl=\d+; auth_method=consumer\)$/);
  });

  it("reads a project that comes as an object", async () => {
    const adapter = createAntigravityAdapter(scripted([TOKEN_REPLY, USERINFO_REPLY, { body: { cloudaicompanionProject: { id: "proj-obj" } } }]));
    expect((await adapter.exchangeCode({ code: "c", codeVerifier: "", redirectUri: "", state: "s" })).projectId).toBe("proj-obj");
  });

  it("onboards the user with the default tier until the project arrives", async () => {
    const calls: Captured[] = [];
    const adapter = createAntigravityAdapter(scripted([
      TOKEN_REPLY,
      USERINFO_REPLY,
      { body: { allowedTiers: [{ id: "other" }, { id: "free-tier", isDefault: true }] } },
      { body: { done: false } },
      { body: { done: true, response: { cloudaicompanionProject: { id: "proj-new" } } } },
    ], calls), { onboardDelayMs: 0, sleep: noSleep });
    const result = await adapter.exchangeCode({ code: "c", codeVerifier: "", redirectUri: "", state: "s" });
    expect(result.projectId).toBe("proj-new");
    expect(calls[3]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser");
    expect(JSON.parse(String(calls[3]!.init!.body))).toEqual({ tierId: "free-tier", metadata: { ideType: "ANTIGRAVITY" } });
  });

  it("fails the login when onboarding never yields a project", async () => {
    const adapter = createAntigravityAdapter(scripted([
      TOKEN_REPLY,
      USERINFO_REPLY,
      { body: {} },
      { body: { done: false } },
      { body: { done: false } },
    ]), { onboardAttempts: 2, onboardDelayMs: 0, sleep: noSleep });
    await expect(adapter.exchangeCode({ code: "c", codeVerifier: "", redirectUri: "", state: "s" })).rejects.toThrow("no cloud project");
  });

  it("fails the login when userinfo has no e-mail", async () => {
    const adapter = createAntigravityAdapter(scripted([TOKEN_REPLY, { body: {} }]));
    await expect(adapter.exchangeCode({ code: "c", codeVerifier: "", redirectUri: "", state: "s" })).rejects.toThrow("no email");
  });

  it("marks invalid_grant as permanent and never puts tokens in the error", async () => {
    const adapter = createAntigravityAdapter(scripted([{ status: 400, body: { error: "invalid_grant", error_description: "Bad Request" } }]));
    const error = await adapter.exchangeCode({ code: "c", codeVerifier: "", redirectUri: "", state: "s" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SubscriptionProviderError);
    expect(error).toMatchObject({ permanent: true, status: 400 });
  });
});

describe("antigravity refresh", () => {
  it("sends the client secret and leaves the refresh token empty when Google returns none", async () => {
    const calls: Captured[] = [];
    const adapter = createAntigravityAdapter(scripted([{ body: { access_token: "access-2", expires_in: 3600 } }], calls));
    const result = await adapter.refresh("refresh-1");
    expect(result).toMatchObject({ accessToken: "access-2", refreshToken: "" });
    const form = new URLSearchParams(String(calls[0]!.init!.body));
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1" });
    expect(form.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(form.get("client_secret")).toBe(TEST_CLIENT_SECRET);
  });

  it("keeps a rotated refresh token", async () => {
    const adapter = createAntigravityAdapter(scripted([{ body: { access_token: "a", refresh_token: "r2", expires_in: 10 } }]));
    expect((await adapter.refresh("r1")).refreshToken).toBe("r2");
  });

  it("treats a revoked refresh token as permanent and a server error as transient", async () => {
    const revoked = createAntigravityAdapter(scripted([{ status: 400, body: { error: "invalid_grant" } }]));
    await expect(revoked.refresh("r")).rejects.toMatchObject({ permanent: true });
    const flaky = createAntigravityAdapter(scripted([{ status: 503, body: {} }]));
    await expect(flaky.refresh("r")).rejects.toMatchObject({ permanent: false, status: 503 });
  });
});

describe("parseAntigravityUsage", () => {
  const now = Date.parse("2026-11-18T12:00:00Z");

  it("maps every model with quota info to its own scoped window", () => {
    const windows = parseAntigravityUsage(MODELS_FIXTURE, now);
    expect(windows.map((w) => w.model_scope)).toEqual(["claude-opus-5-5-high", "gemini-4-carbon-low", "claude-sonnet-5-5-low"]);
    expect(windows.every((w) => w.name === "quota" && w.source === "usage_api" && w.observed_at === now)).toBe(true);
    expect(windows[0]).toMatchObject({ used_pct: 75, resets_at: Date.parse("2026-11-19T03:00:00Z") });
    expect(windows[1]).toMatchObject({ used_pct: 0 });
  });

  it("reads a model with quota info but no remaining fraction as used up", () => {
    const windows = parseAntigravityUsage(MODELS_FIXTURE, now);
    expect(windows[2]).toMatchObject({ used_pct: 100, resets_at: Date.parse("2026-11-19T04:30:00Z") });
  });

  it("leaves out helper and image ids, as the model list does", () => {
    const scopes = parseAntigravityUsage(MODELS_FIXTURE, now).map((w) => w.model_scope);
    expect(scopes).not.toContain("tab_jump_flash_lite_preview");
    expect(scopes).not.toContain("gemini-3-pro-image");
    expect(scopes).not.toContain("chat_internal_1");
  });

  it("never produces a shared window, so one drained model cannot stop the account", () => {
    expect(parseAntigravityUsage(MODELS_FIXTURE, now).every((w) => Boolean(w.model_scope))).toBe(true);
  });

  it("returns nothing for an unknown payload", () => {
    expect(parseAntigravityUsage(null)).toEqual([]);
    expect(parseAntigravityUsage({ models: [] })).toEqual([]);
  });
});

describe("parseAntigravityModels", () => {
  it("lists the models by id and drops internal ones", () => {
    expect(parseAntigravityModels(MODELS_FIXTURE)).toEqual([
      { id: "claude-opus-5-5-high", display_name: "Claude Opus 5.5 (High)" },
      { id: "gemini-4-carbon-low", display_name: "Gemini 4 Carbon (Low)" },
      { id: "claude-sonnet-5-5-low", display_name: "Claude Sonnet 5.5 (Low)" },
    ]);
  });

  it.each(["chat_20706", "tab_flash_lite", "gemini-4-disabled", "gemini-4-tiered", "gemini-3-sonar", "gemini-3-pro-image"])(
    "drops the non-chat id %s",
    (id) => {
      expect(parseAntigravityModels({ models: { [id]: { displayName: "x" }, "gemini-4-carbon-low": {} } }).map((m) => m.id))
        .toEqual(["gemini-4-carbon-low"]);
    },
  );
});

describe("antigravity fetchUsage and fetchModels", () => {
  it("reads the quota groups, tier label and Ultra eligibility with the project", async () => {
    const calls: Captured[] = [];
    const adapter = createAntigravityAdapter(scripted([
      { body: MODELS_FIXTURE },
      { body: QUOTA_SUMMARY_FIXTURE },
      { body: { cloudaicompanionProject: "proj-1", paidTier: { id: "g1-ultra-tier", name: "Google AI Ultra" } } },
      { body: MODELS_FIXTURE },
    ], calls));
    const usage = await adapter.fetchUsage("access-1", "pool-1@example.com", { projectId: "proj-1" });
    expect(usage.resetCredits).toBeNull();
    expect(usage.accountLabel).toBe("pool-1@example.com");
    expect(usage.planError).toBeNull();
    expect(usage.windows.map((w) => `${w.model_scope}:${w.name}`)).toEqual(["gemini:weekly", "gemini:5h", "3p:weekly", "3p:5h"]);
    expect(calls[0]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
    expect(calls[1]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    expect(calls[2]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
    expect(JSON.parse(String(calls[1]!.init!.body))).toEqual({ project: "proj-1" });
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe("Bearer access-1");

    const models = await adapter.fetchModels("access-1", "pool-1@example.com", { projectId: "proj-1" });
    expect(models.map((m) => m.id)).toContain("claude-opus-5-5-high");
  });

  it("flags an account that downgraded from Ultra in fetchUsage", async () => {
    const downgradedModels = { models: { "claude-sonnet-4-6": { quotaInfo: { remainingFraction: 0.8 } }, "gemini-4-hydrogen-tiered-high": { quotaInfo: {} } } };
    const adapter = createAntigravityAdapter(scripted([
      { body: downgradedModels },
      { body: QUOTA_SUMMARY_FIXTURE },
      { body: { currentTier: { id: "free-tier", name: "Free" } } },
    ]));
    const usage = await adapter.fetchUsage("access-1", "pool-1@example.com", { projectId: "proj-1" });
    expect(usage.accountLabel).toBe("pool-1@example.com");
    expect(usage.planError).toBe("Ultra subscription required (Free)");
  });

  it("falls back to the per-model fractions when the quota summary and loadCodeAssist fail", async () => {
    const adapter = createAntigravityAdapter(scripted([
      { body: MODELS_FIXTURE },
      { status: 500, body: { error: { message: "boom" } } },
      { status: 503, body: { error: { message: "down" } } },
    ]));
    const usage = await adapter.fetchUsage("access-1", "pool-1@example.com", { projectId: "proj-1" });
    expect(usage.windows).toHaveLength(3);
    expect(usage.windows.every((w) => w.name === "quota")).toBe(true);
    expect(usage.planError).toBeNull();
    expect(usage.accountLabel).toBe("pool-1@example.com");
  });

  describe("stored quota groups", () => {
    const NOW = Date.now();
    const storedGroup = (patch: Partial<SubscriptionQuotaWindow> = {}): SubscriptionQuotaWindow => ({
      name: "weekly", model_scope: "gemini", used_pct: 12, resets_at: NOW + 3_600_000, observed_at: NOW - 60_000,
      source: "usage_api", group_label: "Gemini Models", shared_models: ["gemini-4-argon-high"], ...patch,
    });
    const options = { projectId: "proj-1", accountId: "acct-1" };

    function adapterWith(summary: Reply, warn: (message: string) => void) {
      return createAntigravityAdapter(scripted([
        { body: MODELS_FIXTURE }, summary, { body: { paidTier: { id: "g1-ultra-tier" } } },
      ]), { warn });
    }

    it("keeps the stored groups and logs the failure when the group call throws", async () => {
      const warn = vi.fn();
      const stored = storedGroup();
      const adapter = adapterWith({ status: 500, body: { error: { message: "backend\nboom", access_token: "secret-token" } } }, warn);
      const usage = await adapter.fetchUsage("access-1", "pool-1@example.com", { ...options, previousWindows: [stored] });
      expect(usage.windows).toEqual([stored]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[subscription-pool] antigravity quota groups unavailable account=acct-1 reason=status=500 error="backend boom" fallback=stored-groups',
      );
      expect(String(warn.mock.calls[0]![0])).not.toContain("secret-token");
    });

    it("redacts the access token when the provider echoes it in the error message", async () => {
      const warn = vi.fn();
      const adapter = adapterWith({ status: 500, body: { error: { message: "bad token access-1-secret-value" } } }, warn);
      await adapter.fetchUsage("access-1-secret-value", "pool-1@example.com", { ...options, previousWindows: [storedGroup()] });
      const line = String(warn.mock.calls[0]![0]);
      expect(line).not.toContain("access-1-secret-value");
      expect(line).toContain('status=500 error="bad token [redacted]"');
    });

    it("logs a fixed text without the body when the group response is not JSON", async () => {
      const warn = vi.fn();
      const json = scripted([{ body: MODELS_FIXTURE }, { body: { paidTier: { id: "g1-ultra-tier" } } }]);
      const adapter = createAntigravityAdapter(async (url, init) => (
        String(url).includes("retrieveUserQuotaSummary")
          ? new Response("<html>secret-body-excerpt</html>", { status: 200, headers: { "content-type": "text/html" } })
          : json(url, init)
      ), { warn });
      await adapter.fetchUsage("access-1", "pool-1@example.com", { ...options, previousWindows: [storedGroup()] });
      const line = String(warn.mock.calls[0]![0]);
      expect(line).toContain('error="invalid JSON response"');
      expect(line).not.toContain("secret-body-excerpt");
    });

    it("keeps the stored groups and logs no groups when the group call has none", async () => {
      const warn = vi.fn();
      const stored = storedGroup();
      const usage = await adapterWith({ body: { groups: [] } }, warn)
        .fetchUsage("access-1", "pool-1@example.com", { ...options, previousWindows: [stored] });
      expect(usage.windows).toEqual([stored]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("account=acct-1 reason=no groups fallback=stored-groups"));
    });

    it("falls back to per-model windows when nothing is stored", async () => {
      const warn = vi.fn();
      const usage = await adapterWith({ status: 503, body: { error: { message: "down" } } }, warn)
        .fetchUsage("access-1", "pool-1@example.com", options);
      expect(usage.windows).toHaveLength(3);
      expect(usage.windows.every((w) => w.name === "quota")).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("fallback=per-model"));
    });

    it("falls back to per-model windows when the stored groups are past their reset", async () => {
      const warn = vi.fn();
      const past = storedGroup({ resets_at: NOW - 1000 });
      const usage = await adapterWith({ status: 503, body: { error: { message: "down" } } }, warn)
        .fetchUsage("access-1", "pool-1@example.com", { ...options, previousWindows: [past] });
      expect(usage.windows.every((w) => w.name === "quota" && !w.group_label)).toBe(true);
    });

    it("replaces the stored groups with the new groups when the group call works", async () => {
      const warn = vi.fn();
      const usage = await adapterWith({ body: QUOTA_SUMMARY_FIXTURE }, warn)
        .fetchUsage("access-1", "pool-1@example.com", { ...options, previousWindows: [storedGroup({ used_pct: 99 })] });
      expect(usage.windows.map((w) => `${w.model_scope}:${w.name}`)).toEqual(["gemini:weekly", "gemini:5h", "3p:weekly", "3p:5h"]);
      expect(usage.windows.find((w) => w.model_scope === "gemini" && w.name === "weekly")!.used_pct).not.toBe(99);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("throws a provider error with the status when Google refuses", async () => {
    const adapter = createAntigravityAdapter(scripted([{ status: 401, body: { error: { message: "expired" } } }]));
    await expect(adapter.fetchModels("bad", "x")).rejects.toMatchObject({ status: 401, permanent: true });
  });
});

describe("parseAntigravityTier and evaluateAntigravityPlan", () => {
  it("prefers paidTier and g1Tier over currentTier and distinguishes Ultra from lower plans", () => {
    expect(parseAntigravityTier({ paidTier: { id: "g1-ultra-tier" }, currentTier: { id: "standard-tier" } }))
      .toEqual({ label: "Ultra", isUltra: true });
    expect(parseAntigravityTier({ g1Tier: "G1_ULTRA_TIER", currentTier: { id: "standard-tier" } }))
      .toEqual({ label: "Ultra", isUltra: true });
    expect(parseAntigravityTier({ paidTier: { id: "g1-ultra-lite-tier" } }))
      .toEqual({ label: "Ultra Lite", isUltra: false });
    expect(parseAntigravityTier({ paidTier: { id: "g1-pro-tier", name: "Google AI Pro" } }))
      .toEqual({ label: "Pro", isUltra: false });
    expect(parseAntigravityTier({ currentTier: { id: "free-tier" } }))
      .toEqual({ label: "Free", isUltra: false });
    expect(parseAntigravityTier({
      paidTier: { id: "USER_TIER_UNSPECIFIED", name: "Unspecified" },
      g1Tier: { id: "G1_ULTRA_TIER", name: "Google AI Ultra" },
    })).toEqual({ label: "Ultra", isUltra: true });
    expect(parseAntigravityTier({
      paidTier: { id: "USER_TIER_UNSPECIFIED", name: "USER_TIER_UNSPECIFIED" },
      currentTier: { id: "g1-ultra-tier" },
    })).toEqual({ label: "Ultra", isUltra: true });
    expect(parseAntigravityTier({})).toEqual({ label: null, isUltra: null });
  });

  it("rejects non-Ultra tiers or missing Ultra models while keeping future model renames safe when tier is Ultra", () => {
    expect(evaluateAntigravityPlan({ label: "Pro", isUltra: false }, MODELS_FIXTURE)).toBe("Ultra subscription required (Pro)");
    expect(evaluateAntigravityPlan({ label: null, isUltra: null }, { models: { "claude-sonnet-4-6": {} } })).toBe("Ultra subscription required");
    expect(evaluateAntigravityPlan({ label: "Ultra", isUltra: true }, { models: { "gemini-4-neon-tiered": {}, "claude-sonnet-4-6": {} } }))
      .toBe("Ultra models unavailable (Ultra)");
    expect(evaluateAntigravityPlan({ label: "Ultra", isUltra: true }, { models: { "gemini-5-alpha-high": {} } })).toBeNull();
    expect(evaluateAntigravityPlan({ label: "Ultra", isUltra: true }, { models: { "gemini-4-neon-disabled": {}, "gemini-5-alpha-high": {} } }))
      .toBeNull();
  });
});

describe("parseAntigravityQuotaSummary", () => {
  const NOW = Date.parse("2026-11-21T11:00:00Z");
  const models = { models: {
    "gemini-4-argon-high": { displayName: "Gemini 4 Argon (High)", quotaInfo: {} },
    "gemini-4-neon-low": { displayName: "Gemini 4 Neon (Low)", quotaInfo: {} },
    "claude-sonnet-4-6": { displayName: "Claude Sonnet 4.6 (Thinking)", quotaInfo: {} },
    "gpt-oss-120b-medium": { displayName: "GPT-OSS 120B (Medium)", quotaInfo: {} },
    "tab_flash_lite_preview": { quotaInfo: {} },
    "gemini-4-hydrogen-tiered-high": { displayName: "Gemini 4 Hydrogen (High)", quotaInfo: {} },
  } };

  it("makes one window per bucket, scoped to the group key, with used percent and reset time", () => {
    const windows = parseAntigravityQuotaSummary(QUOTA_SUMMARY_FIXTURE, models, NOW);
    expect(windows).toHaveLength(4);
    expect(windows[0]).toMatchObject({
      name: "weekly", model_scope: "gemini", group_label: "Gemini Models", source: "usage_api", observed_at: NOW,
      used_pct: 7.02, resets_at: Date.parse("2026-11-28T08:48:17Z"),
    });
    expect(windows[1]).toMatchObject({ name: "5h", model_scope: "gemini", used_pct: 24.5 });
    expect(windows[2]).toMatchObject({ name: "weekly", model_scope: "3p", group_label: "Claude and GPT models", used_pct: 0.19 });
  });

  it("lists the models each group stops: gemini ids in the Gemini group, the others in the third-party group", () => {
    const windows = parseAntigravityQuotaSummary(QUOTA_SUMMARY_FIXTURE, models, NOW);
    expect(windows[0]!.shared_models).toEqual(["gemini-4-argon-high", "gemini-4-neon-low", "gemini-4-hydrogen-tiered-high"]);
    expect(windows[2]!.shared_models).toEqual(["claude-sonnet-4-6", "gpt-oss-120b-medium"]);
  });

  it("reads a bucket without remainingFraction as full", () => {
    const windows = parseAntigravityQuotaSummary(QUOTA_SUMMARY_FIXTURE, models, NOW);
    expect(windows[3]).toMatchObject({ name: "5h", model_scope: "3p", used_pct: 100 });
  });

  it("labels a group without displayName with its group key", () => {
    const summary = { groups: [{ buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.5 }] }] };
    expect(parseAntigravityQuotaSummary(summary, models, NOW)[0]).toMatchObject({ model_scope: "gemini", group_label: "gemini" });
  });

  it("returns no window for a payload without groups", () => {
    expect(parseAntigravityQuotaSummary({}, models, NOW)).toEqual([]);
    expect(parseAntigravityQuotaSummary(null, models, NOW)).toEqual([]);
  });
});

describe("parseAntigravityTierId", () => {
  it("takes the raw tier id with the paid tier first and ignores an unspecified tier", () => {
    expect(parseAntigravityTierId({ paidTier: { id: "g1-ultra-tier" }, currentTier: { id: "standard-tier" } })).toBe("g1-ultra-tier");
    expect(parseAntigravityTierId({ paidTier: { id: "TIER_UNSPECIFIED" }, currentTier: { id: "free-tier" } })).toBe("free-tier");
    expect(parseAntigravityTierId({ g1Tier: "g1-pro-tier" })).toBe("g1-pro-tier");
    expect(parseAntigravityTierId({})).toBeNull();
  });
});

describe("parseAntigravityTierId", () => {
  it("takes the raw tier id with the paid tier first and ignores an unspecified tier", () => {
    expect(parseAntigravityTierId({ paidTier: { id: "g1-ultra-tier" }, currentTier: { id: "standard-tier" } })).toBe("g1-ultra-tier");
    expect(parseAntigravityTierId({ paidTier: { id: "TIER_UNSPECIFIED" }, currentTier: { id: "free-tier" } })).toBe("free-tier");
    expect(parseAntigravityTierId({ g1Tier: "g1-pro-tier" })).toBe("g1-pro-tier");
    expect(parseAntigravityTierId({})).toBeNull();
  });
});
