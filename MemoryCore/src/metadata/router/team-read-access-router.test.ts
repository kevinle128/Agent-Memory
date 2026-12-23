/**
 * Who may read a team, its agents and its tasks through /v3/meta/*: a system admin, an active member, or the owner in
 * the team record. A refused read gives the same answer as an unknown id. A read for another person's user id is
 * refused, except for a system admin. Real router, SQLite store in memory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any; request_id?: string };
}

interface Person {
  userId: string;
  key: string;
}

const UNKNOWN = "id-that-does-not-exist";

describe("team reads through the meta routes", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let root: Person;
  let owner: Person;
  let admin: Person;
  let member: Person;
  let left: Person;
  let outsider: Person;
  let teamA: string;
  let teamB: string;
  let agentA: string;
  let agentLeft: string;
  let taskA: string;
  let taskLeft: string;
  let skillA: string;

  async function makeUser(username: string, userType?: "system_admin"): Promise<Person> {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType, email: `${username}@example.com` });
    return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
  }

  async function call(route: string, who: Person, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": who.key } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      `/v3/meta/${route}`,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => { reply = { status, body: payload as Reply["body"] }; },
      { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => [] },
    );
    return reply!;
  }

  const makeAgent = async (teamId: string, who: Person, name: string) =>
    (await store.createAgent({ team_id: teamId, owner_user_id: who.userId, name, prompt: `prompt of ${name}` })).agent_id;
  const makeTask = async (teamId: string, who: Person, title: string) =>
    (await store.createTask({ team_id: teamId, creator_user_id: who.userId, title })).task_id;

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    root = await makeUser("root", "system_admin");
    owner = await makeUser("owner");
    admin = await makeUser("admin");
    member = await makeUser("member");
    left = await makeUser("left");
    outsider = await makeUser("outsider");
    teamA = (await store.createTeam({ name: "a", owner_user_id: owner.userId })).team_id;
    teamB = (await store.createTeam({ name: "b", owner_user_id: outsider.userId })).team_id;
    await store.addTeamMember({ team_id: teamA, user_id: admin.userId, role: "admin" });
    await store.addTeamMember({ team_id: teamA, user_id: member.userId, role: "member" });
    await store.addTeamMember({ team_id: teamA, user_id: left.userId, role: "member" });
    await store.addTeamMember({ team_id: teamB, user_id: left.userId, role: "member" });
    agentA = await makeAgent(teamA, member, "agent-a");
    agentLeft = await makeAgent(teamA, left, "agent-left");
    taskA = await makeTask(teamA, member, "task-a");
    taskLeft = await makeTask(teamA, left, "task-left");
    await store.linkTaskAgent(taskA, agentA);
    skillA = "skill-a";
    await store.createAsset({ asset_id: skillA, team_id: teamA, asset_type: "skill", name: "skill a", owner_user_id: member.userId, source_type: "manual", visibility: "private" });
    await store.addAgentFixedAsset(agentA, { asset_id: skillA, asset_type: "skill", created_by: member.userId });
  });
  afterEach(async () => { await store.close(); });

  /** People who must not read team A. */
  const refused: Array<[string, () => Promise<Person>]> = [
    ["a person of another team", async () => outsider],
    ["a person who left the team", async () => { await store.removeTeamMember(teamA, left.userId); return left; }],
    ["a person whose membership is removed", async () => {
      await store.addTeamMember({ team_id: teamA, user_id: left.userId, role: "member", status: "removed" });
      return left;
    }],
  ];

  /** People who may read team A. */
  const readers: Array<[string, () => Promise<Person>]> = [
    ["an active member", async () => member],
    ["a team admin", async () => admin],
    ["the team owner", async () => owner],
    ["the team owner without a member row", async () => { await store.removeTeamMember(teamA, owner.userId); return owner; }],
    ["the team owner with a removed member row", async () => {
      await store.addTeamMember({ team_id: teamA, user_id: owner.userId, role: "admin", status: "removed" });
      return owner;
    }],
    ["a system admin who is not a member", async () => root],
  ];

  /** Routes that answer one object, or 404. `missing` is the code of an unknown id. */
  const single: Array<{ route: string; field: string; id: () => string; missing: string }> = [
    { route: "team/get", field: "team_id", id: () => teamA, missing: "team_not_found" },
    { route: "agent/get", field: "agent_id", id: () => agentLeft, missing: "agent_not_found" },
    { route: "task/get", field: "task_id", id: () => taskLeft, missing: "task_not_found" },
    { route: "agent-fixed-asset/list", field: "agent_id", id: () => agentA, missing: "agent_not_found" },
    { route: "agent-fixed-asset/list-with-detail", field: "agent_id", id: () => agentA, missing: "agent_not_found" },
  ];

  /** Routes that answer a page; an unknown id gives an empty page. */
  const pages: Array<{ route: string; field: string; id: () => string; total: number }> = [
    { route: "agent/list", field: "team_id", id: () => teamA, total: 2 },
    { route: "task/list", field: "team_id", id: () => teamA, total: 2 },
    { route: "task-agent/list", field: "task_id", id: () => taskA, total: 1 },
  ];

  /** The answer without the request id, with the asked id masked, so two ids can be compared. */
  const shape = (reply: Reply, id: string) => {
    const { request_id: _r, ...body } = reply.body;
    return JSON.parse(JSON.stringify({ status: reply.status, body }).replaceAll(id, "<id>"));
  };

  describe.each(refused)("%s", (_label, who) => {
    it.each(single)("$route answers as for an unknown id", async ({ route, field, id, missing }) => {
      const caller = await who();
      const real = await call(route, caller, { [field]: id() });
      const unknown = await call(route, caller, { [field]: UNKNOWN });
      expect(real.status).toBe(404);
      expect(real.body.message).toContain(missing);
      expect(shape(real, id())).toEqual(shape(unknown, UNKNOWN));
    });

    it.each(pages)("$route answers an empty page, as for an unknown id", async ({ route, field, id }) => {
      const caller = await who();
      const real = await call(route, caller, { [field]: id() });
      expect(real.body.data).toEqual({ items: [], total: 0, limit: 20, offset: 0 });
      expect(shape(real, id())).toEqual(shape(await call(route, caller, { [field]: UNKNOWN }), UNKNOWN));
    });

    it("agent-fixed-asset/summary-by-agents keeps each id with zero counts", async () => {
      const caller = await who();
      const reply = await call("agent-fixed-asset/summary-by-agents", caller, { agent_ids: [agentA, UNKNOWN] });
      const zero = { skill: 0, code_graph: 0, llm_wiki: 0, chat_memory: 0 };
      expect(reply.body.data).toEqual({
        items: [{ agent_id: agentA, counts: zero, total: 0 }, { agent_id: UNKNOWN, counts: zero, total: 0 }],
        total: 2,
      });
    });
  });

  describe.each(readers)("%s", (_label, who) => {
    it.each(single)("$route answers", async ({ route, field, id }) => {
      const reply = await call(route, await who(), { [field]: id() });
      expect(reply.body.code).toBe(0);
    });

    it.each(pages)("$route answers the rows of the team", async ({ route, field, id, total }) => {
      const reply = await call(route, await who(), { [field]: id() });
      expect(reply.body.data.total).toBe(total);
      expect(reply.body.data.items).toHaveLength(total);
    });

    it("agent-fixed-asset/summary-by-agents counts the bindings", async () => {
      const reply = await call("agent-fixed-asset/summary-by-agents", await who(), { agent_ids: [agentA] });
      expect(reply.body.data.items[0]).toMatchObject({ agent_id: agentA, total: 1, counts: { skill: 1 } });
    });

    it.each(single)("$route answers 404 for an unknown id", async ({ route, field, missing }) => {
      const reply = await call(route, await who(), { [field]: UNKNOWN });
      expect(reply.status).toBe(404);
      expect(reply.body.message).toContain(missing);
    });
  });

  it("acl/check answers as for an unknown agent when the caller may not read the agent's team", async () => {
    const body = (agentId: string) => ({ user_id: outsider.userId, asset_id: skillA, action: "read", agent_id: agentId });
    const real = await call("acl/check", outsider, body(agentA));
    const unknown = await call("acl/check", outsider, body(UNKNOWN));
    expect(real.status).toBe(404);
    expect(real.body.message).toContain("agent_not_found");
    expect(shape(real, agentA)).toEqual(shape(unknown, UNKNOWN));
    expect((await call("acl/check", member, { ...body(agentA), user_id: member.userId })).body.code).toBe(0);
  });

  it("gives one team's agents and hides another's in the same summary", async () => {
    const agentB = await makeAgent(teamB, outsider, "agent-b");
    await store.addAgentFixedAsset(agentB, { asset_id: skillA, asset_type: "skill", created_by: outsider.userId });
    const reply = await call("agent-fixed-asset/summary-by-agents", member, { agent_ids: [agentB, agentA] });
    expect(reply.body.data.items.map((i: any) => [i.agent_id, i.total])).toEqual([[agentB, 0], [agentA, 1]]);
  });

  /** Routes that take a user id or a user key and answer for that person. */
  const forPerson: Array<{ route: string; byId: string; byKey?: string; rest: () => Record<string, unknown> }> = [
    { route: "team/list", byId: "user_id", byKey: "user_key", rest: () => ({}) },
    { route: "asset/list-accessible", byId: "user_id", byKey: "user_key", rest: () => ({ team_id: teamA }) },
    { route: "acl/check", byId: "user_id", byKey: "user_key", rest: () => ({ asset_id: skillA, action: "read" }) },
    { route: "agent/list", byId: "owner_user_id", byKey: "owner_user_key", rest: () => ({}) },
    { route: "task/list", byId: "creator_user_id", byKey: "creator_user_key", rest: () => ({}) },
  ];

  describe.each(forPerson)("$route for a person", ({ route, byId, byKey, rest }) => {
    it.each([
      ["a person of another team", () => outsider],
      ["another member of the same team", () => admin],
      ["the team owner", () => owner],
    ])("refuses %s who names another user id or key", async (_label, caller) => {
      for (const body of [{ [byId]: member.userId }, { [byKey!]: member.key }, { [byId]: UNKNOWN }]) {
        const reply = await call(route, caller(), { ...rest(), ...body });
        expect(reply.status).toBe(403);
        expect(reply.body.message).toContain("permission_denied");
        expect(reply.body.data).toBeUndefined();
      }
    });

    it("lets a person ask for themselves, by id, by key and by a second key of their own", async () => {
      const second = (await service.createUserKey(member.userId, { name: "second" })).key_value;
      for (const body of [{ [byId]: member.userId }, { [byKey!]: member.key }, { [byKey!]: second }]) {
        expect((await call(route, member, { ...rest(), ...body })).body.code).toBe(0);
      }
    });

    it("lets a system admin ask for any user, by id and by key", async () => {
      for (const body of [{ [byId]: member.userId }, { [byKey!]: member.key }]) {
        expect((await call(route, root, { ...rest(), ...body })).body.code).toBe(0);
      }
    });
  });

  it("lets a reader of a team filter by any owner or creator when team_id is given", async () => {
    for (const body of [{ owner_user_id: left.userId }, {}]) {
      const agents = await call("agent/list", member, { team_id: teamA, ...body });
      expect(agents.body.data.total).toBe("owner_user_id" in body ? 1 : 2);
    }
    for (const body of [{ creator_user_id: left.userId }, { creator_user_key: left.key }]) {
      const tasks = await call("task/list", admin, { team_id: teamA, ...body });
      expect(tasks.body.data.items.map((t: any) => t.task_id)).toEqual([taskLeft]);
    }
  });

  describe("lists without team_id for a person in two teams who left one", () => {
    beforeEach(async () => {
      for (let i = 0; i < 3; i++) {
        await makeAgent(teamB, left, `b-${i}`);
        await makeTask(teamB, left, `b-${i}`);
      }
      await makeAgent(teamA, left, "a-later");
      await makeTask(teamA, left, "a-later");
      await store.removeTeamMember(teamA, left.userId);
    });

    it.each([
      ["agent/list", "owner_user_id"],
      ["task/list", "creator_user_id"],
    ])("%s pages and counts only the rows of the other team", async (route, field) => {
      const seen: string[] = [];
      for (const offset of [0, 2]) {
        const reply = await call(route, left, { [field]: left.userId, limit: 2, offset });
        expect(reply.body.data.total).toBe(3);
        expect(reply.body.data.items.every((row: any) => row.team_id === teamB)).toBe(true);
        seen.push(...reply.body.data.items.map((row: any) => row.agent_id ?? row.task_id));
      }
      expect(new Set(seen).size).toBe(3);
      expect((await call(route, root, { [field]: left.userId })).body.data.total).toBe(5);
    });

    it("applies the status filter to the rows that stay", async () => {
      const [first] = (await store.listAgentsByTeam(teamB)).items;
      await store.updateAgent(first.agent_id, { status: "inactive" });
      const reply = await call("agent/list", left, { owner_user_id: left.userId, status: "active" });
      expect(reply.body.data.total).toBe(2);
    });
  });

  it("counts the rows of a long list across more than one store page", async () => {
    for (let i = 0; i < 130; i++) await makeAgent(i % 2 ? teamA : teamB, left, `n-${i}`);
    await store.removeTeamMember(teamA, left.userId);
    const reply = await call("agent/list", left, { owner_user_id: left.userId, limit: 100 });
    expect(reply.body.data.total).toBe(65);
    expect(reply.body.data.items).toHaveLength(65);
  });

  it("keeps the own agents of a team owner who has no member row in the list without team_id", async () => {
    const mine = await makeAgent(teamA, owner, "owner-agent");
    await store.removeTeamMember(teamA, owner.userId);
    const reply = await call("agent/list", owner, { owner_user_id: owner.userId });
    expect(reply.body.data.items.map((a: any) => a.agent_id)).toEqual([mine]);
  });

  // The request bodies that the programs in this repository send.
  describe("the calls of the callers", () => {
    const page = { limit: 100, offset: 0 };

    it("session start: teams of the user, own active agents, running tasks", async () => {
      expect((await call("team/list", member, { user_id: member.userId, ...page })).body.data.total).toBe(1);
      expect((await call("agent/list", member, { team_id: teamA, status: "active", owner_user_id: member.userId, ...page })).body.data.total).toBe(1);
      expect((await call("task/list", member, { team_id: teamA, status: "running", ...page })).body.data.total).toBe(2);
    });

    it("session start without an owner filter: every active agent of the team", async () => {
      expect((await call("agent/list", member, { team_id: teamA, status: "active", ...page })).body.data.total).toBe(2);
      expect((await call("agent/list", outsider, { team_id: teamA, status: "active", ...page })).body.data.total).toBe(0);
    });

    it("memory injection: bindings of the own agent, then the agent of another member", async () => {
      const list = await call("agent-fixed-asset/list-with-detail", member, {
        agent_id: agentA, limit: 100, offset: 0, apply_visibility_filter: true, asset_types: ["skill"],
      });
      expect(list.body.data.items.map((i: any) => i.asset_id)).toEqual([skillA]);
      expect((await call("agent/get", member, { agent_id: agentLeft })).body.data.prompt).toBe("prompt of agent-left");
      expect((await call("agent/get", outsider, { agent_id: agentLeft })).status).toBe(404);
    });

    it("skill search: the team skills that the user may read", async () => {
      const body = { user_id: member.userId, team_id: teamA, asset_type: "skill", action: "read", visibility: "team", ...page };
      expect((await call("asset/list-accessible", member, body)).body.code).toBe(0);
      expect((await call("asset/list-accessible", outsider, body)).status).toBe(403);
    });

    it("account pool: the teams of the user", async () => {
      expect((await call("team/list", member, { user_id: member.userId, ...page })).body.data.items[0].team_id).toBe(teamA);
    });

    it("setup script: the user key in the body", async () => {
      expect((await call("team/list", member, { user_key: member.key })).body.data.total).toBe(1);
      expect((await call("agent/list", member, { team_id: teamA, user_key: member.key, owner_user_id: member.userId })).body.data.total).toBe(1);
      expect((await call("task/list", member, { team_id: teamA, user_key: member.key })).body.data.total).toBe(2);
    });

    it("plugin: the teams of the user", async () => {
      expect((await call("team/list", member, { user_id: member.userId, limit: 100 })).body.data.total).toBe(1);
    });

    it("provisioning: a team admin reads the agents of a new member, lists the bindings and sets them", async () => {
      const agents = await call("agent/list", admin, { team_id: teamA, owner_user_id: member.userId });
      expect(agents.body.data.items.map((a: any) => a.agent_id)).toEqual([agentA]);
      const bindings = await call("agent-fixed-asset/list", admin, { agent_id: agentA, limit: 100, offset: 0 });
      expect(bindings.body.data.total).toBe(1);
      const set = await call("agent-fixed-asset/set", admin, {
        agent_id: agentA,
        bindings: bindings.body.data.items.map((b: any) => ({ asset_id: b.asset_id, asset_type: b.asset_type, created_by: b.created_by })),
      });
      expect(set.body.code).toBe(0);
    });

    it("facade: a system admin reads the teams and agents of another person", async () => {
      expect((await call("team/list", root, { user_id: member.userId })).body.data.total).toBe(1);
      expect((await call("agent/list", root, { team_id: teamA, owner_user_id: member.userId })).body.data.total).toBe(1);
    });
  });
});
