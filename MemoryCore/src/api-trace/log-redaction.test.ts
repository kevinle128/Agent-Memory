/**
 * Logs hold no key, password or token, and no part of one, also for a short value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { handleV3MetaRoute } from "../metadata/router/v3-meta-router.js";
import { TdaiGateway } from "../gateway/server.js";
import { getApiTraceConfig, initApiTraceConfig, resetApiTraceConfigForTests } from "./api-log-config.js";
import { trace } from "../core/report/trace.js";
import {
  createMetaApiTraceContext,
  logMetaApiError,
  logMetaApiRejected,
  logMetaApiResponse,
} from "../metadata/router/meta-api-trace.js";
import { runWithApiRequestContext } from "./api-request-context.js";
import { setStdoutWriterForTests } from "./api-trace-stdout.js";
import { sanitizeApiPayload, serializeForApiLog } from "./api-sanitize.js";
import { summarizeArgs, wrapApiServiceForTrace, wrapApiStoreForTrace } from "./api-traced-proxy.js";
import { createPoolFixture, fakeAdapter, tokens, POOL_TEAM_ID } from "../subscription-pool/test-support.js";

const SECRET_FIELDS = [
  "password",
  "initial_password",
  "default_user_key",
  "default_key_value",
  "user_key",
  "key_value",
  "key_prefix",
  "api_key_masked",
  "granted_by_key",
  "owner_user_key",
  "creator_user_key",
  "authorization",
  "api_key",
  "token",
  "access_token",
  "refresh_token",
  "secret",
  "bearer",
  "credential",
];

// The characters do not occur in ids, times or fixed log text.
const LONG = "Qv7zWm2Xk9RbJf4HqY8nVg3Tc6Lp";
const SHORT = "Qv7zWm2X";
const TINY = "~^|";

/** No part of 4 or more characters of the value is in the text (the whole value when it is shorter). */
function expectAbsent(text: string, value: string): void {
  if (value.length < 4) {
    expect(text).not.toContain(value);
    return;
  }
  for (let i = 0; i + 4 <= value.length; i++) expect(text).not.toContain(value.slice(i, i + 4));
}

describe("log payload redaction", () => {
  it.each(SECRET_FIELDS)("writes [redacted] for %s, at each length and depth", (field) => {
    for (const value of [LONG, SHORT, TINY, ""]) {
      const out = sanitizeApiPayload({ [field]: value, list: [{ inner: { [field.toUpperCase()]: value } }] }, 1000);
      expect(out).toEqual({ [field]: "[redacted]", list: [{ inner: { [field.toUpperCase()]: "[redacted]" } }] });
    }
  });

  it("writes [redacted] for a JSON text field, in a body and in a method argument", () => {
    const body = { metadata_json: `{"token":"${LONG}"}`, nested: [{ raw_profile_json: `{"password":"${SHORT}"}` }] };
    const logged = serializeForApiLog(body, 1000, 4000) + JSON.stringify(summarizeArgs([body], 1000));
    expectAbsent(logged, LONG);
    expectAbsent(logged, SHORT);
    expect(logged).toContain("[redacted]");
  });

  it("keeps fields that are no secret", () => {
    const fields = { user_id: "usr-1", status: "active", total_tokens: 42, key_id: "key-1", token_expires_at: "2026-01-01" };
    expect(sanitizeApiPayload(fields, 1000)).toEqual(fields);
  });
});

