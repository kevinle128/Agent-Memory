/**
 * What the runners forward upstream and answer to the client, and what the
 * system-user passthrough hands to Opik.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runWorkbuddyPipeline } from "../workbuddy.js";
import { __primeCacheForTests } from "../../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import { handleSystemUserPassthrough } from "../../../systemUserPassthrough.js";
import { CORE_URL, POOL_TEST_TEAM, installFetch, jsonResponse, makeApp, makeConfig, resetPoolState } from "../../../subscription-pool/__tests__/test-harness.js";

const SESSION = "01a16c99-623a-7cc3-b2c4-91528f4f0665";

/** Body overrides the mocked cost guard hands to every forward target. */
let bodyOverrides: Record<string, unknown> | null = null;
/** Retry target the mocked cost guard hands to every forward target. */
let retryTargetMock: { url: string; model: string; authHeaders: null } | null = null;

/** What the passthrough hands to Opik: trace input and span input messages. */
const opikInputs: unknown[] = [];

vi.mock("../../../opik.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../opik.js")>()),
  opikCreateTrace: (_config: unknown, p: { input?: unknown }) => { opikInputs.push(p.input); return undefined; },
  opikCreateLlmSpan: (_config: unknown, p: { inputMessages?: unknown }) => { opikInputs.push(p.inputMessages); },
}));

vi.mock("../../../guard-adapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../guard-adapter.js")>();
  return {
    ...actual,
    resolveForwardTarget: async (...args: Parameters<typeof actual.resolveForwardTarget>) => {
      const target = await actual.resolveForwardTarget(...args);
      return { ...target, ...(bodyOverrides ? { bodyOverrides } : {}), ...(retryTargetMock ? { retryTarget: retryTargetMock } : {}) };
    },
  };
});

vi.mock("../../../auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../auth.js")>()),
  verifyUserKey: async () => ({ userId: "usr-1", rejected: false }),
}));

vi.mock("../../stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => ({
    proceed: true,
    response: null,
    wentThroughStateMachine: false,
    initResult: {
      intercepted: false,
      bypassed: false,
      justRegistered: false,
      sessionInfo: { team_id: "t1", user_id: "u1", agent_id: "a1", session_id: SESSION },
    },
  }),
}));

beforeEach(() => {
  resetPoolState();
  bodyOverrides = null;
  retryTargetMock = null;
  opikInputs.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function config() {
  const c = makeConfig();
  c.sessionInit = { ...(c.sessionInit ?? {}), enabled: true } as typeof c.sessionInit;
  c.injection = { ...(c.injection ?? {}), enabled: false } as typeof c.injection;
  c.tdai = { ...c.tdai, enabled: false, endpoint: CORE_URL };
  return c;
}

const sse = (events: Array<[string, unknown]>) => new Response(
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } },
);

// ── Anthropic ────────────────────────────────────────────────────────────────

const tools = [{
  name: "Bash", description: "Run a command",
  input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
}];
const VALID_SIGNATURE = "A".repeat(60); // the proxy keeps a thinking block only when its signature looks real
const longThinking = "step ".repeat(200); // more than the old 200-character cut
const anthropicBody = {
  model: "claude-opus-4-8", max_tokens: 4096, temperature: 0.2,
  thinking: { type: "enabled", budget_tokens: 2048 },
  tool_choice: { type: "auto" },
  system: [{ type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } }],
  tools,
  messages: [
    { role: "user", content: [{ type: "text", text: "list the files", cache_control: { type: "ephemeral" } }] },
    { role: "assistant", content: [
      { type: "thinking", thinking: longThinking, signature: VALID_SIGNATURE },
      { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } },
    ] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: "a.txt" }] },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    ] },
  ],
};
const anthropicHeaders = { "x-api-key": "sk-ant-secret", "x-claude-code-session-id": SESSION };

const openaiTools = [{
  type: "function",
  function: { name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } } },
}];
const openaiBody = {
  model: "gpt-x", temperature: 0.5, tool_choice: "auto", tools: openaiTools,
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: [{ type: "text", text: "weather in Hue?" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "c0", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Hue\"}" } }] },
    { role: "tool", tool_call_id: "c0", content: "rain" },
  ],
};
const openaiHeaders = { authorization: "Bearer sk-openai-secret", "x-codebuddy-request": "1" };

