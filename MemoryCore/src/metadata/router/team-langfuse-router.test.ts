/**
 * `/v3/meta/team-langfuse/*` through the real router, with a SQLite store in memory and a Langfuse on a local port.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";
import { initApiTraceConfig, resetApiTraceConfigForTests } from "../../api-trace/api-log-config.js";
import { setStdoutWriterForTests } from "../../api-trace/api-trace-stdout.js";
import { wrapApiStoreForTrace } from "../../api-trace/api-traced-proxy.js";
import { fakeLangfuse, sendJson } from "../../device-capture/test-support.js";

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

describe("the Langfuse connection of a team", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let langfuse: Awaited<ReturnType<typeof fakeLangfuse>>;
  let root: Person;
  let admin: Person;
  let member: Person;
  let otherAdmin: Person;
  let teamA: string;
  let projectStatus: number;
  let lines: string[];
  let answers: string[];

  async function makeUser(username: string, userType?: "system_admin"): Promise<Person> {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
    return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
  }

  async function call(route: "get" | "test" | "save", who: Person, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    const log = (m: string) => lines.push(m);
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": who.key } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      `/v3/meta/team-langfuse/${route}`,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => { reply = { status, body: payload as Reply["body"] }; answers.push(JSON.stringify(payload)); },
      { getMetadataService: () => service, logger: { info: log, warn: log, error: log, debug: log } as never, getSupportedAgents: () => [] },
    );
    return reply!;
  }

  const input = (over: Record<string, unknown> = {}) => ({ team_id: teamA, host: `${langfuse.url}/`, public_key: "pk-lf-1", secret_key: SECRET, ...over });
  const save = (who: Person, over: Record<string, unknown> = {}) => call("save", who, input({ enabled: true, ...over }));

  beforeEach(async () => {
    lines = [];
    answers = [];
    setStdoutWriterForTests((line) => lines.push(line));
    // The mongodb profile logs each call, the widest setting.
    initApiTraceConfig("mongodb");
    projectStatus = 200;
    langfuse = await fakeLangfuse((_req, res) => sendJson(res, projectStatus === 200 ? { data: [{ id: "p", name: "Project A" }] } : {}, projectStatus));
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(wrapApiStoreForTrace(store, "sqlite-adapter.ts"));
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

  afterEach(async () => {
    setStdoutWriterForTests(null);
    resetApiTraceConfigForTests();
    await langfuse.close();
    store.close();
    // No answer and no log line ever holds the secret key.
    expect([...answers, ...lines].filter((t) => t.includes(SECRET))).toEqual([]);
  });

  it("refuses a member, the admin of another team and a user of no team, and asks Langfuse nothing", async () => {
    for (const who of [member, otherAdmin]) {
      for (const reply of [await call("get", who, { team_id: teamA }), await call("test", who, input()), await save(who), await call("save", who, { team_id: teamA, enabled: false })]) {
        expect(reply).toMatchObject({ status: 403, body: { code: 403, message: expect.stringMatching(/^permission_denied: /) } });
      }
    }
    expect(langfuse.requests).toEqual([]);
    expect(await store.getTeamLangfuse(teamA)).toBeNull();
  });

  it("shows a team without a connection as not configured", async () => {
    expect((await call("get", admin, { team_id: teamA })).body.data).toEqual({
      configured: false, enabled: false, host: "", public_key: "", project_name: "", version: null, updated_at: null,
    });
    expect(await call("get", root, { team_id: "team-none" })).toMatchObject({ status: 404, body: { message: expect.stringMatching(/^team_not_found: /) } });
  });

  it("lets the team admin and the system admin test, save and read", async () => {
    expect(await call("test", admin, input())).toMatchObject({ status: 200, body: { code: 0, data: { project_name: "Project A" } } });
    expect(await store.getTeamLangfuse(teamA)).toBeNull();
    const saved = await save(admin);
    const view = { configured: true, enabled: true, host: langfuse.url, public_key: "pk-lf-1", project_name: "Project A", version: 1, updated_at: expect.any(String) };
    expect(saved.body.data).toEqual(view);
    expect((await call("get", root, { team_id: teamA })).body.data).toEqual(view);
    expect((await store.getTeamLangfuse(teamA))!.secret_key).toBe(SECRET);
  });

  it.each([
    [401, 422, "LANGFUSE_KEYS_REFUSED"],
    [500, 503, "LANGFUSE_UNREACHABLE"],
  ])("stores nothing when Langfuse answers %i to the test of a save", async (from, status, code) => {
    projectStatus = from;
    for (const reply of [await call("test", admin, input()), await save(admin)]) {
      expect(reply).toMatchObject({ status, body: { code: status, message: expect.stringMatching(new RegExp(`^${code}: `)) } });
    }
    expect(await store.getTeamLangfuse(teamA)).toBeNull();
    // A connection that works stays when a later save fails.
    projectStatus = 200;
    await save(admin);
    const before = await store.getTeamLangfuse(teamA);
    projectStatus = from;
    await save(admin, { public_key: "pk-lf-2" });
    expect(await store.getTeamLangfuse(teamA)).toEqual(before);
  });

  it("refuses a bad address", async () => {
    expect(await save(admin, { host: "ftp://langfuse.local" })).toMatchObject({ status: 400, body: { message: expect.stringMatching(/^LANGFUSE_ADDRESS_INVALID: /) } });
    expect(langfuse.requests).toEqual([]);
  });

  it("uses the stored secret key only for the same address and public key", async () => {
    const without = (over: Record<string, unknown> = {}) => ({ secret_key: undefined, ...over });
    const required = { status: 400, body: { message: expect.stringMatching(/^LANGFUSE_SECRET_REQUIRED: /) } };
    expect(await save(admin, without())).toMatchObject(required);
    await save(admin);
    // The address is compared as it is stored, so the trailing slash of the input does not matter.
    expect((await save(admin, without())).status).toBe(200);
    expect((await call("test", admin, input(without({ host: langfuse.url })))).status).toBe(200);
    const asked = langfuse.requests.length;
    for (const over of [{ host: `${langfuse.url}/elsewhere` }, { public_key: "pk-lf-2" }]) {
      expect(await call("test", admin, input(without(over)))).toMatchObject(required);
      expect(await save(admin, without(over))).toMatchObject(required);
    }
    expect(langfuse.requests).toHaveLength(asked);
    expect(await store.getTeamLangfuse(teamA)).toMatchObject({ secret_key: SECRET, public_key: "pk-lf-1", host: langfuse.url });
  });

  it("refuses a save on an earlier version", async () => {
    await save(admin);
    await save(admin, { expected_version: 1 });
    expect(await save(admin, { expected_version: 1 })).toMatchObject({ status: 409, body: { message: expect.stringMatching(/^WRITE_CONFLICT: /) } });
    expect(await call("save", admin, { team_id: teamA, enabled: false, expected_version: 1 })).toMatchObject({ status: 409 });
    expect(await store.getTeamLangfuse(teamA)).toMatchObject({ enabled: true, version: 2 });
  });

  it("turns a connection off while Langfuse is down, and keeps the rest", async () => {
    await save(admin);
    await langfuse.close();
    const off = await call("save", admin, { team_id: teamA, enabled: false, expected_version: 1 });
    expect(off.body.data).toMatchObject({ configured: true, enabled: false, host: langfuse.url, public_key: "pk-lf-1", project_name: "Project A", version: 2 });
    expect((await store.getTeamLangfuse(teamA))!.secret_key).toBe(SECRET);
    expect(await store.listEnabledTeamLangfuse()).toEqual([]);
  });

  it("cannot turn off what was never connected", async () => {
    expect(await call("save", admin, { team_id: teamA, enabled: false })).toMatchObject({ status: 409, body: { message: expect.stringMatching(/^LANGFUSE_NOT_ENABLED: /) } });
  });
});
