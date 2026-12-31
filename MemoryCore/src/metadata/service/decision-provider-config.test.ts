import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService, MetadataError } from "./metadata-service.js";
import { handleV3MetaRoute } from "../router/v3-meta-router.js";
import { runDecision } from "../../core/decision/decision-runner.js";
import { resetDecisionProviders } from "../../core/decision/registry.js";

const logLines: string[] = [];
vi.mock("../../core/report/log.js", () => {
  const rec = (level: string) => (message: string, data?: unknown) => {
    logLines.push(JSON.stringify({ level, message, data }));
  };
  return { log: { debug: rec("debug"), info: rec("info"), warn: rec("warn"), error: rec("error") } };
});

const FAKE_KEY = "fake-provider-key-ABCDEFGH-12345678";
const OTHER_KEY = "fake-provider-key-ZZZZZZZZ-87654321";
const ENDPOINT = "https://jev.example.test/v1/systemone";
const SUPPORTED = [{ agent_source: "claude-code", protocol: "anthropic", display_name: "Claude Code" }];

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

type Responder = (init: RequestInit) => Response;
const okProbe: Responder = () =>
  new Response(JSON.stringify({ model: "jev-1.14.0", answers: { probe: { choice: "ok" } } }), { status: 200 });

describe("decision provider configuration", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let adminKey: string;
  let memberKey: string;
  let calls: Array<{ url: string; auth: string }>;
  let responder: Responder;

  async function makeUser(username: string, userType?: "system_admin") {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
    return (await store.getDefaultUserKey(user.user_id))!.key_value;
  }

  async function call(path: string, key: string | null, body: unknown = {}): Promise<Reply> {
    const headers: Record<string, string> = { "x-tdai-service-id": "default" };
    if (key) headers["x-tdai-user-key"] = key;
    let reply: Reply | undefined;
    await handleV3MetaRoute(
      { headers } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      `/v3/meta/instance-upstream/decision/${path}`,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => {
        reply = { status, body: payload as Reply["body"] };
      },
      { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => SUPPORTED },
    );
    return reply!;
  }

  const create = (over: Record<string, unknown> = {}) =>
    call("create", adminKey, { provider: "jev", endpoint: ENDPOINT, model: "jev-latest", api_key: FAKE_KEY, ...over });

  const rawRows = () =>
    (store as any).db.prepare("SELECT * FROM meta_instance_upstream_config WHERE group_type = 'decision'").all() as any[];

  beforeEach(async () => {
    logLines.length = 0;
    calls = [];
    responder = okProbe;
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    service.setDecisionProviderFetcher((async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), auth: headers.Authorization ?? "" });
      return responder(init ?? {});
    }) as unknown as typeof fetch);
    adminKey = await makeUser("root", "system_admin");
    memberKey = await makeUser("member");
  });

  afterEach(async () => {
    resetDecisionProviders();
    await store.close();
  });

  it("is off by default and makes no call", async () => {
    const res = await call("get", adminKey);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      configured: false, enabled: false, provider: "", endpoint: "", model: "",
      api_key_configured: false, available_providers: ["jev"],
    });
    expect(await service.getDecisionProviderRuntime()).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("enables on create after one probe and returns the stored settings to the runtime only", async () => {
    const res = await create();
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      configured: true, enabled: true, provider: "jev", endpoint: ENDPOINT, model: "jev-latest", api_key_configured: true,
    });
    expect(calls).toEqual([{ url: ENDPOINT, auth: `Bearer ${FAKE_KEY}` }]);
    expect(await service.getDecisionProviderRuntime()).toMatchObject({
      provider: "jev", endpoint: ENDPOINT, model: "jev-latest", apiKey: FAKE_KEY,
    });
    expect(rawRows()).toHaveLength(1);
    expect(rawRows()[0]).toMatchObject({ name: "jev", base_url: ENDPOINT, model_id: "jev-latest", mode: "custom_unified", enabled: 1 });
  });

  it("refuses a second create", async () => {
    await create();
    const res = await create();
    expect(res.status).toBe(409);
    expect(res.body.message).toContain("DECISION_PROVIDER_ALREADY_CONFIGURED");
    expect(calls).toHaveLength(1);
  });

  it("stores nothing when the probe gets 401", async () => {
    responder = () => new Response(`bad key ${FAKE_KEY}`, { status: 401 });
    const res = await create();
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("DECISION_PROVIDER_REJECTED");
    expect(res.body.message).toContain("http_401");
    expect(rawRows()).toHaveLength(0);
    expect(await service.getDecisionProviderRuntime()).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("refuses a probe response without an answer for the probe question", async () => {
    responder = () => new Response(JSON.stringify({ answers: {} }), { status: 200 });
    const res = await create();
    expect(res.body.message).toContain("DECISION_PROVIDER_REJECTED");
    expect(rawRows()).toHaveLength(0);
  });

  it.each([
    ["unknown provider", { provider: "nope" }],
    ["plain http endpoint that is not loopback", { endpoint: "http://jev.example.test/v1" }],
    ["endpoint that is not a URL", { endpoint: "not a url" }],
    ["empty model", { model: "  " }],
    ["empty key", { api_key: "   " }],
  ])("rejects %s before any call and stores nothing", async (_label, over) => {
    const res = await create(over);
    expect(res.body.message).toContain("DECISION_PROVIDER_REJECTED");
    expect(calls).toHaveLength(0);
    expect(rawRows()).toHaveLength(0);
  });

  it("allows an http loopback endpoint", async () => {
    const res = await create({ endpoint: "http://127.0.0.1:9/v1" });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("keeps the stored key on an update without a key and probes with it", async () => {
    await create();
    calls.length = 0;
    const res = await call("update", adminKey, { model: "jev-other" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ model: "jev-other", enabled: true, api_key_configured: true });
    expect(calls).toEqual([{ url: ENDPOINT, auth: `Bearer ${FAKE_KEY}` }]);
    expect((await service.getDecisionProviderRuntime())?.apiKey).toBe(FAKE_KEY);
  });

  it("asks for a key for a new origin with no provider call", async () => {
    await create();
    const before = rawRows();
    calls.length = 0;
    const res = await call("update", adminKey, { endpoint: "https://other.example.test/v1/systemone" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^MISSING_API_KEY: /);
    expect(res.body.message).not.toContain(FAKE_KEY);
    expect(calls).toEqual([]);
    expect(rawRows()).toEqual(before);
  });

  it("probes a new origin with the new key only", async () => {
    await create();
    calls.length = 0;
    const res = await call("update", adminKey, { endpoint: "https://other.example.test/v1/systemone", api_key: OTHER_KEY });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ url: "https://other.example.test/v1/systemone", auth: `Bearer ${OTHER_KEY}` }]);
  });

  it("keeps the saved key for another path of the same origin", async () => {
    await create();
    calls.length = 0;
    const res = await call("update", adminKey, { endpoint: "https://jev.example.test/v2/systemone" });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ url: "https://jev.example.test/v2/systemone", auth: `Bearer ${FAKE_KEY}` }]);
  });

  it("refuses an update with an empty key and keeps the old row", async () => {
    await create();
    calls.length = 0;
    const res = await call("update", adminKey, { api_key: "" });
    expect(res.body.message).toContain("DECISION_PROVIDER_REJECTED");
    expect(calls).toHaveLength(0);
    expect((await service.getDecisionProviderRuntime())?.apiKey).toBe(FAKE_KEY);
  });

  it("keeps the old row when the probe of an update fails", async () => {
    await create();
    responder = () => new Response("nope", { status: 403 });
    const res = await call("update", adminKey, { api_key: OTHER_KEY });
    expect(res.body.message).toContain("http_403");
    const rt = await service.getDecisionProviderRuntime();
    expect(rt?.apiKey).toBe(FAKE_KEY);
    expect(rawRows()[0].enabled).toBe(1);
  });

  it("sends no probe for an update that changes nothing", async () => {
    await create();
    calls.length = 0;
    const res = await call("update", adminKey, { model: "jev-latest" });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  it("stores a new key and turns a disabled config on again", async () => {
    await create();
    await call("toggle", adminKey, { enabled: false });
    const res = await call("update", adminKey, { api_key: OTHER_KEY });
    expect(res.body.data.enabled).toBe(true);
    expect((await service.getDecisionProviderRuntime())?.apiKey).toBe(OTHER_KEY);
  });

  it("disable stops the runtime with no call, and enable probes again", async () => {
    await create();
    calls.length = 0;
    const off = await call("toggle", adminKey, { enabled: false });
    expect(off.body.data).toMatchObject({ enabled: false, configured: true, api_key_configured: true });
    expect(await service.getDecisionProviderRuntime()).toBeNull();
    expect(calls).toHaveLength(0);
    const on = await call("toggle", adminKey, { enabled: true });
    expect(on.body.data.enabled).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("does not enable when the probe of a toggle fails", async () => {
    await create();
    await call("toggle", adminKey, { enabled: false });
    responder = () => new Response("nope", { status: 401 });
    const res = await call("toggle", adminKey, { enabled: true });
    expect(res.body.message).toContain("http_401");
    expect(await service.getDecisionProviderRuntime()).toBeNull();
  });

  it("refuses to toggle or update when nothing is configured", async () => {
    const t = await call("toggle", adminKey, { enabled: true });
    expect(t.body.message).toContain("DECISION_PROVIDER_NOT_CONFIGURED");
    const u = await call("update", adminKey, { model: "x" });
    expect(u.body.message).toContain("DECISION_PROVIDER_NOT_CONFIGURED");
  });

  it("remove stops the runtime and keeps audit records", async () => {
    await create();
    await service.recordDecision({
      record_id: "dec-before-delete", feature: "task_split_review", provider: "jev", model: "jev-latest",
      model_version: "jev-1.14.0", question_version: "v1", status: "ok", error_reason: "", choice: "yes",
      probability: 0.5, evidence: { task_id: "t1" }, created_at: "2026-12-21T00:00:00.000Z",
    });
    const res = await call("delete", adminKey);
    expect(res.body.data).toEqual({ deleted: true });
    expect(await service.getDecisionProviderRuntime()).toBeNull();
    expect((await call("get", adminKey)).body.data.configured).toBe(false);
    const { items } = await service.listDecisionRecords({});
    expect(items.map((r) => r.record_id)).toEqual(["dec-before-delete"]);
    expect((await call("delete", adminKey)).body.data).toEqual({ deleted: true });
  });

  it("switches the config off after a 401 at run time and keeps it off until a new save", async () => {
    await create();
    calls.length = 0;
    responder = () => new Response("expired", { status: 401 });
    const audit: unknown[] = [];
    const run = () => runDecision(
      {
        feature: "task_split_review", questionVersion: "v1", state: "s",
        items: [{ question: { id: "q1", instructions: "x", criteria: { yes: null } }, evidence: {} }],
      },
      {
        loadConfig: () => service.getDecisionProviderRuntime(),
        recordAudit: (r) => void audit.push(r),
        onAuthRejected: (loaded) => service.disableDecisionProviderAfterAuthFailure(loaded),
        fetcher: (async (url: string, init: RequestInit) => {
          calls.push({ url, auth: "" });
          return responder(init);
        }) as unknown as typeof fetch,
      },
    );
    await run();
    expect(calls).toHaveLength(1);
    expect(await service.getDecisionProviderRuntime()).toBeNull();
    expect((await call("get", adminKey)).body.data).toMatchObject({ configured: true, enabled: false });
    expect(await run()).toEqual({ status: "disabled" });
    expect(calls).toHaveLength(1);
    expect(audit).toHaveLength(1);
  });

  it("sends exactly one probe for a rejected save and none from the runtime afterwards", async () => {
    responder = () => new Response("nope", { status: 401 });
    await create();
    expect(calls).toHaveLength(1);
    const res = await runDecision(
      { feature: "f", questionVersion: "v1", state: "s", items: [] },
      { loadConfig: () => service.getDecisionProviderRuntime(), recordAudit: () => {} },
    );
    expect(res).toEqual({ status: "disabled" });
    expect(calls).toHaveLength(1);
  });

  it("keeps the key out of every response, error, log line and stored view", async () => {
    const replies: Reply[] = [];
    replies.push(await create());
    replies.push(await call("get", adminKey));
    replies.push(await call("update", adminKey, { model: "m2" }));
    replies.push(await call("toggle", adminKey, { enabled: false }));
    replies.push(await call("toggle", adminKey, { enabled: true }));
    responder = () => new Response(`echo ${OTHER_KEY} ${FAKE_KEY}`, { status: 401 });
    replies.push(await call("update", adminKey, { api_key: OTHER_KEY }));
    replies.push(await call("delete", adminKey));
    responder = () => new Response(`echo ${FAKE_KEY}`, { status: 401 });
    replies.push(await create());
    const dump = JSON.stringify({ replies, logLines });
    expect(dump).not.toContain(FAKE_KEY);
    expect(dump).not.toContain(OTHER_KEY);
    expect(dump).not.toContain("ABCDEFGH");
    expect(dump).not.toContain("echo");
  });

  it.each(["get", "create", "update", "toggle", "delete"])("refuses a caller who is not a system admin on %s", async (path) => {
    const res = await call(path, memberKey, { provider: "jev", endpoint: ENDPOINT, model: "m", api_key: FAKE_KEY, enabled: true });
    expect(res.status).toBe(403);
    expect(res.body.message).toContain("permission_denied");
    expect(calls).toHaveLength(0);
    expect(rawRows()).toHaveLength(0);
  });

  it("keeps the decision row out of the proxy feed, the admin groups list and the groups view", async () => {
    await create();
    const internal = await service.listInstanceUpstreamGroupsInternal(SUPPORTED);
    expect(internal.items.some((g) => g.group_type === "decision")).toBe(false);
    const admin = await service.listInstanceUpstreamGroups(SUPPORTED);
    expect(admin.items.some((g) => g.group_type === "decision")).toBe(false);
    const view = await service.listInstanceUpstreamGroupsView();
    expect(view.items.some((g) => g.group_type === "decision")).toBe(false);
    expect(JSON.stringify([internal, admin, view])).not.toContain("jev-latest");
  });

  it("keeps a newly saved config on when a 401 arrives for the old one", async () => {
    await create();
    const loaded = (await service.getDecisionProviderRuntime())!;
    const saved = await call("update", adminKey, { api_key: OTHER_KEY });
    expect(saved.body.data).toMatchObject({ enabled: true });
    await service.disableDecisionProviderAfterAuthFailure(loaded);
    expect((await call("get", adminKey)).body.data).toMatchObject({ configured: true, enabled: true });
    expect(await service.getDecisionProviderRuntime()).toMatchObject({ apiKey: OTHER_KEY });
  });

  it("does not throw when the config was removed before the 401 handler ran", async () => {
    await create();
    const loaded = (await service.getDecisionProviderRuntime())!;
    await call("delete", adminKey);
    await expect(service.disableDecisionProviderAfterAuthFailure(loaded)).resolves.toBeUndefined();
  });

  it("returns the already-configured error to the loser of two concurrent creates", async () => {
    const [a, b] = await Promise.all([create(), create()]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.message).toContain("DECISION_PROVIDER_ALREADY_CONFIGURED");
    expect(loser.body.message).not.toMatch(/UNIQUE|constraint|meta_instance_upstream_config|internal_error/i);
    expect(rawRows()).toHaveLength(1);
  });

  it.each([
    ["a username", "https://user@jev.example.test/v1"],
    ["a password", "https://user:pw-secret-1234@jev.example.test/v1"],
    ["a query string", "https://jev.example.test/v1?token=query-secret-1234"],
    ["a fragment", "https://jev.example.test/v1#frag-secret-1234"],
  ])("refuses an endpoint with %s before any call and echoes nothing", async (_n, endpoint) => {
    const res = await create({ endpoint });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("invalid_endpoint");
    expect(res.body.message).not.toContain("secret");
    expect(res.body.message).not.toContain("jev.example.test");
    expect(calls).toHaveLength(0);
    expect(rawRows()).toHaveLength(0);
    await create();
    calls.length = 0;
    const upd = await call("update", adminKey, { endpoint });
    expect(upd.status).toBe(400);
    expect(upd.body.message).toContain("invalid_endpoint");
    expect(upd.body.message).not.toContain("secret");
    expect(calls).toHaveLength(0);
    expect(rawRows()[0]).toMatchObject({ base_url: ENDPOINT });
  });

  describe("generic group routes cannot reach the decision row", () => {
    let groupId: string;
    const generic = async (path: string, body: unknown): Promise<Reply> => {
      let reply: Reply | undefined;
      await handleV3MetaRoute(
        { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": adminKey } } as unknown as http.IncomingMessage,
        {} as http.ServerResponse,
        `/v3/meta/instance-upstream/${path}`,
        "POST",
        async <T>() => body as T,
        (_res, status, payload) => {
          reply = { status, body: payload as Reply["body"] };
        },
        { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => SUPPORTED },
      );
      return reply!;
    };

    beforeEach(async () => {
      await create();
      groupId = rawRows()[0].group_id;
      calls.length = 0;
    });

    it("refuses toggle on and off and leaves the row as it was", async () => {
      await call("toggle", adminKey, { enabled: false });
      const before = rawRows()[0];
      const on = await generic("groups/toggle", { group_id: groupId, enabled: true });
      expect(on.status).toBe(400);
      expect(on.body.message).toContain("GROUP_TYPE_MISMATCH");
      const off = await generic("groups/toggle", { group_id: groupId, enabled: false });
      expect(off.body.message).toContain("GROUP_TYPE_MISMATCH");
      expect(rawRows()[0]).toEqual(before);
      expect(await service.getDecisionProviderRuntime()).toBeNull();
      expect(calls).toHaveLength(0);
    });

    it("refuses delete and keeps the row", async () => {
      const before = rawRows()[0];
      const res = await generic("groups/delete", { group_id: groupId });
      expect(res.status).toBe(400);
      expect(res.body.message).toContain("GROUP_TYPE_MISMATCH");
      expect(rawRows()).toEqual([before]);
      expect(calls).toHaveLength(0);
    });

    it("refuses update, source-models/update and source-refresh with no call", async () => {
      const before = rawRows()[0];
      const upd = await generic("groups/update", { group_id: groupId, group_type: "custom", enabled: false });
      expect(upd.body.message).toContain("GROUP_TYPE_MISMATCH");
      const models = await generic("groups/source-models/update", { group_id: groupId, models: [{ id: "m", enabled: true }] });
      expect(models.body.message).toContain("GROUP_TYPE_MISMATCH");
      const refresh = await generic("groups/source-refresh", { group_id: groupId });
      expect(refresh.body.message).toContain("GROUP_TYPE_MISMATCH");
      expect(rawRows()).toEqual([before]);
      expect(calls).toHaveLength(0);
    });
  });

  it("reports MetadataError for service callers too", async () => {
    await expect(
      service.createDecisionProvider({ provider: "nope", endpoint: ENDPOINT, model: "m", api_key: FAKE_KEY }),
    ).rejects.toBeInstanceOf(MetadataError);
  });
});
