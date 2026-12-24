/**
 * Who may read and change an asset through /v3/meta/*. The owner has the rights of an owner while they may read the
 * team. When the owner is no active member, a team admin manages a wiki or a code graph, and may only delete the
 * record of a memory. A caller who may not read the team gets the answer of an unknown id. Real router, SQLite store
 * in memory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { buildChatMemoryAssetId } from "../utils/chat-memory-asset.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any; request_id?: string };
}

interface Person {
  userId: string;
  key: string;
}

type Kind = "llm_wiki" | "code_graph" | "chat_memory" | "skill";
type Visibility = "private" | "team" | "restricted";

const UNKNOWN = "id-that-does-not-exist";
const KINDS: Kind[] = ["llm_wiki", "code_graph", "chat_memory", "skill"];
const VISIBILITIES: Visibility[] = ["private", "team", "restricted"];
/** The kinds that a team admin reads and changes for an owner who is no active member. */
const MANAGED = new Set<Kind>(["llm_wiki", "code_graph"]);

/** The reply without its request id, with the asked id blanked, so that two replies can be compared. */
function shape(reply: Reply, asked: string): unknown {
  const { request_id: _r, ...body } = reply.body;
  return JSON.parse(JSON.stringify({ status: reply.status, body }).replaceAll(asked, "<id>"));
}

