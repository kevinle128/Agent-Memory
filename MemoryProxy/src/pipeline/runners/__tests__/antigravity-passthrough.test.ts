/**
 * AntiGravity request through a subscription pool, over real sockets: Cloud Code receives the
 * headers and the body bytes that agy sent, except the pool credential, host, content length and
 * the Cloud Code envelope. The "Cloud Code" is a local node:http server that records the raw request.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../server.js";
import { __primeCacheForTests, type InstanceUpstreamRow } from "../../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import { __setUpstreamTransportForTests } from "../../../subscription-pool/raw-upstream.js";
import type { PoolAccount } from "../../../subscription-pool/types.js";
import { MemoryStorage } from "../../../storage/memory-storage.js";
import { SessionWorkspaceStore, setSessionWorkspaceStore } from "../../../project-scope/session-workspace.js";
import { resetHookGateCache } from "../../../session/hook-gate-core.js";
import { resetPoolRetryForTests } from "../../../subscription-pool/retry.js";
import { installFetch, makeConfig, resetPoolState } from "../../../subscription-pool/__tests__/test-harness.js";

const SPACE = "sp-agy-raw";
const KEY = "sk-mem-secretkey123";
const SESSION = "5f1d6b7e-9c1a-4e55-8f0b-2f6d3d9a1c11";

vi.mock("../../../auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../auth.js")>()),
  verifyUserKey: async () => ({ userId: "usr-1", rejected: false }),
}));
vi.mock("../../stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => ({
    proceed: true, response: null, wentThroughStateMachine: false,
    initResult: { intercepted: false, bypassed: true, justRegistered: false, sessionInfo: null },
  }),
}));

// Formatting that JSON.stringify would change: 1.0, an escaped sequence, a raw non-ASCII character, odd white space.
const CLIENT_BODY =
  `{ "contents":[{"role":"user","parts":[{"text":"caf\\u00e9 é 中"}]}],"generationConfig":{"temperature":1.0,"thinkingConfig":{"thinkingLevel":"MEDIUM"}},\n` +
  `  "labels" : {"cascade_id":"${SESSION}"} }`;
const UA = "antigravity/cli/1.5.23 (aidev_client; os_type=darwin; arch=arm64; cl=1035033525; auth_method=consumer)";

const account: PoolAccount = {
  account_id: "a", group_id: "pool-agy", provider: "antigravity", provider_account_id: "g-a",
  project_id: "proj-a", status: "active", enabled: true, access_token: "secret-token-a",
  token_expires_at: Date.now() + 3_600_000, usage: { windows: [] }, exhausted_until: null,
};

interface Recorded { rawHeaders: string[]; body: Buffer; url: string }

function startCloudCode(requests: Recorded[]): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({ rawHeaders: req.rawHeaders, body: Buffer.concat(chunks), url: req.url ?? "" });
      const sse = `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "pong" }] } }] }, traceId: "t" })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      res.end(gzipSync(sse));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  })));
}

/** Send raw request bytes to the proxy and wait for the complete response. */
function rawRequest(port: number, bytes: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(bytes));
    let out = "";
    socket.on("data", (chunk) => { out += chunk.toString("utf8"); });
    socket.on("end", () => resolve(out));
    socket.on("error", reject);
    socket.setTimeout(10_000, () => { socket.destroy(); reject(new Error("timeout")); });
  });
}

