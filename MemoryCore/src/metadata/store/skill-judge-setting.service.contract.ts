/**
 * The settings of the steps that call a model of a model source: the skill judge and the split. Backend independent: the sqlite
 * and mongodb test files each call it with their own store factory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type * as http from "node:http";
import type { IMetadataStore } from "./interface.js";
import { MetadataService } from "../service/metadata-service.js";
import { ConfigParamService } from "../service/config-param-service.js";
import { loadDefaultRegistry } from "../config/param-registry.js";
import { handleV3MetaRoute } from "../router/v3-meta-router.js";
import type { SourceModelEntry, SupportedAgent } from "../types.js";

const AGENTS: SupportedAgent[] = [{ agent_source: "claude-code", protocol: "anthropic", display_name: "Claude Code" }];
const KEY = "sk-provider-secret-1234";
const BASE = "https://api.example.test";
const ANSWER = "PROVIDER-SAID-THIS";
/** What differs between the two settings: the route, the default, and whether it has a switch of its own. */
const SETTINGS = [
  { name: "skill_judge", path: "skill-judge", on: false, level: "high", toggles: true },
  { name: "skill_split", path: "skill-split", on: true, level: "medium", toggles: false },
] as const;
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

const ok = (): Response => Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });

function model(id: string, over: Partial<SourceModelEntry> = {}): SourceModelEntry {
  return { id, display_name: id, enabled: true, available: true, first_seen_at: "2026-01-01T00:00:00.000Z", last_seen_at: "2026-01-01T00:00:00.000Z", ...over };
}

