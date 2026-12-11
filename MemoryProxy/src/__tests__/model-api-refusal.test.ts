/**
 * With `modelApiDisabled` on, every route that sends a prompt to a provider answers 403 in the error
 * shape of its client, before the identity lookup, the injection and any network call. Routes that
 * call no provider are not changed. With the setting off, nothing changes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildConfig } from "../config.js";
import { MODEL_API_REFUSAL_MESSAGE, resetModelApiRefusalLogState } from "../model-api-refusal.js";
import { createApp } from "../server.js";
import { resetPoolRefusalLogState } from "../subscription-pool/pool-refusal.js";
import { makeConfig, resetPoolState } from "../subscription-pool/__tests__/test-harness.js";
import type { ProxyConfig } from "../types.js";

const SPACE = "sp-off";
const KEY = "sk-mem-secretkey123";
const AUTH = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

type Format = "anthropic" | "openai" | "google";
interface ModelRoute { method: string; path: string; format: Format }

const post = (p: string, format: Format): ModelRoute => ({ method: "POST", path: p, format });

/** Every kind of model route of the router, one row per distinct handler and path shape. */
const MODEL_ROUTES: ModelRoute[] = [
  // Anthropic messages and count_tokens
  post("/v1/messages", "anthropic"),
  post("/v1/messages/count_tokens", "anthropic"),
  post(`/claude-code/${SPACE}/v1/messages`, "anthropic"),
  post(`/claude-code/${SPACE}/v1/messages/count_tokens`, "anthropic"),
  post(`/dsh/${SPACE}/v1/messages`, "anthropic"),
  post(`/dsh/${SPACE}/v1/messages/count_tokens`, "anthropic"),
  post(`/proxy/${SPACE}/v1/messages`, "anthropic"),
  post(`/proxy/${SPACE}/v1/messages/count_tokens`, "anthropic"),
  post("/claude-code/v1/messages", "anthropic"),
  post(`/direct/${SPACE}/v1/messages`, "anthropic"),
  // OpenAI chat completions and the utility endpoints
  post(`/codebuddy/${SPACE}/v1/chat/completions`, "openai"),
  post(`/opencode/${SPACE}/v1/chat/completions`, "openai"),
  post(`/dsh/${SPACE}/chat/completions`, "openai"),
  post(`/omp/${SPACE}/chat/completions`, "openai"),
  post("/codebuddy/v1/chat/completions", "openai"),
  post(`/proxy/${SPACE}/v1/chat/completions`, "openai"),
  post("/v1/embeddings", "openai"),
  post("/v1/completions", "openai"),
  post("/v1/moderations", "openai"),
  post(`/codebuddy/${SPACE}/v1/embeddings`, "openai"),
  post(`/direct/${SPACE}/v1/chat/completions`, "openai"),
  // Responses (HTTP), Codex and WorkBuddy and the multi-source agents
  post(`/codex/${SPACE}/v1/responses`, "openai"),
  post(`/codex/${SPACE}/responses`, "openai"),
  post(`/codex/${SPACE}/v1/responses/compact`, "openai"),
  post(`/codex/${SPACE}/memories/trace_summarize`, "openai"),
  post(`/codex/${SPACE}/realtime/calls`, "openai"),
  post(`/workbuddy/${SPACE}/v1/responses`, "openai"),
  post(`/workbuddy/${SPACE}/responses/compact`, "openai"),
  post(`/proxy/${SPACE}/v1/responses`, "openai"),
  post(`/proxy/${SPACE}/responses/compact`, "openai"),
  post(`/omp/${SPACE}/v1/responses`, "openai"),
  post(`/hermes/${SPACE}/responses`, "openai"),
  // AntiGravity: generate, stream and the model list
  post(`/antigravity/${SPACE}/${KEY}/v1beta/models/gemini-x:streamGenerateContent?alt=sse`, "google"),
  post(`/antigravity/${SPACE}/${KEY}/v1beta/models/gemini-x:generateContent`, "google"),
  post(`/antigravity/${SPACE}/analyse/${KEY}/v1beta/models/gemini-x:generateContent`, "google"),
  post(`/antigravity/${SPACE}/${KEY}/memory-off/v1beta/models/gemini-x:generateContent`, "google"),
  { method: "GET", path: `/antigravity/${SPACE}/${KEY}/v1/models`, format: "google" },
  { method: "GET", path: `/antigravity/${SPACE}/${KEY}/v1beta/models`, format: "google" },
  // The passthrough takes any method.
  { method: "GET", path: `/direct/${SPACE}/v1/models`, format: "openai" },
  { method: "PUT", path: `/direct/${SPACE}/v1/anything`, format: "openai" },
  // Any other POST path ends in the chat catch-all.
  post("/some/unknown/path", "openai"),
];

