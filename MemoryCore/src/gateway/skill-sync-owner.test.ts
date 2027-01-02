import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { teamCatalogContentHash, type TeamCatalogSourceFile } from "../core/skill/team-catalog.js";
import type { SkillVersioning } from "../core/skill/skill-versioning.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import {
  handleProposalApprove, handleProposalReject, handleRollback, type SkillRouterDeps,
} from "./skill-handlers.js";
import { makeSkillSyncRouteTable } from "./skill-sync-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleRollback>[1];
const T1 = "team-1";
const MEMBERS: Record<string, Record<string, "member" | "admin">> = {
  an: { [T1]: "member" },
  binh: { [T1]: "member" },
  "lead-1": { [T1]: "admin" },
};

let h: SkillHarness;
interface FakeAsset { asset_id: string; team_id: string; owner_user_id: string; visibility: string; source_type: string }
let assets: Map<string, FakeAsset>;
let left: Set<string>;
let clock: number;
let overLimit: boolean;

beforeEach(() => {
  assets = new Map();
  left = new Set();
  clock = Date.now();
  overLimit = false;
  h = createSkillHarness({
    onSkillCreated: async ({ skill_id, team_id, user_id, asset_visibility }) => {
      assets.set(skill_id, {
        asset_id: skill_id, team_id: team_id!, owner_user_id: user_id!,
        visibility: asset_visibility ?? "private", source_type: "machine_sync",
      });
    },
    coreOptions: { onSkillArchived: ({ skill_id }) => { assets.delete(skill_id); }, now: () => clock, versionTtlSeconds: 3600 },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  h.dispose();
});

function deps(): SkillRouterDeps {
  return {
    getSkillCore: () => h.core,
    quotaManager: { checkMemoryQuota: async () => ({ allowed: !overLimit, current: 1, limit: 1 }) },
    getMetadataService: async () => ({
      isConfiguredMemorySystemUserKey: () => false,
      verifyAuth: async (userKey: string) => MEMBERS[userKey]
        ? { user_id: userKey, user_type: "normal", username: userKey, created_at: 0 }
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
      listAssetsByTeam: async (teamId: string, page: { limit: number; offset: number }, filter: { owner_user_id?: string }) => {
        const all = [...assets.values()].filter((a) => a.team_id === teamId && a.owner_user_id === filter.owner_user_id);
        return { items: all.slice(page.offset, page.offset + page.limit), total: all.length };
      },
    }) as unknown as Awaited<ReturnType<NonNullable<SkillRouterDeps["getMetadataService"]>>>,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as SkillRouterDeps;
}

type Body = Record<string, unknown>;
type Answer = { code: number; message?: string; data?: Record<string, any> };

const FOLDER = { machine_id: "machine-a", harness: "cursor", root_kind: "cursor_user", relative_path: "deploy/SKILL.md" };
const RUN = { path: "scripts/run.sh", content: "echo run", encoding: "utf-8" as const };

function pack(body: string, extra: TeamCatalogSourceFile[] = [RUN], executable = false): TeamCatalogSourceFile[] {
  return [{ path: "SKILL.md", content: skillMd("deploy", body), encoding: "utf-8", is_executable: executable }, ...extra];
}

function hashOf(files: TeamCatalogSourceFile[]): string {
  return teamCatalogContentHash(files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content, "utf8"), is_executable: f.is_executable === true })));
}

const route = async (path: string, body: Body) =>
  (await makeSkillSyncRouteTable()[`/v3/skill/sync/${path}`]!(body, auth, "r", deps())) as Answer;

async function send(files: TeamCatalogSourceFile[], over: Body = {}): Promise<string> {
  const res = await route("send", { user_key: "an", team_id: T1, ...FOLDER, folder_hash: hashOf(files), files, ...over });
  expect(res).toMatchObject({ code: 0 });
  return res.data!.skill_id as string;
}

async function copy(executable = false): Promise<string> {
  const skill_id = await send(pack("First.", [RUN], executable));
  await send(pack("Second.", [RUN], executable));
  return skill_id;
}

async function suggest(skill_id: string, base_version: number, body = "Suggested."): Promise<string> {
  const proposal = await h.core.suggestForSyncedCopy({
    skill_id, team_id: T1, base_version, content: skillMd("deploy", body), reason: "a fix", kind: "fix",
  });
  return proposal.proposal_id;
}

const approve = async (proposal_id: string, userKey = "an", over: Body = {}) =>
  (await handleProposalApprove({ team_id: T1, user_id: userKey, user_key: userKey, proposal_id, ...over }, auth, "r", deps())) as Answer;

const reject = async (proposal_id: string) =>
  (await handleProposalReject({ team_id: T1, user_id: "an", user_key: "an", proposal_id, reason: "no" }, auth, "r", deps())) as Answer;

const undo = async (skill_id: string, target_version: number, expected_version: number | undefined, userKey = "an", over: Body = {}) =>
  (await handleRollback(
    { team_id: T1, user_id: userKey, user_key: userKey, skill_id, target_version, expected_version, reason: "back", ...over },
    auth, "r", deps(),
  )) as Answer;

async function stepsOf(skill_id: string, reader = "an"): Promise<unknown> {
  const res = await route("list", { user_key: reader, team_id: T1, owner_user_id: "an" });
  return res.data!.items.find((item: { skill_id: string }) => item.skill_id === skill_id).steps;
}

