/**
 * A Codex request through the pool path reaches the ChatGPT backend as the client sent it:
 * the same body bytes, the same header order, and only the credentials and one added developer
 * message differ.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __primeCacheForTests, type InstanceUpstreamRow } from "../../../instance-upstream-cache.js";
import { __primeAccountCacheForTests } from "../../../subscription-pool/account-cache.js";
import type { PoolAccount } from "../../../subscription-pool/types.js";
import { CORE_URL, makeApp, makeConfig, resetPoolState } from "../../../subscription-pool/__tests__/test-harness.js";

const SPACE = "sp-passthrough";
const SESSION = "01a16c99-623a-7cc3-b2c4-91528f4f0665";
const NOW = Date.now();
const CHATGPT = "https://chatgpt.com/backend-api/codex";

let injectedText = "";
let pipelineProcessCalls = 0;
vi.mock("../../stages/session-init-orchestrate.js", () => ({
  stageSessionInitOrchestrate: async () => ({
    proceed: true, response: null, wentThroughStateMachine: false,
    initResult: {
      intercepted: false, bypassed: false, justRegistered: false,
      sessionInfo: { team_id: "team-a", user_id: "usr-pool", agent_id: "a1", session_id: SESSION },
    },
  }),
}));
// The injection pipeline appends its text to the first message of the synthetic body.
vi.mock("../../../injection/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../injection/index.js")>()),
  getInjectionPipeline: () => ({
    process: async (body: { messages: Array<{ content: string }> }) => {
      pipelineProcessCalls += 1;
      return {
        ...body,
        messages: [{ ...body.messages[0], content: `${body.messages[0]!.content}${injectedText}` }, ...body.messages.slice(1)],
      };
    },
  }),
}));

const poolRow: InstanceUpstreamRow = {
  group_id: "pool-codex", group_type: "custom", name: "Codex pool", agents: ["codex"], enabled: true,
  mode: "subscription_pool", team_id: "team-a", base_url: "", api_key: "", model_id: "",
};
const account: PoolAccount = {
  account_id: "a", group_id: "pool-codex", provider: "codex", provider_account_id: "chatgpt-a",
  status: "active", enabled: true, access_token: "secret-token-a", token_expires_at: NOW + 5 * 3_600_000,
  usage: { windows: [] }, exhausted_until: null,
};

const sse = () => new Response(
  'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
  { status: 200, headers: { "content-type": "text/event-stream" } },
);

interface Sent { url: string; headerNames: string[]; headers: Record<string, string>; body: string }

function stubFetch(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as URL).toString();
    if (url === `${CORE_URL}/v3/meta/auth/verify`) {
      return new Response(JSON.stringify({ code: 0, data: { valid: true, user: { user_id: "usr-pool" } } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith(CORE_URL)) {
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!url.startsWith(CHATGPT)) {
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const headers = init?.headers as Record<string, string>;
    sent.push({ url, headerNames: Object.keys(headers), headers, body: String(init?.body) });
    return sse();
  });
  return sent;
}

// Spacing, number forms and escapes that `JSON.stringify` would not reproduce.
const developerBase = '{"type":"message","role":"developer","content":[{"type":"input_text","text":"base \\u00e9"}]}';
const contextUser = '{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\\n</environment_context>"}]}';
const turnUser = '{"type":"message","role":"user","content":[{"type":"input_text","text":"say \\"input\\": [ ]"}]}';
const rawBody = (extra = "") =>
  `{ "model" : "gpt-5-codex" ,"temperature":1.0, "store" : false,${extra} "input" :\n[ {"type":"additional_tools","role":"developer","tools":[]},\n ${developerBase},\n ${contextUser},\n ${turnUser} ] , "stream":true }`;

const rawHeaders = [
  "Host", "proxy.test", "Accept", "text/event-stream", "Authorization", "Bearer sk-mem-user",
  "Originator", "codex_cli_rs", "Session-Id", SESSION, "Tailscale-User-Login", "a@b.c",
  "X-Forwarded-For", "1.2.3.4", "Content-Type", "application/json", "Chatgpt-Account-Id", "client-acct", "Zeta", "last",
];

async function post(body: string, headers = rawHeaders) {
  const h = new Headers();
  for (let i = 0; i < headers.length; i += 2) h.append(headers[i]!, headers[i + 1]!);
  const config = makeConfig();
  config.sessionInit = { ...(config.sessionInit ?? {}), enabled: true } as typeof config.sessionInit;
  config.injection = { ...(config.injection ?? {}), enabled: true, injectors: ["skill"] } as typeof config.injection;
  const res = await makeApp(config).request(
    `/codex/${SPACE}/v1/responses`, { method: "POST", headers: h, body }, { incoming: { rawHeaders: headers } },
  );
  await res.text();
  expect(res.status).toBe(200);
}

beforeEach(() => {
  resetPoolState();
  __primeCacheForTests(SPACE, [poolRow]);
  __primeAccountCacheForTests(SPACE, { thresholdPct: 95, accounts: [account] });
  injectedText = "";
  pipelineProcessCalls = 0;
  for (const method of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("codex pool request passthrough", () => {
  it("sends the client's body bytes when nothing is injected", async () => {
    const sent = stubFetch();
    const body = rawBody();
    await post(body);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toBe(body);
  });

  it("adds one developer message after the contextual user message and keeps every other byte", async () => {
    const sent = stubFetch();
    injectedText = "MEMORY-BLOCK";
    const body = rawBody();
    await post(body);
    const text = sent[0]!.body;
    const parsed = JSON.parse(text) as { input: Array<Record<string, unknown>> };
    expect(parsed.input).toHaveLength(5);
    expect(parsed.input[3]).toMatchObject({ type: "message", role: "developer" });
    expect(JSON.stringify(parsed.input[3])).toContain("MEMORY-BLOCK");
    const item = JSON.stringify(parsed.input[3]);
    expect(text).toBe(body.replace(`\n ${turnUser}`, `\n ${item},${turnUser}`));
  });

  it("does not add the block or run the injection pipeline for a request that continues a response", async () => {
    const sent = stubFetch();
    injectedText = "MEMORY-BLOCK";
    const body = `{"model":"gpt-5-codex","previous_response_id":"resp_1","input":[ ${turnUser} ],"stream":true}`;
    await post(body);
    expect(sent[0]!.body).toBe(body);
    expect(pipelineProcessCalls).toBe(0);
  });

  it("runs the injection pipeline and adds the block for a request that names a previous response and carries the whole context", async () => {
    const sent = stubFetch();
    injectedText = "MEMORY-BLOCK";
    const body = rawBody().replace('"store" : false,', '"store" : false, "previous_response_id":"resp_warm",');
    await post(body);
    expect(pipelineProcessCalls).toBe(1);
    const parsed = JSON.parse(sent[0]!.body) as { input: Array<Record<string, unknown>> };
    expect(parsed.input).toHaveLength(5);
    expect(JSON.stringify(parsed.input[3])).toContain("MEMORY-BLOCK");
  });

  it("keeps the client's header order and replaces only the credentials", async () => {
    const sent = stubFetch();
    await post(rawBody());
    expect(sent[0]!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(sent[0]!.headerNames).toEqual(["accept", "authorization", "originator", "session-id", "content-type", "chatgpt-account-id", "zeta"]);
    expect(sent[0]!.headers["authorization"]).toBe("Bearer secret-token-a");
    expect(sent[0]!.headers["chatgpt-account-id"]).toBe("chatgpt-a");
    expect(sent[0]!.headers["originator"]).toBe("codex_cli_rs");
  });

  it("adds chatgpt-account-id last when the client sent none, and never forwards front-door headers", async () => {
    const sent = stubFetch();
    const without = rawHeaders.filter((_, i) => ![16, 17].includes(i));
    await post(rawBody(), without);
    expect(sent[0]!.headerNames).toEqual(["accept", "authorization", "originator", "session-id", "content-type", "zeta", "chatgpt-account-id"]);
    expect(sent[0]!.headerNames.some((n) => n.startsWith("tailscale-") || n.startsWith("x-forwarded") || n.startsWith("x-tdai"))).toBe(false);
  });

  it("does not rename the model", async () => {
    const sent = stubFetch();
    await post(rawBody());
    expect(JSON.parse(sent[0]!.body).model).toBe("gpt-5-codex");
  });
});
