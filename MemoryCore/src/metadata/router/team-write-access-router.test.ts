/**
 * Who may change, archive and delete an agent or a task through /v3/meta/*: its owner or creator while they may read
 * the team, and a team admin when the owner or creator is no active member. A caller who may not read the team gets
 * the answer of an unknown id. Real router, SQLite store in memory.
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

describe("changes to agents and tasks through the meta routes", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let root: Person;
  let owner: Person;
  let admin: Person;
  let member: Person;
  let other: Person;
  let left: Person;
  let outsider: Person;
  let stranger: Person;
  let teamA: string;
  /** An agent and a task in team A that belong to nobody in the test: the second end of a task-agent link. */
  let spareAgent: string;
  let serial = 0;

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

  /** An agent of `who` in team A, with one binding, so that a change of the bindings shows. */
  async function agentOf(who: Person): Promise<string> {
    const n = ++serial;
    const { agent_id } = await store.createAgent({ team_id: teamA, owner_user_id: who.userId, name: `agent-${n}` });
    await store.createAsset({ asset_id: `skill-${n}`, team_id: teamA, asset_type: "skill", name: `skill ${n}`, owner_user_id: who.userId, source_type: "manual", visibility: "team" });
    await store.addAgentFixedAsset(agent_id, { asset_id: `skill-${n}`, asset_type: "skill", created_by: who.userId });
    return agent_id;
  }

  /** A task of `who` in team A, linked to the spare agent. */
  async function taskOf(who: Person): Promise<string> {
    const { task_id } = await store.createTask({ team_id: teamA, creator_user_id: who.userId, title: `task-${++serial}` });
    await store.linkTaskAgent(task_id, spareAgent);
    return task_id;
  }

  const agentState = async (id: string) => JSON.stringify([await store.getAgentById(id), (await store.listAgentFixedAssets(id)).items]);
  const taskState = async (id: string) => JSON.stringify([await store.getTaskById(id), (await store.listTaskAgents(id)).items]);

  interface Change {
    name: string;
    route: string;
    kind: "agent" | "task";
    body: (id: string) => Record<string, unknown>;
  }
  /** The changes that only the owner or creator may make, and a team admin for one who is no active member. */
  const ownerChanges: Change[] = [
    { name: "agent/update", route: "agent/update", kind: "agent", body: (id) => ({ agent_id: id, description: "changed" }) },
    { name: "agent/archive", route: "agent/archive", kind: "agent", body: (id) => ({ agent_id: id }) },
    { name: "agent/delete", route: "agent/delete", kind: "agent", body: (id) => ({ agent_ids: [id] }) },
    { name: "task/archive", route: "task/archive", kind: "task", body: (id) => ({ task_id: id }) },
    { name: "task/delete", route: "task/delete", kind: "task", body: (id) => ({ task_ids: [id] }) },
    { name: "task/update to completed", route: "task/update", kind: "task", body: (id) => ({ task_id: id, status: "completed" }) },
    { name: "task-agent/link", route: "task-agent/link", kind: "task", body: (id) => ({ task_id: id, agent_id: spareAgent, role_in_task: "changed" }) },
    { name: "task-agent/unlink", route: "task-agent/unlink", kind: "task", body: (id) => ({ task_id: id, agent_id: spareAgent }) },
  ];
  /** Changes with a wider rule: any team admin may set bindings; any active member may edit a task. */
  const setBindings: Change = { name: "agent-fixed-asset/set", route: "agent-fixed-asset/set", kind: "agent", body: (id) => ({ agent_id: id, bindings: [] }) };
  const editTask: Change = { name: "task/update of the title", route: "task/update", kind: "task", body: (id) => ({ task_id: id, title: "changed" }) };
  const changes = [...ownerChanges, setBindings, editTask];

  const objectOf = (change: Change, who: Person) => (change.kind === "agent" ? agentOf(who) : taskOf(who));
  const stateOf = (change: Change, id: string) => (change.kind === "agent" ? agentState(id) : taskState(id));

  /** Runs the change and reports whether it was written. */
  async function attempt(change: Change, caller: Person, id: string): Promise<{ reply: Reply; written: boolean }> {
    const before = await stateOf(change, id);
    const reply = await call(change.route, caller, change.body(id));
    return { reply, written: (await stateOf(change, id)) !== before };
  }

  const expectWritten = async (change: Change, caller: Person, id: string) => {
    const { reply, written } = await attempt(change, caller, id);
    expect(reply.body.message).toBe("ok");
    expect(reply.status).toBe(200);
    expect(written).toBe(true);
  };
  const expectForbidden = async (change: Change, caller: Person, id: string) => {
    const { reply, written } = await attempt(change, caller, id);
    expect(reply.status).toBe(403);
    expect(reply.body.message).toContain("permission_denied");
    expect(written).toBe(false);
  };
  /** 404 with the same body as for an unknown id, and nothing written. */
  const expectUnknown = async (change: Change, caller: Person, id: string) => {
    const shape = (reply: Reply, asked: string) => {
      const { request_id: _r, ...body } = reply.body;
      return JSON.parse(JSON.stringify({ status: reply.status, body }).replaceAll(asked, "<id>"));
    };
    const { reply, written } = await attempt(change, caller, id);
    expect(reply.status).toBe(404);
    expect(reply.body.message).toContain(`${change.kind}_not_found`);
    expect(shape(reply, id)).toEqual(shape(await call(change.route, caller, change.body(UNKNOWN)), UNKNOWN));
    expect(written).toBe(false);
  };

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    root = await makeUser("root", "system_admin");
    owner = await makeUser("owner");
    admin = await makeUser("admin");
    member = await makeUser("member");
    other = await makeUser("other");
    left = await makeUser("left");
    outsider = await makeUser("outsider");
    stranger = await makeUser("stranger");
    teamA = (await store.createTeam({ name: "a", owner_user_id: owner.userId })).team_id;
    await store.createTeam({ name: "b", owner_user_id: outsider.userId });
    await store.addTeamMember({ team_id: teamA, user_id: admin.userId, role: "admin" });
    for (const who of [member, other, left]) await store.addTeamMember({ team_id: teamA, user_id: who.userId, role: "member" });
    spareAgent = (await store.createAgent({ team_id: teamA, owner_user_id: other.userId, name: "spare" })).agent_id;
  });
  afterEach(async () => { await store.close(); });

  const gone: Array<[string, () => Promise<unknown>]> = [
    ["whose member row is deleted", async () => store.removeTeamMember(teamA, left.userId)],
    ["whose membership is removed", async () => store.addTeamMember({ team_id: teamA, user_id: left.userId, role: "member", status: "removed" })],
  ];

  describe.each(changes)("$name", (change) => {
    it.each(gone)("answers a person %s as for an unknown id, on what they made", async (_label, leave) => {
      const id = await objectOf(change, left);
      await leave();
      await expectUnknown(change, left, id);
    });

    it.each([
      ["a person of another team, who is admin there", () => outsider],
      ["a person without a team", () => stranger],
    ])("answers %s as for an unknown id", async (_label, caller) => {
      await expectUnknown(change, caller(), await objectOf(change, member));
    });

    it("works for the owner or creator who is an active member", async () => {
      await expectWritten(change, member, await objectOf(change, member));
    });

    it.each(gone)("works for a team admin on what a person %s made", async (_label, leave) => {
      const id = await objectOf(change, left);
      await leave();
      await expectWritten(change, admin, id);
    });

    it("works again for a person who left and came back", async () => {
      const id = await objectOf(change, left);
      await store.removeTeamMember(teamA, left.userId);
      await store.addTeamMember({ team_id: teamA, user_id: left.userId, role: "member" });
      await expectWritten(change, left, id);
    });
  });

  describe.each(ownerChanges)("$name", (change) => {
    it("refuses another active member", async () => {
      await expectForbidden(change, other, await objectOf(change, member));
    });

    it("refuses a team admin on what an active member made", async () => {
      await expectForbidden(change, admin, await objectOf(change, member));
    });

    it("refuses a plain member on what a person who left made", async () => {
      const id = await objectOf(change, left);
      await store.removeTeamMember(teamA, left.userId);
      await expectForbidden(change, other, id);
    });

    it("refuses a system admin and a team owner without membership on what another person made", async () => {
      const id = await objectOf(change, left);
      await store.removeTeamMember(teamA, left.userId);
      await expectForbidden(change, root, id);
      await store.removeTeamMember(teamA, owner.userId);
      await expectForbidden(change, owner, id);
    });
  });

  // task/update needs an active membership from every caller, so it is not in this list.
  describe.each(ownerChanges.filter((c) => c.route !== "task/update"))("$name", (change) => {
    it("keeps the right of a system admin and of a team owner without membership on their own", async () => {
      await expectWritten(change, root, await objectOf(change, root));
      const id = await objectOf(change, owner);
      await store.removeTeamMember(teamA, owner.userId);
      await expectWritten(change, owner, id);
    });
  });

  it("task/update stays with active members, also on a task of the caller's own", async () => {
    const ofRoot = await taskOf(root);
    const ofOwner = await taskOf(owner);
    await store.removeTeamMember(teamA, owner.userId);
    for (const change of [editTask, ownerChanges.find((c) => c.route === "task/update")!]) {
      await expectForbidden(change, root, ofRoot);
      await expectForbidden(change, owner, ofOwner);
    }
  });

  it("lets any active member edit a task, of an active member or of a person who left", async () => {
    await expectWritten(editTask, other, await taskOf(member));
    const id = await taskOf(left);
    await store.removeTeamMember(teamA, left.userId);
    await expectWritten(editTask, other, id);
  });

  it("lets a team admin set the bindings of the agent of an active member, and refuses another member", async () => {
    await expectWritten(setBindings, admin, await agentOf(member));
    await expectForbidden(setBindings, other, await agentOf(member));
  });

  describe("batch deletes", () => {
    it.each([
      ["agent/delete", "agent_ids", agentOf, (id: string) => store.getAgentById(id)],
      ["task/delete", "task_ids", taskOf, (id: string) => store.getTaskById(id)],
    ] as const)("%s deletes nothing when one id is refused or unknown", async (route, field, make, read) => {
      const mine = await make(member);
      const theirs = await make(other);
      const ofLeft = await make(left);
      await store.removeTeamMember(teamA, left.userId);
      for (const [caller, ids, status] of [
        [member, [mine, theirs], 403],
        [member, [mine, ofLeft], 403],
        [admin, [ofLeft, theirs], 403],
        [member, [mine, UNKNOWN], 404],
        [left, [ofLeft, mine], 404],
      ] as const) {
        expect((await call(route, caller, { [field]: ids })).status).toBe(status);
      }
      for (const id of [mine, theirs, ofLeft]) expect(await read(id)).not.toBeNull();
    });
  });
});