const head = (skill_id: string) => h.core.get({ skill_id, team_id: T1 });
const versions = async (skill_id: string) => (await head(skill_id)).version;
const proposalOf = async (proposal_id: string) => (await h.core.getProposal(proposal_id))!;
const dropVersion = (skill_id: string, version: number) => h.db.prepare("DELETE FROM skills WHERE skill_id=? AND version=?").run(skill_id, version);
const dropFile = (skill_id: string, version: number) => h.resources.removeResource(skill_id, version, "scripts/run.sh");
const runFile = async (skill_id: string, version: number) =>
  (await h.core.readFile({ skill_id, team_id: T1, version, path: "scripts/run.sh" })).content;

function failLastCopy() {
  const real = StorageAdapter.prototype.copyTree;
  return vi.spyOn(StorageAdapter.prototype, "copyTree").mockImplementation(function (this: StorageAdapter, src, dst, opts) {
    return src.includes(".stage-") ? Promise.reject(new Error("the disk is full")) : real.call(this, src, dst, opts);
  });
}

function failNote(times = Number.POSITIVE_INFINITY) {
  const real = h.store.transitionProposal.bind(h.store);
  let left_ = times;
  return vi.spyOn(h.store, "transitionProposal").mockImplementation(async (id, from, update) => {
    if (update.result_version > 0 && left_-- > 0) throw new Error("the database is busy");
    return real(id, from, update);
  });
}

function skipScript() {
  const real = StorageAdapter.prototype.copyTree;
  return vi.spyOn(StorageAdapter.prototype, "copyTree").mockImplementation(async function (this: StorageAdapter, src, dst, opts) {
    await real.call(this, src, dst, opts);
    if (!dst.includes(".stage-")) await this.unlink(`${dst}/files/scripts/run.sh`);
  });
}

