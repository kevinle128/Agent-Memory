/** The asset of a synced copy is made by the create hook of a running gateway, in one step with the copy. */

import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { skillMd } from "../core/skill/__contract__/skill-core-harness.js";
import { teamCatalogContentHash } from "../core/skill/team-catalog.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { loadGatewayConfig } from "./config.js";
import { TdaiGateway } from "./server.js";

const CONTENT = skillMd("deploy", "Deploy it.");
const FILES = [{ path: "SKILL.md", content: CONTENT, encoding: "utf-8" }];
const FOLDER_HASH = teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(CONTENT), is_executable: false }]);
const FOLDER = { machine_id: "machine-a", harness: "cursor", root_kind: "cursor_user", relative_path: "deploy/SKILL.md" };
const MARKET = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };

let dir: string;
let gateway: TdaiGateway;
let meta: MetadataService;
let userKey: string;
let teamId: string;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "gateway-sync-asset-"));
  writeFileSync(path.join(dir, "gateway.yaml"), "skill:\n  enabled: true\n");
  vi.stubEnv("TDAI_GATEWAY_CONFIG", path.join(dir, "gateway.yaml"));
  vi.stubEnv("TDAI_METADATA_SQLITE_BASE_DIR", path.join(dir, "metadata"));
  gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1" },
    data: { baseDir: dir },
    memory: loadGatewayConfig().memory,
  });
  await gateway.start();
  meta = await (gateway as unknown as { ensureMetadataService(id: string): Promise<MetadataService> }).ensureMetadataService("default");
  const user = await meta.createNormalUser({ username: "an" });
  userKey = user.default_user_key;
  teamId = (await meta.createTeam({ name: "core", owner_user_id: user.user_id })).team_id;
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await gateway.stop();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function post(route: string, body: Record<string, unknown>) {
  const { port } = (gateway as unknown as { server: Server }).server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": "default" },
    body: JSON.stringify({ user_key: userKey, ...body }),
  });
  return (await res.json()) as { code: number; data?: Record<string, any> };
}

const send = (over: Record<string, unknown> = {}) =>
  post("/v3/skill/sync/send", { team_id: teamId, ...FOLDER, folder_hash: FOLDER_HASH, files: FILES, ...over });

const use = async (over: Record<string, unknown> = {}) => (await post("/v3/skill/usage/record", {
  events: [{ ...FOLDER, source: "personal", skill_name: "deploy", folder_hash: FOLDER_HASH, team_id: teamId, ...over }],
})).data!.answers[0] as string;

