import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { shouldSkipRequestHeader, preserveRequestQuery } from "../../../common/constants.js";
import { createApp } from "../../../server.js";
import { __setUpstreamTransportForTests } from "../../../subscription-pool/raw-upstream.js";
import { applyPoolAuth } from "../../../subscription-pool/pool-request.js";
import { __primeCacheForTests, type InstanceUpstreamRow } from "../../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import type { PoolAccount } from "../../../subscription-pool/types.js";
import { installFetch, makeConfig as makeBaseConfig, resetPoolState } from "../../../subscription-pool/__tests__/test-harness.js";

// Cost guard hands out the retry target; it is set only by the retry test.
const retryRoute = vi.hoisted(() => ({ url: null as string | null }));
vi.mock("../../../guard-adapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../guard-adapter.js")>();
  return {
    ...actual,
    resolveForwardTarget: async (...args: Parameters<typeof actual.resolveForwardTarget>) => {
      const target = await actual.resolveForwardTarget(...args);
      return retryRoute.url ? { ...target, retryTarget: { url: retryRoute.url, model: "claude-retry-model", authHeaders: null } } : target;
    },
  };
});

function makeConfig() {
  const cfg = makeBaseConfig();
  cfg.upstream.url = "https://api.anthropic.com";
  cfg.upstream.apiKey = "";
  cfg.auth.enabled = false;
  cfg.creditPricing = { models: [] };
  cfg.sessionInit = { enabled: false } as typeof cfg.sessionInit;
  cfg.injection = { enabled: false, injectors: [] } as typeof cfg.injection;
  cfg.hookGate = { enabled: false };
  return cfg;
}