function addNewerVersions(skill_id: string, count: number): void {
  const row = h.db.prepare("SELECT * FROM skills WHERE skill_id=? AND is_head=1").get(skill_id) as Record<string, unknown>;
  const columns = Object.keys(row);
  const insert = h.db.prepare(`INSERT INTO skills (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
  h.db.exec("BEGIN");
  h.db.prepare("UPDATE skills SET is_head=0 WHERE skill_id=?").run(skill_id);
  const first = Number(row.version) + 1;
  for (let version = first; version < first + count; version++) {
    const next: Record<string, unknown> = {
      ...row, version, is_head: version === first + count - 1 ? 1 : 0,
      proposal_id: "", base_version: version - 1, change_source: "machine_sync",
    };
    next.row_id = `newer-${version}`;
    insert.run(...columns.map((column) => next[column] as never));
  }
  h.db.exec("COMMIT");
}

const NEW_HASH = hashOf(pack("Suggested."));

describe("the owner approves on the server", () => {
  it.each([["without", false], ["with", true]])("writes the version that a machine computes, %s the exec bit of SKILL.md", async (_n, bit) => {
    const skill_id = await copy(bit);
    const proposal_id = await suggest(skill_id, 2);

    const res = await approve(proposal_id, "an", { user_id: "binh" });

    expect(res).toMatchObject({ code: 0, data: { applied: true, skill: { version: 3, base_version: 2, proposal_id, approved_by: "an", origin: "machine_sync" } } });
    expect(await head(skill_id)).toMatchObject({ folder_hash: hashOf(pack("Suggested.", [RUN], bit)) });
    expect(await runFile(skill_id, 3)).toBe("echo run");
    expect(await stepsOf(skill_id)).toEqual([{ from: 2, to: 3, hash: hashOf(pack("Suggested.", [RUN], bit)), kind: "approved" }]);
  });

  it("answers a repeated request with the version, also when a newer version exists", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    await approve(proposal_id);
    await send(pack("Fourth."));

    const res = await approve(proposal_id);

    expect(res).toMatchObject({ code: 0, data: { applied: true, skill: { version: 3 }, proposal: { status: "approved", result_version: 3 } } });
    expect(await versions(skill_id)).toBe(4);
  });

  it("answers stale for a repeated request when the version was cleaned, and for a suggestion that a send closed", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    await approve(proposal_id);
    await send(pack("Fourth."));
    dropVersion(skill_id, 3);
    expect((await approve(proposal_id)).code).toBe(40901);

    const sent = await suggest(skill_id, 4, "Fifth.");
    await send(pack("Fifth."));
    expect((await approve(sent)).code).toBe(40901);
    expect(await versions(skill_id)).toBe(5);
  });

  it("refuses when the base moved", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    await send(pack("Third."));

    expect((await approve(proposal_id)).code).toBe(40902);
    expect(await versions(skill_id)).toBe(3);
  });

  it("refuses a stopped copy, which has no suggestion any more", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    await route("stop", { user_key: "lead-1", team_id: T1, skill_id });

    expect((await approve(proposal_id)).code).toBe(40401);
  });

  it("refuses a file over the limit of a send, and leaves the suggestion waiting", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    h.db.prepare("UPDATE skill_change_proposals SET proposed_content=? WHERE proposal_id=?").run("x".repeat(5_000_001), proposal_id);

    expect((await approve(proposal_id)).code).toBe(41301);
    expect(await proposalOf(proposal_id)).toMatchObject({ status: "pending" });
    expect(await versions(skill_id)).toBe(2);
  });

  it("refuses a base whose files do not give its folder hash, before the claim", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    h.db.prepare("UPDATE skills SET folder_hash=? WHERE skill_id=?").run("0".repeat(64), skill_id);

    expect((await approve(proposal_id)).code).toBe(40001);
    expect(await proposalOf(proposal_id)).toMatchObject({ status: "pending" });
  });

  it("lets one of an approval and a rejection at the same time win", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);

    const answers = await Promise.all([approve(proposal_id), reject(proposal_id)]);

    expect(answers.filter((a) => a.code === 0)).toHaveLength(1);
    expect(await versions(skill_id)).toBe(answers[0]!.code === 0 ? 3 : 2);
  });

  it("runs an approval and a send one after the other", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);

    const [res] = await Promise.all([approve(proposal_id), send(pack("From the machine."))]);

    expect([[0, 4], [40902, 3]]).toContainEqual([res.code, await versions(skill_id)]);
  });

  it.each([["a send", false], ["a merge", true]])("is no step when %s has the text of the suggestion and a changed script", async (_n, merge) => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    const files = pack("Suggested.", [{ ...RUN, content: "echo changed" }]);

    if (merge) {
      expect((await route("merge", {
        user_key: "an", team_id: T1, skill_id, expected_head_version: 2, merged_from: [1, 2], base_version: 1,
        folder_hash: hashOf(files), files,
      })).code).toBe(0);
    } else {
      await send(files);
    }

    expect(await proposalOf(proposal_id)).toMatchObject({ status: "approved", result_version: 3 });
    expect(await stepsOf(skill_id)).toEqual([]);
  });

  it.each([["a send", false], ["a merge", true]])("is closed with no step when %s of a machine has the exact text of the suggestion", async (_n, merge) => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    const files = pack("Suggested.");

    if (merge) {
      expect((await route("merge", {
        user_key: "an", team_id: T1, skill_id, expected_head_version: 2, merged_from: [1, 2], base_version: 1,
        folder_hash: hashOf(files), files,
      })).code).toBe(0);
    } else {
      await send(files);
    }

    expect(await proposalOf(proposal_id)).toMatchObject({ status: "approved", result_version: 3 });
    expect(await stepsOf(skill_id)).toEqual([]);
  });

  it("answers a repeated approval and undo over the quota, and refuses a first one", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    overLimit = true;
    expect((await approve(proposal_id)).code).toBe(4291);
    expect(await proposalOf(proposal_id)).toMatchObject({ status: "pending" });

    overLimit = false;
    await approve(proposal_id);
    overLimit = true;
    expect((await undo(skill_id, 2, 3)).code).toBe(4291);

    overLimit = false;
    await undo(skill_id, 2, 3);
    overLimit = true;
    expect(await approve(proposal_id)).toMatchObject({ code: 0, data: { skill: { version: 3 } } });
    expect(await undo(skill_id, 2, 3)).toMatchObject({ code: 0, data: { version: 4 } });
    expect(await versions(skill_id)).toBe(4);
  });

  it("gives steps to the owner only", async () => {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));

    expect(await stepsOf(skill_id, "lead-1")).toBeUndefined();
  });

  it("gives another member, whose folder is linked to the copy, no step and touches no file of it", async () => {
    const project = { git_remote: "git@example.com:org/repo.git", repo_path: ".claude/skills/deploy" };
    const skill_id = await send(pack("Second."), project);
    await approve(await suggest(skill_id, 1));
    expect(await send(pack("Suggested."), { ...project, user_key: "binh", machine_id: "machine-b" })).toBe(skill_id);
    await dropFile(skill_id, 2);
    const copied = vi.spyOn(StorageAdapter.prototype, "copyTree");

    const res = await route("list", { user_key: "binh", team_id: T1, owner_user_id: "binh" });

    expect(res.data!.items).toMatchObject([{ skill_id, steps: [] }]);
    expect(copied).not.toHaveBeenCalled();
    await expect(runFile(skill_id, 2)).rejects.toThrow();
  });

  it("refuses a copy that a stop left with its suggestion", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    await approve(await suggest(skill_id, 2, "Applied."));
    h.db.prepare("UPDATE skill_change_proposals SET status='pending', base_version=3 WHERE proposal_id=?").run(proposal_id);
    h.db.prepare("INSERT INTO skill_sync_stops (team_id, owner_user_id, skill_id, stopped_by, stopped_at_ms, folder_hashes_json) VALUES (?, 'an', ?, 'lead-1', ?, '[]')")
      .run(T1, skill_id, clock);

    expect((await approve(proposal_id)).code).toBe(40001);
    expect((await undo(skill_id, 2, 3)).code).toBe(40001);
    expect(await versions(skill_id)).toBe(3);
  });
});

describe("who may approve and undo", () => {
  it.each([["another member", "binh", [40401, 40401, 40401, 40401]], ["a team admin", "lead-1", [40001, 40902, 40001, 40901]]])(
    "refuses %s, first and repeated",
    async (_who, userKey, [firstApprove, secondApprove, firstUndo, secondUndo]) => {
      const skill_id = await copy();
      const proposal_id = await suggest(skill_id, 2);

      expect((await approve(proposal_id, userKey, { user_id: "an" })).code).toBe(firstApprove);
      expect(await versions(skill_id)).toBe(2);

      await approve(proposal_id);
      expect((await approve(proposal_id, userKey, { user_id: "an" })).code).toBe(secondApprove);
      expect((await undo(skill_id, 2, 3, userKey, { user_id: "an" })).code).toBe(firstUndo);
      expect((await undo(skill_id, 2, 3)).code).toBe(0);
      expect((await undo(skill_id, 2, 3, userKey, { user_id: "an" })).code).toBe(secondUndo);
      expect(await versions(skill_id)).toBe(4);
    },
  );

  it("refuses the owner who is no active member, first and repeated", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    await approve(proposal_id);
    left.add("an");

    expect((await approve(proposal_id)).code).toBe(40401);
    expect((await undo(skill_id, 2, 3)).code).toBe(40401);
    expect(await versions(skill_id)).toBe(3);
  });

  it("refuses the owner of a shared copy", async () => {
    const market = { marketplace: "official", plugin: "tools", skill_path: "skills/deploy" };
    const skill_id = await send(pack("Shared."), market);
    const proposal_id = await suggest(skill_id, 1);

    expect((await approve(proposal_id)).code).toBe(40401);
    expect((await undo(skill_id, 1, 1)).code).toBe(40001);
    expect(await versions(skill_id)).toBe(1);
  });

  it.each([
    ["the owner who left the team", () => left.add("an"), [40401, 40401, 40401, 40401]],
    ["the owner of a copy that is shared now", (id: string) => { assets.get(id)!.visibility = "team"; }, [40401, 40401, 40001, 40901]],
  ])("refuses %s, for the first and the repeated request of both routes", async (_who, change, codes) => {
    const done = await copy();
    const doneProposal = await suggest(done, 2);
    await approve(doneProposal);
    await undo(done, 2, 3);
    const open = await send(pack("Open."), { relative_path: "other/SKILL.md" });
    const openProposal = await suggest(open, 1);
    const approved = await send(pack("Approved."), { relative_path: "third/SKILL.md" });
    await approve(await suggest(approved, 1));
    change(done);
    change(open);
    change(approved);

    expect([
      (await approve(openProposal)).code,
      (await approve(doneProposal)).code,
      (await undo(approved, 1, 2)).code,
      (await undo(done, 2, 3)).code,
    ]).toEqual(codes);
    expect([await versions(done), await versions(open), await versions(approved)]).toEqual([4, 1, 2]);
  });

  it("acts as the user of the key, not as the user_id of the body", async () => {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2), "an", { user_id: "binh" });

    const res = await undo(skill_id, 2, 3, "an", { user_id: "binh" });

    expect(res).toMatchObject({ code: 0, data: { version: 4, approved_by: "an" } });
  });
});

describe("the owner undoes on the server", () => {
  async function approved(): Promise<string> {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));
    return skill_id;
  }

  it("writes the files of the version before as a new version", async () => {
    const skill_id = await approved();

    const res = await undo(skill_id, 2, 3);

    expect(res).toMatchObject({ code: 0, data: { version: 4, change_source: "rollback", base_version: 3, origin: "machine_sync" } });
    expect(await head(skill_id)).toMatchObject({ folder_hash: hashOf(pack("Second.")) });
    expect(await stepsOf(skill_id)).toEqual([
      { from: 2, to: 3, hash: NEW_HASH, kind: "approved" },
      { from: 3, to: 4, hash: hashOf(pack("Second.")), kind: "undone" },
    ]);
  });

  it("answers the same version again after a send made a newer one", async () => {
    const skill_id = await approved();
    await undo(skill_id, 2, 3);
    await send(pack("Later."));

    expect(await undo(skill_id, 2, 3)).toMatchObject({ code: 0, data: { version: 4 } });
    expect(await versions(skill_id)).toBe(5);
  });

  it("refuses another target, also one with the same files as the right one", async () => {
    const skill_id = await send(pack("Second."));
    await send(pack("Third."));
    const files = pack("Second.");
    await route("merge", { user_key: "an", team_id: T1, skill_id, expected_head_version: 2, merged_from: [1, 2], base_version: null, folder_hash: hashOf(files), files });
    await approve(await suggest(skill_id, 3));
    expect(await head(skill_id)).toMatchObject({ version: 4 });

    expect((await undo(skill_id, 1, 4)).code).toBe(40001);
    expect((await undo(skill_id, 3, 4)).code).toBe(0);
    expect((await undo(skill_id, 1, 4)).code).toBe(40001);
    expect(await versions(skill_id)).toBe(5);
  });

  it("refuses a version that is no approval, a missing expected version and an old one", async () => {
    const skill_id = await copy();
    expect((await undo(skill_id, 1, 2)).code).toBe(40001);
    expect((await undo(skill_id, 1, undefined)).code).toBe(40001);
    await approve(await suggest(skill_id, 2));
    await send(pack("Fourth."));

    expect((await undo(skill_id, 2, 3)).code).toBe(40901);
    expect(await versions(skill_id)).toBe(4);
  });

  it("refuses when the target is gone", async () => {
    const skill_id = await approved();
    dropVersion(skill_id, 2);

    expect((await undo(skill_id, 2, 3)).code).toBe(40401);
  });

  it("answers a repeated request when the version time limit has passed and the rows are there", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    await approve(proposal_id);
    await undo(skill_id, 2, 3);
    await send(pack("Later."));
    clock += 2 * 3600 * 1000;

    expect(await approve(proposal_id)).toMatchObject({ code: 0, data: { skill: { version: 3 } } });
    expect(await undo(skill_id, 2, 3)).toMatchObject({ code: 0, data: { version: 4 } });
  });

  it("refuses a new undo to a target whose time limit has passed", async () => {
    const skill_id = await approved();
    clock += 2 * 3600 * 1000;

    expect((await undo(skill_id, 2, 3)).code).not.toBe(0);
    expect(await versions(skill_id)).toBe(3);
  });

  it("answers stale for a repeated request when the proof was cleaned", async () => {
    const skill_id = await approved();
    await undo(skill_id, 2, 3);
    dropVersion(skill_id, 3);

    expect((await undo(skill_id, 2, 3)).code).toBe(40901);
    expect(await versions(skill_id)).toBe(4);
  });
});

describe("a version whose files were not moved to their place", () => {
  const cases = {
    approve: async () => {
      const skill_id = await copy();
      const proposal_id = await suggest(skill_id, 2);
      return { skill_id, version: 3, source: 2, request: () => approve(proposal_id) };
    },
    undo: async () => {
      const skill_id = await copy();
      await approve(await suggest(skill_id, 2));
      return { skill_id, version: 4, source: 2, request: () => undo(skill_id, 2, 3) };
    },
  };

  describe.each(["approve", "undo"] as const)("%s", (kind) => {
    it("succeeds again only with its files, which the repeated request copies", async () => {
      const { skill_id, version, request } = await cases[kind]();
      failLastCopy();
      expect((await request()).code).not.toBe(0);
      await expect(runFile(skill_id, version)).rejects.toThrow();
      vi.restoreAllMocks();

      expect((await request()).code).toBe(0);
      expect(await runFile(skill_id, version)).toBe("echo run");
      expect(await versions(skill_id)).toBe(version);
    });

    it("is a step only with its files, which the list copies", async () => {
      const { skill_id, version, request } = await cases[kind]();
      failLastCopy();
      await request();
      vi.restoreAllMocks();

      expect(await stepsOf(skill_id)).toContainEqual(expect.objectContaining({ to: version }));
      expect(await runFile(skill_id, version)).toBe("echo run");
    });

    it("is repaired also below a newer version of a send", async () => {
      const { skill_id, version, request } = await cases[kind]();
      failLastCopy();
      await request();
      vi.restoreAllMocks();
      await send(pack("On top."));
      await expect(runFile(skill_id, version)).rejects.toThrow();

      expect((await request()).code).toBe(0);
      expect(await runFile(skill_id, version)).toBe("echo run");
    });

    it("does not answer success when a file is skipped by the copy, and the repeated request repairs it", async () => {
      const { skill_id, version, request } = await cases[kind]();
      skipScript();
      const res = await request();
      expect([res.code, res.message]).toEqual([50301, expect.stringContaining("incomplete")]);
      vi.restoreAllMocks();

      expect((await request()).code).toBe(0);
      expect(await runFile(skill_id, version)).toBe("echo run");
      expect(await versions(skill_id)).toBe(version);
    });

    it("repairs the step of an older version below a newer send", async () => {
      const { skill_id, version, request } = await cases[kind]();
      await request();
      await send(pack("On top."));
      await dropFile(skill_id, version);

      expect(await stepsOf(skill_id)).toContainEqual(expect.objectContaining({ to: version }));
      expect(await runFile(skill_id, version)).toBe("echo run");
    });

    it("copies a file again that has a wrong size", async () => {
      const { skill_id, version, request } = await cases[kind]();
      await request();
      await h.resources.writeResource(skill_id, version, { path: "scripts/run.sh", content: "echo", encoding: "utf-8" });
      expect(await runFile(skill_id, version)).toBe("echo");

      await stepsOf(skill_id);

      expect(await runFile(skill_id, version)).toBe("echo run");
    });

    it("counts a file check that throws as incomplete, and keeps the list", async () => {
      const { skill_id, version, request } = await cases[kind]();
      await request();
      const real = StorageAdapter.prototype.readdirPage;
      vi.spyOn(StorageAdapter.prototype, "readdirPage").mockImplementation(async function (this: StorageAdapter, prefix, opts) {
        if (prefix.includes(`/v${version}/`)) throw new Error("the disk does not answer");
        return real.call(this, prefix, opts);
      });

      expect(await stepsOf(skill_id)).not.toContainEqual(expect.objectContaining({ to: version }));
      const res = await request();
      expect([res.code, res.message]).toEqual([50301, expect.stringContaining("incomplete")]);
    });

    it("is incomplete and no step when the source is gone", async () => {
      const { skill_id, version, source, request } = await cases[kind]();
      failLastCopy();
      await request();
      vi.restoreAllMocks();
      await dropFile(skill_id, source);

      const res = await request();

      expect([res.code, res.message]).toEqual([50301, expect.stringContaining("incomplete")]);
      expect(await stepsOf(skill_id)).not.toContainEqual(expect.objectContaining({ to: version }));
    });
  });
});

describe("the cleaning of old versions while the list repairs", () => {
  async function cleanable(): Promise<string> {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));
    await send(pack("Fourth."));
    return skill_id;
  }

  function beforeListing(version: number, during: (storage: StorageAdapter) => Promise<unknown>) {
    const real = StorageAdapter.prototype.readdirPage;
    let done = false;
    vi.spyOn(StorageAdapter.prototype, "readdirPage").mockImplementation(async function (this: StorageAdapter, prefix, opts) {
      if (!done && prefix.includes(`/v${version}/`)) {
        done = true;
        await during(this);
      }
      return real.call(this, prefix, opts);
    });
  }

  const filesOf = (skill_id: string, version: number) => h.resources.listResources(skill_id, version);

  it.each([
    ["a script", [RUN]],
    ["an empty manifest", []],
  ])("gives no step for a version with %s whose row is gone and whose folder is not yet", async (_, extra) => {
    const skill_id = await send(pack("First.", extra));
    await send(pack("Second.", extra));
    await approve(await suggest(skill_id, 2));
    await send(pack("Fourth.", extra));
    await send(pack("Fifth.", extra));
    expect((await h.store.getByVersion(skill_id, 3, T1))!.manifest).toHaveLength(extra.length);

    const folder = h.resources.versionDir(skill_id, 3);
    let finish = () => {};
    let atFolder = () => {};
    const reached = new Promise<void>((resolve) => { atFolder = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const rmdir = StorageAdapter.prototype.rmdir;
    vi.spyOn(StorageAdapter.prototype, "rmdir").mockImplementation(async function (this: StorageAdapter, dir) {
      if (dir === folder) {
        atFolder();
        await held;
      }
      return rmdir.call(this, dir);
    });
    const versioning = (h.core as unknown as { versioning: SkillVersioning }).versioning;
    const list = h.store.listVersions.bind(h.store);
    let cleaning: Promise<void> | undefined;
    vi.spyOn(h.store, "listVersions").mockImplementation(async (...args) => {
      const page = await list(...args);
      if (!cleaning) {
        cleaning = versioning.cleanupExpiredVersionsForSkill(skill_id, 0, 1);
        await reached;
      }
      return page;
    });

    expect(await stepsOf(skill_id)).toEqual([]);
    finish();
    await cleaning;
  });

  it("copies nothing back for a version whose row and files the cleaning removed", async () => {
    const skill_id = await cleanable();
    beforeListing(3, async (storage) => {
      dropVersion(skill_id, 3);
      await storage.rmdir(h.resources.versionDir(skill_id, 3));
    });

    expect(await stepsOf(skill_id)).toEqual([]);
    expect(await filesOf(skill_id, 3)).toEqual([]);
  });

  it("removes what it copied when the row goes during the copy", async () => {
    const skill_id = await cleanable();
    await dropFile(skill_id, 3);
    const real = StorageAdapter.prototype.copyTree;
    vi.spyOn(StorageAdapter.prototype, "copyTree").mockImplementation(async function (this: StorageAdapter, src, dst, opts) {
      dropVersion(skill_id, 3);
      await this.rmdir(dst);
      return real.call(this, src, dst, opts);
    });

    expect(await stepsOf(skill_id)).toEqual([]);
    expect(await filesOf(skill_id, 3)).toEqual([]);
  });

  it("does not copy from a version whose row the cleaning removed", async () => {
    const skill_id = await cleanable();
    await dropFile(skill_id, 3);
    beforeListing(2, async () => dropVersion(skill_id, 2));
    const copied = vi.spyOn(StorageAdapter.prototype, "copyTree");

    expect(await stepsOf(skill_id)).toEqual([]);
    expect(copied).not.toHaveBeenCalled();
  });
});

describe("a long history", () => {
  it("has each step, also below more than 1000 newer versions", async () => {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));
    await undo(skill_id, 2, 3);
    addNewerVersions(skill_id, 1100);

    expect(await stepsOf(skill_id)).toMatchObject([{ to: 3, kind: "approved" }, { to: 4, kind: "undone" }]);
  }, 60_000);

  it("has one step once when a version is written between two pages", async () => {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));
    addNewerVersions(skill_id, 999);
    const real = h.store.listVersions.bind(h.store);
    let pages = 0;
    vi.spyOn(h.store, "listVersions").mockImplementation(async (...args) => {
      const page = await real(...args);
      if (pages++ === 0) addNewerVersions(skill_id, 1);
      return page;
    });

    expect(await stepsOf(skill_id)).toMatchObject([{ to: 3 }]);
  }, 60_000);

  it("skips no step when rows are removed between two pages", async () => {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));
    addNewerVersions(skill_id, 1000);
    const real = h.store.listVersions.bind(h.store);
    let pages = 0;
    vi.spyOn(h.store, "listVersions").mockImplementation(async (...args) => {
      const page = await real(...args);
      if (pages++ === 0) for (let version = 500; version < 510; version++) dropVersion(skill_id, version);
      return page;
    });

    expect(await stepsOf(skill_id)).toMatchObject([{ to: 3 }]);
  }, 60_000);

  it("gives the list when a later page always comes back empty", async () => {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));
    addNewerVersions(skill_id, 2500);
    const real = h.store.listVersions.bind(h.store);
    let calls = 0;
    vi.spyOn(h.store, "listVersions").mockImplementation(async (id, teamId, opts) => {
      if (++calls > 50) throw new Error("the paging does not end");
      return (opts?.offset ?? 0) >= 999 ? [] : real(id, teamId, opts);
    });

    expect(await stepsOf(skill_id)).toEqual([]);
    expect(calls).toBeLessThan(10);
  }, 60_000);

  it("gives no step above the version of its item", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    const real = h.store.listVersions.bind(h.store);
    let between = false;
    vi.spyOn(h.store, "listVersions").mockImplementation(async (...args) => {
      if (!between) {
        between = true;
        await approve(proposal_id);
        await undo(skill_id, 2, 3);
      }
      return real(...args);
    });

    const res = await route("list", { user_key: "an", team_id: T1, owner_user_id: "an" });

    expect(res.data!.items).toMatchObject([{ version: 2, steps: [] }]);
    expect(await versions(skill_id)).toBe(4);
  });
});

describe("the repair of claimed approvals", () => {
  async function stuck(files: TeamCatalogSourceFile[], over: Body = {}) {
    const skill_id = await send(files, over);
    const proposal_id = await suggest(skill_id, 1);
    failNote();
    await approve(proposal_id);
    vi.restoreAllMocks();
    return { skill_id, proposal_id };
  }

  it("reaches a stuck one behind 1000 newer completed ones", async () => {
    const { proposal_id } = await stuck(pack("First."));
    const row = h.db.prepare("SELECT * FROM skill_change_proposals WHERE proposal_id=?").get(proposal_id) as Record<string, unknown>;
    const columns = Object.keys(row);
    const insert = h.db.prepare(`INSERT INTO skill_change_proposals (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
    for (let n = 1; n <= 1000; n++) {
      const done: Record<string, unknown> = { ...row, proposal_id: `prp-done-${n}`, result_version: 2, created_at_ms: Number(row.created_at_ms) + n };
      insert.run(...columns.map((column) => done[column] as never));
    }
    clock += 10 * 60 * 1000;

    await h.core.changes.repairStuckApprovals();

    expect(await proposalOf(proposal_id)).toMatchObject({ status: "approved", result_version: 2 });
  });

  it("goes on with the others when one cannot be repaired", async () => {
    const other = await stuck(pack("First."));
    const broken = await stuck(pack("Open."), { relative_path: "other/SKILL.md" });
    const real = h.store.getByVersion.bind(h.store);
    vi.spyOn(h.store, "getByVersion").mockImplementation(async (id, ...args) => {
      if (id === broken.skill_id) throw new Error("the row cannot be read");
      return real(id, ...args);
    });
    clock += 10 * 60 * 1000;

    await h.core.changes.repairStuckApprovals();

    expect(await proposalOf(other.proposal_id)).toMatchObject({ result_version: 2 });
    expect(await proposalOf(broken.proposal_id)).toMatchObject({ status: "approved", result_version: 0 });
  });
});

