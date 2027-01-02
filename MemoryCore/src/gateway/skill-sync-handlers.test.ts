/**
 * The sync routes on a real Core: one private copy per team, the answers of the usage record,
 * the delete by a team admin, and who reads what.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { obsLogger } from "../core/report/obs-logger.js";
import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { SKILL_COPY_MAX_FILES } from "../core/skill/skill-copy.js";
import type { SkillVersioning } from "../core/skill/skill-versioning.js";
import { teamCatalogContentHash, type TeamCatalogSourceFile } from "../core/skill/team-catalog.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { SqliteSkillStore } from "../core/store/sqlite/skill-store.js";
import {
  handleDelete, handleExport, handleFilesRead, handleFilesRemove, handleFilesWrite, handleGet, handleMarkTemplate, handlePatch,
  handleProposalApprove, handleProposalReject, handleProposalsList, handleRollback, handleUpdate, handleUsageList,
  handleUsageRecord, handleVersions, handleVersionsDiff, type SkillRouterDeps,
} from "./skill-handlers.js";
import { makeSkillSyncRouteTable } from "./skill-sync-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleUsageRecord>[1];
const T1 = "team-1";
const T2 = "team-2";

/** an and binh are members of team-1, an also of team-2; lead-1 and lead-2 are their admins. */
const MEMBERS: Record<string, Record<string, "member" | "admin">> = {
  an: { [T1]: "member", [T2]: "member" },
  binh: { [T1]: "member" },
  "lead-1": { [T1]: "admin" },
  "lead-2": { [T2]: "admin" },
  outsider: { "team-3": "admin" },
  root: {},
};

let h: SkillHarness;
interface FakeAsset { asset_id: string; team_id: string; owner_user_id: string; visibility: string; source_type: string }
/** The asset rows, as the gateway hooks make them when a copy is made and drop them when it is removed. */
let assets: Map<string, FakeAsset>;
/** Users whose membership rows say that they left. */
let left: Set<string>;
beforeEach(() => {
  assets = new Map();
  left = new Set();
  h = createSkillHarness({
    onSkillCreated: async ({ skill_id, team_id, user_id, asset_visibility }) => {
      assets.set(skill_id, {
        asset_id: skill_id, team_id: team_id!, owner_user_id: user_id!,
        visibility: asset_visibility ?? "private", source_type: "machine_sync",
      });
    },
    coreOptions: { onSkillArchived: ({ skill_id }) => { assets.delete(skill_id); } },
  });
});
const sharedCopies = () => [...assets.values()].filter((a) => a.visibility === "team").map((a) => a.asset_id);
afterEach(() => h.dispose());

function deps(): SkillRouterDeps {
  return {
    getSkillCore: () => h.core,
    getMetadataService: async () => ({
      isConfiguredMemorySystemUserKey: () => false,
      verifyAuth: async (userKey: string) => MEMBERS[userKey]
        ? { user_id: userKey, user_type: userKey === "root" ? "system_admin" : "normal", username: userKey, created_at: 0 }
        : null,
      listTeamsByUser: async (userId: string) => {
        const items = Object.keys(MEMBERS[userId] ?? {}).map((team_id) => ({ team_id, status: "active" }));
        return { items, total: items.length };
      },
      getTeamMember: async (teamId: string, userId: string) => {
        const role = MEMBERS[userId]?.[teamId];
        return role ? { team_id: teamId, user_id: userId, role, status: left.has(userId) ? "removed" : "active" } : null;
      },
      getAssetById: async (assetId: string) => assets.get(assetId) ?? null,
      // Who may decide on a proposal is not what these tests are about.
      checkAssetPermission: async () => ({ allowed: true }),
      listAssetsByTeam: async (teamId: string, page: { limit: number; offset: number }, filter: { owner_user_id?: string }) => {
        const all = [...assets.values()].filter((a) => a.team_id === teamId && a.owner_user_id === filter.owner_user_id);
        return { items: all.slice(page.offset, page.offset + page.limit), total: all.length };
      },
    }) as unknown as Awaited<ReturnType<NonNullable<SkillRouterDeps["getMetadataService"]>>>,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as SkillRouterDeps;
}

type Body = Record<string, unknown>;

interface Folder {
  machine_id: string;
  harness: string;
  root_kind: string;
  relative_path: string;
}

function folder(name = "deploy", machine_id = "machine-a"): Folder {
  return { machine_id, harness: "cursor", root_kind: "cursor_user", relative_path: `${name}/SKILL.md` };
}

function pack(body = "Deploy it.", extra: Record<string, string> = { "scripts/run.sh": "echo run" }, name = "deploy"): TeamCatalogSourceFile[] {
  return [
    { path: "SKILL.md", content: skillMd(name, body), encoding: "utf-8" },
    ...Object.entries(extra).map(([path, content]) => ({ path, content, encoding: "utf-8" as const })),
  ];
}

function nameOf(files: TeamCatalogSourceFile[]): string {
  return /^name: (.+)$/m.exec(files[0]!.content)?.[1] ?? "deploy";
}

function hashOf(files: TeamCatalogSourceFile[]): string {
  return teamCatalogContentHash(files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content, "utf8"), is_executable: f.is_executable === true })));
}

async function call(path: string, body: Body) {
  return makeSkillSyncRouteTable()[`/v3/skill/sync/${path}`]!(body, auth, "r", deps());
}

async function send(user: string, files: TeamCatalogSourceFile[], at: Folder = folder(), over: Body = {}) {
  const res = await call("send", { user_key: user, team_id: T1, ...at, folder_hash: hashOf(files), files, ...over });
  const data = (res.data ?? {}) as { answer?: string; skill_id?: string | null; error_code?: string };
  return { code: res.code, error: data.error_code, ...data, message: res.message };
}

async function use(user: string, files: TeamCatalogSourceFile[], at: Folder = folder(), teamId = T1) {
  const res = await handleUsageRecord({
    user_key: user,
    events: [{ ...at, source: "personal", skill_name: nameOf(files), folder_hash: hashOf(files), team_id: teamId }],
  }, auth, "r", deps());
  return (res.data as { answers: Array<string | null> }).answers[0];
}

async function copiesOf(reader: string, owner: string, teamId = T1) {
  const res = await call("list", { user_key: reader, team_id: teamId, owner_user_id: owner });
  return { code: res.code, items: (res.data as { items?: Array<Record<string, any>> } | undefined)?.items ?? [] };
}

function count(sql: string, ...args: string[]): number {
  return (h.db.prepare(sql).get(...args) as { n: number }).n;
}

const versionsOf = (skillId: string) => count("SELECT COUNT(*) AS n FROM skills WHERE skill_id=?", skillId);
const skillRows = () => count("SELECT COUNT(*) AS n FROM skills");

