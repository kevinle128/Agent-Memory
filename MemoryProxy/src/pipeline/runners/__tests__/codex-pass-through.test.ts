/**
 * Codex request through a subscription pool, over real sockets: what the provider receives is what
 * the client sent, except the pool credentials and the one added developer message. The "provider"
 * is a TCP server that records the exact bytes of the request.
 */
import { randomUUID } from "node:crypto";
import net from "node:net";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __primeCacheForTests, type InstanceUpstreamRow } from "../../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import { __setUpstreamTransportForTests } from "../../../subscription-pool/raw-upstream.js";
import type { PoolAccount } from "../../../subscription-pool/types.js";
import { resetFrozenInjectionsForTests } from "../../../common/codex-injection.js";
import { MemoryStorage } from "../../../storage/memory-storage.js";
import { SessionWorkspaceStore, setSessionWorkspaceStore } from "../../../project-scope/session-workspace.js";
import { resetHookGateCache } from "../../../session/hook-gate-core.js";
import { CODEX_GATE_CALL_PREFIX } from "../../../session/codex/hook-gate.js";
import { resolveCodexInjectionText, type CodexInjectionTextArgs } from "../codex.js";
import { installFetch, makeApp, makeConfig, resetPoolState } from "../../../subscription-pool/__tests__/test-harness.js";

const SPACE = "sp-raw";
const NOW = Date.now();
const HOUR = 3_600_000;

const injection = vi.hoisted(() => ({ text: "", failedHooks: 0 }));
const session = vi.hoisted(() => ({ justRegistered: false, agentId: "ag1" }));

vi.mock("../../stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => ({
    proceed: true, response: null, wentThroughStateMachine: false,
    initResult: {
      intercepted: false, bypassed: false, justRegistered: session.justRegistered,
      sessionInfo: { session_id: "s", team_id: "team-a", agent_id: session.agentId, user_id: "u" },
    },
  }),
}));
vi.mock("../../../injection/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../injection/index.js")>()),
  getInjectionPipeline: () => ({
    process: async (body: { messages: Array<{ content: string }> }, metadata: { custom?: { hookReport?: { failed: number } } }) => {
      if (metadata.custom?.hookReport) metadata.custom.hookReport.failed = injection.failedHooks;
      return {
      ...body,
      messages: [{ role: "system", content: injection.text }, ...body.messages.slice(1)],
      };
    },
  }),
}));
vi.mock("../../stages/prewarm-injection.js", () => ({ stagePrewarmInjection: async () => undefined }));
vi.mock("../../stages/asset-capabilities.js", () => ({ stageAssetCapabilities: async () => undefined }));

const SSE_DONE = `data: ${JSON.stringify({ type: "response.completed", response: { id: "r", usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`;

interface Recorded { head: string; body: string }

/** Replaces the default answer of the provider (raw bytes after the status line) for one test. */
const providerReply = { raw: null as Buffer | null };

/** Provider stand-in: records the raw request bytes and answers with a finished SSE stream. */
function startProvider(): Promise<{ port: number; requests: Recorded[]; close: () => Promise<void> }> {
  const requests: Recorded[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buf.subarray(0, end).toString("latin1");
      const length = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? "0");
      if (buf.length < end + 4 + length) return;
      requests.push({ head, body: buf.subarray(end + 4, end + 4 + length).toString("utf8") });
      buf = Buffer.alloc(0);
      if (providerReply.raw) { socket.write(providerReply.raw); return; }
      socket.write(`HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: ${Buffer.byteLength(SSE_DONE)}\r\n\r\n${SSE_DONE}`);
    });
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    port: (server.address() as net.AddressInfo).port,
    requests,
    close: () => new Promise<void>((done) => { sockets.forEach((s) => s.destroy()); server.close(() => done()); }),
  })));
}

