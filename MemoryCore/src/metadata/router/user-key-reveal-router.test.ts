import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";
import { initApiTraceConfig, resetApiTraceConfigForTests } from "../../api-trace/api-log-config.js";
import { setStdoutWriterForTests } from "../../api-trace/api-trace-stdout.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("user-key/reveal", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let admin: { userId: string; key: string };
  let teamAdmin: { userId: string; key: string };
  let svc: { userId: string; key: string };
  let member: { userId: string; key: string };

  async function makeUser(username: string, userType?: "system_admin") {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
    return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
  }

  async function call(key: string, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": key } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      "/v3/meta/user-key/reveal",
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => { reply = { status, body: payload as Reply["body"] }; },
      { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => [] },
    );
    return reply!;
  }

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    admin = await makeUser("root", "system_admin");
    teamAdmin = await makeUser("lead");
    svc = await makeUser("bot");
    member = await makeUser("alice");
    await store.createTeam({ team_id: "team-a", name: "team a", owner_user_id: teamAdmin.userId });
    await store.addTeamMember({ team_id: "team-a", user_id: svc.userId, role: "service" });
    await store.addTeamMember({ team_id: "team-a", user_id: member.userId, role: "member" });
    await store.addTeamMember({ team_id: "team-a", user_id: admin.userId, role: "service" });
  });
  afterEach(async () => { await store.close(); });

  it("returns the full key of a service user to the System Admin", async () => {
    const r = await call(admin.key, { user_id: svc.userId });
    expect(r.body.code).toBe(0);
    expect(r.body.data).toMatchObject({ key_value: svc.key });
    expect(typeof r.body.data.key_id).toBe("string");
  });

  it("refuses a team admin and a member", async () => {
    for (const caller of [teamAdmin, member]) {
      const r = await call(caller.key, { user_id: svc.userId });
      expect(r.body.code).not.toBe(0);
      expect(r.body.message).toMatch(/permission_denied|system admin/);
      expect(r.body.data?.key_value).toBeUndefined();
    }
  });

  it("refuses the key of a normal member who is not a service member", async () => {
    const r = await call(admin.key, { user_id: member.userId });
    expect(r.body.code).not.toBe(0);
    expect(JSON.stringify(r.body)).toMatch(/permission_denied|service member/);
    expect(JSON.stringify(r.body)).not.toContain(member.key);
  });

  it("does not reveal the key of a System Admin to another caller", async () => {
    // A system instance has one System Admin, so the rule is checked on the service call.
    await expect(service.revealUserKey(admin.userId, svc.userId)).rejects.toMatchObject({ code: "user_key_not_found" });
    await expect(service.revealUserKey(admin.userId, admin.userId)).resolves.toMatchObject({ key_value: admin.key });
  });

  it("returns the newest valid key even when an older key is the default", async () => {
    await tick();
    const newer = await store.createUserKey({ user_id: svc.userId, name: "newer", is_default: false });
    const r = await call(admin.key, { user_id: svc.userId });
    expect(r.body.data).toMatchObject({ key_id: newer.key_id, key_value: newer.key_value });
    expect(newer.key_value).not.toBe(svc.key);
  });

  it("skips revoked and expired keys", async () => {
    await tick();
    const revoked = await store.createUserKey({ user_id: svc.userId, name: "revoked" });
    await tick();
    const expired = await store.createUserKey({ user_id: svc.userId, name: "expired", expires_at: "2020-01-01T00:00:00.000Z" });
    await store.revokeUserKey(revoked.key_id);
    const r = await call(admin.key, { user_id: svc.userId });
    expect(r.body.data).toMatchObject({ key_value: svc.key });
    expect(r.body.data.key_id).not.toBe(revoked.key_id);
    expect(r.body.data.key_id).not.toBe(expired.key_id);
  });

  it("keeps a revealed key out of the full-profile trace log, even a short one", async () => {
    await tick();
    const short = await store.createUserKey({ user_id: svc.userId, name: "short", key_value: "abc123" });
    const lines: string[] = [];
    initApiTraceConfig("mongodb");
    setStdoutWriterForTests((line) => lines.push(line));
    try {
      const r = await call(admin.key, { user_id: svc.userId });
      expect(r.body.data).toMatchObject({ key_value: short.key_value });
    } finally {
      setStdoutWriterForTests(null);
      resetApiTraceConfigForTests();
    }
    const responses = lines.filter((l) => l.includes("api.http.response"));
    expect(responses.length).toBeGreaterThan(0);
    expect(lines.join("")).not.toContain("abc123");
  });

  it("returns 404 when the user has no valid key", async () => {
    const keys = (await store.listUserKeys(svc.userId, { limit: 50, offset: 0 })).items;
    for (const k of keys) await store.revokeUserKey(k.key_id);
    const r = await call(admin.key, { user_id: svc.userId });
    expect(r.status).toBe(404);
    expect(r.body.message).toMatch(/user_key_not_found|no active user key/);
  });
});