describe("versions of a synced copy", () => {
  it("makes one version for one content and a new one when any file changes", async () => {
    const v1 = pack();
    expect(await use("an", v1)).toBe("need");
    const first = await send("an", v1);
    expect(first).toMatchObject({ code: 0, answer: "have" });
    expect(await use("an", v1)).toBe("have");

    await send("an", v1);
    expect(versionsOf(first.skill_id!)).toBe(1);

    const v2 = pack("Deploy it.", { "scripts/run.sh": "echo run twice" });
    expect(await use("an", v2)).toBe("need");
    expect((await send("an", v2)).skill_id).toBe(first.skill_id);
    expect(versionsOf(first.skill_id!)).toBe(2);
    expect((await h.core.readFile({ skill_id: first.skill_id!, team_id: T1, path: "scripts/run.sh" })).content).toBe("echo run twice");

    const v3 = pack("Deploy it.", {});
    await send("an", v3);
    expect((await h.core.get({ skill_id: first.skill_id!, team_id: T1 })).manifest).toEqual([]);
  });

  it("makes a new version when only the exec bit of the skill file changes", async () => {
    const plain = pack();
    const first = await send("an", plain);
    const executable = plain.map((f) => (f.path === "SKILL.md" ? { ...f, is_executable: true } : f));

    await send("an", executable);

    expect(versionsOf(first.skill_id!)).toBe(2);
    expect(await use("an", executable)).toBe("have");
  });

  it("answers need when the server copy is gone", async () => {
    const files = pack();
    const { skill_id } = await send("an", files);
    await h.core.delete({ skill_id: skill_id!, team_id: T1 });

    expect(await use("an", files)).toBe("need");
    expect((await send("an", files)).answer).toBe("have");
  });

  it("keeps a name that a Core skill could not have", async () => {
    const files: TeamCatalogSourceFile[] = [{ path: "SKILL.md", content: "no frontmatter", encoding: "utf-8" }];
    const sent = await send("an", files, folder("My Skill v2"));
    expect(sent.message).toBe("ok");
    const { skill_id } = sent;

    expect((await h.core.get({ skill_id: skill_id!, team_id: T1 })).name).toBe("My Skill v2");
  });

  it("marks a waiting proposal stale when the machine sends a change", async () => {
    const { skill_id } = await send("an", pack());
    const head = await h.core.get({ skill_id: skill_id!, team_id: T1 });
    await h.core.changes.submit({
      kind: "update", skill_id: skill_id!, actor: { user_id: "an", team_id: T1 }, head,
      mutation: { content: skillMd("deploy", "Suggested."), name: head.name, description: head.description },
      source: "extracted", reason: "a fix", summary: ["a fix"],
    });

    await send("an", pack("Changed on the machine."));

    const { items } = await h.core.listProposals({ team_id: T1, skill_id: skill_id! });
    expect(items.map((p) => p.status)).toEqual(["stale"]);
  });

  it("makes one copy, one version and one binding when one folder is sent twice at the same time", async () => {
    const [one, two] = await Promise.all([send("an", pack()), send("an", pack())]);

    expect([one.answer, two.answer]).toEqual(["have", "have"]);
    expect(two.skill_id).toBe(one.skill_id);
    expect(versionsOf(one.skill_id!)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM skill_sync_folders")).toBe(1);
  });
});

describe("a synced copy after version cleanup removed every version that a machine sent", () => {
  it("keeps its owner", async () => {
    const { skill_id } = await send("an", pack("A."));
    await send("an", pack("B."));
    // Two versions with no folder hash. No route writes one into a copy, so they go in below the check.
    for (let i = 0; i < 2; i++) {
      const head = await h.core.get({ skill_id: skill_id!, team_id: T1 });
      await (h.core as unknown as { versioning: SkillVersioning }).versioning.appendNextVersion(
        head, { user_id: "an", team_id: T1, agent_id: "" }, { content: head.content, name: head.name, description: head.description, forceNewVersion: true },
      );
    }
    // Keep the head and one older version: both are those two.
    await (h.core as unknown as { versioning: SkillVersioning }).versioning.cleanupExpiredVersionsForSkill(skill_id!, 0, 1);
    expect(count("SELECT COUNT(*) AS n FROM skills WHERE change_source='machine_sync'")).toBe(0);

    expect((await send("an", pack("C."))).skill_id).toBe(skill_id);
    expect(versionsOf(skill_id!)).toBe(3);
    expect((await send("an", pack("C."), folder("deploy", "machine-b"))).skill_id).toBe(skill_id);
    expect((await send("binh", pack("C."))).skill_id).not.toBe(skill_id);
    expect((await copiesOf("lead-1", "an")).items.map((i) => i.skill_id)).toEqual([skill_id]);
    expect((await call("stop", { user_key: "lead-1", team_id: T1, skill_id })).code).toBe(0);
  });
});

describe("what a send refuses", () => {
  it.each([
    ["a hash that does not match the files", pack(), { folder_hash: "0".repeat(64) }, 40001, "SKILL_SYNC_HASH_MISMATCH"],
    ["a file with a secret name", pack("Deploy it.", { ".env": "A=1" }), {}, 40001, "SKILL_SYNC_SECRET_FILE"],
    ["a package without SKILL.md", [{ path: "a.txt", content: "a", encoding: "utf-8" as const }], {}, 40001, undefined],
  ])("refuses %s", async (_label, files, over, code, errorCode) => {
    const res = await send("an", files, folder(), over);

    expect(res.code).toBe(code);
    expect(res.error).toBe(errorCode);
    expect(skillRows()).toBe(0);
  });

  it("refuses more than the file limit", async () => {
    const extra = Object.fromEntries(Array.from({ length: SKILL_COPY_MAX_FILES }, (_, i) => [`f/${i}.txt`, "x"]));

    expect((await send("an", pack("Deploy it.", extra))).code).toBe(40001);
    expect(skillRows()).toBe(0);
  });

  it("refuses more than the total size limit", async () => {
    const block = "x".repeat(4_500_000);
    const extra = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`data/${i}.txt`, block]));

    expect((await send("an", pack("Deploy it.", extra))).code).toBe(41301);
    expect(skillRows()).toBe(0);
  });

  it("keeps the reason of a folder that cannot be synced until the next good send", async () => {
    const res = await call("send", { user_key: "an", team_id: T1, ...folder(), reason: "secret_found", reason_path: "scripts/run.sh" });
    expect(res.code).toBe(0);

    for (const reader of ["an", "lead-1"]) {
      const { items } = await copiesOf(reader, "an");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ skill_id: null, folders: [{ reason: { code: "secret_found", path: "scripts/run.sh" } }] });
    }

    await send("an", pack());
    expect((await copiesOf("an", "an")).items[0]!.folders[0].reason).toBeNull();
  });
});

describe("one copy for each team", () => {
  it("gives each team its own copy, and an admin reads only the copy of that team", async () => {
    const files = pack();
    const one = await send("an", files);
    const two = await send("an", files, folder(), { team_id: T2 });

    expect(two.skill_id).not.toBe(one.skill_id);
    expect((await copiesOf("lead-1", "an")).items.map((i) => i.skill_id)).toEqual([one.skill_id]);
    expect((await copiesOf("lead-2", "an", T2)).items.map((i) => i.skill_id)).toEqual([two.skill_id]);
    expect((await copiesOf("lead-1", "an", T2)).code).toBe(40301);
  });

  it("lists the uses of a team only to that team, and every use to the owner", async () => {
    await use("an", pack(), folder(), T1);
    await use("an", pack(), folder(), T2);

    const list = async (user: string, over: Body) => {
      const res = await handleUsageList({ user_key: user, ...over }, auth, "r", deps());
      return { code: res.code, n: (res.data as { items?: unknown[] } | undefined)?.items?.length };
    };
    expect(await list("lead-1", { owner_user_id: "an", team_id: T1 })).toEqual({ code: 0, n: 1 });
    expect(await list("an", {})).toEqual({ code: 0, n: 2 });
    for (const user of ["binh", "lead-2", "root", "outsider"]) {
      expect((await list(user, { owner_user_id: "an", team_id: T1 })).code).toBe(40301);
    }
    expect((await list("lead-1", { owner_user_id: "an" })).code).toBe(40301);
  });

  it("shows the copies of a person only to that person and the admins of the team", async () => {
    await send("an", pack());

    expect((await copiesOf("an", "an")).items).toHaveLength(1);
    expect((await copiesOf("lead-1", "an")).items).toHaveLength(1);
    for (const reader of ["binh", "lead-2", "root", "outsider"]) {
      expect((await copiesOf(reader, "an")).code).toBe(40301);
    }
  });
});

describe("delete of a synced copy by an admin", () => {
  async function syncedTwice() {
    const v1 = pack();
    const v2 = pack("Second.");
    const { skill_id } = await send("an", v1);
    await send("an", v2);
    await use("an", v2);
    const head = await h.core.get({ skill_id: skill_id!, team_id: T1 });
    await h.core.changes.submit({
      kind: "update", skill_id: skill_id!, actor: { user_id: "an", team_id: T1 }, head,
      mutation: { content: skillMd("deploy", "Suggested."), name: head.name, description: head.description },
      source: "extracted", reason: "a fix", summary: ["a fix"],
    });
    return { skill_id: skill_id!, files: v2 };
  }

  const stop = (user: string, skill_id: string, team_id = T1) => call("stop", { user_key: user, team_id, skill_id });

  it("is for an admin of the team of the copy only", async () => {
    const { skill_id } = await syncedTwice();

    for (const user of ["an", "binh", "root", "lead-2"]) {
      expect((await stop(user, skill_id)).code).toBe(40301);
      expect((await call("allow", { user_key: user, team_id: T1, skill_id })).code).toBe(40301);
    }
    expect((await stop("lead-2", skill_id, T2)).code).toBe(40401);
    expect(versionsOf(skill_id)).toBe(2);
  });

  it("removes every content of the copy and keeps the uses and the stop record", async () => {
    const { skill_id, files } = await syncedTwice();
    const uses = count("SELECT COUNT(*) AS n FROM local_skill_usage_events");
    const dirs = [1, 2].map((version) => ({ version, path: "scripts/run.sh" }));

    expect((await stop("lead-1", skill_id)).code).toBe(0);
    expect((await stop("lead-1", skill_id)).code).toBe(0);

    expect(versionsOf(skill_id)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM skill_fts WHERE skill_id=?", skill_id)).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM skill_change_proposals WHERE skill_id=?", skill_id)).toBe(0);
    for (const { version, path } of dirs) expect(await h.resources.readResource(skill_id, version, path, "utf-8")).toBeNull();
    expect(count("SELECT COUNT(*) AS n FROM local_skill_usage_events")).toBe(uses);
    expect((await copiesOf("an", "an")).items[0]).toMatchObject({
      skill_id, name: null, stopped: { by: "lead-1" }, folders: [{ machine_id: "machine-a" }],
    });

    expect(await use("an", files)).toBe("stopped");
    expect((await send("an", files)).answer).toBe("stopped");
    expect(await use("an", pack("Third."))).toBe("stopped");
    expect(skillRows()).toBe(0);
  });

  it("keeps the whole copy when one part of the removal fails", async () => {
    const { skill_id } = await syncedTwice();
    h.db.exec("CREATE TRIGGER block BEFORE DELETE ON skill_change_proposals BEGIN SELECT RAISE(ABORT, 'blocked'); END");

    expect((await stop("lead-1", skill_id)).code).not.toBe(0);

    expect(versionsOf(skill_id)).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM skill_change_proposals WHERE skill_id=?", skill_id)).toBe(1);
    expect(await h.resources.readResource(skill_id, 1, "scripts/run.sh", "utf-8")).not.toBeNull();
    expect((await copiesOf("an", "an")).items[0]!.stopped).toBeNull();
  });

  it("removes a file that failed to go at the next try", async () => {
    const { skill_id } = await syncedTwice();
    const rmdir = vi.spyOn(StorageAdapter.prototype, "rmdir").mockRejectedValueOnce(new Error("busy"));

    expect((await stop("lead-1", skill_id)).code).toBe(0);
    expect(versionsOf(skill_id)).toBe(0);
    expect(await h.resources.readResource(skill_id, 1, "scripts/run.sh", "utf-8")).not.toBeNull();

    expect((await stop("lead-1", skill_id)).code).toBe(0);
    expect(await h.resources.readResource(skill_id, 1, "scripts/run.sh", "utf-8")).toBeNull();
    rmdir.mockRestore();
  });

  it("sends the folder again once after the admin allows it", async () => {
    const { skill_id, files } = await syncedTwice();
    await stop("lead-1", skill_id);

    expect((await call("allow", { user_key: "lead-1", team_id: T1, skill_id })).data).toEqual({ folders: 1 });

    expect(await use("an", files)).toBe("need");
    const again = await send("an", files);
    expect(versionsOf(again.skill_id!)).toBe(1);
    expect(skillRows()).toBe(1);
  });

  it("stops every folder of the copy, also a second machine", async () => {
    const files = pack();
    const { skill_id } = await send("an", files);
    await use("an", files, folder("deploy", "machine-b"));

    await stop("lead-1", skill_id!);

    expect(await use("an", files, folder("deploy", "machine-b"))).toBe("stopped");
  });

  it("does not remove a Core skill", async () => {
    const skill = await h.core.create({ user_id: "an", team_id: T1, agent_id: "agent-1", name: "core-one", content: skillMd("core-one") });

    expect(await stop("lead-1", skill.skill_id)).toMatchObject({ code: 40001, data: { error_code: "SKILL_SYNC_NOT_A_COPY" } });
    expect(versionsOf(skill.skill_id)).toBe(1);
  });
});