export function runSkillJudgeSettingContract(
  backend: string,
  makeStore: () => Promise<IMetadataStore>,
  closeStore: (store: IMetadataStore) => Promise<void>,
  logLines: () => string[] = () => [],
): void {
  describe.each(SETTINGS)(`$name setting: ${backend}`, ({ name, path: route, on, level, toggles }) => {
    const DEFAULT = { configured: false, enabled: on, source_group_id: "", source_name: null, model: "claude-haiku-5-5", thinking: level, problem: null };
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
    const toggle = (enabled: boolean) => post("toggle", keys.admin, { enabled });
    const update = (source_group_id: string, over: Record<string, string> = {}) =>
      post("update", keys.admin, { source_group_id, model: "model-a", thinking: "high", ...over });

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
    /** Puts the switch of a setting that has one on; a setting without one is on from the start. */
    const switchOn = async () => void (toggles && (await toggle(true)));

    it("refuses no key, a member and a team admin on all its routes", async () => {
      const group = await source("api-a");
      const routes = [["get", {}], ["update", { source_group_id: group, model: "model-a", thinking: "high" }], ...(toggles ? [["toggle", { enabled: true }] as const] : [])] as const;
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
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "missing", model: "claude-haiku-5-5" });
      expect(await svc.skillModelRuntime(name)).toBeNull();
    });

    it("gives a database that exists the default at the start, and keeps a stored value", async () => {
      await source("api-a");
      expect(await storedValue()).toBeUndefined();
      const registry = loadDefaultRegistry();
      const start = () => new ConfigParamService(store, registry).initDefaults(registry);
      await start();
      expect(JSON.parse((await storedValue())!)).toEqual({ enabled: on, source_group_id: "", model: "claude-haiku-5-5", thinking: level });
      await storeValue(JSON.stringify({ enabled: true, source_group_id: "g-1", model: "m", thinking: "low" }));
      await start();
      expect(JSON.parse((await storedValue())!).source_group_id).toBe("g-1");
    });

    it.each(["{", "null", "[]", '"text"', '{"enabled":"yes"}'])("treats the unreadable stored value %s as not configured", async (value) => {
      await storeValue(value);
      expect(await get()).toEqual({ ...DEFAULT, levels: {} });
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "missing", model: "claude-haiku-5-5" });
      if (toggles) expect((await toggle(true)).body.message).toContain("SKILL_JUDGE_NOT_CONFIGURED");
    });

    it("saves with exactly one test call and leaves the switch as it is", async () => {
      const group = await source("api-a");
      const limit = vi.spyOn(AbortSignal, "timeout");
      const res = await update(group, { thinking: "xhigh" });
      expect(limit).toHaveBeenCalledWith(45_000);
      limit.mockRestore();
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        configured: true, enabled: on, source_group_id: group, source_name: "api-a", model: "model-a", thinking: "xhigh",
        problem: null, levels: { [group]: ANTHROPIC_LEVELS },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(`${BASE}/v1/messages`);
      expect(calls[0]!.body).toMatchObject({ model: "model-a", output_config: { effort: "xhigh" }, messages: [{ role: "user", content: "answer OK" }] });
      expect(await get()).toEqual(res.body.data);
      await switchOn();
      expect((await update(group)).body.data.enabled).toBe(true);
      expect(calls).toHaveLength(2);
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
      ["a level the format does not have", "SKILL_JUDGE_LEVEL_INVALID", 400, { thinking: "huge" }, ""],
    ])("stores nothing and makes no call for %s", async (_name, code, status, over: Record<string, any>, id) => {
      const { model: asked, thinking, ...patch } = over;
      const group = await source("api-a", patch);
      const res = await update(id || group, { ...(asked && { model: asked }), ...(thinking && { thinking }) });
      expect(res.status).toBe(status);
      expect(res.body.message).toMatch(new RegExp(`^${code}: `));
      expect(calls).toHaveLength(0);
      expect(await storedValue()).toBeUndefined();
    });

    it.each(["source_group_id", "model", "thinking"])("refuses an update without %s and makes no call", async (field) => {
      const body: Record<string, string> = { source_group_id: await source("api-a"), model: "model-a", thinking: "high" };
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

    it("refuses the level max for an OpenAI source", async () => {
      const group = await source("api-a", { source_formats: ["openai-chat"] });
      expect((await update(group, { thinking: "max" })).body.message).toContain("SKILL_JUDGE_LEVEL_INVALID");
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
      ["a level the source does not accept", () => new Response(`output_config.effort: ${ANSWER}`, { status: 400 }), "level_refused"],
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

    it.runIf(toggles)("refuses to turn on while no source was saved, and turns off without a call", async () => {
      const res = await toggle(true);
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/^SKILL_JUDGE_NOT_CONFIGURED: /);
      expect((await toggle(false)).body.data).toEqual({ ...DEFAULT, levels: {} });
      expect(calls).toHaveLength(0);
    });

    /** Holds the test call of the next `update` until `release` is called. */
    function heldCall(): { started: Promise<void>; release: () => void } {
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const entered = new Promise<void>((r) => (started = r));
      responder = async () => {
        started();
        await gate;
        return ok();
      };
      return { started: entered, release };
    }

    it.runIf(toggles)("keeps a toggle that was saved while the test call ran", async () => {
      const group = await source("api-a");
      await update(group);
      const held = heldCall();
      const saving = update(group, { thinking: "low" });
      await Promise.race([held.started, saving]);
      await toggle(true);
      held.release();
      expect((await saving).body.data).toMatchObject({ enabled: true, thinking: "low" });
      expect(await get()).toMatchObject({ enabled: true, thinking: "low" });
    });

    it.each([
      ["turned off", "SOURCE_DISABLED", (id: string) => change(id, { source_enabled: false })],
      ["removed", "SOURCE_NOT_FOUND", (id: string) => store.deleteInstanceUpstreamGroup({ group_id: id })],
      ["changed to a format without the level", "SKILL_JUDGE_LEVEL_INVALID", (id: string) => change(id, { source_formats: ["openai-chat"] })],
    ])("refuses a source that was %s while the test call ran", async (_name, code, act) => {
      const group = await source("api-a");
      const held = heldCall();
      const saving = update(group, { thinking: "max" });
      await Promise.race([held.started, saving]);
      await act(group);
      held.release();
      expect((await saving).body.message).toContain(code);
      expect(await storedValue()).toBeUndefined();
    });

    it("reads a change at once", async () => {
      const group = await source("api-a");
      expect((await get()).configured).toBe(false);
      await storeValue(JSON.stringify({ enabled: true, source_group_id: group, model: "model-a", thinking: "high" }));
      expect((await get()).enabled).toBe(true);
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
      await switchOn();
      await act(group);
      const setting = await get();
      expect(setting.problem).toBe(problem);
      expect(setting.source_name).toBe(problem === "source_missing" ? null : "api-a");
      expect(await svc.skillModelReadiness(name)).toEqual({ state: problem ? "missing" : "ready", model: "model-a" });
      const runtime = await svc.skillModelRuntime(name);
      if (problem) expect(runtime).toBeNull();
      else expect(runtime).toMatchObject({ source: { base_url: BASE, api_key: KEY, source_formats: ["anthropic-messages"] }, model: "model-a", level: "high" });
      if (runtime) expect(Object.keys(runtime).sort()).toEqual(["level", "model", "source"]);
      expect(calls).toHaveLength(1);
    });

    it("reports level_missing, and is not ready, when the source lost the saved level", async () => {
      const group = await source("api-a");
      await update(group, { thinking: "max" });
      await switchOn();
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "ready", model: "model-a" });
      await change(group, { source_formats: ["openai-chat"] });
      expect((await get()).problem).toBe("level_missing");
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "missing", model: "model-a" });
      expect(await svc.skillModelRuntime(name)).toBeNull();
      expect(calls).toHaveLength(1);
    });

    it.each([
      ["model_missing", { source_models: [] }],
      ["source_off", { source_enabled: false }],
    ])("reports %s before level_missing", async (problem, patch) => {
      const group = await source("api-a");
      await update(group, { thinking: "max" });
      await change(group, { source_formats: ["openai-chat"], ...patch });
      expect((await get()).problem).toBe(problem);
    });

    it.runIf(toggles)("is missing while the card is off", async () => {
      await update(await source("api-a"));
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "missing", model: "model-a" });
      expect(await svc.skillModelRuntime(name)).toBeNull();
    });

    it("leaves the other setting as it is", async () => {
      await update(await source("api-a"), { thinking: "low" });
      await switchOn();
      expect((await post("get", keys.admin, {}, other!.path)).body.data).toMatchObject({
        configured: false, enabled: other!.on, source_group_id: "", thinking: other!.level,
      });
      expect(await svc.skillModelRuntime(other!.name)).toBeNull();
    });

    it.runIf(!toggles)("stays on after the first and after a second save, and has no route to switch it off", async () => {
      const group = await source("api-a");
      for (const thinking of ["low", "high"]) {
        await update(group, { thinking });
        expect(JSON.parse((await storedValue())!)).toMatchObject({ enabled: true, thinking });
        expect(await svc.skillModelReadiness(name)).toEqual({ state: "ready", model: "model-a" });
      }
      expect(await post("toggle", keys.admin, { enabled: false })).toBeUndefined();
      expect(await svc.skillModelRuntime(name)).toMatchObject({ level: "high" });
    });

    it.runIf(!toggles)("does not name a stop on its card: the stops of this step hold other codes", async () => {
      await update(await source("api-a"));
      svc.setSkillAnalysisHooks({ stopOf: () => ({ step: "split", reason: "timeout", nextAt: 0 }) });
      expect((await get()).problem).toBeNull();
    });

    it.runIf(toggles).each([
      ["auth status=401", "auth"],
      ["quota_exhausted status=503", "quota"],
      ["rate_limit status=429", "rate_limit"],
      ["timeout", "unreachable"],
      ["server_error status=500", "unreachable"],
      ["overloaded status=529", "unreachable"],
      ["network", "unreachable"],
      ["level_refused status=400", "level_refused"],
      ["bad_request status=404", "not_found"],
    ])("reports a source that stopped with %s as %s, and stays ready", async (reason, problem) => {
      await update(await source("api-a"));
      await toggle(true);
      svc.setSkillAnalysisHooks({ stopOf: (model) => (model === "judge" ? { step: "skill_judge", reason, nextAt: 0 } : undefined) });
      expect((await get()).problem).toBe(problem);
      // A stop is retried by itself: the teams keep their switch and the judge stays configured.
      expect(await svc.skillModelReadiness(name)).toEqual({ state: "ready", model: "model-a" });
      expect(await svc.skillModelRuntime(name)).not.toBeNull();
    });

    it.runIf(toggles).each([
      ["source_missing", (id: string) => store.deleteInstanceUpstreamGroup({ group_id: id })],
      ["source_off", (id: string) => change(id, { source_enabled: false })],
      ["model_missing", (id: string) => change(id, { source_models: [] })],
      ["level_missing", (id: string) => change(id, { source_formats: ["openai-chat"] })],
    ])("reports %s of the setting before the stop of the source", async (problem, act) => {
      const group = await source("api-a");
      await update(group, { thinking: "max" });
      svc.setSkillAnalysisHooks({ stopOf: () => ({ step: "skill_judge", reason: "timeout", nextAt: 0 }) });
      await act(group);
      expect((await get()).problem).toBe(problem);
    });

    it.runIf(toggles)("reports no problem again once the stop of the source has ended, without a save", async () => {
      await update(await source("api-a"));
      let stop: { step: string; reason: string; nextAt: number } | undefined = { step: "skill_judge", reason: "auth status=401", nextAt: 0 };
      svc.setSkillAnalysisHooks({ stopOf: () => stop });
      expect((await get()).problem).toBe("auth");
      stop = undefined;
      expect((await get()).problem).toBeNull();
      expect(calls).toHaveLength(1);
    });
  });
}
