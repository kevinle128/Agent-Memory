/**
 * `sync/merge` on a real Core: the owner of a synced copy writes one new version from the merged files of two
 * machines. Also the folder hash on each item of the versions route.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { obsLogger } from "../core/report/obs-logger.js";
import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { SKILL_COPY_MAX_FILES } from "../core/skill/skill-copy.js";
import { teamCatalogContentHash, type TeamCatalogSourceFile } from "../core/skill/team-catalog.js";
import {
  handleCreate, handleFilesRead, handleGet, handleList, handleSearch, handleUpdate, handleUsageRecord, handleVersions,
  type SkillRouterDeps,
} from "./skill-handlers.js";
import { makeSkillSyncRouteTable } from "./skill-sync-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleUsageRecord>[1];
const T1 = "team-1";
const T2 = "team-2";

/** an and binh are members of team-1, an also of team-2; lead-1 is its admin. */
const MEMBERS: Record<string, Record<string, "member" | "admin">> = {
  an: { [T1]: "member", [T2]: "member" },
  binh: { [T1]: "member" },
  "lead-1": { [T1]: "admin" },
  "root-member": { [T1]: "member" },
  root: {},
};
const SYSTEM_ADMINS = new Set(["root", "root-member"]);

let h: SkillHarness;
interface FakeAsset { asset_id: string; team_id: string; owner_user_id: string; visibility: string; source_type: string }
/** The asset rows, as the gateway hooks make them when a copy is made and drop them when it is removed. */
let assets: Map<string, FakeAsset>;
/** Users whose membership rows say that they left. */
let left: Set<string>;
let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> };

beforeEach(() => {
  assets = new Map();
  left = new Set();
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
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
afterEach(() => {
  vi.restoreAllMocks();
  h.dispose();
});

function deps(): SkillRouterDeps {
  return {
    getSkillCore: () => h.core,
    getMetadataService: async () => ({
      isConfiguredMemorySystemUserKey: () => false,
      verifyAuth: async (userKey: string) => MEMBERS[userKey]
        ? { user_id: userKey, user_type: SYSTEM_ADMINS.has(userKey) ? "system_admin" : "normal", username: userKey, created_at: 0 }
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
      checkAssetPermission: async () => ({ allowed: true }),
      // The create route registers the asset of a new Core skill itself.
      ensureSkillAsset: async () => undefined,
      listAssetsByTeam: async (teamId: string, page: { limit: number; offset: number }, filter: { owner_user_id?: string }) => {
        const all = [...assets.values()].filter((a) => a.team_id === teamId && a.owner_user_id === filter.owner_user_id);
        return { items: all.slice(page.offset, page.offset + page.limit), total: all.length };
      },
    }) as unknown as Awaited<ReturnType<NonNullable<SkillRouterDeps["getMetadataService"]>>>,
    logger,
  } as unknown as SkillRouterDeps;
}

type Body = Record<string, unknown>;
type Folder = { machine_id: string; harness: string; root_kind: string; relative_path: string };

function folder(name = "deploy", machine_id = "machine-a"): Folder {
  return { machine_id, harness: "cursor", root_kind: "cursor_user", relative_path: `${name}/SKILL.md` };
}
const a = folder("deploy", "machine-a");
const b = folder("deploy", "machine-b");

function pack(body = "Deploy it.", extra: Record<string, string> = { "scripts/run.sh": "echo run" }, name = "deploy"): TeamCatalogSourceFile[] {
  return [
    { path: "SKILL.md", content: skillMd(name, body), encoding: "utf-8" },
    ...Object.entries(extra).map(([path, content]) => ({ path, content, encoding: "utf-8" as const })),
  ];
}

const BASE = pack("Base.");
const ON_A = pack("From A.");
const ON_B = pack("From B.");
const MERGED = pack("From A and from B.");

function hashOf(files: TeamCatalogSourceFile[]): string {
  return teamCatalogContentHash(files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content, "utf8"), is_executable: f.is_executable === true })));
}

async function call(path: string, body: Body) {
  return makeSkillSyncRouteTable()[`/v3/skill/sync/${path}`]!(body, auth, "r", deps());
}

