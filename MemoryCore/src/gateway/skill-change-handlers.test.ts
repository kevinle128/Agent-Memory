import type http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  IDS,
  PROJECT_A,
  createSkillHarness,
  skillMd,
  type SkillHarness,
} from "../core/skill/__contract__/skill-core-harness.js";
import { TcvdbSkillStore } from "../core/store/tcvdb/skill-store.js";
import { handleV3MetaRoute } from "../metadata/router/v3-meta-router.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import {
  handleCreate,
  handleProposalApprove,
  handleProposalReject,
  handleProposalsList,
  handlePromote,
  handleMarkTemplate,
  handleSettings,
  handleRollback,
  handleUpdate,
  handleVersions,
  handleVersionsDiff,
  makeSkillRouteTable,
  type SkillRouterDeps,
} from "./skill-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleCreate>[1];

let h: SkillHarness;
afterEach(() => h?.dispose());

function deps(extra: Partial<SkillRouterDeps> = {}): SkillRouterDeps {
  return {
    getSkillCore: () => h.core,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...extra,
  } as unknown as SkillRouterDeps;
}

const EXTRACTED = {
  change_source: "extracted",
  change_reason: "Seen in the transcript",
  change_summary: ["Adds the steps"],
};

async function createGlobal(name = "team-rules"): Promise<{ skill_id: string; version: number }> {
  const res = await handleCreate({ ...IDS, name, content: skillMd(name) }, auth, "r", deps());
  expect(res.code).toBe(0);
  return res.data as { skill_id: string; version: number };
}

/** A proposal on a global skill, made the way the extractor makes it. */
async function propose(skillId: string, name = "team-rules"): Promise<string> {
  const res = await handleUpdate(
    { ...IDS, skill_id: skillId, expected_version: 1, content: skillMd(name, "Proposed."), ...EXTRACTED },
    auth, "r", deps(),
  );
  expect(res.code).toBe(0);
  const data = res.data as { applied: boolean; proposal: { proposal_id: string } };
  expect(data.applied).toBe(false);
  return data.proposal.proposal_id;
}

describe("route table", () => {
  it("serves the new routes", () => {
    const table = makeSkillRouteTable();
    for (const path of [
      "/v3/skill/rollback", "/v3/skill/versions/diff", "/v3/skill/proposals/list",
      "/v3/skill/proposals/approve", "/v3/skill/proposals/reject",
    ]) expect(table[path], path).toBeTypeOf("function");
  });
});

describe("create and update", () => {
  it("keeps the earlier response fields and adds scope and audit fields", async () => {
    h = createSkillHarness({ mode: "code" });
    const res = await handleCreate({ ...IDS, name: "team-rules", content: skillMd("team-rules") }, auth, "r", deps());
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({
      name: "team-rules", version: 1, is_head: true, status: "active", owner_agent_id: IDS.agent_id, team_id: IDS.team_id,
      scope: "global", origin: "manual", change_source: "manual", approved_by: IDS.user_id,
      project_hash: "", change_summary: expect.any(Array),
    });
  });

  it("creates a project skill from the request", async () => {
    h = createSkillHarness({ mode: "code" });
    const res = await handleCreate(
      { ...IDS, name: "proj-skill", content: skillMd("proj-skill"), scope: "project", project_hash: PROJECT_A, project_key: "git:x/y", project_name: "x/y" },
      auth, "r", deps(),
    );
    expect(res.data).toMatchObject({ scope: "project", project_hash: PROJECT_A, project_name: "x/y", origin: "manual" });
  });

  it("answers 42205 for a project skill without a valid hash, and 40001 for a malformed hash", async () => {
    h = createSkillHarness({ mode: "code" });
    const noHash = await handleCreate({ ...IDS, name: "p", content: skillMd("p"), scope: "project" }, auth, "r", deps());
    expect(noHash.code).toBe(42205);
    const bad = await handleCreate({ ...IDS, name: "p", content: skillMd("p"), scope: "project", project_hash: "XYZ" }, auth, "r", deps());
    expect(bad.code).toBe(40001);
  });

  it("answers 42205 for an extracted skill without a project in code mode", async () => {
    h = createSkillHarness({ mode: "code" });
    const res = await handleCreate({ ...IDS, name: "x", content: skillMd("x"), ...EXTRACTED }, auth, "r", deps());
    expect(res.code).toBe(42205);
  });

  it("answers 42204 when the name is used in another scope", async () => {
    h = createSkillHarness({ mode: "code" });
    await createGlobal("shared");
    const res = await handleCreate(
      { ...IDS, name: "shared", content: skillMd("shared"), scope: "project", project_hash: PROJECT_A }, auth, "r", deps(),
    );
    expect(res.code).toBe(42204);
    const dup = await handleCreate({ ...IDS, name: "shared", content: skillMd("shared") }, auth, "r", deps());
    expect(dup.code).toBe(42201);
  });

  it("answers success with applied=false and the proposal when a system change needs approval", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const res = await handleUpdate(
      { ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "Proposed."), ...EXTRACTED },
      auth, "r", deps(),
    );
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({
      applied: false, skill_id: g.skill_id,
      proposal: { status: "pending", base_version: 1, change_reason: EXTRACTED.change_reason, change_summary: EXTRACTED.change_summary },
    });
  });
});

