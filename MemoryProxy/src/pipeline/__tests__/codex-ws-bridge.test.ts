/**
 * Codex over WebSocket: a `ws` client that acts like Codex 0.172.0 talks to the bridge, with an
 * in-memory upstream. The message shapes follow what Codex 0.172.0 sent to a local stub: a
 * prewarm (`generate: false`, empty input), the first real request (the whole context plus the
 * prewarm's `previous_response_id`), and a later request with only the new items.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { runCodexPipeline } from "../runners/codex.js";
import { attachCodexWebSocket, eventsToResponse, type CodexWsUpstreamSession } from "../codex-ws-bridge.js";
import { createApp } from "../../server.js";
import { MemoryStorage } from "../../storage/memory-storage.js";
import { SessionWorkspaceStore, setSessionWorkspaceStore } from "../../project-scope/session-workspace.js";
import { CORE_URL, installFetch, makeConfig, resetPoolState } from "../../subscription-pool/__tests__/test-harness.js";

const SESSION = "01a16c99-623a-7cc3-b2c4-91528f4f0665";
const BLOCK = "MEMORY-BLOCK-FOR-WS";

vi.mock("../stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => ({
    proceed: true, response: null, wentThroughStateMachine: false,
    initResult: {
      intercepted: false, bypassed: false, justRegistered: false,
      sessionInfo: { team_id: "t1", user_id: "u1", agent_id: "a1", session_id: "01a16c99-623a-7cc3-b2c4-91528f4f0665" },
    },
  }),
}));
vi.mock("../../auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auth.js")>()),
  verifyUserKey: async (key: string) => (key === "good-key"
    ? { userId: "usr-1", rejected: false }
    : { userId: "", rejected: true, rejectReason: "bad key" }),
}));
// The injection pipeline appends its text to the first message of the synthetic body.
const injectionRuns = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../injection/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../injection/index.js")>()),
  getInjectionPipeline: () => ({
    process: async (body: { messages: Array<{ content: string }> }) => ({
      ...(injectionRuns.count += 1, body),
      messages: [{ ...body.messages[0], content: `${body.messages[0]!.content}MEMORY-BLOCK-FOR-WS` }, ...body.messages.slice(1)],
    }),
  }),
}));

// ── The message shapes ────────────────────────────────────────────────────────

const dev = (text: string) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
const userMsg = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const context = [
  { type: "additional_tools", role: "developer", tools: [] },
  dev("base instructions"),
  dev("<skills_instructions>x</skills_instructions>"),
  userMsg("# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>\nx\n</INSTRUCTIONS>"),
];
const base = { model: "gpt-5-codex", stream: true, tool_choice: "auto", parallel_tool_calls: true, store: false, include: [] };
const raw = (message: Record<string, unknown>) => JSON.stringify({ type: "response.create", ...message });
const prewarm = raw({ ...base, input: [], generate: false, client_metadata: { x: "1" } });
const fullAfterPrewarm = raw({ ...base, previous_response_id: "resp_warm", input: [...context, userMsg("hello")] });
const incremental = raw({ ...base, previous_response_id: "resp_1", input: [{ type: "custom_tool_call_output", call_id: "c1", output: "ok" }] });
const fullWithoutPrevious = raw({ ...base, input: [...context, userMsg("hello")] });

const completed = (id: string) => JSON.stringify({ type: "response.completed", response: { id, usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } });
const okEvents = (id: string) => [
  JSON.stringify({ type: "response.created", response: { id } }),
  JSON.stringify({ type: "response.output_text.delta", delta: "héllo  \"quoted\"" }),
  completed(id),
];

// ── Harness ───────────────────────────────────────────────────────────────────

interface Fake {
  session: CodexWsUpstreamSession;
  requests: string[];
  forwarded: string[];
  closed: () => boolean;
  script: (text: string) => string[];
}

function makeFake(): Fake {
  let closed = false;
  const fake: Fake = {
    requests: [], forwarded: [], closed: () => closed, script: () => okEvents("resp_1"),
    session: {
      handshakeHeaders: { "x-codex-turn-state": "turn-state-1", "openai-model": "gpt-upstream" },
      async request(text) {
        fake.requests.push(text);
        const events = fake.script(text);
        return (async function* () { for (const e of events) yield e; })();
      },
      forward(text) { fake.forwarded.push(text); },
      close() { closed = true; },
    },
  };
  return fake;
}

let server: Server;
let bridge: { close(): void };
let port = 0;
let fake: Fake;

async function start(opts: { l0?: boolean } = {}): Promise<void> {
  const config = makeConfig();
  config.sessionInit = { ...(config.sessionInit ?? {}), enabled: true } as typeof config.sessionInit;
  config.injection = { ...(config.injection ?? {}), enabled: true, injectors: ["skill"] } as typeof config.injection;
  config.tdai = {
    ...config.tdai, enabled: true, endpoint: CORE_URL,
    memory: { ...config.tdai.memory, enabled: true, writeL0: opts.l0 ?? false, recallL1: false, injectL2L3: false },
  };
  const app = new Hono();
  app.post("/codex/:spaceId/responses", (c) => runCodexPipeline(c, config));
  app.post("/codex/:spaceId/v1/responses", (c) => runCodexPipeline(c, config));
  fake = makeFake();
  server = createServer();
  bridge = attachCodexWebSocket(server, app, config, async () => fake.session);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}

interface Client { ws: WebSocket; messages: string[]; upgrade: Record<string, string> }

async function connect(headers: Record<string, string> = {}, path = "/codex/default/responses"): Promise<Client> {
  const client: Client = { ws: null as unknown as WebSocket, messages: [], upgrade: {} };
  client.ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    perMessageDeflate: true,
    headers: { authorization: "Bearer good-key", "session-id": SESSION, originator: "codex_exec", ...headers },
  });
  client.ws.on("upgrade", (res) => { for (const [k, v] of Object.entries(res.headers)) client.upgrade[k] = String(v); });
  client.ws.on("message", (data) => client.messages.push(data.toString()));
  await new Promise<void>((resolve, reject) => { client.ws.once("open", () => resolve()); client.ws.once("error", reject); });
  return client;
}

async function request(client: Client, text: string, expected: number): Promise<string[]> {
  const before = client.messages.length;
  client.ws.send(text);
  await vi.waitFor(() => expect(client.messages.length - before).toBeGreaterThanOrEqual(expected), { timeout: 5000 });
  return client.messages.slice(before);
}

beforeEach(() => {
  injectionRuns.count = 0;
  resetPoolState();
  const store = new SessionWorkspaceStore(new MemoryStorage());
  setSessionWorkspaceStore(store);
  for (const method of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(async () => {
  setSessionWorkspaceStore(null);
  bridge?.close();
  const running = server;
  server = undefined as unknown as Server;
  bridge = undefined as unknown as { close(): void };
  if (running) await new Promise<void>((resolve) => { running.close(() => resolve()); running.closeAllConnections(); });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const itemsOf = (text: string) => (JSON.parse(text) as { input: Array<Record<string, unknown>> }).input;

describe("Codex WebSocket bridge", () => {
  it("answers a plain GET on the responses path with 426 when no listener took the upgrade", async () => {
    const res = await createApp(makeConfig()).request("/codex/default/responses", { method: "GET" });
    expect(res.status).toBe(426);
    expect((await createApp(makeConfig()).request("/codex/default/v1/responses", { method: "GET" })).status).toBe(426);
  });

  it("is off by default", () => {
    expect(makeConfig().codexWebsocket.enabled).toBe(false);
  });

  it("refuses the handshake of an unknown user key with 401", async () => {
    await start();
    await expect(connect({ authorization: "Bearer wrong-key" })).rejects.toThrow(/401/);
  });

  it("accepts a valid key and gives the client the upstream handshake headers", async () => {
    await start();
    const client = await connect();
    expect(client.upgrade["x-codex-turn-state"]).toBe("turn-state-1");
    expect(client.upgrade["openai-model"]).toBe("gpt-upstream");
    client.ws.close();
  });

  it("refuses an upgrade on another path", async () => {
    await start();
    await expect(connect({}, "/other/path")).rejects.toThrow(/404/);
  });

  it("adds the block to the first request after a prewarm and keeps every other byte", async () => {
    await start();
    const client = await connect();
    await request(client, prewarm, 3);
    const out = await request(client, fullAfterPrewarm, 3);
    expect(out).toEqual(okEvents("resp_1"));
    const sent = fake.requests[1]!;
    const items = itemsOf(sent);
    expect(items).toHaveLength(context.length + 2);
    expect(items[context.length]).toMatchObject({ type: "message", role: "developer" });
    expect(JSON.stringify(items[context.length])).toContain(BLOCK);
    // Everything else is the text the client sent: take the added item out and compare.
    const added = JSON.stringify(items[context.length]);
    expect(sent.replace(`${added},`, "")).toBe(fullAfterPrewarm);
    client.ws.close();
  });

  it("adds the block to a full request that names no previous response", async () => {
    await start();
    const client = await connect();
    await request(client, fullWithoutPrevious, 3);
    const items = itemsOf(fake.requests[0]!);
    expect(JSON.stringify(items[context.length])).toContain(BLOCK);
    client.ws.close();
  });

  it("passes a request that has a previous response and only new items unchanged", async () => {
    await start();
    const client = await connect();
    await request(client, fullAfterPrewarm, 3);
    await request(client, incremental, 3);
    expect(fake.requests[1]).toBe(incremental);
    client.ws.close();
  });

  it("does not take a hook developer message at the start of the new items for context", async () => {
    await start();
    const client = await connect();
    const hooked = raw({ ...base, previous_response_id: "resp_1", input: [dev("hook"), userMsg("next question")] });
    await request(client, hooked, 3);
    expect(fake.requests[0]).toBe(hooked);
    client.ws.close();
  });

  it("sends a prewarm upstream as it is and answers with the upstream events", async () => {
    await start();
    const client = await connect();
    fake.script = () => [JSON.stringify({ type: "response.created", response: { id: "resp_warm" } }), completed("resp_warm")];
    const out = await request(client, prewarm, 2);
    expect(fake.requests).toEqual([prewarm]);
    // A prewarm carries no turn: it does not go through session init or the injection stage.
    expect(injectionRuns.count).toBe(0);
    expect(out).toEqual([JSON.stringify({ type: "response.created", response: { id: "resp_warm" } }), completed("resp_warm")]);
    client.ws.close();
  });

  it("returns the text of each upstream event byte for byte", async () => {
    await start();
    const client = await connect();
    // Spacing and escapes that JSON.stringify would not give back.
    const odd = [
      '{ "type":"response.created", "response":{"id":"resp_1"} }',
      '{"type":"response.output_text.delta","delta":"\\u00e9 \\ud83d\\ude00  x","n":1.0}',
      '{"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":1,"output_tokens":1}}}',
    ];
    fake.script = () => odd;
    expect(await request(client, fullWithoutPrevious, 3)).toEqual(odd);
    client.ws.close();
  });

  it("turns an upstream error event into the same error event for the client", async () => {
    await start();
    const client = await connect();
    const error = { type: "usage_limit_reached", message: "limit", resets_at: 1 };
    fake.script = () => [JSON.stringify({ type: "error", status: 429, error })];
    const [event] = await request(client, fullWithoutPrevious, 1);
    expect(JSON.parse(event!)).toEqual({ type: "error", status: 429, error });
    client.ws.close();
  });

  it("passes a response.interrupt and other messages straight to the upstream", async () => {
    await start();
    const client = await connect();
    const interrupt = JSON.stringify({ type: "response.interrupt", response_id: "resp_1", mode: "discard_partial_items" });
    client.ws.send(interrupt);
    await vi.waitFor(() => expect(fake.forwarded).toEqual([interrupt]));
    expect(fake.requests).toEqual([]);
    client.ws.close();
  });

  it("closes the upstream when the client closes", async () => {
    await start();
    const client = await connect();
    client.ws.close();
    await vi.waitFor(() => expect(fake.closed()).toBe(true));
  });

  it("writes the L0 turn of a WebSocket request through the same tap as HTTP", async () => {
    await start({ l0: true });
    const calls = installFetch(() => new Response("unused"));
    const client = await connect();
    await request(client, fullWithoutPrevious, 3);
    await vi.waitFor(() => expect(calls.coreCalls.some((c) => c.url.endsWith("/v3/conversation/add"))).toBe(true), { timeout: 5000 });
    client.ws.close();
  });
});

describe("eventsToResponse", () => {
  it("makes an error status of the first event the status of the response", async () => {
    const res = await eventsToResponse((async function* () {
      yield JSON.stringify({ type: "error", status: 401, error: { type: "invalid_token" } });
    })());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { type: "invalid_token" } });
  });

  it("keeps an event whose text has a line break as one data field", async () => {
    const text = '{"type":"x",\n"a":1}';
    const res = await eventsToResponse((async function* () { yield text; })());
    expect(await res.text()).toBe('event: x\ndata: {"type":"x",\ndata: "a":1}\n\n');
  });
});
