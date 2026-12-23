/**
 * Codex over WebSocket for a session that is not initialised yet: the stages of the runner answer on
 * the socket as frames, and the provider socket opens only for the first turn that goes to the provider.
 */
import http from "node:http";
import net from "node:net";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFrozenInjectionsForTests } from "../../../common/codex-injection.js";
import { __primeCacheForTests, type InstanceUpstreamRow } from "../../../instance-upstream-cache.js";
import { poolServiceFor } from "../../../guard-adapter.js";
import { MemoryStorage } from "../../../storage/memory-storage.js";
import { getProxyStorage } from "../../../storage/factory.js";
import { SessionWorkspaceStore, setSessionWorkspaceStore } from "../../../project-scope/session-workspace.js";
import { resetHookGateCache } from "../../../session/hook-gate-core.js";
import { handleSessionInit } from "../../../session/index.js";
import { getSessionStore } from "../../../session/store.js";
import { DEFAULT_CONFIG } from "../../../config.js";
import { buildFormResponse } from "../../../session/codex/form.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import { bindSession, getBinding, sessionBindingKey } from "../../../subscription-pool/binding-store.js";
import { poolSessionKey } from "../../../subscription-pool/pool-request.js";
import { clearTeamCaches } from "../../../subscription-pool/pool-team.js";
import { __setUpstreamTransportForTests } from "../../../subscription-pool/raw-upstream.js";
import type { PoolAccount } from "../../../subscription-pool/types.js";
import { installFetch, makeApp, makeConfig, resetPoolState, setPoolTestTeams, useRealSessionTeams } from "../../../subscription-pool/__tests__/test-harness.js";
import { attachCodexWebSocket } from "../codex-websocket.js";
import { DEFAULT_VIEW_LIMITS } from "../codex-ws-view.js";

const SPACE = "sp-init";
const SESSION = "sess-new";
const NOW = Date.now();
const HOUR = 3_600_000;
const state = vi.hoisted(() => ({
  init: "form" as "form" | "ready", injection: "MEMORY BLOCK",
  archived: [] as unknown[][], turnSeqs: [] as number[], usageLogs: [] as Array<{ subscriptionAccountId?: string }>,
}));

vi.mock("../../stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => {
    const { buildFormResponse: form } = await import("../../../session/codex/form.js");
    if (state.init === "form") {
      return {
        proceed: false, wentThroughStateMachine: true, initResult: null,
        response: form({ teams: [{ team_id: "team-a", team_name: "Team A", agents: [], tasks: [] }], stage: "team", stream: true, modelId: "gpt-5.5" } as never),
      };
    }
    return {
      proceed: true, response: null, wentThroughStateMachine: false,
      initResult: {
        intercepted: false, bypassed: false, justRegistered: true,
        sessionInfo: { session_id: "sess-new", team_id: "team-a", agent_id: "ag1", user_id: "usr-pool" },
      },
    };
  },
}));
vi.mock("../../../injection/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../injection/index.js")>()),
  getInjectionPipeline: () => ({
    process: async (body: { messages: Array<{ content: string }> }) => ({
      ...body,
      messages: [{ role: "system", content: state.injection }, ...body.messages.slice(1)],
    }),
  }),
}));
vi.mock("../../../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../logger.js")>()),
  writeLog: (_config: unknown, entry: { event?: string; subscriptionAccountId?: string }) => {
    if (entry.event === "usage") state.usageLogs.push(entry);
  },
}));
vi.mock("../../stages/archive.js", () => ({
  stageArchive: async (input: { inputMessages: unknown[] }) => { state.archived.push(input.inputMessages); },
}));
vi.mock("../../../request-prepare-adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../request-prepare-adapter.js")>()),
  notifyUpstreamResponse: async (_config: unknown, args: { turnSeq: number }) => { state.turnSeqs.push(args.turnSeq); },
}));
vi.mock("../../stages/prewarm-injection.js", () => ({ stagePrewarmInjection: async () => undefined }));
vi.mock("../../stages/asset-capabilities.js", () => ({ stageAssetCapabilities: async () => undefined }));