describe("Claude Code request & header preservation", () => {
  afterEach(() => {
    __setUpstreamTransportForTests(null);
    vi.restoreAllMocks();
  });

  it("strips proxy-internal and reverse-proxy headers while keeping all Claude Code headers", () => {
    // Stripped headers
    for (const h of [
      "host",
      "content-length",
      "transfer-encoding",
      "connection",
      "x-tdai-user-key",
      "X-Tdai-User-Token",
      "x-tdai-service-id",
      "x-memory-mode",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
      "forwarded",
      "via",
      "cf-connecting-ip",
      "cf-ray",
      "x-envoy-external-address",
    ]) {
      expect(shouldSkipRequestHeader(h), `expected ${h} to be stripped`).toBe(true);
    }

    // Preserved Claude Code headers
    for (const h of [
      "user-agent",
      "anthropic-version",
      "anthropic-beta",
      "anthropic-dangerous-direct-browser-access",
      "x-app",
      "x-claude-code-session-id",
      "x-stainless-lang",
      "x-stainless-package-version",
      "x-stainless-os",
      "x-stainless-arch",
      "x-stainless-runtime",
      "x-stainless-runtime-version",
      "x-stainless-retry-count",
      "x-stainless-timeout",
      "accept",
      "content-type",
    ]) {
      expect(shouldSkipRequestHeader(h), `expected ${h} to be preserved`).toBe(false);
    }
  });

  it("preserves ?beta=true query parameters on upstream Anthropic URLs", () => {
    expect(
      preserveRequestQuery(
        "https://api.anthropic.com/v1/messages",
        "http://proxy:8096/claude-code/space1/v1/messages?beta=true",
      ),
    ).toBe("https://api.anthropic.com/v1/messages?beta=true");

    expect(
      preserveRequestQuery(
        "https://api.anthropic.com/v1/messages",
        "http://proxy:8096/claude-code/space1/v1/messages",
      ),
    ).toBe("https://api.anthropic.com/v1/messages");
  });

  it("forwards Claude Code /v1/messages?beta=true without x-vertex-ai-session-id or proxy leaks", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = "";

    // The Claude Code upstream call goes through the raw transport; hand it to the fetch spy below.
    __setUpstreamTransportForTests((url, init) => fetch(url, {
      method: init.method,
      headers: Object.fromEntries(init.headers.map(([name, value]) => [name.toLowerCase(), value])),
      body: init.body?.toString("utf8"),
      signal: init.signal,
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://api.anthropic.com")) {
        capturedUrl = url;
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        capturedBody = typeof init?.body === "string" ? init.body : "";
      }
      return new Response(
        JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const app = createApp(makeConfig());
    const payload = {
      model: "claude-sonnet-4-6",
      max_tokens: 16,
      stream: false,
      system: [
        { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
        { type: "text", text: "# Harness\nRules", cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };

    const res = await app.request("http://proxy.local/claude-code/space1/v1/messages?beta=true", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer sk-ant-oat01-client-token",
        "user-agent": "claude-cli/2.1.308 (external, cli)",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14",
        "x-app": "cli",
        "x-claude-code-session-id": "sess-1234",
        "x-stainless-lang": "js",
        "x-stainless-os": "MacOS",
        // Proxy / reverse-proxy headers that must NOT reach Anthropic
        "x-tdai-user-token": "tdai_secret",
        "x-tdai-user-key": "sk-mem-secret",
        "x-memory-mode": "off",
        "x-forwarded-for": "1.2.3.4",
        "x-real-ip": "1.2.3.4",
        "via": "1.1 nginx",
      },
      body: JSON.stringify(payload),
    });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages?beta=true");

    // Native Claude Code headers preserved verbatim
    expect(capturedHeaders["user-agent"]).toBe("claude-cli/2.1.308 (external, cli)");
    expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(capturedHeaders["anthropic-beta"]).toBe("claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14");
    expect(capturedHeaders["x-app"]).toBe("cli");
    expect(capturedHeaders["x-claude-code-session-id"]).toBe("sess-1234");
    expect(capturedHeaders["x-stainless-lang"]).toBe("js");
    expect(capturedHeaders["x-stainless-os"]).toBe("MacOS");

    // No injected or leaked proxy headers
    expect(capturedHeaders["x-vertex-ai-session-id"]).toBeUndefined();
    expect(capturedHeaders["x-tdai-user-token"]).toBeUndefined();
    expect(capturedHeaders["x-tdai-user-key"]).toBeUndefined();
    expect(capturedHeaders["x-memory-mode"]).toBeUndefined();
    expect(capturedHeaders["x-forwarded-for"]).toBeUndefined();
    expect(capturedHeaders["x-real-ip"]).toBeUndefined();
    expect(capturedHeaders["via"]).toBeUndefined();

    // Original body preserved
    expect(JSON.parse(capturedBody)).toEqual(payload);
  });

  it("keeps anthropic-beta verbatim in applyPoolAuth when oauth beta is already present", () => {
    const beta = "claude-code-20250219, oauth-2025-04-20, interleaved-thinking-2025-05-14";
    const out = applyPoolAuth(
      { "anthropic-beta": beta, "user-agent": "claude-cli/2.1.308 (external, cli)" },
      new Headers(),
      { kind: "account", accountId: "a1", accessToken: "tok", providerAccountId: "p1" },
      "claude",
    );
    expect(out["anthropic-beta"]).toBe(beta);
    expect(out["user-agent"]).toBe("claude-cli/2.1.308 (external, cli)");
  });

  it("forwards Codex /responses preserving native headers & query string while stripping proxy headers", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://chatgpt.com")) {
        capturedUrl = url;
        capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      }
      return new Response(
        JSON.stringify({ id: "resp_1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const cfg = makeConfig();
    cfg.upstream.url = "https://chatgpt.com/backend-api/codex";
    const app = createApp(cfg);

    const res = await app.request("http://proxy.local/codex/space1/v1/responses?foo=bar", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer codex-client-token",
        "user-agent": "codex_cli_rs/0.120.0 (Mac OS 15.4.0; arm64)",
        "originator": "codex_cli_rs",
        "openai-beta": "responses=experimental",
        "session_id": "codex-sess-1",
        "chatgpt-account-id": "acct-123",
        // Proxy / reverse-proxy headers that must be stripped
        "x-tdai-user-token": "tdai_secret",
        "x-tdai-user-key": "sk-mem-secret",
        "x-memory-mode": "off",
        "x-forwarded-for": "1.2.3.4",
        "via": "1.1 nginx",
      },
      body: JSON.stringify({ model: "gpt-5.4", stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
    });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://chatgpt.com/backend-api/codex/responses?foo=bar");
    expect(capturedHeaders["user-agent"]).toBe("codex_cli_rs/0.120.0 (Mac OS 15.4.0; arm64)");
    expect(capturedHeaders["originator"]).toBe("codex_cli_rs");
    expect(capturedHeaders["openai-beta"]).toBe("responses=experimental");
    expect(capturedHeaders["session_id"]).toBe("codex-sess-1");
    expect(capturedHeaders["chatgpt-account-id"]).toBe("acct-123");
    expect(capturedHeaders["x-tdai-user-token"]).toBeUndefined();
    expect(capturedHeaders["x-tdai-user-key"]).toBeUndefined();
    expect(capturedHeaders["x-memory-mode"]).toBeUndefined();
    expect(capturedHeaders["x-forwarded-for"]).toBeUndefined();
    expect(capturedHeaders["via"]).toBeUndefined();
  });

  it("forwards AntiGravity client headers and query params unchanged except the credential, and without conflicting credentials", async () => {
    resetPoolState();
    const space = "sp-agy-preserve";
    const poolRow: InstanceUpstreamRow = {
      group_id: "pool-agy", group_type: "custom", name: "AGY pool", agents: ["antigravity"], enabled: true,
      mode: "subscription_pool", team_id: "team-a", base_url: "", api_key: "", model_id: "",
    };
    const account: PoolAccount = {
      account_id: "a1", group_id: "pool-agy", provider: "antigravity", provider_account_id: "g-a1",
      project_id: "proj-a1", status: "active", enabled: true, access_token: "agy-oauth-token",
      token_expires_at: Date.now() + 3_600_000, usage: { windows: [] }, exhausted_until: null,
    };
    __primeCacheForTests(space, [poolRow]);
    __primeAccountCacheForTests(space, { thresholdPct: 95, accounts: [account] });

    let capturedUrl = "";
    let capturedList: Array<[string, string]> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v3/meta/auth/verify")) {
        return new Response(JSON.stringify({ code: 0, data: { valid: true, user: { user_id: "usr-pool" } } }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      void init;
      return new Response("{}", { status: 404 });
    });
    __setUpstreamTransportForTests(async (url, init) => {
      capturedUrl = url;
      capturedList = init.headers;
      return new Response(
        JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const app = createApp(makeConfig());
    const res = await app.request(
      `http://proxy.local/antigravity/${space}/sk-mem-key/v1beta/models/gemini-3.8-flash:generateContent?trace=1`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "antigravity/cli/2.0.0 (aidev_client; os_type=darwin; arch=arm64)",
          "x-goog-api-client": "gl-node/22.0.0",
          // Client headers that conflict with the pool account or that the proxy owns
          "x-goog-api-key": "client-api-key",
          "x-goog-user-project": "client-project",
          "cookie": "sid=client",
          "accept-encoding": "zstd",
          // Proxy / reverse-proxy headers that must be stripped
          "x-tdai-user-token": "tdai_secret",
          "x-forwarded-for": "1.2.3.4",
          "cf-connecting-ip": "1.2.3.4",
          "via": "1.1 nginx",
        },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      },
    );

    const capturedHeaders = Object.fromEntries(capturedList.map(([k, v]) => [k.toLowerCase(), v]));
    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent?trace=1");
    expect(capturedHeaders["authorization"]).toBe("Bearer agy-oauth-token");
    expect(capturedHeaders["user-agent"]).toBe("antigravity/cli/2.0.0 (aidev_client; os_type=darwin; arch=arm64)");
    expect(capturedHeaders["x-goog-api-client"]).toBe("gl-node/22.0.0");
    expect(capturedHeaders["x-tdai-user-token"]).toBeUndefined();
    expect(capturedHeaders["x-forwarded-for"]).toBeUndefined();
    expect(capturedHeaders["cf-connecting-ip"]).toBeUndefined();
    expect(capturedHeaders["via"]).toBeUndefined();
    expect(capturedHeaders["x-goog-api-key"]).toBeUndefined();
    expect(capturedHeaders["x-goog-user-project"]).toBeUndefined();
    expect(capturedHeaders["cookie"]).toBeUndefined();
    expect(capturedHeaders["accept-encoding"]).toBe("zstd");
  });
});

/**
 * Claude Code request over real sockets: the "Anthropic" is a local node:http server that records
 * the raw header list, so letter case, order and every unseen header name can be checked.
 */
describe("Claude Code headers reach Anthropic as the client wrote them", () => {
  const OAUTH_BETA = "oauth-2025-04-20";
  const BODY = JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, stream: false, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
  let received: Array<{ rawHeaders: string[]; body: string }>;
  let anthropic: http.Server;
  let anthropicPort: number;
  let proxy: ServerType;
  let proxyPort: number;

  async function startProxy(config: ReturnType<typeof makeConfig>): Promise<void> {
    proxy = serve({ fetch: createApp(config).fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((resolve) => proxy.once("listening", resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  }

  beforeEach(async () => {
    resetPoolState();
    __setUpstreamTransportForTests(null);
    received = [];
    anthropic = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({ rawHeaders: req.rawHeaders, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_test", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }));
      });
    });
    await new Promise<void>((resolve) => anthropic.listen(0, "127.0.0.1", resolve));
    anthropicPort = (anthropic.address() as net.AddressInfo).port;
    // Core calls reach the stub; the Anthropic call must use the real transport.
    installFetch(() => new Response("unexpected", { status: 500 }));
    __setUpstreamTransportForTests(null);
  });

  afterEach(async () => {
    proxy.close();
    anthropic.closeAllConnections();
    await new Promise<void>((resolve) => anthropic.close(() => resolve()));
    __setUpstreamTransportForTests(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A request of Claude Code behind a reverse proxy: mixed case, proxy headers between its own, one header no code knows. */
  function clientRequest(path: string, unseen: string, value: string): Buffer {
    const head = [
      `POST ${path} HTTP/1.1`,
      "Host: proxy.example:8097",
      "X-Stainless-Lang: js",
      "anthropic-version: 2023-06-01",
      "anthropic-beta: claude-code-20250219,interleaved-thinking-2025-05-14",
      "x-app: cli",
      "User-Agent: claude-cli/2.1.308 (external, cli)",
      "X-Forwarded-For: 10.0.0.1",
      "Authorization: Bearer sk-ant-oat01-client-token",
      `${unseen}: ${value}`,
      "x-tdai-user-key: sk-mem-secret",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(BODY)}`,
      "Connection: close",
      "", "",
    ].join("\r\n");
    return Buffer.from(head + BODY);
  }

  function rawRequest(bytes: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(bytes));
      let out = "";
      socket.on("data", (chunk) => { out += chunk.toString("utf8"); });
      socket.on("end", () => resolve(out));
      socket.on("error", reject);
      socket.setTimeout(10_000, () => { socket.destroy(); reject(new Error("timeout")); });
    });
  }

  /** Names of the received list, in order. */
  const names = (raw: string[]): string[] => raw.filter((_, i) => i % 2 === 0);
  const valueOf = (raw: string[], name: string): string | undefined => raw[raw.indexOf(name) + 1];

  function expectClientList(raw: string[], unseen: string, value: string): void {
    // Same names, same case, same order as the client, minus the proxy headers; Host and Content-Length are this call's.
    expect(names(raw)).toEqual([
      "Host", "X-Stainless-Lang", "anthropic-version", "anthropic-beta", "x-app", "User-Agent",
      "Authorization", unseen, "Content-Type", "Content-Length",
    ]);
    expect(valueOf(raw, "Host")).toBe(`127.0.0.1:${anthropicPort}`);
    expect(valueOf(raw, "Content-Length")).toBe(String(Buffer.byteLength(BODY)));
    expect(valueOf(raw, unseen)).toBe(value);
    expect(valueOf(raw, "X-Stainless-Lang")).toBe("js");
    expect(valueOf(raw, "User-Agent")).toBe("claude-cli/2.1.308 (external, cli)");
    expect(raw.join("\n").toLowerCase()).not.toMatch(/x-forwarded-for|x-tdai-user-key|10\.0\.0\.1|sk-mem-secret/);
  }

  it("keeps the client's case, order and unseen headers on the normal path, with the client's own credential", async () => {
    const cfg = makeConfig();
    cfg.upstream.url = `http://127.0.0.1:${anthropicPort}`;
    await startProxy(cfg);
    const unseen = `X-FuTuRe-${randomUUID().slice(0, 8)}`;
    const value = randomUUID();
    const reply = await rawRequest(clientRequest("/claude-code/space1/v1/messages", unseen, value));
    expect(reply).toContain("200 OK");
    expect(received).toHaveLength(1);
    const raw = received[0]!.rawHeaders;
    expectClientList(raw, unseen, value);
    expect(valueOf(raw, "Authorization")).toBe("Bearer sk-ant-oat01-client-token");
    expect(valueOf(raw, "anthropic-beta")).toBe("claude-code-20250219,interleaved-thinking-2025-05-14");
    expect(received[0]!.body).toContain('"max_tokens":16');
  });

  it("keeps the client's case and order through the subscription pool, with the account token and the OAuth beta in place", async () => {
    const space = "sp-claude-raw";
    const poolRow: InstanceUpstreamRow = {
      group_id: "pool-claude", group_type: "custom", name: "claude pool", agents: ["claude-code"], enabled: true,
      mode: "subscription_pool", team_id: "team-a", base_url: `http://127.0.0.1:${anthropicPort}`, api_key: "", model_id: "",
    };
    const account: PoolAccount = {
      account_id: "a1", group_id: "pool-claude", provider: "claude", provider_account_id: "c-a1",
      status: "active", enabled: true, access_token: "claude-oauth-token",
      token_expires_at: Date.now() + 3_600_000, usage: { windows: [] }, exhausted_until: null,
    };
    __primeCacheForTests(space, [poolRow]);
    __primeAccountCacheForTests(space, { thresholdPct: 95, accounts: [account] });
    installFetch(() => new Response("unexpected", { status: 500 }), () =>
      new Response(JSON.stringify({ code: 0, data: { valid: true, user: { user_id: "usr-pool" } } }), { status: 200, headers: { "content-type": "application/json" } }));
    __setUpstreamTransportForTests(null);
    await startProxy(makeConfig());
    const unseen = `X-FuTuRe-${randomUUID().slice(0, 8)}`;
    const value = randomUUID();
    const reply = await rawRequest(clientRequest(`/claude-code/${space}/v1/messages`, unseen, value));
    expect(reply).toContain("200 OK");
    expect(received).toHaveLength(1);
    const raw = received[0]!.rawHeaders;
    expectClientList(raw, unseen, value);
    expect(valueOf(raw, "Authorization")).toBe("Bearer claude-oauth-token");
    expect(valueOf(raw, "anthropic-beta")).toBe(`claude-code-20250219,interleaved-thinking-2025-05-14,${OAUTH_BETA}`);
  });

  it("keeps the client's case and order on the retry attempt, with the retry upstream's Host and Content-Length and the effective key", async () => {
    const retried: Array<{ rawHeaders: string[]; body: string }> = [];
    const retryUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        retried.push({ rawHeaders: req.rawHeaders, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_retry", type: "message", role: "assistant", model: "claude-retry-model", content: [{ type: "text", text: "from retry" }], usage: { input_tokens: 1, output_tokens: 1 } }));
      });
    });
    await new Promise<void>((resolve) => retryUpstream.listen(0, "127.0.0.1", resolve));
    const retryPort = (retryUpstream.address() as net.AddressInfo).port;
    // The primary answers 404: a client error that triggers the retry.
    anthropic.removeAllListeners("request");
    anthropic.on("request", (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({ rawHeaders: req.rawHeaders, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "no such model" } }));
      });
    });
    retryRoute.url = `http://127.0.0.1:${retryPort}/v1/messages`;
    try {
      const cfg = makeConfig();
      cfg.upstream.url = `http://127.0.0.1:${anthropicPort}`;
      cfg.upstream.apiKey = "sk-effective-key";
      await startProxy(cfg);
      const unseen = `X-FuTuRe-${randomUUID().slice(0, 8)}`;
      const value = randomUUID();
      const reply = await rawRequest(clientRequest("/claude-code/space1/v1/messages", unseen, value));
      expect(reply).toContain("200 OK");
      expect(reply).toContain("from retry");
      expect(received).toHaveLength(1);
      expect(retried).toHaveLength(1);
      const raw = retried[0]!.rawHeaders;
      const list = names(raw);
      // The client's own order and case; Authorization is replaced by the effective key, which follows at the end.
      expect(list).toEqual([
        "Host", "X-Stainless-Lang", "anthropic-version", "anthropic-beta", "x-app", "User-Agent",
        unseen, "Content-Type", "Content-Length", "x-api-key",
      ]);
      expect(list[list.indexOf(unseen) - 1]).toBe("User-Agent");
      expect(list[list.indexOf(unseen) + 1]).toBe("Content-Type");
      expect(valueOf(raw, unseen)).toBe(value);
      expect(valueOf(raw, "Host")).toBe(`127.0.0.1:${retryPort}`);
      expect(valueOf(raw, "Content-Length")).toBe(String(Buffer.byteLength(retried[0]!.body)));
      expect(retried[0]!.body).toContain('"max_tokens":16');
      expect(valueOf(raw, "x-api-key")).toBe("sk-effective-key");
      expect(raw.join("\n").toLowerCase()).not.toMatch(/x-forwarded-for|x-tdai-user-key|sk-ant-oat01-client-token|sk-mem-secret/);
    } finally {
      retryRoute.url = null;
      retryUpstream.closeAllConnections();
      await new Promise<void>((resolve) => retryUpstream.close(() => resolve()));
    }
  });
});