describe("versions", () => {
  it("returns scope and audit columns for every version", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    await handleUpdate(
      { ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "Two."), change_reason: "Why", change_summary: ["One"] },
      auth, "r", deps(),
    );
    const res = await handleVersions({ ...IDS, skill_id: g.skill_id }, auth, "r", deps());
    const items = (res.data as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((i) => i.version)).toEqual([2, 1]);
    expect(items[0]).toMatchObject({
      scope: "global", origin: "manual", change_source: "manual", change_reason: "Why", change_summary: ["One"],
      approved_by: IDS.user_id, base_version: 1, proposal_id: "", is_expired: false,
    });
    expect(items[0]).toHaveProperty("approved_at_ms");
    expect(items[0]).toHaveProperty("source_session_id");
  });
});

describe("rollback", () => {
  it("creates a new version from an old one", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    await handleUpdate({ ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "Two.") }, auth, "r", deps());
    const res = await handleRollback({ ...IDS, skill_id: g.skill_id, target_version: 1, reason: "Two was wrong" }, auth, "r", deps());
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({
      version: 3, change_source: "rollback", change_reason: "Two was wrong", change_summary: ["Restored content of v1"], base_version: 2,
    });
  });

  it("answers 40001 without a reason, and for the current version", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    await handleUpdate({ ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "Two.") }, auth, "r", deps());
    expect((await handleRollback({ ...IDS, skill_id: g.skill_id, target_version: 1 }, auth, "r", deps())).code).toBe(40001);
    expect((await handleRollback({ ...IDS, skill_id: g.skill_id, target_version: 1, reason: "" }, auth, "r", deps())).code).toBe(40001);
    expect((await handleRollback({ ...IDS, skill_id: g.skill_id, target_version: 2, reason: "x" }, auth, "r", deps())).code).toBe(40001);
  });

  it("answers 40401 for a version or skill that does not exist, 40901 when the head moved", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    expect((await handleRollback({ ...IDS, skill_id: g.skill_id, target_version: 7, reason: "x" }, auth, "r", deps())).code).toBe(40401);
    expect((await handleRollback({ ...IDS, skill_id: "skl-none", target_version: 1, reason: "x" }, auth, "r", deps())).code).toBe(40401);
    await handleUpdate({ ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "Two.") }, auth, "r", deps());
    const stale = await handleRollback({ ...IDS, skill_id: g.skill_id, target_version: 1, reason: "x", expected_version: 1 }, auth, "r", deps());
    expect(stale.code).toBe(40901);
  });

  it("checks the quota before it writes", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    await handleUpdate({ ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "Two.") }, auth, "r", deps());
    const quotaManager = { checkMemoryQuota: vi.fn(async () => ({ allowed: false, current: 5, limit: 5 })) };
    const res = await handleRollback(
      { ...IDS, skill_id: g.skill_id, target_version: 1, reason: "x" }, auth, "r", deps({ quotaManager } as never),
    );
    expect(res.code).toBe(4291);
    expect((await h.core.get({ ...IDS, skill_id: g.skill_id })).version).toBe(2);
  });
});