// A folder that gets a new name in its SKILL.md starts a new copy, and nothing feeds the first one.
describe("a copy that no folder feeds any more", () => {
  const renamed = () => pack("Deploy it.", { "scripts/run.sh": "echo run" }, "deploy-prod");
  const stop = (skill_id: string) => call("stop", { user_key: "lead-1", team_id: T1, skill_id });
  const fileOf = (skillId: string) => h.resources.readResource(skillId, 1, "scripts/run.sh", "utf-8");

  async function renamedInPlace() {
    const old = (await send("an", pack())).skill_id!;
    const next = (await send("an", renamed())).skill_id!;
    return { old, next };
  }

  it("stays in the list of its owner, with no folder", async () => {
    const { old, next } = await renamedInPlace();

    for (const reader of ["an", "lead-1"]) {
      const items = (await copiesOf(reader, "an")).items;
      expect(items.map((i) => [i.skill_id, i.name, i.version, i.folders.length]))
        .toEqual([[next, "deploy-prod", 1, 1], [old, "deploy", 1, 0]]);
    }
    expect((await copiesOf("an", "an", T2)).items).toEqual([]);
    expect((await copiesOf("lead-1", "binh")).items).toEqual([]);
  });

  it("loses its content at a stop by its id, and an allow finds no folder", async () => {
    const { old, next } = await renamedInPlace();

    expect((await stop(old)).code).toBe(0);

    expect(versionsOf(old)).toBe(0);
    expect(await fileOf(old)).toBeNull();
    // The stopped copy is listed once, so that an admin can find it and allow it again.
    expect((await copiesOf("an", "an")).items.map((i) => [i.skill_id, i.stopped?.by ?? null, i.folders.length]))
      .toEqual([[next, null, 1], [old, "lead-1", 0]]);
    expect(await use("an", pack(), folder("deploy", "machine-b"))).toBe("stopped");

    expect((await call("allow", { user_key: "lead-1", team_id: T1, skill_id: old })).data).toEqual({ folders: 0 });
    expect((await copiesOf("an", "an")).items.map((i) => i.skill_id)).toEqual([next]);
  });

  it.each<[string, (old: string, next: string) => Promise<unknown>]>([
    ["a second stop of it", (old) => stop(old)],
    ["a stop of another copy of the owner", (_old, next) => stop(next)],
    ["a send of the owner", () => send("an", renamed())],
  ])("has its files removed at %s after the first removal of them failed", async (_label, retry) => {
    const { old, next } = await renamedInPlace();
    const rmdir = vi.spyOn(StorageAdapter.prototype, "rmdir").mockRejectedValueOnce(new Error("busy"));
    expect((await stop(old)).code).toBe(0);
    expect(versionsOf(old)).toBe(0);
    expect(await fileOf(old)).not.toBeNull();

    await retry(old, next);

    expect(await fileOf(old)).toBeNull();
    expect(assets.has(old)).toBe(false);
    rmdir.mockRestore();
  });

  it("removes no files for an asset row with an id that a person chose", async () => {
    assets.set("..", { asset_id: "..", team_id: T1, owner_user_id: "an", visibility: "private", source_type: "machine_sync" });
    const rmdir = vi.spyOn(StorageAdapter.prototype, "rmdir");

    await send("an", pack());

    expect(rmdir).not.toHaveBeenCalled();
    expect((await copiesOf("an", "an")).items).toHaveLength(1);
    rmdir.mockRestore();
  });

  // Only the folders say that a copy is shared, and a new upstream content takes them to a new copy.
  it("is not removed when it is a shared third-party copy", async () => {
    const market = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };
    const old = (await send("an", pack(), folder(), market)).skill_id!;
    await send("an", pack("Upstream changed."), folder(), market);

    expect(await stop(old)).toMatchObject({ code: 40001, data: { error_code: "SKILL_SYNC_SHARED_COPY" } });
    expect(versionsOf(old)).toBe(1);
  });
});

describe("a use after the event is stored", () => {
  // A failed call would tell the plugin that nothing was stored.
  it("answers null for a folder that cannot be written, and keeps the use", async () => {
    await send("an", pack());
    const at = folder("deploy", "machine-b");
    const write = vi.spyOn(h.store, "saveSyncFolder").mockImplementationOnce(() => { throw new Error("busy"); });

    const res = await handleUsageRecord({
      user_key: "an",
      events: [{ ...at, source: "personal", skill_name: "deploy", folder_hash: hashOf(pack()), team_id: T1 }],
    }, auth, "r", deps());

    expect(res).toMatchObject({ code: 0, data: { recorded: 1, answers: [null] } });
    expect(count("SELECT COUNT(*) AS n FROM local_skill_usage_events")).toBe(1);
    write.mockRestore();
    expect(await use("an", pack(), at)).toBe("have");
  });
});

describe("content that others hold too", () => {
  const market = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };

  it("keeps one shared copy of a third-party skill for every user, readable by the team", async () => {
    const files = pack();
    const first = await send("an", files, folder("deploy", "machine-a"), market);
    const second = await send("binh", files, folder("deploy", "machine-b"), market);

    expect(second.skill_id).toBe(first.skill_id);
    expect(skillRows()).toBe(1);
    expect(sharedCopies()).toEqual([first.skill_id]);
    expect(await use("binh", files, folder("deploy", "machine-b"))).toBe("have");
    expect((await call("stop", { user_key: "lead-1", team_id: T1, skill_id: first.skill_id })).data).toEqual({ error_code: "SKILL_SYNC_SHARED_COPY" });

    const next = await send("an", pack("Upstream changed."), folder("deploy", "machine-a"), market);
    expect(next.skill_id).not.toBe(first.skill_id);
    expect(versionsOf(first.skill_id!)).toBe(1);
  });

  // A shared copy is one content: a second content under the same source labels is a second copy.
  const textOf = async (skill_id: string) => (await h.core.get({ skill_id, team_id: T1 })).content;
  const linkOf = (machine: string) =>
    h.db.prepare("SELECT skill_id FROM skill_sync_folders WHERE machine_id=?").all(machine) as Array<{ skill_id: string }>;

  it("makes a second shared copy for a second content under the same source labels", async () => {
    const mine = pack("Own text.");
    const at = folder("deploy", "machine-y");
    const first = await send("binh", pack("Other text."), folder("deploy", "machine-x"), market);

    expect(await use("an", mine, at)).toBe("need");
    expect(linkOf("machine-y")).toEqual([]);
    const sent = await send("an", mine, at, market);
    expect(sent).toMatchObject({ answer: "have" });
    expect(await use("an", mine, at)).toBe("have");

    expect(sent.skill_id).not.toBe(first.skill_id);
    expect(sharedCopies().sort()).toEqual([first.skill_id, sent.skill_id].sort());
    expect(await textOf(sent.skill_id!)).toContain("Own text.");
    expect(linkOf("machine-y")).toEqual([{ skill_id: sent.skill_id }]);
  });

  it("keeps the first shared copy when a second content arrives under the same source labels", async () => {
    const mine = pack("Own text.");
    const at = folder("deploy", "machine-y");
    const first = await send("an", mine, at, market);

    const other = await send("binh", pack("Other text."), folder("deploy", "machine-x"), market);

    expect(other.skill_id).not.toBe(first.skill_id);
    expect(versionsOf(first.skill_id!)).toBe(1);
    expect(await textOf(first.skill_id!)).toContain("Own text.");
    expect(await textOf(other.skill_id!)).toContain("Other text.");
    expect(linkOf("machine-x")).toEqual([{ skill_id: other.skill_id }]);
    expect(await use("an", mine, at)).toBe("have");
    expect(linkOf("machine-y")).toEqual([{ skill_id: first.skill_id }]);
  });

  it("never writes a private change into a shared copy", async () => {
    const files = pack();
    const { skill_id } = await send("an", files, folder(), market);

    const mine = await send("an", pack("My private change."), folder());

    expect(mine.skill_id).not.toBe(skill_id);
    expect(versionsOf(skill_id!)).toBe(1);
  });

  it("links a project skill of another user to the copy of the first user", async () => {
    const project = { git_remote: "git@example.com:org/repo.git", repo_path: ".claude/skills/deploy" };
    const files = pack();
    const first = await send("an", files, folder("deploy", "machine-a"), project);

    const second = await send("binh", files, folder("deploy", "machine-b"), project);

    expect(second.skill_id).toBe(first.skill_id);
    expect(skillRows()).toBe(1);

    // A change by the second user is that user's own copy.
    const own = await send("binh", pack("Binh edits."), folder("deploy", "machine-b"), project);
    expect(own.skill_id).not.toBe(first.skill_id);
    expect(versionsOf(first.skill_id!)).toBe(1);
  });

  it("makes no copy of a Core skill that the server holds", async () => {
    const files = pack("Core text.", { "scripts/run.sh": "echo run" }, "served");
    const core = await h.core.create({
      user_id: "lead-1", team_id: T1, agent_id: "agent-1", name: "served", content: files[0]!.content,
      resources: [{ path: "scripts/run.sh", content: "echo run", encoding: "utf-8" }],
    });

    const res = await send("an", files, folder("served"));

    expect(res).toMatchObject({ answer: "have", skill_id: core.skill_id });
    expect(skillRows()).toBe(1);
    expect(await use("an", files, folder("served"))).toBe("have");
    expect((await copiesOf("an", "an")).items).toEqual([]);
  });

  it.each(["skill", "plugin"] as const)("makes no copy of a skill that a team catalog %s holds", async (kind) => {
    const files = pack("Catalog text.");
    const prefix = kind === "plugin" ? "skills/deploy/" : "";
    const manifest = kind === "plugin" ? [{ path: ".claude-plugin/plugin.json", content: "{}", encoding: "utf-8" as const }] : [];
    const { request } = await h.core.submitTeamCatalogRequest({
      team_id: T1, kind, name: "deploy", base_version: 0, submitted_by: "lead-1",
      files: [...manifest, ...files.map((f) => ({ ...f, path: prefix + f.path }))],
    });
    const { item } = await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "lead-1" });

    const res = await send("an", files);

    expect(res).toMatchObject({ answer: "have", skill_id: null });
    expect(skillRows()).toBe(0);
    expect(await use("an", files)).toBe("have");
    expect(h.db.prepare("SELECT catalog_item_id, catalog_path FROM skill_sync_folders").get())
      .toEqual({ catalog_item_id: item.item_id, catalog_path: kind === "plugin" ? "skills/deploy" : "" });
  });
});