/** Send raw request bytes to the proxy and wait for the complete response. */
function rawRequest(port: number, bytes: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(bytes));
    let out = "";
    socket.on("data", (chunk) => { out += chunk.toString("latin1"); });
    socket.on("end", () => resolve(out));
    socket.on("error", reject);
    socket.setTimeout(10_000, () => { socket.destroy(); reject(new Error("timeout")); });
  });
}

const CONTEXT = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/x</cwd>\n</environment_context>" }] };
// A client body with formatting that JSON.stringify would change: 1.0, 1e3, é, \/, odd white space and a nested "input" key.
const CLIENT_BODY = `{ "model":"gpt-5.5","stream":true,"store":false,"temperature":1.0,"n":1e3,
  "metadata":{"input":[1,2]},"instructions":"caf\\u00e9 a\\/b",
  "input" : [ {"type":"additional_tools","tools":[]} , {"type":"message","role":"developer","content":[{"type":"input_text","text":"base"}]},
  ${JSON.stringify(CONTEXT)},   {"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]} ] }`;

function clientRequest(body: string, extraHeaders: string[] = []): string {
  return [
    "POST /codex/sp-raw/v1/responses HTTP/1.1",
    "Host: proxy.example:8097",
    "Authorization: Bearer sk-mem-user",
    "Content-Type: application/json",
    "session-id: sess-1",
    "originator: codex_cli_rs",
    "X-Weird-Case: Keep-Me",
    "tailscale-user-login: someone@example.com",
    "Tailscale-User-Name: Someone",
    "tailscale-headers-info: https://tailscale.com/s/serve-headers",
    "x-forwarded-for: 10.0.0.1",
    "x-memory-mode: on",
    "accept: text/event-stream",
    ...extraHeaders,
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
}

const item = (text: string): string => `{"type":"message","role":"user","content":[{"type":"input_text","text":"${text}"}]}`;

const account: PoolAccount = {
  account_id: "a", group_id: "pool-codex", provider: "codex", provider_account_id: "chatgpt-a",
  status: "active", enabled: true, access_token: "secret-token-a", token_expires_at: NOW + 5 * HOUR,
  usage: { windows: [] }, exhausted_until: null,
};

describe("codex request through the pool", () => {
  let provider: Awaited<ReturnType<typeof startProvider>>;
  let proxy: ServerType;
  let proxyPort: number;

  beforeEach(async () => {
    resetPoolState();
    providerReply.raw = null;
    injection.text = "";
    injection.failedHooks = 0;
    session.justRegistered = false;
    session.agentId = "ag1";
    resetFrozenInjectionsForTests();
    resetHookGateCache();
    provider = await startProvider();
    const rows: InstanceUpstreamRow[] = [
      { group_id: "d", group_type: "default", name: "default", agents: ["claude-code"], enabled: true, mode: "official", base_url: "", api_key: "", model_id: "" },
      { group_id: "pool-codex", group_type: "custom", name: "Codex pool", agents: ["codex"], enabled: true, mode: "subscription_pool", team_id: "team-a", base_url: `http://127.0.0.1:${provider.port}/backend`, api_key: "", model_id: "" },
    ];
    __primeCacheForTests(SPACE, rows);
    __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts: [account] });
    // Core calls reach the stub; the provider call must use the real transport.
    installFetch(() => new Response("unexpected", { status: 500 }));
    __setUpstreamTransportForTests(null);
    const config = makeConfig();
    config.sessionInit = { ...(config.sessionInit ?? {}), enabled: true } as typeof config.sessionInit;
    config.injection = { ...config.injection, enabled: true, injectors: ["tdai-memory"] };
    config.hookGate = { enabled: true };
    const app = makeApp(config);
    proxy = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((resolve) => proxy.once("listening", resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    setSessionWorkspaceStore(null);
    proxy.close();
    await provider.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the header list in the client's order and case, replacing only the credentials", async () => {
    const reply = await rawRequest(proxyPort, clientRequest(CLIENT_BODY));
    expect(reply).toContain("200 OK");
    expect(provider.requests).toHaveLength(1);
    const lines = provider.requests[0]!.head.split("\r\n");
    expect(lines[0]).toBe("POST /backend/responses HTTP/1.1");
    expect(lines.slice(1)).toEqual([
      `Host: 127.0.0.1:${provider.port}`,
      "Authorization: Bearer secret-token-a",
      "chatgpt-account-id: chatgpt-a",
      "Content-Type: application/json",
      "session-id: sess-1",
      "originator: codex_cli_rs",
      "X-Weird-Case: Keep-Me",
      "accept: text/event-stream",
      `Content-Length: ${Buffer.byteLength(CLIENT_BODY)}`,
    ]);
  });

  it("drops the front-door headers, the forwarding headers and the proxy's own headers", async () => {
    await rawRequest(proxyPort, clientRequest(CLIENT_BODY, ["x-tdai-user-key: sk-mem-user"]));
    const head = provider.requests[0]!.head.toLowerCase();
    for (const name of ["tailscale-user-login", "tailscale-user-name", "tailscale-headers-info", "x-forwarded-for", "x-memory-mode", "x-tdai-user-key", "sk-mem-user"]) {
      expect(head).not.toContain(name);
    }
  });

  it("passes a header name the proxy has never seen with its case, value and position, and still drops the blocklist", async () => {
    const unseen = `X-FuTuRe-${randomUUID().slice(0, 8)}`;
    const value = randomUUID();
    const request = clientRequest(CLIENT_BODY, ["X-TDAI-Future-Key: internal", "X-Forwarded-For: 10.9.9.9"])
      .replace("originator: codex_cli_rs\r\n", `originator: codex_cli_rs\r\n${unseen}: ${value}\r\n`);
    await rawRequest(proxyPort, request);
    const lines = provider.requests[0]!.head.split("\r\n");
    const at = lines.indexOf(`${unseen}: ${value}`);
    expect(at).toBeGreaterThan(0);
    expect(lines[at - 1]).toBe("originator: codex_cli_rs");
    expect(lines[at + 1]).toBe("X-Weird-Case: Keep-Me");
    const head = provider.requests[0]!.head.toLowerCase();
    for (const name of ["x-tdai-future-key", "x-forwarded-for", "10.9.9.9", "internal"]) expect(head).not.toContain(name);
  });

  it("forwards the body bytes of the client when nothing is injected", async () => {
    await rawRequest(proxyPort, clientRequest(CLIENT_BODY));
    expect(provider.requests[0]!.body).toBe(CLIENT_BODY);
  });

  it("adds one developer message after the contextual user message and leaves every other byte", async () => {
    injection.text = "MEMORY BLOCK";
    await rawRequest(proxyPort, clientRequest(CLIENT_BODY));
    const sent = provider.requests[0]!.body;
    const added = JSON.parse(sent).input[3];
    expect(added).toMatchObject({ type: "message", role: "developer" });
    expect(added.id).toMatch(/^msg_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(added.content[0].text).toBe("<tdai_injections>\nMEMORY BLOCK\n</tdai_injections>");
    expect(sent.replace(`,${JSON.stringify(added)}`, "")).toBe(CLIENT_BODY);
  });

  it("gives the added message the same id on every full request of a session", async () => {
    injection.text = "MEMORY BLOCK";
    const second = CLIENT_BODY.replace('"text":"hi"', '"text":"another question"');
    await rawRequest(proxyPort, clientRequest(CLIENT_BODY));
    await rawRequest(proxyPort, clientRequest(second));
    const [a, b] = provider.requests.map((r) => JSON.parse(r.body).input[3]);
    expect(a).toEqual(b);
  });

  it("gives the client a consistent coding header and body when the provider uses a coding that cannot be decoded", async () => {
    const payload = Buffer.from([1, 2, 3, 250, 251]);
    providerReply.raw = Buffer.concat([
      Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-encoding: rot13\r\ncontent-length: ${payload.length}\r\n\r\n`),
      payload,
    ]);
    const reply = await rawRequest(proxyPort, clientRequest(CLIENT_BODY));
    expect(reply.toLowerCase()).toContain("content-encoding: rot13");
    expect(reply.includes(payload.toString("latin1"))).toBe(true);
  });


  it("adds nothing when the request has no contextual user message", async () => {
    injection.text = "MEMORY BLOCK";
    const noContext = '{"model":"gpt-5.5","store":false,"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}]}';
    await rawRequest(proxyPort, clientRequest(noContext));
    expect(provider.requests[0]!.body).toBe(noContext);
  });

  it("does not add a store field or change the model", async () => {
    const noStore = '{"model":"gpt-5.5-codex-weird","stream":true,"input":[]}';
    await rawRequest(proxyPort, clientRequest(noStore));
    expect(provider.requests[0]!.body).toBe(noStore);
  });


  it("removes the synthetic hook gate items from the raw body and leaves every other byte", async () => {
    const store = new SessionWorkspaceStore(new MemoryStorage());
    setSessionWorkspaceStore(store);
    await store.put({ spaceId: SPACE, userId: "usr-pool", agentSource: "codex", sessionId: "sess-1" }, {
      sessionId: "sess-1", deviceId: "d1", client: "codex", cwd: "/w", gitToplevel: null, gitRemote: null,
      projectKey: null, projectHash: null, projectLabel: null, hookEvent: "Install", hookVersion: "1",
      reportedAt: "2026-10-24T00:00:00.000Z",
    });
    const call = `{"type":"function_call","id":"fc_x","name":"exec_command","arguments":"{}","call_id":"${CODEX_GATE_CALL_PREFIX}1"}`;
    const result = `{"type":"function_call_output","id":"fco_x","call_id":"${CODEX_GATE_CALL_PREFIX}1","output":"ok"}`;
    const prompt = item("fix the login bug");
    const withGate = `{ "model":"gpt-5.5","stream":true,"tools":[{"type":"function","name":"exec_command"}],"input" : [ ${prompt} , ${call},${result} ] , "z":1.0 }`;
    await rawRequest(proxyPort, clientRequest(withGate, ["originator: codex-tui", 'x-codex-turn-metadata: {"thread_source":"user"}']));
    expect(provider.requests).toHaveLength(1);
    const sent = provider.requests[0]!.body;
    expect(JSON.parse(sent).input).toHaveLength(1);
    expect(sent).toBe(`{ "model":"gpt-5.5","stream":true,"tools":[{"type":"function","name":"exec_command"}],"input" : [${prompt}] , "z":1.0 }`);
  });

  describe("prompt cache", () => {
    const head = '{"model":"gpt-5.5","stream":true,"store":false,"prompt_cache_key":"sess-1","input":[';
    const turn1 = `${head}${JSON.stringify(CONTEXT)},${item("first")}]}`;
    const turn2 = `${head}${JSON.stringify(CONTEXT)},${item("first")},${item("answer")},${item("second")}]}`;
    const commonPrefix = (a: string, b: string): number => {
      let n = 0;
      while (n < a.length && n < b.length && a[n] === b[n]) n++;
      return n;
    };

    it("keeps the outbound bytes of the first request as the prefix of the second request", async () => {
      injection.text = "MEMORY BLOCK";
      await rawRequest(proxyPort, clientRequest(turn1));
      await rawRequest(proxyPort, clientRequest(turn2));
      const [out1, out2] = provider.requests.map((r) => r.body);
      const added = JSON.stringify(JSON.parse(out1!).input[1]);
      // Both client bodies share this prefix; the added message sits inside it.
      const shared = commonPrefix(turn1, turn2);
      const sharedOut = shared + added.length + 1;
      expect(out1!.slice(0, sharedOut)).toBe(out2!.slice(0, sharedOut));
      expect(out2!.slice(0, sharedOut)).toContain(added);
      // The fields that decide the provider cache are the client's, untouched.
      expect(out2).toContain('"prompt_cache_key":"sess-1"');
      expect(out2).toContain('"store":false');
    });

    it("keeps the added message when an injector would produce different text on a later turn", async () => {
      injection.text = "MEMORY BLOCK at 10:00";
      await rawRequest(proxyPort, clientRequest(turn1));
      injection.text = "MEMORY BLOCK at 10:05";
      await rawRequest(proxyPort, clientRequest(turn2));
      const [a, b] = provider.requests.map((r) => JSON.parse(r.body).input[1]);
      expect(b).toEqual(a);
      expect(JSON.stringify(b)).toContain("10:00");
    });

    it("starts the session over when it is registered again (reset, or a new agent/team/task choice)", async () => {
      injection.text = "BLOCK for agent one";
      await rawRequest(proxyPort, clientRequest(turn1));
      injection.text = "BLOCK for agent two";
      session.justRegistered = true;
      await rawRequest(proxyPort, clientRequest(turn2));
      expect(JSON.stringify(JSON.parse(provider.requests[1]!.body).input[1])).toContain("agent two");
    });

    it("keeps a separate text for each agent of the session", async () => {
      injection.text = "BLOCK for agent one";
      await rawRequest(proxyPort, clientRequest(turn1));
      session.agentId = "ag2";
      injection.text = "BLOCK for agent two";
      await rawRequest(proxyPort, clientRequest(turn2));
      expect(JSON.stringify(JSON.parse(provider.requests[1]!.body).input[1])).toContain("agent two");
    });

    it("does not keep the text of a request in which an injector failed", async () => {
      injection.text = "PARTIAL";
      injection.failedHooks = 1;
      await rawRequest(proxyPort, clientRequest(turn1));
      injection.text = "COMPLETE";
      injection.failedHooks = 0;
      await rawRequest(proxyPort, clientRequest(turn2));
      injection.text = "LATER";
      await rawRequest(proxyPort, clientRequest(turn2));
      const texts = provider.requests.map((r) => JSON.stringify(JSON.parse(r.body).input[1]));
      expect(texts[0]).toContain("PARTIAL");
      expect(texts[1]).toContain("COMPLETE");
      expect(texts[2]).toContain("COMPLETE");
    });

    it("keeps nothing for a request without a real session id", async () => {
      const args = (freezeSessionId: string | null): CodexInjectionTextArgs => ({
        config: makeConfig(), sessionInfo: { team_id: "t", agent_id: "a" }, agentDetail: null, taskDetail: null, traceId: "t", keyId: "k",
        modelId: "m", isStream: true, agentSource: "codex", userId: "u", spaceId: "s", sessionKey: "k:trace", turnSeq: 0,
        requestPath: "/codex/s/responses", callerUserKey: null, freezeSessionId,
      });
      injection.text = "FIRST";
      expect(await resolveCodexInjectionText(args(null))).toContain("FIRST");
      injection.text = "SECOND";
      expect(await resolveCodexInjectionText(args(null))).toContain("SECOND");
      // With a session id the first text is kept.
      injection.text = "KEPT";
      await resolveCodexInjectionText(args("sess-x"));
      injection.text = "IGNORED";
      expect(await resolveCodexInjectionText(args("sess-x"))).toContain("KEPT");
    });


    it("keeps nothing for a session whose first injection was empty, so memory can start on a later turn", async () => {
      injection.text = "";
      await rawRequest(proxyPort, clientRequest(turn1));
      injection.text = "MEMORY BLOCK";
      await rawRequest(proxyPort, clientRequest(turn2));
      expect(JSON.parse(provider.requests[0]!.body).input).toHaveLength(2);
      expect(JSON.parse(provider.requests[1]!.body).input[1]).toMatchObject({ role: "developer" });
    });
  });
});