function rowsIn(table: "skills" | "skill_fts" | "local_skill_usage_events"): number {
  const db = new DatabaseSync(path.join(dir, "vectors.db"), { readOnly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe("the asset of a synced copy", () => {
  it.each([
    ["a third-party copy visible to the team", MARKET, "team"],
    ["a personal copy private", {}, "private"],
  ])("makes %s when the asset is made", async (_label, over, visibility) => {
    const update = vi.spyOn(MetadataService.prototype, "updateAsset");

    const res = await send(over);

    expect(res.code).toBe(0);
    expect((await meta.getAssetById(res.data!.skill_id))!.visibility).toBe(visibility);
    expect(update).not.toHaveBeenCalled();
  }, 30_000);

  it.each([
    ["a third-party copy", MARKET],
    ["a personal copy", {}],
  ])("leaves no skill row when the asset of %s cannot be made, and makes both at the next send", async (_label, over) => {
    expect(await use()).toBe("need");
    vi.spyOn(MetadataService.prototype, "createAsset").mockRejectedValueOnce(new Error("no asset"));

    const res = await send(over);

    expect(res.code).not.toBe(0);
    expect(rowsIn("skills")).toBe(0);
    expect(await use()).toBe("need");

    const next = await send(over);

    expect(next.code).toBe(0);
    expect(rowsIn("skills")).toBe(1);
    expect((await meta.getAssetById(next.data!.skill_id))!.visibility).toBe(over === MARKET ? "team" : "private");
  }, 30_000);

  it("names the owner of the copy for another folder of the same content", async () => {
    await send();
    const other = { machine_id: "machine-b" };

    expect(await use(other)).toBe("have");
  }, 30_000);

  // An event has no id of its own here, so a stored event of a failed call would be stored again.
  it("stores no use when the owner of a copy cannot be read", async () => {
    await send();
    vi.spyOn(MetadataService.prototype, "getAssetById").mockRejectedValueOnce(new Error("no asset"));
    const events = [{ ...FOLDER, machine_id: "machine-b", source: "personal", skill_name: "deploy", folder_hash: FOLDER_HASH, team_id: teamId }];

    const failed = await post("/v3/skill/usage/record", { events });

    expect(failed.code).not.toBe(0);
    expect(rowsIn("local_skill_usage_events")).toBe(0);
    expect((await post("/v3/skill/usage/record", { events })).data!.answers).toEqual(["have"]);
    expect(rowsIn("local_skill_usage_events")).toBe(1);
  }, 30_000);
});

// Both forks of the Panel, by a person and by the default agent template, end in this create.
describe("a fork of a synced copy", () => {
  let agentId: string;
  let userId: string;
  beforeEach(async () => {
    userId = (await meta.verifyAuth(userKey))!.user_id;
    agentId = (await meta.createAgent({ team_id: teamId, name: "builder", owner_user_id: userId })).agent_id;
  });

  const create = (name: string, over: Record<string, unknown> = {}) =>
    post("/v3/skill/create", { user_id: userId, team_id: teamId, agent_id: agentId, name, content: skillMd(name), ...over });
  const fork = (skillId: string) => create("forked", { metadata: { forked_from: { skill_id: skillId, name: "deploy" } } });

  it.each([
    ["a personal copy", {}],
    ["a third-party copy", MARKET],
  ])("is refused for %s", async (_label, over) => {
    const source = (await send(over)).data!.skill_id as string;

    const res = await fork(source);

    expect(res).toMatchObject({ code: 40001, data: { error_code: "SKILL_SYNC_COPY_NOT_FORKABLE" } });
    expect(rowsIn("skills")).toBe(1);
  }, 30_000);

  it("is made for an ordinary skill", async () => {
    const source = (await create("own-skill")).data!.skill_id as string;

    expect((await fork(source)).code).toBe(0);
    expect(rowsIn("skills")).toBe(2);
  }, 30_000);

  it("finds the source of a synced copy on the rows of the asset list route, which the Panel filters on", async () => {
    const source = (await send(MARKET)).data!.skill_id as string;
    const { port } = (gateway as unknown as { server: Server }).server.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/v3/meta/asset/list-accessible`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": "default", "x-tdai-user-key": userKey },
      body: JSON.stringify({ user_id: userId, team_id: teamId, asset_type: "skill", action: "read", visibility: "team" }),
    });

    const rows = ((await res.json()) as { data: { items: Array<{ asset_id: string; source_type: string }> } }).data.items;
    expect(rows.map((a) => [a.asset_id, a.source_type])).toEqual([[source, "machine_sync"]]);
  }, 30_000);
});

// A new name in SKILL.md starts a new copy, so that no folder feeds the first one.
describe("a copy with no folder, on a running gateway", () => {
  const renamed = () => {
    const content = skillMd("deploy-prod", "Deploy it.");
    const folder_hash = teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(content), is_executable: false }]);
    return send({ folder_hash, files: [{ path: "SKILL.md", content, encoding: "utf-8" }] });
  };

  it("is listed, and a stop removes it and then its asset, also after its files failed to go", async () => {
    const userId = (await meta.verifyAuth(userKey))!.user_id;
    const old = (await send()).data!.skill_id as string;
    const next = (await renamed()).data!.skill_id as string;
    const listed = async () => ((await post("/v3/skill/sync/list", { team_id: teamId, owner_user_id: userId })).data!.items as
      Array<{ skill_id: string; folders: unknown[] }>).map((i) => [i.skill_id, i.folders.length]);
    const stop = () => post("/v3/skill/sync/stop", { team_id: teamId, skill_id: old });
    expect(await listed()).toEqual([[next, 1], [old, 0]]);
    const rmdir = vi.spyOn(StorageAdapter.prototype, "rmdir").mockRejectedValueOnce(new Error("busy"));

    expect((await stop()).code).toBe(0);

    expect(await listed()).toEqual([[next, 1], [old, 0]]);
    expect(await meta.getAssetById(old)).not.toBeNull();

    expect((await stop()).code).toBe(0);

    expect(rmdir).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => expect(await meta.getAssetById(old)).toBeNull());
    expect(await meta.getAssetById(next)).not.toBeNull();
  }, 30_000);
});

// The server writes the asset row of a synced copy when it makes the copy and when it removes it. A caller does not.
describe("a caller and the asset of a synced copy", () => {
  interface Person { user_id: string; user_key: string; agent_id: string }
  let owner: Person;
  let admin: Person;
  let root: Person;

  // The owner of the copies is an ordinary member. The owner of the team is its admin.
  beforeEach(async () => {
    const person = async (user_id: string, user_key: string): Promise<Person> => ({
      user_id,
      user_key,
      agent_id: (await meta.createAgent({ team_id: teamId, name: `agent-${user_id}`, owner_user_id: user_id })).agent_id,
    });
    const member = await meta.createNormalUser({ username: "binh" });
    await meta.addTeamMember({ team_id: teamId, user_id: member.user_id, role: "member" });
    const system = await (meta as unknown as {
      createUserWithType(input: { username: string }, type: "system_admin"): Promise<{ user_id: string; default_user_key: string }>;
    }).createUserWithType({ username: "root" }, "system_admin");
    owner = await person(member.user_id, member.default_user_key);
    admin = await person((await meta.verifyAuth(userKey))!.user_id, userKey);
    root = { user_id: system.user_id, user_key: system.default_user_key, agent_id: "" };
  });

  async function api(route: string, by: Person, body: Record<string, unknown>) {
    const { port } = (gateway as unknown as { server: Server }).server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v3/meta/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": "default", "x-tdai-user-key": by.user_key },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { code: number; data?: Record<string, any> };
  }

  const sendOwn = async (over: Record<string, unknown> = {}) =>
    (await send({ user_key: owner.user_key, ...over })).data!.skill_id as string;
  // A new agent holds its own memory already, so only the skills tell of a bind.
  const boundTo = async (agentId: string) =>
    (await meta.listAgentFixedAssets(agentId)).items.filter((b) => b.asset_type === "skill");

  describe.each([
    ["a personal copy", {}],
    ["a third-party copy", MARKET],
  ] as const)("of %s", (_label, over) => {
    let copy: string;
    beforeEach(async () => {
      copy = await sendOwn(over);
    });

    it("is read by its id only with the key of a reader", async () => {
      const other = await meta.createNormalUser({ username: "chi" });
      await meta.addTeamMember({ team_id: teamId, user_id: other.user_id, role: "member" });
      const read = async (user_key: string | undefined) =>
        (await post("/v3/skill/get", { team_id: teamId, skill_id: copy, user_key })).code;

      expect([await read(owner.user_key), await read(admin.user_key)]).toEqual([0, 0]);
      expect([await read(other.default_user_key), await read(root.user_key), await read(undefined)])
        .toEqual([over === MARKET ? 0 : 40401, 40401, 40401]);
    });

    it("is not changed, shared or removed by the meta routes", async () => {
      const before = (await meta.getAssetById(copy))!;
      const record = await meta.grantAcl({ asset_id: copy, subject_type: "user", subject_id: admin.user_id, permission: "read", granted_by: admin.user_id });
      const patches: Array<Record<string, unknown>> = [
        { name: "other" }, { name: before.name }, { description: "notes" },
        { visibility: before.visibility === "team" ? "private" : "team" }, { visibility: "restricted" },
        { status: "archived" }, { confidence: 0.5 }, { expires_at: "2030-01-01T00:00:00.000Z" },
        { content_ref: "elsewhere" }, { version: 9 }, { source_ref: "elsewhere" }, { metadata_json: "{}" },
      ];
      const allowed: string[] = [];

      for (const [who, by] of [["owner", owner], ["team admin", admin], ["system admin", root]] as const) {
        const calls: Array<[string, Record<string, unknown>]> = [
          ...patches.map((patch): [string, Record<string, unknown>] => ["asset/update", { asset_id: copy, ...patch }]),
          ["asset/touch-usage", { asset_id: copy }],
          ["acl/grant", { asset_id: copy, subject_type: "user", subject_id: admin.user_id, permission: "write", granted_by: by.user_id }],
          ["acl/revoke", { id: record.id }],
        ];
        for (const [route, body] of calls) {
          const { code } = await api(route, by, body);
          if (code !== 403) allowed.push(`${who} ${route} ${JSON.stringify(body)} -> ${code}`);
        }
      }
      // Last, and the owner last of all: a delete that passes would hide what the next caller can do.
      for (const [who, by] of [["team admin", admin], ["system admin", root], ["owner", owner]] as const) {
        const { code } = await api("asset/delete", by, { asset_ids: [copy] });
        if (code !== 403) allowed.push(`${who} asset/delete -> ${code}`);
      }

      expect(allowed).toEqual([]);
      expect(await meta.getAssetById(copy)).toEqual(before);
      expect((await meta.listAclByAsset(copy)).items).toHaveLength(1);
    }, 30_000);

    it("is not bound to an agent", async () => {
      const binding = (by: Person) => ({ asset_id: copy, asset_type: "skill" as const, created_by: by.user_id });
      const answers: number[] = [];

      for (const [by, agentId] of [[owner, owner.agent_id], [admin, admin.agent_id], [root, owner.agent_id]] as const) {
        answers.push((await api("agent-fixed-asset/set", by, { agent_id: agentId, bindings: [binding(by)] })).code);
      }

      // The system admin has no right on the agent of another person, whatever the asset.
      expect(answers).toEqual([409, 409, 403]);
      await expect(meta.addAgentFixedAsset(owner.agent_id, binding(owner))).rejects.toMatchObject({ code: "asset_not_bindable" });
      await expect(meta.ensureSkillAsset({ skill_id: copy, team_id: teamId, agent_id: owner.agent_id, name: "deploy" }))
        .rejects.toMatchObject({ code: "asset_not_bindable" });
      expect(await boundTo(owner.agent_id)).toEqual([]);
      expect(await boundTo(admin.agent_id)).toEqual([]);
    }, 30_000);
  });

  it("cannot make an asset that is marked as a synced copy", async () => {
    for (const [asset_id, by] of [["by-owner", owner], ["by-root", root]] as const) {
      const res = await api("asset/create", by, {
        asset_id, team_id: teamId, asset_type: "skill", name: asset_id, owner_user_id: by.user_id, source_type: "machine_sync",
      });

      expect(res.code).toBe(403);
      expect(await meta.getAssetById(asset_id)).toBeNull();
    }
  }, 30_000);

  it("can still make, change, share, bind and remove an ordinary asset", async () => {
    const asset = { asset_id: "own-asset" };
    const ok = async (route: string, body: Record<string, unknown>) => {
      const res = await api(route, owner, body);
      expect([route, res.code]).toEqual([route, 0]);
      return res.data!;
    };

    await ok("asset/create", { ...asset, team_id: teamId, asset_type: "skill", name: "own", owner_user_id: owner.user_id, source_type: "manual", visibility: "private" });
    await ok("asset/update", { ...asset, name: "mine", status: "approved", visibility: "team" });
    await ok("asset/touch-usage", asset);
    const record = await ok("acl/grant", { ...asset, subject_type: "user", subject_id: admin.user_id, permission: "write", granted_by: owner.user_id });
    await ok("acl/revoke", { id: record.id });
    await ok("agent-fixed-asset/set", { agent_id: owner.agent_id, bindings: [{ ...asset, asset_type: "skill", created_by: owner.user_id }] });
    expect(await boundTo(owner.agent_id)).toHaveLength(1);
    await ok("asset/delete", { asset_ids: [asset.asset_id] });

    expect(await meta.getAssetById(asset.asset_id)).toBeNull();
  }, 30_000);

  describe("when the team or its people change", () => {
    let personal: string;
    let shared: string;
    beforeEach(async () => {
      personal = await sendOwn();
      shared = await sendOwn({ ...MARKET, relative_path: "shared/SKILL.md" });
    });

    const assets = async () => [await meta.getAssetById(personal), await meta.getAssetById(shared)];
    const stopByAdmin = async () => (await post("/v3/skill/sync/stop", { team_id: teamId, skill_id: personal })).code;

    it("keeps the copies of a member who leaves, who loses access, and the team admin can remove them", async () => {
      const before = await assets();
      const mayRead = async () =>
        (await api("acl/check", owner, { user_id: owner.user_id, asset_id: personal, action: "read" })).data!.allowed;
      expect(await mayRead()).toBe(true);

      expect((await api("team-member/remove", admin, { team_id: teamId, user_id: owner.user_id })).code).toBe(0);

      expect(await assets()).toEqual(before);
      expect(await mayRead()).toBe(false);
      expect((await send({ user_key: owner.user_key })).code).not.toBe(0);
      expect(await stopByAdmin()).toBe(0);
    }, 30_000);

    it("keeps the copies of a user who is deleted, and the team admin can remove them", async () => {
      const before = await assets();

      expect((await api("user/delete", root, { user_ids: [owner.user_id] })).code).toBe(0);

      expect(await assets()).toEqual(before);
      expect(await stopByAdmin()).toBe(0);
    }, 30_000);

    it("removes the assets of the copies with their team", async () => {
      expect((await api("team/delete", admin, { team_ids: [teamId] })).code).toBe(0);

      expect(await assets()).toEqual([null, null]);
    }, 30_000);

    it("keeps the copies when an agent of their owner is archived and deleted", async () => {
      const before = await assets();

      expect((await api("agent/archive", owner, { agent_id: owner.agent_id })).code).toBe(0);
      expect((await api("agent/delete", owner, { agent_ids: [owner.agent_id] })).code).toBe(0);

      expect(await assets()).toEqual(before);
    }, 30_000);
  });
});

// The route removes a personal copy as it removes any skill, and no stop is recorded. It refuses a shared copy.
describe("the skill delete route on a synced copy", () => {
  const filesOf = (skillId: string) =>
    (readdirSync(dir, { recursive: true }) as string[]).filter((p) => p.includes(skillId) && statSync(path.join(dir, p)).isFile());

  it("removes a personal copy, keeps the uses, and the next use sends the folder again", async () => {
    const userId = (await meta.verifyAuth(userKey))!.user_id;
    // A skill keeps files on disk only for what it holds beside SKILL.md.
    const script = { path: "run.sh", content: "echo ok\n", encoding: "utf-8" };
    const folder_hash = teamCatalogContentHash([
      { path: "SKILL.md", bytes: Buffer.from(CONTENT), is_executable: false },
      { path: script.path, bytes: Buffer.from(script.content), is_executable: false },
    ]);
    const sendBoth = () => send({ folder_hash, files: [...FILES, script] });
    const useBoth = () => use({ folder_hash });
    const first = (await sendBoth()).data!.skill_id as string;
    await useBoth();
    expect(filesOf(first)).not.toEqual([]);

    expect(await post("/v3/skill/delete", { team_id: teamId, skill_id: first })).toMatchObject({ code: 0, data: { archived: true } });

    expect([rowsIn("skills"), rowsIn("skill_fts"), rowsIn("local_skill_usage_events")]).toEqual([0, 0, 1]);
    await vi.waitFor(async () => expect(await meta.getAssetById(first)).toBeNull());
    expect(filesOf(first)).toEqual([]);
    const listed = async () => ((await post("/v3/skill/sync/list", { team_id: teamId, owner_user_id: userId })).data!.items as
      Array<{ skill_id: string; folders: unknown[] }>).map((i) => [i.skill_id, i.folders.length]);
    // The folder has no copy any more, and it waits for its next send.
    expect(await listed()).toEqual([[null, 1]]);
    expect(await useBoth()).toBe("need");

    const next = (await sendBoth()).data!.skill_id as string;

    expect(next).not.toBe(first);
    expect(await useBoth()).toBe("have");
    expect(await listed()).toEqual([[next, 1]]);
  }, 30_000);

  it("refuses the shared copy of a third-party skill, and the copy and its asset stay", async () => {
    const first = (await send({ ...MARKET })).data!.skill_id as string;

    expect(await post("/v3/skill/delete", { team_id: teamId, skill_id: first }))
      .toMatchObject({ code: 40001, data: { error_code: "SKILL_SYNC_SHARED_COPY" } });

    expect(rowsIn("skills")).toBe(1);
    expect(await meta.getAssetById(first)).not.toBeNull();
  }, 30_000);
});