function answerOf(res: { code: number; data?: unknown }) {
  const data = (res.data ?? {}) as { error_code?: string; skill_id?: string; version?: number; answer?: string };
  return { code: res.code, error: data.error_code, ...data };
}

async function send(user: string, files: TeamCatalogSourceFile[], at: Folder = a, over: Body = {}) {
  return answerOf(await call("send", { user_key: user, team_id: T1, ...at, folder_hash: hashOf(files), files, ...over }));
}

async function use(user: string, files: TeamCatalogSourceFile[], at: Folder) {
  const res = await handleUsageRecord({
    user_key: user,
    events: [{ ...at, source: "personal", skill_name: "deploy", folder_hash: hashOf(files), team_id: T1 }],
  }, auth, "r", deps());
  return (res.data as { answers: Array<string | null> }).answers[0];
}

/** The merge of the version of machine a (2) and of machine b (3), as the owner pushes it. */
function mergeBody(skill_id: string, files: TeamCatalogSourceFile[] = MERGED, over: Body = {}): Body {
  return {
    user_key: "an", team_id: T1, skill_id, expected_head_version: 3, merged_from: [2, 3], base_version: 1,
    folder_hash: hashOf(files), files, ...over,
  };
}

async function merge(skill_id: string, files: TeamCatalogSourceFile[] = MERGED, over: Body = {}) {
  return answerOf(await call("merge", mergeBody(skill_id, files, over)));
}

/** The whole answer of a merge without its request id. */
async function envelope(body: Body) {
  const { request_id: _requestId, ...rest } = await call("merge", body);
  return rest;
}

function count(sql: string, ...args: string[]): number {
  return (h.db.prepare(sql).get(...args) as { n: number }).n;
}
const versionsOf = (skillId: string) => count("SELECT COUNT(*) AS n FROM skills WHERE skill_id=?", skillId);
const skillRows = () => count("SELECT COUNT(*) AS n FROM skills");
const folderRows = () => h.db.prepare("SELECT * FROM skill_sync_folders ORDER BY machine_id").all();

/** Version 1 on both machines, then version 2 from machine a and version 3 from machine b. */
async function twoLines(): Promise<string> {
  const { skill_id } = await send("an", BASE, a);
  expect(await use("an", BASE, b)).toBe("have");
  await send("an", ON_A, a);
  await send("an", ON_B, b);
  expect(versionsOf(skill_id!)).toBe(3);
  return skill_id!;
}

async function versions(skill_id: string, user = "an") {
  const res = await handleVersions({ team_id: T1, user_id: user, user_key: user, skill_id }, auth, "r", deps());
  return (res.data as { items: Array<Record<string, any>> }).items;
}

/** For each machine: the folder hashes and the synced version, plus the version of the copy. */
async function listed() {
  const res = await call("list", { user_key: "an", team_id: T1, owner_user_id: "an" });
  const [copy] = (res.data as { items: Array<Record<string, any>> }).items;
  const folders = Object.fromEntries((copy!.folders as Array<Record<string, any>>).map((f) => [f.machine_id, f]));
  return { version: copy!.version as number, folders };
}
const syncedVersions = async () => {
  const { folders } = await listed();
  return [folders["machine-a"]!.synced_version, folders["machine-b"]!.synced_version];
};

const refusedOwner = { code: 40301, error: "SKILL_SYNC_OWNER_REQUIRED" };