describe("antigravity request through the pool", () => {
  let requests: Recorded[];
  let cloud: Awaited<ReturnType<typeof startCloudCode>>;
  let proxy: ServerType;
  let proxyPort: number;

  beforeEach(async () => {
    resetPoolState();
    resetPoolRetryForTests();
    resetHookGateCache();
    setSessionWorkspaceStore(new SessionWorkspaceStore(new MemoryStorage()));
    requests = [];
    cloud = await startCloudCode(requests);
    const rows: InstanceUpstreamRow[] = [
      { group_id: "d", group_type: "default", name: "default", agents: ["claude-code"], enabled: true, mode: "official", base_url: "", api_key: "", model_id: "" },
      { group_id: "pool-agy", group_type: "custom", name: "AGY pool", agents: ["antigravity"], enabled: true, mode: "subscription_pool", team_id: "team-a", base_url: `http://127.0.0.1:${cloud.port}`, api_key: "", model_id: "" },
    ];
    __primeCacheForTests(SPACE, rows);
    __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts: [account] });
    // Core calls reach the stub; the Cloud Code call must use the real transport.
    installFetch(() => new Response("unexpected", { status: 500 }));
    __setUpstreamTransportForTests(null);
    const config = makeConfig();
    config.hookGate = { enabled: false };
    proxy = serve({ fetch: createApp(config).fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((resolve) => proxy.once("listening", resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    setSessionWorkspaceStore(null);
    proxy.close();
    await cloud.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The request of agy 1.5.23 as the proxy sees it behind Tailscale; `encoding` adds a Content-Encoding header after Content-Type. */
  function agyRequest(body: Buffer, encoding?: string): Buffer {
    const head = [
      `POST /antigravity/${SPACE}/${KEY}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse HTTP/1.1`,
      "Host: proxy.example:8097",
      `User-Agent: ${UA}`,
      "X-Forwarded-For: 10.0.0.1",
      `Content-Length: ${body.length}`,
      "Tailscale-User-Login: someone@example.com",
      "Content-Type: application/json",
      ...(encoding ? [`Content-Encoding: ${encoding}`] : []),
      "X-Goog-Ext-525006001-Bin: AbCd+/==",
      "Accept-Encoding: gzip",
      "Connection: close",
      "", "",
    ].join("\r\n");
    return Buffer.concat([Buffer.from(head), body]);
  }

  const envelopeHead = Buffer.from('{"model":"gemini-3.8-flash-medium","project":"proj-a","request":');
  const envelopeTail = /^,"requestType":"agent","userAgent":"antigravity","requestId":"agent-[0-9a-f-]{36}"\}$/;

  it("sends agy's headers and body bytes unchanged inside the envelope and unwraps the gzip answer", async () => {
    const body = Buffer.from(CLIENT_BODY, "utf8");
    const reply = await rawRequest(proxyPort, agyRequest(body));

    expect(reply).toContain("200 OK");
    expect(reply).toContain('"text":"pong"');
    expect(reply).not.toContain('"response"');

    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent.url).toBe("/v1internal:streamGenerateContent?alt=sse");
    const prefix = Buffer.concat([envelopeHead, body]);
    expect(sent.body.subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(sent.body.subarray(prefix.length).toString("utf8")).toMatch(envelopeTail);
    expect(sent.rawHeaders).toEqual([
      "Host", `127.0.0.1:${cloud.port}`,
      "User-Agent", UA,
      "Content-Length", String(sent.body.length),
      "Authorization", "Bearer secret-token-a",
      "Content-Type", "application/json",
      "X-Goog-Ext-525006001-Bin", "AbCd+/==",
      "Accept-Encoding", "gzip",
    ]);
  });

  it("passes a header name the proxy has never seen with its case, value and position", async () => {
    const unseen = `X-FuTuRe-${randomUUID().slice(0, 8)}`;
    const value = randomUUID();
    const body = Buffer.from(CLIENT_BODY, "utf8");
    const raw = agyRequest(body).toString("latin1").replace("X-Goog-Ext-525006001-Bin:", `${unseen}: ${value}\r\nX-Goog-Ext-525006001-Bin:`);
    await rawRequest(proxyPort, Buffer.from(raw, "latin1"));

    expect(requests).toHaveLength(1);
    const sent = requests[0]!.rawHeaders;
    const at = sent.indexOf(unseen);
    expect(at).toBeGreaterThan(0);
    expect(sent[at + 1]).toBe(value);
    expect(sent[at - 2]).toBe("Content-Type");
    expect(sent[at + 2]).toBe("X-Goog-Ext-525006001-Bin");
  });

  it("sends a byte that is not valid UTF-8 exactly as the client wrote it", async () => {
    const [before, after] = CLIENT_BODY.split('"labels"');
    const body = Buffer.concat([Buffer.from(`${before}"bad":"a`), Buffer.from([0xff]), Buffer.from(`b","labels"${after}`)]);
    await rawRequest(proxyPort, agyRequest(body));

    expect(requests).toHaveLength(1);
    const prefix = Buffer.concat([envelopeHead, body]);
    expect(requests[0]!.body.subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(requests[0]!.body.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });

  it("gzips the envelope again for a gzip client body and keeps the content-encoding header in place", async () => {
    const body = Buffer.from(CLIENT_BODY, "utf8");
    const reply = await rawRequest(proxyPort, agyRequest(gzipSync(body), "gzip"));

    expect(reply).toContain("200 OK");
    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    const plain = gunzipSync(sent.body);
    const prefix = Buffer.concat([envelopeHead, body]);
    expect(plain.subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(plain.subarray(prefix.length).toString("utf8")).toMatch(envelopeTail);
    expect(sent.rawHeaders).toEqual([
      "Host", `127.0.0.1:${cloud.port}`,
      "User-Agent", UA,
      "Content-Length", String(sent.body.length),
      "Authorization", "Bearer secret-token-a",
      "Content-Type", "application/json",
      "Content-Encoding", "gzip",
      "X-Goog-Ext-525006001-Bin", "AbCd+/==",
      "Accept-Encoding", "gzip",
    ]);
  });

  it("keeps an x-gzip content-encoding with its value and gzips the envelope again", async () => {
    const body = Buffer.from(CLIENT_BODY, "utf8");
    const reply = await rawRequest(proxyPort, agyRequest(gzipSync(body), "x-gzip"));

    expect(reply).toContain("200 OK");
    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent.rawHeaders).toContain("x-gzip");
    expect(sent.rawHeaders[sent.rawHeaders.indexOf("Content-Encoding") + 1]).toBe("x-gzip");
    const prefix = Buffer.concat([envelopeHead, body]);
    expect(gunzipSync(sent.body).subarray(0, prefix.length).equals(prefix)).toBe(true);
  });

  it("answers 415 for a body coding it cannot reproduce and forwards nothing", async () => {
    const reply = await rawRequest(proxyPort, agyRequest(Buffer.from(CLIENT_BODY, "utf8"), "br"));

    expect(reply).toContain("415");
    expect(requests).toHaveLength(0);
  });

  it("gzips the body and keeps content-encoding when a Connection token names it", async () => {
    const body = Buffer.from(CLIENT_BODY, "utf8");
    const raw = agyRequest(gzipSync(body), "gzip").toString("latin1").replace("Connection: close", "Connection: close, Content-Encoding");
    await rawRequest(proxyPort, Buffer.from(raw, "latin1"));

    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent.rawHeaders[sent.rawHeaders.indexOf("Content-Encoding") + 1]).toBe("gzip");
    const prefix = Buffer.concat([envelopeHead, body]);
    expect(gunzipSync(sent.body).subarray(0, prefix.length).equals(prefix)).toBe(true);
  });
});