describe("one name on two machines", () => {
  const a = folder("deploy", "machine-a");
  const b = folder("deploy", "machine-b");

  async function historyOf(skillId: string) {
    const item = (await copiesOf("an", "an")).items.find((i) => i.skill_id === skillId)!;
    return Object.fromEntries(item.folders.map((f: any) => [f.machine_id, f]));
  }

  it("takes an older content as an older version of the same skill and sends nothing", async () => {
    const h0 = pack("v1");
    const h1 = pack("v2");
    const { skill_id } = await send("an", h0, a);
    await send("an", h1, a);

    expect(await use("an", h0, b)).toBe("have");

    expect(skillRows()).toBe(2);
    const folders = await historyOf(skill_id!);
    expect(folders["machine-b"]).toMatchObject({ synced_version: 1, folder_hashes: [hashOf(h0)] });
    expect(folders["machine-a"]).toMatchObject({ synced_version: 2, folder_hashes: [hashOf(h0), hashOf(h1)] });
  });

  it("keeps one skill when two machines change after a shared content", async () => {
    const h0 = pack("shared");
    const { skill_id } = await send("an", h0, a);
    await use("an", h0, b);

    expect((await send("an", pack("from a"), a)).skill_id).toBe(skill_id);
    expect((await send("an", pack("from b"), b)).skill_id).toBe(skill_id);

    const folders = await historyOf(skill_id!);
    expect(folders["machine-a"].folder_hashes).toEqual([hashOf(h0), hashOf(pack("from a"))]);
    expect(folders["machine-b"].folder_hashes).toEqual([hashOf(h0), hashOf(pack("from b"))]);
  });

  it("keeps two skills with one name when the machines share no content", async () => {
    const one = await send("an", pack("from a"), a);
    const two = await send("an", pack("from b"), b);

    expect(two.skill_id).not.toBe(one.skill_id);
    expect((await copiesOf("an", "an")).items.map((i) => i.name)).toEqual(["deploy", "deploy"]);
  });

  it("starts a new line for a new name and marks the old folder as not present", async () => {
    const before = await send("an", pack("text"), a);
    const renamed = folder("deploy-prod", "machine-a");
    const after = await send("an", pack("text", {}, "deploy-prod"), renamed);
    h.core.replaceLocalSkillInventory({
      user_id: "an", machine_id: "machine-a",
      items: [{ harness: "cursor", source: "user", name: "deploy-prod", root_kind: "cursor_user", relative_path: "deploy-prod/SKILL.md", content_hash: "a".repeat(64) }],
    });

    expect(after.skill_id).not.toBe(before.skill_id);
    const items = (await copiesOf("an", "an")).items;
    const presence = Object.fromEntries(items.map((i) => [i.name, i.folders[0].present]));
    expect(presence).toEqual({ deploy: false, "deploy-prod": true });
  });

  it("does not join the skills of two users who have the same content", async () => {
    const one = await send("an", pack(), a);
    const two = await send("binh", pack(), b);

    expect(two.skill_id).not.toBe(one.skill_id);
  });
});

const stopCopy = async (skill_id: string) => {
  expect((await call("stop", { user_key: "lead-1", team_id: T1, skill_id })).code).toBe(0);
};
const allowCopy = async (skill_id: string) => {
  expect((await call("allow", { user_key: "lead-1", team_id: T1, skill_id })).code).toBe(0);
};
const stopRows = () => count("SELECT COUNT(*) AS n FROM skill_sync_stops");