describe("versions/diff", () => {
  it("returns lines and counts", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    await handleUpdate({ ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "Two.") }, auth, "r", deps());
    const res = await handleVersionsDiff({ ...IDS, skill_id: g.skill_id, from_version: 1, to_version: 2 }, auth, "r", deps());
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({ skill_id: g.skill_id, from_version: 1, to_version: 2, added: 1, removed: 1, approximate: false });
    const lines = (res.data as { lines: Array<{ type: string; text: string }> }).lines;
    expect(lines.filter((l) => l.type === "added").map((l) => l.text)).toEqual(["Two."]);
    expect(lines.filter((l) => l.type === "removed").map((l) => l.text)).toEqual(["Do the thing."]);
  });

  it("answers 40001 for a bad body and 40401 for a missing version", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    expect((await handleVersionsDiff({ ...IDS, skill_id: g.skill_id, from_version: 0, to_version: 1 }, auth, "r", deps())).code).toBe(40001);
    expect((await handleVersionsDiff({ ...IDS, skill_id: g.skill_id, from_version: 1, to_version: 9 }, auth, "r", deps())).code).toBe(40401);
  });
});

describe("proposals", () => {
  it("lists by status and agent", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    const pending = await handleProposalsList({ team_id: IDS.team_id, agent_id: IDS.agent_id, status: ["pending"] }, auth, "r", deps());
    expect(pending.data).toMatchObject({ total: 1, items: [{ proposal_id: id, status: "pending", skill_id: g.skill_id }] });
    const other = await handleProposalsList({ team_id: IDS.team_id, agent_id: "agent-x" }, auth, "r", deps());
    expect((other.data as { total: number }).total).toBe(0);
    const approved = await handleProposalsList({ team_id: IDS.team_id, status: ["approved"] }, auth, "r", deps());
    expect((approved.data as { total: number }).total).toBe(0);
  });

  it("lists only the proposals of one source session", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    for (const source_session_id of ["session-7", "session-8"]) {
      await h.store.insertProposal({
        proposal_id: `prp-${source_session_id}`, team_id: IDS.team_id, owner_agent_id: IDS.agent_id, skill_id: g.skill_id,
        skill_name: "team-rules", base_version: 1, proposed_content: skillMd("team-rules", "New."), proposed_description: "d",
        proposed_files: { write: [], remove: [] }, change_reason: "r", change_summary: ["s"], source_session_id,
        created_by: "", status: "pending", created_at_ms: Date.now(), decided_at_ms: 0, decided_by: "", result_version: 0,
      });
    }

    const res = await handleProposalsList({ team_id: IDS.team_id, source_session_id: "session-7" }, auth, "r", deps());

    expect(res.data).toMatchObject({ total: 1, items: [{ proposal_id: "prp-session-7" }] });
  });

  it("answers 501, not every proposal, for a store that cannot filter by source session", async () => {
    h = createSkillHarness({ mode: "code" });
    h.store.listProposals = (opts) => TcvdbSkillStore.prototype.listProposals.call({} as TcvdbSkillStore, opts);

    const res = await handleProposalsList({ team_id: IDS.team_id, source_session_id: "session-7" }, auth, "r", deps());

    expect(res.code).toBe(501);
  });

  it("approve applies and answers with the new version", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    const res = await handleProposalApprove({ team_id: IDS.team_id, user_id: "approver", proposal_id: id }, auth, "r", deps());
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({
      applied: true,
      proposal: { status: "approved", result_version: 2, decided_by: "approver" },
      skill: { version: 2, proposal_id: id, approved_by: "approver", change_source: "extracted", change_summary: EXTRACTED.change_summary },
    });
  });

  it("a proposal made stale by a later change cannot be approved, only rejected", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    await handleUpdate({ ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "By hand.") }, auth, "r", deps());
    expect((await handleProposalApprove({ team_id: IDS.team_id, user_id: "approver", proposal_id: id }, auth, "r", deps())).code).toBe(40902);
    expect((await h.core.get({ ...IDS, skill_id: g.skill_id })).version).toBe(2);
    const rejected = await handleProposalReject({ team_id: IDS.team_id, user_id: "approver", proposal_id: id }, auth, "r", deps());
    expect(rejected.data).toMatchObject({ proposal: { status: "rejected" } });
  });

  it("approve answers 40901 with the current version when the base is gone and the sweep missed it", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    await handleUpdate({ ...IDS, skill_id: g.skill_id, expected_version: 1, content: skillMd("team-rules", "By hand.") }, auth, "r", deps());
    await h.store.insertProposal({
      proposal_id: "prp-late", team_id: IDS.team_id, owner_agent_id: IDS.agent_id, skill_id: g.skill_id, skill_name: "team-rules",
      base_version: 1, proposed_content: skillMd("team-rules", "Old."), proposed_description: "d",
      proposed_files: { write: [], remove: [] }, change_reason: "r", change_summary: ["s"], source_session_id: "",
      created_by: "", status: "pending", created_at_ms: Date.now(), decided_at_ms: 0, decided_by: "", result_version: 0,
    });
    const res = await handleProposalApprove({ team_id: IDS.team_id, user_id: "approver", proposal_id: "prp-late" }, auth, "r", deps());
    expect(res.code).toBe(40901);
    expect(res.data).toMatchObject({ current_version: 2, proposal: { status: "stale" } });
  });

  it("proposals/list requires team_id", async () => {
    h = createSkillHarness({ mode: "code" });
    expect((await handleProposalsList({ agent_id: IDS.agent_id }, auth, "r", deps())).code).toBe(40001);
  });

  it("a second decision answers 40902", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    expect((await handleProposalReject({ team_id: IDS.team_id, user_id: "u", proposal_id: id }, auth, "r", deps())).code).toBe(0);
    expect((await handleProposalReject({ team_id: IDS.team_id, user_id: "u", proposal_id: id }, auth, "r", deps())).code).toBe(40902);
    expect((await handleProposalApprove({ team_id: IDS.team_id, user_id: "u", proposal_id: id }, auth, "r", deps())).code).toBe(40902);
  });

  it("needs team_id and user_id; a proposal of another team is not found", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    expect((await handleProposalApprove({ team_id: IDS.team_id, proposal_id: id }, auth, "r", deps())).code).toBe(40001);
    expect((await handleProposalApprove({ user_id: "u", proposal_id: id }, auth, "r", deps())).code).toBe(40001);
    expect((await handleProposalApprove({ team_id: "other", user_id: "u", proposal_id: id }, auth, "r", deps())).code).toBe(40401);
    expect((await handleProposalReject({ team_id: "other", user_id: "u", proposal_id: id }, auth, "r", deps())).code).toBe(40401);
  });

  it("asks the asset ACL when a metadata service is wired, and refuses a user without write access", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    const checkAssetPermission = vi.fn(async ({ user_id }: { user_id: string }) => ({ allowed: user_id === "owner", reason: "x" }));
    const getTeamMember = vi.fn(async () => ({ role: "member", status: "active" }));
    const withAcl = deps({ getMetadataService: async () => ({ checkAssetPermission, getTeamMember }) as never });

    const denied = await handleProposalApprove({ team_id: IDS.team_id, user_id: "stranger", proposal_id: id }, auth, "r", withAcl);
    expect(denied.code).toBe(40301);
    expect(checkAssetPermission).toHaveBeenCalledWith({ user_id: "stranger", asset_id: g.skill_id, action: "write" });
    const deniedReject = await handleProposalReject({ team_id: IDS.team_id, user_id: "stranger", proposal_id: id }, auth, "r", withAcl);
    expect(deniedReject.code).toBe(40301);
    // The refusals changed nothing.
    expect((await h.core.getProposal(id, IDS.team_id))?.status).toBe("pending");

    const ok = await handleProposalApprove({ team_id: IDS.team_id, user_id: "owner", proposal_id: id }, auth, "r", withAcl);
    expect(ok.code).toBe(0);
  });

  /** A metadata service where `owner` owns every skill asset and `roles` gives each user's team role. */
  function teamMeta(roles: Record<string, { role: string; status: string }>) {
    const checkAssetPermission = vi.fn(async ({ user_id }: { user_id: string }) => ({ allowed: user_id === "owner", reason: "x" }));
    const getTeamMember = vi.fn(async (_team: string, userId: string) => roles[userId] ?? null);
    return { checkAssetPermission, getTeamMember, deps: deps({ getMetadataService: async () => ({ checkAssetPermission, getTeamMember }) as never }) };
  }

  it("an active team admin approves and rejects a proposal on a skill of another user", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const first = await propose(g.skill_id);
    const meta = teamMeta({ admin: { role: "admin", status: "active" } });

    const ok = await handleProposalApprove({ team_id: IDS.team_id, user_id: "admin", proposal_id: first }, auth, "r", meta.deps);
    expect(ok.code).toBe(0);
    expect(ok.data).toMatchObject({ proposal: { status: "approved", decided_by: "admin" } });
    expect(meta.getTeamMember).toHaveBeenCalledWith(IDS.team_id, "admin");
    expect(meta.checkAssetPermission).not.toHaveBeenCalled();

    const second = await handleUpdate(
      { ...IDS, skill_id: g.skill_id, expected_version: 2, content: skillMd("team-rules", "Again."), ...EXTRACTED },
      auth, "r", deps(),
    );
    const secondId = (second.data as { proposal: { proposal_id: string } }).proposal.proposal_id;
    const rejected = await handleProposalReject({ team_id: IDS.team_id, user_id: "admin", proposal_id: secondId }, auth, "r", meta.deps);
    expect(rejected.code).toBe(0);
  });

  it("a member who does not own the skill, or an admin who is not active, is refused", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    const meta = teamMeta({
      member: { role: "member", status: "active" },
      "old-admin": { role: "admin", status: "removed" },
    });
    for (const user_id of ["member", "old-admin"]) {
      expect((await handleProposalApprove({ team_id: IDS.team_id, user_id, proposal_id: id }, auth, "r", meta.deps)).code).toBe(40301);
      expect((await handleProposalReject({ team_id: IDS.team_id, user_id, proposal_id: id }, auth, "r", meta.deps)).code).toBe(40301);
    }
    expect((await h.core.getProposal(id, IDS.team_id))?.status).toBe("pending");
  });

  it("lists every proposal of the team for an admin, and only decidable ones for a member", async () => {
    h = createSkillHarness({ mode: "code" });
    const a = await createGlobal("rules-a");
    const b = await createGlobal("rules-b");
    const idA = await propose(a.skill_id, "rules-a");
    const idB = await propose(b.skill_id, "rules-b");
    const checkAssetPermission = vi.fn(async ({ user_id, asset_id }: { user_id: string; asset_id: string }) => ({
      allowed: user_id === "member" && asset_id === b.skill_id, reason: "x",
    }));
    const getTeamMember = vi.fn(async (_team: string, userId: string) =>
      userId === "admin" ? { role: "admin", status: "active" } : { role: "member", status: "active" });
    const meta = deps({ getMetadataService: async () => ({ checkAssetPermission, getTeamMember }) as never });
    const list = (user_id?: string, pagination?: { limit: number; offset: number }) =>
      handleProposalsList({ team_id: IDS.team_id, user_id, status: ["pending"], pagination }, auth, "r", meta);

    const forAdmin = (await list("admin")).data as { items: { proposal_id: string }[]; total: number };
    expect(forAdmin.total).toBe(2);
    expect(forAdmin.items.map((p) => p.proposal_id).sort()).toEqual([idA, idB].sort());

    const forMember = (await list("member")).data as { items: { proposal_id: string }[]; total: number };
    expect(forMember).toMatchObject({ total: 1, items: [{ proposal_id: idB }] });
    // One permission check per skill, not per proposal page.
    expect(checkAssetPermission).toHaveBeenCalledTimes(2);

    const stranger = (await list("stranger", { limit: 10, offset: 0 })).data as { total: number };
    expect(stranger.total).toBe(0);

    // Without a user, the list keeps the earlier behavior and is not filtered.
    expect(((await list()).data as { total: number }).total).toBe(2);
  });

  it("names the owner of each proposal's skill, and still lists when the lookup fails", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    const base = {
      checkAssetPermission: vi.fn(async () => ({ allowed: true, reason: "x" })),
      getTeamMember: vi.fn(async () => ({ role: "admin", status: "active" })),
    };
    const named = deps({ getMetadataService: async () => ({
      ...base,
      getAgentById: vi.fn(async () => ({ agent_id: IDS.agent_id, owner_user_id: "usr-huy", name: "default-agent-huynd" })),
      getUserById: vi.fn(async () => ({ user_id: "usr-huy", username: "huynd", display_name: "" })),
    }) as never });
    const res = await handleProposalsList({ team_id: IDS.team_id, user_id: "admin" }, auth, "r", named);
    expect(res.data).toMatchObject({
      items: [{ proposal_id: id, owner_user_id: "usr-huy", owner_name: "huynd", owner_agent_name: "default-agent-huynd" }],
    });

    const broken = deps({ getMetadataService: async () => ({
      ...base,
      getAgentById: vi.fn(async () => { throw new Error("down"); }),
    }) as never });
    const still = await handleProposalsList({ team_id: IDS.team_id, user_id: "admin" }, auth, "r", broken);
    expect(still.code).toBe(0);
    expect((still.data as { items: Record<string, unknown>[] }).items[0]).not.toHaveProperty("owner_name");
  });

  it("without a metadata service, an agent_id that is not the owner is refused", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    const id = await propose(g.skill_id);
    const res = await handleProposalApprove({ team_id: IDS.team_id, user_id: "u", agent_id: "agent-x", proposal_id: id }, auth, "r", deps());
    expect(res.code).toBe(40301);
  });
});