describe("access to assets through the meta routes", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let root: Person;
  let teamOwner: Person;
  let admin: Person;
  let member: Person;
  let other: Person;
  let left: Person;
  let outsider: Person;
  let stranger: Person;
  let teamA: string;
  let teamB: string;
  let serial = 0;
  /** The ACL record of each asset made by `assetOf`: the target of acl/revoke. */
  const aclOf = new Map<string, string>();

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

  async function agentOf(who: Person, teamId = teamA): Promise<string> {
    return (await store.createAgent({ team_id: teamId, owner_user_id: who.userId, name: `agent-${++serial}` })).agent_id;
  }

  /** An asset of `who`. A memory is the record of an agent of `who` and is bound to it, as the service makes it. */
  async function assetOf(who: Person, kind: Kind, visibility: Visibility = "private", teamId = teamA): Promise<string> {
    const agentId = kind === "chat_memory" ? await agentOf(who, teamId) : undefined;
    const assetId = agentId ? buildChatMemoryAssetId(teamId, agentId) : `${kind}-${++serial}`;
    await store.createAsset({ asset_id: assetId, team_id: teamId, asset_type: kind, name: assetId, owner_user_id: who.userId, source_type: "manual", visibility });
    if (agentId) await store.addAgentFixedAsset(agentId, { asset_id: assetId, asset_type: kind, created_by: who.userId });
    const acl = await service.grantAcl({ asset_id: assetId, subject_type: "user", subject_id: stranger.userId, permission: "read", granted_by: who.userId });
    aclOf.set(assetId, acl.id);
    return assetId;
  }

  const gone: Array<[string, () => Promise<unknown>]> = [
    ["whose member row is deleted", async () => store.removeTeamMember(teamA, left.userId)],
    ["whose membership is removed", async () => store.addTeamMember({ team_id: teamA, user_id: left.userId, role: "member", status: "removed" })],
  ];
  const leave = () => store.removeTeamMember(teamA, left.userId);

  interface Change {
    name: "asset/update" | "asset/delete" | "asset/touch-usage" | "acl/grant" | "acl/revoke";
    body: (assetId: string, caller: Person) => Record<string, unknown>;
  }
  const changes: Change[] = [
    { name: "asset/update", body: (id) => ({ asset_id: id, description: "changed" }) },
    { name: "asset/delete", body: (id) => ({ asset_ids: [id] }) },
    { name: "asset/touch-usage", body: (id) => ({ asset_id: id }) },
    { name: "acl/grant", body: (id, caller) => ({ asset_id: id, subject_type: "user", subject_id: other.userId, permission: "write", granted_by: caller.userId }) },
    { name: "acl/revoke", body: (id) => ({ id: aclOf.get(id) ?? UNKNOWN }) },
  ];

  const stateOf = async (id: string) => JSON.stringify([await store.getAssetById(id), (await store.listAclByAsset(id)).items]);

  async function attempt(change: Change, caller: Person, id: string): Promise<{ reply: Reply; written: boolean }> {
    const before = await stateOf(id);
    const reply = await call(change.name, caller, change.body(id, caller));
    return { reply, written: (await stateOf(id)) !== before };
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
  /** The same reply as for an unknown id, and nothing written. */
  const expectUnknown = async (change: Change, caller: Person, id: string) => {
    const asked = change.name === "acl/revoke" ? aclOf.get(id)! : id;
    const { reply, written } = await attempt(change, caller, id);
    expect(shape(reply, asked)).toEqual(shape(await call(change.name, caller, change.body(UNKNOWN, caller)), UNKNOWN));
    expect(written).toBe(false);
  };

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    aclOf.clear();
    root = await makeUser("root", "system_admin");
    teamOwner = await makeUser("team-owner");
    admin = await makeUser("admin");
    member = await makeUser("member");
    other = await makeUser("other");
    left = await makeUser("left");
    outsider = await makeUser("outsider");
    stranger = await makeUser("stranger");
    teamA = (await store.createTeam({ name: "a", owner_user_id: teamOwner.userId })).team_id;
    teamB = (await store.createTeam({ name: "b", owner_user_id: outsider.userId })).team_id;
    await store.addTeamMember({ team_id: teamA, user_id: admin.userId, role: "admin" });
    for (const who of [member, other, left]) await store.addTeamMember({ team_id: teamA, user_id: who.userId, role: "member" });
  });
  afterEach(async () => { await store.close(); });

  describe.each(KINDS)("changes to a %s asset", (kind) => {
    describe.each(changes)("$name", (change) => {
      const adminMay = MANAGED.has(kind) || (kind === "chat_memory" && change.name === "asset/delete");

      it("works for the owner who is an active member", async () => {
        await expectWritten(change, member, await assetOf(member, kind));
      });

      it("keeps the right of a system admin and of a team owner without membership on their own", async () => {
        await expectWritten(change, root, await assetOf(root, kind));
        const id = await assetOf(teamOwner, kind);
        await store.removeTeamMember(teamA, teamOwner.userId);
        await expectWritten(change, teamOwner, id);
      });

      it.each(gone)("answers an owner %s as for an unknown id", async (_label, remove) => {
        const id = await assetOf(left, kind);
        await remove();
        await expectUnknown(change, left, id);
      });

      it.each([
        ["a person of another team, who is admin there", () => outsider],
        ["a person without a team", () => stranger],
      ])("answers %s as for an unknown id", async (_label, caller) => {
        await expectUnknown(change, caller(), await assetOf(member, kind));
      });

      it("refuses another active member, and a team admin on what an active member owns", async () => {
        const id = await assetOf(member, kind, "team");
        await expectForbidden(change, other, id);
        await expectForbidden(change, admin, id);
      });

      it("refuses a plain member and a system admin on what a person who left owns", async () => {
        const id = await assetOf(left, kind, "team");
        await leave();
        await expectForbidden(change, other, id);
        await expectForbidden(change, root, id);
      });

      it("answers a team admin who left as for an unknown id", async () => {
        const id = await assetOf(left, kind);
        await leave();
        await store.removeTeamMember(teamA, admin.userId);
        await expectUnknown(change, admin, id);
      });

      it.each(VISIBILITIES)(`${adminMay ? "lets" : "refuses"} a team admin on a %s asset of a person who left`, async (visibility) => {
        const id = await assetOf(left, kind, visibility);
        await leave();
        await (adminMay ? expectWritten : expectForbidden)(change, admin, id);
      });
    });
  });

  it("gives the owner the rights again after they come back", async () => {
    const id = await assetOf(left, "llm_wiki");
    await leave();
    await store.addTeamMember({ team_id: teamA, user_id: left.userId, role: "member" });
    await expectWritten(changes[0], left, id);
  });

  describe("asset/delete of more than one id", () => {
    const exists = async (id: string) => (await store.getAssetById(id)) !== null;

    it("deletes the allowed ids, and answers an asset of a team that the caller may not read as an unknown id", async () => {
      const mine = await assetOf(admin, "llm_wiki");
      const elsewhere = await assetOf(outsider, "llm_wiki", "team", teamB);
      const ofLeft = await assetOf(left, "chat_memory");
      await leave();
      const ids = [mine, UNKNOWN, elsewhere, ofLeft];
      const reply = await call("asset/delete", admin, { asset_ids: ids });
      expect(reply.status).toBe(200);
      expect(reply.body.data).toEqual({ deleted_ids: ids, failed: [] });
      expect([await exists(mine), await exists(elsewhere), await exists(ofLeft)]).toEqual([false, true, false]);
    });

    it("deletes nothing when one id is refused", async () => {
      const mine = await assetOf(admin, "llm_wiki");
      const ofLeft = await assetOf(left, "llm_wiki");
      const ofMember = await assetOf(member, "llm_wiki", "team");
      await leave();
      const reply = await call("asset/delete", admin, { asset_ids: [mine, ofLeft, ofMember] });
      expect(reply.status).toBe(403);
      for (const id of [mine, ofLeft, ofMember]) expect(await exists(id)).toBe(true);
    });

    it("deletes nothing for a person who left, and answers their ids as unknown ids", async () => {
      const ids = [await assetOf(left, "llm_wiki"), await assetOf(left, "chat_memory"), UNKNOWN];
      await leave();
      const reply = await call("asset/delete", left, { asset_ids: ids });
      expect(reply.status).toBe(200);
      expect(reply.body.data).toEqual({ deleted_ids: ids, failed: [] });
      expect([await exists(ids[0]), await exists(ids[1])]).toEqual([true, true]);
    });
  });

  describe.each(KINDS)("reads of a %s asset", (kind) => {
    const get = (who: Person, id: string) => call("asset/get", who, { asset_id: id });
    const check = async (who: Person, id: string, action: string, asked: Person = who) =>
      (await call("acl/check", who, { user_id: asked.userId, asset_id: id, action })).body.data;
    const ACTIONS = ["read", "write", "assign", "share"];

    it("shows an owner who is an active member their own asset, also an archived one", async () => {
      const id = await assetOf(member, kind);
      expect((await get(member, id)).status).toBe(200);
      expect(await check(member, id, "write")).toEqual({ allowed: true, reason: "owner" });
      await store.updateAsset(id, { status: "archived" });
      expect((await get(member, id)).status).toBe(200);
    });

    it("keeps the reads of a system admin and of a team owner without membership", async () => {
      const own = await assetOf(teamOwner, kind);
      await store.removeTeamMember(teamA, teamOwner.userId);
      expect((await get(teamOwner, own)).status).toBe(200);
      expect(await check(teamOwner, own, "read")).toEqual({ allowed: true, reason: "owner" });
      expect((await get(root, await assetOf(member, kind))).status).toBe(200);
    });

    it.each(gone)("answers an owner %s as for an unknown id", async (_label, remove) => {
      const id = await assetOf(left, kind);
      await remove();
      expect(shape(await get(left, id), id)).toEqual(shape(await get(left, UNKNOWN), UNKNOWN));
      for (const action of ACTIONS) expect(await check(left, id, action)).toEqual(await check(left, UNKNOWN, action));
      expect(await check(root, id, "read", left)).toEqual({ allowed: false, reason: "asset_not_available" });
      expect((await call("acl/list", left, { asset_id: id })).status).toBe(404);
    });

    it("answers a person of another team as for an unknown id", async () => {
      const id = await assetOf(member, kind, "team");
      expect(shape(await get(outsider, id), id)).toEqual(shape(await get(outsider, UNKNOWN), UNKNOWN));
      expect(await check(outsider, id, "read")).toEqual(await check(outsider, UNKNOWN, "read"));
      const list = (asked: string) => call("acl/list", outsider, { asset_id: asked });
      expect(shape(await list(id), id)).toEqual(shape(await list(UNKNOWN), UNKNOWN));
    });

    it("keeps a private asset of an active member closed to a team admin and to other members", async () => {
      const id = await assetOf(member, kind);
      for (const who of [admin, other]) {
        expect((await get(who, id)).status).toBe(404);
        expect((await check(who, id, "read")).allowed).toBe(false);
      }
    });

    it("keeps a private asset of a person who left closed to another member", async () => {
      const id = await assetOf(left, kind);
      await leave();
      expect((await get(other, id)).status).toBe(404);
      expect((await check(other, id, "read")).allowed).toBe(false);
    });

    it.each(["private", "restricted"] as const)("opens a %s asset of a person who left to a team admin only as the kind allows", async (visibility) => {
      const id = await assetOf(left, kind, visibility);
      await leave();
      const open = MANAGED.has(kind) || visibility === "restricted";
      expect((await get(admin, id)).status).toBe(open ? 200 : 404);
      for (const action of ACTIONS) expect((await check(admin, id, action)).allowed).toBe(open);
      expect((await check(admin, id, "delete")).allowed).toBe(false);
    });

    it("lists the access records for a team admin and the active owner, and refuses another member", async () => {
      const id = await assetOf(left, kind);
      expect((await call("acl/list", left, { asset_id: id })).status).toBe(200);
      expect((await call("acl/list", other, { asset_id: id })).status).toBe(403);
      await leave();
      expect((await call("acl/list", admin, { asset_id: id })).body.data.total).toBe(1);
    });
  });

  describe("asset lists", () => {
    const ids = (reply: Reply) => (reply.body.data.items as Array<{ asset_id: string }>).map((a) => a.asset_id).sort();
    const lists: Array<[string, (who: Person) => Promise<Reply>]> = [
      ["asset/list", (who) => call("asset/list", who, { team_id: teamA, limit: 100 })],
      ["asset/list-accessible of a team", (who) => call("asset/list-accessible", who, { user_id: who.userId, team_id: teamA, limit: 100 })],
      ["asset/list-accessible of all teams", (who) => call("asset/list-accessible", who, { user_id: who.userId, limit: 100 })],
    ];

    describe.each(lists)("%s", (_name, list) => {
      async function privateAssetsOf(who: Person): Promise<Record<Kind, string>> {
        const made = {} as Record<Kind, string>;
        for (const kind of KINDS) made[kind] = await assetOf(who, kind);
        return made;
      }

      it("shows an active owner their own assets", async () => {
        const made = await privateAssetsOf(member);
        expect(ids(await list(member))).toEqual(Object.values(made).sort());
      });

      it("shows nothing to an owner who left", async () => {
        await privateAssetsOf(left);
        await leave();
        expect(ids(await list(left))).toEqual([]);
      });

      it("shows a team admin the private wikis and code graphs of a person who left, and nothing more", async () => {
        await privateAssetsOf(member);
        const made = await privateAssetsOf(left);
        await leave();
        expect(ids(await list(admin))).toEqual([made.llm_wiki, made.code_graph].sort());
        expect(ids(await list(other))).toEqual([]);
      });
    });
  });

  describe("asset/list with owner_left", () => {
    const list = (who: Person, extra: Record<string, unknown> = {}, teamId = teamA) =>
      call("asset/list", who, { team_id: teamId, owner_left: true, limit: 100, ...extra });
    const rows = (reply: Reply) => reply.body.data.items as Array<Record<string, unknown>>;
    const ids = (reply: Reply) => rows(reply).map((a) => a.asset_id as string).sort();
    const nothing = (reply: Reply) => {
      expect(reply.status).toBe(200);
      expect(reply.body.data).toMatchObject({ items: [], total: 0 });
    };

    /** One private asset of each kind for `who`. */
    async function oneOfEach(who: Person): Promise<string[]> {
      const made: string[] = [];
      for (const kind of KINDS) made.push(await assetOf(who, kind));
      return made;
    }

    it.each([
      ["a team admin", () => admin],
      ["a system admin without membership", () => root],
    ])("gives %s the assets of the people who are no active members, and no others", async (_label, caller) => {
      await oneOfEach(member);
      const made = await oneOfEach(left);
      const removed = await assetOf(other, "llm_wiki", "team");
      await leave();
      await store.addTeamMember({ team_id: teamA, user_id: other.userId, role: "member", status: "removed" });
      const reply = await list(caller());
      expect(ids(reply)).toEqual([...made, removed].sort());
      expect(reply.body.data.total).toBe(made.length + 1);
    });

    it.each([
      ["a team owner who is no admin", () => teamOwner],
      ["a plain member", () => member],
      ["the person who left", () => left],
      ["a person of another team", () => outsider],
      ["a person without a team", () => stranger],
    ])("gives %s an empty page", async (_label, caller) => {
      await store.addTeamMember({ team_id: teamA, user_id: teamOwner.userId, role: "member" });
      await oneOfEach(left);
      // Assets that the list without the filter gives to a member: a shared one, and one of their own.
      await assetOf(left, "llm_wiki", "team");
      await assetOf(caller(), "code_graph");
      await leave();
      nothing(await list(caller()));
    });

    it("gives a team admin who left an empty page", async () => {
      await oneOfEach(left);
      await leave();
      await store.removeTeamMember(teamA, admin.userId);
      nothing(await list(admin));
    });

    it("gives a team admin an empty page for another team", async () => {
      await assetOf(left, "llm_wiki", "private", teamB);
      nothing(await list(admin, {}, teamB));
    });

    it.each([
      ["a team admin", () => admin],
      ["a system admin", () => root],
    ])("gives %s only the id, team, kind, name and owner of a memory", async (_label, caller) => {
      const agentId = await agentOf(left);
      const assetId = buildChatMemoryAssetId(teamA, agentId);
      await store.createAsset({
        asset_id: assetId, team_id: teamA, asset_type: "chat_memory", name: "Memory of the agent", owner_user_id: left.userId,
        source_type: "auto", visibility: "private", status: "approved", description: "a description", source_ref: "a source",
        content_ref: "a content", metadata_json: "{\"note\":1}", confidence: 1,
      });
      await leave();
      expect(rows(await list(caller()))).toStrictEqual([
        { asset_id: assetId, team_id: teamA, asset_type: "chat_memory", name: "Memory of the agent", owner_user_id: left.userId },
      ]);
    });

    describe("the name of the old owner", () => {
      const nameOf = (who: Person, display_name: string) => store.updateUser(who.userId, { display_name });
      const nameless = (row: object) => !("owner_display_name" in row);

      it.each([
        ["a team admin", () => admin],
        ["a system admin", () => root],
      ])("gives %s the display name with a wiki, a code graph and a memory", async (_label, caller) => {
        await nameOf(left, "Oanh Nguyen");
        for (const kind of ["llm_wiki", "code_graph", "chat_memory"] as const) await assetOf(left, kind);
        await leave();
        const given = rows(await list(caller()));
        expect(Object.fromEntries(given.map((row) => [row.asset_type, row.owner_display_name]))).toEqual({
          llm_wiki: "Oanh Nguyen", code_graph: "Oanh Nguyen", chat_memory: "Oanh Nguyen",
        });
        expect(JSON.stringify(given)).not.toContain("@example.com");
      });

      it("adds one field to a memory row, and no other", async () => {
        await nameOf(left, "Oanh Nguyen");
        const assetId = await assetOf(left, "chat_memory");
        await leave();
        expect(rows(await list(admin))).toStrictEqual([
          { asset_id: assetId, team_id: teamA, asset_type: "chat_memory", name: assetId, owner_user_id: left.userId, owner_display_name: "Oanh Nguyen" },
        ]);
      });

      it("leaves the field out for an owner with no name, with a blank name and for an unknown owner", async () => {
        await nameOf(other, "   ");
        await assetOf(left, "llm_wiki");
        await assetOf(other, "llm_wiki");
        await store.createAsset({ asset_id: "wiki-of-nobody", team_id: teamA, asset_type: "llm_wiki", name: "of nobody", owner_user_id: "usr-unknown", source_type: "manual", visibility: "private" });
        await leave();
        await store.removeTeamMember(teamA, other.userId);
        const given = rows(await list(admin));
        expect(given).toHaveLength(3);
        expect(given.filter(nameless)).toHaveLength(3);
      });

      it("reads each old owner one time in a request, and no owner who is a member", async () => {
        await nameOf(left, "Oanh Nguyen");
        for (const kind of KINDS) await assetOf(left, kind);
        await assetOf(member, "llm_wiki");
        await leave();
        const read = vi.spyOn(store, "getUserById");
        expect(rows(await list(admin))).toHaveLength(KINDS.length);
        const readsOf = (who: Person) => read.mock.calls.filter(([id]) => id === who.userId).length;
        expect([readsOf(left), readsOf(member)]).toEqual([1, 0]);
      });

      it("adds the field to no other answer", async () => {
        await nameOf(left, "Oanh Nguyen");
        const id = await assetOf(left, "llm_wiki", "team");
        await leave();
        const others = [
          ...rows(await call("asset/list", admin, { team_id: teamA, limit: 100 })),
          ...rows(await call("asset/list-accessible", admin, { user_id: admin.userId, team_id: teamA, limit: 100 })),
          (await call("asset/get", admin, { asset_id: id })).body.data as object,
        ];
        expect(others).toHaveLength(3);
        expect(others.filter(nameless)).toHaveLength(3);
      });
    });

    it("keeps a listed private memory closed to a team admin", async () => {
      const assetId = await assetOf(left, "chat_memory");
      await leave();
      expect(ids(await list(admin, { asset_type: "chat_memory" }))).toEqual([assetId]);
      expect((await call("asset/get", admin, { asset_id: assetId })).status).toBe(404);
      for (const action of ["read", "write", "assign", "share"]) {
        const verdict = (await call("acl/check", admin, { user_id: admin.userId, asset_id: assetId, action })).body.data;
        expect(verdict.allowed).toBe(false);
      }
    });

    it("gives a wiki with all its fields", async () => {
      const id = await assetOf(left, "llm_wiki");
      await leave();
      expect(rows(await list(admin))[0]).toEqual(await store.getAssetById(id));
    });

    it("counts and pages only the assets that it gives, and applies the other filters", async () => {
      const wikis = [await assetOf(left, "llm_wiki"), await assetOf(left, "llm_wiki"), await assetOf(left, "llm_wiki", "team")];
      await assetOf(left, "code_graph");
      for (let i = 0; i < 3; i++) await assetOf(member, "llm_wiki");
      await leave();
      const page = async (offset: number) => (await list(admin, { asset_type: "llm_wiki", limit: 2, offset })).body.data;
      const first = await page(0);
      const second = await page(2);
      expect([first.items.length, first.total, second.items.length, second.total]).toEqual([2, 3, 1, 3]);
      expect([...first.items, ...second.items].map((a: { asset_id: string }) => a.asset_id).sort()).toEqual([...wikis].sort());
      expect(ids(await list(admin, { asset_type: "llm_wiki", visibility: "team" }))).toEqual([wikis[2]]);
    });

    it("gives the full rows of the list without the filter", async () => {
      const id = await assetOf(member, "chat_memory", "team");
      const all = await call("asset/list", admin, { team_id: teamA, owner_left: false, limit: 100 });
      expect(rows(all)).toEqual([await store.getAssetById(id)]);
    });
  });

  describe("agent-fixed-asset/set", () => {
    const set =(who: Person, agentId: string, assetIds: string[]) =>
      call("agent-fixed-asset/set", who, { agent_id: agentId, bindings: assetIds.map((id) => ({ asset_id: id, asset_type: "chat_memory", created_by: who.userId })) });
    const bound = async (agentId: string) => (await store.listAgentFixedAssets(agentId)).items.map((b) => b.asset_id).sort();
    const newAgentFor = async (who: Person): Promise<string> =>
      (await call("agent/create", admin, { team_id: teamA, owner_user_id: who.userId, name: `made-${++serial}` })).body.data.agent_id;
    /** The memory of `who` and the agent that it is bound to. */
    async function memoryOf(who: Person): Promise<{ agentId: string; assetId: string }> {
      const assetId = await assetOf(who, "chat_memory");
      return { assetId, agentId: assetId.slice(`chat_memory-${teamA}-`.length) };
    }

    it("refuses to bind the private memory of a person who left to another agent", async () => {
      const { assetId } = await memoryOf(left);
      await leave();
      const target = await newAgentFor(left);
      const before = await bound(target);
      const reply = await set(admin, target, [...before, assetId]);
      expect(reply.body.message).toContain("asset_not_bindable");
      expect(await bound(target)).toEqual(before);
    });

    it("keeps the bindings that are there when a team admin sends the full list", async () => {
      const { agentId, assetId } = await memoryOf(left);
      const shared = await assetOf(member, "chat_memory", "team");
      await leave();
      const reply = await set(admin, agentId, [assetId, shared]);
      expect(reply.body.message).toBe("ok");
      expect(await bound(agentId)).toEqual([assetId, shared].sort());
    });

    it("lets a team admin bind the private memory of an active member to another agent of that member", async () => {
      const { assetId } = await memoryOf(member);
      const target = await newAgentFor(member);
      expect((await set(admin, target, [assetId])).body.message).toBe("ok");
      expect(await bound(target)).toEqual([assetId]);
    });
  });

  describe("asset/create", () => {
    const create = (who: Person, assetId: string, assetType: Kind = "chat_memory", teamId = teamA) =>
      call("asset/create", who, { asset_id: assetId, team_id: teamId, asset_type: assetType, name: "made", owner_user_id: who.userId, source_type: "uploaded" });
    const expectRefused = async (reply: Reply, assetId: string) => {
      expect(reply.status).toBe(403);
      expect(reply.body.message).toContain("permission_denied");
      expect(await store.getAssetById(assetId)).toBeNull();
    };

    it("keeps the id of a deleted memory record for the service", async () => {
      const id = await assetOf(left, "chat_memory");
      await leave();
      expect((await call("asset/delete", admin, { asset_ids: [id] })).status).toBe(200);
      expect(await store.getAssetById(id)).toBeNull();
      await expectRefused(await create(admin, id), id);
    });

    it("gives one answer for the agent of a colleague, of the caller, of another team and for no agent", async () => {
      const cases = [
        buildChatMemoryAssetId(teamA, await agentOf(other)),
        buildChatMemoryAssetId(teamA, await agentOf(member)),
        buildChatMemoryAssetId(teamB, await agentOf(outsider, teamB)),
        buildChatMemoryAssetId(teamA, UNKNOWN),
      ];
      const replies: unknown[] = [];
      for (const id of cases) {
        const reply = await create(member, id);
        await expectRefused(reply, id);
        replies.push(shape(reply, id));
      }
      for (const reply of replies) expect(reply).toEqual(replies[0]);
    });

    it.each(KINDS)("refuses a chat_memory- id that names another team, for a %s asset", async (kind) => {
      const id = buildChatMemoryAssetId(teamB, await agentOf(outsider, teamB));
      await expectRefused(await create(member, id, kind, teamA), id);
    });

    it("accepts another id for a memory", async () => {
      expect((await create(member, "mem-made-by-a-person")).status).toBe(200);
    });

    it("keeps the right of a system admin", async () => {
      await store.addTeamMember({ team_id: teamA, user_id: root.userId, role: "member" });
      expect((await create(root, buildChatMemoryAssetId(teamA, await agentOf(other)))).status).toBe(200);
    });

    it.each(KINDS)("keeps the ids of skills for the service, for a %s asset", async (kind) => {
      await expectRefused(await create(member, "skl-Ab12Cd34Ef56", kind), "skl-Ab12Cd34Ef56");
    });

    it("keeps the right of a system admin on the id of a skill", async () => {
      await store.addTeamMember({ team_id: teamA, user_id: root.userId, role: "member" });
      expect((await create(root, "skl-Ab12Cd34Ef56", "skill")).status).toBe(200);
    });

    it("lets the service make the record of a skill, for the owner of the agent", async () => {
      const agentId = await agentOf(member);
      await service.ensureSkillAsset({ skill_id: "skl-Ab12Cd34Ef56", team_id: teamA, agent_id: agentId, name: "a skill" });
      expect((await store.getAssetById("skl-Ab12Cd34Ef56"))?.owner_user_id).toBe(member.userId);
    });

    it("leaves the service free to make the record again, for the owner of the agent", async () => {
      const agentId = await agentOf(left);
      const made = await service.ensureChatMemoryAsset({ team_id: teamA, agent_id: agentId });
      await leave();
      expect((await call("asset/delete", admin, { asset_ids: [made.asset_id] })).status).toBe(200);
      expect(await store.getAssetById(made.asset_id)).toBeNull();
      await service.ensureChatMemoryAsset({ team_id: teamA, agent_id: agentId });
      expect((await store.getAssetById(made.asset_id))?.owner_user_id).toBe(left.userId);
    });
  });

  describe("the agent named in a grant or an unlink", () => {
    const grantTo = (caller: Person, assetId: string, agentId: string) =>
      call("acl/grant", caller, { asset_id: assetId, subject_type: "agent", subject_id: agentId, permission: "read", granted_by: caller.userId });
    const unlink = (caller: Person, taskId: string, agentId: string) =>
      call("task-agent/unlink", caller, { task_id: taskId, agent_id: agentId });
    const grants = async (assetId: string) => (await store.listAclByAsset(assetId)).items.length;

    async function taskOf(who: Person): Promise<{ taskId: string; agentId: string }> {
      const { task_id } = await store.createTask({ team_id: teamA, creator_user_id: who.userId, title: `task-${++serial}` });
      const agentId = await agentOf(who);
      await store.linkTaskAgent(task_id, agentId);
      return { taskId: task_id, agentId };
    }

    it("answers an agent of a team that the caller may not read as an unknown agent, for a grant", async () => {
      const id = await assetOf(member, "llm_wiki");
      const hidden = await agentOf(outsider, teamB);
      const before = await grants(id);
      const reply = await grantTo(member, id, hidden);
      expect(reply.status).toBe(404);
      expect(reply.body.message).toContain("agent_not_found");
      expect(shape(reply, hidden)).toEqual(shape(await grantTo(member, id, UNKNOWN), UNKNOWN));
      expect(await grants(id)).toBe(before);
    });

    it("answers it in the same way for an unlink", async () => {
      const { taskId, agentId } = await taskOf(member);
      const hidden = await agentOf(outsider, teamB);
      const reply = await unlink(member, taskId, hidden);
      expect(reply.status).toBe(404);
      expect(reply.body.message).toContain("agent_not_found");
      expect(shape(reply, hidden)).toEqual(shape(await unlink(member, taskId, UNKNOWN), UNKNOWN));
      expect((await unlink(member, taskId, agentId)).status).toBe(200);
      expect((await store.listTaskAgents(taskId)).items).toHaveLength(0);
    });

    it.each([
      ["another member", () => other, 403],
      ["a person without a team", () => stranger, 404],
    ] as const)("checks the right of %s before the agent", async (_label, caller, status) => {
      const id = await assetOf(member, "llm_wiki");
      const { taskId, agentId } = await taskOf(member);
      for (const [ask, known] of [
        [(agent: string) => grantTo(caller(), id, agent), agentId],
        [(agent: string) => unlink(caller(), taskId, agent), agentId],
      ] as const) {
        const reply = await ask(known);
        expect(reply.status).toBe(status);
        expect(shape(reply, known)).toEqual(shape(await ask(UNKNOWN), UNKNOWN));
      }
    });

    it("lets a team admin grant the wiki of a person who left to an agent of the team only", async () => {
      const id = await assetOf(left, "llm_wiki");
      const own = await agentOf(left);
      await leave();
      expect((await grantTo(admin, id, own)).status).toBe(200);
      const hidden = await agentOf(outsider, teamB);
      expect(shape(await grantTo(admin, id, hidden), hidden)).toEqual(shape(await grantTo(admin, id, UNKNOWN), UNKNOWN));
    });

    it("keeps the right of a system admin to grant to an agent of any team", async () => {
      const id = await assetOf(root, "llm_wiki");
      expect((await grantTo(root, id, await agentOf(outsider, teamB))).status).toBe(200);
      expect((await grantTo(root, id, UNKNOWN)).status).toBe(404);
    });

    it("says that a user is unknown only to a caller who may change the asset", async () => {
      const id = await assetOf(member, "llm_wiki");
      const toUser = (caller: Person, userId: string) =>
        call("acl/grant", caller, { asset_id: id, subject_type: "user", subject_id: userId, permission: "read", granted_by: caller.userId });
      for (const caller of [other, stranger]) {
        expect(shape(await toUser(caller, admin.userId), admin.userId)).toEqual(shape(await toUser(caller, UNKNOWN), UNKNOWN));
      }
      const reply = await toUser(member, UNKNOWN);
      expect(reply.status).toBe(404);
      expect(reply.body.message).toContain("user_not_found");
    });
  });
});