describe("the list and the writes", () => {
  function gate() {
    let open!: () => void;
    const closed = new Promise<void>((done) => { open = done; });
    return { closed, open };
  }

  const inTime = <T>(run: Promise<T>): Promise<T | "waits"> =>
    Promise.race([run, new Promise<"waits">((done) => setTimeout(done, 1000, "waits"))]);

  async function approved(): Promise<string> {
    const skill_id = await copy();
    await approve(await suggest(skill_id, 2));
    return skill_id;
  }

  it("gives the list of a complete copy while a write runs", async () => {
    const skill_id = await approved();
    const held = gate();
    let copying = 0;
    const real = StorageAdapter.prototype.copyTree;
    vi.spyOn(StorageAdapter.prototype, "copyTree").mockImplementation(async function (this: StorageAdapter, src, dst, opts) {
      copying++;
      await held.closed;
      return real.call(this, src, dst, opts);
    });
    const write = send(pack("Held."));
    await vi.waitFor(() => expect(copying).toBeGreaterThan(0));

    const steps = await inTime(stepsOf(skill_id));

    held.open();
    await write;
    expect(steps).toEqual([expect.objectContaining({ to: 3 })]);
  });

  it("takes a write while the list of a complete copy runs", async () => {
    await approved();
    const held = gate();
    let listing = 0;
    const real = StorageAdapter.prototype.readdirPage;
    vi.spyOn(StorageAdapter.prototype, "readdirPage").mockImplementation(async function (this: StorageAdapter, prefix, opts) {
      listing++;
      await held.closed;
      return real.call(this, prefix, opts);
    });
    const list = route("list", { user_key: "an", team_id: T1, owner_user_id: "an" });
    await vi.waitFor(() => expect(listing).toBeGreaterThan(0));

    const written = await inTime(send(pack("Meanwhile.")));

    held.open();
    await list;
    expect(written).not.toBe("waits");
  });

  it("waits for an approval that has its row and not yet its files, and copies nothing", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    const held = gate();
    const finalCopies: string[] = [];
    const real = StorageAdapter.prototype.copyTree;
    vi.spyOn(StorageAdapter.prototype, "copyTree").mockImplementation(async function (this: StorageAdapter, src, dst, opts) {
      if (!dst.includes(".stage-")) {
        finalCopies.push(dst);
        await held.closed;
      }
      return real.call(this, src, dst, opts);
    });
    const approval = approve(proposal_id);
    await vi.waitFor(() => expect(finalCopies).toHaveLength(1));
    let given = false;
    const steps = stepsOf(skill_id).then((value) => { given = true; return value; });
    await new Promise((done) => setTimeout(done, 200));
    const givenTooEarly = given;

    held.open();

    expect(givenTooEarly).toBe(false);
    expect(await steps).toEqual([expect.objectContaining({ to: 3 })]);
    expect(await approval).toMatchObject({ code: 0 });
    expect(await runFile(skill_id, 3)).toBe("echo run");
    expect(finalCopies).toHaveLength(1);
  });

  it("reads each page of the listing of a version folder", async () => {
    const files = (body: string) => pack(body, [RUN, { ...RUN, path: "scripts/other.sh" }]);
    const skill_id = await send(files("First."));
    const proposal_id = await suggest(skill_id, 1);
    const real = StorageAdapter.prototype.readdirPage;
    vi.spyOn(StorageAdapter.prototype, "readdirPage").mockImplementation(async function (this: StorageAdapter, prefix, opts) {
      return real.call(this, prefix, { ...opts, maxKeys: 1 });
    });

    expect(await approve(proposal_id)).toMatchObject({ code: 0 });
    expect(await stepsOf(skill_id)).toEqual([expect.objectContaining({ to: 2 })]);
  });

  it("reads no file content to check the steps of the list", async () => {
    await approved();
    const read = vi.spyOn(h.resources, "readResource");

    await route("list", { user_key: "an", team_id: T1, owner_user_id: "an" });

    expect(read).not.toHaveBeenCalled();
  });
});