describe("traced service and store", () => {
  let store: SqliteMetadataStore;
  let lines: string[];

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    lines = [];
    setStdoutWriterForTests((line) => lines.push(line));
    // The mongodb profile logs each call, the widest setting.
    initApiTraceConfig("mongodb");
  });
  afterEach(() => {
    setStdoutWriterForTests(null);
    resetApiTraceConfigForTests();
  });

  const inRequest = <T>(fn: () => T): T => runWithApiRequestContext({ requestId: "req-1", route: "/t", module: "t" }, fn);

  function traced() {
    return { service: wrapApiServiceForTrace(new MetadataService(store)), store: wrapApiStoreForTrace(store) };
  }

  it.each([LONG, SHORT, TINY])("writes no part of a key passed as the first argument (%s)", async (key) => {
    const t = traced();
    await inRequest(async () => {
      await t.service.getUserByKey(key);
      await t.service.verifyAuth(key);
      await t.service.verifyAuthForCaller(key, { userId: "usr-1" } as never);
      t.service.isConfiguredMemorySystemUserKey(key);
      await t.store.getUserByKey(key);
    });
    expectAbsent(lines.join(""), key);

    lines.length = 0;
    await store.close();
    await inRequest(async () => {
      await expect(Promise.resolve().then(() => t.service.getUserByKey(key))).rejects.toThrow();
      await expect(Promise.resolve().then(() => t.service.verifyAuth(key))).rejects.toThrow();
      await expect(Promise.resolve().then(() => t.service.verifyAuthForCaller(key, { userId: "usr-1" } as never))).rejects.toThrow();
      await expect(Promise.resolve().then(() => t.store.getUserByKey(key))).rejects.toThrow();
    });
    expect(lines.some((l) => l.includes("api.store.error"))).toBe(true);
    expectAbsent(lines.join(""), key);
  });

  it("keeps an id that is the first argument", async () => {
    await inRequest(() => traced().service.getUserById("usr-kept"));
    expect(lines.join("")).toContain("usr-kept");
  });

  it("writes no part of a key that is already in use", async () => {
    const t = traced();
    await inRequest(async () => {
      await t.store.createUser({ auth_provider: "local", external_id: "a", username: "a", default_key_value: LONG });
      await expect(Promise.resolve().then(() =>
        t.store.createUser({ auth_provider: "local", external_id: "b", username: "b", default_key_value: LONG }),
      )).rejects.toThrow("user_key already exists");
      await expect(t.service.createNormalUserWithKey({ username: "c", user_key: LONG })).rejects.toMatchObject({ code: "duplicate_user_key" });
    });
    expect(lines.some((l) => l.includes("api.store.error"))).toBe(true);
    expectAbsent(lines.join(""), LONG);
  });

  it("writes no part of a key when a key is revoked", async () => {
    const user = await store.createUser({ auth_provider: "local", external_id: "r", username: "r" });
    const key = await store.createUserKey({ user_id: user.user_id, name: "second", key_value: LONG });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await new MetadataService(store).revokeUserKey(key.key_id);
      const logged = info.mock.calls.flat().join(" ");
      expect(logged).toContain(key.key_id);
      expectAbsent(logged, LONG);
    } finally {
      info.mockRestore();
    }
  });

  it("gives the shortened key in the answer of user-key/list and not in the log", async () => {
    const user = await store.createUser({ auth_provider: "local", external_id: "l", username: "l", default_key_value: LONG });
    const service = new MetadataService(store);
    let data: any;
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": LONG } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      "/v3/meta/user-key/list",
      "POST",
      async <T>() => ({ user_id: user.user_id }) as T,
      (_res, _status, payload) => { data = (payload as { data: unknown }).data; },
      { getMetadataService: () => wrapApiServiceForTrace(service), logger: {} as never, getSupportedAgents: () => [] },
    );
    const prefix = data.items[0].key_prefix as string;
    expect(prefix.endsWith(LONG.slice(-4))).toBe(true);
    const responses = lines.filter((l) => l.includes("api.http.response"));
    expect(responses.join("")).toContain("key_prefix");
    expectAbsent(lines.join(""), LONG);
  });
});

