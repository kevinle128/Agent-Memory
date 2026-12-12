import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

/**
 * Only the System Admin creates teams. The caller identity comes from a real
 * user key resolved by the router, so these tests cover the whole path from
 * the `x-tdai-user-key` header to the permission check.
 */
describe("team/create at the v3 meta route", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let teamAdmin: { userId: string; key: string };
  let systemAdmin: { userId: string; key: string };

  async function makeUser(username: string, userType?: "system_admin") {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
    return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
  }

  async function call(pathname: string, key: string, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": key } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      pathname,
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
    systemAdmin = await makeUser("root", "system_admin");
    teamAdmin = await makeUser("team-admin");
    // The caller administers an existing team, but is not a System Admin.
    const team = await service.createTeam({ name: "existing", owner_user_id: teamAdmin.userId });
    const member = await store.getTeamMember(team.team_id, teamAdmin.userId);
    expect(member?.role).toBe("admin");
  });
  afterEach(async () => { await store.close(); });

  it("refuses a team admin with 403 permission_denied and creates no team", async () => {
    const before = await store.listTeamsByUser(teamAdmin.userId, { limit: 50, offset: 0 });
    const r = await call("/v3/meta/team/create", teamAdmin.key, { name: "second", owner_user_id: teamAdmin.userId });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe(403);
    expect(r.body.message).toMatch(/permission_denied|only the System Admin/);
    const after = await store.listTeamsByUser(teamAdmin.userId, { limit: 50, offset: 0 });
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
  });

  it("creates the team for the System Admin", async () => {
    const r = await call("/v3/meta/team/create", systemAdmin.key, { name: "by-admin", owner_user_id: systemAdmin.userId });
    expect(r.status).toBe(200);
    expect(r.body.code).toBe(0);
    expect(r.body.data).toMatchObject({ name: "by-admin", owner_user_id: systemAdmin.userId });
  });
});
