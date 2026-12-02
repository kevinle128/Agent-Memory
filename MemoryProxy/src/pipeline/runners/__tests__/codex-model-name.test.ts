/**
 * The model name of a Codex request. On a request that goes through a subscription pool, the
 * ChatGPT backend gets the name the client sent, whatever the earlier steps guessed about the
 * pool. A request that does not use a pool still gets the real model of its pricing alias.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __primeCacheForTests, type InstanceUpstreamRow } from "../../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import type { PoolAccount } from "../../../subscription-pool/types.js";
import {
  CORE_URL, makeApp, makeConfig, resetPoolState, setPoolTestTeams, useRealSessionTeams,
} from "../../../subscription-pool/__tests__/test-harness.js";

const SPACE = "sp-model-name";
const SESSION = "01a16c99-623a-7cc3-b2c4-91528f4f0665";
const CHATGPT = "https://chatgpt.com/backend-api/codex";
const GLOBAL = "http://global-upstream.test/v1";

const poolRow: InstanceUpstreamRow = {
  group_id: "pool-codex", group_type: "custom", name: "Codex pool", agents: ["codex"], enabled: true,
  mode: "subscription_pool", team_id: "team-a", base_url: "", api_key: "", model_id: "",
};
const officialRow: InstanceUpstreamRow = {
  group_id: "d", group_type: "default", name: "default", agents: ["codex"], enabled: true,
  mode: "official", base_url: "", api_key: "", model_id: "",
};
const account: PoolAccount = {
  account_id: "a", group_id: "pool-codex", provider: "codex", provider_account_id: "chatgpt-a",
  status: "active", enabled: true, access_token: "secret-token-a", token_expires_at: Date.now() + 5 * 3_600_000,
  usage: { windows: [] }, exhausted_until: null,
};

interface Run { model?: string; url: string; account?: string }

// A read of the upstream rows while Core is down and the cache is cold returns an empty list; it
// does not throw. The reads that the test lists in `failReads` (numbered in the order of the
// pipeline) get that answer; the others read the primed cache.
// Session init registers the session in the team of the pool and lets the request go on.
vi.mock("../../stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => ({
    proceed: true, response: null, wentThroughStateMachine: false,
    initResult: {
      intercepted: false, bypassed: false, justRegistered: false,
      sessionInfo: { team_id: "team-a", user_id: "usr-pool", agent_id: "a1", session_id: "01a16c99-623a-7cc3-b2c4-91528f4f0665" },
    },
  }),
}));

const state = vi.hoisted(() => ({ reads: 0, failReads: [] as number[] }));
vi.mock("../../../instance-upstream-cache.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../instance-upstream-cache.js")>();
  return {
    ...real,
    getInstanceUpstreamConfigs: (...args: Parameters<typeof real.getInstanceUpstreamConfigs>) => {
      state.reads += 1;
      return state.failReads.includes(state.reads) ? Promise.resolve([]) : real.getInstanceUpstreamConfigs(...args);
    },
  };
});

/** Sends one Codex turn and returns what reached the upstream. */
async function run(opts: { failReads: number[]; sessionInit: boolean; clientModel?: string }): Promise<Run> {
  state.reads = 0;
  state.failReads = opts.failReads;
  let sent: Run = { url: "" };
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as URL).toString();
    if (url === `${CORE_URL}/v3/meta/auth/verify`) {
      return new Response(JSON.stringify({ code: 0, data: { valid: true, user: { user_id: "usr-pool" } } }), { status: 200 });
    }
    if (url.startsWith(CORE_URL) || !url.endsWith("/responses")) return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    const body = JSON.parse(String(init?.body)) as { model?: string };
    sent = { model: body.model, url, account: new Headers(init?.headers).get("chatgpt-account-id") ?? undefined };
    return new Response("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n", {
      status: 200, headers: { "content-type": "text/event-stream" },
    });
  });
  const config = makeConfig();
  config.sessionInit = { ...(config.sessionInit ?? {}), enabled: opts.sessionInit } as typeof config.sessionInit;
  config.creditPricing = { models: [{ name: "real-backend-id", modelName: "gpt-5-codex" }] } as unknown as typeof config.creditPricing;
  const res = await makeApp(config).request(`/codex/${SPACE}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer k", "session-id": SESSION },
    body: JSON.stringify({
      model: opts.clientModel ?? "gpt-5-codex", stream: true,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    }),
  });
  await res.text();
  return sent;
}

beforeEach(() => {
  resetPoolState();
  __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts: [account] });
  __primeCacheForTests(SPACE, [officialRow, poolRow]);
  for (const method of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("codex model name", () => {
  it("keeps the client's name when the config read at the model step fails and the pool is found at forward", async () => {
    const sent = await run({ failReads: [2], sessionInit: false });
    expect(sent.url).toBe(`${CHATGPT}/responses`);
    expect(sent.model).toBe("gpt-5-codex");
  });

  it("keeps the client's name when session init settles the team and the config read there fails", async () => {
    useRealSessionTeams();
    setPoolTestTeams(["team-a"]);
    // The session is not registered yet, so session init may still change the team: the team
    // settles after init and its upstream kind is read again there (read 3), before forward (read 4).
    const sent = await run({ failReads: [3], sessionInit: true });
    expect(sent.url).toBe(`${CHATGPT}/responses`);
    expect(sent.model).toBe("gpt-5-codex");
  });

  it("chooses the pool account by the client's model name when an earlier step renamed the model", async () => {
    const now = Date.now();
    // Account a is used up for the model of the client; account b is free.
    const used: PoolAccount = {
      ...account, account_id: "a", provider_account_id: "chatgpt-a",
      usage: { windows: [{ name: "primary_window", model_scope: "gpt-5-codex", used_pct: 100, resets_at: now + 3_600_000, observed_at: now, source: "usage_api" }] },
    };
    const free: PoolAccount = { ...account, account_id: "b", provider_account_id: "chatgpt-b", access_token: "secret-token-b" };
    __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts: [used, free] });
    const sent = await run({ failReads: [2], sessionInit: false });
    expect(sent.account).toBe("chatgpt-b");
    expect(sent.model).toBe("gpt-5-codex");
  });

  it("still translates a pricing alias when no pool serves the request", async () => {
    __primeCacheForTests(SPACE, [officialRow]);
    const sent = await run({ failReads: [], sessionInit: false });
    expect(sent.url).toBe(`${GLOBAL}/responses`);
    expect(sent.model).toBe("real-backend-id");
  });

  it("keeps the client's name on a pool request that already worked", async () => {
    const sent = await run({ failReads: [], sessionInit: false });
    expect(sent.model).toBe("gpt-5-codex");
  });
});
