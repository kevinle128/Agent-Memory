/**
 * The settings of the steps that call a model of a model source: the skill judge, the split, the pair question and the grouping of
 * problems. Backend independent: the sqlite and mongodb test files each call it with their own store factory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as http from "node:http";
import type { IMetadataStore } from "./interface.js";
import { MetadataService } from "../service/metadata-service.js";
import { SKILL_MODEL_STEPS } from "../../skill-judge/model-steps.js";
import { ConfigParamService } from "../service/config-param-service.js";
import { loadDefaultRegistry } from "../config/param-registry.js";
import { handleV3MetaRoute } from "../router/v3-meta-router.js";
import type { SourceModelEntry, SupportedAgent } from "../types.js";

const AGENTS: SupportedAgent[] = [{ agent_source: "claude-code", protocol: "anthropic", display_name: "Claude Code" }];
const KEY = "sk-provider-secret-1234";
const BASE = "https://api.example.test";
const ANSWER = "PROVIDER-SAID-THIS";
/** An answer that the test of each step accepts. */
const RIGHT = {
  skill_judge: JSON.stringify({ goal: "yes", follow: "full", note: "Every step was done.", evidence: ["t1"] }),
  skill_split: JSON.stringify({ tasks: [{ label: "a", segments: ["t1-t6"], parent_task: "", status: "done", pattern: "execution", work_kind: "work" }] }),
  skill_pair: '{"pair_0": "rather yes"}',
  skill_group: '{"same": "new"}',
  skill_author: JSON.stringify({ result: "none", reason: "Không có nguyên nhân chung." }),
};
/** What differs between the settings: the route and the start model. */
const SETTINGS = [
  { name: "skill_judge", path: "skill-judge", start: "claude-sonnet-5-6", stop: "judge" },
  { name: "skill_split", path: "skill-split", start: "claude-haiku-5-5", stop: "model" },
  { name: "skill_pair", path: "skill-pair", start: "claude-haiku-5-5", stop: "pair" },
  { name: "skill_group", path: "skill-group", start: "claude-haiku-5-5", stop: "group" },
  { name: "skill_author", path: "skill-author", start: "claude-opus-5-6", stop: "author" },
] as const;
/** Their stops come from a run of the search, so their reasons have the words of the search. */
const SEARCH_STEPS: Record<string, string> = {
  skill_split: "model_call_failed status=401 provider=other step=split",
  skill_pair: "model_call_failed status=401 provider=other step=judge",
};
const LEVEL = "medium";
const ANTHROPIC_LEVELS = ["default", "low", "medium", "high", "xhigh", "max"];
const OPENAI_LEVELS = ["default", "low", "medium", "high", "xhigh"];

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: any;
}

/** A reply of the format that the address of the call asks for. */
const reply = (url: string, text: string): Response => {
  if (url.endsWith("/chat/completions")) return Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
  if (url.endsWith("/responses")) return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] });
  return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text }] });
};

function model(id: string, over: Partial<SourceModelEntry> = {}): SourceModelEntry {
  return { id, display_name: id, enabled: true, available: true, first_seen_at: "2026-01-01T00:00:00.000Z", last_seen_at: "2026-01-01T00:00:00.000Z", ...over };
}

const JEV = { source_group_id: "jev", model: "JEV" };
const DECISION_URL = `${BASE}/v1/systemone`;