describe("promote and settings", () => {
  it("makes a project skill global with the same content, and the extractor can then only propose", async () => {
    h = createSkillHarness({ mode: "code" });
    const created = await handleCreate(
      { ...IDS, name: "proj-steps", content: skillMd("proj-steps"), scope: "project", project_hash: PROJECT_A, project_key: "git:x/y", project_name: "x/y" },
      auth, "r", deps(),
    );
    expect(created.code).toBe(0);
    const id = (created.data as { skill_id: string }).skill_id;
    const res = await handlePromote({ ...IDS, skill_id: id, reason: "Useful everywhere" }, auth, "r", deps());
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({ version: 2, scope: "global", origin: "manual", change_source: "promotion", change_reason: "Useful everywhere" });
    const proposed = await handleUpdate(
      { ...IDS, skill_id: id, expected_version: 2, content: skillMd("proj-steps", "Changed."), ...EXTRACTED }, auth, "r", deps(),
    );
    expect((proposed.data as { applied: boolean }).applied).toBe(false);
  });

  it("refuses a skill that is already global", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal();
    expect((await handlePromote({ ...IDS, skill_id: g.skill_id }, auth, "r", deps())).code).not.toBe(0);
  });

  it("reports the prompt mode", async () => {
    h = createSkillHarness({ mode: "code" });
    const res = await handleSettings({}, auth, "r", deps({ getPromptMode: () => "code" }));
    expect(res.data).toEqual({ prompt_mode: "code" });
  });
});