/** Routes that call no provider. None may answer with the refusal. */
const KEPT_ROUTES: Array<{ method: string; path: string; expectStatus?: number }> = [
  { method: "GET", path: "/health", expectStatus: 200 },
  { method: "GET", path: "/whoami?key=abc", expectStatus: 200 },
  { method: "GET", path: "/setup/hooks.sh", expectStatus: 200 },
  { method: "GET", path: "/setup/hook.sh", expectStatus: 200 },
  { method: "GET", path: `/claude-code/${SPACE}/v3/hook/manifest`, expectStatus: 200 },
  { method: "POST", path: `/claude-code/${SPACE}/v3/hook/report` },
  { method: "POST", path: `/claude-code/${SPACE}/v3/hook/recall` },
  { method: "POST", path: "/v1/devices/recall" },
  { method: "POST", path: "/skill-bridge/v3/skill/search" },
  { method: "POST", path: "/memory-bridge/v3/atomic/search" },
  { method: "POST", path: "/subscription-bridge/status" },
  { method: "POST", path: "/v3/session/refresh-cache" },
  { method: "POST", path: "/v3/session/force-archive-skill" },
  { method: "POST", path: "/v3/instance/proxy-destroy" },
  { method: "GET", path: "/v3/admin/rate-limits" },
  { method: "GET", path: "/v3/admin/model-aliases" },
  { method: "GET", path: "/v3/admin/hook-recall-log" },
  { method: "ALL", path: "/pi/sp/x", expectStatus: 410 },
  // The model list is built locally from the price table.
  { method: "GET", path: `/codebuddy/${SPACE}/v1/models` },
];

function disabled(): ProxyConfig {
  const config = makeConfig();
  config.modelApiDisabled = true;
  return config;
}