describe("who may merge", () => {
  it("writes one new version for the owner who is an active member of the team", async () => {
    const skill_id = await twoLines();

    const res = await call("merge", mergeBody(skill_id));

    expect(res.code).toBe(0);
    expect(res.data).toEqual({ skill_id, version: 4 });
    expect(versionsOf(skill_id)).toBe(4);
    expect((await h.core.get({ skill_id, team_id: T1 })).content).toBe(MERGED[0]!.content);
  });

  it.each([
    ["a team admin", "lead-1"],
    ["a system admin with no membership", "root"],
    ["a system admin who is a member", "root-member"],
    ["another member", "binh"],
  ])("refuses %s", async (_who, user) => {
    const skill_id = await twoLines();

    expect(await merge(skill_id, MERGED, { user_key: user })).toMatchObject(refusedOwner);

    expect(versionsOf(skill_id)).toBe(3);
  });

  it("refuses the owner who left the team", async () => {
    const skill_id = await twoLines();
    left.add("an");

    expect(await merge(skill_id)).toMatchObject(refusedOwner);

    expect(versionsOf(skill_id)).toBe(3);
  });

  it.each(["binh", "lead-1", "root", "root-member"])("gives %s one answer for a copy that exists and for one that does not", async (user) => {
    const skill_id = await twoLines();

    const existing = await envelope(mergeBody(skill_id, MERGED, { user_key: user }));
    const missing = await envelope(mergeBody("skl-missing", MERGED, { user_key: user }));

    expect(existing.code).toBe(40301);
    expect(existing.data).toEqual({ error_code: "SKILL_SYNC_OWNER_REQUIRED" });
    expect(missing).toEqual(existing);
  });

  it("answers a member who left like any other caller", async () => {
    const skill_id = await twoLines();
    const other = await envelope(mergeBody(skill_id, MERGED, { user_key: "binh" }));
    left.add("an");

    expect(await envelope(mergeBody(skill_id))).toEqual(other);
  });

  it("refuses a key that Core does not accept", async () => {
    const skill_id = await twoLines();

    expect((await merge(skill_id, MERGED, { user_key: "nobody" })).code).toBe(401);

    expect(versionsOf(skill_id)).toBe(3);
  });

  it("checks the caller before the files", async () => {
    const skill_id = await twoLines();
    const big = pack("Data.", { "data/sample.csv": "x".repeat(5_000_001) });

    expect(await merge(skill_id, big, { user_key: "binh" })).toMatchObject(refusedOwner);
  });

  it("writes nothing for the owner who names another team", async () => {
    const skill_id = await twoLines();

    expect([40301, 40401]).toContain((await merge(skill_id, MERGED, { team_id: T2 })).code);

    expect(skillRows()).toBe(3);
  });
});

describe("what a merge refuses", () => {
  it("answers stopped to the owner of a removed copy, and nothing more to others", async () => {
    const skill_id = await twoLines();
    expect((await call("stop", { user_key: "lead-1", team_id: T1, skill_id })).code).toBe(0);
    expect(assets.get(skill_id)).toBeUndefined();

    expect(await merge(skill_id)).toMatchObject({ code: 40301, error: "SKILL_SYNC_STOPPED" });
    // The files are checked before the copy is read.
    expect((await merge(skill_id, pack("Data.", { "data/sample.csv": "x".repeat(5_000_001) }))).code).toBe(41301);
    for (const user of ["lead-1", "binh"]) {
      expect(await merge(skill_id, MERGED, { user_key: user })).toMatchObject(refusedOwner);
    }

    expect(skillRows()).toBe(0);
  });

  const market = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };

  it("refuses a shared third-party copy", async () => {
    const skill_id = (await send("an", BASE, a, market)).skill_id!;
    expect(assets.get(skill_id)?.owner_user_id).toBe("an");

    expect(await merge(skill_id, MERGED, { expected_head_version: 1 })).toMatchObject({ code: 40001, error: "SKILL_SYNC_SHARED_COPY" });

    expect(versionsOf(skill_id)).toBe(1);
  });

  it("refuses a shared third-party copy that no folder feeds any more", async () => {
    const skill_id = (await send("an", BASE, a, market)).skill_id!;
    expect((await send("an", ON_A, a, market)).skill_id).not.toBe(skill_id);
    expect(assets.get(skill_id)?.owner_user_id).toBe("an");

    expect(await merge(skill_id, MERGED, { expected_head_version: 1 })).toMatchObject({ code: 40001, error: "SKILL_SYNC_SHARED_COPY" });

    expect(versionsOf(skill_id)).toBe(1);
  });

  it("refuses a Core skill of the caller, whatever head the caller expects", async () => {
    const skill = await h.core.create({ user_id: "an", team_id: T1, agent_id: "agent-1", name: "deploy", content: BASE[0]!.content });
    expect(assets.get(skill.skill_id)?.owner_user_id).toBe("an");

    expect(await merge(skill.skill_id, MERGED, { expected_head_version: 9 })).toMatchObject({ code: 40001, error: "SKILL_SYNC_NOT_A_COPY" });

    expect(versionsOf(skill.skill_id)).toBe(1);
  });

  it("finds no copy in a team that has none", async () => {
    const skill_id = await twoLines();

    expect(await merge(skill_id, MERGED, { team_id: T2 })).toMatchObject({ code: 40401, error: "SKILL_SYNC_NOT_FOUND" });

    expect(skillRows()).toBe(3);
  });
});

