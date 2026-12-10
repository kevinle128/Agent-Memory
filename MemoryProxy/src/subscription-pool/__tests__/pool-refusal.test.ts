/**
 * With `subscriptionPool.poolViaProxyDisabled` on, a request that a pool account would serve gets
 * 403 in the error shape of its client, before any account is picked or any upstream call is made.
 * Requests that do not use the pool are not changed.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __primeCacheForTests, type InstanceUpstreamRow } from "../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../account-cache.js";
import { buildConfig } from "../../config.js";
import { checkPoolRefusal, POOL_REFUSAL_MESSAGE, resetPoolRefusalLogState } from "../pool-refusal.js";
import { installFetch, jsonResponse, makeApp, makeConfig, resetPoolState } from "./test-harness.js";
import type { PoolAccount } from "../types.js";
import type { ProxyConfig } from "../../types.js";

const SPACE = "sp-refusal";
const NOW = Date.now();

const poolRow = (agent: string): InstanceUpstreamRow => ({
  group_id: `pool-${agent}`, group_type: "custom", name: `${agent} pool`, agents: [agent], enabled: true,
  mode: "subscription_pool", team_id: "team-a", base_url: "", api_key: "", model_id: "",
});
const defaultRow: InstanceUpstreamRow = {
  group_id: "d", group_type: "default", name: "default", agents: ["claude-code", "codex"], enabled: true,
  mode: "official", base_url: "", api_key: "", model_id: "",
};

function acct(provider: "claude" | "codex", group: string): PoolAccount {
  return {
    account_id: "a", group_id: group, provider, provider_account_id: "acct-a",
    status: "active", enabled: true, access_token: "secret-token-a", token_expires_at: NOW + 3_600_000,
    usage: { windows: [] }, exhausted_until: null,
  };
}

function prime(rows: InstanceUpstreamRow[], accounts: PoolAccount[]): void {
  __primeCacheForTests(SPACE, rows);
  __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts });
}

function refusing(): ProxyConfig {
  const config = makeConfig();
  config.subscriptionPool = { promptCacheTtl: "default", poolViaProxyDisabled: true };
  return config;
}

const claudeBody = { model: "claude-x", max_tokens: 8, stream: false, messages: [{ role: "user", content: "hi" }] };
const codexBody = { model: "gpt-5-codex", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], stream: true };
const headers = { "content-type": "application/json", "x-tdai-user-key": "sk-mem-user", "session-id": "sess-1" };

const postClaude = (config: ProxyConfig, path = "/v1/messages") =>
  makeApp(config).request(`/claude-code/${SPACE}${path}`, { method: "POST", headers, body: JSON.stringify(claudeBody) });
const postCodex = (config: ProxyConfig) =>
  makeApp(config).request(`/codex/${SPACE}/v1/responses`, { method: "POST", headers, body: JSON.stringify(codexBody) });

const okMessage = { id: "msg", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } };

describe("pool refusal", () => {
  let logs: string[];
  beforeEach(() => {
    resetPoolState();
    resetPoolRefusalLogState();
    logs = [];
    for (const method of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
    }
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("serves a Claude pool request as before when the setting is off", async () => {
    prime([defaultRow, poolRow("claude-code")], [acct("claude", "pool-claude-code")]);
    const { upstreamCalls } = installFetch(() => jsonResponse(okMessage));
    const res = await postClaude(makeConfig());
    await res.text();
    expect(res.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);
  });

  it("refuses a Claude pool request in the Anthropic error shape", async () => {
    prime([defaultRow, poolRow("claude-code")], [acct("claude", "pool-claude-code")]);
    const { upstreamCalls, coreCalls } = installFetch(() => jsonResponse(okMessage));
    const res = await postClaude(refusing());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ type: "error", error: { type: "permission_error", message: POOL_REFUSAL_MESSAGE } });
    expect(upstreamCalls).toHaveLength(0);
    expect(coreCalls).toHaveLength(0);
  });

  it("refuses a Claude auxiliary request that would use the pool", async () => {
    prime([defaultRow, poolRow("claude-code")], [acct("claude", "pool-claude-code")]);
    const { upstreamCalls } = installFetch(() => jsonResponse({ input_tokens: 1 }));
    const res = await postClaude(refusing(), "/v1/messages/count_tokens");
    expect(res.status).toBe(403);
    expect((await res.json() as { error: { type: string } }).error.type).toBe("permission_error");
    expect(upstreamCalls).toHaveLength(0);
  });

  it("refuses a Codex pool request in the OpenAI error shape", async () => {
    prime([defaultRow, poolRow("codex")], [acct("codex", "pool-codex")]);
    const { upstreamCalls, coreCalls } = installFetch(() => jsonResponse({}));
    const res = await postCodex(refusing());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: { type: "permission_error", code: "plugin_update_required", message: POOL_REFUSAL_MESSAGE },
    });
    expect(upstreamCalls).toHaveLength(0);
    expect(coreCalls).toHaveLength(0);
  });

  it("does not change a request that has no pool, with the setting on", async () => {
    prime([defaultRow], []);
    const { upstreamCalls } = installFetch(() => jsonResponse(okMessage));
    const res = await postClaude(refusing());
    await res.text();
    expect(res.status).toBe(200);
    const messageCalls = upstreamCalls.filter((call) => call.url.endsWith("/messages"));
    expect(messageCalls.map((call) => call.url)).toEqual(["http://global-upstream.test/v1/messages"]);
    expect(upstreamCalls.some((call) => call.url.includes("api.anthropic.com"))).toBe(false);
  });

  it("logs one line per user and client in the window, with the count of the rest", () => {
    const config = refusing();
    const ctx = { format: "anthropic" as const, userId: "usr-1", client: "claude-code" };
    for (let i = 0; i < 5; i++) checkPoolRefusal(config, ctx, 1_000 + i);
    const lines = logs.filter((l) => l.includes("[pool-refusal]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("user=usr-1");
    expect(lines[0]).toContain("client=claude-code");
    checkPoolRefusal(config, ctx, 1_000 + 61_000);
    const after = logs.filter((l) => l.includes("[pool-refusal]"));
    expect(after).toHaveLength(2);
    expect(after[1]).toContain("repeated=4");
    checkPoolRefusal(config, { ...ctx, userId: "usr-2" }, 1_000 + 61_001);
    expect(logs.filter((l) => l.includes("[pool-refusal]"))).toHaveLength(3);
  });

  it("returns no refusal when the setting is off or absent", () => {
    expect(checkPoolRefusal(makeConfig(), { format: "openai", userId: "u", client: "codex" })).toBeNull();
    const config = makeConfig();
    config.subscriptionPool = { promptCacheTtl: "default", poolViaProxyDisabled: false };
    expect(checkPoolRefusal(config, { format: "openai", userId: "u", client: "codex" })).toBeNull();
  });
});

describe("poolViaProxyDisabled setting", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const build = (yaml: string): boolean | undefined => {
    dir = mkdtempSync(path.join(tmpdir(), "proxy-config-"));
    const file = path.join(dir, "config.yaml");
    writeFileSync(file, yaml);
    return buildConfig({ configFile: file }).subscriptionPool?.poolViaProxyDisabled;
  };

  it("is off by default, and reads the YAML value or the environment variable", () => {
    vi.stubEnv("POOL_VIA_PROXY_DISABLED", "");
    expect(build("")).toBe(false);
    expect(build('subscriptionPool:\n  poolViaProxyDisabled: "true"\n')).toBe(true);
    expect(build('subscriptionPool:\n  poolViaProxyDisabled: "false"\n')).toBe(false);
    vi.stubEnv("POOL_VIA_PROXY_DISABLED", "true");
    expect(build("")).toBe(true);
    expect(build('subscriptionPool:\n  poolViaProxyDisabled: "false"\n')).toBe(false);
  });

  it("stops the start on any other value", () => {
    expect(() => build('subscriptionPool:\n  poolViaProxyDisabled: "yes"\n')).toThrow(/poolViaProxyDisabled/);
  });
});