describe("mark-template", () => {
  it("marks a skill as a global template with the same content", async () => {
    h = createSkillHarness({ mode: "code" });
    const g = await createGlobal("code-review");
    const res = await handleMarkTemplate({ ...IDS, skill_id: g.skill_id, reason: "Seed template" }, auth, "r", deps());
    expect(res.code).toBe(0);
    expect(res.data).toMatchObject({ version: 2, scope: "global", origin: "template", change_source: "template" });
  });
});

describe("the record of a skill that has none", () => {
  it("is not made by a member through asset/create, so the member does not decide on the proposals of the skill", async () => {
    h = createSkillHarness({ mode: "code" });
    const store = new SqliteMetadataStore(":memory:");
    await store.init();
    try {
      const meta = new MetadataService(store);
      const userOf = async (username: string) => {
        const user = await store.createUser({ auth_provider: "local", external_id: username, username, email: `${username}@example.com` });
        return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
      };
      const owner = await userOf("owner");
      const member = await userOf("member");
      const team_id = (await store.createTeam({ name: "a", owner_user_id: owner.userId })).team_id;
      await store.addTeamMember({ team_id, user_id: member.userId, role: "member" });
      const agent_id = (await store.createAgent({ team_id, owner_user_id: owner.userId, name: "agent" })).agent_id;
      const ids = { user_id: owner.userId, team_id, agent_id };

      const created = await handleCreate({ ...ids, name: "team-rules", content: skillMd("team-rules") }, auth, "r", deps());
      const { skill_id } = created.data as { skill_id: string };
      const proposed = await handleUpdate(
        { ...ids, skill_id, expected_version: 1, content: skillMd("team-rules", "Proposed."), ...EXTRACTED }, auth, "r", deps(),
      );
      const { proposal_id } = (proposed.data as { proposal: { proposal_id: string } }).proposal;
      const approve = () => handleProposalApprove(
        { proposal_id, team_id, user_id: member.userId }, auth, "r", deps({ getMetadataService: async () => meta }),
      );
      expect((await approve()).code).toBe(40301);

      let status = 0;
      await handleV3MetaRoute(
        { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": member.key } } as unknown as http.IncomingMessage,
        {} as http.ServerResponse,
        "/v3/meta/asset/create",
        "POST",
        async <T>() => ({ asset_id: skill_id, team_id, asset_type: "skill", name: "made", owner_user_id: member.userId, source_type: "manual" }) as T,
        (_res, code) => { status = code; },
        { getMetadataService: () => meta, logger: {} as never, getSupportedAgents: () => [] },
      );

      expect(status).toBe(403);
      expect((await approve()).code).toBe(40301);
    } finally {
      await store.close();
    }
  });
});