// The list shows synced copies. A folder can still name a copy that has no content any more.
describe("the version time of a folder, in the list", () => {
  const b = folder("deploy", "machine-b");

  async function folders(owner = "an") {
    const all = (await copiesOf(owner, owner)).items.flatMap((i) => i.folders as Array<Record<string, any>>);
    return Object.fromEntries(all.map((f) => [`${f.machine_id}/${f.relative_path}`, [f.synced_version, f.synced_at_ms]]));
  }

  it("is the time of the synced version and not of the head, and null for a folder that was never synced", async () => {
    const h0 = pack("v1");
    const { skill_id } = await send("an", h0);
    await send("an", pack("v2"));
    expect(await use("an", h0, b)).toBe("have");
    await call("send", { user_key: "an", team_id: T1, ...folder("other"), reason: "too_large" });
    h.db.prepare("UPDATE skills SET created_at_ms = version * 1000 WHERE skill_id = ?").run(skill_id!);

    expect(await folders()).toEqual({
      "machine-a/deploy/SKILL.md": [2, 2000],
      "machine-b/deploy/SKILL.md": [1, 1000],
      "machine-a/other/SKILL.md": [null, null],
    });

    // Two versions with one content: the folder names the highest one.
    h.db.prepare("UPDATE skills SET folder_hash = ? WHERE skill_id = ? AND version = 2").run(hashOf(h0), skill_id!);
    expect((await folders())["machine-b/deploy/SKILL.md"]).toEqual([2, 2000]);
  });

  it("reads the versions of all folders in one batch", async () => {
    for (const name of ["deploy", "review"]) {
      const files = pack("Do it.", {}, name);
      await send("an", files, folder(name));
      expect(await use("an", files, folder(name, "machine-b"))).toBe("have");
    }
    const batch = vi.spyOn(SqliteSkillStore.prototype, "findSyncedVersionsByHashes");
    const single = vi.spyOn(SqliteSkillStore.prototype, "findSyncedVersions");

    const listed = await folders();

    expect(Object.values(listed).map(([version]) => version)).toEqual([1, 1, 1, 1]);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(await folders("binh")).toEqual({});
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("finds the versions of more folders than SQLite takes parameters", async () => {
    await send("an", pack());
    const count = 33_000;
    h.db.exec("CREATE TEMP TABLE template AS SELECT * FROM skills LIMIT 1");
    const change = h.db.prepare("UPDATE template SET row_id = ?, skill_id = ?, folder_hash = ?, created_at_ms = ?");
    const insert = h.db.prepare("INSERT INTO skills SELECT * FROM template");
    h.db.exec("BEGIN");
    for (let i = 0; i < count; i++) {
      change.run(`row-${i}`, `bulk-${i}`, `hash-${i}`, i);
      insert.run();
    }
    h.db.exec("COMMIT");

    const found = (h.store as SqliteSkillStore).findSyncedVersionsByHashes({
      team_id: T1, folder_hashes: Array.from({ length: count }, (_, i) => `hash-${i}`),
    });

    expect(found).toHaveLength(count);
    expect(found.at(-1)).toEqual({ skill_id: `bulk-${count - 1}`, version: 1, folder_hash: `hash-${count - 1}`, created_at_ms: count - 1 });
  }, 60_000);
});

describe("a folder of a removed copy, in the list", () => {
  const report = (machine: string) =>
    call("send", { user_key: "an", team_id: T1, ...folder("deploy", machine), reason: "secret_found", reason_path: "scripts/run.sh" });
  const entries = async () => (await copiesOf("an", "an")).items.map((i) => [
    i.skill_id,
    i.name,
    i.version,
    i.stopped === null ? null : i.stopped.by,
    (i.folders as Array<Record<string, any>>).map((f) => [f.machine_id, f.reason?.code ?? null]),
  ]);

  it("is under the stopped copy while the stop record is there", async () => {
    const skill_id = (await send("an", pack())).skill_id!;

    await stopCopy(skill_id);

    expect(await entries()).toEqual([[skill_id, null, null, "lead-1", [["machine-a", null]]]]);
  });

  it.each<[string, (skillId: string) => Promise<unknown>]>([
    ["the skill delete route removed the copy", (skill_id) => h.core.delete({ skill_id, team_id: T1 })],
    ["an admin stopped and then allowed the copy", async (skill_id) => { await stopCopy(skill_id); await allowCopy(skill_id); }],
  ])("is listed with no copy, waiting, after %s", async (_case, remove) => {
    const files = pack();
    const skill_id = (await send("an", files)).skill_id!;

    await remove(skill_id);

    expect(await entries()).toEqual([[null, null, null, null, [["machine-a", null]]]]);

    const next = (await send("an", files)).skill_id!;

    expect(await entries()).toEqual([[next, "deploy", 1, null, [["machine-a", null]]]]);
  });

  it("is listed with no copy, waiting, after the Core skill that it was linked to was deleted", async () => {
    const files = pack("Core text.", { "scripts/run.sh": "echo run" }, "served");
    const core = await h.core.create({
      user_id: "lead-1", team_id: T1, agent_id: "agent-1", name: "served", content: files[0]!.content,
      resources: [{ path: "scripts/run.sh", content: "echo run", encoding: "utf-8" }],
    });
    await send("an", files, folder("deploy", "machine-a"));
    expect(await entries()).toEqual([]);

    await h.core.delete({ skill_id: core.skill_id, team_id: T1 });

    expect(await entries()).toEqual([[null, null, null, null, [["machine-a", null]]]]);
  });

  it("is listed with no copy and with the reason why it cannot be sent", async () => {
    const skill_id = (await send("an", pack())).skill_id!;
    await stopCopy(skill_id);
    await allowCopy(skill_id);

    expect((await report("machine-a")).code).toBe(0);

    expect(await entries()).toEqual([[null, null, null, null, [["machine-a", "secret_found"]]]]);
  });
});

/** A second live copy of an that holds `files`. Sends link one content to one copy, so the sync writer makes it. */
async function secondCopy(files: TeamCatalogSourceFile[], at: Folder): Promise<string> {
  const skill_id = (await send("an", pack("Its own text first."), at)).skill_id!;
  const head = await h.core.get({ skill_id, team_id: T1 });
  await h.core.changes.submit({
    kind: "update", skill_id, head, actor: { user_id: "an", team_id: T1, agent_id: "" },
    mutation: {
      content: files[0]!.content, name: head.name, description: head.description,
      resourcesToWrite: files.slice(1).map((f) => ({ path: f.path, content: f.content, encoding: "utf-8" as const })),
    },
    source: "machine_sync", folder_hash: hashOf(files),
  });
  return skill_id;
}

describe("the stop of a copy at another place", () => {
  const b = folder("deploy", "machine-b");
  const older = pack("First.");
  const files = pack("Second.");

  async function stopped() {
    const skill_id = (await send("an", older)).skill_id!;
    await send("an", files);
    await stopCopy(skill_id);
    return skill_id;
  }

  it.each<[string, TeamCatalogSourceFile[], Folder]>([
    ["the deleted folder with changed content", pack("Third."), folder()],
    ["the same content on another machine", files, b],
    ["the same content in a moved folder", files, folder("moved/deploy")],
    ["the same files under another folder name", files, folder("other-name")],
    ["an older content of the copy", older, b],
  ])("stops %s, at the use and at the send", async (_case, content, at) => {
    const skill_id = await stopped();

    expect(await use("an", content, at)).toBe("stopped");
    expect(await send("an", content, at)).toMatchObject({ code: 0, answer: "stopped", skill_id });
    expect(skillRows()).toBe(0);
  });

  it("syncs changed content at a new place as a separate skill", async () => {
    const old = await stopped();

    expect(await use("an", pack("Third."), b)).toBe("need");
    const sent = await send("an", pack("Third."), b);

    expect(sent).toMatchObject({ answer: "have" });
    expect(sent.skill_id).not.toBe(old);
  });

  it("gives a folder that only its content stops no binding", async () => {
    await stopped();

    expect(await use("an", files, b)).toBe("stopped");
    await send("an", files, b);

    expect(count("SELECT COUNT(*) AS n FROM skill_sync_folders WHERE machine_id='machine-b'")).toBe(0);
    expect(await use("an", pack("Third."), b)).toBe("need");
  });

  it("does not stop another user or the same user in another team", async () => {
    await stopped();

    expect(await use("binh", files, b)).toBe("need");
    expect(await send("binh", files, b)).toMatchObject({ answer: "have" });
    expect(await use("an", files, b, T2)).toBe("need");
    expect(await send("an", files, b, { team_id: T2 })).toMatchObject({ answer: "have" });
  });

  it("stops the folder of another live copy with the same content until that content changes", async () => {
    const skill_id = (await send("an", files)).skill_id!;
    const copy = folder("deploy-notes-copy");
    const other = await secondCopy(files, copy);
    await stopCopy(skill_id);
    const versions = versionsOf(other);

    expect(await use("an", files, copy)).toBe("stopped");
    expect(await send("an", files, copy)).toMatchObject({ answer: "stopped" });
    expect(versionsOf(other)).toBe(versions);

    expect(await use("an", pack("Changed on the machine."), copy)).toBe("need");
    expect(await send("an", pack("Changed on the machine."), copy)).toMatchObject({ answer: "have", skill_id: other });
  });

  it("ends at every place with one allow, and the next use answers need", async () => {
    const skill_id = await stopped();

    await allowCopy(skill_id);

    expect(stopRows()).toBe(0);
    for (const at of [folder(), b, folder("other-name")]) expect(await use("an", files, at)).toBe("need");
  });

  it("answers have after the allow when another live copy holds the content", async () => {
    const skill_id = (await send("an", files)).skill_id!;
    const copy = folder("deploy-notes-copy");
    await secondCopy(files, copy);
    await stopCopy(skill_id);

    await allowCopy(skill_id);

    expect(await use("an", files, copy)).toBe("have");
  });

  it("needs an allow for each stopped copy that had the same content", async () => {
    const one = (await send("an", files)).skill_id!;
    const two = await secondCopy(files, folder("deploy-notes-copy"));
    await stopCopy(one);
    await stopCopy(two);

    await allowCopy(one);
    expect(await use("an", files, b)).toBe("stopped");

    await allowCopy(two);
    expect(await use("an", files, b)).toBe("need");
  });

  it("stops the folder of another user that fed the copy of a project", async () => {
    const project = { git_remote: "git@example.com:org/repo.git", repo_path: ".claude/skills/deploy" };
    const skill_id = (await send("an", files, folder(), project)).skill_id!;
    expect((await send("binh", files, b, project)).skill_id).toBe(skill_id);

    await stopCopy(skill_id);

    expect(await use("binh", pack("Binh edits."), b)).toBe("stopped");
    expect(await send("binh", pack("Binh edits."), b, project)).toMatchObject({ answer: "stopped", skill_id });
    expect((await copiesOf("binh", "binh")).items).toMatchObject([
      { skill_id, name: null, stopped: { by: "lead-1" }, folders: [{ machine_id: "machine-b" }] },
    ]);
    // The content rule is for the owner of the copy only.
    expect(await use("binh", files, folder("deploy", "machine-c"))).toBe("need");
  });

  const market = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };
  const pluginRoot = (harness: string, root_kind: string, machine_id: string): Folder =>
    ({ machine_id, harness, root_kind, relative_path: "tools/skills/deploy/SKILL.md" });

  // The stop is for the content, whatever kind of folder sends it.
  it.each<[string, string, Body]>([
    ["claude", "claude_plugin", {}],
    ["claude", "claude_plugin", market],
    ["codex", "codex_third_party", {}],
    ["codex", "codex_third_party", market],
    ["claude", "claude_user", market],
  ])("stops the content in a %s folder under %s, sent with %o", async (harness, root_kind, fields) => {
    const skill_id = await stopped();
    const at = pluginRoot(harness, root_kind, "machine-b");

    expect(await use("an", files, at)).toBe("stopped");
    expect(await send("an", files, at, fields)).toMatchObject({ code: 0, answer: "stopped", skill_id });
    expect(skillRows()).toBe(0);
  });

  it.each([["claude", "claude_plugin"], ["codex", "codex_third_party"]])(
    "shares the content of a %s folder under %s of another user, and the owner stays stopped",
    async (harness, root_kind) => {
      await stopped();
      const theirs = pluginRoot(harness, root_kind, "machine-b");

      expect(await use("binh", files, theirs)).toBe("need");
      const made = await send("binh", files, theirs, market);
      const linked = await send("lead-1", files, pluginRoot(harness, root_kind, "machine-c"), market);

      expect(made).toMatchObject({ answer: "have" });
      expect(linked).toMatchObject({ answer: "have", skill_id: made.skill_id });
      expect(sharedCopies()).toEqual([made.skill_id]);
      // The shared copy holds the content now. The owner's folders still do not feed it.
      const mine = pluginRoot(harness, root_kind, "machine-d");
      expect(await use("an", files, mine)).toBe("stopped");
      expect(await send("an", files, mine, market)).toMatchObject({ answer: "stopped" });
      expect(skillRows()).toBe(1);
    },
  );

  it("stops by content a folder under a user root kind", async () => {
    await stopped();
    const at = { machine_id: "machine-b", harness: "codex", root_kind: "codex_user", relative_path: "deploy/SKILL.md" };

    expect(await use("an", files, at)).toBe("stopped");
    expect(await send("an", files, at)).toMatchObject({ answer: "stopped" });
  });

  const served = pack("Core text.", { "scripts/run.sh": "echo run" }, "served");

  it.each(["Core skill", "team catalog skill", "team catalog plugin"] as const)(
    "links a folder that a %s holds, although its content is a stopped one",
    async (kind) => {
      const skill_id = (await send("an", served, folder("served"))).skill_id!;
      await stopCopy(skill_id);
      if (kind === "Core skill") {
        await h.core.create({
          user_id: "lead-1", team_id: T1, agent_id: "agent-1", name: "served", content: served[0]!.content,
          resources: [{ path: "scripts/run.sh", content: "echo run", encoding: "utf-8" }],
        });
      } else {
        const plugin = kind === "team catalog plugin";
        const manifest = plugin ? [{ path: ".claude-plugin/plugin.json", content: "{}", encoding: "utf-8" as const }] : [];
        const { request } = await h.core.submitTeamCatalogRequest({
          team_id: T1, kind: plugin ? "plugin" : "skill", name: "served", base_version: 0, submitted_by: "lead-1",
          files: [...manifest, ...served.map((f) => ({ ...f, path: (plugin ? "skills/served/" : "") + f.path }))],
        });
        await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "lead-1" });
      }
      const rows = skillRows();
      // The folder has another name; the skill name of the event leads to the server's skill.
      const moved = folder("elsewhere", "machine-b");

      expect(await use("an", served, moved)).toBe("have");
      expect(await send("an", served, moved)).toMatchObject({ code: 0, answer: "have" });
      const inPlugin = { ...pluginRoot("claude", "claude_plugin", "machine-c"), relative_path: "tools/skills/served/SKILL.md" };
      expect(await use("an", served, inPlugin)).toBe("have");
      expect(await send("an", served, inPlugin, market)).toMatchObject({ code: 0, answer: "have" });
      expect(skillRows()).toBe(rows);
      for (const machine of ["machine-b", "machine-c"]) {
        expect(count("SELECT COUNT(*) AS n FROM skill_sync_folders WHERE machine_id=?", machine)).toBe(1);
      }
    },
  );

  it("keeps only ids, the admin, the time and hashes, and nothing after the allow", async () => {
    const skill_id = await stopped();

    const row = h.db.prepare("SELECT * FROM skill_sync_stops").get() as Record<string, unknown>;
    expect(row).toEqual({
      team_id: T1,
      owner_user_id: "an",
      skill_id,
      stopped_by: "lead-1",
      stopped_at_ms: expect.any(Number),
      folder_hashes_json: JSON.stringify([hashOf(older), hashOf(files)].sort()),
    });

    await allowCopy(skill_id);
    expect(stopRows()).toBe(0);
  });
});