const account: PoolAccount = {
  account_id: "a", group_id: "pool-codex", provider: "codex", provider_account_id: "chatgpt-a",
  status: "active", enabled: true, access_token: "secret-token-a", token_expires_at: NOW + 5 * HOUR,
  usage: { windows: [] }, exhausted_until: null,
};

const CONTEXT = '{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\\n  <cwd>/x</cwd>\\n</environment_context>"}]}';
// The shape of Codex 0.172.0: `type` first, then model and stream, `previous_response_id` before `input`.
const frame = (text: string, extra = ""): string => `{"type":"response.create","model":"gpt-5.5","stream":true${extra},"input":[${CONTEXT},{"type":"message","role":"user","content":[{"type":"input_text","text":${JSON.stringify(text)}}]}],"tools":[{"type":"function","name":"exec_command"}],"tool_choice":"auto","parallel_tool_calls":true,"reasoning":null,"store":false,"include":[],"prompt_cache_key":"${SESSION}"}`;

interface Provider {
  port: number;
  handshakes: number;
  upgrades: number;
  delayMs: number;
  open: number;
  received: string[];
  responseCount: number;
  /** Answer with the output only in the final event, not as output_item.done events. */
  completedOnly: boolean;
  close(): Promise<void>;
}

function startProvider(): Promise<Provider> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    provider.upgrades++;
    setTimeout(() => wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req)), provider.delayMs);
  });
  const provider: Provider = {
    port: 0, handshakes: 0, upgrades: 0, delayMs: 0, open: 0, received: [], responseCount: 0, completedOnly: false,
    close: () => new Promise((done) => { wss.clients.forEach((c) => c.terminate()); wss.close(() => server.close(() => done())); }),
  };
  wss.on("connection", (ws) => {
    provider.handshakes++;
    provider.open++;
    ws.on("close", () => { provider.open--; });
    ws.on("message", (data) => {
      provider.received.push(data.toString());
      const id = `resp_up_${++provider.responseCount}`;
      const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${provider.responseCount}` }] };
      ws.send(JSON.stringify({ type: "response.created", response: { id } }));
      if (!provider.completedOnly) ws.send(JSON.stringify({ type: "response.output_item.done", item }));
      ws.send(JSON.stringify({ type: "response.completed", response: { id, output: [item], usage: { input_tokens: 1, output_tokens: 1 } } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    provider.port = (server.address() as net.AddressInfo).port;
    resolve(provider);
  }));
}

/** Read messages until one of the given types arrives; returns every message read. */
function readUntil(ws: WebSocket, done: (event: { type: string }) => boolean): Promise<Array<Record<string, any>>> {
  return new Promise((resolve) => {
    const seen: Array<Record<string, any>> = [];
    const onMessage = (data: WebSocket.RawData): void => {
      const event = JSON.parse(data.toString());
      seen.push(event);
      if (done(event)) { ws.off("message", onMessage); resolve(seen); }
    };
    ws.on("message", onMessage);
  });
}
const untilCompleted = (ws: WebSocket) => readUntil(ws, (e) => e.type === "response.completed" || e.type === "error");

describe("codex WebSocket session init", () => {
  let provider: Provider;
  let proxy: ServerType;
  let proxyPort: number;
  let ws: WebSocket | null = null;
  let config: ReturnType<typeof makeConfig>;
  const limits = { ...DEFAULT_VIEW_LIMITS };

  beforeEach(async () => {
    resetPoolState();
    resetFrozenInjectionsForTests();
    resetHookGateCache();
    state.init = "form";
    state.injection = "MEMORY BLOCK";
    state.archived = [];
    state.usageLogs = [];
    state.turnSeqs = [];
    setSessionWorkspaceStore(new SessionWorkspaceStore(new MemoryStorage()));
    provider = await startProvider();
    const rows: InstanceUpstreamRow[] = [
      { group_id: "d", group_type: "default", name: "default", agents: ["claude-code"], enabled: true, mode: "official", base_url: "", api_key: "", model_id: "" },
      {
        group_id: "pool-codex", group_type: "custom", name: "Codex pool", agents: ["codex"], enabled: true, mode: "subscription_pool",
        team_id: "team-a", base_url: `http://127.0.0.1:${provider.port}/backend`, api_key: "", model_id: "",
      },
    ];
    __primeCacheForTests(SPACE, rows);
    __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts: [account] });
    installFetch(() => new Response("unexpected", { status: 500 }));
    __setUpstreamTransportForTests(null);
    config = makeConfig();
    config.sessionInit = { ...(config.sessionInit ?? {}), enabled: true } as typeof config.sessionInit;
    config.hookGate = { enabled: true };
    config.injection = { ...config.injection, enabled: true, injectors: ["tdai-memory"] };
    const app = makeApp(config);
    proxy = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    Object.assign(limits, DEFAULT_VIEW_LIMITS);
    attachCodexWebSocket(proxy as unknown as http.Server, config, { viewLimits: limits });
    await new Promise((resolve) => proxy.once("listening", resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    ws?.terminate();
    ws = null;
    setSessionWorkspaceStore(null);
    proxy.close();
    await provider.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function connect(headers: Record<string, string> = {}): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${proxyPort}/codex/${SPACE}/responses`, {
        headers: { authorization: "Bearer sk-mem-user", "session-id": SESSION, ...headers },
      });
      ws = socket;
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
      socket.once("unexpected-response", (_req, res) => reject(Object.assign(new Error("refused"), { status: res.statusCode })));
    });
  }

  it.each([["usr-pool", 1], ["usr-other", 0]])(
    "opens the provider socket at connect only for a session of the caller (session of %s)",
    async (userId, upgrades) => {
      const metadata = {
        listTeams: async () => [{ team_id: "team-a", name: "Team A" }],
        listAgents: async () => [{ agent_id: "ag1", team_id: "team-a", name: "ag1" }],
        listTasks: async () => [],
        getAgent: async () => ({ agent_id: "ag1", team_id: "team-a", name: "ag1" }),
        getUserSessionDefault: async () => null,
        appendParticipationLog: async () => undefined,
      };
      await handleSessionInit(
        SESSION, userId, [], { ...DEFAULT_CONFIG.sessionInit!, enabled: true }, getSessionStore(),
        { stream: false, modelId: "m" }, "codex", metadata as never, "sk", SPACE, { teamId: "team-a", agentId: "ag1" },
      );
      await connect();
      await new Promise((r) => setTimeout(r, 300));
      expect(provider.upgrades).toBe(upgrades);
    },
  );

  it("accepts a session that has not run init and shows the init form as frames, without a provider socket", async () => {
    const socket = await connect();
    const events = untilCompleted(socket);
    socket.send(frame("hello"));
    const seen = await events;
    const call = seen.find((e) => e.type === "response.output_item.done" || e.type === "response.output_item.added");
    expect(JSON.stringify(seen)).toContain("request_user_input");
    expect(call).toBeDefined();
    expect(seen.at(-1)!.type).toBe("response.completed");
    expect(provider.handshakes).toBe(0);
    expect(provider.received).toHaveLength(0);
  });

  it("sends the next request after the choice to the provider with the added message, opening the socket then", async () => {
    const socket = await connect();
    let events = untilCompleted(socket);
    socket.send(frame("hello"));
    await events;
    expect(provider.handshakes).toBe(0);

    state.init = "ready";
    events = untilCompleted(socket);
    socket.send(frame("hello again"));
    const seen = await events;
    expect(seen.at(-1)!.response.id).toBe("resp_up_1");
    expect(provider.handshakes).toBe(1);
    const sent = JSON.parse(provider.received[0]!);
    expect(sent.input[1]).toMatchObject({ type: "message", role: "developer" });
    expect(sent.input[1].content[0].text).toBe("<tdai_injections>\nMEMORY BLOCK\n</tdai_injections>");
    expect(provider.received[0]!.replace(`,${JSON.stringify(sent.input[1])}`, "")).toBe(frame("hello again"));
  });

  it("answers a continuation of a local response with previous_response_not_found and does not touch the provider", async () => {
    state.init = "ready";
    const socket = await connect();
    const events = untilCompleted(socket);
    socket.send(frame("next", ',"previous_response_id":"resp_codex_session_init_1"'));
    const seen = await events;
    expect(seen.at(-1)).toMatchObject({ type: "error", error: { code: "previous_response_not_found" } });
    expect(provider.handshakes).toBe(0);
  });

  it("continues a response of the provider on the same provider socket with nothing added", async () => {
    state.init = "ready";
    const socket = await connect();
    let events = untilCompleted(socket);
    socket.send(frame("first"));
    await events;
    events = untilCompleted(socket);
    const next = frame("second", ',"previous_response_id":"resp_up_1"');
    socket.send(next);
    await events;
    expect(provider.handshakes).toBe(1);
    expect(provider.received[1]).toBe(next);
  });

  it("serves a mem: command locally", async () => {
    state.init = "ready";
    const socket = await connect();
    const events = untilCompleted(socket);
    socket.send(frame("mem:help"));
    const seen = await events;
    expect(seen.at(-1)!.type).toBe("response.completed");
    expect(provider.handshakes).toBe(0);
    expect(provider.received).toHaveLength(0);
  });

  it("serves the hook gate answer locally", async () => {
    state.init = "ready";
    const socket = await connect({ originator: "codex-tui", "x-codex-turn-metadata": JSON.stringify({ thread_source: "user" }) });
    const events = untilCompleted(socket);
    socket.send(frame("fix the bug"));
    const seen = await events;
    expect(JSON.stringify(seen)).toContain("require_escalated");
    expect(provider.handshakes).toBe(0);
  });

  it("reports a pool service rejection as an error event and does not forward it", async () => {
    state.init = "ready";
    const name = poolServiceFor(makeConfig()).serviceName;
    const socket = await connect();
    const events = untilCompleted(socket);
    socket.send(frame("hi").replace('"model":"gpt-5.5"', `"model":"${name}"`));
    const seen = await events;
    expect(seen.at(-1)).toMatchObject({ type: "error", status: 400 });
    expect(JSON.stringify(seen)).toContain("only served on");
    expect(provider.handshakes).toBe(0);
  });

  describe("continuations", () => {
    const wait = () => new Promise((r) => setTimeout(r, 150));

    it("judges the hook gate on the whole conversation, so a refused install is seen in the next continuation", async () => {
      state.init = "ready";
      const socket = await connect({ originator: "codex-tui", "x-codex-turn-metadata": JSON.stringify({ thread_source: "user" }) });
      let events = untilCompleted(socket);
      socket.send(frame("fix the bug"));
      const first = await events;
      const call = first.find((e) => e.type === "response.output_item.done" && e.item?.type === "function_call")!.item;
      const localId = first.find((e) => e.type === "response.completed")!.response.id;

      events = untilCompleted(socket);
      const result = `{"type":"function_call_output","call_id":${JSON.stringify(call.call_id)},"output":"rejected by user"}`;
      socket.send(`{"type":"response.create","model":"gpt-5.5","stream":true,"previous_response_id":${JSON.stringify(localId)},"input":[${result}],"tools":[{"type":"function","name":"exec_command"}],"store":false}`);
      const second = JSON.stringify(await events);
      // With only the new items the gate would not know the earlier call and would ask for the install again.
      expect(second).not.toContain("require_escalated");
      expect(second).toContain("not approved");
      expect(provider.handshakes).toBe(0);
    });

    it("counts a continuation as the next turn of the conversation and archives the whole turn", async () => {
      state.init = "ready";
      const socket = await connect();
      let events = untilCompleted(socket);
      socket.send(frame("first question"));
      await events;
      events = untilCompleted(socket);
      const next = '{"type":"response.create","model":"gpt-5.5","stream":true,"previous_response_id":"resp_up_1","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"second question"}]}],"tools":[],"store":false}';
      socket.send(next);
      await events;
      await wait();
      // Without the view of the whole conversation the second turn would be numbered like a new one.
      expect(state.turnSeqs).toHaveLength(2);
      expect(state.turnSeqs[1]).toBe(state.turnSeqs[0]! + 1);
      // The second archive holds the first request, the answer of the provider and the new question.
      const text = JSON.stringify(state.archived[1]);
      expect(text).toContain("first question");
      expect(text).toContain("answer 1");
      expect(text).toContain("second question");
      // The provider got only what the client sent.
      expect(provider.received[1]).toBe(next);
      // The second turn runs on a socket that an earlier turn opened; its usage still names the account.
      expect(state.usageLogs.map((e) => e.subscriptionAccountId)).toEqual(["a", "a"]);
    });
  });

  describe("conversation view", () => {
    const user = (text: string): string => `{"type":"message","role":"user","content":[{"type":"input_text","text":${JSON.stringify(text)}}]}`;
    const answer = (n: number): string => `{"type":"message","role":"assistant","content":[{"type":"output_text","text":"answer ${n}"}]}`;
    const full = (items: string[]): string => `{"type":"response.create","model":"gpt-5.5","stream":true,"input":[${CONTEXT},${items.join(",")}],"tools":[],"store":false}`;
    const next = (previous: string, items: string[]): string => `{"type":"response.create","model":"gpt-5.5","stream":true,"previous_response_id":"${previous}","input":[${items.join(",")}],"tools":[],"store":false}`;
    const run = async (socket: WebSocket, frameText: string) => { const events = untilCompleted(socket); socket.send(frameText); return events; };
    const notFound = (events: Array<Record<string, any>>) => events.at(-1)?.error?.code === "previous_response_not_found";

    beforeEach(() => { state.init = "ready"; });

    it("answers a continuation that names another response than the last one with previous_response_not_found", async () => {
      const socket = await connect();
      await run(socket, full([user("one")]));
      const seen = await run(socket, next("resp_other", [user("two")]));
      expect(notFound(seen)).toBe(true);
      expect(provider.received).toHaveLength(1);
    });

    it("answers with previous_response_not_found after the view went over the cap, and the full request after it works", async () => {
      limits.socketCapChars = 6000;
      const socket = await connect();
      await run(socket, full([user("one")]));
      // This continuation is fine; its commit takes the view over the cap and drops it.
      await run(socket, next("resp_up_1", [user("two " + "x".repeat(7000))]));
      expect(provider.received).toHaveLength(2);
      expect(notFound(await run(socket, next("resp_up_2", [user("three")])))).toBe(true);
      expect(provider.received).toHaveLength(2);

      // Codex sends the whole request; the view is whole again and continuations work.
      const resent = await run(socket, full([user("one"), answer(1), user("two"), answer(2), user("three")]));
      expect(resent.at(-1)!.type).toBe("response.completed");
      const after = await run(socket, next("resp_up_3", [user("four")]));
      expect(after.at(-1)!.type).toBe("response.completed");
      expect(provider.received).toHaveLength(4);
    });

    it("keeps counting turns correctly after a forced full request", async () => {
      limits.socketCapChars = 6000;
      const socket = await connect();
      await run(socket, full([user("one")]));
      await run(socket, next("resp_up_1", [user("two " + "x".repeat(7000))]));
      await run(socket, next("resp_up_2", [user("three")])); // not found, no turn
      await run(socket, full([user("one"), answer(1), user("two"), answer(2), user("three")]));
      await run(socket, next("resp_up_3", [user("four")]));
      await new Promise((r) => setTimeout(r, 150));
      const [first, second, resent, continued] = state.turnSeqs;
      expect(state.turnSeqs).toHaveLength(4);
      expect(second).toBe(first! + 1);
      expect(resent).toBe(second! + 1);
      expect(continued).toBe(resent! + 1);
    });

    it("drops the view of the least recently used socket when all sockets together are over the budget", async () => {
      limits.budgetChars = 5000;
      const first = await connect();
      await run(first, full([user("a " + "x".repeat(1500))]));
      const second = await connect({ "session-id": "sess-other" });
      await run(second, full([user("b " + "x".repeat(1500))]));
      // The third pushes the total over the budget; the first (least recently used) loses its view.
      const third = await connect({ "session-id": "sess-third" });
      await run(third, full([user("c " + "x".repeat(1500))]));
      expect(notFound(await run(first, next("resp_up_1", [user("again")])))).toBe(true);
      const kept = await run(third, next("resp_up_3", [user("again")]));
      expect(kept.at(-1)!.type).toBe("response.completed");
    });

    it("adds the output of a response that sent its items only in the final event", async () => {
      provider.completedOnly = true;
      const socket = await connect();
      await run(socket, full([user("first question")]));
      await run(socket, next("resp_up_1", [user("second question")]));
      await new Promise((r) => setTimeout(r, 150));
      expect(JSON.stringify(state.archived[1])).toContain("answer 1");
    });
  });

  it("terminates the provider socket that opens after the client has left", async () => {
    state.init = "ready";
    const socket = await connect();
    provider.delayMs = 300;
    socket.send(frame("hello"));
    await new Promise<void>((resolve) => { const t = setInterval(() => { if (provider.upgrades > 0) { clearInterval(t); resolve(); } }, 2); });
    // The client leaves while the provider handshake is pending: nobody is left to use the new socket.
    socket.terminate();
    await new Promise((r) => setTimeout(r, 700));
    expect(provider.open).toBe(0);
  });

  it("keeps 426 where HTTP refuses too: no session id", async () => {
    await expect(connect({ "session-id": "" })).rejects.toMatchObject({ status: 426 });
  });

  it("refuses the upgrade with 403 when the proxy no longer serves the pool, before the provider is reached", async () => {
    config.subscriptionPool = { promptCacheTtl: "default", poolViaProxyDisabled: true };
    await expect(connect()).rejects.toMatchObject({ status: 403 });
    expect(provider.upgrades).toBe(0);
    expect(provider.handshakes).toBe(0);
  });

  it("refuses the upgrade with 403 and the model API body when the model API is off, before any lookup", async () => {
    config.modelApiDisabled = true;
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    // Neither a missing session id (426) nor a missing key (401) is checked first.
    const refused = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${proxyPort}/codex/${SPACE}/responses`);
      ws = socket;
      socket.once("error", reject);
      socket.once("unexpected-response", (_req, res) => {
        let body = "";
        res.on("data", (chunk) => { body += String(chunk); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
    });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error).toMatchObject({ type: "permission_error", code: "plugin_update_required" });
    expect(refused.body).toContain("the proxy no longer serves model requests");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(provider.upgrades).toBe(0);
    expect(provider.handshakes).toBe(0);
  });

  it("keeps 426 where HTTP refuses too: the upstream is not a pool", async () => {
    __primeCacheForTests(SPACE, [
      { group_id: "d", group_type: "default", name: "default", agents: ["codex"], enabled: true, mode: "official", base_url: "", api_key: "", model_id: "" },
    ]);
    await expect(connect()).rejects.toMatchObject({ status: 426 });
  });

  it("returns team/pool errors immediately on a WebSocket warmup instead of dropping them", async () => {
    const socket = await connect();
    useRealSessionTeams();
    clearTeamCaches();
    setPoolTestTeams([]);
    const events = untilCompleted(socket);
    const warmup = `{"type":"response.create","model":"gpt-5.5","stream":true,"generate":false,"input":[],"tools":[],"store":false,"prompt_cache_key":"${SESSION}"}`;
    socket.send(warmup);
    const seen = await events;
    expect(seen.at(-1)).toMatchObject({ type: "error", status: 403 });
    expect(JSON.stringify(seen.at(-1))).toContain("not an active member of any team");
    expect(provider.handshakes).toBe(0);
  });

  it("persists the session binding when a WebSocket warmup opens the pool socket lazily", async () => {
    state.init = "ready";
    const storage = getProxyStorage(config.storage);
    const bindingKey = sessionBindingKey(SPACE, "codex", poolSessionKey(SESSION));
    await bindSession(storage, bindingKey, "stale-exhausted", Date.now());

    const socket = await connect();
    expect(provider.handshakes).toBe(0);

    let events = untilCompleted(socket);
    const warmup = `{"type":"response.create","model":"gpt-5.5","stream":true,"generate":false,"input":[],"tools":[],"store":false,"prompt_cache_key":"${SESSION}"}`;
    socket.send(warmup);
    await events;
    expect(provider.handshakes).toBe(1);
    const updated = await getBinding(storage, bindingKey, Date.now());
    expect(updated?.account_id).toBe("a");

    events = untilCompleted(socket);
    socket.send(frame("hello after warmup", ',"previous_response_id":"resp_up_1"'));
    const seen = await events;
    expect(seen.at(-1)!.type).toBe("response.completed");
    expect(seen.at(-1)!.response.id).toBe("resp_up_2");
    expect(provider.handshakes).toBe(1);
  });

  it("predicts header-preset team on a WebSocket warmup instead of falling back to another team's pool", async () => {
    config.sessionInit = {
      ...(config.sessionInit ?? {}),
      enabled: true,
      headerAutoSelect: {
        enabled: true,
        teamHeader: "x-team-id",
        agentHeader: "x-agent-id",
        taskHeader: "x-task-id",
        onMismatch: "fallback_form",
      },
    } as typeof config.sessionInit;
    const rows: InstanceUpstreamRow[] = [
      {
        group_id: "pool-a", group_type: "custom", name: "Pool A", agents: ["codex"], enabled: true, mode: "subscription_pool",
        team_id: "team-a", base_url: `http://127.0.0.1:${provider.port}/backend`, api_key: "", model_id: "",
      },
      {
        group_id: "pool-b", group_type: "custom", name: "Pool B", agents: ["codex"], enabled: true, mode: "subscription_pool",
        team_id: "team-b", base_url: `http://127.0.0.1:${provider.port}/backend`, api_key: "", model_id: "",
      },
    ];
    __primeCacheForTests(SPACE, rows);
    __primeAccountCacheForTests(SPACE, {
      thresholdPct: 95,
      accounts: [
        { ...account, account_id: "acct-a", group_id: "pool-a" },
        { ...account, account_id: "acct-b", group_id: "pool-b", status: "exhausted", exhausted_until: Date.now() + HOUR },
      ],
    });
    useRealSessionTeams();
    clearTeamCaches();
    setPoolTestTeams(["team-a", "team-b"]);

    const socket = await connect({ "x-team-id": "team-b" });
    const events = untilCompleted(socket);
    const warmup = `{"type":"response.create","model":"gpt-5.5","stream":true,"generate":false,"input":[],"tools":[],"store":false,"prompt_cache_key":"${SESSION}"}`;
    socket.send(warmup);
    const seen = await events;
    expect(seen.at(-1)).toMatchObject({ type: "error", status: 429 });
    expect(provider.handshakes).toBe(0);
  });
});