async function send(path: string, body: unknown, headers: Record<string, string>, cfg = config()) {
  const res = await makeApp(cfg).request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, text };
}


const anthropicOk = () => jsonResponse({
  id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
});
const openaiOk = () => jsonResponse({
  id: "c", object: "chat.completion", model: "gpt-x",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

describe("the body sent upstream", () => {
  it("anthropic: has the body overrides and no forged thinking block", async () => {
    bodyOverrides = { max_tokens: 111, temperature: 0.9 };
    const { upstreamCalls } = installFetch(anthropicOk);
    const body = {
      ...anthropicBody, stream: false,
      messages: [
        ...anthropicBody.messages,
        { role: "assistant", content: [{ type: "thinking", thinking: "forged", signature: "sig-bad" }, { type: "text", text: "done" }] },
        { role: "user", content: "next" },
      ],
    };
    await send("/claude-code/default/v1/messages", body, anthropicHeaders);

    expect(JSON.parse(upstreamCalls[0]!.body)).toMatchObject({ max_tokens: 111, temperature: 0.9 });
    expect(upstreamCalls[0]!.body).not.toContain("sig-bad");
  });
  it("anthropic: has the 1h cache ttl for a subscription account", async () => {
    resetPoolState();
    const now = Date.now();
    __primeCacheForTests("sp-ttl", [
      { group_id: "d", group_type: "default", name: "default", agents: ["codex"], enabled: true, mode: "official", base_url: "", api_key: "", model_id: "" },
      { group_id: "pool-claude", group_type: "custom", name: "pool", agents: ["claude-code"], enabled: true, mode: "subscription_pool", team_id: POOL_TEST_TEAM, base_url: "", api_key: "", model_id: "" },
    ]);
    __primeAccountCacheForTests("sp-ttl", {
      thresholdPct: 95,
      accounts: [{
        account_id: "a", group_id: "pool-claude", provider: "claude", provider_account_id: "acct-a",
        status: "active", enabled: true, access_token: "secret-token-a", token_expires_at: now + 3_600_000,
        usage: { windows: [] }, exhausted_until: null,
      }],
    });
    const cfg = config();
    cfg.subscriptionPool = { ...(cfg.subscriptionPool ?? {}), promptCacheTtl: "1h" } as typeof cfg.subscriptionPool;
    const { upstreamCalls } = installFetch(() => jsonResponse({
      id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
    }));
    await send("/claude-code/sp-ttl/v1/messages", { ...anthropicBody, stream: false }, { ...anthropicHeaders, "x-tdai-user-key": "sk-mem-user" }, cfg);

    expect(upstreamCalls[0]!.body).toContain("\"ttl\":\"1h\"");
  });

  it("openai-chat: has the body overrides", async () => {
    bodyOverrides = { temperature: 0.1, max_tokens: 7 };
    const { upstreamCalls } = installFetch(openaiOk);
    await send("/codebuddy/default/v1/chat/completions", { ...openaiBody, stream: false }, openaiHeaders);

    expect(JSON.parse(upstreamCalls[0]!.body)).toMatchObject({ temperature: 0.1, max_tokens: 7 });
  });

  it.each([
    ["anthropic", "/claude-code/default/v1/messages", anthropicBody, anthropicHeaders, { max_tokens: 111 }],
    ["openai-chat", "/codebuddy/default/v1/chat/completions", openaiBody, openaiHeaders, { temperature: 0.1 }],
  ])("%s: a retry sends the client values, not the overrides, and answers 502 when it throws", async (_name, path, body, headers, overrides) => {
    bodyOverrides = overrides;
    retryTargetMock = { url: "http://retry-upstream.test/v1/x", model: "retry-model", authHeaders: null };
    const { upstreamCalls } = installFetch((call) => {
      if (call.url.startsWith("http://retry-upstream.test")) throw new Error("connect refused");
      return jsonResponse({ error: { message: "bad" } }, 400);
    });
    const { res } = await send(path, { ...body, stream: false }, headers);

    expect(res.status).toBe(502);
    const retry = JSON.parse(upstreamCalls.find((c) => c.url.startsWith("http://retry-upstream.test"))!.body) as Record<string, unknown>;
    for (const key of Object.keys(overrides)) expect(retry[key]).toBe((body as Record<string, unknown>)[key]);
  });
});

describe("the upstream request is not redacted", () => {
  const secretTools = [{ type: "mcp", server_label: "s", authorization: "oauth-secret", headers: { "X-Key": "hdr-secret" } }];

  it("anthropic sends the body untouched, secrets included", async () => {
    const body = { ...anthropicBody, stream: false, mcp_servers: [{ type: "url", url: "https://m.example", name: "m", authorization_token: "mcp-secret" }] };
    const { upstreamCalls } = installFetch(() => jsonResponse({
      id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
    }));
    await send("/claude-code/default/v1/messages", body, anthropicHeaders);
    expect(upstreamCalls[0]!.body).toBe(JSON.stringify(body));
  });

  it("openai-chat sends the body untouched, secrets included", async () => {
    const body = { ...openaiBody, stream: false, tools: [...openaiTools, ...secretTools] };
    const { upstreamCalls } = installFetch(() => jsonResponse({
      id: "c", object: "chat.completion", model: "gpt-x",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
    await send("/codebuddy/default/v1/chat/completions", body, openaiHeaders);
    expect(upstreamCalls[0]!.body).toBe(JSON.stringify(body));
  });

  it("codex sends the body untouched, secrets included", async () => {
    const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] };
    const body = {
      model: "gpt-5-codex", stream: true, instructions: "You are Codex.", tools: secretTools,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "run ls" }] }],
    };
    const { upstreamCalls } = installFetch(() => sse([
      ["response.completed", { type: "response.completed", response: { id: "r", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
    ]));
    await send("/codex/default/v1/responses", body, { authorization: "Bearer sk-codex-secret", "session-id": SESSION });
    const sent = JSON.parse(upstreamCalls[0]!.body) as Record<string, unknown>;
    expect(sent.tools).toEqual(secretTools);
    expect(sent.input).toEqual(body.input);
  });

  it("workbuddy sends the body untouched, secrets included", async () => {
    const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] };
    const { upstreamCalls } = installFetch(() => sse([
      ["response.completed", { type: "response.completed", response: { id: "r", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
    ]));
    const app = new Hono();
    app.post("/workbuddy/:spaceId/v1/responses", (c) => runWorkbuddyPipeline(c, config()));
    const body = {
      model: "gpt-5", stream: true, instructions: "Be brief.", tools: secretTools,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
    };
    const res = await app.request("/workbuddy/default/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk-wb-secret", "session-id": SESSION },
      body: JSON.stringify(body),
    });
    await res.text();
    const sent = JSON.parse(upstreamCalls[0]!.body) as Record<string, unknown>;
    expect(sent.tools).toEqual(secretTools);
  });
});

describe("the client reply", () => {
  it("anthropic non-stream, stream and upstream failure", async () => {
    installFetch(anthropicOk);
    const plain = await send("/claude-code/default/v1/messages", { ...anthropicBody, stream: false }, anthropicHeaders);
    expect(plain.res.status).toBe(200);
    expect(JSON.parse(plain.text)).toMatchObject({ content: [{ type: "text", text: "ok" }] });

    const streamEvents: Array<[string, unknown]> = [
      ["message_start", { type: "message_start", message: { id: "m", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hey" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    installFetch(() => sse(streamEvents));
    const streamed = await send("/claude-code/default/v1/messages", { ...anthropicBody, stream: true }, anthropicHeaders);
    expect(streamed.res.status).toBe(200);
    expect(streamed.text).toContain("\"text\":\"hey\"");

    installFetch(() => jsonResponse({ error: { message: "overloaded" } }, 529));
    const failed = await send("/claude-code/default/v1/messages", { ...anthropicBody, stream: false }, anthropicHeaders);
    expect(failed.res.status).toBe(529);
  });

  it("openai-chat stream", async () => {
    const chunk = (delta: unknown, finish: string | null = null) => ({
      id: "c", object: "chat.completion.chunk", model: "gpt-x", choices: [{ index: 0, delta, finish_reason: finish }],
    });
    installFetch(() => sse([
      ["", chunk({ role: "assistant", content: "yo" })],
      ["", chunk({}, "stop")],
      ["", { id: "c", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }],
    ]));
    const out = await send("/codebuddy/default/v1/chat/completions", { ...openaiBody, stream: true, stream_options: { include_usage: true } }, openaiHeaders);
    expect(out.res.status).toBe(200);
    expect(out.text).toContain("\"content\":\"yo\"");
  });

  it("codex stream", async () => {
    const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] };
    installFetch(() => sse([
      ["response.completed", { type: "response.completed", response: { id: "r", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
    ]));
    const out = await send("/codex/default/v1/responses", {
      model: "gpt-5-codex", stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x" }] }],
    }, { authorization: "Bearer sk-codex-secret", "session-id": SESSION });
    expect(out.res.status).toBe(200);
    expect(out.text).toContain("response.completed");
  });

  const thinkingReply = {
    id: "m", type: "message", role: "assistant", model: "claude-opus-4-8",
    content: [{ type: "thinking", thinking: null }, { type: "text", text: "ok" }],
    stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
  };

  it("anthropic non-stream: the client gets the patched thinking block", async () => {
    installFetch(() => jsonResponse(thinkingReply));
    const { text } = await send("/claude-code/default/v1/messages", { ...anthropicBody, stream: false }, anthropicHeaders);
    expect(JSON.parse(text).content[0]).toEqual({ type: "thinking", thinking: "" });
  });
});

describe("system user passthrough: what Opik gets", () => {
  const match = { name: "memory", userId: "sys-1", displayName: "Memory" };
  /** Trace input and span input messages. */
  const reported = () => vi.waitFor(() => expect(opikInputs).toHaveLength(2));
  const run = async (body: Record<string, unknown>) => {
    const app = new Hono();
    app.post("/:agent/:spaceId/*", (c) => handleSystemUserPassthrough(c, config(), match, body));
    const res = await app.request("/system/default/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer k" },
      body: JSON.stringify(body),
    });
    await res.text();
    await reported();
  };
  const okStream = () => sse([["", { choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }]]);

  it("redacts known nested credentials", async () => {
    let upstreamBody = "";
    installFetch((call) => { upstreamBody = call.body; return okStream(); });
    const body = {
      model: "m", stream: true, messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "mcp", server_label: "s", authorization: "oauth-secret", headers: { "X-Key": "hdr-secret" } }],
    };
    await run(body);

    expect(JSON.stringify(opikInputs)).not.toMatch(/oauth-secret|hdr-secret/);
    expect(upstreamBody).toContain("oauth-secret");
    expect(body.tools[0]!.authorization).toBe("oauth-secret");
  });

  it("gets no top-level credential key", async () => {
    let upstreamBody = "";
    installFetch((call) => { upstreamBody = call.body; return okStream(); });
    await run({
      model: "m", stream: true, api_key: "top-secret", messages: [{ role: "user", content: "hi" }],
      mcp_servers: [{ name: "m", authorization_token: "mcp-secret" }],
    });

    expect(JSON.stringify(opikInputs)).not.toMatch(/top-secret|mcp-secret/);
    expect(upstreamBody).toContain("top-secret");
    expect(upstreamBody).toContain("mcp-secret");
  });

  it("does not get an unparsable request body raw", async () => {
    installFetch(openaiOk);
    const raw = "this is not json, api_key=sk-LEAK";
    const app = new Hono();
    app.post("/:agent/:spaceId/*", (c) => handleSystemUserPassthrough(c, config(), match));
    const res = await app.request("/system/default/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer k" }, body: raw,
    });
    await res.text();
    await reported();

    expect(JSON.stringify(opikInputs)).toContain(`[unparsable request body: ${Buffer.byteLength(raw)} bytes]`);
    expect(JSON.stringify(opikInputs)).not.toContain("sk-LEAK");
  });
});