/** JEV as the choice of the pair question: it is no model source, its address and key stay in its own card. */
function runJevChoiceContract(
  backend: string,
  makeStore: () => Promise<IMetadataStore>,
  closeStore: (store: IMetadataStore) => Promise<void>,
  logLines: () => string[],
): void {
  describe(`the JEV choice of the pair question: ${backend}`, () => {
    let store: IMetadataStore;
    let svc: MetadataService;
    let key: string;
    let probes: { url: string; model: string }[];
    let probeReply: () => Response | Promise<Response>;
    let sourceCalls: number;
    let replies: string[];
    let routerLogs: string[];
    let ended: string[];
    let stop: { step: string; reason: string; since: number; nextAt: number } | undefined;

    const probeOk = () => Response.json({ model: "jev-test", answers: { probe: { type: "one_choice", choice: "ok" } } });

    beforeEach(async () => {
      store = await makeStore();
      await store.init?.();
      svc = new MetadataService(store, "default");
      svc.setConfigParamService(new ConfigParamService(store, loadDefaultRegistry()));
      probes = [];
      probeReply = probeOk;
      sourceCalls = 0;
      replies = [];
      routerLogs = [];
      ended = [];
      stop = undefined;
      svc.setDecisionProviderFetcher((async (url: unknown, init?: RequestInit) => {
        probes.push({ url: String(url), model: (JSON.parse(String(init?.body)) as { model: string }).model });
        return probeReply();
      }) as typeof fetch);
      svc.setSubscriptionPoolHooks({
        sourceFetch: async () => {
          sourceCalls++;
          return Response.json({});
        },
      });
      svc.setSkillAnalysisHooks({ stopOf: (m) => (m === "pair" ? stop : undefined), endStop: (m) => void ended.push(m) });
      const admin = await store.createUser({ auth_provider: "local", external_id: "admin", username: "admin", user_type: "system_admin" });
      key = (await store.getDefaultUserKey(admin.user_id))!.key_value;
    });

    afterEach(async () => {
      for (const line of [...replies, ...routerLogs, ...logLines()]) {
        expect(line).not.toContain(KEY);
        expect(line).not.toContain(ANSWER);
      }
      // The client of JEV logs its host, as for a save of its card; no answer holds it.
      for (const line of replies) expect(line).not.toContain("api.example.test");
      await closeStore(store);
    });

    async function post(path: string, body: unknown, at = "skill-pair"): Promise<Reply> {
      let reply: Reply | undefined;
      const log = (...args: unknown[]) => routerLogs.push(JSON.stringify(args));
      await handleV3MetaRoute(
        { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": key } } as unknown as http.IncomingMessage,
        {} as http.ServerResponse,
        `/v3/meta/${at}/${path}`,
        "POST",
        async <T>() => body as T,
        (_res, status, payload) => void (reply = { status, body: payload as Reply["body"] }),
        { getMetadataService: () => svc, logger: { debug: log, info: log, warn: log, error: log }, getSupportedAgents: () => AGENTS },
      );
      replies.push(JSON.stringify(reply));
      return reply!;
    }

    const choose = () => post("update", JEV);
    const get = async () => (await post("get", {})).body.data;
    const addJev = (over: Record<string, unknown> = {}) =>
      store.createInstanceUpstreamGroup({
        group_type: "decision", name: "jev", agents: [], enabled: true, mode: "custom_unified", base_url: DECISION_URL, api_key: KEY,
        model_id: "jev-latest", ...over,
      } as never);
    const removeJev = async (group_id: string) => void (await store.deleteInstanceUpstreamGroup({ group_id }));
    const storedValue = async () => (await store.getConfigParam("global", null, "skill_pair", "setting"))?.param_value;
    const nothingStored = async () => expect(await storedValue()).toBeUndefined();

    it("saves JEV with one probe and no call to a model source", async () => {
      await addJev();
      const res = await choose();
      expect(res.status).toBe(200);
      const saved = { configured: true, source_group_id: "jev", source_name: "JEV", model: "JEV", problem: null };
      expect(res.body.data).toMatchObject(saved);
      expect(await get()).toEqual(res.body.data);
      expect(probes).toEqual([{ url: DECISION_URL, model: "jev-latest" }]);
      expect(sourceCalls).toBe(0);
      expect(JSON.parse((await storedValue())!)).toMatchObject({ source_group_id: "jev", model: "JEV" });
      expect(await svc.skillPairRuntime()).toBe("jev");
      expect(ended).toEqual(["pair"]);
    });

    it.each<[string, Record<string, unknown> | null]>([["no row", null], ["a row that is off", { enabled: false }], ["a row without a key", { api_key: "" }]])(
      "refuses JEV with %s, without a call",
      async (_case, over) => {
        if (over) await addJev(over);
        const res = await choose();
        expect(res.body.message).toMatch(/^DECISION_PROVIDER_NOT_CONFIGURED: /);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(probes).toEqual([]);
        await nothingStored();
      },
    );

    it.each([[401, "auth"], [403, "auth"], [402, "quota_exhausted"], [500, "other"], [429, "other"]] as const)(
      "stores nothing when the probe ends with %s, and says only the kind",
      async (status, kind) => {
        await addJev();
        probeReply = () => new Response(ANSWER, { status });
        const res = await choose();
        expect(res.body.message).toBe(`SKILL_JUDGE_REJECTED: ${kind}`);
        expect(probes).toHaveLength(1);
        expect(ended).toEqual([]);
        await nothingStored();
      },
    );

    it("refuses a row that was turned off while the probe ran", async () => {
      const row = await addJev();
      probeReply = async () => {
        await store.toggleInstanceUpstreamGroup({ group_id: row.group_id, enabled: false });
        return probeOk();
      };
      expect((await choose()).body.message).toMatch(/^DECISION_PROVIDER_NOT_CONFIGURED: /);
      await nothingStored();
    });

    it.each(["skill-judge", "skill-split", "skill-group"])("is no choice of %s", async (path) => {
      await addJev();
      const res = await post("update", JEV, path);
      expect(res.body.message).toMatch(/^SOURCE_NOT_FOUND: /);
      expect(probes).toEqual([]);
    });

    it("stays the choice when the JEV card is removed and added again", async () => {
      const row = await addJev();
      await choose();
      await removeJev(row.group_id);
      expect(await get()).toMatchObject({ source_group_id: "jev", model: "JEV", problem: "source_missing" });
      await addJev({ model_id: "jev-next" });
      expect(await get()).toMatchObject({ source_group_id: "jev", model: "JEV", problem: null });
      expect(await svc.skillPairRuntime()).toBe("jev");
    });

    it.each<[string, string | undefined, boolean, string]>([
      ["is off", undefined, false, "source_off"],
      ["has no key any more", undefined, true, "source_off"],
      ["was turned off after a refused key", "provider_missing status=401 provider=jev step=judge", false, "auth"],
    ])("reports a card that %s", async (_case, reason, keyless, problem) => {
      const row = await addJev();
      await choose();
      if (keyless) await store.updateInstanceUpstreamGroup({ group_id: row.group_id, expected_group_type: "decision", api_key: "" } as never);
      else await store.toggleInstanceUpstreamGroup({ group_id: row.group_id, enabled: false });
      stop = reason ? { step: "judge", reason, since: 0, nextAt: 0 } : undefined;
      expect((await get()).problem).toBe(problem);
    });

    it.each([
      ["provider_quota status=429 provider=jev step=judge", "limited"],
      ["provider_quota status=429 provider=other step=judge", "quota"],
      ["http_503 status=503 provider=jev step=judge", "unreachable"],
    ])("reports the stop %s as %s", async (reason, problem) => {
      await addJev();
      await choose();
      stop = { step: "judge", reason, since: 0, nextAt: 0 };
      expect((await get()).problem).toBe(problem);
    });
  });
}

export function runSkillJudgeSettingContract(
  backend: string,
  makeStore: () => Promise<IMetadataStore>,
  closeStore: (store: IMetadataStore) => Promise<void>,
  logLines: () => string[] = () => [],
): void {
  runJevChoiceContract(backend, makeStore, closeStore, logLines);
  describe.each(SETTINGS)(`$name setting: ${backend}`, ({ name, path: route, start, stop: stopKey }) => {
    const DEFAULT = { configured: false, source_group_id: "", source_name: null, model: start, thinking: LEVEL, problem: null };
    const ok = (call: Call) => reply(call.url, RIGHT[name]);
    const [other] = SETTINGS.filter((s) => s.name !== name);
    let store: IMetadataStore;
    let svc: MetadataService;
    let calls: Call[];
    let responder: (call: Call) => Response | Promise<Response>;
    let keys: { admin: string; member: string; teamAdmin: string };
    let routerLogs: string[];
    let replies: string[];

    async function userKey(username: string, userType?: "system_admin") {
      const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
      return { user_id: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
    }

    beforeEach(async () => {
      store = await makeStore();
      await store.init?.();
      svc = new MetadataService(store, "default");
      svc.setConfigParamService(new ConfigParamService(store, loadDefaultRegistry()));
      calls = [];
      routerLogs = [];
      replies = [];
      responder = ok;
      svc.setSubscriptionPoolHooks({
        sourceFetch: async (url, init) => {
          const call = { url: String(url), headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) };
          calls.push(call);
          return responder(call);
        },
      });
      const admin = await userKey("admin", "system_admin");
      const member = await userKey("member");
      const teamAdmin = await userKey("team-admin");
      await store.createTeam({ team_id: "team-a", name: "team a", owner_user_id: teamAdmin.user_id });
      await store.addTeamMember({ team_id: "team-a", user_id: teamAdmin.user_id, role: "admin" });
      keys = { admin: admin.key, member: member.key, teamAdmin: teamAdmin.key };
    });

    afterEach(async () => {
      // Every answer and log line of a test is checked, whatever the test did.
      for (const line of [...replies, ...routerLogs, ...logLines()]) {
        expect(line).not.toContain(KEY);
        expect(line).not.toContain("api.example.test");
        expect(line).not.toContain(ANSWER);
      }
      await closeStore(store);
    });

    async function post(path: string, key: string | null, body: unknown, at: string = route): Promise<Reply> {
      const headers: Record<string, string> = { "x-tdai-service-id": "default" };
      if (key) headers["x-tdai-user-key"] = key;
      let reply: Reply | undefined;
      const log = (...args: unknown[]) => routerLogs.push(JSON.stringify(args));
      await handleV3MetaRoute(
        { headers } as unknown as http.IncomingMessage,
        {} as http.ServerResponse,
        `/v3/meta/${at}/${path}`,
        "POST",
        async <T>() => body as T,
        (_res, status, payload) => {
          reply = { status, body: payload as Reply["body"] };
        },
        { getMetadataService: () => svc, logger: { debug: log, info: log, warn: log, error: log }, getSupportedAgents: () => AGENTS },
      );
      // A path without a route gives no answer at all.
      if (reply) replies.push(JSON.stringify(reply));
      return reply!;
    }

    const get = async () => (await post("get", keys.admin, {})).body.data;
    const update = (source_group_id: string, over: Record<string, string> = {}) =>
      post("update", keys.admin, { source_group_id, model: "model-a", ...over });

    async function source(name: string, over: Record<string, unknown> = {}): Promise<string> {
      const row = await store.createInstanceUpstreamGroup({
        group_type: "custom",
        name,
        mode: "custom_unified",
        base_url: BASE,
        api_key: KEY,
        enabled: true,
        source_name: name,
        source_provider: "deepseek",
        source_formats: ["anthropic-messages"],
        source_agents: [],
        source_enabled: true,
        source_models: [model("model-a"), model("model-off", { enabled: false }), model("model-gone", { available: false })],
        ...over,
      } as never);
      return row.group_id;
    }

    const change = (group_id: string, patch: Record<string, unknown>) =>
      store.updateInstanceUpstreamGroup({ group_id, expected_group_type: "custom", ...patch } as never);
    const storedValue = async () => (await store.getConfigParam("global", null, name, "setting"))?.param_value;
    const storeValue = (param_value: string) =>
      store.upsertConfigParam({ scope: "global", user_id: null, module: name, param_name: "setting", param_value, description: "d" });

    it("refuses no key, a member and a team admin on all its routes", async () => {
      const group = await source("api-a");
      const routes = [["get", {}], ["update", { source_group_id: group, model: "model-a" }]] as const;
      for (const [path, body] of routes) {
        expect((await post(path, null, body)).status).toBe(401);
        expect((await post(path, keys.member, body)).status).toBe(403);
        expect((await post(path, keys.teamAdmin, body)).status).toBe(403);
      }
      expect(calls).toHaveLength(0);
      expect(await storedValue()).toBeUndefined();
    });

    it("answers the default while nothing was saved", async () => {
      expect(await get()).toEqual({ ...DEFAULT, levels: {} });
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "missing", model: start });
      expect(await svc.skillModelRuntime(name)).toBeNull();
    });

    it("gives a database that exists the default at the start, and keeps a stored value", async () => {
      await source("api-a");
      expect(await storedValue()).toBeUndefined();
      const registry = loadDefaultRegistry();
      const init = () => new ConfigParamService(store, registry).initDefaults(registry);
      await init();
      expect(JSON.parse((await storedValue())!)).toMatchObject({ source_group_id: "", model: start, thinking: LEVEL });
      await storeValue(JSON.stringify({ enabled: true, source_group_id: "g-1", model: "m", thinking: "low" }));
      await init();
      expect(JSON.parse((await storedValue())!).source_group_id).toBe("g-1");
    });

    it("answers the start values while no source was saved, whatever the stored row holds, and leaves the row", async () => {
      const row = name === "skill_judge"
        ? '{"enabled":false,"source_group_id":"","model":"claude-haiku-5-5","thinking":"high"}'
        : '{"enabled":true,"source_group_id":"","model":"claude-haiku-5-5","thinking":"medium"}';
      await storeValue(row);
      const registry = loadDefaultRegistry();
      await new ConfigParamService(store, registry).initDefaults(registry);
      expect(await storedValue()).toBe(row);
      expect(await get()).toEqual({ ...DEFAULT, levels: {} });
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "missing", model: start });
      const group = await source("api-a");
      expect((await update(group)).status).toBe(200);
      expect(JSON.parse((await storedValue())!)).toEqual({ enabled: true, source_group_id: group, model: "model-a", thinking: LEVEL });
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "ready", model: "model-a" });
    });

    it.each(["{", "null", "[]", '"text"', '{"model":"m"}'])("treats the unreadable stored value %s as not configured", async (value) => {
      await storeValue(value);
      expect(await get()).toEqual({ ...DEFAULT, levels: {} });
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "missing", model: start });
    });

    it("saves with exactly one test call of the step, with no text of a session", async () => {
      const group = await source("api-a");
      const limit = vi.spyOn(AbortSignal, "timeout");
      const res = await update(group);
      expect(limit).toHaveBeenCalledWith(45_000);
      limit.mockRestore();
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        configured: true, source_group_id: group, source_name: "api-a", model: "model-a", thinking: LEVEL,
        problem: null, levels: { [group]: ANTHROPIC_LEVELS },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(`${BASE}/v1/messages`);
      const test = SKILL_MODEL_STEPS[name].test();
      expect(calls[0]!.body).toMatchObject({ model: "model-a", output_config: { effort: LEVEL }, system: test.system, messages: [{ role: "user", content: test.user }] });
      expect(await get()).toEqual(res.body.data);
      expect(JSON.parse((await storedValue())!)).toEqual({ enabled: true, source_group_id: group, model: "model-a", thinking: LEVEL });
    });

    it.each(["anthropic-messages", "openai-chat", "openai-responses"])("asks a source of the format %s and saves its readable answer", async (format) => {
      const group = await source("api-a", { source_formats: [format], source_models: [model("invented-model")] });
      expect((await update(group, { model: "invented-model" })).body.data).toMatchObject({ model: "invented-model", thinking: LEVEL });
      expect(calls).toHaveLength(1);
    });

    it.each(["OK", ANSWER, "{}", '{"tasks":[]}'])("refuses the answer %s and stores nothing", async (text) => {
      const group = await source("api-a");
      responder = (call) => reply(call.url, text);
      const res = await update(group);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe("SKILL_JUDGE_REJECTED: bad_form");
      expect(calls).toHaveLength(1);
      expect(await storedValue()).toBeUndefined();
    });

    const refused = () => new Response(`output_config.effort: ${ANSWER}`, { status: 400 });

    it.each([
      ["anthropic-messages", "output_config", "output_config.effort", { effort: LEVEL }],
      ["openai-chat", "reasoning_effort", "reasoning_effort", LEVEL],
      ["openai-responses", "reasoning", "reasoning.effort", { effort: LEVEL }],
    ])("asks a source of the format %s once more without a level when it refuses the level, and stores default", async (format, field, named, sent) => {
      const group = await source("api-a", { source_formats: [format] });
      responder = (call) => (call.body[field] ? new Response(`${named}: ${ANSWER}`, { status: 400 }) : ok(call));
      expect((await update(group)).body.data.thinking).toBe("default");
      expect(calls.map((c) => c.body[field])).toEqual([sent, undefined]);
      expect(JSON.parse((await storedValue())!).thinking).toBe("default");
      expect(await svc.skillModelRuntime(name)).toMatchObject({ level: "default" });
    });

    it("stores nothing when the second call is refused too", async () => {
      const group = await source("api-a");
      responder = refused;
      const res = await update(group);
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/^SKILL_JUDGE_REJECTED: /);
      expect(calls).toHaveLength(2);
      expect(await storedValue()).toBeUndefined();
    });

    it("accepts a custom source and sends a model id with a slash unchanged", async () => {
      const group = await source("api-router", { source_provider: "my-router", source_models: [model("vendor/model-name")] });
      expect((await update(group, { model: "vendor/model-name" })).body.data.model).toBe("vendor/model-name");
      expect(calls[0]!.body.model).toBe("vendor/model-name");
    });

    it("sends the Anthropic preset of the Model Provider page to /v1/messages with x-api-key", async () => {
      const group = await source("api-anthropic", { base_url: "https://api.anthropic.com/v1", source_provider: "anthropic" });
      expect((await update(group)).status).toBe(200);
      expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
      expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    });

    it.each([
      ["no such source", "SOURCE_NOT_FOUND", 404, {}, "nope"],
      ["a source that is off", "SOURCE_DISABLED", 409, { source_enabled: false }, ""],
      ["a group that is off", "SOURCE_DISABLED", 409, { enabled: false }, ""],
      ["an unknown model", "SOURCE_MODEL_NOT_FOUND", 400, { model: "model-z" }, ""],
      ["a model that is not selected", "SOURCE_MODEL_NOT_FOUND", 400, { model: "model-off" }, ""],
      ["a model that is not available", "SOURCE_MODEL_NOT_FOUND", 400, { model: "model-gone" }, ""],
    ])("stores nothing and makes no call for %s", async (_name, code, status, over: Record<string, any>, id) => {
      const { model: asked, ...patch } = over;
      const group = await source("api-a", patch);
      const res = await update(id || group, { ...(asked && { model: asked }) });
      expect(res.status).toBe(status);
      expect(res.body.message).toMatch(new RegExp(`^${code}: `));
      expect(calls).toHaveLength(0);
      expect(await storedValue()).toBeUndefined();
    });

    it.each(["source_group_id", "model"])("refuses an update without %s and makes no call", async (field) => {
      const body: Record<string, string> = { source_group_id: await source("api-a"), model: "model-a" };
      delete body[field];
      expect((await post("update", keys.admin, body)).status).toBe(400);
      expect(calls).toHaveLength(0);
      expect(await storedValue()).toBeUndefined();
    });

    it("offers no subscription pool and no passthrough group as a source", async () => {
      await store.createTeam({ team_id: "team-p", name: "team p", owner_user_id: "usr-p" });
      const pool = await source("sub-claude", { mode: "subscription_pool", team_id: "team-p" });
      const passthrough = await source("api-pass", { mode: "custom_passthrough" });
      expect((await get()).levels).toEqual({});
      for (const id of [pool, passthrough]) expect((await update(id)).body.message).toContain("SOURCE_NOT_FOUND");
      expect(calls).toHaveLength(0);
    });

    it("lists the levels of each source that is on by the format that is called", async () => {
      const anthropic = await source("api-a", { source_formats: ["openai-responses", "openai-chat", "anthropic-messages"] });
      const chat = await source("api-b", { source_formats: ["openai-responses", "openai-chat"] });
      const responses = await source("api-c", { source_formats: ["openai-responses"] });
      await source("api-off", { source_enabled: false });
      expect((await get()).levels).toEqual({ [anthropic]: ANTHROPIC_LEVELS, [chat]: OPENAI_LEVELS, [responses]: OPENAI_LEVELS });
    });

    it.each([
      ["401", () => new Response(ANSWER, { status: 401 }), "auth"],
      ["a timeout", () => Promise.reject(new DOMException("aborted", "TimeoutError")), "timeout"],
      ["400", () => new Response(ANSWER, { status: 400 }), "bad_request"],
      ["503 that says the credit is used up", () => new Response(`credit balance is too low ${ANSWER}`, { status: 503 }), "quota_exhausted"],
    ])("stores nothing when the test call ends with %s, and says only the kind", async (_name, reply, kind) => {
      const group = await source("api-a");
      responder = reply;
      const res = await update(group);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(`SKILL_JUDGE_REJECTED: ${kind}`);
      expect(calls).toHaveLength(1);
      expect(await storedValue()).toBeUndefined();
    });

    /** Holds the test call of the next `update` until `release` is called. */
    function heldCall(): { started: Promise<void>; release: () => void } {
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const entered = new Promise<void>((r) => (started = r));
      responder = async (call) => {
        started();
        await gate;
        return ok(call);
      };
      return { started: entered, release };
    }

    it.each([
      ["turned off", "SOURCE_DISABLED", (id: string) => change(id, { source_enabled: false })],
      ["removed", "SOURCE_NOT_FOUND", (id: string) => store.deleteInstanceUpstreamGroup({ group_id: id })],
    ])("refuses a source that was %s while the test call ran", async (_name, code, act) => {
      const group = await source("api-a");
      const held = heldCall();
      const saving = update(group);
      await Promise.race([held.started, saving]);
      await act(group);
      held.release();
      expect((await saving).body.message).toContain(code);
      expect(await storedValue()).toBeUndefined();
    });

    it("reads a change at once", async () => {
      const group = await source("api-a");
      expect((await get()).configured).toBe(false);
      await storeValue(JSON.stringify({ enabled: false, source_group_id: group, model: "model-a", thinking: "high" }));
      expect(await get()).toMatchObject({ configured: true, model: "model-a", thinking: "high", problem: null });
      // A stored switch of the past is not read.
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "ready", model: "model-a" });
    });

    it("cannot be changed on the user route", async () => {
      await expect(svc.configParams.setUserConfigForCaller({ user_id: "u", module: "skill_judge", params: { setting: "{}" } })).rejects.toMatchObject({
        code: "invalid_param_scope",
      });
    });

    it.each([
      ["problem null", null, (_id: string) => Promise.resolve()],
      ["source_missing when the group is gone", "source_missing", (id: string) => store.deleteInstanceUpstreamGroup({ group_id: id })],
      ["source_missing when the group is no API source any more", "source_missing", (id: string) => change(id, { mode: "custom_passthrough" })],
      ["source_off when the source is off", "source_off", (id: string) => change(id, { source_enabled: false })],
      ["source_off when the group is off", "source_off", (id: string) => change(id, { enabled: false })],
      ["model_missing when the model is gone", "model_missing", (id: string) => change(id, { source_models: [] })],
      ["model_missing when the model is not selected", "model_missing", (id: string) => change(id, { source_models: [model("model-a", { enabled: false })] })],
      ["model_missing when the model is not available", "model_missing", (id: string) => change(id, { source_models: [model("model-a", { available: false })] })],
    ])("reports %s", async (_name, problem, act) => {
      const group = await source("api-a");
      await update(group);
      await act(group);
      const setting = await get();
      expect(setting.problem).toBe(problem);
      expect(setting.source_name).toBe(problem === "source_missing" ? null : "api-a");
      expect(await svc.skillModelReadiness(name)).toEqual({ state: problem ? "missing" : "ready", model: "model-a" });
      const runtime = await svc.skillModelRuntime(name);
      if (problem) expect(runtime).toBeNull();
      else expect(runtime).toMatchObject({ source: { base_url: BASE, api_key: KEY, source_formats: ["anthropic-messages"] }, model: "model-a", level: LEVEL });
      if (runtime) expect(Object.keys(runtime).sort()).toEqual(["level", "model", "source"]);
      expect(calls).toHaveLength(1);
    });

    it("stays ready when the source lost the saved level, and the call sends none", async () => {
      const group = await source("api-a");
      await storeValue(JSON.stringify({ enabled: true, source_group_id: group, model: "model-a", thinking: "max" }));
      await change(group, { source_formats: ["openai-chat"] });
      expect((await get()).problem).toBeNull();
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "ready", model: "model-a" });
      expect(await svc.skillModelRuntime(name)).toMatchObject({ level: "default" });
    });

    it("saves also when the old stop cannot be ended, warns once, and keeps the stop", async () => {
      const group = await source("api-a");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      svc.setSkillAnalysisHooks({
        stopOf: (m) => (m === stopKey ? { step: "s", reason: "model_timeout provider=other step=split", since: 0, nextAt: 0 } : undefined),
        endStop: () => {
          throw new Error(`database is locked ${KEY} ${BASE}`);
        },
      });
      const res = await update(group);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ configured: true, source_group_id: group, model: "model-a" });
      expect(JSON.parse((await storedValue())!)).toMatchObject({ source_group_id: group, model: "model-a" });
      expect(calls).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).not.toContain(KEY);
      expect(String(warn.mock.calls[0])).not.toContain("api.example.test");
      warn.mockRestore();
    });

    it("has no route that switches it off", async () => {
      expect(await post("toggle", keys.admin, { enabled: false })).toBeUndefined();
    });

    it("leaves the other setting as it is", async () => {
      await update(await source("api-a"));
      expect((await post("get", keys.admin, {}, other!.path)).body.data).toMatchObject({ configured: false, source_group_id: "", model: other!.start });
      expect(await svc.skillModelRuntime(other!.name)).toBeNull();
    });

    it("names the stop of its own provider, and reports no problem again once that stop has ended", async () => {
      await update(await source("api-a"));
      const reason = SEARCH_STEPS[name] ?? "auth status=401";
      let stop: { step: string; reason: string; since: number; nextAt: number } | undefined = { step: "s", reason, since: 0, nextAt: 0 };
      svc.setSkillAnalysisHooks({ stopOf: (m) => (m === stopKey ? stop : undefined) });
      expect((await get()).problem).toBe("auth");
      // A stop is retried by itself: the step stays ready.
      expect(await svc.skillModelRuntime(name)).not.toBeNull();
      stop = undefined;
      expect((await get()).problem).toBeNull();
    });

    it.runIf(!(name in SEARCH_STEPS)).each([
      ["auth status=401", "auth"],
      ["quota_exhausted status=503", "quota"],
      ["rate_limit status=429", "rate_limit"],
      ["timeout", "unreachable"],
      ["server_error status=500", "unreachable"],
      ["overloaded status=529", "unreachable"],
      ["network", "unreachable"],
      ["level_refused status=400", "level_refused"],
      ["bad_request status=404", "not_found"],
    ])("reports a source that stopped with %s as %s", async (reason, problem) => {
      await update(await source("api-a"));
      svc.setSkillAnalysisHooks({ stopOf: () => ({ step: "skill_judge", reason, since: 0, nextAt: 0 }) });
      expect((await get()).problem).toBe(problem);
    });

    it.each([
      ["source_missing", (id: string) => store.deleteInstanceUpstreamGroup({ group_id: id })],
      ["source_off", (id: string) => change(id, { source_enabled: false })],
      ["model_missing", (id: string) => change(id, { source_models: [] })],
    ])("reports %s of the setting before the stop of the source", async (problem, act) => {
      const group = await source("api-a");
      await update(group);
      svc.setSkillAnalysisHooks({ stopOf: () => ({ step: "s", reason: "timeout", since: 0, nextAt: 0 }) });
      await act(group);
      expect((await get()).problem).toBe(problem);
    });
  });
}
