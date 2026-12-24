/**
 * Codex over WebSocket through a subscription pool, over real sockets: a client socket, the proxy,
 * and a provider socket server that records the handshake and every message.
 */
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFrozenInjectionsForTests } from "../../../common/codex-injection.js";
import { __primeCacheForTests, type InstanceUpstreamRow } from "../../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import { __setUpstreamTransportForTests } from "../../../subscription-pool/raw-upstream.js";
import type { PoolAccount } from "../../../subscription-pool/types.js";
import {
  installFetch, makeApp, makeConfig, registerPoolTestSession, resetPoolState, useRealSessionTeams,
} from "../../../subscription-pool/__tests__/test-harness.js";
import { resetPoolRetryForTests } from "../../../subscription-pool/retry.js";
import {
  __resetCodexWebSocketDrainForTests, attachCodexWebSocket, drainCodexWebSockets, relay, sendableCloseCode,
} from "../codex-websocket.js";

const SPACE = "sp-ws";
const NOW = Date.now();
const HOUR = 3_600_000;
const injection = vi.hoisted(() => ({ text: "" }));

vi.mock("../../../injection/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../injection/index.js")>()),
  getInjectionPipeline: () => ({
    process: async (body: { messages: Array<{ content: string }> }) => ({
      ...body,
      messages: [{ role: "system", content: injection.text }, ...body.messages.slice(1)],
    }),
  }),
}));
vi.mock("../../stages/asset-capabilities.js", () => ({ stageAssetCapabilities: async () => undefined }));

const CONTEXT = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/x</cwd>\n</environment_context>" }] };
// The shape of Codex 0.172.0 (`codex-api/src/common.rs`, `ResponsesWsRequest::ResponseCreate`): compact
// serde output, `type` first, then model and stream, `previous_response_id` before `input`.
const TAIL = '"tools":[],"tool_choice":"auto","parallel_tool_calls":true,"reasoning":null,"store":false,"include":[],"prompt_cache_key":"sess-1"';
const USER = '{"type":"message","role":"user","content":[{"type":"input_text","text":"caf\\u00e9 a\\/b"}]}';
const FULL = `{"type":"response.create","model":"gpt-5.5","stream":true,"input":[{"type":"additional_tools","tools":[]},${JSON.stringify(CONTEXT)},${USER}],${TAIL}}`;
const CONTINUED = `{"type":"response.create","model":"gpt-5.5","stream":true,"previous_response_id":"resp_up_1","input":[${USER}],${TAIL}}`;

const account: PoolAccount = {
  account_id: "a", group_id: "pool-codex", provider: "codex", provider_account_id: "chatgpt-a",
  status: "active", enabled: true, access_token: "secret-token-a", token_expires_at: NOW + 5 * HOUR,
  usage: { windows: [] }, exhausted_until: null,
};

interface Provider {
  port: number;
  handshakes: Array<{ raw: string[]; pairs: Array<[string, string]>; extensions: string }>;
  received: Array<{ data: Buffer; binary: boolean }>;
  sockets: WebSocket[];
  responses: number;
  /** Replaces the default reply to a response.create. */
  onCreate: ((ws: WebSocket) => void) | null;
  /** Invoked when a provider connection opens (for client-disconnect race tests). */
  onConnection: (() => void) | null;
  close(): Promise<void>;
}

function startProvider(deflate: boolean): Promise<Provider> {
  const server = http.createServer();
  const wss = new WebSocketServer({ server, perMessageDeflate: deflate });
  const provider: Provider = {
    port: 0, handshakes: [], received: [], sockets: [], responses: 0, onCreate: null, onConnection: null,
    close: () => new Promise((done) => { wss.clients.forEach((c) => c.terminate()); wss.close(() => server.close(() => done())); }),
  };
  let connections = 0;
  wss.on("headers", (headers) => {
    headers.push("x-codex-turn-state: turn-abc", "openai-model: gpt-5.5-real", "x-reasoning-included: true", `x-conn: ${++connections}`);
  });
  wss.on("connection", (ws, req) => {
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) pairs.push([req.rawHeaders[i]!, req.rawHeaders[i + 1]!]);
    provider.handshakes.push({ raw: pairs.map(([n]) => n), pairs, extensions: String(req.headers["sec-websocket-extensions"] ?? "") });
    provider.sockets.push(ws);
    provider.onConnection?.();
    ws.on("message", (data, binary) => {
      provider.received.push({ data: data as Buffer, binary });
      if (!binary && (data as Buffer).toString("utf8").startsWith('{"type":"response.create"')) {
        if (provider.onCreate) { provider.onCreate(ws); return; }
        const id = `resp_up_${++provider.responses}`;
        ws.send(JSON.stringify({ type: "response.created", response: { id } }));
        ws.send(JSON.stringify({ type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1 } } }));
        return;
      }
      // Echo with a marker so the test can tell the direction.
      ws.send(binary ? (data as Buffer) : `echo:${(data as Buffer).toString("utf8")}`, { binary });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    provider.port = (server.address() as net.AddressInfo).port;
    resolve(provider);
  }));
}