describe.each(["mongodb", "sqlite"] as const)("subscription sign-in log (%s profile)", (profile) => {
  const CODE = "Qv7zWm2Xk9RbJf4HqY8nVg3Tc6Lp";
  let lines: string[];

  beforeEach(() => {
    lines = [];
    setStdoutWriterForTests((line) => lines.push(line));
    initApiTraceConfig(profile);
  });
  afterEach(() => {
    setStdoutWriterForTests(null);
    resetApiTraceConfigForTests();
  });

  it("holds no code, redirect address or state, for a sign-in that works, fails or is refused", async () => {
    const fx = await createPoolFixture();
    fx.svc.setSubscriptionPoolHooks({
      adapterFor: () => fakeAdapter({ exchangeCode: async () => tokens({ providerAccountId: "acct-login" }) }),
    });
    const root = await fx.store.createUser({ auth_provider: "local", external_id: "root", username: "root", user_type: "system_admin" });
    await fx.store.createTeam({ team_id: POOL_TEAM_ID, name: "pool", owner_user_id: root.user_id });
    await fx.store.addTeamMember({ team_id: POOL_TEAM_ID, user_id: root.user_id, role: "admin" });
    const key = (await fx.store.getDefaultUserKey(root.user_id))!.key_value;
    const service = wrapApiServiceForTrace(fx.svc);

    async function call(action: string, body: unknown) {
      let data: any;
      await handleV3MetaRoute(
        { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": key } } as unknown as http.IncomingMessage,
        {} as http.ServerResponse,
        `/v3/meta/subscription-pool/account/${action}`,
        "POST",
        async <T>() => body as T,
        (_res, _status, payload) => { data = payload; },
        { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => [] },
      );
      return data as { code: number; data: any };
    }

    const start = await call("oauth-start", { team_id: POOL_TEAM_ID, provider: "codex" });
    const state = start.data.state as string;
    const input = {
      team_id: POOL_TEAM_ID,
      provider: "codex",
      state,
      redirect_url: `http://localhost:1455/auth/callback?code=${CODE}&state=${state}`,
    };
    expect((await call("oauth-complete", input)).code).toBe(0);
    // The login is used up: the service refuses the second call.
    expect((await call("oauth-complete", { ...input, redirect_url: undefined, code: `${CODE}#${state}` })).code).not.toBe(0);
    // Validation refuses this one before the service.
    expect((await call("oauth-complete", { ...input, code: CODE, provider: "none" })).code).toBe(400);

    const all = lines.join("");
    expect(all).toContain(POOL_TEAM_ID);
    expect(all).toContain('"envelope_code":400');
    expectAbsent(all, CODE);
    expect(all).not.toContain(state.slice(0, 8));
  });
});

describe("a field with the name code or state", () => {
  it("stays in the log outside the sign-in", () => {
    const fields = { code: "quota_exceeded", state: "idle" };
    expect(sanitizeApiPayload(fields, 1000)).toEqual(fields);
    expect(summarizeArgs([fields], 1000, "updateSession")).toEqual(fields);
  });
});

describe("gateway start log", () => {
  const KEY = `sk-mem-${"Qv7zWm2Xk9RbJf4HqY8nVg3Tc6LpDs5B"}`;
  const ENV = [
    "TDAI_METADATA_SQLITE_BASE_DIR",
    "TDAI_METADATA_BACKEND",
    "TDAI_MEMORY_SYSTEM_USER_ID",
    "TDAI_MEMORY_SYSTEM_USER_KEY",
  ];
  const saved: Record<string, string | undefined> = {};
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gateway-log-"));
    for (const name of ENV) saved[name] = process.env[name];
    process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "metadata");
    delete process.env.TDAI_METADATA_BACKEND;
    process.env.TDAI_MEMORY_SYSTEM_USER_ID = "mem-sys-1";
    process.env.TDAI_MEMORY_SYSTEM_USER_KEY = KEY;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("names the memory system user without its key", async () => {
    const out: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
    }
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
    }
    const gateway = new TdaiGateway({
      deployMode: "standalone",
      instanceId: "default",
      server: { port: 0, host: "127.0.0.1" },
      data: { baseDir: dir },
    });
    await gateway.start();
    await gateway.stop();
    const logged = out.join("\n");
    expect(logged).toContain("memory system user loaded user_id=mem-sys-1");
    expectAbsent(logged, KEY.slice("sk-mem-".length));
    expect(logged).not.toContain("key_prefix");
  });
});

