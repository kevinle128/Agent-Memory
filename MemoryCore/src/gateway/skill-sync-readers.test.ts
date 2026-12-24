/**
 * The routes and helpers that list or find skills leave a synced copy out, and its asset is private
 * to the user whose machine sent it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSkillHarness, IDS, PROJECT_A, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { listVisibleSkills, searchVisibleSkills } from "../core/skill/skill-project-view.js";
import { createSkillTools } from "../core/skill/skill-tools.js";
import { teamCatalogContentHash } from "../core/skill/team-catalog.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import {
  handleCreate,
  handleGet,
  handleGetByName,
  handleList,
  handleListing,
  handleSearch,
  handleUpdate,
  type SkillRouterDeps,
} from "./skill-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleList>[1];
const WORD = "zebracorn";
const TEAM = IDS.team_id;

let h: SkillHarness | undefined;
afterEach(() => h?.dispose());

async function setUp(market: { marketplace?: string; plugin?: string; skill_path?: string } = {}) {
  h = createSkillHarness();
  const visible = await h.core.create({ ...IDS, name: "team-notes", content: skillMd("team-notes", `${WORD} body`) });
  const content = skillMd("private-notes", `${WORD} body`);
  const sent = await h.core.receiveSyncedSkill({
    user_id: "user-owner",
    team_id: TEAM,
    machine_id: "machine-a",
    harness: "cursor",
    root_kind: "cursor_user",
    relative_path: "private-notes/SKILL.md",
    folder_hash: teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(content), is_executable: false }]),
    files: [{ path: "SKILL.md", content, encoding: "utf-8" }],
    ...market,
  }, { ownerOf: async () => "user-owner", listOf: async () => [] });
  return { visible: visible.skill_id, copy: sent.skill_id! };
}

/** A usage log that ranks both skills high for the agent, as if the copy had been viewed. */
function deps(ids: string[] = []): SkillRouterDeps {
  return {
    getSkillCore: () => h!.core,
    getAnalyticsChClient: async () => ({
      query: async () => ids.map((skill_id) => ({ skill_id, view_cnt: 9, search_cnt: 9, last_active_ts: "2026-01-01" })),
    }),
    getPromptMode: () => "chat",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as SkillRouterDeps;
}

const idsOf = (res: { code: number; data?: unknown }) => {
  expect(res.code).toBe(0);
  const data = res.data as Record<"items" | "results" | "hits", Array<{ skill_id: string }> | undefined>;
  return (data.hits ?? data.items ?? data.results ?? []).map((item) => item.skill_id);
};

describe("a synced copy and the skill routes", () => {
  it.each([
    ["the full listing", {}, "full"],
    ["the search listing", { query: WORD }, "search"],
    ["the activity listing", { mode: "activity", agent_id: IDS.agent_id }, "activity"],
  ])("is left out of %s", async (_label, over, mode) => {
    const { visible, copy } = await setUp();

    const res = await handleListing({ team_id: TEAM, ...over }, auth, "r", deps([copy, visible]));

    expect(idsOf(res)).toEqual([visible]);
    expect(res.data).toMatchObject({ mode });
  });

  it("is left out of the list and the search routes", async () => {
    const { visible } = await setUp();

    expect(idsOf(await handleList({ team_id: TEAM }, auth, "r", deps()))).toEqual([visible]);
    expect(idsOf(await handleSearch({ team_id: TEAM, query: WORD }, auth, "r", deps()))).toEqual([visible]);
  });

  it("is not found by name, and is read by id as the Skill Hub does, with the key of its owner", async () => {
    const { copy } = await setUp();
    const owner = {
      ...deps(),
      getMetadataService: async () => ({
        isConfiguredMemorySystemUserKey: () => false,
        verifyAuth: async () => ({ user_id: "user-owner", user_type: "normal", username: "owner", created_at: 0 }),
        getTeamMember: async () => ({ team_id: TEAM, user_id: "user-owner", role: "member", status: "active" }),
        getAssetById: async () => ({ owner_user_id: "user-owner", visibility: "private" }),
      }),
    } as unknown as SkillRouterDeps;

    const byName = await handleGetByName({ team_id: TEAM, skill_name: "private-notes", agent_id: IDS.agent_id }, auth, "r", owner);
    expect(byName.code).toBe(40401);
    expect((await handleGet({ team_id: TEAM, skill_id: copy, user_key: "k" }, auth, "r", owner)).code).toBe(0);
    expect((await handleGet({ team_id: TEAM, skill_id: copy }, auth, "r", owner)).code).toBe(40401);
  });

  it("is left out of the lists that the extractor and the agent skill tools use", async () => {
    const { visible } = await setUp();

    const listed = await listVisibleSkills(h!.core, { team_id: TEAM }, PROJECT_A, 50);
    expect(listed.items.map((s) => s.skill_id)).toEqual([visible]);
    const found = await searchVisibleSkills(h!.core, { team_id: TEAM }, PROJECT_A, WORD, 10);
    expect(found.map((r) => r.skill.skill_id)).toEqual([visible]);
  });
});

describe("the extraction tools and a synced copy", () => {
  const market = { marketplace: "official", plugin: "tools", skill_path: "skills/private-notes" };
  const change = { change_reason: "a fix", change_summary: ["a fix"] };

  async function run(project: boolean, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const tools = createSkillTools({
      core: h!.core, ...IDS, source_session_id: "s", auditSink: [],
      project: project ? { project_key: "git:x/y", project_hash: PROJECT_A, project_name: "x/y" } : undefined,
    });
    const tool = tools[name as keyof typeof tools] as unknown as { execute: (a: unknown, o: unknown) => Promise<string> };
    return JSON.parse(await tool.execute(args, {})) as Record<string, unknown>;
  }

  const CALLS: Array<[string, Record<string, unknown>]> = [
    ["skill_view", {}],
    ["skill_view", { version: 1 }],
    ["skill_view", { version: 9 }],
    ["skill_update", { content: skillMd("private-notes", "Better."), expected_version: 1, ...change }],
    ["skill_patch", { old_string: "body", new_string: "text", expected_version: 1, ...change }],
    ["skill_files_write", { path: "notes.txt", content: "n", expected_version: 1, ...change }],
  ];

  it.each([
    ["a personal copy", {}, false],
    ["a personal copy, in a project", {}, true],
    ["a shared copy", market, false],
    ["a shared copy, in a project", market, true],
  ] as const)("reads %s as an unknown id", async (_label, from, project) => {
    const { copy } = await setUp(from);

    for (const [name, args] of CALLS) {
      const answer = await run(project, name, { skill_id: copy, ...args });
      const unknown = await run(project, name, { skill_id: "skl-unknown", ...args });
      expect([name, args.version, answer]).toEqual([name, args.version, unknown]);
      expect(answer.error).toBe("SKILL_NOT_FOUND");
    }
    expect((await h!.core.listProposals({ team_id: TEAM, skill_id: copy })).total).toBe(0);
  });

  it.each([false, true])("still shows an ordinary skill, project %s", async (project) => {
    const { visible } = await setUp();

    for (const args of [{}, { version: 1 }]) {
      expect(await run(project, "skill_view", { skill_id: visible, ...args })).toMatchObject({ skill_id: visible, name: "team-notes" });
    }
  });
});

describe("the mark of a synced copy", () => {
  it("cannot be set through the ordinary write routes", async () => {
    const { visible, copy } = await setUp();
    const note = { change_source: "machine_sync" };
    const content = skillMd("team-notes", "new body");

    const created = await handleCreate({ ...IDS, ...note, name: "other", content: skillMd("other") }, auth, "r", deps());
    const updated = await handleUpdate({ ...IDS, ...note, skill_id: visible, content }, auth, "r", deps());
    expect([created.code, updated.code]).toEqual([40001, 40001]);

    const plain = await handleCreate({ ...IDS, origin: "machine_sync", name: "plain", content: skillMd("plain") }, auth, "r", deps());
    const listed = idsOf(await handleList({ team_id: TEAM }, auth, "r", deps()));
    expect(listed).toContain((plain.data as { skill_id: string }).skill_id);
    expect(listed).not.toContain(copy);
  });
});

describe("the asset of a synced copy", () => {
  it("is private: its owner reads it and no other member does", async () => {
    const store = new SqliteMetadataStore(":memory:");
    store.init();
    const service = new MetadataService(store, "default");
    await service.createTeam({ team_id: TEAM, name: "team", owner_user_id: "usr-lead" });
    await service.addTeamMember({ team_id: TEAM, user_id: "usr-an" });
    await service.addTeamMember({ team_id: TEAM, user_id: "usr-binh" });

    const asset = await service.createSyncedSkillAsset({ skill_id: "skl-copy", team_id: TEAM, owner_user_id: "usr-an", name: "deploy" });

    expect(asset).toMatchObject({ asset_id: "skl-copy", visibility: "private", owner_user_id: "usr-an" });
    expect((await service.checkAssetPermission({ user_id: "usr-an", asset_id: "skl-copy", action: "read" })).allowed).toBe(true);
    expect((await service.checkAssetPermission({ user_id: "usr-binh", asset_id: "skl-copy", action: "read" })).allowed).toBe(false);
    await store.close();
  });
});