/** Every route that writes skill content or versions of a skill that exists. */
const WRITES: Array<[string, Route, (name: string, version: number) => Body]> = [
  ["edit", handleUpdate, (name, v) => ({ expected_version: v, content: skillMd(name, "Edited.") })],
  ["patch", handlePatch, (_name, v) => ({ expected_version: v, old_string: "---\n\n", new_string: "---\n\nPatched.\n" })],
  ["file write", handleFilesWrite, (_name, v) => ({ expected_version: v, files: [{ path: "notes.txt", content: "n", encoding: "utf-8" }] })],
  ["file remove", handleFilesRemove, (_name, v) => ({ expected_version: v, paths: ["scripts/run.sh"] })],
  ["version restore", handleRollback, () => ({ target_version: 1, reason: "an earlier text" })],
  ["template mark", handleMarkTemplate, () => ({ reason: "for all" })],
];

describe("the content of a synced copy on the server", () => {
  it("still changes from the machine", async () => {
    const skill_id = await personalCopy();

    expect(await send("an", pack("Third."))).toMatchObject({ code: 0, skill_id });

    expect(versionsOf(skill_id)).toBe(3);
  });
});

describe("the skill delete route and a synced copy", () => {
  const market = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };
  const remove = async (user: string, skill_id: string, team: Body = { team_id: T1 }) => {
    const res = await handleDelete({ user_key: user, user_id: user, ...team, skill_id }, auth, "r", deps());
    return { code: res.code, error: (res.data as { error_code?: string } | undefined)?.error_code };
  };
  const refused = { code: 40001, error: "SKILL_SYNC_SHARED_COPY" };

  it.each(["an", "lead-1", "binh"])("refuses the shared third-party copy for %s", async (user) => {
    const skill_id = (await send("an", pack(), folder(), market)).skill_id!;

    expect(await remove(user, skill_id)).toEqual(refused);
    expect(await remove(user, skill_id, {})).toEqual(refused);

    expect(versionsOf(skill_id)).toBe(1);
  });

  it("refuses a shared copy that no folder feeds any more", async () => {
    const skill_id = (await send("an", pack(), folder(), market)).skill_id!;
    await send("an", pack("Upstream changed."), folder(), market);

    expect(await remove("lead-1", skill_id)).toEqual(refused);
    expect(versionsOf(skill_id)).toBe(1);
  });

  it("still removes a personal copy for its owner", async () => {
    const skill_id = (await send("an", pack())).skill_id!;

    expect((await remove("an", skill_id)).code).toBe(0);

    expect(versionsOf(skill_id)).toBe(0);
    expect(stopRows()).toBe(0);
  });
});

describe("one file over 5 MB", () => {
  it("is not synced, and the report with the reason is stored and read back", async () => {
    const big = pack("Data.", { "data/sample.csv": "x".repeat(5_000_001) });

    expect((await send("an", big)).code).toBe(41301);
    expect(skillRows()).toBe(0);
    expect((await call("send", { user_key: "an", team_id: T1, ...folder(), reason: "too_large" })).code).toBe(0);

    expect((await copiesOf("an", "an")).items).toMatchObject([
      { skill_id: null, folders: [{ reason: { code: "too_large", path: null } }] },
    ]);
  });
});

type Route = (body: unknown, a: typeof auth, requestId: string, d: SkillRouterDeps) => Promise<{ code: number; message?: string; data?: unknown }>;
type RouteCase = [string, Route, (name: string, version: number) => Body];

const note = { change_source: "extracted", change_reason: "a fix", change_summary: ["a fix"] };

/** Routes that answer with a skill or its text. */
const READS: RouteCase[] = [
  ["get", handleGet, () => ({})],
  ["versions", handleVersions, () => ({})],
  ["version diff", handleVersionsDiff, () => ({ from_version: 1, to_version: 2 })],
  ["file read", handleFilesRead, () => ({ path: "scripts/run.sh" })],
  ["export", handleExport, () => ({})],
];

/** A request with the key of `userKey`. The `user_id` of the body is a claim of the client and proves nothing. */
const ask = (route: Route, userKey: string | undefined, body: Body) =>
  route({ team_id: T1, user_id: "an", ...(userKey === undefined ? {} : { user_key: userKey }), ...body }, auth, "r", deps());

/** A proposal that Core makes itself on a change that the system suggests. */
async function proposeInCore(skill_id: string): Promise<string> {
  const head = await h.core.get({ skill_id, team_id: T1 });
  await h.core.changes.submit({
    kind: "update", skill_id, actor: { user_id: "an", team_id: T1, agent_id: head.owner_agent_id }, head,
    mutation: { content: skillMd(head.name, `Suggested after version ${head.version}.`), name: head.name, description: head.description },
    source: "extracted", reason: "a fix", summary: ["a fix"],
  });
  return (await h.core.listProposals({ team_id: T1, skill_id, status: ["pending"] })).items[0]!.proposal_id;
}

async function personalCopy() {
  const skill_id = (await send("an", pack("First."))).skill_id!;
  await send("an", pack("Second."));
  return skill_id;
}

async function sharedCopy() {
  const market = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };
  const skill_id = (await send("an", pack(), folder(), market)).skill_id!;
  return skill_id;
}

/** Every route that names the skill or a proposal of it, for one caller. */
async function eachRoute(skill_id: string, proposal_id: string, userKey: string | undefined) {
  const head = await h.core.get({ skill_id, team_id: T1 });
  const answers: Array<[string, Awaited<ReturnType<Route>>]> = [];
  for (const [label, route, body] of [...READS, ...WRITES]) {
    answers.push([label, await ask(route, userKey, { skill_id, ...body(head.name, head.version) })]);
  }
  answers.push(["proposal approve", await ask(handleProposalApprove, userKey, { proposal_id })]);
  answers.push(["proposal reject", await ask(handleProposalReject, userKey, { proposal_id })]);
  answers.push(["extracted edit", await ask(handleUpdate, userKey, { skill_id, expected_version: head.version, content: skillMd(head.name, "Extracted."), ...note })]);
  answers.push(["delete", await ask(handleDelete, userKey, { skill_id })]);
  return answers;
}