describe("the expected head and a repeated push", () => {
  it("refuses a head that moved", async () => {
    const skill_id = await twoLines();

    expect(await merge(skill_id, MERGED, { expected_head_version: 2 })).toMatchObject({ code: 40901, error: "SKILL_SYNC_HEAD_MOVED" });

    expect(versionsOf(skill_id)).toBe(3);
  });

  it("reports a moved head before it looks at the hash of the files", async () => {
    const skill_id = await twoLines();

    const res = await merge(skill_id, MERGED, { expected_head_version: 2, folder_hash: "0".repeat(64) });

    expect(res).toMatchObject({ code: 40901, error: "SKILL_SYNC_HEAD_MOVED" });
  });

  /** A client that lost the answer: the push arrived when a version above the expected head has its hash. */
  const arrived = async (skill_id: string) =>
    (await versions(skill_id)).some((v) => v.version > 3 && v.folder_hash === hashOf(MERGED));

  it("answers head moved to the same push again, and the versions show that it arrived", async () => {
    const skill_id = await twoLines();
    expect((await merge(skill_id)).code).toBe(0);

    expect(await merge(skill_id)).toMatchObject({ code: 40901, error: "SKILL_SYNC_HEAD_MOVED" });

    expect(versionsOf(skill_id)).toBe(4);
    expect(await arrived(skill_id)).toBe(true);
  });

  it("still shows that a push arrived when a send landed on top of it", async () => {
    const skill_id = await twoLines();
    expect((await merge(skill_id)).code).toBe(0);
    await send("an", pack("Later from A."), a);

    expect(await merge(skill_id)).toMatchObject({ code: 40901, error: "SKILL_SYNC_HEAD_MOVED" });

    expect(versionsOf(skill_id)).toBe(5);
    expect(await arrived(skill_id)).toBe(true);
  });

  it("writes nothing when the merged files are those of the head", async () => {
    const skill_id = await twoLines();

    expect(await merge(skill_id, ON_B)).toMatchObject({ code: 0, skill_id, version: 3 });

    expect(versionsOf(skill_id)).toBe(3);
  });
});