describe("a stop between the version and the note on the suggestion", () => {
  it.each([["at the head", false], ["below a newer version", true]])("is answered by the repeated request, %s", async (_n, newer) => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    failNote();
    await approve(proposal_id);
    vi.restoreAllMocks();
    if (newer) await send(pack("Newer."));

    const res = await approve(proposal_id);

    expect(res).toMatchObject({ code: 0, data: { skill: { version: 3 }, proposal: { status: "approved", result_version: 3 } } });
    expect(await versions(skill_id)).toBe(newer ? 4 : 3);
  });

  it.each([["at the head", false], ["below a newer version", true]])("is repaired after a restart, %s", async (_n, newer) => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    failNote();
    await approve(proposal_id);
    vi.restoreAllMocks();
    if (newer) await send(pack("Newer."));
    clock += 10 * 60 * 1000;

    await h.core.changes.repairStuckApprovals();

    expect(await proposalOf(proposal_id)).toMatchObject({ status: "approved", result_version: 3 });
  });

  it("gives the first error and opens nothing again when the proof cannot be read", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    let noteFailed = false;
    const note = h.store.transitionProposal.bind(h.store);
    vi.spyOn(h.store, "transitionProposal").mockImplementation(async (id, from, update) => {
      if (update.result_version > 0 && !noteFailed) {
        noteFailed = true;
        throw new Error("the database is busy");
      }
      return note(id, from, update);
    });
    const read = h.store.getByVersion.bind(h.store);
    const list = h.store.listVersions.bind(h.store);
    const failIfAfter = () => { if (noteFailed) throw new Error("the proof cannot be read"); };
    vi.spyOn(h.store, "getByVersion").mockImplementation(async (...args) => { failIfAfter(); return read(...args); });
    vi.spyOn(h.store, "listVersions").mockImplementation(async (...args) => { failIfAfter(); return list(...args); });

    const res = await approve(proposal_id);

    expect(res.message).toContain("busy");
    expect(await proposalOf(proposal_id)).toMatchObject({ status: "approved", result_version: 0 });
    vi.restoreAllMocks();
    expect(await approve(proposal_id)).toMatchObject({ code: 0, data: { skill: { version: 3 } } });
    expect(await versions(skill_id)).toBe(3);
  });

  it.each(["a repeated approval", "a repeated undo", "the repair"])("finds the proof below more than 1000 newer versions: %s", async (which) => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    if (which === "the repair") failNote();
    await approve(proposal_id);
    vi.restoreAllMocks();
    if (which === "a repeated undo") await undo(skill_id, 2, 3);
    addNewerVersions(skill_id, 1100);

    if (which === "a repeated approval") {
      expect(await approve(proposal_id)).toMatchObject({ code: 0, data: { skill: { version: 3 } } });
    } else if (which === "a repeated undo") {
      expect(await undo(skill_id, 2, 3)).toMatchObject({ code: 0, data: { version: 4 } });
    } else {
      clock += 10 * 60 * 1000;
      await h.core.changes.repairStuckApprovals();
      expect(await proposalOf(proposal_id)).toMatchObject({ status: "approved", result_version: 3 });
    }
  }, 60_000);

  it("does not open the suggestion again after one failed note", async () => {
    const skill_id = await copy();
    const proposal_id = await suggest(skill_id, 2);
    failNote(1);

    await approve(proposal_id);

    expect(await proposalOf(proposal_id)).toMatchObject({ status: "approved", result_version: 3 });
    expect(await versions(skill_id)).toBe(3);
  });
});
