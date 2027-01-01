import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { generateId, ID_PREFIX } from "../utils/id-generator.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";
import { initApiTraceConfig, resetApiTraceConfigForTests } from "../../api-trace/api-log-config.js";
import { setStdoutWriterForTests } from "../../api-trace/api-trace-stdout.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

const REFUSAL =
  "permission_denied: you can copy only your own key and the keys of members of a team that you manage";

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

  /** An account as the "add member" dialog of the Panel makes it, then a service member of team-a. */
  async function makeDialogBot(username: string) {
    const bot = await makeAccount({ username, auth_provider: "api_key", external_id: username });
    await store.addTeamMember({ team_id: "team-a", user_id: bot.userId, role: "service" });
    return bot;
  }

  async function makeAccount(input: Parameters<MetadataService["createNormalUser"]>[0]) {
    const user = await service.createNormalUser(input);
    return { userId: user.user_id, key: user.default_user_key };
  }

  async function makeTeam(teamId: string, ownerUserId: string) {
    await store.createTeam({ team_id: teamId, name: teamId, owner_user_id: ownerUserId });
  }

  // The assertions on a key compare booleans, so that a failure never prints the key.
  function expectKey(reply: Reply, key: string) {
    expect(reply.body.code).toBe(0);
    expect(reply.body.data.key_value === key).toBe(true);
  }

  function expectRefused(reply: Reply, key?: string) {
    expect(reply.status).toBe(403);
    expect(reply.body.message).toBe(REFUSAL);
    if (key) expect(JSON.stringify(reply.body).includes(key)).toBe(false);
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

  it("refuses a member, a service member and a reviewer of the team", async () => {
    const serviceCaller = await makeUser("cron");
    const reviewer = await makeUser("rita");
    await store.addTeamMember({ team_id: "team-a", user_id: serviceCaller.userId, role: "service" });
    await store.addTeamMember({ team_id: "team-a", user_id: reviewer.userId, role: "reviewer" });
    const target = await makeDialogBot("target");
    for (const caller of [member, serviceCaller, reviewer]) {
      expectRefused(await call(caller.key, { user_id: target.userId }), target.key);
    }
  });

  it("gives the System Admin the key of any account, also one that is in no team", async () => {
    const loner = await makeUser("loner");
    for (const user of [member, teamAdmin, loner]) expectKey(await call(admin.key, { user_id: user.userId }), user.key);
  });

  it("gives every person their own key, and no other person's", async () => {
    for (const user of [admin, member, svc]) expectKey(await call(user.key, { user_id: user.userId }), user.key);
    expectRefused(await call(member.key, { user_id: teamAdmin.userId }), teamAdmin.key);
  });

  it("does not reveal the key of a System Admin to another System Admin", async () => {
    // A system instance has one System Admin, so the rule is checked on the service call.
    await expect(
      service.revealUserKeyForCaller(admin.userId, { token: "", userId: member.userId, isAdmin: false, isSystemAdmin: true }),
    ).rejects.toMatchObject({ code: "permission_denied" });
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

  describe("for an admin of a team", () => {
    let bot: { userId: string; key: string };
    beforeEach(async () => { bot = await makeDialogBot("dialogbot"); });

    it("gives the newest valid key of a service account of the only team", async () => {
      await tick();
      const newer = await store.createUserKey({ user_id: bot.userId, name: "newer" });
      await tick();
      const expired = await store.createUserKey({ user_id: bot.userId, name: "old", expires_at: "2020-01-01T00:00:00.000Z" });
      const reply = await call(teamAdmin.key, { user_id: bot.userId });
      expectKey(reply, newer.key_value);
      expect(reply.body.data.key_id).not.toBe(expired.key_id);
    });

    it("gives the key of an account made without a sign-in provider, with a chosen or a made key", async () => {
      const plain = await makeAccount({ username: "plain" });
      const chosen = await service.createNormalUserWithKey({ username: "chosen", user_key: "sk-test-invented-key" });
      for (const userId of [plain.userId, chosen.user_id]) {
        await store.addTeamMember({ team_id: "team-a", user_id: userId, role: "service" });
      }
      expectKey(await call(teamAdmin.key, { user_id: plain.userId }), plain.key);
      expectKey(await call(teamAdmin.key, { user_id: chosen.user_id }), "sk-test-invented-key");
    });

    it("gives the key of a member with any role, also of a person who signs in with an outside account", async () => {
      expectKey(await call(teamAdmin.key, { user_id: member.userId }), member.key);
      for (const role of ["member", "reviewer", "admin", "service"] as const) {
        const person = await makeAccount({ username: `by_${role}`, auth_provider: "vtc-sso", external_id: `id-${role}` });
        await store.addTeamMember({ team_id: "team-a", user_id: person.userId, role });
        expectKey(await call(teamAdmin.key, { user_id: person.userId }), person.key);
      }
    });

    /** An account with a chosen id, which the team admin then adds to the own team as a service member. */
    async function addAccountWithId(userId: string) {
      const account = await makeAccount({ username: userId, user_id: userId });
      expect(account.userId).toBe(userId);
      await service.addTeamMemberForCaller(
        { team_id: "team-a", user_id: userId, role: "service" },
        { token: "", userId: teamAdmin.userId, isAdmin: false, isSystemAdmin: false },
      );
      return account;
    }

    it("refuses an internal account with a fixed id; the System Admin still gets its key", async () => {
      for (const userId of ["knowledge-service", "usr-sys-example", "usr-short", "usr-0123456789x", "usr-ABCDE12345"]) {
        const internal = await addAccountWithId(userId);
        expectRefused(await call(teamAdmin.key, { user_id: userId }), internal.key);
        expectKey(await call(admin.key, { user_id: userId }), internal.key);
      }
    });

    it("gives the key of an account that has an id in the form that Core generates", async () => {
      const ordinary = await addAccountWithId(generateId(ID_PREFIX.user));
      expectKey(await call(teamAdmin.key, { user_id: ordinary.userId }), ordinary.key);
    });

    it("refuses a System Admin who is a member of the team", async () => {
      // An own id as the external id: the account has no outside sign-in. It is only a service member of team-a.
      await service.bindExternalIdToUser(admin.userId, admin.userId, "local");
      expect(await store.getUserById(admin.userId)).toMatchObject({ auth_provider: "local", external_id: admin.userId, user_type: "system_admin" });
      expect((await store.listTeamsByUser(admin.userId)).items.map((t) => t.team_id)).toEqual(["team-a"]);
      expectRefused(await call(teamAdmin.key, { user_id: admin.userId }), admin.key);
    });

    it("refuses a target whose only team is archived", async () => {
      await store.updateTeam("team-a", { status: "archived" });
      expectRefused(await call(teamAdmin.key, { user_id: bot.userId }), bot.key);
    });

    it("refuses a caller whose own admin membership is not active, also the owner of the team", async () => {
      await store.addTeamMember({ team_id: "team-a", user_id: teamAdmin.userId, role: "admin", status: "removed" });
      expectRefused(await call(teamAdmin.key, { user_id: bot.userId }), bot.key);
    });

    it("gives the key of a member who is also in a team that the caller does not manage", async () => {
      await makeTeam("team-b", member.userId);
      await store.addTeamMember({ team_id: "team-b", user_id: bot.userId, role: "member" });
      expectKey(await call(teamAdmin.key, { user_id: bot.userId }), bot.key);
    });

    it("refuses an account of another team, and one whose membership in the team has ended", async () => {
      const outsider = await makeUser("outsider");
      await makeTeam("team-b", outsider.userId);
      await store.addTeamMember({ team_id: "team-b", user_id: teamAdmin.userId, role: "member" });
      expectRefused(await call(teamAdmin.key, { user_id: outsider.userId }), outsider.key);
      await store.addTeamMember({ team_id: "team-a", user_id: bot.userId, role: "service", status: "removed" });
      expectRefused(await call(teamAdmin.key, { user_id: bot.userId }), bot.key);
    });

    it("gives the same refusal for a System Admin and for a user id that does not exist, and logs no key", async () => {
      const lines: string[] = [];
      initApiTraceConfig("mongodb");
      setStdoutWriterForTests((line) => lines.push(line));
      try {
        // The System Admin of the fixture is a service member of team-a.
        expectRefused(await call(teamAdmin.key, { user_id: admin.userId }), admin.key);
        expectRefused(await call(teamAdmin.key, { user_id: "usr-nobody" }));
        expectKey(await call(teamAdmin.key, { user_id: member.userId }), member.key);
      } finally {
        setStdoutWriterForTests(null);
        resetApiTraceConfigForTests();
      }
      expect(lines.length).toBeGreaterThan(0);
      expect([admin.key, member.key, bot.key].some((key) => lines.join("").includes(key))).toBe(false);
    });

    it("never gives a device key, not even to its owner or the System Admin", async () => {
      await tick();
      await service.createUserKey(bot.userId, { name: "laptop", kind: "device" }, true);
      for (const key of [teamAdmin.key, admin.key, bot.key]) expectKey(await call(key, { user_id: bot.userId }), bot.key);
    });

    it("answers as for no valid key when the only valid key is a device key", async () => {
      await tick();
      await service.createUserKey(bot.userId, { name: "laptop", kind: "device" }, true);
      const keys = (await store.listUserKeys(bot.userId, { limit: 50, offset: 0 })).items;
      for (const k of keys) if (k.name !== "laptop") await store.revokeUserKey(k.key_id);
      const reply = await call(teamAdmin.key, { user_id: bot.userId });
      expect(reply.status).toBe(404);
      expect(reply.body.message).toMatch(/^user_key_not_found: /);
    });

    it("refuses a call without a user key", async () => {
      const reply = await call("", { user_id: bot.userId });
      expect(reply.status).toBe(401);
    });
  });
});