/** The answers for ids that name nothing, with the ids of the copy written in their place. */
async function unknownAnswers(skill_id: string, proposal_id: string, userKey: string | undefined) {
  const head = await h.core.get({ skill_id, team_id: T1 });
  const answers: Array<[string, Awaited<ReturnType<Route>>]> = [];
  const named = (res: unknown) => JSON.parse(JSON.stringify(res).replaceAll("skl-unknown", skill_id).replaceAll("prp-unknown", proposal_id));
  for (const [label, route, body] of [...READS, ...WRITES]) {
    answers.push([label, named(await ask(route, userKey, { skill_id: "skl-unknown", ...body(head.name, head.version) }))]);
  }
  answers.push(["proposal approve", named(await ask(handleProposalApprove, userKey, { proposal_id: "prp-unknown" }))]);
  answers.push(["proposal reject", named(await ask(handleProposalReject, userKey, { proposal_id: "prp-unknown" }))]);
  answers.push(["extracted edit", named(await ask(handleUpdate, userKey, { skill_id: "skl-unknown", expected_version: head.version, content: skillMd(head.name, "Extracted."), ...note }))]);
  answers.push(["delete", named(await ask(handleDelete, userKey, { skill_id: "skl-unknown" }))]);
  return answers;
}

async function expectUnknown(skill_id: string, userKey: string | undefined) {
  const proposal_id = await proposeInCore(skill_id);
  const versions = versionsOf(skill_id);

  const answers = await eachRoute(skill_id, proposal_id, userKey);

  expect(answers).toEqual(await unknownAnswers(skill_id, proposal_id, userKey));
  expect(answers.filter(([, res]) => res.code === 0)).toEqual([]);
  expect(versionsOf(skill_id)).toBe(versions);
  const { items } = await h.core.listProposals({ team_id: T1, skill_id });
  expect(items.map((p) => p.status)).toEqual(["pending"]);
}

const STRANGERS: Array<[string, string | undefined]> = [
  ["another member", "binh"],
  ["a system admin who is no team admin", "root"],
  ["an admin of another team", "lead-2"],
  ["a key that Core does not accept", "nobody"],
  ["a request with no key", undefined],
];

describe("who a route answers about a personal copy", () => {
  it.each(STRANGERS)("reads as an unknown id for %s, on every route", async (_who, userKey) => {
    await expectUnknown(await personalCopy(), userKey);
  });

  it("reads as an unknown id for its owner after the owner left the team", async () => {
    const skill_id = await personalCopy();
    left.add("an");

    await expectUnknown(skill_id, "an");
  });

  it.each(["an", "lead-1"])("answers %s: reads, the refusal of each change, and the delete", async (userKey) => {
    const skill_id = await personalCopy();
    const proposal_id = await proposeInCore(skill_id);

    const answers = await eachRoute(skill_id, proposal_id, userKey);

    expect(answers.map(([label, res]) => [label, res.code])).toEqual([
      ...READS.map(([label]) => [label, 0]),
      ...WRITES.map(([label]) => [label, 40001]),
      ["proposal approve", userKey === "an" ? 0 : 40001],
      // Only the owner rejects a suggestion for a personal copy, and needs a reason; this request has none.
      ["proposal reject", userKey === "an" ? 40001 : 40301],
      ["extracted edit", 40001],
      ["delete", 0],
    ]);
  });

  it.each(["an", "lead-1"])("leaves the suggestion waiting after a refused rejection, for %s", async (userKey) => {
    const skill_id = await personalCopy();
    const proposal_id = await proposeInCore(skill_id);

    expect((await ask(handleProposalReject, userKey, { proposal_id })).code).not.toBe(0);

    expect((await h.core.listProposals({ team_id: T1, skill_id })).items.map((p) => [p.proposal_id, p.status, p.decided_by])).toEqual([[proposal_id, "pending", ""]]);
    expect(versionsOf(skill_id)).toBe(2);
  });

  it("refuses an extracted change that would apply at once", async () => {
    const skill_id = await personalCopy();
    h.setMode("chat");

    const res = await ask(handleUpdate, "an", { skill_id, expected_version: 2, content: skillMd("deploy", "Suggested."), ...note });

    expect(res).toMatchObject({ code: 40001, message: expect.stringContaining("synced copy") });
    expect(versionsOf(skill_id)).toBe(2);
    expect((await h.core.listProposals({ team_id: T1, skill_id })).total).toBe(0);
  });
});

const CONTENT_WRITES = WRITES.filter(([label]) => ["edit", "patch", "file write", "file remove"].includes(label));

/** The answer of each content write route to a change that the system suggests. */
async function extractedWrites(skill_id: string, userKey: string) {
  const answers: Array<[string, Awaited<ReturnType<Route>>]> = [];
  for (const [label, route, body] of CONTENT_WRITES) {
    const head = await h.core.get({ skill_id, team_id: T1 });
    answers.push([label, await ask(route, userKey, { skill_id, ...body(head.name, head.version), ...note })]);
  }
  return answers;
}

// A route proposal comes from the extractor, which does not read copies, and it would make an open one stale.
describe("a suggested change from a write route", () => {
  it.each<[string, () => Promise<string>, string]>([
    ["a member on a shared copy", sharedCopy, "binh"],
    ["a team admin on a shared copy", sharedCopy, "lead-1"],
    ["the owner on a personal copy", personalCopy, "an"],
  ])("is refused for %s and makes no proposal", async (_who, copy, userKey) => {
    const skill_id = await copy();
    const older = await proposeInCore(skill_id);
    const versions = versionsOf(skill_id);

    const answers = await extractedWrites(skill_id, userKey);

    for (const [label, res] of answers) {
      expect([label, res.code, res.message]).toEqual([label, 40001, expect.stringContaining("synced copy")]);
    }
    const { items } = await h.core.listProposals({ team_id: T1, skill_id });
    expect(items.map((p) => [p.proposal_id, p.status])).toEqual([[older, "pending"]]);
    expect(versionsOf(skill_id)).toBe(versions);
  });

  it("is still a proposal on an ordinary skill", async () => {
    const { skill_id } = await h.core.create({
      user_id: "an", team_id: T1, agent_id: "agent-1", name: "ordinary", content: skillMd("ordinary"),
      resources: [{ path: "scripts/run.sh", content: "echo run", encoding: "utf-8" }],
    });

    for (const [label, res] of await extractedWrites(skill_id, "an")) {
      expect([label, res.code, (res.data as { applied?: boolean }).applied]).toEqual([label, 0, false]);
    }
    expect((await h.core.listProposals({ team_id: T1, skill_id, status: ["pending"] })).total).toBe(1);
    expect(versionsOf(skill_id)).toBe(1);
  });
});

describe("who a route answers about a shared copy", () => {
  it.each(["an", "binh", "lead-1"])("is read by the member %s, who can neither change nor delete it", async (userKey) => {
    const skill_id = await sharedCopy();
    const head = await h.core.get({ skill_id, team_id: T1 });

    for (const [label, route, body] of READS.filter(([l]) => l !== "version diff")) {
      expect([label, (await ask(route, userKey, { skill_id, ...body(head.name, head.version) })).code]).toEqual([label, 0]);
    }
    for (const [label, route, body] of WRITES.filter(([l]) => l !== "version restore")) {
      expect([label, (await ask(route, userKey, { skill_id, ...body(head.name, head.version) })).code]).toEqual([label, 40001]);
    }
    expect(await ask(handleDelete, userKey, { skill_id })).toMatchObject({ code: 40001, data: { error_code: "SKILL_SYNC_SHARED_COPY" } });
    expect(versionsOf(skill_id)).toBe(1);
  });

  it.each(STRANGERS.filter(([, key]) => key !== "binh"))("reads as an unknown id for %s, on every route", async (_who, userKey) => {
    await expectUnknown(await sharedCopy(), userKey);
  });

  // "an" sent the copy first, so its asset names "an" as the owner. No person owns a third-party skill.
  it.each(["an", "binh"])("answers the member %s nothing about its proposals", async (userKey) => {
    const skill_id = await sharedCopy();
    const proposal_id = await proposeInCore(skill_id);
    const by = { user_id: userKey };

    for (const route of [handleProposalApprove, handleProposalReject]) {
      const res = await ask(route, userKey, { ...by, proposal_id });
      const unknown = await ask(route, userKey, { ...by, proposal_id: "prp-unknown" });
      expect(res).toEqual(JSON.parse(JSON.stringify(unknown).replaceAll("prp-unknown", proposal_id)));
      expect(res.code).toBe(40401);
    }
    for (const over of [by, { user_id: undefined }, { ...by, skill_id }]) {
      expect((await ask(handleProposalsList, userKey, over)).data).toEqual({ items: [], total: 0 });
    }
    expect((await h.core.listProposals({ team_id: T1, skill_id })).items.map((p) => p.status)).toEqual(["pending"]);
  });

  it("gives its proposals to a team admin, who can reject one and not apply it", async () => {
    const skill_id = await sharedCopy();
    const proposal_id = await proposeInCore(skill_id);
    const by = { user_id: "lead-1" };

    for (const over of [by, { user_id: undefined }, { ...by, skill_id }]) {
      expect((await ask(handleProposalsList, "lead-1", over)).data).toMatchObject({ items: [{ proposal_id }], total: 1 });
    }
    expect((await ask(handleProposalApprove, "lead-1", { ...by, proposal_id })).code).toBe(40001);
    expect((await ask(handleProposalReject, "lead-1", { ...by, proposal_id })).code).toBe(0);
  });

  it("reads as an unknown id for a member after the member left the team", async () => {
    const skill_id = await sharedCopy();
    left.add("binh");

    await expectUnknown(skill_id, "binh");
  });
});