describe("the guards on the sent files", () => {
  const block = "x".repeat(4_500_000);
  const many = Object.fromEntries(Array.from({ length: SKILL_COPY_MAX_FILES }, (_, i) => [`f/${i}.txt`, "x"]));

  it.each<[string, TeamCatalogSourceFile[], Body, number, string | undefined]>([
    ["a hash that does not match the files", MERGED, { folder_hash: "0".repeat(64) }, 40001, "SKILL_SYNC_HASH_MISMATCH"],
    ["a file with a secret name", pack("Merged.", { ".env": "A=1" }), {}, 40001, "SKILL_SYNC_SECRET_FILE"],
    ["one file over the file limit", pack("Merged.", { "data/sample.csv": "x".repeat(5_000_001) }), {}, 41301, undefined],
    ["files over the total limit", pack("Merged.", Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`data/${i}.txt`, block]))), {}, 41301, undefined],
    ["more than the file count limit", pack("Merged.", many), {}, 40001, undefined],
    ["an unknown body key", MERGED, { force: true }, 40001, undefined],
    ["one merged version", MERGED, { merged_from: [2] }, 40001, undefined],
    ["an expected head of zero", MERGED, { expected_head_version: 0 }, 40001, undefined],
    ["a base version of zero", MERGED, { base_version: 0 }, 40001, undefined],
  ])("refuses %s", async (_label, files, over, code, errorCode) => {
    const skill_id = await twoLines();

    const res = await merge(skill_id, files, over);

    expect(res.code).toBe(code);
    expect(res.error).toBe(errorCode);
    expect(versionsOf(skill_id)).toBe(3);
  });

  it("answers a bad path as a send does", async () => {
    const skill_id = await twoLines();
    const bad = pack("Merged.", { "../escape.txt": "x" });

    const sent = await send("an", bad);
    const merged = await merge(skill_id, bad);

    expect(sent.code).toBe(40001);
    expect([merged.code, merged.error]).toEqual([sent.code, sent.error]);
    expect(versionsOf(skill_id)).toBe(3);
  });

  it("reads an uppercase folder hash and stores it in lowercase", async () => {
    const skill_id = await twoLines();

    expect((await merge(skill_id, MERGED, { folder_hash: hashOf(MERGED).toUpperCase() })).code).toBe(0);

    expect((await versions(skill_id))[0]!.folder_hash).toBe(hashOf(MERGED));
  });

  it("writes nothing for the hash of the head in uppercase", async () => {
    const skill_id = await twoLines();

    expect(await merge(skill_id, ON_B, { folder_hash: hashOf(ON_B).toUpperCase() })).toMatchObject({ code: 0, version: 3 });

    expect(versionsOf(skill_id)).toBe(3);
  });

  it("logs no file content, path or skill name", async () => {
    const name = "zq9-unique-skill";
    const path = "vault-q7x9/notes.md";
    const text = "marker-content-4tq";
    const files = (body: string, extra: Record<string, string> = {}) => pack(`${text} ${body}`, { [path]: `${text} ${body}`, ...extra }, name);
    const at = folder(name);
    const { skill_id } = await send("an", files("one"), at);
    await send("an", files("two"), at);
    const shared = (await send("binh", files("shared"), at, { marketplace: "m", plugin: "p", skill_path: "s" })).skill_id!;
    const core = await h.core.create({ user_id: "an", team_id: T1, agent_id: "agent-1", name, content: skillMd(name, text) });
    const removed = (await send("an", files("gone"), at, { team_id: T2 })).skill_id!;
    await h.core.stopSkillSync({ team_id: T2, skill_id: removed, admin_user_id: "lead-2" }, {
      ownerOf: async () => "an", listOf: async () => [],
    });
    const spies = Object.entries(obsLogger).filter(([, value]) => typeof value === "function")
      .map(([method]) => vi.spyOn(obsLogger, method as "info"));
    for (const fn of Object.values(logger)) fn.mockClear();

    const good = { expected_head_version: 2, merged_from: [1, 2] };
    const answers = [
      await merge(skill_id!, files("merged"), good),
      await merge(skill_id!, files("merged"), good),
      await merge(skill_id!, files("merged"), { ...good, expected_head_version: 3, folder_hash: "0".repeat(64) }),
      await merge(skill_id!, files("merged", { ".env": text }), { ...good, expected_head_version: 3 }),
      await merge(skill_id!, files("big", { [`${path}.big`]: "x".repeat(5_000_001) }), good),
      await merge(skill_id!, files("huge", Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${path}.${i}`, "x".repeat(4_500_000)]))), good),
      await merge(skill_id!, files("bad", { [`../${path}`]: "x" }), good),
      await merge(skill_id!, files("merged"), { ...good, merged_from: [1] }),
      await merge(skill_id!, files("merged"), { ...good, user_key: "binh" }),
      await merge(shared, files("merged"), { user_key: "binh", expected_head_version: 1 }),
      await merge(core.skill_id, files("merged"), { expected_head_version: 1 }),
      await merge(skill_id!, files("merged"), { ...good, team_id: T2 }),
      await merge(removed, files("merged"), { ...good, team_id: T2 }),
    ];

    expect(answers.map((r) => r.error ?? r.code)).toEqual([
      0, "SKILL_SYNC_HEAD_MOVED", "SKILL_SYNC_HASH_MISMATCH", "SKILL_SYNC_SECRET_FILE", 41301, 41301, 40001, 40001,
      "SKILL_SYNC_OWNER_REQUIRED", "SKILL_SYNC_SHARED_COPY", "SKILL_SYNC_NOT_A_COPY", "SKILL_SYNC_NOT_FOUND", "SKILL_SYNC_STOPPED",
    ]);
    const lines = [...spies, ...Object.values(logger)]
      .flatMap((spy) => spy.mock.calls)
      .flat()
      .map((arg: unknown) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : JSON.stringify(arg)))
      .join("\n");
    expect(lines).toContain("skill.handleSkillSyncMerge.done");
    for (const secret of [name, "vault-q7x9", text]) expect(lines).not.toContain(secret);
  });
});

describe("two writers on one copy", () => {
  it("accepts one of two merges on the same head", async () => {
    const skill_id = await twoLines();

    const answers = await Promise.all([merge(skill_id), merge(skill_id, pack("Another merge."))]);

    expect(answers.map((r) => r.code).sort()).toEqual([0, 40901]);
    expect(versionsOf(skill_id)).toBe(4);
  });

  const later = pack("Later from A.");
  const hashes = async (skill_id: string) => (await versions(skill_id)).map((v) => v.folder_hash);

  it("answers head moved to a merge when a send that runs with it writes first", async () => {
    const skill_id = await twoLines();

    const sending = send("an", later, a);
    // The send is in the write queue when the merge starts.
    await new Promise((resolve) => setImmediate(resolve));
    const [sent, merged] = await Promise.all([sending, merge(skill_id)]);

    expect(sent).toMatchObject({ code: 0, skill_id });
    expect(merged).toMatchObject({ code: 40901, error: "SKILL_SYNC_HEAD_MOVED" });
    expect(await hashes(skill_id)).toEqual([later, ON_B, ON_A, BASE].map(hashOf));
  });

  it("puts a send on top of a merge that writes first", async () => {
    const skill_id = await twoLines();

    const merging = merge(skill_id);
    // The merge is in the write queue when the send starts.
    await new Promise((resolve) => setImmediate(resolve));
    const [merged, sent] = await Promise.all([merging, send("an", later, a)]);

    expect(merged).toMatchObject({ code: 0, version: 4 });
    expect(sent).toMatchObject({ code: 0, skill_id });
    expect(await hashes(skill_id)).toEqual([later, MERGED, ON_B, ON_A, BASE].map(hashOf));
  });

  it("answers head moved when another version lands between the check of the head and the write", async () => {
    const skill_id = await twoLines();
    const append = h.store.appendVersion.bind(h.store);
    // Another process writes after every read of this one, so only the check inside the store transaction can see it.
    vi.spyOn(h.store, "appendVersion").mockImplementationOnce(async (input) => {
      await append({ ...input, content: skillMd("deploy", "Other writer."), content_hash: "other", folder_hash: undefined });
      return append(input);
    });

    expect(await merge(skill_id)).toMatchObject({ code: 40901, error: "SKILL_SYNC_HEAD_MOVED" });

    expect(versionsOf(skill_id)).toBe(4);
    expect((await h.core.get({ skill_id, team_id: T1 })).content).toBe(skillMd("deploy", "Other writer."));
  });
});

describe("the machines after a merge", () => {
  it("keeps every folder binding, and each machine stays at its own version", async () => {
    const skill_id = await twoLines();
    const rows = folderRows();
    expect(await syncedVersions()).toEqual([2, 3]);

    expect((await merge(skill_id)).version).toBe(4);

    expect(folderRows()).toEqual(rows);
    expect(await syncedVersions()).toEqual([2, 3]);
    expect((await listed()).version).toBe(4);
  });

  it("makes no version when a machine sends or uses its old content again", async () => {
    const skill_id = await twoLines();
    await merge(skill_id);

    expect(await send("an", ON_A, a)).toMatchObject({ code: 0, answer: "have", skill_id });
    expect(await use("an", ON_A, a)).toBe("have");

    expect(versionsOf(skill_id)).toBe(4);
    expect((await listed()).version).toBe(4);
    expect(await syncedVersions()).toEqual([2, 3]);
  });

  it("keeps the earlier versions readable", async () => {
    const skill_id = await twoLines();
    await merge(skill_id);

    expect((await versions(skill_id)).map((v) => v.version)).toEqual([4, 3, 2, 1]);
    const who = { team_id: T1, user_id: "an", user_key: "an", skill_id };
    for (const [version, files] of [[2, ON_A], [3, ON_B]] as const) {
      expect(await handleFilesRead({ ...who, version, path: "scripts/run.sh" }, auth, "r", deps()))
        .toMatchObject({ code: 0, data: { content: "echo run" } });
      expect(await handleGet({ ...who, version, include_content: true }, auth, "r", deps()))
        .toMatchObject({ code: 0, data: { content: files[0]!.content } });
    }
  });

  it("shows the new head for the machine whose version the merge took", async () => {
    const skill_id = await twoLines();

    expect(await merge(skill_id, ON_A)).toMatchObject({ code: 0, version: 4 });

    expect((await versions(skill_id))[0]!.folder_hash).toBe(hashOf(ON_A));
    expect(await syncedVersions()).toEqual([4, 3]);
  });
});

describe("the change record", () => {
  it.each<[number | null, string]>([[1, "Merged v2 and v3 (base v1)"], [null, "Merged v2 and v3"]])(
    "names the merged versions, with base version %s",
    async (base_version, summary) => {
      const skill_id = await twoLines();

      await merge(skill_id, MERGED, { base_version });

      const head = await h.core.get({ skill_id, team_id: T1 });
      expect(head.change_source).toBe("machine_sync");
      expect(head.change_summary).toEqual([summary]);
    },
  );

  it("records the version numbers as the caller sends them", async () => {
    const skill_id = await twoLines();

    expect((await merge(skill_id, MERGED, { merged_from: [9, 7], base_version: 8 })).code).toBe(0);

    expect((await h.core.get({ skill_id, team_id: T1 })).change_summary).toEqual(["Merged v9 and v7 (base v8)"]);
  });

  it("keeps the summary of a version that a machine sent", async () => {
    const skill_id = await twoLines();

    expect((await h.core.get({ skill_id, team_id: T1 })).change_summary).toEqual(["Synced from the machine"]);
  });
});

describe("the folder hash of a version", () => {
  it("is on each version of a synced copy", async () => {
    const skill_id = await twoLines();

    expect((await versions(skill_id)).map((v) => v.folder_hash)).toEqual([ON_B, ON_A, BASE].map(hashOf));
  });

  it("is null on each version of a Core skill", async () => {
    const skill = await h.core.create({ user_id: "an", team_id: T1, agent_id: "agent-1", name: "ordinary", content: skillMd("ordinary", "One.") });
    await h.core.update({ user_id: "an", team_id: T1, skill_id: skill.skill_id, expected_version: 1, content: skillMd("ordinary", "Two.") });

    expect((await versions(skill.skill_id)).map((v) => v.folder_hash)).toEqual([null, null]);
  });

  it("is in no other answer", async () => {
    const skill_id = await twoLines();
    const who = { team_id: T1, user_id: "an", user_key: "an" };
    const scope = { team_id: T1, user_id: "an", agent_id: "agent-1" };
    const created = await handleCreate({ ...scope, name: "ordinary", content: skillMd("ordinary", "One.") }, auth, "r", deps());
    const ordinary = (created.data as { skill_id: string }).skill_id;
    const answers = [
      created,
      await handleUpdate({ ...scope, skill_id: ordinary, expected_version: 1, content: skillMd("ordinary", "Two.") }, auth, "r", deps()),
      await handleGet({ ...who, skill_id }, auth, "r", deps()),
      await handleList({ team_id: T1, user_id: "an" }, auth, "r", deps()),
      await handleSearch({ team_id: T1, user_id: "an", query: "ordinary" }, auth, "r", deps()),
    ];

    expect(answers.map((r) => r.code)).toEqual([0, 0, 0, 0, 0]);
    expect(JSON.stringify(answers)).not.toContain("folder_hash");
  });
});