describe("model API switch", () => {
  let logs: string[];
  let fetchCalls: string[];
  beforeEach(() => {
    resetPoolState();
    resetPoolRefusalLogState();
    resetModelApiRefusalLogState();
    logs = [];
    fetchCalls = [];
    for (const method of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
    }
    // Any network call is recorded and fails: a refused request must make none, not even an auth call.
    vi.stubGlobal("fetch", async (input: unknown) => {
      fetchCalls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url);
      return new Response("{}", { status: 500 });
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const send = (config: ProxyConfig, r: { method: string; path: string }) =>
    createApp(config).request(r.path, {
      method: r.method === "ALL" ? "GET" : r.method,
      headers: AUTH,
      body: r.method === "POST" || r.method === "PUT" ? JSON.stringify({ model: "m", messages: [], input: [] }) : undefined,
    });

  describe("on", () => {
    it.each(MODEL_ROUTES.map((r) => [`${r.method} ${r.path.replace(KEY, "<key>")}`, r] as const))(
      "refuses %s with 403 in the error shape of its client and makes no network call",
      async (_name, route) => {
        const res = await send(disabled(), route);
        expect(res.status).toBe(403);
        expect(res.headers.get("content-type")).toContain("application/json");
        const body = await res.json() as Record<string, any>;
        if (route.format === "anthropic") {
          expect(body).toEqual({ type: "error", error: { type: "permission_error", message: MODEL_API_REFUSAL_MESSAGE } });
        } else if (route.format === "openai") {
          expect(body).toEqual({ error: { type: "permission_error", code: "plugin_update_required", message: MODEL_API_REFUSAL_MESSAGE } });
        } else {
          expect(body).toEqual({ error: { code: 403, status: "PERMISSION_DENIED", message: MODEL_API_REFUSAL_MESSAGE } });
        }
        expect(fetchCalls).toEqual([]);
      },
    );

    it("tells the user to update the plugin", () => {
      expect(MODEL_API_REFUSAL_MESSAGE).toBe(
        "Agent Memory: the proxy no longer serves model requests. "
        + "Update the Agent Memory plugin in Paseo (Plugins → Agent Memory → Update), then restart the tool.",
      );
    });

    it.each(KEPT_ROUTES.map((r) => [`${r.method} ${r.path}`, r] as const))(
      "does not refuse %s",
      async (_name, route) => {
        const res = await send(disabled(), route);
        const text = await res.text();
        expect(text).not.toContain(MODEL_API_REFUSAL_MESSAGE);
        if (route.expectStatus) expect(res.status).toBe(route.expectStatus);
        expect(logs.join("\n")).not.toContain("[model-api-refusal]");
      },
    );

    it("refuses the cost-guard and analyse marker routes when the markers are on", async () => {
      const config = disabled();
      config.costGuard = { ...config.costGuard, markerOptIn: true };
      config.injection = { ...config.injection, assetReflection: { ...(config.injection?.assetReflection ?? {}), markerOptIn: true } } as ProxyConfig["injection"];
      for (const [p, format] of [
        [`/claude-code/${SPACE}/cost-guard/v1/messages`, "anthropic"],
        [`/codebuddy/${SPACE}/cost-guard/pre/v1/chat/completions`, "openai"],
        [`/codex/${SPACE}/cost-guard/responses`, "openai"],
        [`/proxy/${SPACE}/analyse/v1/responses`, "openai"],
        [`/claude-code/${SPACE}/analyse/v1/messages`, "anthropic"],
      ] as const) {
        const res = await send(config, { method: "POST", path: p });
        expect(res.status, p).toBe(403);
        const body = await res.json() as Record<string, any>;
        expect(JSON.stringify(body), p).toContain(MODEL_API_REFUSAL_MESSAGE);
        expect(body.type === "error", p).toBe(format === "anthropic");
      }
      expect(fetchCalls).toEqual([]);
    });

    it("keeps the hermes probe answer when model sources serve it locally", async () => {
      const config = disabled();
      config.modelSources = { enabled: true };
      const res = await send(config, { method: "POST", path: `/hermes/${SPACE}/api/show` });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(MODEL_API_REFUSAL_MESSAGE);
    });

    it("writes one log line per user and client in a window, with the route, and never a key", async () => {
      const app = createApp(disabled());
      for (let i = 0; i < 4; i++) {
        await app.request(`/claude-code/${SPACE}/v1/messages`, { method: "POST", headers: AUTH, body: "{}" });
      }
      await app.request(`/codex/${SPACE}/v1/responses`, { method: "POST", headers: AUTH, body: "{}" });
      await app.request(`/antigravity/${SPACE}/${KEY}/v1beta/models/g:generateContent`, { method: "POST", body: "{}" });
      const lines = logs.filter((l) => l.includes("[model-api-refusal]"));
      expect(lines).toHaveLength(3);
      expect(lines[0]).toMatch(/user=[0-9a-f]{8} client=claude-code route=POST \/claude-code\/sp-off\/v1\/messages/);
      expect(lines[1]).toMatch(/client=codex /);
      expect(lines[2]).toMatch(/client=antigravity route=POST \/antigravity\/\*/);
      expect(logs.join("\n")).not.toContain(KEY);
    });
  });

  describe("off", () => {
    it.each([
      ["unset", undefined],
      ["false", false],
    ])("does not refuse a model route when the setting is %s", async (_label, value) => {
      const config = makeConfig();
      if (value !== undefined) config.modelApiDisabled = value;
      for (const route of [`/claude-code/${SPACE}/v1/messages`, `/codex/${SPACE}/v1/responses`, "/some/unknown/path"]) {
        const res = await send(config, { method: "POST", path: route });
        expect(await res.text()).not.toContain(MODEL_API_REFUSAL_MESSAGE);
      }
      expect(logs.join("\n")).not.toContain("[model-api-refusal]");
    });
  });
});

describe("modelApiDisabled setting", () => {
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
    return buildConfig({ configFile: file }).modelApiDisabled;
  };

  it("is off by default, and reads the YAML value or the environment variable", () => {
    vi.stubEnv("MODEL_API_DISABLED", "");
    expect(build("")).toBe(false);
    expect(build('modelApiDisabled: "true"\n')).toBe(true);
    expect(build("modelApiDisabled: true\n")).toBe(true);
    expect(build('modelApiDisabled: "false"\n')).toBe(false);
    vi.stubEnv("MODEL_API_DISABLED", "true");
    expect(build("")).toBe(true);
    expect(build('modelApiDisabled: "false"\n')).toBe(false);
  });

  it("stops the start on any other value", () => {
    expect(() => build('modelApiDisabled: "yes"\n')).toThrow(/modelApiDisabled/);
  });
});