describe("the proposals of a copy in the list", () => {
  async function proposals() {
    const copy = await personalCopy();
    await proposeInCore(copy);
    const ordinary = (await h.core.create({ user_id: "an", team_id: T1, agent_id: "agent-1", name: "ordinary", content: skillMd("ordinary") })).skill_id;
    await proposeInCore(ordinary);
    return { copy, ordinary };
  }

  async function listed(userKey: string | undefined, over: Body = {}) {
    const res = await ask(handleProposalsList, userKey, over);
    const data = res.data as { items: Array<{ skill_id: string }>; total: number };
    expect([res.code, data.total]).toEqual([0, data.items.length]);
    return data.items.map((p) => p.skill_id).sort();
  }

  it.each(["an", "lead-1"])("holds a proposal that Core made, for %s", async (userKey) => {
    const { copy, ordinary } = await proposals();

    for (const over of [{}, { user_id: undefined }]) expect(await listed(userKey, over)).toEqual([copy, ordinary].sort());
    expect(await listed(userKey, { skill_id: copy })).toEqual([copy]);
  });

  it.each(STRANGERS)("is left out for %s, with and without the skill id and the user id", async (_who, userKey) => {
    const { copy, ordinary } = await proposals();

    // lead-1 claimed in the body: the claim of a team admin alone shows nothing of a copy.
    for (const over of [{ user_id: "lead-1" }, { user_id: undefined }]) {
      expect(await listed(userKey, over)).toEqual([ordinary]);
      expect(await listed(userKey, { ...over, skill_id: copy })).toEqual([]);
    }
  });

  // Only the owner of a personal copy decides, in the Skill Hub: a page shows no decision buttons for such a row.
  it.each([["the owner", "an"], ["a team admin", "lead-1"]])(
    "marks each row of a personal copy and no other row, for %s, with one read of each skill",
    async (_who, userKey) => {
      const { copy, ordinary } = await proposals();
      const [older] = (await h.core.listProposals({ team_id: T1, skill_id: copy })).items;
      expect((await ask(handleProposalReject, "an", { proposal_id: older!.proposal_id, reason: "no" })).code).toBe(0);
      await proposeInCore(copy);
      const market = { marketplace: "official", plugin: "tools", skill_path: "skills/shared" };
      const shared = (await send("an", pack("Shared.", {}, "shared"), folder("shared", "machine-b"), market)).skill_id!;
      await proposeInCore(shared);
      const reads = vi.spyOn(h.core, "syncedCopyTeam");

      const res = await ask(handleProposalsList, userKey, {});

      const items = (res.data as { items: Array<{ skill_id: string; decide_in_skill_hub?: boolean }> }).items;
      const marks = (skillId: string) => items.filter((p) => p.skill_id === skillId).map((p) => ("decide_in_skill_hub" in p ? p.decide_in_skill_hub : "none"));
      expect(marks(copy)).toEqual([true, true]);
      expect(marks(ordinary)).toEqual(["none"]);
      // The proposals of a shared copy are for the team admins only.
      expect(marks(shared)).toEqual(userKey === "lead-1" ? ["none"] : []);
      expect(reads.mock.calls.map(([skillId]) => skillId).sort()).toEqual([copy, ordinary, shared].sort());
    },
  );

  it.each([
    ["the owner", "an", 1],
    ["a team admin", "lead-1", 0],
  ])("keeps the mark of a copy for %s when its asset cannot be read", async (_who, userKey, readRuleReads) => {
    const { copy, ordinary } = await proposals();
    const warn = vi.spyOn(obsLogger, "warn");
    const read = Map.prototype.get.bind(assets);
    let good = readRuleReads;
    vi.spyOn(assets, "get").mockImplementation((id) => {
      if (good-- > 0) return read(id);
      throw new Error("metadata is down");
    });

    const res = await ask(handleProposalsList, userKey, { user_id: userKey });

    expect(res.code).toBe(0);
    const items = (res.data as { items: Array<{ skill_id: string; decide_in_skill_hub?: boolean }> }).items;
    expect(items.map((p) => p.skill_id).sort()).toEqual([copy, ordinary].sort());
    expect(items.filter((p) => "decide_in_skill_hub" in p)).toMatchObject([{ skill_id: copy, decide_in_skill_hub: true }]);
    expect(warn).toHaveBeenCalledWith("skill.privateCopies.failed", { skill_id: copy, error: "metadata is down" });
    warn.mockRestore();
  });

  it("marks a copy with no asset row, whose suggestion a team admin can neither reject nor approve", async () => {
    const skill_id = await personalCopy();
    const proposal_id = await proposeInCore(skill_id);
    assets.delete(skill_id);
    const by = { user_id: "lead-1" };

    expect((await ask(handleProposalsList, "lead-1", by)).data).toMatchObject({ items: [{ proposal_id, decide_in_skill_hub: true }], total: 1 });
    expect((await ask(handleProposalReject, "lead-1", { ...by, proposal_id, reason: "no" })).code).toBe(40301);
    expect((await ask(handleProposalApprove, "lead-1", { ...by, proposal_id })).code).toBe(40001);
    expect((await h.core.listProposals({ team_id: T1, skill_id })).items.map((p) => p.status)).toEqual(["pending"]);
  });

  it("counts and pages only the rows that it answers", async () => {
    const skill = async (name: string) =>
      (await h.core.create({ user_id: "an", team_id: T1, agent_id: "agent-1", name, content: skillMd(name) })).skill_id;
    const first = await skill("first");
    await proposeInCore(first);
    await proposeInCore(await personalCopy());
    const second = await skill("second");
    await proposeInCore(second);

    for (const over of [{ user_id: undefined }, { user_id: "lead-1" }]) {
      const pages = [];
      for (const offset of [0, 1, 2]) {
        const res = await ask(handleProposalsList, undefined, { ...over, pagination: { limit: 1, offset } });
        const data = res.data as { items: Array<{ skill_id: string }>; total: number };
        pages.push([data.total, data.items.map((p) => p.skill_id)]);
      }
      // Newest first; the proposal of the copy between them is neither a row nor a count.
      expect(pages).toEqual([[2, [second]], [2, [first]], [2, []]]);
    }
  });

  it("holds nothing of a copy that its owner deleted", async () => {
    const { copy, ordinary } = await proposals();
    const [proposal] = (await h.core.listProposals({ team_id: T1, skill_id: copy })).items;

    expect((await ask(handleDelete, "an", { skill_id: copy })).code).toBe(0);

    for (const userKey of ["an", "lead-1", "binh", undefined]) {
      for (const over of [{}, { user_id: undefined }]) {
        expect([userKey, await listed(userKey, over)]).toEqual([userKey, [ordinary]]);
        expect([userKey, await listed(userKey, { ...over, skill_id: copy })]).toEqual([userKey, []]);
      }
      const rejected = await ask(handleProposalReject, userKey, { proposal_id: proposal!.proposal_id });
      expect([userKey, rejected.code, rejected.data]).toEqual([userKey, 40401, undefined]);
    }
  });

  it("still holds the proposals of an ordinary skill that was deleted", async () => {
    const { ordinary } = await proposals();

    expect((await ask(handleDelete, "an", { skill_id: ordinary })).code).toBe(0);

    expect(await listed(undefined, { user_id: undefined, skill_id: ordinary })).toEqual([ordinary]);
  });
});

describe("a request with a project view", () => {
  it.each([{ scope_filter: "global_only" }, { project_hash: "0123456789abcdef" }])("reads a copy as an unknown id with no key, %o", async (view) => {
    const skill_id = await personalCopy();

    for (const route of [handleGet, handleVersions, handleFilesRead, handleDelete]) {
      const body = { path: "scripts/run.sh", ...view };
      const named = JSON.stringify(await ask(route, undefined, { skill_id: "skl-unknown", ...body })).replaceAll("skl-unknown", skill_id);
      const res = await ask(route, undefined, { skill_id, ...body });
      expect(res).toEqual(JSON.parse(named));
      expect(res.code).toBe(40401);
    }
    expect(versionsOf(skill_id)).toBe(2);
  });
});

describe("a skill that is no copy", () => {
  it.each([["no key", undefined], ["a member", "binh"], ["a system admin", "root"], ["a key that Core does not accept", "nobody"]])(
    "is answered on every route as before, with %s",
    async (_who, userKey) => {
      const skill_id = (await h.core.create({
        user_id: "an", team_id: T1, agent_id: "agent-1", name: "ordinary", content: skillMd("ordinary", "First."),
        resources: [{ path: "scripts/run.sh", content: "echo run", encoding: "utf-8" }],
      })).skill_id;
      await h.core.update({ user_id: "an", team_id: T1, skill_id, expected_version: 1, content: skillMd("ordinary", "Second.") });
      const approve = await proposeInCore(skill_id);
      expect((await ask(handleProposalApprove, userKey, { proposal_id: approve })).code).toBe(0);
      const reject = await proposeInCore(skill_id);
      expect((await ask(handleProposalReject, userKey, { proposal_id: reject })).code).toBe(0);

      for (const [label, route, body] of [...READS, ...WRITES]) {
        const head = await h.core.get({ skill_id, team_id: T1 });
        expect([label, (await ask(route, userKey, { skill_id, ...body(head.name, head.version) })).code]).toEqual([label, 0]);
      }
      expect((await ask(handleDelete, userKey, { skill_id })).code).toBe(0);
    },
  );
});
