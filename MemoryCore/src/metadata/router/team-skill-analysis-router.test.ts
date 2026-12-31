/**
 * `/v3/meta/team-skill-analysis/*` through the real router, with a SQLite store in memory and the real table of stopped
 * providers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService, type SkillAnalysisHooks } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";
import { initApiTraceConfig, resetApiTraceConfigForTests } from "../../api-trace/api-log-config.js";
import { setStdoutWriterForTests } from "../../api-trace/api-trace-stdout.js";
import { wrapApiStoreForTrace } from "../../api-trace/api-traced-proxy.js";
import { providerGuard, type Provider } from "../../skill-suggestions/model.js";
import { SkillSuggestionStore } from "../../skill-suggestions/store.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}
interface Person {
  userId: string;
  key: string;
}

// No known key prefix, so only the field name can hide it in a log.
const SECRET = "Zq7vWm2Xk9RbJf4HqY8n";
const ENDPOINT = "https://models.example/v1";
const MODELS = ["model", "pair", "embedding", "judge", "group", "author"];
const ready = { state: "ready", stop: null };
const missing = { state: "missing", stop: null };
const noSessions = { done: 0, waiting: 0, failed: 0 };

describe("the task analysis switch of a team", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let stops: SkillSuggestionStore;
  let db: DatabaseSync;
  let root: Person;
  let admin: Person;
  let member: Person;
  let otherAdmin: Person;
  let teamA: string;
  let judgeSource: string;
  let lines: string[];
  let answers: string[];

  async function makeUser(username: string, userType?: "system_admin"): Promise<Person> {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
    return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
  }

  async function call(route: "get" | "save", who: Person, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    const log = (m: string) => lines.push(m);
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": who.key } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      `/v3/meta/team-skill-analysis/${route}`,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => { reply = { status, body: payload as Reply["body"] }; answers.push(JSON.stringify(payload)); },
      { getMetadataService: () => service, logger: { info: log, warn: log, error: log, debug: log } as never, getSupportedAgents: () => [] },
    );
    return reply!;
  }

  const get = async (who: Person = admin, teamId = teamA) => (await call("get", who, { team_id: teamId })).body.data;
  const on = (who: Person = admin, over: Record<string, unknown> = {}) => call("save", who, { team_id: teamA, mode: "all", user_ids: [], ...over });
  const off = (who: Person = admin, over: Record<string, unknown> = {}) => call("save", who, { team_id: teamA, mode: "off", user_ids: [], ...over });
  const some = (userIds: string[], who: Person = admin) => call("save", who, { team_id: teamA, mode: "some", user_ids: userIds });
  const refused = (names: string[]) => ({
    status: 409,
    body: { code: 409, message: expect.stringMatching(/^SKILL_ANALYSIS_MODEL_MISSING: /), data: { models: names } },
  });

  const addConfig = (type: "decision" | "embedding") =>
    store.createInstanceUpstreamGroup({
      group_type: type, name: type === "decision" ? "jev" : "Embedding provider", agents: [], enabled: true, mode: "custom_unified",
      base_url: ENDPOINT, api_key: SECRET, model_id: `${type}-model`, ...(type === "embedding" ? { embedding_dimensions: 2, source_provider: "openai" } : {}),
    });
  const toggle = async (type: "decision" | "embedding", enabled: boolean) => {
    const row = (await store.listInstanceUpstreamGroups({ group_type: type }))[0]!;
    await store.toggleInstanceUpstreamGroup({ group_id: row.group_id, enabled });
  };
  const removeConfig = async (type: "decision" | "embedding") => {
    const row = (await store.listInstanceUpstreamGroups({ group_type: type }))[0]!;
    await store.deleteInstanceUpstreamGroup({ group_id: row.group_id });
  };
  /** The setting of the judge as its page stores it, with a source that offers the model and level. */
  const judgeSetting = (sourceGroupId: string) =>
    store.upsertConfigParam({
      scope: "global", user_id: null, module: "skill_judge", param_name: "setting", description: "d",
      param_value: JSON.stringify({ enabled: true, source_group_id: sourceGroupId, model: "judge-model", thinking: "medium" }),
    });
  /** The setting of the model that splits, on the same source. */
  const splitSetting = (sourceGroupId: string) =>
    store.upsertConfigParam({
      scope: "global", user_id: null, module: "skill_split", param_name: "setting", description: "d",
      param_value: JSON.stringify({ enabled: true, source_group_id: sourceGroupId, model: "split-model", thinking: "medium" }),
    });
  /** The setting of the model that groups problems, on the same source. */
  const groupSetting = (sourceGroupId: string) =>
    store.upsertConfigParam({
      scope: "global", user_id: null, module: "skill_group", param_name: "setting", description: "d",
      param_value: JSON.stringify({ enabled: true, source_group_id: sourceGroupId, model: "split-model", thinking: "medium" }),
    });
  /** The setting of the model that writes suggestions, on the same source. */
  const authorSetting = (sourceGroupId: string) =>
    store.upsertConfigParam({
      scope: "global", user_id: null, module: "skill_author", param_name: "setting", description: "d",
      param_value: JSON.stringify({ enabled: true, source_group_id: sourceGroupId, model: "split-model", thinking: "medium" }),
    });
  /** The choice of the model of the pair question: JEV, a model of a source, or none. */
  const pairSetting = (sourceGroupId: string) =>
    store.upsertConfigParam({
      scope: "global", user_id: null, module: "skill_pair", param_name: "setting", description: "d",
      param_value: JSON.stringify({ enabled: true, source_group_id: sourceGroupId, model: sourceGroupId === "jev" ? "JEV" : "split-model", thinking: "medium" }),
    });
  async function addJudge(): Promise<string> {
    const seen = "2026-01-01T00:00:00.000Z";
    const source = await store.createInstanceUpstreamGroup({
      group_type: "custom", name: "api-a", mode: "custom_unified", base_url: ENDPOINT, api_key: SECRET, enabled: true,
      source_name: "api-a", source_provider: "deepseek", source_formats: ["anthropic-messages"], source_agents: [], source_enabled: true,
      source_models: ["judge-model", "split-model"].map((id) => ({ id, display_name: id, enabled: true, available: true, first_seen_at: seen, last_seen_at: seen })),
    } as never);
    await judgeSetting(source.group_id);
    await splitSetting(source.group_id);
    await groupSetting(source.group_id);
    await authorSetting(source.group_id);
    // JEV, unless a test chooses another model.
    await pairSetting("jev");
    return source.group_id;
  }

  /** As the search stores it after a failed call. */
  const stopJev = (status: number, code = "provider_quota") =>
    stops.stopProvider("pair" as Provider, "judge", `${code} status=${status} provider=jev step=judge`, 1_000, 2_000);
  const jevStop = (reason: string, problem: string | null) => ({
    step: "judge", model: "decision-model", reason, problem, since: new Date(1_000).toISOString(), next_at: new Date(2_000).toISOString(),
  });

  function hooks(over: Partial<SkillAnalysisHooks> = {}): void {
    service.setSkillAnalysisHooks({
      serverEnabled: true,
      stopOf: (model) => stops.stopOf(model as Provider),
      sessionsOf: (teamId, userIds) => stops.teamSessions(teamId, userIds),
      ...over,
    });
  }

  beforeEach(async () => {
    lines = [];
    answers = [];
    setStdoutWriterForTests((line) => lines.push(line));
    // The mongodb profile logs each call, the widest setting.
    initApiTraceConfig("mongodb");
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    db = new DatabaseSync(":memory:");
    stops = new SkillSuggestionStore(db);
    stops.init();
    service = new MetadataService(wrapApiStoreForTrace(store, "sqlite-adapter.ts"));
    hooks();
    await addConfig("decision");
    await addConfig("embedding");
    judgeSource = await addJudge();
    root = await makeUser("root", "system_admin");
    admin = await makeUser("admin");
    member = await makeUser("member");
    otherAdmin = await makeUser("other");
    teamA = (await store.createTeam({ name: "a", owner_user_id: root.userId })).team_id;
    const teamB = (await store.createTeam({ name: "b", owner_user_id: root.userId })).team_id;
    await store.addTeamMember({ team_id: teamA, user_id: admin.userId, role: "admin" });
    await store.addTeamMember({ team_id: teamA, user_id: member.userId, role: "member" });
    await store.addTeamMember({ team_id: teamB, user_id: otherAdmin.userId, role: "admin" });
  });

  afterEach(() => {
    vi.useRealTimers();
    setStdoutWriterForTests(null);
    resetApiTraceConfigForTests();
    store.close();
    db.close();
    // No answer holds a key or an address, and no log line holds the key.
    expect([...answers].filter((t) => t.includes(SECRET) || t.includes("models.example"))).toEqual([]);
    expect([...lines].filter((t) => t.includes(SECRET))).toEqual([]);
  });

  it("refuses a member, the admin of another team and a user of no team", async () => {
    for (const who of [member, otherAdmin]) {
      for (const reply of [await call("get", who, { team_id: teamA }), await on(who), await off(who)]) {
        expect(reply).toMatchObject({ status: 403, body: { code: 403, message: expect.stringMatching(/^permission_denied: /) } });
        expect(reply.body.data).toBeUndefined();
      }
    }
    expect(await store.getTeamSkillAnalysis(teamA)).toBeNull();
    expect(await call("get", root, { team_id: "team-none" })).toMatchObject({ status: 404, body: { message: expect.stringMatching(/^team_not_found: /) } });
  });

  it("shows a team that was never saved as off", async () => {
    expect(await get()).toEqual({
      mode: "off", user_ids: [], on_since: null, version: null, server_enabled: true, sessions: noSessions,
      models: { model: ready, pair: ready, embedding: ready, judge: ready, group: ready, author: ready },
    });
    expect((await service.teamAnalysis(teamA, admin.userId)).on).toBe(false);
    expect(await store.getTeamSkillAnalysis(teamA)).toBeNull();
  });

  it("switches on and off for the team admin and the system admin", async () => {
    const saved = (await on()).body.data;
    expect(saved).toMatchObject({ mode: "all", user_ids: [], on_since: expect.any(String), version: 1 });
    expect(await get(root)).toEqual(saved);
    expect((await some([member.userId, member.userId], root)).body.data).toMatchObject({ mode: "some", user_ids: [member.userId], on_since: expect.any(String), version: 2 });
    expect((await off(root, { expected_version: 2 })).body.data).toMatchObject({ mode: "off", user_ids: [], on_since: null, version: 3 });
  });

  it("refuses a member list that does not fit the mode, and keeps the row", async () => {
    await some([member.userId]);
    const row = await store.getTeamSkillAnalysis(teamA);
    const invalid = { status: 400, body: { message: expect.stringMatching(/^invalid_input: /) } };
    expect(await some([])).toMatchObject(invalid);
    expect(await on(admin, { user_ids: [member.userId] })).toMatchObject(invalid);
    expect(await off(admin, { user_ids: [member.userId] })).toMatchObject(invalid);
    for (const userId of [otherAdmin.userId, "usr-none"]) {
      expect(await some([member.userId, userId])).toMatchObject({ status: 404, body: { message: expect.stringMatching(/^member_not_found: /) } });
    }
    expect(await store.getTeamSkillAnalysis(teamA)).toEqual(row);
  });

  it.each([true, false])("says that the search of the server is %s", async (serverEnabled) => {
    hooks({ serverEnabled });
    expect((await get()).server_enabled).toBe(serverEnabled);
    // A switched off search is a state of the server: it refuses no save.
    expect((await on()).status).toBe(200);
  });

  it("answers when nothing of the search is set up, and can still switch off", async () => {
    service = new MetadataService(store);
    await removeConfig("decision");
    await removeConfig("embedding");
    await judgeSetting("");
    await splitSetting("");
    await groupSetting("");
    await authorSetting("");
    await pairSetting("");
    expect(await get()).toEqual({
      mode: "off", user_ids: [], on_since: null, version: null, server_enabled: false, sessions: null,
      models: { model: missing, pair: missing, embedding: missing, judge: missing, group: missing, author: missing },
    });
    expect(await on()).toMatchObject(refused(MODELS));
    expect((await off()).body.data).toMatchObject({ mode: "off", version: 1 });
  });

  it.each([
    ["model", async () => splitSetting("")],
    ["model", async () => splitSetting("no-such-source")],
    ["pair", async () => removeConfig("decision")],
    ["pair", async () => toggle("decision", false)],
    ["pair", async () => pairSetting("")],
    ["pair", async () => pairSetting("no-such-source")],
    ["embedding", async () => removeConfig("embedding")],
    ["embedding", async () => toggle("embedding", false)],
    ["judge", async () => judgeSetting("")],
    ["judge", async () => judgeSetting("no-such-source")],
    ["group", async () => groupSetting("")],
    ["group", async () => groupSetting("no-such-source")],
    ["author", async () => authorSetting("")],
    ["author", async () => authorSetting("no-such-source")],
  ])("refuses on while %s is missing, and always allows off", async (name, take) => {
    await take();
    expect((await get()).models[name]).toEqual(missing);
    expect(await on()).toMatchObject(refused([name]));
    expect(await some([member.userId])).toMatchObject(refused([name]));
    expect(await store.getTeamSkillAnalysis(teamA)).toBeNull();
    expect((await off()).status).toBe(200);
  });

  it("needs no JEV card while a model of a source answers the pair question", async () => {
    await pairSetting(judgeSource);
    await removeConfig("decision");
    expect((await get()).models.pair).toEqual(ready);
    expect((await on()).status).toBe(200);
  });

  it("shows the stop of a model of a source for the pair question", async () => {
    await pairSetting(judgeSource);
    stops.stopProvider("pair" as Provider, "judge", "provider_quota kind=rate_limit status=429 provider=other step=judge", 1_000, 2_000);
    expect((await get()).models.pair).toEqual({ state: "stopped", stop: {
      step: "judge", model: "split-model", reason: "provider_quota", problem: "rate_limit", since: new Date(1_000).toISOString(), next_at: new Date(2_000).toISOString(),
    } });
  });

  it("refuses on with the other models alone, and takes it once the model that groups is there", async () => {
    await groupSetting("");
    expect((await get()).models).toMatchObject({ model: ready, pair: ready, embedding: ready, judge: ready, group: missing });
    expect(await on()).toMatchObject(refused(["group"]));
    await groupSetting(judgeSource);
    expect((await on()).status).toBe(200);
  });

  it("shows the stop of the grouping under its own key", async () => {
    stops.stopProvider("group", "skill_group", "quota_exhausted status=429", 1_000, 2_000);
    expect((await get()).models.group).toEqual({ state: "stopped", stop: {
      step: "skill_group", model: "split-model", reason: "quota_exhausted", problem: "quota", since: new Date(1_000).toISOString(), next_at: new Date(2_000).toISOString(),
    } });
    expect((await get()).models.judge).toEqual(ready);
  });

  it("keeps a team on when a model goes away, and refuses only a save that switches a person on", async () => {
    const [a, b] = [admin.userId, member.userId];
    const stored = () => store.getTeamSkillAnalysis(teamA);
    const refusedAndKept = async (save: () => Promise<Reply>) => {
      const row = await stored();
      expect(await save()).toMatchObject(refused(["pair"]));
      expect(await stored()).toEqual(row);
    };
    await on();
    await toggle("decision", false);
    expect(await get()).toMatchObject({ mode: "all", models: { pair: missing } });
    expect((await service.teamAnalysis(teamA, b)).on).toBe(true);
    // Each of these switches nobody on.
    expect((await on()).status).toBe(200);
    expect((await some([a, b])).status).toBe(200);
    expect((await some([a, b])).status).toBe(200);
    expect((await some([a])).status).toBe(200);
    await refusedAndKept(() => some([a, b]));
    await refusedAndKept(() => on());
    expect((await off()).body.data).toMatchObject({ mode: "off" });
    await refusedAndKept(() => some([a]));
  });

  it("does not take the old list of an admin over the switch-off of another while a model is missing", async () => {
    const list = [admin.userId, member.userId];
    await some(list);
    await off(root);
    await toggle("decision", false);
    const reply = await call("save", admin, { team_id: teamA, mode: "some", user_ids: list, expected_version: 1 });
    expect(reply.status).toBe(409);
    expect(await store.getTeamSkillAnalysis(teamA)).toMatchObject({ mode: "off", version: 2 });
  });

  it("lets a team switch on over a stop, shows it, and shows it no more after the first good call", async () => {
    stopJev(429);
    expect((await get()).models.pair).toEqual({ state: "stopped", stop: jevStop("provider_quota", "limited") });
    expect((await on()).status).toBe(200);
    const guard = providerGuard({
      store: stops, session: { userId: "u", sessionId: "s", current: () => true }, teamId: () => teamA,
      test: { model: async () => {}, pair: async () => {}, embedding: async () => {} }, now: () => 3_000,
    });
    await guard("judge", async () => 1);
    expect((await get()).models.pair).toEqual(ready);
  });

  it.each([401, 403])("shows a config that turned itself off after %i as stopped, and refuses on", async (status) => {
    stopJev(status, "provider_missing");
    await service.disableDecisionProviderAfterAuthFailure((await service.getDecisionProviderRuntime())!);
    stops.stopProvider("embedding", "embed", `provider_missing status=${status} provider=embedding step=embed`, 1_000, 2_000);
    await service.disableEmbeddingIfVersion((await service.getEmbeddingRuntimeConfig())!.version);
    expect((await get()).models).toMatchObject({
      pair: { state: "stopped", stop: jevStop("provider_missing", "auth") },
      embedding: { state: "stopped", stop: { step: "embed", model: "embedding-model", reason: "provider_missing" } },
    });
    expect(await on()).toMatchObject(refused(["pair", "embedding"]));
    // Removed is not turned off: the stop is old then.
    await removeConfig("decision");
    expect((await get()).models.pair).toEqual(missing);
  });

  it("shows a config that an admin turned off after another fault as missing", async () => {
    stopJev(429);
    await toggle("decision", false);
    expect((await get()).models.pair).toEqual(missing);
  });

  it("shows the stop that the judge stored under its own key", async () => {
    stops.stopProvider("judge" as Provider, "judge", "provider_quota status=429 provider=judge step=judge", 1_000, 2_000);
    expect((await get()).models.judge).toEqual({
      state: "stopped",
      stop: {
        step: "judge", model: "judge-model", reason: "provider_quota", problem: null,
        since: new Date(1_000).toISOString(), next_at: new Date(2_000).toISOString(),
      },
    });
    expect((await on()).status).toBe(200);
  });

  /** The stops that the search stores while nothing is configured: no call was made. */
  it.each([
    ["model", "split", "model_not_configured provider=model step=split"],
    ["embedding", "embed", "provider_missing provider=embedding step=embed"],
    ["pair", "judge", "model_not_configured provider=model step=judge"],
  ] as const)("shows %s as ready once its config is there, while the stop of the time without it is stored", async (name, step, reason) => {
    stops.stopProvider(name as Provider, step, reason, 1_000, 2_000);
    const setting = name === "model" ? splitSetting : name === "pair" ? pairSetting : undefined;
    if (setting) await setting("");
    else await removeConfig("embedding");
    expect((await get()).models[name]).toEqual(missing);

    if (setting) await setting(judgeSource);
    else await addConfig("embedding");
    expect((await get()).models[name]).toEqual(ready);
    expect((await on()).status).toBe(200);
    // The search keeps its stop: it ends it with its next test call.
    expect(stops.stopOf(name as Provider)).toMatchObject({ reason, nextAt: 2_000 });
  });

  it.each([
    ["model", "split", "provider_quota status=429 provider=other step=split"],
    ["pair", "judge", "provider_missing status=401 provider=jev step=judge"],
    // The decision provider gives this code also for a config that it cannot use.
    ["pair", "judge", "provider_missing provider=jev step=judge"],
    ["embedding", "embed", "provider_missing status=403 provider=embedding step=embed"],
    ["embedding", "embed", "embedding_failed status=500 provider=embedding step=embed"],
  ] as const)("keeps %s stopped at the step %s for: %s", async (name, step, reason) => {
    stops.stopProvider(name as Provider, step, reason, 1_000, 2_000);
    expect((await get()).models[name]).toMatchObject({ state: "stopped", stop: { step, reason: reason.split(" ")[0] } });
  });

  it("lists the stop of the model that splits", async () => {
    stops.stopProvider("model", "summary", "model_call_failed status=401 provider=openai step=summary", 1_000, 2_000);
    expect((await get()).models.model).toEqual({
      state: "stopped",
      stop: {
        step: "summary", model: "split-model", reason: "model_call_failed", problem: "auth",
        since: new Date(1_000).toISOString(), next_at: new Date(2_000).toISOString(),
      },
    });
    expect((await on()).status).toBe(200);
  });

  it("names the problem of each model by the words of its own step", async () => {
    stops.stopProvider("model", "split", "provider_quota status=429 provider=other step=split", 1_000, 2_000);
    stops.stopProvider("embedding", "embed", "embedding_failed status=404 provider=embedding step=embed", 1_000, 2_000);
    stops.stopProvider("judge" as Provider, "skill_judge", "rate_limit status=429 provider=other step=skill_judge", 1_000, 2_000);
    stopJev(429);
    stops.stopProvider("group", "skill_group", "level_refused status=400", 1_000, 2_000);
    stops.stopProvider("author", "skill_author", "timeout", 1_000, 2_000);
    const { models } = await get();
    expect(Object.fromEntries(Object.entries<any>(models).map(([name, m]) => [name, m.stop.problem]))).toEqual({
      model: "quota", pair: "limited", embedding: "not_found", judge: "rate_limit", group: "level_refused", author: "unreachable",
    });
  });

  it("counts the sessions of the team, in get and in save", async () => {
    stops.noteTurns([{ userId: "u", sessionId: "s", agentKey: "a", endedAt: 1_000 }], 1_000, 0);
    const row = stops.takeDue(2_000)!;
    stops.openWork(row, teamA, "digest", "version", false);
    stops.finish(row);
    const one = { done: 1, waiting: 0, failed: 0 };
    expect((await get()).sessions).toEqual(one);
    expect((await on()).body.data.sessions).toEqual(one);
  });

  it("counts the sessions of the chosen members only, and of everyone for the whole team", async () => {
    for (const person of [admin, member]) {
      stops.noteTurns([{ userId: person.userId, sessionId: `s-${person.userId}`, agentKey: "a", endedAt: 1_000 }], 1_000, 0);
      const row = stops.takeDue(2_000)!;
      stops.openWork(row, teamA, "digest", "version", false);
      stops.finish(row);
    }
    expect((await some([member.userId])).body.data.sessions).toEqual({ ...noSessions, done: 1 });
    expect((await on()).body.data.sessions).toEqual({ ...noSessions, done: 2 });
  });

  it("refuses a save on an earlier version", async () => {
    await on();
    await off(admin, { expected_version: 1 });
    expect(await on(admin, { expected_version: 1 })).toMatchObject({ status: 409, body: { message: expect.stringMatching(/^WRITE_CONFLICT: /) } });
    expect(await store.getTeamSkillAnalysis(teamA)).toMatchObject({ mode: "off", version: 2 });
  });

  it("answers for each person whether the switch was on for them, now and at a time", async () => {
    const [a, b] = [admin.userId, member.userId];
    const later = await makeUser("later");
    const people = { a, b, later: later.userId };
    const answers = async (time: number) => {
      const out: string[] = [];
      for (const [name, userId] of Object.entries(people)) if ((await service.teamAnalysis(teamA, userId)).wasOn(time)) out.push(name);
      return out.join();
    };
    const now = async () => {
      const out: string[] = [];
      for (const [name, userId] of Object.entries(people)) if ((await service.teamAnalysis(teamA, userId)).on) out.push(name);
      return out.join();
    };
    expect(await answers(1_000)).toBe("");
    vi.useFakeTimers({ toFake: ["Date"] });
    const steps: [number, () => Promise<Reply>, string][] = [
      [1_000, () => some([a]), "a"],
      [2_000, () => some([a, b]), "a,b"],
      [3_000, () => some([b]), "b"],
      [4_000, () => on(), "a,b,later"],
      [5_000, () => off(), ""],
    ];
    for (const [time, save, expected] of steps) {
      vi.setSystemTime(time);
      expect((await save()).status).toBe(200);
      expect(await now(), String(time)).toBe(expected);
    }
    // A member who joins the team after the switch-off: the past periods of the whole team hold them too.
    await store.addTeamMember({ team_id: teamA, user_id: later.userId, role: "member" });
    const spans: [number, string][] = [
      [999, ""], [1_000, "a"], [1_999, "a"], [2_000, "a,b"], [2_999, "a,b"], [3_000, "b"], [3_999, "b"], [4_000, "a,b,later"], [4_999, "a,b,later"], [5_000, ""],
    ];
    for (const [time, expected] of spans) expect(await answers(time), String(time)).toBe(expected);
  });
});