describe("other spellings of a secret field", () => {
  const NAMES = [
    "apiKey", "api-key", "APIKEY", "userKey", "defaultKeyValue", "default-user-key", "keyValue", "keyPrefix",
    "apiKeyMasked", "grantedByKey", "ownerUserKey", "creatorUserKey", "initialPassword", "accessToken",
    "refreshToken", "metadataJson", "raw-profile-json",
  ];

  it.each(NAMES)("writes [redacted] for %s, also when it is nested", (name) => {
    const logged = sanitizeApiPayload({ [name]: SHORT, list: [{ inner: { [name]: SHORT } }] }, 1000);
    expect(logged).toEqual({ [name]: "[redacted]", list: [{ inner: { [name]: "[redacted]" } }] });
    expect(summarizeArgs([{ [name]: SHORT }], 1000)).toEqual({ [name]: "[redacted]" });
  });

  it("keeps names that are no secret", () => {
    const fields = { key_id: "key-1", teamId: "team-1", status_code: 429, total_tokens: 7, tokenExpiresAt: "2026-01-01" };
    expect(sanitizeApiPayload(fields, 1000)).toEqual(fields);
  });
});

describe("secrets inside a text", () => {
  const KEPT = `chat_memory-team-1-agent-1234567890abcdef key_1234567890abcdef task-12345678 ${"a1b2c3d4".repeat(5)} 429 /v3/meta/acl/grant https://git.example.com/a@b`;
  const TEXT = `Incorrect API key provided: sk-${LONG}. pk-${SHORT} rk-${SHORT} sk-mem-${LONG} Bearer ${LONG} Basic ${SHORT} https://bot:${SHORT}@git.example.com/r.git ${KEPT}`;
  let lines: string[];
  let reported: string[];

  beforeEach(() => {
    lines = [];
    reported = [];
    setStdoutWriterForTests((line) => lines.push(line));
    initApiTraceConfig("mongodb");
    vi.spyOn(trace, "report").mockImplementation((_event, attrs) => { reported.push(JSON.stringify(attrs)); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setStdoutWriterForTests(null);
    resetApiTraceConfigForTests();
  });

  function expectClean(text: string): void {
    expectAbsent(text, LONG);
    expectAbsent(text, SHORT);
    expect(text).toContain(KEPT);
  }

  it("removes them from a normal field, also before a long field is cut", () => {
    const logged = sanitizeApiPayload({ url: TEXT }, 1000) as { url: string };
    expectClean(logged.url);
    expect(sanitizeApiPayload({ note: `${"x".repeat(20)} sk-${LONG}` }, 30)).toEqual({ note: `${"x".repeat(20)} [redacted…[truncated 1 chars]` });
  });

  it("removes them from error and envelope messages of a route, in the log and in OpenTelemetry", () => {
    const policy = getApiTraceConfig().policy;
    policy.httpOtelReport = true;
    const ctx = createMetaApiTraceContext({ route: "/v3/meta/x", requestId: "req-1" });
    logMetaApiError(ctx, new Error(TEXT));
    logMetaApiResponse(ctx, { code: 502, message: TEXT, request_id: "req-1", data: {} } as never, 502);
    logMetaApiRejected(ctx, { httpStatus: 400, envelopeCode: 400, message: TEXT });
    expect(lines).toHaveLength(3);
    expect(reported).toHaveLength(3);
    for (const text of [...lines, ...reported]) expectClean(text);
  });

  it("removes them from the error of a traced method and from its arguments", async () => {
    const service = wrapApiServiceForTrace({ fail: async (_note: string) => { throw new Error(TEXT); } } as never) as unknown as { fail(note: string): Promise<void> };
    await runWithApiRequestContext({ requestId: "req-1", route: "/t", module: "t" }, () =>
      expect(service.fail(`sk-${SHORT}`)).rejects.toThrow(LONG));
    expect(lines.some((l) => l.includes("api.service.error"))).toBe(true);
    expectAbsent(lines.join(""), LONG);
    expectAbsent(lines.join(""), SHORT);
    expect(lines.join("")).toContain(KEPT);
  });
});
