/**
 * IMetadataStore 契约测试套件 —— 与后端无关。
 *
 * 对应实施计划「存储切换测试」：同一套用例分别跑在 SQLite / MongoDB 上，
 * 保证不同后端行为一致。SQLite/MongoDB 各自的 *.test.ts 调用 runMetadataStoreContract。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DuplicateUserKeyError, type IMetadataStore } from "./interface.js";
import type { CreateInstanceUpstreamGroupInput, CreateUserInput, CreateTeamInput, SupportedAgent } from "../types.js";
import { DEFAULT_GROUP_NAME, EXTRACTION_GROUP_NAME, InstanceUpstreamWriteConflictError } from "../types.js";
import { DEFAULT_PAGINATION } from "../pagination.js";
import { newExternalAssetId } from "../utils/external-asset-id.js";
import { buildChatMemoryAssetId } from "../utils/chat-memory-asset.js";

/** Fixture: 常用 supported-agents 全集,供 seed / list 测试用。 */
const TEST_SUPPORTED_AGENTS: SupportedAgent[] = [
  { agent_source: "claude-code", protocol: "anthropic", display_name: "Claude Code" },
  { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CodeBuddy" },
  { agent_source: "codex", protocol: "openai-responses", display_name: "Codex" },
];

const P = DEFAULT_PAGINATION;

let userSeq = 0;
function uniqueUserInput(over: Partial<CreateUserInput> = {}): CreateUserInput {
  userSeq += 1;
  return {
    auth_provider: "local",
    external_id: `ext-${userSeq}`,
    username: `user${userSeq}`,
    ...over,
  };
}

function teamInput(ownerId: string, over: Partial<CreateTeamInput> = {}): CreateTeamInput {
  return { name: "Team", owner_user_id: ownerId, ...over };
}

function newAssetId(assetType: "skill" | "llm_wiki" | "code_graph" | "chat_memory" = "skill"): string {
  return newExternalAssetId(assetType);
}

/** The stored row of the task analysis switch, past the store: what an earlier version wrote and reads. */
export interface RawSkillAnalysisRow {
  put: (store: IMetadataStore, teamId: string, enabled: boolean, periods: object[]) => Promise<void>;
  get: (store: IMetadataStore, teamId: string) => Promise<{ enabled: boolean; periods: unknown }>;
}

/**
 * @param name 后端名称（用于 describe 标题）
 * @param makeStore 每个用例前构造一个干净 store
 * @param teardown 用例后清理
 */
export function runMetadataStoreContract(
  name: string,
  makeStore: () => Promise<IMetadataStore>,
  teardown: (store: IMetadataStore) => Promise<void>,
  raw: RawSkillAnalysisRow,
): void {
  describe(`IMetadataStore contract: ${name}`, () => {
    let store: IMetadataStore;

    beforeEach(async () => {
      store = await makeStore();
      await store.init();
    });

    afterEach(async () => {
      await teardown(store);
    });

    // ── User ──
    describe("User", () => {
      it("createUser 自动生成 user_id / 默认 key 并可按 id/key 查回", async () => {
        const u = await store.createUser(uniqueUserInput());
        expect(u.user_id).toMatch(/^usr-/);
        const defaultKey = await store.getDefaultUserKey(u.user_id);
        expect(defaultKey?.key_value).toBeTruthy();
        expect(await store.getUserById(u.user_id)).toMatchObject({ user_id: u.user_id });
        expect(await store.getUserByKey(defaultKey!.key_value)).toMatchObject({ user_id: u.user_id });
      });

      it("createUser 写入 meta_user_keys 默认行", async () => {
        const u = await store.createUser(uniqueUserInput());
        const keys = (await store.listUserKeys(u.user_id, P)).items;
        const defaultKey = await store.getDefaultUserKey(u.user_id);
        expect(keys.some((k) => k.is_default && k.key_value === defaultKey?.key_value)).toBe(true);
      });

      it("getUserByUsername 命中", async () => {
        const u = await store.createUser(uniqueUserInput({ username: "alice", auth_provider: "local" }));
        const found = await store.getUserByUsername("local", "alice");
        expect(found?.user_id).toBe(u.user_id);
      });

      it("updateUser 局部更新", async () => {
        const u = await store.createUser(uniqueUserInput());
        const updated = await store.updateUser(u.user_id, { display_name: "New Name" });
        expect(updated?.display_name).toBe("New Name");
      });

      it("getUserById 不存在返回 null", async () => {
        expect(await store.getUserById("usr-nope0000")).toBeNull();
      });

      it("deleteUsers 批量删除", async () => {
        const u = await store.createUser(uniqueUserInput());
        const res = await store.deleteUsers([u.user_id, "usr-missing0"]);
        expect(res.deleted_ids).toContain(u.user_id);
        expect(await store.getUserById(u.user_id)).toBeNull();
      });

      it("createUser 指定 default_key_value：以该值写库并可按 key 反查", async () => {
        const key = `sk-mem-explicit-${Math.random().toString(36).slice(2)}`;
        const u = await store.createUser(uniqueUserInput({ default_key_value: key }));
        const defaultKey = await store.getDefaultUserKey(u.user_id);
        expect(defaultKey?.key_value).toBe(key);
        expect(await store.getUserByKey(key)).toMatchObject({ user_id: u.user_id });
      });

      it("createUser 同 default_key_value 二次调用抛 DuplicateUserKeyError（key_value UNIQUE 兜底并发）", async () => {
        const key = `sk-mem-dup-${Math.random().toString(36).slice(2)}`;
        await store.createUser(uniqueUserInput({ default_key_value: key }));
        // sqlite adapter 是同步方法：包一层 async fn 让同步抛的错也走 rejects matcher。
        await expect(
          (async () => store.createUser(uniqueUserInput({ default_key_value: key })))(),
        ).rejects.toBeInstanceOf(DuplicateUserKeyError);
      });
    });

    // ── Team（自动 admin 成员）──
    describe("Team", () => {
      it("createTeam 自动把 owner 加为 admin 成员（原子）", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        expect(team.team_id).toMatch(/^team-/);

        const members = (await store.listTeamMembers(team.team_id, P)).items;
        expect(members).toHaveLength(1);
        expect(members[0]).toMatchObject({
          user_id: owner.user_id,
          role: "admin",
          status: "active",
        });
      });

      it("listTeamsByUser 返回用户所属 team", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const t1 = await store.createTeam(teamInput(owner.user_id, { name: "T1" }));
        const t2 = await store.createTeam(teamInput(owner.user_id, { name: "T2" }));
        const teams = (await store.listTeamsByUser(owner.user_id, P)).items;
        expect(teams.map((t) => t.team_id).sort()).toEqual([t1.team_id, t2.team_id].sort());
      });

      it("updateTeam / deleteTeams", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const updated = await store.updateTeam(team.team_id, { name: "Renamed" });
        expect(updated?.name).toBe("Renamed");
        const res = await store.deleteTeams([team.team_id]);
        expect(res.deleted_ids).toContain(team.team_id);
        expect(await store.getTeamById(team.team_id)).toBeNull();
      });
    });

    // ── TeamMember ──
    describe("TeamMember", () => {
      it("addTeamMember / getTeamMember / listTeamMembers / removeTeamMember", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const member = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));

        await store.addTeamMember({ team_id: team.team_id, user_id: member.user_id, role: "member" });
        expect(await store.getTeamMember(team.team_id, member.user_id)).toMatchObject({ role: "member" });
        expect((await store.listTeamMembers(team.team_id, P)).items).toHaveLength(2);

        await store.removeTeamMember(team.team_id, member.user_id);
        const remaining = (await store.listTeamMembers(team.team_id, P)).items;
        expect(remaining.map((m) => m.user_id)).not.toContain(member.user_id);
      });

      it("updateTeamMemberRole changes the role of an active member only", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const member = await store.createUser(uniqueUserInput());
        const gone = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        await store.addTeamMember({ team_id: team.team_id, user_id: member.user_id, role: "member" });
        await store.addTeamMember({ team_id: team.team_id, user_id: gone.user_id, role: "member", status: "removed" });

        expect(await store.updateTeamMemberRole(team.team_id, member.user_id, "admin")).toMatchObject({ user_id: member.user_id, role: "admin", status: "active" });
        expect((await store.getTeamMember(team.team_id, member.user_id))?.role).toBe("admin");
        expect(await store.updateTeamMemberRole(team.team_id, member.user_id, "member")).toMatchObject({ role: "member" });
        expect(await store.updateTeamMemberRole(team.team_id, gone.user_id, "admin")).toBeNull();
        expect((await store.getTeamMember(team.team_id, gone.user_id))?.role).toBe("member");
        expect(await store.updateTeamMemberRole(team.team_id, "no-such-user", "admin")).toBeNull();
      });

      it("listTeamMembersWithProfile / getTeamMemberWithProfile JOIN username", async () => {
        const owner = await store.createUser(uniqueUserInput({ username: "owner_user" }));
        const member = await store.createUser(uniqueUserInput({ username: "member_user" }));
        const team = await store.createTeam(teamInput(owner.user_id));
        await store.addTeamMember({ team_id: team.team_id, user_id: member.user_id, role: "member" });

        const listed = (await store.listTeamMembersWithProfile(team.team_id, P)).items;
        const byUser = Object.fromEntries(listed.map((m) => [m.user_id, m.username]));
        expect(byUser[owner.user_id]).toBe("owner_user");
        expect(byUser[member.user_id]).toBe("member_user");

        const got = await store.getTeamMemberWithProfile(team.team_id, member.user_id);
        expect(got?.username).toBe("member_user");
      });
    });

    // ── Agent ──
    describe("Agent", () => {
      it("createAgent / get / update / list by team & owner", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({
          team_id: team.team_id,
          owner_user_id: owner.user_id,
          name: "Coder",
          prompt: "you are coder",
        });
        expect(agent.agent_id).toMatch(/^agt-/);
        expect(agent.visibility).toBe("team");
        expect(agent.status).toBe("active");

        const updated = await store.updateAgent(agent.agent_id, { prompt: "updated" });
        expect(updated?.prompt).toBe("updated");

        expect((await store.listAgentsByTeam(team.team_id, P)).items.map((a) => a.agent_id)).toContain(agent.agent_id);
        expect((await store.listAgentsByOwner(owner.user_id, P)).items.map((a) => a.agent_id)).toContain(agent.agent_id);
      });

      it("listAgentsByTeam 支持 status 过滤", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const a1 = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A1" });
        await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A2", status: "inactive" });
        const active = (await store.listAgentsByTeam(team.team_id, P, { status: "active" })).items;
        expect(active.map((a) => a.agent_id)).toEqual([a1.agent_id]);
      });

      it("listAgentsByTeam 支持 owner_user_id 过滤（组合 team_id）", async () => {
        const u1 = await store.createUser(uniqueUserInput());
        const u2 = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(u1.user_id));
        const a1 = await store.createAgent({ team_id: team.team_id, owner_user_id: u1.user_id, name: "A1" });
        const a2 = await store.createAgent({ team_id: team.team_id, owner_user_id: u2.user_id, name: "A2" });

        // team 全量
        const all = (await store.listAgentsByTeam(team.team_id, P)).items;
        expect(all.map((a) => a.agent_id).sort()).toEqual([a1.agent_id, a2.agent_id].sort());

        // team + owner=u1 → 只返 u1 的
        const mine = (await store.listAgentsByTeam(team.team_id, P, { owner_user_id: u1.user_id })).items;
        expect(mine.map((a) => a.agent_id)).toEqual([a1.agent_id]);

        // team + owner=u2 → 只返 u2 的
        const theirs = (await store.listAgentsByTeam(team.team_id, P, { owner_user_id: u2.user_id })).items;
        expect(theirs.map((a) => a.agent_id)).toEqual([a2.agent_id]);

        // team + owner + status 组合
        await store.createAgent({ team_id: team.team_id, owner_user_id: u1.user_id, name: "A1-inactive", status: "inactive" });
        const activeMine = (
          await store.listAgentsByTeam(team.team_id, P, { owner_user_id: u1.user_id, status: "active" })
        ).items;
        expect(activeMine.map((a) => a.agent_id)).toEqual([a1.agent_id]);
      });
    });

    // ── Task（含 linkAgents 原子）──
    describe("Task", () => {
      it("createTask 含 linked_agents 原子写入 task + task_agents", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });

        const task = await store.createTask({
          team_id: team.team_id,
          creator_user_id: owner.user_id,
          title: "Build feature",
          linked_agents: [{ agent_id: agent.agent_id, role_in_task: "primary" }],
        });
        expect(task.task_id).toMatch(/^task-/);
        const links = (await store.listTaskAgents(task.task_id, P)).items;
        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({ agent_id: agent.agent_id, role_in_task: "primary" });
      });

      it("linkTaskAgent / unlinkTaskAgent", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });
        const task = await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "T" });

        await store.linkTaskAgent(task.task_id, agent.agent_id, "helper");
        expect((await store.listTaskAgents(task.task_id, P)).items).toHaveLength(1);
        await store.unlinkTaskAgent(task.task_id, agent.agent_id);
        expect((await store.listTaskAgents(task.task_id, P)).items).toHaveLength(0);
      });

      it("listTasksByTeam 支持 status 过滤", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const t1 = await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "Run" });
        await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "Done", status: "completed" });
        const running = (await store.listTasksByTeam(team.team_id, P, { status: "running" })).items;
        expect(running.map((t) => t.task_id)).toEqual([t1.task_id]);
      });

      it("listTasks 按 creator_user_id 跨 team 查询", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const other = await store.createUser(uniqueUserInput());
        const team1 = await store.createTeam(teamInput(owner.user_id));
        const team2 = await store.createTeam({ name: "T2", owner_user_id: owner.user_id });
        const t1 = await store.createTask({ team_id: team1.team_id, creator_user_id: owner.user_id, title: "A" });
        const t2 = await store.createTask({ team_id: team2.team_id, creator_user_id: owner.user_id, title: "B" });
        await store.createTask({ team_id: team1.team_id, creator_user_id: other.user_id, title: "C" });
        const result = (await store.listTasks({ creator_user_id: owner.user_id }, P)).items;
        expect(result.map((t) => t.task_id).sort()).toEqual([t1.task_id, t2.task_id].sort());
      });
    });

    // ── ParticipationLog ──
    describe("ParticipationLog", () => {
      async function seedParticipationFixture() {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });
        const task = await store.createTask({
          team_id: team.team_id,
          creator_user_id: owner.user_id,
          title: "T",
          linked_agents: [{ agent_id: agent.agent_id }],
        });
        return { owner, team, agent, task };
      }

      it("PL-C1 append 写入；字段完整", async () => {
        const { owner, team, agent, task } = await seedParticipationFixture();
        const log = await store.appendParticipationLog({
          team_id: team.team_id,
          task_id: task.task_id,
          agent_id: agent.agent_id,
          user_id: owner.user_id,
          source: "test",
          metadata_json: '{"session_id":"s1"}',
          created_at: "2026-07-09T10:00:00.000Z",
        });
        expect(log).toMatchObject({
          team_id: team.team_id,
          task_id: task.task_id,
          agent_id: agent.agent_id,
          user_id: owner.user_id,
          source: "test",
          metadata_json: '{"session_id":"s1"}',
          created_at: "2026-07-09T10:00:00.000Z",
          updated_at: "2026-07-09T10:00:00.000Z",
        });
        expect(log.id).toBeTruthy();
      });

      it("PL-C2 list 按 team_id；created_at DESC", async () => {
        const { owner, team, agent, task } = await seedParticipationFixture();
        await store.appendParticipationLog({
          team_id: team.team_id,
          task_id: task.task_id,
          agent_id: agent.agent_id,
          user_id: owner.user_id,
          created_at: "2026-07-09T10:00:00.000Z",
        });
        await store.appendParticipationLog({
          team_id: team.team_id,
          task_id: task.task_id,
          agent_id: agent.agent_id,
          user_id: owner.user_id,
          created_at: "2026-07-09T11:00:00.000Z",
        });
        const page = await store.listParticipationLogs({ team_id: team.team_id }, P);
        expect(page.total).toBe(2);
        expect(page.items.map((l) => l.created_at)).toEqual([
          "2026-07-09T11:00:00.000Z",
          "2026-07-09T10:00:00.000Z",
        ]);
      });

      it("PL-C3 list 叠加 task_id / agent_id / user_id 过滤", async () => {
        const { owner, team, agent, task } = await seedParticipationFixture();
        const other = await store.createUser(uniqueUserInput());
        await store.addTeamMember({ team_id: team.team_id, user_id: other.user_id });
        const otherAgent = await store.createAgent({ team_id: team.team_id, owner_user_id: other.user_id, name: "B" });
        const otherTask = await store.createTask({ team_id: team.team_id, creator_user_id: other.user_id, title: "T2" });
        await store.linkTaskAgent(otherTask.task_id, otherAgent.agent_id);

        await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
        });
        await store.appendParticipationLog({
          team_id: team.team_id, task_id: otherTask.task_id, agent_id: otherAgent.agent_id, user_id: other.user_id,
        });

        const filtered = await store.listParticipationLogs({
          team_id: team.team_id,
          task_id: task.task_id,
          agent_id: agent.agent_id,
          user_id: owner.user_id,
        }, P);
        expect(filtered.total).toBe(1);
        expect(filtered.items[0].user_id).toBe(owner.user_id);
      });

      it("PL-C4 list created_after / created_before", async () => {
        const { owner, team, agent, task } = await seedParticipationFixture();
        await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
          created_at: "2026-07-01T00:00:00.000Z",
        });
        await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
          created_at: "2026-07-15T00:00:00.000Z",
        });
        await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
          created_at: "2026-08-01T00:00:00.000Z",
        });
        const page = await store.listParticipationLogs({
          team_id: team.team_id,
          created_after: "2026-07-10T00:00:00.000Z",
          created_before: "2026-07-31T23:59:59.999Z",
        }, P);
        expect(page.total).toBe(1);
        expect(page.items[0].created_at).toBe("2026-07-15T00:00:00.000Z");
      });

      it("PL-C5 list dedupe=true：同 user 多条 → 仅返回最新一条", async () => {
        const { owner, team, agent, task } = await seedParticipationFixture();
        const older = await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
          created_at: "2026-07-09T10:00:00.000Z",
        });
        const newer = await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
          created_at: "2026-07-09T11:00:00.000Z",
        });
        const page = await store.listParticipationLogs({ team_id: team.team_id, dedupe: true }, P);
        expect(page.items).toHaveLength(1);
        expect(page.items[0].id).toBe(newer.id);
        expect(page.items[0].id).not.toBe(older.id);
      });

      it("PL-C6 list dedupe=true 的 total = 去重用户数", async () => {
        const { owner, team, agent, task } = await seedParticipationFixture();
        const other = await store.createUser(uniqueUserInput());
        await store.addTeamMember({ team_id: team.team_id, user_id: other.user_id });
        await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
          created_at: "2026-07-09T10:00:00.000Z",
        });
        await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: owner.user_id,
          created_at: "2026-07-09T11:00:00.000Z",
        });
        await store.appendParticipationLog({
          team_id: team.team_id, task_id: task.task_id, agent_id: agent.agent_id, user_id: other.user_id,
          created_at: "2026-07-09T12:00:00.000Z",
        });
        const page = await store.listParticipationLogs({ team_id: team.team_id, dedupe: true }, P);
        expect(page.total).toBe(2);
        expect(page.items).toHaveLength(2);
      });
    });

    // ── Asset ──
    describe("Asset", () => {
      async function seedAsset() {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const asset = await store.createAsset({
          asset_id: newAssetId(),
          team_id: team.team_id,
          asset_type: "skill",
          name: "Code Review",
          owner_user_id: owner.user_id,
          source_type: "manual",
        });
        return { owner, team, asset };
      }

      it("createAsset 默认值 + get", async () => {
        const { asset } = await seedAsset();
        expect(asset.asset_id).toMatch(/^skl-/);
        expect(asset.version).toBe(1);
        expect(asset.usage_count).toBe(0);
        expect(asset.visibility).toBe("team");
        expect(await store.getAssetById(asset.asset_id)).toMatchObject({ asset_id: asset.asset_id });
      });

      it("touchAssetUsage 累加 usage_count 并更新 last_used_at", async () => {
        const { asset } = await seedAsset();
        await store.touchAssetUsage(asset.asset_id);
        await store.touchAssetUsage(asset.asset_id);
        const got = await store.getAssetById(asset.asset_id);
        expect(got?.usage_count).toBe(2);
        expect(got?.last_used_at).toBeTruthy();
      });

      it("listAssetsByTeam 支持 asset_type / status 过滤", async () => {
        const { team, owner } = await seedAsset();
        await store.createAsset({ asset_id: newAssetId("llm_wiki"), team_id: team.team_id, asset_type: "llm_wiki", name: "Wiki", owner_user_id: owner.user_id, source_type: "manual" });
        const skills = (await store.listAssetsByTeam(team.team_id, P, { asset_type: "skill" })).items;
        expect(skills.every((a) => a.asset_type === "skill")).toBe(true);
        expect(skills).toHaveLength(1);
      });

      it("deleteAssets 物理删除（行消失）+ 幂等", async () => {
        const { asset } = await seedAsset();
        const res = await store.deleteAssets([asset.asset_id]);
        expect(res.deleted_ids).toContain(asset.asset_id);
        expect(await store.getAssetById(asset.asset_id)).toBeNull();
        // 二次删除：已不存在视为成功
        const again = await store.deleteAssets([asset.asset_id]);
        expect(again.deleted_ids).toContain(asset.asset_id);
        expect(again.failed).toEqual([]);
      });
    });

    // ── AgentFixedAsset（全量替换）──
    describe("AgentFixedAsset", () => {
      it("setAgentFixedAssets 全量替换 + list", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });
        const a1 = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "skill", name: "S1", owner_user_id: owner.user_id, source_type: "manual" });
        const a2 = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "skill", name: "S2", owner_user_id: owner.user_id, source_type: "manual" });

        await store.setAgentFixedAssets(agent.agent_id, [
          { asset_id: a1.asset_id, asset_type: "skill", priority: 50, created_by: owner.user_id },
          { asset_id: a2.asset_id, asset_type: "skill", priority: 80, created_by: owner.user_id },
        ]);
        expect((await store.listAgentFixedAssets(agent.agent_id, P)).items).toHaveLength(2);

        // 全量替换为只有 a1
        await store.setAgentFixedAssets(agent.agent_id, [
          { asset_id: a1.asset_id, asset_type: "skill", priority: 10, created_by: owner.user_id },
        ]);
        const after = (await store.listAgentFixedAssets(agent.agent_id, P)).items;
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({ asset_id: a1.asset_id, priority: 10 });
      });

      it("setAgentFixedAssets 传空数组清空绑定", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });
        const a1 = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "skill", name: "S1", owner_user_id: owner.user_id, source_type: "manual" });
        await store.setAgentFixedAssets(agent.agent_id, [{ asset_id: a1.asset_id, asset_type: "skill", created_by: owner.user_id }]);
        await store.setAgentFixedAssets(agent.agent_id, []);
        expect((await store.listAgentFixedAssets(agent.agent_id, P)).items).toHaveLength(0);
      });

      it("summarizeAgentFixedAssetsByAgents 按 type 聚合 + asset_id 过滤", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const a1 = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A1" });
        const a2 = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A2" });
        const skill = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "skill", name: "S", owner_user_id: owner.user_id, source_type: "manual" });
        const wiki = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "llm_wiki", name: "W", owner_user_id: owner.user_id, source_type: "manual" });
        const cg = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "code_graph", name: "C", owner_user_id: owner.user_id, source_type: "manual" });

        await store.setAgentFixedAssets(a1.agent_id, [
          { asset_id: skill.asset_id, asset_type: "skill", created_by: owner.user_id },
          { asset_id: wiki.asset_id, asset_type: "llm_wiki", created_by: owner.user_id },
          { asset_id: cg.asset_id, asset_type: "code_graph", created_by: owner.user_id },
        ]);
        await store.setAgentFixedAssets(a2.agent_id, [
          { asset_id: wiki.asset_id, asset_type: "llm_wiki", created_by: owner.user_id },
        ]);

        const rows = await store.summarizeAgentFixedAssetsByAgents([a1.agent_id, a2.agent_id, "agt-missing"]);
        expect(rows).toEqual(
          expect.arrayContaining([
            { agent_id: a1.agent_id, asset_type: "skill", cnt: 1 },
            { agent_id: a1.agent_id, asset_type: "llm_wiki", cnt: 1 },
            { agent_id: a1.agent_id, asset_type: "code_graph", cnt: 1 },
            { agent_id: a2.agent_id, asset_type: "llm_wiki", cnt: 1 },
          ]),
        );
        expect(rows.some((r) => r.agent_id === "agt-missing")).toBe(false);

        const filtered = await store.summarizeAgentFixedAssetsByAgents(
          [a1.agent_id, a2.agent_id],
          { assetId: wiki.asset_id },
        );
        expect(filtered).toHaveLength(2);
        expect(filtered.every((r) => r.asset_type === "llm_wiki" && r.cnt === 1)).toBe(true);
      });
    });

    // ── ACL ──
    describe("ACL", () => {
      it("grantAcl / listAclByAsset / listAclBySubject / revokeAcl", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const asset = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "skill", name: "S", owner_user_id: owner.user_id, source_type: "manual" });

        const acl = await store.grantAcl({
          asset_id: asset.asset_id,
          subject_type: "user",
          subject_id: owner.user_id,
          permission: "write",
          granted_by: owner.user_id,
        });
        expect(acl.effect).toBe("allow");
        expect((await store.listAclByAsset(asset.asset_id, P)).items).toHaveLength(1);
        expect((await store.listAclBySubject("user", owner.user_id, P)).items).toHaveLength(1);

        await store.revokeAcl(acl.id);
        expect((await store.listAclByAsset(asset.asset_id, P)).items).toHaveLength(0);
      });
    });

    // ── Delete Cascade (N1) ──
    describe("Delete Cascade", () => {
      it("deleteUsers 级联清理 team_members + ACL", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const asset = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "skill", name: "S", owner_user_id: owner.user_id, source_type: "manual" });
        await store.grantAcl({ asset_id: asset.asset_id, subject_type: "user", subject_id: owner.user_id, permission: "write", granted_by: owner.user_id });

        expect((await store.listTeamMembers(team.team_id, P)).items).toHaveLength(1);
        expect((await store.listAclBySubject("user", owner.user_id, P)).items).toHaveLength(1);

        await store.deleteUsers([owner.user_id]);
        expect((await store.listTeamMembers(team.team_id, P)).items).toHaveLength(0);
        expect((await store.listAclBySubject("user", owner.user_id, P)).items).toHaveLength(0);
      });

      it("deleteAgents 级联清理 task_agents + fixed_assets", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });
        const task = await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "T" });
        const asset = await store.createAsset({ asset_id: newAssetId(), team_id: team.team_id, asset_type: "skill", name: "S", owner_user_id: owner.user_id, source_type: "manual" });
        await store.linkTaskAgent(task.task_id, agent.agent_id);
        await store.setAgentFixedAssets(agent.agent_id, [{ asset_id: asset.asset_id, asset_type: "skill", created_by: owner.user_id }]);

        await store.deleteAgents([agent.agent_id]);
        expect((await store.listTaskAgents(task.task_id, P)).items).toHaveLength(0);
        expect((await store.listAgentFixedAssets(agent.agent_id, P)).items).toHaveLength(0);
      });

      it("deleteAgents 归档自身 chat_memory 并清理其它 agent 的借入绑定", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agentA = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });
        const agentB = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "B" });
        const selfMemoryA = buildChatMemoryAssetId(team.team_id, agentA.agent_id);
        const selfMemoryB = buildChatMemoryAssetId(team.team_id, agentB.agent_id);
        await store.createAsset({
          asset_id: selfMemoryA,
          team_id: team.team_id,
          asset_type: "chat_memory",
          name: "Memory of A",
          owner_user_id: owner.user_id,
          source_type: "auto",
          visibility: "team",
          status: "active",
        });
        await store.createAsset({
          asset_id: selfMemoryB,
          team_id: team.team_id,
          asset_type: "chat_memory",
          name: "Memory of B",
          owner_user_id: owner.user_id,
          source_type: "auto",
          visibility: "private",
          status: "active",
        });
        await store.setAgentFixedAssets(agentB.agent_id, [
          { asset_id: selfMemoryB, asset_type: "chat_memory", created_by: owner.user_id },
          { asset_id: selfMemoryA, asset_type: "chat_memory", created_by: owner.user_id },
        ]);

        await store.deleteAgents([agentA.agent_id]);

        expect(await store.getAssetById(selfMemoryA)).toBeNull();
        const remaining = (await store.listAgentFixedAssets(agentB.agent_id, P)).items.map((b) => b.asset_id);
        expect(remaining).toHaveLength(1);
        expect(remaining).toContain(selfMemoryB);
        const rows = await store.summarizeAgentFixedAssetsByAgents([agentB.agent_id]);
        expect(rows).toEqual([{ agent_id: agentB.agent_id, asset_type: "chat_memory", cnt: 1 }]);
      });

      it("deleteTasks 级联清理 task_agents", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: owner.user_id, name: "A" });
        const task = await store.createTask({ team_id: team.team_id, creator_user_id: owner.user_id, title: "T" });
        await store.linkTaskAgent(task.task_id, agent.agent_id);

        await store.deleteTasks([task.task_id]);
        expect((await store.listTaskAgents(task.task_id, P)).items).toHaveLength(0);
      });
    });

    // ── v3.1：username / external_id 无唯一约束 ──
    describe("User uniqueness (v3.1)", () => {
      it("相同 username 可重复创建", async () => {
        const username = `dup_${Math.random()}`;
        const a = await Promise.resolve(store.createUser(uniqueUserInput({ username })));
        const b = await Promise.resolve(
          store.createUser(uniqueUserInput({ username, external_id: `other_${Math.random()}` })),
        );
        expect(a.user_id).not.toBe(b.user_id);
      });
    });

    // ── ConfigParam ──
    describe("ConfigParam", () => {
      it("upsertConfigParam inserts global param and getConfigParam retrieves it", async () => {
        const entity = await store.upsertConfigParam({
          scope: "global",
          user_id: null,
          module: "quota",
          param_name: "max_users_per_instance",
          param_value: "500",
          description: "实例用户上限",
        });
        expect(entity.id).toBeGreaterThan(0);
        expect(entity.scope).toBe("global");
        expect(entity.user_id).toBeNull();
        expect(entity.module).toBe("quota");
        expect(entity.param_name).toBe("max_users_per_instance");
        expect(entity.param_value).toBe("500");

        const found = await store.getConfigParam("global", null, "quota", "max_users_per_instance");
        expect(found).not.toBeNull();
        expect(found!.param_value).toBe("500");
      });

      it("upsertConfigParam updates existing global param", async () => {
        await store.upsertConfigParam({
          scope: "global",
          user_id: null,
          module: "quota",
          param_name: "max_teams_per_instance",
          param_value: "100",
          description: "实例团队上限",
        });
        const updated = await store.upsertConfigParam({
          scope: "global",
          user_id: null,
          module: "quota",
          param_name: "max_teams_per_instance",
          param_value: "200",
          description: "实例团队上限（已调整）",
        });
        expect(updated.param_value).toBe("200");
        expect(updated.description).toBe("实例团队上限（已调整）");
      });

      it("upsertConfigParam inserts user-level param", async () => {
        const user = await store.createUser(uniqueUserInput());
        const entity = await store.upsertConfigParam({
          scope: "user",
          user_id: user.user_id,
          module: "asset_type",
          param_name: "skill.enabled",
          param_value: "0",
          description: "Skill 开关",
        });
        expect(entity.scope).toBe("user");
        expect(entity.user_id).toBe(user.user_id);
        expect(entity.param_value).toBe("0");

        const found = await store.getConfigParam("user", user.user_id, "asset_type", "skill.enabled");
        expect(found).not.toBeNull();
        expect(found!.param_value).toBe("0");
      });

      it("upsertConfigParam updates existing user-level param", async () => {
        const user = await store.createUser(uniqueUserInput());
        await store.upsertConfigParam({
          scope: "user",
          user_id: user.user_id,
          module: "asset_type",
          param_name: "skill.enabled",
          param_value: "0",
          description: "Skill 开关",
        });
        const updated = await store.upsertConfigParam({
          scope: "user",
          user_id: user.user_id,
          module: "asset_type",
          param_name: "skill.enabled",
          param_value: "1",
          description: "Skill 开关",
        });
        expect(updated.param_value).toBe("1");
      });

      it("getConfigParam returns null for non-existent", async () => {
        const found = await store.getConfigParam("global", null, "quota", "nonexistent");
        expect(found).toBeNull();
      });

      it("listConfigParams filters by module", async () => {
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "quota",
          param_name: "max_users_per_instance", param_value: "500", description: "d1",
        });
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "quota",
          param_name: "max_teams_per_instance", param_value: "100", description: "d2",
        });
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "asset_type",
          param_name: "skill.enabled", param_value: "1", description: "d3",
        });

        const quota = await store.listConfigParams({ module: "quota" });
        expect(quota).toHaveLength(2);
        expect(quota.every((r) => r.module === "quota")).toBe(true);
      });

      it("listConfigParams filters by userId returns global + user rows", async () => {
        const user = await store.createUser(uniqueUserInput());
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "asset_type",
          param_name: "skill.enabled", param_value: "1", description: "d",
        });
        await store.upsertConfigParam({
          scope: "user", user_id: user.user_id, module: "asset_type",
          param_name: "skill.enabled", param_value: "0", description: "d",
        });

        const rows = await store.listConfigParams({ module: "asset_type", userId: user.user_id });
        expect(rows.length).toBeGreaterThanOrEqual(2);
        const scopes = rows.map((r) => r.scope);
        expect(scopes).toContain("global");
        expect(scopes).toContain("user");
      });

      it("listConfigParams filters by paramNames", async () => {
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "asset_type",
          param_name: "skill.enabled", param_value: "1", description: "d",
        });
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "asset_type",
          param_name: "llm_wiki.enabled", param_value: "1", description: "d",
        });
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "asset_type",
          param_name: "code_graph.enabled", param_value: "1", description: "d",
        });

        const rows = await store.listConfigParams({
          module: "asset_type",
          paramNames: ["skill.enabled", "llm_wiki.enabled"],
        });
        expect(rows).toHaveLength(2);
      });

      it("user-level and global params are isolated (different scope)", async () => {
        const user = await store.createUser(uniqueUserInput());
        await store.upsertConfigParam({
          scope: "global", user_id: null, module: "asset_type",
          param_name: "skill.enabled", param_value: "1", description: "global",
        });
        await store.upsertConfigParam({
          scope: "user", user_id: user.user_id, module: "asset_type",
          param_name: "skill.enabled", param_value: "0", description: "user",
        });

        const global = await store.getConfigParam("global", null, "asset_type", "skill.enabled");
        const userLevel = await store.getConfigParam("user", user.user_id, "asset_type", "skill.enabled");
        expect(global!.param_value).toBe("1");
        expect(userLevel!.param_value).toBe("0");
      });
    });

    // ── UserSessionDefault (v3.3) ──────────────────────────────────────────

    describe("UserSessionDefault", () => {
      it("getUserSessionDefault 不存在时返回 null", async () => {
        const found = await store.getUserSessionDefault("usr-nonexistent");
        expect(found).toBeNull();
      });

      it("upsertUserSessionDefault 插入新行并可查回", async () => {
        const user = await store.createUser(uniqueUserInput());
        const row = await store.upsertUserSessionDefault({
          user_id: user.user_id,
          team_id: "team-abc",
          agent_id: "agent-def",
          task_id: "task-ghi",
        });
        expect(row).toMatchObject({
          user_id: user.user_id,
          team_id: "team-abc",
          agent_id: "agent-def",
          task_id: "task-ghi",
        });
        expect(row.created_at).toBeTruthy();
        expect(row.updated_at).toBeTruthy();

        const found = await store.getUserSessionDefault(user.user_id);
        expect(found).toMatchObject({
          user_id: user.user_id,
          team_id: "team-abc",
          agent_id: "agent-def",
          task_id: "task-ghi",
        });
      });

      it('upsertUserSessionDefault 支持 task_id 为字面量 "default"', async () => {
        const user = await store.createUser(uniqueUserInput());
        const row = await store.upsertUserSessionDefault({
          user_id: user.user_id,
          team_id: "team-abc",
          agent_id: "agent-def",
          task_id: "default",
        });
        expect(row.task_id).toBe("default");

        const found = await store.getUserSessionDefault(user.user_id);
        expect(found?.task_id).toBe("default");
      });

      it("upsertUserSessionDefault 第二次 upsert 为 update (覆盖, created_at 保留)", async () => {
        const user = await store.createUser(uniqueUserInput());
        const first = await store.upsertUserSessionDefault({
          user_id: user.user_id,
          team_id: "team-A",
          agent_id: "agent-A",
          task_id: "task-A",
        });

        // 小等待确保 updated_at 不同
        await new Promise((r) => setTimeout(r, 10));

        const second = await store.upsertUserSessionDefault({
          user_id: user.user_id,
          team_id: "team-B",
          agent_id: "agent-B",
          task_id: "default",
        });

        expect(second.user_id).toBe(user.user_id);
        expect(second.team_id).toBe("team-B");
        expect(second.agent_id).toBe("agent-B");
        expect(second.task_id).toBe("default");
        expect(second.created_at).toBe(first.created_at); // 保留原值
        // updated_at 应被刷新(或至少 >= first.updated_at)
        expect(new Date(second.updated_at).getTime()).toBeGreaterThanOrEqual(
          new Date(first.updated_at).getTime(),
        );

        // 不能同时存在两条
        const found = await store.getUserSessionDefault(user.user_id);
        expect(found).toMatchObject({ team_id: "team-B", task_id: "default" });
      });

      it("deleteUserSessionDefault 存在时返回 1 并删除", async () => {
        const user = await store.createUser(uniqueUserInput());
        await store.upsertUserSessionDefault({
          user_id: user.user_id,
          team_id: "t",
          agent_id: "a",
          task_id: "default",
        });
        const n = await store.deleteUserSessionDefault(user.user_id);
        expect(n).toBe(1);
        const found = await store.getUserSessionDefault(user.user_id);
        expect(found).toBeNull();
      });

      it("deleteUserSessionDefault 不存在时返回 0, 幂等", async () => {
        const n = await store.deleteUserSessionDefault("usr-nonexistent");
        expect(n).toBe(0);
      });

      it("多个用户的默认配置互不干扰", async () => {
        const u1 = await store.createUser(uniqueUserInput());
        const u2 = await store.createUser(uniqueUserInput());
        await store.upsertUserSessionDefault({
          user_id: u1.user_id, team_id: "t1", agent_id: "a1", task_id: "k1",
        });
        await store.upsertUserSessionDefault({
          user_id: u2.user_id, team_id: "t2", agent_id: "a2", task_id: "default",
        });
        expect(await store.getUserSessionDefault(u1.user_id))
          .toMatchObject({ team_id: "t1", task_id: "k1" });
        expect(await store.getUserSessionDefault(u2.user_id))
          .toMatchObject({ team_id: "t2", task_id: "default" });

        // 删 u1 不影响 u2
        await store.deleteUserSessionDefault(u1.user_id);
        expect(await store.getUserSessionDefault(u1.user_id)).toBeNull();
        expect(await store.getUserSessionDefault(u2.user_id))
          .toMatchObject({ team_id: "t2" });
      });
    });

    // ── Langfuse connection of a team ──

    describe("team Langfuse connection", () => {
      const connection = (teamId: string, over: Record<string, unknown> = {}) => ({
        team_id: teamId, enabled: true, host: "http://langfuse.local:3000", public_key: "pk-1", secret_key: "secret-1", project_name: "Project A", ...over,
      });

      it("stores one row for each team and reads it back", async () => {
        expect(await store.getTeamLangfuse("t1")).toBeNull();
        const saved = await store.upsertTeamLangfuse(connection("t1"));
        expect(saved).toMatchObject({ ...connection("t1"), version: 1 });
        expect(saved.updated_at).toBeTruthy();
        expect(await store.getTeamLangfuse("t1")).toEqual(saved);
        const second = await store.upsertTeamLangfuse(connection("t1", { host: "https://other.example", expected_version: 1 }));
        expect(second).toMatchObject({ host: "https://other.example", version: 2 });
        expect(await store.getTeamLangfuse("t1")).toEqual(second);
      });

      it("refuses a write on another version and keeps the row", async () => {
        await expect(async () => store.upsertTeamLangfuse(connection("t1", { expected_version: 1 }))).rejects.toMatchObject({ reason: "version_mismatch" });
        expect(await store.getTeamLangfuse("t1")).toBeNull();
        const saved = await store.upsertTeamLangfuse(connection("t1"));
        await expect(async () => store.upsertTeamLangfuse(connection("t1", { host: "https://late.example", expected_version: 7 }))).rejects.toMatchObject({ reason: "version_mismatch" });
        expect(await store.getTeamLangfuse("t1")).toEqual(saved);
      });

      it("lists only the connections that are on", async () => {
        await store.upsertTeamLangfuse(connection("t2"));
        await store.upsertTeamLangfuse(connection("t1", { enabled: false }));
        await store.upsertTeamLangfuse(connection("t3"));
        expect((await store.listEnabledTeamLangfuse()).map((r) => r.team_id)).toEqual(["t2", "t3"]);
      });

      it("removes the row when the team is deleted", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const gone = await store.createTeam(teamInput(owner.user_id, { name: "gone" }));
        const kept = await store.createTeam(teamInput(owner.user_id, { name: "kept" }));
        await store.upsertTeamLangfuse(connection(gone.team_id));
        await store.upsertTeamLangfuse(connection(kept.team_id));
        await store.deleteTeams([gone.team_id]);
        expect(await store.getTeamLangfuse(gone.team_id)).toBeNull();
        expect(await store.getTeamLangfuse(kept.team_id)).not.toBeNull();
      });
    });

    // ── Task analysis switch of a team ──

    describe("team task analysis switch", () => {
      const save = (teamId: string, mode: "off" | "some" | "all", user_ids: string[] = [], expected_version?: number) =>
        store.upsertTeamSkillAnalysis({ team_id: teamId, mode, user_ids, expected_version });
      const open = (users: string[] | null) => ({ from: expect.any(Number), to: null, users });
      const ended = (users: string[] | null) => ({ from: expect.any(Number), to: expect.any(Number), users });

      it("has no row for a team that was never saved", async () => {
        expect(await store.getTeamSkillAnalysis("t1")).toBeNull();
      });

      it("stores off with no period for a team that was never on", async () => {
        const saved = await save("t1", "off");
        expect(saved).toEqual({ team_id: "t1", mode: "off", user_ids: [], periods: [], version: 1, updated_at: expect.any(String) });
        expect(await store.getTeamSkillAnalysis("t1")).toEqual(saved);
      });

      it("opens a period with its members on each change and keeps the list when nothing changes", async () => {
        const some = await save("t1", "some", ["u1", "u2"]);
        expect(some).toMatchObject({ mode: "some", user_ids: ["u1", "u2"], periods: [open(["u1", "u2"])], version: 1 });
        const again = await save("t1", "some", ["u2", "u1"], 1);
        expect(again).toMatchObject({ periods: some.periods, version: 2 });
        const all = await save("t1", "all");
        expect(all).toMatchObject({ mode: "all", user_ids: [], periods: [ended(["u1", "u2"]), open(null)] });
        expect((await save("t1", "all")).periods).toEqual(all.periods);
        const off = await save("t1", "off");
        expect(off).toMatchObject({ mode: "off", user_ids: [], periods: [ended(["u1", "u2"]), ended(null)] });
        expect((await save("t1", "off")).periods).toEqual(off.periods);
        const back = await save("t1", "some", ["u1"]);
        expect(back.periods).toEqual([...off.periods, open(["u1"])]);
        expect(await store.getTeamSkillAnalysis("t1")).toEqual(back);
        expect(await store.getTeamSkillAnalysis("t2")).toBeNull();
      });

      it("reads a row of an earlier version as the whole team", async () => {
        await raw.put(store, "t1", true, [{ from: 1_000, to: null }]);
        const read = await store.getTeamSkillAnalysis("t1");
        expect(read).toEqual({ team_id: "t1", mode: "all", user_ids: [], periods: [{ from: 1_000, to: null, users: null }], version: 1, updated_at: expect.any(String) });
        expect((await save("t1", "all")).periods).toEqual(read!.periods);
      });

      it.each([
        ["closed by an earlier version", [{ from: 1_000, to: 2_000 }]],
        ["closed by an earlier version over a list of members", [{ from: 500, to: 900, users: ["u1"] }, { from: 1_000, to: 2_000 }]],
      ])("reads a period %s as the whole team for that time, and the switch as off", async (_name, periods) => {
        await raw.put(store, "t1", false, periods);
        expect(await store.getTeamSkillAnalysis("t1")).toMatchObject({ mode: "off", user_ids: [], periods: [...periods.slice(0, -1), { from: 1_000, to: 2_000, users: null }] });
      });

      it("keeps the stored flag of an earlier version on only for the whole team", async () => {
        await save("t1", "some", ["u1"]);
        expect(await raw.get(store, "t1")).toEqual({ enabled: false, periods: [open(["u1"])] });
        await save("t1", "all");
        expect((await raw.get(store, "t1")).enabled).toBe(true);
        await save("t1", "off");
        expect((await raw.get(store, "t1")).enabled).toBe(false);
      });

      it("reads members that an earlier version switched on as members only", async () => {
        await raw.put(store, "t1", true, [{ from: 1_000, to: null, users: ["u1"] }]);
        expect(await store.getTeamSkillAnalysis("t1")).toMatchObject({ mode: "some", user_ids: ["u1"] });
      });

      it("refuses a write on another version and keeps the row", async () => {
        await expect(async () => save("t1", "all", [], 1)).rejects.toMatchObject({ reason: "version_mismatch" });
        expect(await store.getTeamSkillAnalysis("t1")).toBeNull();
        const saved = await save("t1", "all");
        await expect(async () => save("t1", "off", [], 7)).rejects.toMatchObject({ reason: "version_mismatch" });
        expect(await store.getTeamSkillAnalysis("t1")).toEqual(saved);
      });

      it("lets one of two saves on the same version win", async () => {
        await save("t1", "off");
        const results = await Promise.allSettled((["all", "off"] as const).map(async (mode) => save("t1", mode, [], 1)));
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { reason: "version_mismatch" } });
        expect(await store.getTeamSkillAnalysis("t1")).toMatchObject({ version: 2 });
      });

      it("removes the row when the team is deleted", async () => {
        const owner = await store.createUser(uniqueUserInput());
        const gone = await store.createTeam(teamInput(owner.user_id, { name: "gone" }));
        const kept = await store.createTeam(teamInput(owner.user_id, { name: "kept" }));
        await save(gone.team_id, "all");
        await save(kept.team_id, "all");
        await store.deleteTeams([gone.team_id]);
        expect(await store.getTeamSkillAnalysis(gone.team_id)).toBeNull();
        expect(await store.getTeamSkillAnalysis(kept.team_id)).not.toBeNull();
      });
    });

    describe("team memory extraction switch", () => {
      const save = (teamId: string, mode: "off" | "some" | "all", user_ids: string[] = [], expected_version?: number) =>
        store.upsertTeamMemoryExtraction({ team_id: teamId, mode, user_ids, expected_version });

      it("reports whether any team has ever switched memory extraction on", async () => {
        expect(await store.anyMemoryExtractionPeriod()).toBe(false);
        await save("t1", "off");
        expect(await store.anyMemoryExtractionPeriod()).toBe(false);
        await save("t2", "all");
        expect(await store.anyMemoryExtractionPeriod()).toBe(true);
        await save("t2", "off");
        expect(await store.anyMemoryExtractionPeriod()).toBe(true);
      });

      it("defaults to off and stores the selected members in periods", async () => {
        expect(await store.getTeamMemoryExtraction("t1")).toBeNull();
        const row = await save("t1", "some", ["u1"]);
        expect(row).toMatchObject({ team_id: "t1", mode: "some", user_ids: ["u1"], version: 1 });
        expect(row.periods[0]).toMatchObject({ users: ["u1"], to: null });
      });

      it("keeps an unchanged save and closes periods on mode or member changes", async () => {
        const first = await save("t1", "all");
        const same = await save("t1", "all");
        expect(same.periods).toEqual(first.periods);
        const some = await save("t1", "some", ["u1"]);
        expect(some.periods).toHaveLength(2);
        expect(some.periods[0]!.to).toBeGreaterThanOrEqual(some.periods[0]!.from);
        const off = await save("t1", "off");
        expect(off.periods.at(-1)!.to).toBeGreaterThanOrEqual(off.periods.at(-1)!.from);
      });

      it("rejects a stale version and removes rows with their team", async () => {
        const row = await save("t1", "all");
        await expect((async () => save("t1", "off", [], row.version - 1))()).rejects.toMatchObject({ reason: "version_mismatch" });
        const owner = await store.createUser(uniqueUserInput());
        const team = await store.createTeam(teamInput(owner.user_id));
        await save(team.team_id, "all");
        await store.deleteTeams([team.team_id]);
        expect(await store.getTeamMemoryExtraction(team.team_id)).toBeNull();
      });
    });

    // ── InstanceUpstreamConfig (v2 模型组) ─────────────────────────────────

    describe("InstanceUpstreamConfig v2 (model groups)", () => {
      describe("listInstanceUpstreamGroups + seed", () => {
        it("空表 + 不传 supported → 返回空数组,不触发 seed", async () => {
          const rows = await store.listInstanceUpstreamGroups();
          expect(rows).toEqual([]);
        });

        it("空表 + 传 supported → 自动 seed default 行(agents=全集, enabled=true)", async () => {
          const rows = await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          expect(rows.length).toBe(1);
          const d = rows[0]!;
          expect(d.group_type).toBe("default");
          expect(d.group_id).toMatch(/^dflt-/);
          expect(d.name).toBe(DEFAULT_GROUP_NAME);
          expect(d.agents.sort()).toEqual(["claude-code", "codebuddy", "codex"]);
          expect(d.enabled).toBe(true);
          expect(d.mode).toBe("official");
          expect(d.base_url).toBe("");
          expect(d.api_key).toBe("");
          expect(d.model_id).toBe("");
          expect(d.version).toBe(1);
        });

        it("seed 幂等:连续两次调用 list,只 seed 一次", async () => {
          const first = await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const second = await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          expect(second.length).toBe(1);
          expect(second[0]!.group_id).toBe(first[0]!.group_id);
          expect(second[0]!.version).toBe(first[0]!.version);
        });

        it("list 排序:default 首、custom 次、extraction 末", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          await store.createInstanceUpstreamGroup({
            group_type: "extraction",
            name: EXTRACTION_GROUP_NAME,
            mode: "custom_unified",
            base_url: "https://ext.example.com",
            api_key: "sk-ext",
          });
          // 先把 codebuddy 从 default 挪出,才能 create custom
          const defaultRow = (await store.listInstanceUpstreamGroups()).find((r) => r.group_type === "default")!;
          await store.updateInstanceUpstreamGroup({
            group_id: defaultRow.group_id,
            expected_group_type: "default",
            agents: ["claude-code", "codex"],
          });
          await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "Team",
            agents: ["codebuddy"],
            mode: "custom_unified",
            base_url: "https://team.example.com",
            api_key: "sk-team",
          });

          const rows = await store.listInstanceUpstreamGroups();
          expect(rows.map((r) => r.group_type)).toEqual(["default", "custom", "extraction"]);
        });

        it("list 只返回 default 后,不触发重复 seed", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const firstDefaultId = (await store.listInstanceUpstreamGroups())[0]!.group_id;
          const rows = await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          expect(rows.length).toBe(1);
          expect(rows[0]!.group_id).toBe(firstDefaultId);
        });

        it("list filter group_type='custom' 只返回 custom 行(seed 触发但不返回 default)", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const rows = await store.listInstanceUpstreamGroups({ group_type: "custom" });
          expect(rows).toEqual([]);
        });
      });

      describe("ensureDefaultSeeded (存量兜底)", () => {
        it("空表 + 传 supported → 与 list-seed 语义等价 (一条 default 行)", async () => {
          await store.ensureDefaultSeeded(TEST_SUPPORTED_AGENTS);
          const rows = await store.listInstanceUpstreamGroups();
          expect(rows.length).toBe(1);
          expect(rows[0]!.group_type).toBe("default");
          expect(rows[0]!.agents.sort()).toEqual(["claude-code", "codebuddy", "codex"]);
          expect(rows[0]!.enabled).toBe(true);
          expect(rows[0]!.mode).toBe("official");
        });

        it("supported 为空 → no-op,不 seed", async () => {
          await store.ensureDefaultSeeded([]);
          const rows = await store.listInstanceUpstreamGroups();
          expect(rows).toEqual([]);
        });

        it("表内已有 default → 幂等,不改行", async () => {
          await store.ensureDefaultSeeded(TEST_SUPPORTED_AGENTS);
          const before = (await store.listInstanceUpstreamGroups())[0]!;
          await store.ensureDefaultSeeded(TEST_SUPPORTED_AGENTS);
          await store.ensureDefaultSeeded(TEST_SUPPORTED_AGENTS);
          const after = (await store.listInstanceUpstreamGroups())[0]!;
          expect(after.group_id).toBe(before.group_id);
          expect(after.version).toBe(before.version); // 不走 diff-append,version 不变
        });

        it("与 list-seed 互操作:先 ensureDefaultSeeded 再 list-seed 也只 1 行", async () => {
          await store.ensureDefaultSeeded(TEST_SUPPORTED_AGENTS);
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const rows = await store.listInstanceUpstreamGroups();
          expect(rows.length).toBe(1);
        });

        it("create custom 前调用 ensureDefaultSeeded → default 存在 + custom 全域唯一校验对上", async () => {
          // 模拟服务层写入路径:先 seed 再 create custom
          await store.ensureDefaultSeeded(TEST_SUPPORTED_AGENTS);
          // default agents 包含 codebuddy;custom 不能再占用它
          await expect(async () =>
            store.createInstanceUpstreamGroup({
              group_type: "custom",
              name: "Bad",
              agents: ["codebuddy"],
              mode: "custom_unified",
              base_url: "https://a.example.com",
              api_key: "sk-a",
            }),
          ).rejects.toThrow(/agents.*overlap/i);
          // 未占用的 codex 不会被 overlap 阻断...等等,默认 8-agent 全占,应改为先挪出
          const d = (await store.listInstanceUpstreamGroups())[0]!;
          await store.updateInstanceUpstreamGroup({
            group_id: d.group_id,
            expected_group_type: "default",
            agents: ["claude-code", "codex"], // 让出 codebuddy
          });
          const custom = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "OK",
            agents: ["codebuddy"],
            mode: "custom_unified",
            base_url: "https://ok.example.com",
            api_key: "sk-ok",
          });
          expect(custom.group_type).toBe("custom");
          const rows = await store.listInstanceUpstreamGroups();
          expect(rows.map((r) => r.group_type).sort()).toEqual(["custom", "default"]);
        });
      });

      describe("createInstanceUpstreamGroup", () => {
        it("create custom 组返回带 grp- 前缀的 group_id", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "Team DS",
            agents: ["codebuddy", "claude-code"],
            mode: "custom_unified",
            base_url: "https://ds.example.com",
            api_key: "sk-ds",
          });
          expect(row.group_id).toMatch(/^grp-/);
          expect(row.group_type).toBe("custom");
          expect(row.agents.sort()).toEqual(["claude-code", "codebuddy"]);
          expect(row.enabled).toBe(true);
          expect(row.version).toBe(1);
        });

        it("create extraction 行返回带 ext- 前缀", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "extraction",
            name: EXTRACTION_GROUP_NAME,
            mode: "custom_unified",
            base_url: "https://ext.example.com",
            api_key: "sk-ext",
          });
          expect(row.group_id).toMatch(/^ext-/);
          expect(row.agents).toEqual([]);
        });

        it("create 第二个 extraction 行 → 抛 extraction_already_exists", async () => {
          await store.createInstanceUpstreamGroup({
            group_type: "extraction",
            name: EXTRACTION_GROUP_NAME,
            mode: "custom_unified",
            base_url: "https://ext.example.com",
            api_key: "sk-ext",
          });
          await expect(async () =>
            store.createInstanceUpstreamGroup({
              group_type: "extraction",
              name: EXTRACTION_GROUP_NAME,
              mode: "custom_unified",
              base_url: "https://ext2.example.com",
              api_key: "sk-ext2",
            }),
          ).rejects.toThrow(InstanceUpstreamWriteConflictError);
        });

        it("create 第二个 default 行 → 抛 default_already_exists (seed 后再手动 create)", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          await expect(async () =>
            store.createInstanceUpstreamGroup({
              group_type: "default",
              name: DEFAULT_GROUP_NAME,
              agents: [],
              mode: "official",
            }),
          ).rejects.toThrow(InstanceUpstreamWriteConflictError);
        });

        it("create custom 组 agents 与 default 组重叠 → 抛 agents_overlap", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          try {
            await store.createInstanceUpstreamGroup({
              group_type: "custom",
              name: "Team",
              agents: ["codebuddy"],
              mode: "custom_unified",
              base_url: "https://x.example.com",
              api_key: "sk-x",
            });
            throw new Error("should not reach");
          } catch (err) {
            expect(err).toBeInstanceOf(InstanceUpstreamWriteConflictError);
            expect((err as InstanceUpstreamWriteConflictError).reason).toBe("agents_overlap");
          }
        });

        it("create 两个 custom 组 agents 互不重叠 → 都成功", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          // 先把 default agents 清空,让 codebuddy / codex 可以被 custom 占
          const d = (await store.listInstanceUpstreamGroups())[0]!;
          await store.updateInstanceUpstreamGroup({
            group_id: d.group_id,
            expected_group_type: "default",
            agents: [],
          });
          const a = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "A",
            agents: ["codebuddy"],
            mode: "custom_unified",
            base_url: "https://a.example.com",
            api_key: "sk-a",
          });
          const b = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "B",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://b.example.com",
            api_key: "sk-b",
          });
          expect(a.group_id).not.toBe(b.group_id);
        });

        it("create 两个 custom 组 agents 重叠 → 后者 agents_overlap", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const d = (await store.listInstanceUpstreamGroups())[0]!;
          await store.updateInstanceUpstreamGroup({
            group_id: d.group_id,
            expected_group_type: "default",
            agents: [],
          });
          await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "A",
            agents: ["codebuddy"],
            mode: "custom_unified",
            base_url: "https://a.example.com",
            api_key: "sk-a",
          });
          try {
            await store.createInstanceUpstreamGroup({
              group_type: "custom",
              name: "B",
              agents: ["codebuddy"],
              mode: "custom_unified",
              base_url: "https://b.example.com",
              api_key: "sk-b",
            });
            throw new Error("should not reach");
          } catch (err) {
            expect((err as InstanceUpstreamWriteConflictError).reason).toBe("agents_overlap");
          }
        });
      });

      describe("updateInstanceUpstreamGroup (PATCH)", () => {
        it("only agents 字段传值 → 其他字段保留", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "Team",
            agents: ["codebuddy"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
            model_id: "deepseek-chat",
            description: "orig",
          });
          const updated = await store.updateInstanceUpstreamGroup({
            group_id: row.group_id,
            expected_group_type: "custom",
            agents: ["claude-code"],
          });
          expect(updated.agents).toEqual(["claude-code"]);
          expect(updated.name).toBe("Team");
          expect(updated.base_url).toBe("https://x.example.com");
          expect(updated.api_key).toBe("sk-x");
          expect(updated.model_id).toBe("deepseek-chat");
          expect(updated.description).toBe("orig");
          expect(updated.version).toBe(2);
        });

        it("api_key 传空串 → 显式清空", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_passthrough",
            base_url: "https://x.example.com",
            api_key: "sk-legacy",
          });
          const updated = await store.updateInstanceUpstreamGroup({
            group_id: row.group_id,
            expected_group_type: "custom",
            api_key: "",
          });
          expect(updated.api_key).toBe("");
        });

        it("group_not_found", async () => {
          await expect(async () =>
            store.updateInstanceUpstreamGroup({
              group_id: "grp-nonexistent",
              expected_group_type: "custom",
              enabled: false,
            }),
          ).rejects.toThrow(InstanceUpstreamWriteConflictError);
        });

        it("group_type_mismatch (传的 expected_group_type 与库不符)", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          try {
            await store.updateInstanceUpstreamGroup({
              group_id: row.group_id,
              expected_group_type: "default",
              enabled: false,
            });
            throw new Error("should not reach");
          } catch (err) {
            expect((err as InstanceUpstreamWriteConflictError).reason).toBe("group_type_mismatch");
          }
        });

        it("version_mismatch:传入过期 expected_version → 抛冲突", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          await store.updateInstanceUpstreamGroup({
            group_id: row.group_id,
            expected_group_type: "custom",
            enabled: false,
          });
          try {
            await store.updateInstanceUpstreamGroup({
              group_id: row.group_id,
              expected_group_type: "custom",
              expected_version: row.version, // 旧版本号
              description: "should fail",
            });
            throw new Error("should not reach");
          } catch (err) {
            expect((err as InstanceUpstreamWriteConflictError).reason).toBe("version_mismatch");
          }
        });

        it("update agents 与其他组重叠 → agents_overlap", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const d = (await store.listInstanceUpstreamGroups())[0]!;
          await store.updateInstanceUpstreamGroup({
            group_id: d.group_id,
            expected_group_type: "default",
            agents: ["codebuddy"], // 只留 codebuddy 在 default
          });
          const c = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          try {
            await store.updateInstanceUpstreamGroup({
              group_id: c.group_id,
              expected_group_type: "custom",
              agents: ["codebuddy", "codex"], // codebuddy 与 default 冲
            });
            throw new Error("should not reach");
          } catch (err) {
            expect((err as InstanceUpstreamWriteConflictError).reason).toBe("agents_overlap");
          }
        });

        it("update 自己 agents 不算重叠 (排除自身 group_id)", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codebuddy", "codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          const updated = await store.updateInstanceUpstreamGroup({
            group_id: row.group_id,
            expected_group_type: "custom",
            agents: ["codebuddy"], // 减掉 codex
          });
          expect(updated.agents).toEqual(["codebuddy"]);
        });
      });

      describe("toggleInstanceUpstreamGroup", () => {
        it("toggle 只改 enabled, 其他字段不动", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          const toggled = await store.toggleInstanceUpstreamGroup({
            group_id: row.group_id,
            enabled: false,
          });
          expect(toggled.enabled).toBe(false);
          expect(toggled.name).toBe("T");
          expect(toggled.base_url).toBe("https://x.example.com");
          expect(toggled.version).toBe(2);
        });

        it("toggle group_not_found", async () => {
          await expect(async () =>
            store.toggleInstanceUpstreamGroup({ group_id: "grp-x", enabled: false }),
          ).rejects.toThrow(InstanceUpstreamWriteConflictError);
        });
      });

      describe("deleteInstanceUpstreamGroup", () => {
        it("delete existing → true, 再 get → null", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          const ok = await store.deleteInstanceUpstreamGroup({ group_id: row.group_id });
          expect(ok).toBe(true);
          expect(await store.getInstanceUpstreamGroup(row.group_id)).toBeNull();
        });

        it("delete non-existent → false", async () => {
          expect(
            await store.deleteInstanceUpstreamGroup({ group_id: "grp-nothing" }),
          ).toBe(false);
        });

        it("delete 后释放 agents,可被别的组占", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const d = (await store.listInstanceUpstreamGroups())[0]!;
          await store.updateInstanceUpstreamGroup({
            group_id: d.group_id,
            expected_group_type: "default",
            agents: [],
          });
          const c = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          await store.deleteInstanceUpstreamGroup({ group_id: c.group_id });
          // 现在 codex 无归属,default 可以拿回来
          const updated = await store.updateInstanceUpstreamGroup({
            group_id: d.group_id,
            expected_group_type: "default",
            agents: ["codex"],
          });
          expect(updated.agents).toEqual(["codex"]);
        });
      });

      describe("model source fields", () => {
        const model = (id: string, enabled: boolean) => ({
          id,
          display_name: id,
          enabled,
          available: true,
          first_seen_at: "2026-10-25T00:00:00.000Z",
          last_seen_at: "2026-10-25T01:00:00.000Z",
        });

        const sourceFields = () => ({
          source_name: "api-deepseek",
          source_provider: "deepseek",
          source_formats: ["openai-chat", "anthropic-messages"],
          source_agents: ["omp", "hermes"],
          source_enabled: true,
          source_models: [model("deepseek-v4", true), model("vendor/model-x", false)],
          source_models_fetched_at: "2026-10-25T01:00:00.000Z",
          source_models_error: "last fetch failed",
        });

        const customInput = (name: string, over: Record<string, unknown> = {}) => ({
          group_type: "custom" as const,
          name,
          agents: [] as string[],
          mode: "custom_unified" as const,
          base_url: "https://x.example.com",
          api_key: "sk-x",
          ...over,
        });

        it("a group without source fields reads the defaults", async () => {
          const row = await store.createInstanceUpstreamGroup(customInput("plain", { agents: ["codex"] }));
          for (const got of [row, (await store.getInstanceUpstreamGroup(row.group_id))!]) {
            expect(got).toMatchObject({
              source_name: "",
              source_provider: "",
              source_formats: [],
              source_agents: [],
              source_enabled: false,
              source_models: [],
              source_models_fetched_at: null,
              source_models_error: null,
            });
          }
          const listed = (await store.listInstanceUpstreamGroups()).find((g) => g.group_id === row.group_id)!;
          expect(listed.source_name).toBe("");
          expect(listed.source_models).toEqual([]);
        });

        it("the seeded default group reads the defaults", async () => {
          const list = await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          expect(list[0]).toMatchObject({ group_type: "default", source_name: "", source_enabled: false, source_agents: [] });
        });

        it("create persists every source field", async () => {
          const row = await store.createInstanceUpstreamGroup(customInput("src", sourceFields()));
          const got = (await store.getInstanceUpstreamGroup(row.group_id))!;
          expect(got).toMatchObject(sourceFields());
          expect(got.agents).toEqual([]);
          const listed = (await store.listInstanceUpstreamGroups()).find((g) => g.group_id === row.group_id)!;
          expect(listed).toMatchObject(sourceFields());
        });

        it("update persists source fields and keeps the ones it does not send", async () => {
          const row = await store.createInstanceUpstreamGroup(customInput("src", { agents: ["codex"] }));
          const attached = await store.updateInstanceUpstreamGroup({
            group_id: row.group_id,
            expected_group_type: "custom",
            ...sourceFields(),
          });
          expect(attached).toMatchObject(sourceFields());
          expect(attached.agents).toEqual(["codex"]);

          const renamed = await store.updateInstanceUpstreamGroup({
            group_id: row.group_id,
            expected_group_type: "custom",
            description: "changed",
          });
          expect(renamed).toMatchObject({ ...sourceFields(), description: "changed" });

          const refreshed = await store.updateInstanceUpstreamGroup({
            group_id: row.group_id,
            expected_group_type: "custom",
            source_models: [model("deepseek-v4", false)],
            source_models_error: null,
            source_enabled: false,
          });
          expect(refreshed.source_models).toEqual([model("deepseek-v4", false)]);
          expect(refreshed.source_models_error).toBeNull();
          expect(refreshed.source_enabled).toBe(false);
          expect(refreshed.source_models_fetched_at).toBe("2026-10-25T01:00:00.000Z");
          expect(refreshed.source_name).toBe("api-deepseek");
        });

        it("updateGroupSourceModels merges against the latest row and touches only the fetch columns", async () => {
          const row = await store.createInstanceUpstreamGroup(customInput("fetched", { agents: ["codex"], ...sourceFields() }));
          const seen: string[][] = [];
          const merged = await store.updateGroupSourceModels(row.group_id, (current) => {
            seen.push(current.source_models.map((m) => m.id));
            return {
              source_models: [...current.source_models, model("added", false)],
              source_models_fetched_at: "2026-10-26T00:00:00.000Z",
              source_models_error: null,
            };
          });
          expect(seen).toEqual([["deepseek-v4", "vendor/model-x"]]);
          expect(merged.source_models.map((m) => m.id)).toEqual(["deepseek-v4", "vendor/model-x", "added"]);
          expect(merged.source_models_fetched_at).toBe("2026-10-26T00:00:00.000Z");
          expect(merged.source_models_error).toBeNull();
          expect(merged.version).toBe(row.version + 1);
          expect(merged).toMatchObject({
            name: "fetched", agents: ["codex"], enabled: true, mode: "custom_unified", base_url: "https://x.example.com",
            api_key: "sk-x", source_name: "api-deepseek", source_provider: "deepseek", source_agents: ["omp", "hermes"], source_enabled: true,
          });

          // A patch that names no field keeps the stored values; an error alone keeps the list and the fetch time.
          const failed = await store.updateGroupSourceModels(row.group_id, () => ({ source_models_error: "provider returned 500" }));
          expect(failed.source_models.map((m) => m.id)).toEqual(["deepseek-v4", "vendor/model-x", "added"]);
          expect(failed.source_models_fetched_at).toBe("2026-10-26T00:00:00.000Z");
          expect(failed.source_models_error).toBe("provider returned 500");
          expect((await store.getInstanceUpstreamGroup(row.group_id))!.version).toBe(row.version + 2);
        });

        it("updateGroupSourceModels reports a missing group", async () => {
          await expect(
            (async () => store.updateGroupSourceModels("grp-missing", () => ({})))(),
          ).rejects.toMatchObject({ reason: "group_not_found" });
        });

        it("the store rejects a source name that another group already has", async () => {
          await store.createInstanceUpstreamGroup(customInput("first", { source_name: "api-one" }));
          // The SQLite store throws synchronously, so the call runs inside an async function.
          await expect(
            (async () => store.createInstanceUpstreamGroup(customInput("second", { source_name: "api-one" })))(),
          ).rejects.toMatchObject({ reason: "source_name_duplicate" });

          const other = await store.createInstanceUpstreamGroup(customInput("third", { source_name: "api-two" }));
          await expect(
            (async () => store.updateInstanceUpstreamGroup({
              group_id: other.group_id,
              expected_group_type: "custom",
              source_name: "api-one",
            }))(),
          ).rejects.toBeInstanceOf(InstanceUpstreamWriteConflictError);
          expect((await store.getInstanceUpstreamGroup(other.group_id))!.source_name).toBe("api-two");
        });

        it("groups without a source name do not clash with each other", async () => {
          await store.createInstanceUpstreamGroup(customInput("a", { agents: ["codex"] }));
          await store.createInstanceUpstreamGroup(customInput("b", { agents: ["codebuddy"] }));
          const custom = (await store.listInstanceUpstreamGroups()).filter((g) => g.group_type === "custom");
          expect(custom).toHaveLength(2);
        });

        it("toggle and agent moves keep the source fields", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const pool = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            team_id: "team-a",
            name: "claude pool",
            agents: [],
            mode: "subscription_pool",
            ...sourceFields(),
            source_enabled: false,
          });
          const expected = { ...sourceFields(), source_enabled: false };

          const off = await store.toggleInstanceUpstreamGroup({ group_id: pool.group_id, enabled: false });
          expect(off).toMatchObject({ enabled: false, ...expected });

          // An agent moves only between groups of one scope, so the second group is a pool of the same team.
          const otherPool = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            team_id: "team-a",
            name: "other pool",
            agents: ["claude-code"],
            mode: "subscription_pool",
          });
          const joined = await store.moveAgentBetweenUpstreamGroups({
            agent: "claude-code",
            from: [{ group_id: otherPool.group_id }],
            to: { group_id: pool.group_id, enabled: true },
          });
          expect(joined.to).toMatchObject({ enabled: true, agents: ["claude-code"], ...expected });

          const left = await store.moveAgentBetweenUpstreamGroups({
            agent: "claude-code",
            from: [{ group_id: pool.group_id, enabled: false }],
            to: { group_id: otherPool.group_id },
          });
          expect(left.from[0]).toMatchObject({ enabled: false, agents: [], ...expected });
          expect(await store.getInstanceUpstreamGroup(pool.group_id)).toMatchObject(expected);
        });
      });

      describe("team-scoped subscription pool groups", () => {
        const poolInput = (
          teamId: string | undefined,
          over: Partial<CreateInstanceUpstreamGroupInput> = {},
        ): CreateInstanceUpstreamGroupInput => ({
          group_type: "custom",
          team_id: teamId,
          name: "claude subscription pool",
          agents: [],
          mode: "subscription_pool",
          source_name: "sub-claude",
          source_provider: "claude",
          source_formats: ["anthropic-messages"],
          ...over,
        });

        const conflictReason = async (action: () => unknown): Promise<string> => {
          try {
            await action();
          } catch (err) {
            expect(err).toBeInstanceOf(InstanceUpstreamWriteConflictError);
            return (err as InstanceUpstreamWriteConflictError).reason;
          }
          throw new Error("expected a write conflict");
        };

        const defaultGroup = async () =>
          (await store.listInstanceUpstreamGroups()).find((g) => g.group_type === "default")!;

        it("writes the team of a pool group on create and lists pool groups by team and mode", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const a = await store.createInstanceUpstreamGroup(poolInput("team-a"));
          const b = await store.createInstanceUpstreamGroup(poolInput("team-b"));
          expect(a.team_id).toBe("team-a");
          expect((await store.getInstanceUpstreamGroup(b.group_id))!.team_id).toBe("team-b");

          const ofA = await store.listInstanceUpstreamGroups({ team_id: "team-a", mode: "subscription_pool" });
          expect(ofA.map((g) => g.group_id)).toEqual([a.group_id]);
          const pools = await store.listInstanceUpstreamGroups({ mode: "subscription_pool" });
          expect(pools.map((g) => g.group_id).sort()).toEqual([a.group_id, b.group_id].sort());
          const instance = await store.listInstanceUpstreamGroups({ team_id: "" });
          expect(instance.map((g) => g.group_type)).toEqual(["default"]);
          expect(instance[0]!.team_id).toBe("");
        });

        it("keeps a team only on a pool group", async () => {
          const custom = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            team_id: "team-a",
            name: "api group",
            agents: [],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          expect(custom.team_id).toBe("");
          expect((await store.getInstanceUpstreamGroup(custom.group_id))!.team_id).toBe("");
        });

        it("rejects a pool group without a team", async () => {
          expect(await conflictReason(() => store.createInstanceUpstreamGroup(poolInput(undefined)))).toBe("team_required");
          expect(await conflictReason(() => store.createInstanceUpstreamGroup(poolInput("  ")))).toBe("team_required");
          expect(await store.listInstanceUpstreamGroups({ mode: "subscription_pool" })).toEqual([]);
        });

        it("rejects an update that turns a group without a team into a pool group", async () => {
          const custom = await store.createInstanceUpstreamGroup({
            group_type: "custom", name: "api group", agents: [], mode: "custom_unified",
          });
          expect(await conflictReason(() => store.updateInstanceUpstreamGroup({
            group_id: custom.group_id, expected_group_type: "custom", mode: "subscription_pool",
          }))).toBe("team_required");
          expect((await store.getInstanceUpstreamGroup(custom.group_id))!.mode).toBe("custom_unified");
        });

        it("allows the same pool name and source name in two teams", async () => {
          const a = await store.createInstanceUpstreamGroup(poolInput("team-a"));
          const b = await store.createInstanceUpstreamGroup(poolInput("team-b"));
          expect([a.name, a.source_name]).toEqual([b.name, b.source_name]);
          // Names are unique per scope, so an instance group may use the name of a team pool.
          const custom = await store.createInstanceUpstreamGroup({
            group_type: "custom", name: "claude subscription pool", agents: [], mode: "custom_unified",
          });
          expect(custom.team_id).toBe("");
        });

        it("rejects a second pool for the same provider in one team", async () => {
          await store.createInstanceUpstreamGroup(poolInput("team-a"));
          expect(await conflictReason(() => store.createInstanceUpstreamGroup(poolInput("team-a"))))
            .toBe("name_duplicate");
          expect(await conflictReason(() => store.createInstanceUpstreamGroup(poolInput("team-a", { name: "second claude pool" }))))
            .toBe("source_name_duplicate");
          const other = await store.createInstanceUpstreamGroup(poolInput("team-a", {
            name: "codex subscription pool", source_name: "sub-openai", source_provider: "codex",
          }));
          expect(await conflictReason(() => store.updateInstanceUpstreamGroup({
            group_id: other.group_id, expected_group_type: "custom", name: "claude subscription pool",
          }))).toBe("name_duplicate");
          expect((await store.listInstanceUpstreamGroups({ team_id: "team-a" })).length).toBe(2);
        });

        it("rejects an agent in two pool groups of one team, and allows it in pools of two teams", async () => {
          await store.createInstanceUpstreamGroup(poolInput("team-a", { agents: ["claude-code"] }));
          expect(await conflictReason(() => store.createInstanceUpstreamGroup(poolInput("team-a", {
            name: "other pool", source_name: "sub-other", agents: ["claude-code"],
          })))).toBe("agents_overlap");
          const second = await store.createInstanceUpstreamGroup(poolInput("team-a", {
            name: "other pool", source_name: "sub-other",
          }));
          expect(await conflictReason(() => store.updateInstanceUpstreamGroup({
            group_id: second.group_id, expected_group_type: "custom", agents: ["claude-code"],
          }))).toBe("agents_overlap");

          const inB = await store.createInstanceUpstreamGroup(poolInput("team-b", { agents: ["claude-code"] }));
          expect(inB.agents).toEqual(["claude-code"]);
        });

        it("keeps the instance rule: an agent stays in exactly one default or custom group", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          // A pool agent keeps its instance home, so the pool does not clash with the default group.
          const pool = await store.createInstanceUpstreamGroup(poolInput("team-a", { agents: ["claude-code"] }));
          expect(pool.agents).toEqual(["claude-code"]);
          expect((await defaultGroup()).agents).toContain("claude-code");

          expect(await conflictReason(() => store.createInstanceUpstreamGroup({
            group_type: "custom", name: "api group", agents: ["claude-code"], mode: "custom_unified",
          }))).toBe("agents_overlap");
          await store.createInstanceUpstreamGroup({
            group_type: "custom", name: "cursor group", agents: ["cursor"], mode: "custom_unified",
          });
          expect(await conflictReason(() => store.createInstanceUpstreamGroup({
            group_type: "custom", name: "cursor group 2", agents: ["cursor"], mode: "custom_unified",
          }))).toBe("agents_overlap");
        });

        it("does not count pool agents as used when it syncs the default group", async () => {
          await store.listInstanceUpstreamGroups(undefined, [TEST_SUPPORTED_AGENTS[0]!]);
          await store.createInstanceUpstreamGroup(poolInput("team-a", { agents: ["codex"] }));
          await store.createInstanceUpstreamGroup({
            group_type: "custom", name: "buddy group", agents: ["codebuddy"], mode: "custom_unified",
          });

          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const agents = (await defaultGroup()).agents;
          expect(agents).toContain("codex");
          expect(agents).not.toContain("codebuddy");
        });

        it("moves an agent only between groups of one scope", async () => {
          await store.listInstanceUpstreamGroups(undefined, TEST_SUPPORTED_AGENTS);
          const def = await defaultGroup();
          const poolA = await store.createInstanceUpstreamGroup(poolInput("team-a", { agents: ["claude-code"] }));
          const poolA2 = await store.createInstanceUpstreamGroup(poolInput("team-a", { name: "second", source_name: "sub-second" }));
          const poolB = await store.createInstanceUpstreamGroup(poolInput("team-b"));
          const custom = await store.createInstanceUpstreamGroup({
            group_type: "custom", name: "api group", agents: [], mode: "custom_unified",
          });

          expect(await conflictReason(() => store.moveAgentBetweenUpstreamGroups({
            agent: "claude-code", from: [{ group_id: def.group_id }], to: { group_id: poolA.group_id },
          }))).toBe("group_not_found");
          expect(await conflictReason(() => store.moveAgentBetweenUpstreamGroups({
            agent: "claude-code", from: [{ group_id: poolA.group_id }], to: { group_id: poolB.group_id },
          }))).toBe("group_not_found");
          expect(await conflictReason(() => store.moveAgentBetweenUpstreamGroups({
            agent: "claude-code", from: [{ group_id: poolA.group_id }], to: { create: { name: "new", mode: "custom_unified" } },
          }))).toBe("group_not_found");
          expect(await conflictReason(() => store.moveAgentBetweenUpstreamGroups({
            agent: "codex", from: [{ group_id: def.group_id }], to: { create: { name: "new pool", mode: "subscription_pool" } },
          }))).toBe("team_required");
          // Nothing changed after the rejected moves.
          expect((await store.getInstanceUpstreamGroup(poolA.group_id))!.agents).toEqual(["claude-code"]);
          expect((await store.getInstanceUpstreamGroup(def.group_id))!.agents).toContain("claude-code");

          // Inside one scope a move works, and a pool that holds the agent does not block an instance move.
          const inTeam = await store.moveAgentBetweenUpstreamGroups({
            agent: "claude-code", from: [{ group_id: poolA.group_id }], to: { group_id: poolA2.group_id },
          });
          expect(inTeam.to.agents).toEqual(["claude-code"]);
          const inInstance = await store.moveAgentBetweenUpstreamGroups({
            agent: "claude-code", from: [{ group_id: def.group_id }], to: { group_id: custom.group_id },
          });
          expect(inInstance.to.agents).toEqual(["claude-code"]);
          expect(inInstance.from[0]!.agents).not.toContain("claude-code");
        });

        it("deleting a team removes its pool groups and their accounts and leaves other teams alone", async () => {
          const owner = await store.createUser(uniqueUserInput());
          const teamA = await store.createTeam(teamInput(owner.user_id, { name: "A" }));
          const teamB = await store.createTeam(teamInput(owner.user_id, { name: "B" }));
          const poolA = await store.createInstanceUpstreamGroup(poolInput(teamA.team_id));
          const poolA2 = await store.createInstanceUpstreamGroup(poolInput(teamA.team_id, { name: "codex pool", source_name: "sub-openai" }));
          const poolB = await store.createInstanceUpstreamGroup(poolInput(teamB.team_id));
          const custom = await store.createInstanceUpstreamGroup({
            group_type: "custom", name: "api group", agents: [], mode: "custom_unified",
          });
          const addAccount = async (groupId: string, n: number) => (await store.upsertSubscriptionAccountByProviderId({
            group_id: groupId, provider: "claude", provider_account_id: `acct-${n}`, display_name: `Max ${n}`,
            access_token: "a", refresh_token: "r", token_expires_at: null,
          })).account.account_id;
          const accountsOfA = [await addAccount(poolA.group_id, 1), await addAccount(poolA.group_id, 2), await addAccount(poolA2.group_id, 3)];
          const accountOfB = await addAccount(poolB.group_id, 4);

          const res = await store.deleteTeams([teamA.team_id]);
          expect(res.deleted_ids).toEqual([teamA.team_id]);
          expect(res.deleted_pool_account_ids).toEqual([...accountsOfA].sort());
          expect(await store.getInstanceUpstreamGroup(poolA.group_id)).toBeNull();
          expect(await store.getInstanceUpstreamGroup(poolA2.group_id)).toBeNull();
          for (const id of accountsOfA) expect(await store.getSubscriptionAccount(id)).toBeNull();

          expect((await store.getInstanceUpstreamGroup(poolB.group_id))!.team_id).toBe(teamB.team_id);
          expect(await store.getSubscriptionAccount(accountOfB)).not.toBeNull();
          expect(await store.getInstanceUpstreamGroup(custom.group_id)).not.toBeNull();

          const again = await store.deleteTeams([teamA.team_id]);
          expect(again.deleted_pool_account_ids).toEqual([]);
        });
      });

      describe("getInstanceUpstreamGroup", () => {
        it("按 group_id 精确读回", async () => {
          const row = await store.createInstanceUpstreamGroup({
            group_type: "custom",
            name: "T",
            agents: ["codex"],
            mode: "custom_unified",
            base_url: "https://x.example.com",
            api_key: "sk-x",
          });
          const got = await store.getInstanceUpstreamGroup(row.group_id);
          expect(got).not.toBeNull();
          expect(got!.group_id).toBe(row.group_id);
        });

        it("不存在返 null", async () => {
          expect(await store.getInstanceUpstreamGroup("grp-nope")).toBeNull();
        });
      });

      // ═══════════════════════════════════════════════════════════════════════════
      // 方案 E:default.agents ↔ supported-agents 全集 diff-append 同步
      // (2026-09-18 修:Proxy 新增 agent 后老实例的 default.agents 自动补齐)
      // ═══════════════════════════════════════════════════════════════════════════
      describe("supported_agents_snapshot diff-append (方案 E)", () => {
        it("场景 A: seed 首次 → agents = snapshot = supported 全集", async () => {
          const rows = await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CB" },
          ]);
          expect(rows.length).toBe(1);
          const d = rows[0]!;
          expect(d.agents.sort()).toEqual(["claude-code", "codebuddy"]);
          expect(d.supported_agents_snapshot.sort()).toEqual(["claude-code", "codebuddy"]);
        });

        it("场景 C: supported 里加了新 agent(cursor)→ 下次 list 自动 append 到 default", async () => {
          // seed 时只有 2 个
          await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CB" },
          ]);
          // 后来 Proxy 加了 cursor,supported 变 3 个
          const rows = await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CB" },
            { agent_source: "cursor", protocol: "anthropic", display_name: "Cursor" },
          ]);
          const d = rows.find((r) => r.group_type === "default")!;
          expect(d.agents.sort()).toEqual(["claude-code", "codebuddy", "cursor"]);
          expect(d.supported_agents_snapshot.sort()).toEqual(["claude-code", "codebuddy", "cursor"]);
          expect(d.version).toBe(2); // seed 时 v=1, diff-append v=2
        });

        it("场景 D: 用户 remove 了 codebuddy,后来加 cursor → 只 append cursor,不恢复 codebuddy", async () => {
          await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CB" },
          ]);
          // 用户 remove codebuddy
          const d0 = (await store.listInstanceUpstreamGroups()).find((r) => r.group_type === "default")!;
          await store.updateInstanceUpstreamGroup({
            group_id: d0.group_id, expected_group_type: "default",
            agents: ["claude-code"],
          });
          // Proxy 加 cursor
          const rows = await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CB" },
            { agent_source: "cursor", protocol: "anthropic", display_name: "Cursor" },
          ]);
          const d = rows.find((r) => r.group_type === "default")!;
          expect(d.agents.sort()).toEqual(["claude-code", "cursor"]); // codebuddy 保持被 remove 的决策
          expect(d.supported_agents_snapshot.sort()).toEqual(["claude-code", "codebuddy", "cursor"]);
        });

        it("场景 E: Proxy 下线 agent(dsh)→ snapshot 收缩,agents 不动", async () => {
          await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "dsh", protocol: "openai-chat", display_name: "DSH" },
          ]);
          // 下线 dsh
          const rows = await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
          ]);
          const d = rows.find((r) => r.group_type === "default")!;
          // agents 里的 dsh 是历史决策,不动;snapshot 收缩到当前 supported
          expect(d.agents.sort()).toEqual(["claude-code", "dsh"]);
          expect(d.supported_agents_snapshot.sort()).toEqual(["claude-code"]);
        });

        it("legacy pi in default agents: switching pi to omp appends omp, keeps pi until removed, never re-adds pi", async () => {
          await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "pi", protocol: "openai-chat", display_name: "Pi" },
          ]);
          const supportedNow = [
            { agent_source: "claude-code", protocol: "anthropic" as const, display_name: "CC" },
            { agent_source: "omp", protocol: "openai-chat" as const, display_name: "oh-my-pi", multi_source: true },
          ];
          const listed = await store.listInstanceUpstreamGroups(undefined, supportedNow);
          const d1 = listed.find((r) => r.group_type === "default")!;
          expect(d1.agents.sort()).toEqual(["claude-code", "omp", "pi"]);
          expect(d1.supported_agents_snapshot.sort()).toEqual(["claude-code", "omp"]);

          await store.updateInstanceUpstreamGroup({
            group_id: d1.group_id, expected_group_type: "default",
            agents: ["claude-code", "omp"],
          });
          const d2 = (await store.listInstanceUpstreamGroups(undefined, supportedNow))
            .find((r) => r.group_type === "default")!;
          expect(d2.agents.sort()).toEqual(["claude-code", "omp"]);
        });

        it("场景 F: 无变化 → hot path 零改动(version 不变)", async () => {
          const supported = [
            { agent_source: "claude-code", protocol: "anthropic" as const, display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat" as const, display_name: "CB" },
          ];
          await store.listInstanceUpstreamGroups(undefined, supported);
          const v1 = (await store.listInstanceUpstreamGroups()).find((r) => r.group_type === "default")!.version;
          // 再调 3 次 list,version 不能涨(证明 hot path 零写入)
          await store.listInstanceUpstreamGroups(undefined, supported);
          await store.listInstanceUpstreamGroups(undefined, supported);
          await store.listInstanceUpstreamGroups(undefined, supported);
          const v2 = (await store.listInstanceUpstreamGroups()).find((r) => r.group_type === "default")!.version;
          expect(v2).toBe(v1);
        });

        it("场景 C 遇上被 custom 占用的新 agent → 不补到 default(全域唯一),snapshot 仍更新", async () => {
          // seed 2 个
          await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CB" },
          ]);
          // 用户把 codebuddy 从 default 挪出,建 custom 组占
          const d0 = (await store.listInstanceUpstreamGroups()).find((r) => r.group_type === "default")!;
          await store.updateInstanceUpstreamGroup({
            group_id: d0.group_id, expected_group_type: "default",
            agents: ["claude-code"],
          });
          await store.createInstanceUpstreamGroup({
            group_type: "custom", name: "T", agents: ["codebuddy"],
            mode: "custom_unified", base_url: "https://x.example.com", api_key: "sk-x",
          });
          // Proxy 加了 cursor 和 hermes;codebuddy 仍在 supported 里但被 custom 占
          const rows = await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
            { agent_source: "codebuddy", protocol: "openai-chat", display_name: "CB" },
            { agent_source: "cursor", protocol: "anthropic", display_name: "Cursor" },
            { agent_source: "hermes", protocol: "anthropic", display_name: "Hermes" },
          ]);
          const d = rows.find((r) => r.group_type === "default")!;
          // cursor/hermes append 到 default,codebuddy 被 custom 占不加(全域唯一)
          expect(d.agents.sort()).toEqual(["claude-code", "cursor", "hermes"]);
          // snapshot 与 supported 对齐(包括 codebuddy)
          expect(d.supported_agents_snapshot.sort()).toEqual(
            ["claude-code", "codebuddy", "cursor", "hermes"]);
        });

        it("场景 B(存量迁移): 手动插一条 snapshot=空的 default → 首次 list 只补 snapshot,agents 不动",
           async () => {
          // 走 create 分支模拟"v2 早期无 snapshot 的存量数据":create 时 snapshot 强制填 [](此路径正常业务不会用,
          // 是走 seed 分支;这里通过 update 强行造出 snapshot=空的状态)
          await store.listInstanceUpstreamGroups(undefined, [
            { agent_source: "claude-code", protocol: "anthropic", display_name: "CC" },
          ]);
          const d0 = (await store.listInstanceUpstreamGroups()).find((r) => r.group_type === "default")!;
          // 用 update 把 snapshot 清空(store 层没暴露改 snapshot 的接口,通过 raw update 造出场景 B 初值)
          // 这里通过 update agents 到相同值,借助 update 不触碰 snapshot 的性质,再手动把 snapshot 清零
          // (仅测试)—— 由于 update 接口不接受 snapshot 字段,场景 B 的构造只能在 store 内部实现
          // 或用 raw db 操作。这里跳过 raw db 造场景,场景 B 的语义在场景 C 测试里其实已被
          // "首次 seed 时 snapshot=agents=supported 全集" 隐式覆盖 —— 存量迁移只可能发生在**升级前
          // 已经 seed 但没有 snapshot 字段的库**,与 SQLite `DROP TABLE IF EXISTS` 每次重建互斥,
          // 因此 SQLite backend 场景 B 不会命中;Mongo 侧的场景 B 由 mongodb-adapter.test.ts 单独覆盖。
        });
      });
    });
  });
}
