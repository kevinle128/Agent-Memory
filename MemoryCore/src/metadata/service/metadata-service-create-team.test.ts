import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import type { V3AuthContext } from "../router/auth.js";
import { MetadataError, MetadataService } from "./metadata-service.js";

describe("createTeamForCaller", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let adminId: string;
  let normalId: string;
  let teamAdminId: string;
  let teamId: string;

  const ctxOf = (userId: string, isSystemAdmin: boolean): V3AuthContext => ({
    token: "",
    userId,
    isAdmin: false,
    isSystemAdmin,
  });

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    store.init();
    service = new MetadataService(store);
    adminId = (await service.initAdminUser({ username: "root", user_key: "key-root" })).user_id;
    normalId = (await service.createNormalUserWithKey({ username: "normal", user_key: "key-normal" })).user_id;
    teamAdminId = (await service.createNormalUserWithKey({ username: "lead", user_key: "key-lead" })).user_id;
    teamId = (await service.createTeam({ name: "existing", owner_user_id: adminId })).team_id;
    await service.addTeamMember({ team_id: teamId, user_id: teamAdminId, role: "admin" });
  });

  afterEach(async () => {
    await store.close();
  });

  it("lets the System Admin create a team", async () => {
    const team = await service.createTeamForCaller(
      { name: "new-team", owner_user_id: adminId },
      ctxOf(adminId, true),
    );
    expect(team.owner_user_id).toBe(adminId);
    expect(team.name).toBe("new-team");
  });

  it("refuses a normal user who creates a team they own", async () => {
    await expect(
      service.createTeamForCaller({ name: "mine", owner_user_id: normalId }, ctxOf(normalId, false)),
    ).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("refuses a team admin who creates a team they own", async () => {
    const attempt = service.createTeamForCaller(
      { name: "mine", owner_user_id: teamAdminId },
      ctxOf(teamAdminId, false),
    );
    await expect(attempt).rejects.toBeInstanceOf(MetadataError);
    await expect(attempt).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("still refuses the System Admin who names another user as owner", async () => {
    await expect(
      service.createTeamForCaller({ name: "other", owner_user_id: normalId }, ctxOf(adminId, true)),
    ).rejects.toMatchObject({ code: "permission_denied" });
  });
});