function nextMessage(ws: WebSocket): Promise<{ data: Buffer; binary: boolean }> {
  return new Promise((resolve) => ws.once("message", (data, binary) => resolve({ data: data as Buffer, binary })));
}

/** Resolves when the reply of a response.create is complete. */
function completed(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    const on = (data: WebSocket.RawData): void => {
      if (JSON.parse(data.toString()).type === "response.completed") { ws.off("message", on); resolve(); }
    };
    ws.on("message", on);
  });
}

describe("codex WebSocket through the pool", () => {
  let provider: Provider | undefined;
  let proxy: ServerType | undefined;
  let proxyPort: number;

  let coreCalls: Array<{ url: string }> = [];

  async function boot(options: {
    deflate?: boolean;
    sessionInit?: boolean;
    pool?: boolean;
    keepAliveMs?: number;
    core?: (call: { url: string; body: string }) => Response | Promise<Response>;
  } = {}): Promise<void> {
    resetPoolState();
    // The 10 s shared usage check of an earlier test must not answer this test's limit check.
    resetPoolRetryForTests();
    resetFrozenInjectionsForTests();
    injection.text = "";
    provider = await startProvider(options.deflate ?? true);
    const rows: InstanceUpstreamRow[] = [
      { group_id: "d", group_type: "default", name: "default", agents: ["codex"], enabled: true, mode: "official", base_url: "", api_key: "", model_id: "" },
    ];
    if (options.pool !== false) {
      rows.push({
        group_id: "pool-codex", group_type: "custom", name: "Codex pool", agents: ["codex"], enabled: true, mode: "subscription_pool",
        team_id: "team-a", base_url: `http://127.0.0.1:${provider.port}/backend`, api_key: "", model_id: "",
      });
      rows[0]!.agents = ["claude-code"];
    }
    __primeCacheForTests(SPACE, rows);
    __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts: [account] });
    coreCalls = installFetch(() => new Response("unexpected", { status: 500 }), options.core).coreCalls;
    __setUpstreamTransportForTests(null);
    const config = makeConfig();
    config.sessionInit = { ...(config.sessionInit ?? {}), enabled: options.sessionInit === true } as typeof config.sessionInit;
    config.injection = { ...config.injection, enabled: true, injectors: ["tdai-memory"] };
    if (options.sessionInit) {
      useRealSessionTeams();
      await registerPoolTestSession(SPACE, "codex", "sess-1", "team-a");
    }
    const app = makeApp(config);
    proxy = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    attachCodexWebSocket(proxy as unknown as http.Server, config, { keepAliveMs: options.keepAliveMs });
    await new Promise((resolve) => proxy!.once("listening", resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  }

  function connect(headers: Record<string, string> = {}, deflate = true): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/codex/${SPACE}/responses`, {
        perMessageDeflate: deflate,
        headers: { authorization: "Bearer sk-mem-user", "session-id": "sess-1", ...headers },
      });
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
      ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error("refused"), { status: res.statusCode })));
    });
  }

  afterEach(async () => {
    __resetCodexWebSocketDrainForTests();
    proxy?.close();
    proxy = undefined;
    await provider?.close();
    provider = undefined;
    delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("shutdown", () => {
    beforeEach(() => boot());

    const closeCode = (ws: WebSocket): Promise<number> => new Promise((resolve) => ws.once("close", (code) => resolve(code)));

    it("closes an idle socket with 1013 so the client reconnects", async () => {
      const ws = await connect();
      const closed = closeCode(ws);
      drainCodexWebSockets();
      expect(await closed).toBe(1013);
    });

    it("lets the turn in progress finish, then closes the socket", async () => {
      let providerWs: WebSocket | undefined;
      provider!.onCreate = (p) => { providerWs = p; p.send(JSON.stringify({ type: "response.created", response: { id: "resp_x" } })); };
      const ws = await connect();
      const seen: string[] = [];
      ws.on("message", (d) => seen.push(JSON.parse(d.toString()).type));
      const closed = closeCode(ws);
      ws.send(FULL);
      await vi.waitFor(() => expect(seen).toContain("response.created"));
      drainCodexWebSockets();
      await new Promise((r) => setTimeout(r, 100));
      expect(ws.readyState).toBe(WebSocket.OPEN);
      providerWs!.send(JSON.stringify({ type: "response.completed", response: { id: "resp_x" } }));
      expect(await closed).toBe(1013);
      expect(seen).toContain("response.completed"); // the end of the turn reached the client first
    });

    it("holds back a new turn during shutdown, lets the current one end, then closes with 1013", async () => {
      let providerWs: WebSocket | undefined;
      provider!.onCreate = (p) => { providerWs = p; p.send(JSON.stringify({ type: "response.created", response: { id: "resp_x" } })); };
      const ws = await connect();
      const seen: string[] = [];
      ws.on("message", (d) => seen.push(JSON.parse(d.toString()).type));
      const closed = closeCode(ws);
      ws.send(FULL);
      await vi.waitFor(() => expect(provider!.received).toHaveLength(1));
      drainCodexWebSockets();
      ws.send(FULL); // a second request while the first still runs
      await new Promise((r) => setTimeout(r, 100));
      expect(ws.readyState).toBe(WebSocket.OPEN); // the current turn is not cut
      providerWs!.send(JSON.stringify({ type: "response.completed", response: { id: "resp_x" } }));
      expect(await closed).toBe(1013);
      expect(seen).toEqual(["response.created", "response.completed"]); // no reply to the held request
      expect(provider!.received).toHaveLength(1); // the second request never reached the provider
    });

    it("refuses a new upgrade with 503", async () => {
      drainCodexWebSockets();
      await expect(connect()).rejects.toMatchObject({ status: 503 });
    });
  });

  describe("handshake and frames", () => {
    beforeEach(() => boot());

    it("opens the provider socket with the client's header order and the pool credentials", async () => {
      const raw = [
        `GET /codex/${SPACE}/responses HTTP/1.1`,
        "Host: proxy.example:8097",
        "Authorization: Bearer sk-mem-user",
        "session-id: sess-1",
        "X-Weird-Case: Keep-Me",
        "tailscale-user-login: someone@example.com",
        "x-forwarded-for: 10.0.0.1",
        "Tailscale-User-Profile-Pic: https://example.com/p.png",
        "X-Forwarded-Prefix: /app",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "", "",
      ].join("\r\n");
      const reply = await new Promise<string>((resolve) => {
        const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(raw));
        let out = "";
        socket.on("data", (chunk) => { out += chunk.toString("latin1"); if (out.includes("\r\n\r\n")) { socket.destroy(); resolve(out); } });
      });
      expect(reply.startsWith("HTTP/1.1 101")).toBe(true);
      expect(provider!.handshakes).toHaveLength(1);
      const { raw: names, pairs } = provider!.handshakes[0]!;
      expect(names).toEqual(["Host", "Authorization", "chatgpt-account-id", "session-id", "X-Weird-Case", "Connection", "Upgrade", "Sec-WebSocket-Version", "Sec-WebSocket-Key"]);
      expect(pairs.slice(0, 5)).toEqual([
        ["Host", `127.0.0.1:${provider!.port}`],
        ["Authorization", "Bearer secret-token-a"],
        ["chatgpt-account-id", "chatgpt-a"],
        ["session-id", "sess-1"],
        ["X-Weird-Case", "Keep-Me"],
      ]);
      expect(JSON.stringify(pairs)).not.toContain("sk-mem-user");
    });

    it("passes a header the proxy has never seen with its case, value and neighbours, and drops the blocklist", async () => {
      const future = `X-Future-${randomUUID().slice(0, 8)}`;
      const value = `v-${randomUUID()}`;
      const raw = [
        `GET /codex/${SPACE}/responses HTTP/1.1`,
        "Host: proxy.example:8097",
        "Authorization: Bearer sk-mem-user",
        "session-id: sess-1",
        "originator: codex_cli_rs",
        `${future}: ${value}`,
        "x-codex-turn-metadata: {\"turn\":1}",
        "X-Forwarded-For: 10.0.0.1",
        "x-tdai-test-header: internal",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "", "",
      ].join("\r\n");
      const reply = await new Promise<string>((resolve) => {
        const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(raw));
        let out = "";
        socket.on("data", (chunk) => { out += chunk.toString("latin1"); if (out.includes("\r\n\r\n")) { socket.destroy(); resolve(out); } });
      });
      expect(reply.startsWith("HTTP/1.1 101")).toBe(true);
      const { raw: names, pairs } = provider!.handshakes[0]!;
      const at = names.indexOf(future);
      expect(at).toBeGreaterThan(0);
      expect(pairs[at]).toEqual([future, value]);
      expect(names[at - 1]).toBe("originator");
      expect(names[at + 1]).toBe("x-codex-turn-metadata");
      const lower = names.map((n) => n.toLowerCase());
      expect(lower).not.toContain("x-forwarded-for");
      expect(lower.some((n) => n.startsWith("x-tdai-"))).toBe(false);
      const auth = lower.indexOf("authorization");
      expect(pairs[auth]![1]).toBe("Bearer secret-token-a");
      expect(pairs[auth + 1]).toEqual(["chatgpt-account-id", "chatgpt-a"]);
    });

    it("accepts session_id (underscore) header on handshake", async () => {
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${proxyPort}/codex/${SPACE}/responses`, {
          headers: { authorization: "Bearer sk-mem-user", session_id: "sess-underscore" },
        });
        socket.once("open", () => resolve(socket));
        socket.once("error", reject);
        socket.once("unexpected-response", (_req, res) => reject(Object.assign(new Error("refused"), { status: res.statusCode })));
      });
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    });

    it("passes the handshake answer headers of the provider back to the client", async () => {
      const raw = [
        `GET /codex/${SPACE}/responses HTTP/1.1`, "Host: p", "Authorization: Bearer sk-mem-user", "session-id: sess-1",
        "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", "",
      ].join("\r\n");
      const reply = await new Promise<string>((resolve) => {
        const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(raw));
        let out = "";
        socket.on("data", (chunk) => { out += chunk.toString("latin1"); if (out.includes("\r\n\r\n")) { socket.destroy(); resolve(out.toLowerCase()); } });
      });
      expect(reply).toContain("x-codex-turn-state: turn-abc");
      expect(reply).toContain("openai-model: gpt-5.5-real");
      expect(reply).toContain("x-reasoning-included: true");
    });

    it("forwards text and binary messages without change in both directions", async () => {
      const ws = await connect();
      const text = '{"type":"response.interrupt"  ,"x":1.0}';
      const echoed = nextMessage(ws);
      ws.send(text);
      expect((await echoed).data.toString()).toBe(`echo:${text}`);
      expect(provider!.received[0]!.data.toString()).toBe(text);
      expect(provider!.received[0]!.binary).toBe(false);

      const bytes = Buffer.from([0, 1, 2, 255, 254]);
      const echoedBinary = nextMessage(ws);
      ws.send(bytes);
      const back = await echoedBinary;
      expect(back.binary).toBe(true);
      expect(back.data.equals(bytes)).toBe(true);
      expect(provider!.received[1]!.binary).toBe(true);
      ws.close();
    });

    it("closes the client with the code of the provider", async () => {
      const ws = await connect();
      const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
      provider!.sockets[0]!.close(4001, "model switch");
      expect(await closed).toEqual({ code: 4001, reason: "model switch" });
    });

    it("closes the client with an error code when the provider drops the connection", async () => {
      const ws = await connect();
      const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      provider!.sockets[0]!.terminate();
      expect(await closed).toBe(1011);
    });

    it("closes the provider socket when the client closes", async () => {
      const ws = await connect();
      const closed = new Promise<number>((resolve) => provider!.sockets[0]!.once("close", (code) => resolve(code)));
      ws.close(1000, "done");
      expect(await closed).toBe(1000);
    });

    it("never puts a close code on the wire that is reserved", () => {
      expect(sendableCloseCode(1006)).toBe(1011);
      expect(sendableCloseCode(1015)).toBe(1011);
      expect(sendableCloseCode(1005)).toBeNull();
      expect(sendableCloseCode(1000)).toBe(1000);
      expect(sendableCloseCode(4001)).toBe(4001);
    });
  });

  describe("permessage-deflate", () => {
    it("is negotiated on both hops when the client offers it", async () => {
      await boot({ deflate: true });
      const ws = await connect({}, true);
      expect(ws.extensions).toContain("permessage-deflate");
      expect(provider!.handshakes[0]!.extensions).toContain("permessage-deflate");
      ws.close();
    });

    it("is offered to neither hop when the client does not offer it", async () => {
      await boot({ deflate: true });
      const ws = await connect({}, false);
      expect(ws.extensions).toBe("");
      expect(provider!.handshakes[0]!.extensions).toBe("");
      ws.close();
    });
  });

  describe("injection", () => {
    beforeEach(() => boot({ sessionInit: true }));

    it("adds the developer message to a full response.create and leaves every other byte", async () => {
      injection.text = "MEMORY BLOCK";
      const ws = await connect();
      const reply = completed(ws);
      ws.send(FULL);
      await reply;
      const sent = provider!.received[0]!.data.toString();
      const added = JSON.parse(sent).input[2];
      expect(added).toMatchObject({ type: "message", role: "developer" });
      expect(added.content[0].text).toBe("<tdai_injections>\nMEMORY BLOCK\n</tdai_injections>");
      expect(sent.replace(`,${JSON.stringify(added)}`, "")).toBe(FULL);
      ws.close();
    });

    it("adds nothing to a response.create that continues a response", async () => {
      injection.text = "MEMORY BLOCK";
      const ws = await connect();
      let reply = completed(ws);
      ws.send(FULL);
      await reply;
      reply = completed(ws);
      ws.send(CONTINUED);
      await reply;
      expect(provider!.received[1]!.data.toString()).toBe(CONTINUED);
      ws.close();
    });

    it("adds the same message on a second full request of the session", async () => {
      injection.text = "MEMORY BLOCK at 10:00";
      const ws = await connect();
      let reply = completed(ws);
      ws.send(FULL);
      await reply;
      injection.text = "MEMORY BLOCK at 10:05";
      reply = completed(ws);
      ws.send(FULL);
      await reply;
      const [a, b] = provider!.received.map((m) => JSON.parse(m.data.toString()).input[2]);
      expect(b).toEqual(a);
      ws.close();
    });

    it("adds nothing without a contextual user message", async () => {
      injection.text = "MEMORY BLOCK";
      const ws = await connect();
      const plain = `{"type":"response.create","model":"gpt-5.5","stream":true,"input":[${USER}],${TAIL}}`;
      const reply = completed(ws);
      ws.send(plain);
      await reply;
      expect(provider!.received[0]!.data.toString()).toBe(plain);
      ws.close();
    });

    it("injects into the first real continuation after a generate: false warmup", async () => {
      injection.text = "MEMORY BLOCK";
      const ws = await connect();
      const warmup = `{"type":"response.create","model":"gpt-5.5","stream":true,"generate":false,"input":[],${TAIL}}`;
      let reply = completed(ws);
      ws.send(warmup);
      await reply;
      const realTurn = `{"type":"response.create","model":"gpt-5.5","stream":true,"previous_response_id":"resp_up_1","input":[${JSON.stringify(CONTEXT)},${USER}],${TAIL}}`;
      reply = completed(ws);
      ws.send(realTurn);
      await reply;
      const sent = provider!.received[1]!.data.toString();
      expect(sent).toContain("<tdai_injections>");
      expect(sent).toContain("MEMORY BLOCK");
      ws.close();
    });

    it("keeps needsInjection set when the first post-warmup continuation fails and is retried", async () => {
      injection.text = "MEMORY BLOCK";
      const ws = await connect();
      const warmup = `{"type":"response.create","model":"gpt-5.5","stream":true,"generate":false,"input":[],${TAIL}}`;
      let reply = completed(ws);
      ws.send(warmup);
      await reply;

      let calls = 0;
      provider!.onCreate = (upWs) => {
        calls++;
        if (calls === 1) {
          upWs.send(JSON.stringify({ type: "error", status: 429, error: { type: "rate_limit_exceeded", message: "slow down" } }));
          return;
        }
        const id = `resp_up_${++provider!.responses}`;
        upWs.send(JSON.stringify({ type: "response.created", response: { id } }));
        upWs.send(JSON.stringify({ type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1 } } }));
      };

      const realTurn = `{"type":"response.create","model":"gpt-5.5","stream":true,"previous_response_id":"resp_up_1","input":[${JSON.stringify(CONTEXT)},${USER}],${TAIL}}`;
      const errMsg = nextMessage(ws);
      ws.send(realTurn);
      expect(JSON.parse((await errMsg).data.toString()).type).toBe("error");

      reply = completed(ws);
      ws.send(realTurn);
      await reply;
      const retried = provider!.received[2]!.data.toString();
      expect(retried).toContain("<tdai_injections>");
      expect(retried).toContain("MEMORY BLOCK");

      const followUp = `{"type":"response.create","model":"gpt-5.5","stream":true,"previous_response_id":"resp_up_2","input":[${USER}],${TAIL}}`;
      reply = completed(ws);
      ws.send(followUp);
      await reply;
      expect(provider!.received[3]!.data.toString()).not.toContain("<tdai_injections>");
      ws.close();
    });
  });

  describe("refusals", () => {
    it("rejects WebSocket upgrade with 401 when TDAI_PROXY_ACCESS_KEYS_FILE is set and key is invalid", async () => {
      const keyFile = path.join(os.tmpdir(), `ws-keys-${Date.now()}.txt`);
      fs.writeFileSync(keyFile, "valid-proxy-key\n");
      process.env.TDAI_PROXY_ACCESS_KEYS_FILE = keyFile;
      try {
        await boot();
        await expect(connect({ authorization: "Bearer wrong-key" })).rejects.toMatchObject({ status: 401 });
        expect(provider!.handshakes).toHaveLength(0);
        const ws = await connect({ authorization: "Bearer valid-proxy-key" });
        expect(ws.readyState).toBe(WebSocket.OPEN);
        ws.close();
      } finally {
        fs.rmSync(keyFile, { force: true });
      }
    });

    it("answers 426 when the upstream is not a pool", async () => {
      await boot({ pool: false });
      await expect(connect()).rejects.toMatchObject({ status: 426 });
      expect(provider!.handshakes).toHaveLength(0);
    });

    it("answers 426 when the request carries no session id", async () => {
      await boot();
      await expect(connect({ "session-id": "" })).rejects.toMatchObject({ status: 426 });
    });

    it("leaves an upgrade on another path to Node, which ends the connection", async () => {
      await boot();
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/other`);
      const error = await new Promise<Error>((resolve) => ws.once("error", resolve));
      expect(error.message).toMatch(/socket hang up|ECONNRESET/);
    });
  });

  describe("handshake that does not complete", () => {
    beforeEach(() => boot());

    const upgrade = (extra: string[] = [], version = "13"): string => [
      `GET /codex/${SPACE}/responses HTTP/1.1`, "Host: p", "Authorization: Bearer sk-mem-user", "session-id: sess-1",
      "Connection: Upgrade", "Upgrade: websocket", `Sec-WebSocket-Version: ${version}`, "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      ...extra, "", "",
    ].join("\r\n");

    const readHead = (raw: string, afterWrite?: (socket: net.Socket) => void): Promise<string> => new Promise((resolve) => {
      const socket = net.connect(proxyPort, "127.0.0.1", () => { socket.write(raw); afterWrite?.(socket); });
      let out = "";
      socket.on("data", (chunk) => { out += chunk.toString("latin1"); if (out.includes("\r\n\r\n")) { socket.destroy(); resolve(out.toLowerCase()); } });
      socket.on("close", () => resolve(out.toLowerCase()));
      socket.on("error", () => undefined);
    });
    const settle = () => new Promise((r) => setTimeout(r, 300));

    it("survives a connection reset during the handshake", async () => {
      const socket = net.connect(proxyPort, "127.0.0.1", () => {
        socket.write(upgrade());
        socket.resetAndDestroy();
      });
      socket.on("error", () => undefined);
      await settle();
      const ws = await connect();
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    });

    it("closes the provider socket when the client handshake is invalid", async () => {
      const reply = await readHead(upgrade([], "12"));
      expect(reply).toMatch(/^http\/1\.1 400/);
      await settle();
      expect(provider!.sockets.length).toBeGreaterThan(0);
      expect(provider!.sockets.every((s) => s.readyState === WebSocket.CLOSED || s.readyState === WebSocket.CLOSING)).toBe(true);
    });

    it("closes the provider socket when the client leaves during the handshake", async () => {
      let clientSocket: net.Socket | null = null;
      provider!.onConnection = () => { clientSocket?.destroy(); };
      await new Promise<void>((resolve) => {
        clientSocket = net.connect(proxyPort, "127.0.0.1", () => clientSocket!.write(upgrade()));
        clientSocket.on("close", () => resolve());
        clientSocket.on("error", () => undefined);
      });
      await settle();
      expect(provider!.sockets.length).toBeGreaterThan(0);
      expect(provider!.sockets.every((s) => s.readyState === WebSocket.CLOSED || s.readyState === WebSocket.CLOSING)).toBe(true);
    });

    it("does not put the provider headers of one handshake into the answer of the next", async () => {
      await readHead(upgrade([], "12"));
      await settle();
      const reply = await readHead(upgrade());
      expect(reply.startsWith("http/1.1 101")).toBe(true);
      expect(reply.match(/x-conn: \d+/g)).toHaveLength(1);
      expect(reply).toContain("x-conn: 2");
    });
  });

  describe("limits and keepalive", () => {
    it("reports a usage-limit error from the provider to the pool and closes the client when Core confirms full quota", async () => {
      const checkedAt = Date.now();
      await boot({
        core: (call) => {
          if (call.url.endsWith("/check-usage")) {
            return new Response(JSON.stringify({
              code: 0,
              data: {
                failed: false,
                account: {
                  status: "exhausted",
                  exhausted_until: checkedAt + HOUR,
                  usage_updated_at: checkedAt,
                  usage: {
                    windows: [{ window_id: "5h", used_pct: 100, resets_at: checkedAt + HOUR, source: "usage_api", observed_at: checkedAt, model_scope: "gpt-5.5" }],
                  },
                },
              },
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      provider!.onCreate = (ws) => ws.send(JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 600 } }));
      const ws = await connect();
      const events: string[] = [];
      ws.on("message", (d) => events.push(d.toString()));
      const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      ws.send(FULL);
      expect(await closed).toBe(1013);
      expect(events).toHaveLength(0);
      expect(coreCalls.some((c) => c.url.endsWith("/check-usage"))).toBe(true);
    });

    it("relays usage_limit_reached to the client instead of closing with 1013 when Core does not confirm full quota", async () => {
      await boot();
      const limit = JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 600 } });
      provider!.onCreate = (ws) => ws.send(limit);
      const ws = await connect();
      const msg = nextMessage(ws);
      ws.send(FULL);
      expect((await msg).data.toString()).toBe(limit);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(coreCalls.some((c) => c.url.endsWith("/check-usage"))).toBe(true);
      ws.close();
    });

    it("preserves frame order and turn tracking when frames arrive during an async reportLimit check", async () => {
      let releaseCheck!: () => void;
      let markCheckStarted!: () => void;
      const checkStarted = new Promise<void>((resolve) => { markCheckStarted = resolve; });
      const checkGate = new Promise<void>((resolve) => { releaseCheck = resolve; });
      await boot({
        core: async (call) => {
          if (call.url.endsWith("/check-usage")) {
            markCheckStarted();
            await checkGate;
            return new Response(JSON.stringify({ code: 0, data: { failed: true } }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      const limit = JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 600 } });
      let seen = 0;
      provider!.onCreate = (upWs) => {
        seen++;
        if (seen === 1) return;
        upWs.send(limit);
        upWs.send(JSON.stringify({ type: "response.created", response: { id: "resp_up_2" } }));
        upWs.send(JSON.stringify({ type: "response.completed", response: { id: "resp_up_2", usage: { input_tokens: 1, output_tokens: 1 } } }));
      };
      const ws = await connect();
      const events: Array<{ type: string }> = [];
      const done = new Promise<void>((resolve) => {
        ws.on("message", (d) => {
          const parsed = JSON.parse(d.toString()) as { type: string };
          events.push(parsed);
          if (parsed.type === "response.completed") resolve();
        });
      });
      ws.send(FULL);
      ws.send(FULL);
      await checkStarted;
      releaseCheck();
      await done;
      expect(events.map((e) => e.type)).toEqual(["error", "response.created", "response.completed"]);
      ws.close();
    });

    it("forwards a transient rate limit unchanged and keeps the socket open", async () => {
      await boot();
      const limit = JSON.stringify({ type: "error", status: 429, error: { type: "rate_limit_exceeded", message: "slow down" } });
      provider!.onCreate = (ws) => ws.send(limit);
      const ws = await connect();
      const message = nextMessage(ws);
      ws.send(FULL);
      expect((await message).data.toString()).toBe(limit);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(coreCalls.some((c) => c.url.endsWith("/check-usage"))).toBe(false);
      ws.close();
    });

    it("ends both sockets when the client stops answering pings", async () => {
      await boot({ keepAliveMs: 60 });
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${proxyPort}/codex/${SPACE}/responses`, {
          autoPong: false, headers: { authorization: "Bearer sk-mem-user", "session-id": "sess-1" },
        });
        socket.once("open", () => resolve(socket));
        socket.once("error", reject);
      });
      const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      const providerClosed = new Promise<void>((resolve) => provider!.sockets[0]!.once("close", () => resolve()));
      await Promise.all([closed, providerClosed]);
    });

    it("stops reading the sender while the receiver holds too many unsent bytes, and resumes", () => {
      const calls: string[] = [];
      const to = { readyState: WebSocket.OPEN, bufferedAmount: 2 * 1024 * 1024, send: (_d: Buffer, _o: unknown, cb: () => void) => { to.bufferedAmount = 0; cb(); } };
      const from = { pause: () => calls.push("pause"), resume: () => calls.push("resume") };
      relay(from as unknown as WebSocket, to as unknown as WebSocket, Buffer.from("x"), false);
      expect(calls).toEqual(["resume"]);
      const slow = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (_d: Buffer, _o: unknown, _cb: () => void) => { slow.bufferedAmount = 2 * 1024 * 1024; } };
      relay(from as unknown as WebSocket, slow as unknown as WebSocket, Buffer.from("x"), false);
      expect(calls).toEqual(["resume", "pause"]);
    });

    it("does not resume the sender in relay when canResume returns false", () => {
      const calls: string[] = [];
      const to = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (_d: Buffer, _o: unknown, cb: () => void) => { cb(); } };
      const from = { pause: () => calls.push("pause"), resume: () => calls.push("resume") };
      relay(from as unknown as WebSocket, to as unknown as WebSocket, Buffer.from("x"), false, () => false);
      expect(calls).toEqual([]);
      relay(from as unknown as WebSocket, to as unknown as WebSocket, Buffer.from("x"), false, () => true);
      expect(calls).toEqual(["resume"]);
    });

    it("sends close code 1013 when upstream closes during a confirmed reportLimit check", async () => {
      const checkedAt = Date.now();
      let releaseCheck!: () => void;
      let markCheckStarted!: () => void;
      const checkStarted = new Promise<void>((resolve) => { markCheckStarted = resolve; });
      const checkGate = new Promise<void>((resolve) => { releaseCheck = resolve; });
      await boot({
        core: async (call) => {
          if (call.url.endsWith("/check-usage")) {
            markCheckStarted();
            await checkGate;
            return new Response(JSON.stringify({
              code: 0,
              data: {
                failed: false,
                account: {
                  status: "exhausted",
                  exhausted_until: checkedAt + HOUR,
                  usage_updated_at: checkedAt,
                  usage: {
                    windows: [{ window_id: "5h", used_pct: 100, resets_at: checkedAt + HOUR, source: "usage_api", observed_at: checkedAt, model_scope: "gpt-5.5" }],
                  },
                },
              },
            }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      provider!.onCreate = (upWs) => {
        upWs.send(JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 600 } }));
        upWs.close(1000, "provider closing");
      };
      const ws = await connect();
      const events: string[] = [];
      ws.on("message", (d) => events.push(d.toString()));
      const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      ws.send(FULL);
      await checkStarted;
      await new Promise((r) => setTimeout(r, 30));
      releaseCheck();
      expect(await closed).toBe(1013);
      expect(events).toHaveLength(0);
    });

    it("relays buffered usage_limit_reached before closing when upstream closes during an unconfirmed reportLimit check", async () => {
      let releaseCheck!: () => void;
      let markCheckStarted!: () => void;
      const checkStarted = new Promise<void>((resolve) => { markCheckStarted = resolve; });
      const checkGate = new Promise<void>((resolve) => { releaseCheck = resolve; });
      await boot({
        core: async (call) => {
          if (call.url.endsWith("/check-usage")) {
            markCheckStarted();
            await checkGate;
            return new Response(JSON.stringify({ code: 0, data: { failed: true } }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      const limit = JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached", resets_at: Math.floor(Date.now() / 1000) + 600 } });
      provider!.onCreate = (upWs) => {
        upWs.send(limit);
        upWs.close(1000, "provider closing");
      };
      const ws = await connect();
      const events: string[] = [];
      ws.on("message", (d) => events.push(d.toString()));
      const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      ws.send(FULL);
      await checkStarted;
      await new Promise((r) => setTimeout(r, 30));
      releaseCheck();
      expect(await closed).toBe(1000);
      expect(events).toEqual([limit]);
    });
  });
});
