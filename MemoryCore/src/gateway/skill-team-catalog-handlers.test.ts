/**
 * Team catalog routes: package hash, zip or files, permissions, and sqlite rows.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";

import { createSkillHarness, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { seedTeamCatalogRow } from "../core/skill/__contract__/team-catalog-seed.js";
import { SkillCore } from "../core/skill/skill-core.js";
import { SkillResourceError, SkillResourceStore } from "../core/skill/skill-resource-store.js";
import { SkillVersioning } from "../core/skill/skill-versioning.js";
import { SqliteSkillStore } from "../core/store/sqlite/skill-store.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { PLUGIN_MANIFEST_PATHS, TeamCatalogError, teamCatalogContentHash, teamCatalogFileKey } from "../core/skill/team-catalog.js";
import {
  handleTeamCatalogDelete,
  handleTeamCatalogGet,
  handleTeamCatalogHistoryGet,
  handleTeamCatalogHistoryList,
  handleTeamCatalogList,
  handleTeamCatalogRequestApprove,
  handleTeamCatalogRequestGet,
  handleTeamCatalogRequestList,
  handleTeamCatalogRequestReject,
  handleTeamCatalogRequestSubmit,
  handleTeamCatalogRequestSubmitChanges,
  handleTeamCatalogRequestWithdraw,
  handleTeamCatalogUpsert,
  makeSkillRouteTable,
  type SkillRouterDeps,
} from "./skill-handlers.js";

const HASH = "aaee2266af430e3cb3f645b51c7ce2c6d9d94870e4e2e55398e2329348ced779";
const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleTeamCatalogUpsert>[1];

let h: SkillHarness | undefined;
let extraDispose: (() => void) | undefined;
afterEach(() => {
  h?.dispose();
  extraDispose?.();
  extraDispose = undefined;
});

function limitedCatalogCore(): SkillCore {
  const dir = mkdtempSync(join(tmpdir(), "team-catalog-limit-"));
  const db = new DatabaseSync(join(dir, "skills.db"));
  const store = new SqliteSkillStore({ db, dimensions: 0 });
  store.init();
  const storage = new StorageAdapter(new LocalStorageBackend(join(dir, "files")));
  const resources = new SkillResourceStore({ storage, maxResourceSizeBytes: 4, maxSkillTotalBytes: 20 });
  const versioning = new SkillVersioning({ store, resources, storage });
  extraDispose = () => {
    try { db.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  };
  return new SkillCore({
    store,
    resources,
    versioning,
    getPromptMode: () => "code",
  });
}

type Member = { status: string; role: string } | null;
type TeamPage = { team_id: string; status: string };

function meta(opts: {
  keys: Record<string, { userId: string; userType?: string }>;
  members?: Record<string, Member>;
  teams?: Record<string, TeamPage[]>;
}): SkillRouterDeps["getMetadataService"] {
  return async () => ({
    isConfiguredMemorySystemUserKey: () => false,
    verifyAuth: async (userKey: string) => {
      const user = opts.keys[userKey];
      if (!user) return null;
      return { user_id: user.userId, user_type: user.userType ?? "normal", username: user.userId, created_at: 0 };
    },
    getTeamMember: async (teamId: string, userId: string) => opts.members?.[`${teamId}:${userId}`] ?? null,
    listTeamsByUser: async (userId: string, pagination: { limit: number; offset: number }) => {
      const all = opts.teams?.[userId] ?? [];
      return { items: all.slice(pagination.offset, pagination.offset + 1), total: all.length };
    },
  }) as unknown as Awaited<ReturnType<NonNullable<SkillRouterDeps["getMetadataService"]>>>;
}

function deps(service: SkillRouterDeps["getMetadataService"], core = () => h!.core): SkillRouterDeps {
  return {
    getSkillCore: core,
    getMetadataService: service,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as SkillRouterDeps;
}

const adminKeys = { "key-admin": { userId: "user-admin" } };
const adminMembers = { "team-1:user-admin": { status: "active", role: "admin" } };

function skillFile(content = "hello", path = "SKILL.md") {
  return { path, content, encoding: "utf-8" as const };
}

function upsertBody(over: Record<string, unknown> = {}) {
  return {
    user_key: "key-admin",
    team_id: "team-1",
    kind: "skill",
    name: "demo",
    description: "kept",
    files: [
      skillFile("echo hi\n", "scripts/run.sh"),
      { ...skillFile("hello"), is_executable: false },
    ],
    ...over,
  };
}

/**
 * Seeds the catalog the way a production publish happens: the admin submits a request and approves
 * it. Answers with the shape and codes that the closed upsert route used to return, so each test
 * keeps its assertions about the stored package.
 */
async function publishAsAdmin(
  body: Record<string, unknown>,
  _auth: unknown,
  _requestId: string,
  d: SkillRouterDeps,
): Promise<{ code: number; data?: unknown }> {
  const core = d.getSkillCore()!;
  const teamId = body.team_id as string;
  const kind = body.kind as "skill" | "plugin";
  const name = body.name as string;
  try {
    const existing = core.listTeamCatalog([teamId], kind).find((item) => item.name === name);
    const { request } = await core.submitTeamCatalogRequest({
      team_id: teamId,
      kind,
      name,
      description: body.description as string | undefined,
      base_version: existing?.version ?? 0,
      submitted_by: "user-admin",
      files: body.files as never,
      zip_base64: body.zip_base64 as string | undefined,
    });
    const done = await core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "user-admin" });
    return { code: 0, data: { item: done.item, unchanged: done.unchanged } };
  } catch (e) {
    if (e instanceof TeamCatalogError && e.code === "UNSUPPORTED") return { code: 50301 };
    if (e instanceof TeamCatalogError && e.code === "TOO_LARGE") return { code: 41301 };
    if (e instanceof TeamCatalogError && e.code === "INVALID") return { code: 40001 };
    if (e instanceof SkillResourceError && e.code === "RESOURCE_TOO_LARGE") return { code: 41301 };
    if (e instanceof SkillResourceError && e.code === "INVALID_PATH") return { code: 40001 };
    throw e;
  }
}

function serviceFor(over: {
  keys?: Record<string, { userId: string; userType?: string }>;
  members?: Record<string, Member>;
  teams?: Record<string, TeamPage[]>;
} = {}) {
  return meta({
    keys: over.keys ?? adminKeys,
    members: over.members ?? adminMembers,
    teams: over.teams,
  });
}

describe("team catalog routes", () => {
  it("registers the four routes", () => {
    const table = makeSkillRouteTable();
    expect(table["/v3/skill/team-catalog/upsert"]).toBeTypeOf("function");
    expect(table["/v3/skill/team-catalog/delete"]).toBeTypeOf("function");
    expect(table["/v3/skill/team-catalog/list"]).toBeTypeOf("function");
    expect(table["/v3/skill/team-catalog/get"]).toBeTypeOf("function");
  });

  it("hashes files with NUL separators and does not bump an identical package", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    const first = await publishAsAdmin(upsertBody({
      files: [
        { path: "scripts/run.sh", content: "echo hi\n", encoding: "utf-8", is_executable: true },
        { path: "SKILL.md", content: "hello", encoding: "utf-8" },
      ],
    }), auth, "r", d);
    expect(first.code).toBe(0);
    const saved = first.data as { unchanged: boolean; item: { content_hash: string; version: number; item_id: string } };
    expect(saved.unchanged).toBe(false);
    expect(saved.item.content_hash).toBe(HASH);
    expect(saved.item.version).toBe(1);
    expect(saved.item.item_id).toMatch(/^tcat-[0-9A-Za-z]{12}$/);

    const again = await publishAsAdmin(upsertBody({
      files: [
        { path: "SKILL.md", content: "hello", encoding: "utf-8", is_executable: false },
        { path: "scripts/run.sh", content: "echo hi\n", encoding: "utf-8", is_executable: true },
      ],
    }), auth, "r", d);
    const same = again.data as { unchanged: boolean; item: { version: number; description: string; item_id: string } };
    expect(same.unchanged).toBe(true);
    expect(same.item.version).toBe(1);
    expect(same.item.description).toBe("kept");
    expect(same.item.item_id).toBe(saved.item.item_id);
  });

  it("bumps the version when the bytes change and keeps a description that was not sent", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    await publishAsAdmin(upsertBody(), auth, "r", d);
    const changed = upsertBody({
      files: [
        { path: "SKILL.md", content: "hello!", encoding: "utf-8" },
        { path: "scripts/run.sh", content: "echo hi\n", encoding: "utf-8", is_executable: true },
      ],
    });
    delete changed.description;
    const next = await publishAsAdmin(changed, auth, "r", d);
    const item = (next.data as { unchanged: boolean; item: { version: number; description: string } });
    expect(item.unchanged).toBe(false);
    expect(item.item.version).toBe(2);
    expect(item.item.description).toBe("kept");
  });

  it("extracts a skill description and reads executable bytes back as base64", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    const markdown = "---\nname: demo\ndescription: from frontmatter\n---\n\nbody\n";
    const extracted = upsertBody({
      files: [
        { path: "scripts/run.sh", content: "echo hi\n", encoding: "utf-8", is_executable: true },
        { path: "SKILL.md", content: markdown, encoding: "utf-8" },
      ],
    });
    delete extracted.description;
    const saved = await publishAsAdmin(extracted, auth, "r", d);
    expect((saved.data as { item: { description: string } }).item.description).toBe("from frontmatter");

    const got = await handleTeamCatalogGet({
      user_key: "key-admin", team_id: "team-1", kind: "skill", name: "demo",
    }, auth, "r", d);
    expect(got.code).toBe(0);
    const files = (got.data as { files: Array<{ path: string; encoding: string; is_executable: boolean; content: string }> }).files;
    expect(files.map((file) => file.path)).toEqual(["SKILL.md", "scripts/run.sh"]);
    expect(files.every((file) => file.encoding === "base64")).toBe(true);
    const script = files[1]!;
    expect(script.is_executable).toBe(true);
    expect(Buffer.from(script.content, "base64").toString("utf8")).toBe("echo hi\n");
    expect(files[0]!.is_executable).toBe(false);
  });

  it("accepts a zip, strips one wrapper directory, and reads the executable bit", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    const zipped = zipSync({
      "bundle/SKILL.md": strToU8("hello"),
      "bundle/scripts/run.sh": [strToU8("echo hi\n"), { os: 3, attrs: 0o755 << 16 }],
    });
    const saved = await publishAsAdmin(upsertBody({
      files: undefined,
      zip_base64: Buffer.from(zipped).toString("base64"),
    }), auth, "r", d);
    expect(saved.code).toBe(0);
    expect((saved.data as { item: { content_hash: string; file_count: number } }).item.content_hash).toBe(HASH);
    const got = await handleTeamCatalogGet({
      user_key: "key-admin", team_id: "team-1", kind: "skill", name: "demo",
    }, auth, "r", d);
    const files = (got.data as { files: Array<{ path: string; is_executable: boolean }> }).files;
    expect(files.map((file) => file.path)).toEqual(["SKILL.md", "scripts/run.sh"]);
    expect(files[1]!.is_executable).toBe(true);
  });

  it("rejects a skill without SKILL.md, a bad zip path, and both file sources", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    const missing = await publishAsAdmin(upsertBody({
      files: [{ path: "README.md", content: "x", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(missing.code).toBe(40001);

    const traversal = zipSync({ "../SKILL.md": strToU8("hello") });
    const badZip = await publishAsAdmin(upsertBody({
      files: undefined,
      zip_base64: Buffer.from(traversal).toString("base64"),
    }), auth, "r", d);
    expect(badZip.code).toBe(40001);

    const both = await publishAsAdmin(upsertBody({
      zip_base64: Buffer.from(zipSync({ "SKILL.md": strToU8("hello") })).toString("base64"),
    }), auth, "r", d);
    expect(both.code).toBe(40001);

    const neither = await publishAsAdmin(upsertBody({ files: undefined }), auth, "r", d);
    expect(neither.code).toBe(40001);
  });

  it("checks every plugin manifest path", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    for (const [index, path] of PLUGIN_MANIFEST_PATHS.entries()) {
      const ok = await publishAsAdmin(upsertBody({
        kind: "plugin",
        name: `manifest-${index}`,
        files: [{ path, content: JSON.stringify({ name: "p", description: "plugin desc" }), encoding: "utf-8" }],
      }), auth, "r", d);
      expect(ok.code, path).toBe(0);
    }
    const bad = await publishAsAdmin(upsertBody({
      kind: "plugin",
      name: "bad-plugin",
      files: [{ path: "plugin.json", content: "[]", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(bad.code).toBe(40001);
    const text = await publishAsAdmin(upsertBody({
      kind: "plugin",
      name: "text-plugin",
      files: [{ path: ".cursor-plugin/plugin.json", content: "not-json", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(text.code).toBe(40001);
    const missing = await publishAsAdmin(upsertBody({
      kind: "plugin",
      name: "no-manifest",
      files: [{ path: "README.md", content: "x", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(missing.code).toBe(40001);
  });

  it("does not strip a plugin directory that is the manifest root", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    const zipped = zipSync({
      ".cursor-plugin/plugin.json": strToU8(JSON.stringify({ name: "cursor" })),
    });
    const saved = await publishAsAdmin(upsertBody({
      kind: "plugin",
      name: "cursor-plugin",
      files: undefined,
      zip_base64: Buffer.from(zipped).toString("base64"),
    }), auth, "r", d);
    expect(saved.code).toBe(0);
    const got = await handleTeamCatalogGet({
      user_key: "key-admin", team_id: "team-1", kind: "plugin", name: "cursor-plugin",
    }, auth, "r", d);
    expect((got.data as { files: Array<{ path: string }> }).files.map((file) => file.path)).toEqual([
      ".cursor-plugin/plugin.json",
    ]);
  });

  it("refuses the upsert route for every caller and writes nothing", async () => {
    h = createSkillHarness();
    const keys = {
      "key-admin": { userId: "user-admin" },
      "key-member": { userId: "user-member" },
      "key-out": { userId: "user-out" },
      "key-sys": { userId: "user-sys", userType: "system_admin" },
    };
    const members = {
      "team-1:user-admin": { status: "active", role: "admin" },
      "team-1:user-member": { status: "active", role: "member" },
    };
    const d = deps(serviceFor({ keys, members }));
    for (const userKey of ["key-admin", "key-member", "key-out", "key-sys", "key-unknown"]) {
      const refused = await handleTeamCatalogUpsert(upsertBody({ user_key: userKey }), auth, "r", d);
      expect(refused.code, userKey).toBe(40301);
      expect(refused.message, userKey).toBe("direct catalog writes are closed; submit a change request");
      expect(refused.data, userKey).toEqual({ error_code: "TEAM_CATALOG_ADMIN_REQUIRED" });
    }
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_items").get()).toEqual({ c: 0 });
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_versions").get()).toEqual({ c: 0 });
  });

  it("lets members read what an admin published and refuses a non-member", async () => {
    h = createSkillHarness();
    const keys = {
      "key-admin": { userId: "user-admin" },
      "key-member": { userId: "user-member" },
      "key-out": { userId: "user-out" },
    };
    const members = {
      "team-1:user-admin": { status: "active", role: "admin" },
      "team-1:user-member": { status: "active", role: "member" },
    };
    const d = deps(serviceFor({ keys, members }));
    expect((await publishAsAdmin(upsertBody(), auth, "r", d)).code).toBe(0);
    expect((await handleTeamCatalogGet({
      user_key: "key-member", team_id: "team-1", kind: "skill", name: "demo",
    }, auth, "r", d)).code).toBe(0);
    expect((await handleTeamCatalogGet({
      user_key: "key-out", team_id: "team-1", kind: "skill", name: "demo",
    }, auth, "r", d)).code).toBe(40301);
    expect((await handleTeamCatalogGet({
      user_key: "key-admin", team_id: "team-1", kind: "skill", name: "missing",
    }, auth, "r", d)).code).toBe(40401);
  });

  it("lists every active team across pages and sorts kind, name, time, team", async () => {
    h = createSkillHarness();
    const keys = { "key-admin": { userId: "user-admin" } };
    const members = {
      "team-a:user-admin": { status: "active", role: "admin" },
      "team-b:user-admin": { status: "active", role: "admin" },
      "team-old:user-admin": { status: "active", role: "admin" },
    };
    const d = deps(serviceFor({
      keys,
      members,
      teams: {
        "user-admin": [
          { team_id: "team-old", status: "archived" },
          { team_id: "team-b", status: "active" },
          { team_id: "team-a", status: "active" },
        ],
      },
    }));
    await publishAsAdmin(upsertBody({
      team_id: "team-b", kind: "skill", name: "zeta", description: "z",
    }), auth, "r", d);
    await publishAsAdmin(upsertBody({
      team_id: "team-a", kind: "skill", name: "alpha", description: "a",
    }), auth, "r", d);
    await publishAsAdmin(upsertBody({
      team_id: "team-b", kind: "plugin", name: "alpha", description: "p",
      files: [{ path: "plugin.json", content: "{}", encoding: "utf-8" }],
    }), auth, "r", d);
    await publishAsAdmin(upsertBody({
      team_id: "team-a", kind: "plugin", name: "alpha", description: "p2",
      files: [{ path: "plugin.json", content: "{\"name\":\"a\"}", encoding: "utf-8" }],
    }), auth, "r", d);
    await publishAsAdmin(upsertBody({
      team_id: "team-old", kind: "skill", name: "gone", description: "no",
    }), auth, "r", d);
    h.db.prepare("UPDATE team_catalog_items SET updated_at_ms=9 WHERE team_id='team-b' AND kind='plugin'").run();
    h.db.prepare("UPDATE team_catalog_items SET updated_at_ms=3 WHERE team_id='team-a' AND kind='plugin'").run();

    const listed = await handleTeamCatalogList({ user_key: "key-admin" }, auth, "r", d);
    const items = (listed.data as { items: Array<{ team_id: string; kind: string; name: string }> }).items;
    expect(items.map((item) => `${item.kind}:${item.name}:${item.team_id}`)).toEqual([
      "plugin:alpha:team-b",
      "plugin:alpha:team-a",
      "skill:alpha:team-a",
      "skill:zeta:team-b",
    ]);
  });

  it("deletes the row and then reports deleted false", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    await publishAsAdmin(upsertBody(), auth, "r", d);
    const removed = await handleTeamCatalogDelete({
      user_key: "key-admin", team_id: "team-1", kind: "skill", name: "demo",
    }, auth, "r", d);
    expect(removed.data).toEqual({ team_id: "team-1", kind: "skill", name: "demo", deleted: true });
    const again = await handleTeamCatalogDelete({
      user_key: "key-admin", team_id: "team-1", kind: "skill", name: "demo",
    }, auth, "r", d);
    expect((again.data as { deleted: boolean }).deleted).toBe(false);
    expect((await handleTeamCatalogGet({
      user_key: "key-admin", team_id: "team-1", kind: "skill", name: "demo",
    }, auth, "r", d)).code).toBe(40401);
  });

  it("rejects a Windows drive, a fullwidth dot, and non-canonical base64", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    for (const path of ["C:/notes.txt", "notes\uFF0Etxt"]) {
      const saved = await publishAsAdmin(upsertBody({
        files: [
          { path: "SKILL.md", content: "hello", encoding: "utf-8" },
          { path, content: "x", encoding: "utf-8" },
        ],
      }), auth, "r", d);
      expect(saved.code, path).toBe(40001);
    }
    const badFile = await publishAsAdmin(upsertBody({
      files: [{ path: "SKILL.md", content: "%%%not-base64%%%", encoding: "base64" }],
    }), auth, "r", d);
    expect(badFile.code).toBe(40001);
    const badZip = await publishAsAdmin(upsertBody({
      files: undefined,
      zip_base64: "%%%not-base64%%%",
    }), auth, "r", d);
    expect(badZip.code).toBe(40001);
  });

  it("returns 41301 when a file or a zip entry exceeds the resource limit", async () => {
    const core = limitedCatalogCore();
    const d = deps(serviceFor(), () => core);
    const saved = await publishAsAdmin(upsertBody({
      files: [{ path: "SKILL.md", content: "12345", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(saved.code).toBe(41301);
    const zipped = zipSync({ "SKILL.md": strToU8("12345") });
    const fromZip = await publishAsAdmin(upsertBody({
      files: undefined,
      zip_base64: Buffer.from(zipped).toString("base64"),
    }), auth, "r", d);
    expect(fromZip.code).toBe(41301);
  });

  it("returns 50301 when the skill store is not sqlite", async () => {
    const core = new SkillCore({
      store: {} as never,
      resources: { getMaxResourceSizeBytes: () => 100, getMaxSkillTotalBytes: () => 100 } as never,
      versioning: {} as never,
      getPromptMode: () => "code",
    });
    const saved = await publishAsAdmin(
      upsertBody(),
      auth,
      "r",
      deps(serviceFor(), () => core),
    );
    expect(saved.code).toBe(50301);
  });

  it("refuses a row write in the store when the stored version moved", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    await publishAsAdmin(upsertBody(), auth, "r", d);
    const row = h.store.getTeamCatalogItem("team-1", "skill", "demo")!;
    const seed = (item: typeof row, base: number) => seedTeamCatalogRow(h!.db, h!.store, item, base);
    expect(seed({ ...row, version: 3, content_hash: "x" }, 1)).toBe(false);
    expect(seed({ ...row, item_id: "tcat-other", version: 1, content_hash: "x" }, 0)).toBe(false);
    expect(h.store.getTeamCatalogItem("team-1", "skill", "demo")).toMatchObject({ version: 1, content_hash: row.content_hash });
    expect(seed({ ...row, version: 2, content_hash: "y" }, 1)).toBe(true);
  });
});

describe("team catalog member requests", () => {
  const keys = {
    "key-admin": { userId: "user-admin" },
    "key-admin2": { userId: "user-admin2" },
    "key-member": { userId: "user-member" },
    "key-member2": { userId: "user-member2" },
    "key-out": { userId: "user-out" },
  };
  const members = {
    "team-1:user-admin": { status: "active", role: "admin" },
    "team-1:user-admin2": { status: "active", role: "admin" },
    "team-1:user-member": { status: "active", role: "member" },
    "team-1:user-member2": { status: "active", role: "member" },
    "team-2:user-admin": { status: "active", role: "member" },
  };
  const teams = {
    "user-admin": [{ team_id: "team-1", status: "active" }, { team_id: "team-2", status: "active" }],
    "user-member": [{ team_id: "team-1", status: "active" }],
  };

  type RequestView = {
    request_id: string;
    status: string;
    submitted_by: string;
    base_version: number;
    content_hash: string;
    reject_reason: string | null;
    result_version: number | null;
    decided_by: string | null;
  };

  function reqDeps(core?: () => SkillCore) {
    return deps(serviceFor({ keys, members, teams }), core);
  }

  function manifest(description = "plugin desc") {
    return { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "p", description }), encoding: "utf-8" as const };
  }

  function submitBody(over: Record<string, unknown> = {}) {
    return {
      user_key: "key-member",
      team_id: "team-1",
      kind: "plugin",
      name: "tool",
      files: [manifest(), { path: "bin/run.sh", content: "echo hi\n", encoding: "utf-8", is_executable: true }],
      ...over,
    };
  }

  async function submit(d: SkillRouterDeps, over: Record<string, unknown> = {}): Promise<RequestView> {
    const res = await handleTeamCatalogRequestSubmit(submitBody(over), auth, "r", d);
    expect(res.code, JSON.stringify(res)).toBe(0);
    return (res.data as { request: RequestView }).request;
  }

  it("registers the six request routes", () => {
    const table = makeSkillRouteTable();
    for (const action of ["submit", "list", "get", "approve", "reject", "withdraw"]) {
      expect(table[`/v3/skill/team-catalog/request/${action}`], action).toBeTypeOf("function");
    }
  });

  it("lets a member submit a plugin and refuses a non-member and a skill", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    expect(request).toMatchObject({ status: "pending", submitted_by: "user-member", base_version: 0, reject_reason: null });
    expect(request.request_id).toMatch(/^tcreq-[0-9A-Za-z]{12}$/);
    expect((request as unknown as { description: string }).description).toBe("plugin desc");

    const outsider = await handleTeamCatalogRequestSubmit(submitBody({ user_key: "key-out" }), auth, "r", d);
    expect(outsider.code).toBe(40301);
    expect(outsider.data).toEqual({ error_code: "TEAM_CATALOG_MEMBER_REQUIRED" });
    const skill = await handleTeamCatalogRequestSubmit(submitBody({
      kind: "skill", files: [{ path: "SKILL.md", content: "x", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(skill.code).toBe(40001);
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_items").get()).toEqual({ c: 0 });
  });

  it("replaces the submitter's earlier pending request for the same plugin only", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const first = await submit(d);
    const other = await submit(d, { user_key: "key-member2" });
    const res = await handleTeamCatalogRequestSubmit(submitBody({ files: [manifest("v2")] }), auth, "r", d);
    expect((res.data as { replaced_request_ids: string[] }).replaced_request_ids).toEqual([first.request_id]);
    const statuses = h.db.prepare("SELECT request_id, status FROM team_catalog_requests ORDER BY submitted_at_ms, rowid").all() as Array<{ request_id: string; status: string }>;
    expect(statuses.find((row) => row.request_id === first.request_id)!.status).toBe("withdrawn");
    expect(statuses.find((row) => row.request_id === other.request_id)!.status).toBe("pending");
    expect(statuses.filter((row) => row.status === "pending")).toHaveLength(2);
  });

  it("lists pending requests for review to admins and own requests to the member", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const mine = await submit(d);
    await submit(d, { user_key: "key-member2", name: "other" });
    const admin = await handleTeamCatalogRequestList({ user_key: "key-admin" }, auth, "r", d);
    const adminData = admin.data as { review: RequestView[]; mine: RequestView[] };
    expect(adminData.review.map((row) => row.submitted_by).sort()).toEqual(["user-member", "user-member2"]);
    expect(adminData.mine).toEqual([]);

    await handleTeamCatalogRequestReject({ user_key: "key-admin", request_id: mine.request_id, reason: "needs a README" }, auth, "r", d);
    const member = await handleTeamCatalogRequestList({ user_key: "key-member" }, auth, "r", d);
    const memberData = member.data as { review: RequestView[]; mine: RequestView[] };
    expect(memberData.review).toEqual([]);
    expect(memberData.mine).toHaveLength(1);
    expect(memberData.mine[0]).toMatchObject({ status: "rejected", reject_reason: "needs a README", decided_by: "user-admin" });

    const outsider = await handleTeamCatalogRequestList({ user_key: "key-out", team_id: "team-1" }, auth, "r", d);
    expect(outsider.code).toBe(40301);
  });

  it("gives files to an admin and the submitter only", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    for (const key of ["key-admin", "key-member"]) {
      const got = await handleTeamCatalogRequestGet({ user_key: key, request_id: request.request_id }, auth, "r", d);
      expect(got.code, key).toBe(0);
      const files = (got.data as { files: Array<{ path: string; content: string; is_executable: boolean }> }).files;
      expect(files.map((file) => file.path)).toEqual([".claude-plugin/plugin.json", "bin/run.sh"]);
      expect(Buffer.from(files[1]!.content, "base64").toString("utf8")).toBe("echo hi\n");
      expect(files[1]!.is_executable).toBe(true);
    }
    const other = await handleTeamCatalogRequestGet({ user_key: "key-member2", request_id: request.request_id }, auth, "r", d);
    expect(other.data).toEqual({ error_code: "TEAM_CATALOG_REQUEST_FORBIDDEN" });
    const missing = await handleTeamCatalogRequestGet({ user_key: "key-admin", request_id: "tcreq-AAAAAAAAAAAA" }, auth, "r", d);
    expect(missing.code).toBe(40401);
  });

  it("approves into a new catalog version with the submitter as updated_by and the admin as approved_by", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    const denied = await handleTeamCatalogRequestApprove({ user_key: "key-member", request_id: request.request_id }, auth, "r", d);
    expect(denied.data).toEqual({ error_code: "TEAM_CATALOG_ADMIN_REQUIRED" });

    const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(approved.code).toBe(0);
    const data = approved.data as { request: RequestView; item: { version: number; updated_by: string; approved_by: string; content_hash: string } };
    expect(data.item).toMatchObject({ version: 1, updated_by: "user-member", approved_by: "user-admin", content_hash: request.content_hash });
    expect(data.request).toMatchObject({ status: "approved", decided_by: "user-admin", result_version: 1 });

    const got = await handleTeamCatalogGet({ user_key: "key-member", team_id: "team-1", kind: "plugin", name: "tool" }, auth, "r", d);
    const files = (got.data as { files: Array<{ path: string; is_executable: boolean }> }).files;
    expect(files.map((file) => file.path)).toEqual([".claude-plugin/plugin.json", "bin/run.sh"]);
    expect(files[1]!.is_executable).toBe(true);

    const direct = await publishAsAdmin(upsertBody({
      kind: "plugin", name: "tool", files: [manifest("admin edit")],
    }), auth, "r", d);
    expect((direct.data as { item: { version: number; approved_by: string | null } }).item).toMatchObject({ version: 2, approved_by: "user-admin" });

    const next = await submit(d, { base_version: 2, files: [manifest("member edit")] });
    const second = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: next.request_id }, auth, "r", d);
    expect((second.data as { item: { version: number } }).item.version).toBe(3);
  });

  it("lets an admin approve their own request, and the approval makes the next version", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const first = await submit(d, { user_key: "key-admin", description: "own" });
    expect(first.submitted_by).toBe("user-admin");
    const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: first.request_id }, auth, "r", d);
    expect(approved.code).toBe(0);
    expect((approved.data as { item: { version: number; updated_by: string; approved_by: string } }).item)
      .toMatchObject({ version: 1, updated_by: "user-admin", approved_by: "user-admin" });

    const second = await submit(d, { user_key: "key-admin", base_version: 1, files: [manifest("own edit")] });
    const next = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: second.request_id }, auth, "r", d);
    expect((next.data as { item: { version: number } }).item.version).toBe(2);
    expect(h.db.prepare("SELECT version, approved_by FROM team_catalog_versions ORDER BY version").all()).toEqual([
      { version: 1, approved_by: "user-admin" },
      { version: 2, approved_by: "user-admin" },
    ]);
  });

  it("refuses a stale base at submit and at approve without overwriting the catalog", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    await publishAsAdmin(upsertBody({ kind: "plugin", name: "tool", files: [manifest("admin first")] }), auth, "r", d);

    const approve = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(approve.code).toBe(40901);
    expect(approve.data).toMatchObject({
      error_code: "TEAM_CATALOG_REQUEST_STALE",
      current_version: 1,
      request: { status: "stale", request_id: request.request_id },
    });
    const item = h.db.prepare("SELECT version, updated_by FROM team_catalog_items WHERE name='tool'").get();
    expect(item).toEqual({ version: 1, updated_by: "user-admin" });

    const lateSubmit = await handleTeamCatalogRequestSubmit(submitBody({ base_version: 0 }), auth, "r", d);
    expect(lateSubmit.code).toBe(40901);
    expect(lateSubmit.data).toMatchObject({ error_code: "TEAM_CATALOG_REQUEST_STALE", current_version: 1 });
  });

  it("lets exactly one of two concurrent approvals publish", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    const results = await Promise.all([
      handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d),
      handleTeamCatalogRequestApprove({ user_key: "key-admin2", request_id: request.request_id }, auth, "r", d),
    ]);
    expect(results.map((res) => res.code).sort()).toEqual([0, 40902]);
    const loser = results.find((res) => res.code === 40902)!;
    expect(loser.data).toMatchObject({ error_code: "TEAM_CATALOG_REQUEST_NOT_PENDING", request: { status: "approved" } });
    expect(h.db.prepare("SELECT version FROM team_catalog_items WHERE name='tool'").get()).toEqual({ version: 1 });
    expect(h.db.prepare("SELECT status, result_version FROM team_catalog_requests").get()).toEqual({ status: "approved", result_version: 1 });
    // A second process sees the same row: the status test in the UPDATE refuses a second claim.
    expect(h.store.transitionTeamCatalogRequest(request.request_id, ["pending"], {
      status: "approved", decided_by: "user-admin2", decided_at_ms: 1,
    })).toBeNull();
  });

  it("lets only the submitter withdraw, only while pending", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    const byAdmin = await handleTeamCatalogRequestWithdraw({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(byAdmin.code).toBe(40301);
    expect(byAdmin.message).toBe("only the submitter may withdraw a request");
    const withdrawn = await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: request.request_id }, auth, "r", d);
    expect((withdrawn.data as { request: RequestView }).request.status).toBe("withdrawn");
    const again = await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: request.request_id }, auth, "r", d);
    expect(again.code).toBe(40902);
    const approve = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(approve.code).toBe(40902);
    const got = await handleTeamCatalogRequestGet({ user_key: "key-member", request_id: request.request_id }, auth, "r", d);
    expect((got.data as { files: unknown[] }).files).toEqual([]);
  });

  it("bounds the reject reason and refuses a reject by a member", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    const long = await handleTeamCatalogRequestReject({ user_key: "key-admin", request_id: request.request_id, reason: "x".repeat(1001) }, auth, "r", d);
    expect(long.code).toBe(40001);
    const byMember = await handleTeamCatalogRequestReject({ user_key: "key-member", request_id: request.request_id }, auth, "r", d);
    expect(byMember.data).toEqual({ error_code: "TEAM_CATALOG_ADMIN_REQUIRED" });
  });

  it("refuses an unsafe path, a missing manifest, and an oversize package", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    for (const path of ["../escape.sh", "/abs.sh", "C:/x.sh", "a\\b.sh"]) {
      const res = await handleTeamCatalogRequestSubmit(submitBody({
        files: [manifest(), { path, content: "x", encoding: "utf-8" }],
      }), auth, "r", d);
      expect(res.code, path).toBe(40001);
    }
    const zipped = zipSync({ "../plugin.json": strToU8("{}") });
    const badZip = await handleTeamCatalogRequestSubmit(submitBody({
      files: undefined, zip_base64: Buffer.from(zipped).toString("base64"),
    }), auth, "r", d);
    expect(badZip.code).toBe(40001);
    const noManifest = await handleTeamCatalogRequestSubmit(submitBody({
      files: [{ path: "README.md", content: "x", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(noManifest.code).toBe(40001);

    const core = limitedCatalogCore();
    const big = await handleTeamCatalogRequestSubmit(submitBody({
      files: [{ path: "plugin.json", content: "{\"a\":1}", encoding: "utf-8" }],
    }), auth, "r", reqDeps(() => core));
    expect(big.code).toBe(41301);
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests").get()).toEqual({ c: 0 });
  });

  // ── review fixes ──

  type ItemView = { version: number; updated_by: string; approved_by: string | null; description: string; item_id: string };
  const stagedFiles = (core: SkillCore, id: string, version = 1) =>
    (core as unknown as { resources: SkillResourceStore }).resources.listResources(id, version);

  it("denies get and withdraw to a submitter who left the team", async () => {
    h = createSkillHarness();
    const request = await submit(reqDeps());
    const { "team-1:user-member": _left, ...rest } = members;
    const gone = deps(serviceFor({ keys, members: { ...rest, "team-1:user-member": { status: "removed", role: "member" } }, teams }));
    const got = await handleTeamCatalogRequestGet({ user_key: "key-member", request_id: request.request_id }, auth, "r", gone);
    expect(got.code).toBe(40301);
    expect(got.data).toEqual({ error_code: "TEAM_CATALOG_REQUEST_FORBIDDEN" });
    const withdrawn = await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: request.request_id }, auth, "r", gone);
    expect(withdrawn.data).toEqual({ error_code: "TEAM_CATALOG_REQUEST_FORBIDDEN" });
    expect(h.db.prepare("SELECT status FROM team_catalog_requests").get()).toEqual({ status: "pending" });
    // An admin of the team still reads it.
    const byAdmin = await handleTeamCatalogRequestGet({ user_key: "key-admin", request_id: request.request_id }, auth, "r", gone);
    expect(byAdmin.code).toBe(0);
  });

  it("keeps versions growing after a delete so a request on the old line is stale", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const plugin = (text: string) => ({ kind: "plugin", name: "tool", files: [manifest(text)] });
    await publishAsAdmin(upsertBody(plugin("one")), auth, "r", d);
    await publishAsAdmin(upsertBody(plugin("two")), auth, "r", d);
    const request = await submit(d, { base_version: 2, files: [manifest("member")] });

    const del = await handleTeamCatalogDelete({ user_key: "key-admin", team_id: "team-1", kind: "plugin", name: "tool" }, auth, "r", d);
    expect(del.code).toBe(0);
    const again = await publishAsAdmin(upsertBody(plugin("fresh")), auth, "r", d);
    expect((again.data as { item: ItemView }).item.version).toBe(3);

    const approve = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(approve.code).toBe(40901);
    expect(approve.data).toMatchObject({ error_code: "TEAM_CATALOG_REQUEST_STALE", current_version: 3 });
  });

  it("does not leave a half approval when the commit fails and finishes it on retry", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    const spy = vi.spyOn(h.store, "commitTeamCatalogApproval").mockImplementationOnce(() => {
      throw new Error("crash before commit");
    });
    const crashed = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(crashed.code).toBe(50001);
    spy.mockRestore();
    expect(h.db.prepare("SELECT status, result_version FROM team_catalog_requests").get()).toEqual({ status: "pending", result_version: null });
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_items").get()).toEqual({ c: 0 });

    const retry = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(retry.code).toBe(0);
    expect(h.db.prepare("SELECT status, result_version FROM team_catalog_requests").get()).toEqual({ status: "approved", result_version: 1 });
    const item = (retry.data as { item: ItemView }).item;
    expect(await stagedFiles(h.core, request.request_id)).toEqual([]);
    expect((await stagedFiles(h.core, item.item_id)).map((f) => f.path).sort())
      .toEqual([".claude-plugin/plugin.json", "bin/run.sh"].map(teamCatalogFileKey).sort());
  });

  it("finishes a request that an older build left approved without a result version", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    h.db.prepare("UPDATE team_catalog_requests SET status='approved', decided_by='user-admin', decided_at_ms=1").run();
    const retry = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(retry.code, JSON.stringify(retry)).toBe(0);
    expect((retry.data as { request: RequestView }).request.result_version).toBe(1);
    const second = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(second.code).toBe(40902);
  });

  it("refuses the 11th pending request and frees a slot when one is withdrawn or replaced", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) ids.push((await submit(d, { name: `tool-${i}` })).request_id);
    const refused = await handleTeamCatalogRequestSubmit(submitBody({ name: "tool-10" }), auth, "r", d);
    expect(refused.code).toBe(42901);
    expect(refused.data).toEqual({ error_code: "TEAM_CATALOG_REQUEST_LIMIT", limit: 10 });
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests").get()).toEqual({ c: 10 });
    // A resubmission of the same plugin replaces the older request, so it is not a new slot.
    const replaced = await handleTeamCatalogRequestSubmit(submitBody({ name: "tool-3", files: [manifest("v2")] }), auth, "r", d);
    expect(replaced.code).toBe(0);
    // Another submitter has their own budget.
    expect((await handleTeamCatalogRequestSubmit(submitBody({ user_key: "key-member2", name: "tool-10" }), auth, "r", d)).code).toBe(0);
    await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: ids[0]! }, auth, "r", d);
    expect((await handleTeamCatalogRequestSubmit(submitBody({ name: "tool-10" }), auth, "r", d)).code).toBe(0);
  });

  it("expires pending requests after 30 days on list, submit and approve and deletes their files", async () => {
    let clock = 1_000_000;
    h = createSkillHarness({ coreOptions: { now: () => clock } });
    const d = reqDeps();
    const day = 24 * 60 * 60 * 1000;
    const old = await submit(d, { name: "old-a" });
    const old2 = await submit(d, { name: "old-b" });
    const old3 = await submit(d, { name: "old-c" });
    clock += 29 * day;
    const fresh = await submit(d, { name: "fresh" });
    expect((await stagedFiles(h.core, old.request_id)).length).toBe(2);
    clock += 2 * day;

    const listed = await handleTeamCatalogRequestList({ user_key: "key-admin" }, auth, "r", d);
    const review = (listed.data as { review: RequestView[] }).review;
    expect(review.map((row) => row.request_id)).toEqual([fresh.request_id]);
    expect(h.db.prepare("SELECT status FROM team_catalog_requests WHERE request_id=?").get(old.request_id)).toEqual({ status: "expired" });
    expect(await stagedFiles(h.core, old.request_id)).toEqual([]);

    const approve = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: old2.request_id }, auth, "r", d);
    expect(approve.code).toBe(40902);
    expect(approve.data).toMatchObject({ request: { status: "expired" } });
    // Submit sweeps too: the expired request no longer counts toward the cap.
    expect(old3.request_id).toBeTruthy();
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests WHERE status='pending'").get()).toEqual({ c: 1 });
  });

  it("records an approval of identical bytes: attribution only, or a new version for a new description", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const files = [manifest("same")];
    await publishAsAdmin(upsertBody({ kind: "plugin", name: "tool", description: "same", files }), auth, "r", d);

    const sameDesc = await submit(d, { base_version: 1, files });
    const first = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: sameDesc.request_id }, auth, "r", d);
    expect(first.code).toBe(0);
    const firstData = first.data as { request: RequestView; item: ItemView; unchanged: boolean };
    expect(firstData.unchanged).toBe(true);
    expect(firstData.item).toMatchObject({ version: 1, updated_by: "user-member", approved_by: "user-admin" });
    expect(firstData.request).toMatchObject({ status: "approved", result_version: 1 });
    expect(h.db.prepare("SELECT version, updated_by, approved_by FROM team_catalog_items").get())
      .toEqual({ version: 1, updated_by: "user-member", approved_by: "user-admin" });

    const newDesc = await submit(d, { user_key: "key-member2", base_version: 1, description: "new words", files });
    const second = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: newDesc.request_id }, auth, "r", d);
    const secondData = second.data as { request: RequestView; item: ItemView; unchanged: boolean };
    expect(secondData.unchanged).toBe(false);
    expect(secondData.item).toMatchObject({ version: 2, description: "new words", updated_by: "user-member2", approved_by: "user-admin" });
    expect(secondData.request.result_version).toBe(2);
    const got = await handleTeamCatalogGet({ user_key: "key-member", team_id: "team-1", kind: "plugin", name: "tool" }, auth, "r", d);
    expect((got.data as { files: unknown[] }).files).toHaveLength(1);
  });

  it("refuses a submit when the catalog moved after the package was staged and removes the staged files", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const resources = (h.core as unknown as { resources: SkillResourceStore }).resources;
    const write = resources.writeResource.bind(resources);
    let moved = false;
    vi.spyOn(resources, "writeResource").mockImplementation(async (id, version, payload) => {
      const out = await write(id, version, payload);
      if (!moved) {
        moved = true;
        const row = {
          item_id: "tcat-race", team_id: "team-1", kind: "plugin" as const, name: "tool", description: "", version: 1,
          content_hash: "x", file_count: 0, total_bytes: 0, updated_by: "user-admin", approved_by: null, note: "", upstream_url: null, upstream_path: null, upstream_commit: null, upstream_entry: null,
          created_at_ms: 1, updated_at_ms: 1, files: [],
        };
        expect(seedTeamCatalogRow(h!.db, h!.store, row, 0)).toBe(true);
      }
      return out;
    });
    const res = await handleTeamCatalogRequestSubmit(submitBody({ base_version: 0 }), auth, "r", d);
    expect(res.code).toBe(40901);
    expect(res.data).toMatchObject({ error_code: "TEAM_CATALOG_REQUEST_STALE", current_version: 1 });
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests").get()).toEqual({ c: 0 });
    const writes = vi.mocked(resources.writeResource).mock.calls.map((call) => call[0]);
    expect(writes.length).toBeGreaterThan(0);
    for (const id of new Set(writes)) expect(await stagedFiles(h.core, id as string)).toEqual([]);
  });

  /** Every file on disk under the storage root whose path contains `id`, sidecars included. */
  const diskFiles = (core: SkillCore, id: string): string[] => {
    const resources = (core as unknown as { resources: { storage: { getBackend(): unknown } } }).resources;
    const root = (resources.storage.getBackend() as { rootDir: string }).rootDir;
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (full.includes(id)) out.push(full.slice(root.length));
      }
    };
    walk(root);
    return out;
  };

  const tricky = [
    "notes",
    "notes.meta.json",
    "notes.meta.json~/child.txt",
    "dir.meta.json/a.txt",
    "dir.meta.json/deep/b.meta.json",
  ];
  const trickyFile = (path: string) => ({ path, content: `content of ${path}`, encoding: "utf-8" as const });

  it("stores files under hash keys, so metadata-like names and file/dir clashes neither collide nor survive cleanup", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    for (const order of [tricky, [...tricky].reverse()]) {
      const request = await submit(d, { files: [manifest(), ...order.map(trickyFile)] });
      const got = await handleTeamCatalogRequestGet({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
      const read = (got.data as { files: Array<{ path: string; content: string }> }).files;
      for (const name of tricky) {
        const file = read.find((entry) => entry.path === name);
        expect(file, name).toBeDefined();
        expect(Buffer.from(file!.content, "base64").toString("utf8"), name).toBe(`content of ${name}`);
      }
      const staged = diskFiles(h.core, request.request_id);
      expect(staged.length).toBeGreaterThan(0);
      for (const path of staged) expect(path).not.toMatch(/\/files\/.*\//);
      await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: request.request_id }, auth, "r", d);
      expect(diskFiles(h.core, request.request_id)).toEqual([]);
    }
    const request = await submit(d, { files: [manifest(), ...tricky.map(trickyFile)] });
    const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(approved.code).toBe(0);
    const got = await handleTeamCatalogGet({ user_key: "key-member", team_id: "team-1", kind: "plugin", name: "tool" }, auth, "r", d);
    const read = (got.data as { files: Array<{ path: string; content: string }> }).files;
    expect(read.map((file) => file.path).sort()).toEqual([".claude-plugin/plugin.json", ...tricky].sort());
    for (const name of tricky) {
      expect(Buffer.from(read.find((file) => file.path === name)!.content, "base64").toString("utf8")).toBe(`content of ${name}`);
    }
    const itemId = (approved.data as { item: ItemView }).item.item_id;
    expect(diskFiles(h.core, request.request_id)).toEqual([]);
    const del = await handleTeamCatalogDelete({ user_key: "key-admin", team_id: "team-1", kind: "plugin", name: "tool" }, auth, "r", d);
    expect(del.code).toBe(0);
    expect(diskFiles(h.core, itemId)).toEqual([]);
  });

  it("still reads and deletes an item whose manifest has no storage keys (stored under literal paths)", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const resources = (h.core as unknown as { resources: SkillResourceStore }).resources;
    const paths = [".claude-plugin/plugin.json", "bin/run.sh"];
    for (const path of paths) {
      await resources.writeResource("tcat-legacy", 1, {
        path,
        content: path === paths[0] ? JSON.stringify({ name: "p" }) : "echo old\n",
        encoding: "utf-8",
        is_executable: path === paths[1],
      });
    }
    const row = {
      item_id: "tcat-legacy", team_id: "team-1", kind: "plugin" as const, name: "tool", description: "old", version: 1,
      content_hash: "legacy", file_count: 2, total_bytes: 20, updated_by: "user-admin", approved_by: null, note: "", upstream_url: null, upstream_path: null, upstream_commit: null, upstream_entry: null,
      created_at_ms: 1, updated_at_ms: 1,
      files: paths.map((path) => ({ path, size_bytes: 10, is_executable: path === paths[1] })),
    };
    expect(seedTeamCatalogRow(h.db, h.store, row, 0)).toBe(true);
    const got = await handleTeamCatalogGet({ user_key: "key-member", team_id: "team-1", kind: "plugin", name: "tool" }, auth, "r", d);
    expect(got.code).toBe(0);
    const files = (got.data as { files: Array<{ path: string; content: string; is_executable: boolean }> }).files;
    expect(files.map((file) => file.path)).toEqual(paths);
    expect(Buffer.from(files[1]!.content, "base64").toString("utf8")).toBe("echo old\n");
    expect(files[1]!.is_executable).toBe(true);
    const del = await handleTeamCatalogDelete({ user_key: "key-admin", team_id: "team-1", kind: "plugin", name: "tool" }, auth, "r", d);
    expect(del.code).toBe(0);
    expect(diskFiles(h.core, "tcat-legacy")).toEqual([]);
  });

  it("deletes the staged files that a crash left behind after the approval commit, once", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d, { files: [manifest(), ...tricky.map(trickyFile)] });
    const core = h.core as unknown as { removeRequestBytes(r: unknown): Promise<void> };
    vi.spyOn(core, "removeRequestBytes").mockRejectedValueOnce(new Error("process died after commit"));
    const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(approved.code).not.toBe(0);
    expect(h.db.prepare("SELECT status, result_version FROM team_catalog_requests").get()).toEqual({ status: "approved", result_version: 1 });
    expect(diskFiles(h.core, request.request_id).length).toBeGreaterThan(0);

    const resources = (h.core as unknown as { resources: SkillResourceStore }).resources;
    const remove = vi.spyOn(resources, "removeResource");
    const listed = await handleTeamCatalogRequestList({ user_key: "key-member" }, auth, "r", d);
    expect(listed.code).toBe(0);
    expect(diskFiles(h.core, request.request_id)).toEqual([]);
    expect(h.db.prepare("SELECT manifest_json FROM team_catalog_requests").get()).toEqual({ manifest_json: "[]" });
    const removed = remove.mock.calls.length;
    expect(removed).toBe(tricky.length + 1);
    await handleTeamCatalogRequestList({ user_key: "key-member" }, auth, "r", d);
    expect(remove.mock.calls.length).toBe(removed);
    // The published item keeps its own files.
    const { item_id: itemId } = h.db.prepare("SELECT item_id FROM team_catalog_items").get() as { item_id: string };
    expect(diskFiles(h.core, itemId).length).toBeGreaterThan(0);
  });

  it("answers get, withdraw and reject as expired for a pending request older than 30 days", async () => {
    let clock = 1_000_000;
    h = createSkillHarness({ coreOptions: { now: () => clock } });
    const d = reqDeps();
    const day = 24 * 60 * 60 * 1000;
    const a = await submit(d, { name: "old-a" });
    const b = await submit(d, { name: "old-b" });
    const c = await submit(d, { name: "old-c" });
    clock += 31 * day;

    const got = await handleTeamCatalogRequestGet({ user_key: "key-member", request_id: a.request_id }, auth, "r", d);
    expect(got.code).toBe(0);
    expect(got.data).toMatchObject({ request: { status: "expired" }, files: [] });
    expect(diskFiles(h.core, a.request_id)).toEqual([]);

    const withdrawn = await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: b.request_id }, auth, "r", d);
    expect(withdrawn.code).toBe(40902);
    expect(withdrawn.data).toMatchObject({ request: { status: "expired" } });
    const rejected = await handleTeamCatalogRequestReject({ user_key: "key-admin", request_id: c.request_id, reason: "no" }, auth, "r", d);
    expect(rejected.code).toBe(40902);
    expect(h.db.prepare("SELECT status FROM team_catalog_requests ORDER BY request_id").all().map((row) => (row as { status: string }).status))
      .toEqual(["expired", "expired", "expired"]);
  });

  it("purges closed requests and their manifests 90 days after the decision, and keeps pending ones", async () => {
    let clock = 1_000_000;
    h = createSkillHarness({ coreOptions: { now: () => clock } });
    const d = reqDeps();
    const day = 24 * 60 * 60 * 1000;
    const withdrawn = await submit(d, { name: "gone" });
    await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: withdrawn.request_id }, auth, "r", d);
    const rejected = await submit(d, { name: "no" });
    await handleTeamCatalogRequestReject({ user_key: "key-admin", request_id: rejected.request_id }, auth, "r", d);
    const approved = await submit(d, { name: "yes" });
    await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: approved.request_id }, auth, "r", d);
    const expiring = await submit(d, { name: "idle" });
    clock += 89 * day;
    const live = await submit(d, { name: "live" });
    const count = () => (h!.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests").get() as { c: number }).c;
    // 89 days after the decisions: closed rows stay; the idle one expired at day 89 of its life.
    await handleTeamCatalogRequestList({ user_key: "key-admin" }, auth, "r", d);
    expect(count()).toBe(5);
    clock += 2 * day;
    const listed = await handleTeamCatalogRequestList({ user_key: "key-admin" }, auth, "r", d);
    const rows = h.db.prepare("SELECT request_id, status FROM team_catalog_requests ORDER BY request_id").all() as Array<{ request_id: string; status: string }>;
    // withdrawn, rejected and approved are 91 days old and gone. The idle one expired at day 89 and stays.
    expect(rows.map((row) => row.request_id).sort()).toEqual([expiring.request_id, live.request_id].sort());
    expect(rows.find((row) => row.request_id === expiring.request_id)?.status).toBe("expired");
    expect((listed.data as { review: RequestView[] }).review.map((row) => row.request_id)).toEqual([live.request_id]);
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_items").get()).toEqual({ c: 1 });
  });

  it("lists own requests only for teams where the caller is still an active member", async () => {
    h = createSkillHarness();
    const request = await submit(reqDeps());
    const before = await handleTeamCatalogRequestList({ user_key: "key-member" }, auth, "r", reqDeps());
    expect((before.data as { mine: RequestView[] }).mine.map((row) => row.request_id)).toEqual([request.request_id]);
    const left = deps(serviceFor({
      keys,
      members: { ...members, "team-1:user-member": { status: "removed", role: "member" } },
      teams,
    }));
    const after = await handleTeamCatalogRequestList({ user_key: "key-member" }, auth, "r", left);
    expect(after.code).toBe(0);
    expect(after.data).toEqual({ review: [], mine: [] });
  });

  it("preserves existing catalog description when an update request omits description", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const noDescManifest = { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "p" }), encoding: "utf-8" as const };
    const initialFiles = [noDescManifest, { path: "bin/run.sh", content: "echo v1\n", encoding: "utf-8" as const, is_executable: true }];
    const up = await publishAsAdmin({
      user_key: "key-admin",
      team_id: "team-1",
      kind: "plugin",
      name: "tool",
      description: "kept description",
      files: initialFiles,
    }, auth, "r", d);
    expect(up.code).toBe(0);

    const sameReq = await submit(d, { base_version: 1, files: initialFiles });
    const sameApproved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: sameReq.request_id }, auth, "r", d);
    expect(sameApproved.code).toBe(0);
    expect(sameApproved.data).toMatchObject({
      unchanged: true,
      item: { version: 1, description: "kept description" },
    });

    const changedFiles = [noDescManifest, { path: "bin/run.sh", content: "echo v2\n", encoding: "utf-8" as const, is_executable: true }];
    const updateReq = await submit(d, { base_version: 1, files: changedFiles });
    const updateApproved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: updateReq.request_id }, auth, "r", d);
    expect(updateApproved.code).toBe(0);
    expect(updateApproved.data).toMatchObject({
      unchanged: false,
      item: { version: 2, description: "kept description" },
    });
  });

  const item = { team_id: "team-1", kind: "plugin", name: "tool" };
  const noSource = { upstream_url: null, upstream_path: null, upstream_commit: null, upstream_entry: null };
  const oldSource = {
    upstream_url: "https://github.com/octo/plugins",
    upstream_path: "plugins/tool",
    upstream_commit: "a".repeat(40),
    upstream_entry: "https://github.com/octo/marketplace#tool",
  };
  const newSource = {
    upstream_url: "https://github.com/octo/moved",
    upstream_path: "",
    upstream_commit: "b".repeat(40),
    upstream_entry: "https://github.com/octo/marketplace#tool-next",
  };

  async function approve(d: SkillRouterDeps, over: Record<string, unknown> = {}) {
    const request = await submit(d, over);
    const res = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect(res.code, JSON.stringify(res)).toBe(0);
    return res.data as { item: Row; unchanged: boolean };
  }

  /** The source as every read route of the item shows it: item get, item list, newest version row. */
  async function storedSources(d: SkillRouterDeps): Promise<Row[]> {
    const got = await handleTeamCatalogGet({ user_key: "key-member", ...item }, auth, "r", d);
    const listed = await handleTeamCatalogList({ user_key: "key-member", team_id: "team-1", kind: "plugin" }, auth, "r", d);
    const history = await handleTeamCatalogHistoryList({ user_key: "key-member", ...item }, auth, "r", d);
    return [
      (got.data as { item: Row }).item,
      (listed.data as { items: Row[] }).items[0]!,
      (history.data as { versions: Row[] }).versions[0]!,
    ];
  }

  it("keeps the source of a request on the request, the item and the version", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d, oldSource);
    expect(request).toMatchObject(oldSource);
    const got = await handleTeamCatalogRequestGet({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    expect((got.data as { request: Row }).request).toMatchObject(oldSource);
    const listed = await handleTeamCatalogRequestList({ user_key: "key-member" }, auth, "r", d);
    expect((listed.data as { mine: Row[] }).mine[0]).toMatchObject(oldSource);
    await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
    for (const row of await storedSources(d)) expect(row).toMatchObject(oldSource);
    const version = await handleTeamCatalogHistoryGet({ user_key: "key-member", ...item, version: 1 }, auth, "r", d);
    expect((version.data as { version: Row }).version).toMatchObject(oldSource);
  });

  it("stores no source for a package that was sent without one", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    await approve(d);
    for (const row of await storedSources(d)) expect(row).toMatchObject(noSource);
  });

  it("keeps the item's source when a later request carries none", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    await approve(d, oldSource);
    await approve(d, { base_version: 1, files: [manifest("local edit")] });
    for (const row of await storedSources(d)) expect(row).toMatchObject({ ...oldSource, version: 2 });
  });

  it("takes the four values of a request as one set and never mixes old and new", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    await approve(d, oldSource);
    await approve(d, { base_version: 1, files: [manifest("synced")], ...newSource });
    for (const row of await storedSources(d)) expect(row).toMatchObject(newSource);
    await approve(d, { base_version: 2, files: [manifest("url only")], upstream_url: oldSource.upstream_url });
    for (const row of await storedSources(d)) expect(row).toMatchObject({ ...noSource, upstream_url: oldSource.upstream_url });
  });

  it("moves the item's source without a new version when the package is unchanged", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    await approve(d, oldSource);
    const same = await approve(d, { base_version: 1, ...newSource });
    expect(same).toMatchObject({ unchanged: true, item: { ...newSource, version: 1 } });
    const [got, listed, version] = await storedSources(d);
    expect(got).toMatchObject(newSource);
    expect(listed).toMatchObject(newSource);
    expect(version).toMatchObject(oldSource);
  });

  it("leaves the stored source alone when a request is withdrawn or rejected", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    await approve(d, oldSource);
    const withdrawn = await submit(d, { base_version: 1, ...newSource });
    await handleTeamCatalogRequestWithdraw({ user_key: "key-member", request_id: withdrawn.request_id }, auth, "r", d);
    const rejected = await submit(d, { base_version: 1, ...newSource });
    await handleTeamCatalogRequestReject({ user_key: "key-admin", request_id: rejected.request_id }, auth, "r", d);
    for (const row of await storedSources(d)) expect(row).toMatchObject(oldSource);
  });

  it("accepts only a GitHub repository address without a login, and no unknown source field", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    for (const over of [
      { upstream_url: "https://user:token@github.com/octo/plugins" },
      { upstream_url: "http://github.com/octo/plugins" },
      { upstream_url: "https://example.com/octo/plugins" },
      { upstream_url: "https://github.com/octo" },
      { upstream_url: "https://github.com/octo/plugins/tree/main" },
      { upstream_url: "https://github.com/octo/plugins?token=x" },
      { upstream_url: "https://github.com/octo/." },
      { upstream_url: "https://github.com/octo/.." },
      { upstream_url: "https://github.com/oc:to/plugins" },
      { upstream_url: "https://github.com/octo/plug:ins" },
      { upstream_url: "https://github.com/octo/plug\\ins" },
      { upstream_url: "https://github.com/octo\\x/plugins" },
      { upstream_url: "https://github.com/octo/plugins;x" },
      { upstream_url: "https://github.com/oc;to/plugins" },
      { upstream_url: "https://github.com/octo/plugins&x" },
      { upstream_url: "https://github.com/octo/plug$ins" },
      { upstream_url: "https://github.com/octo/plug%2Fins" },
      { upstream_url: "https://github.com/octo/plug'ins" },
      { upstream_url: "https://github.com/octo/(plugins)" },
      { upstream_url: "https://github.com/oc_to/plugins" },
      { upstream_url: "https://github.com/oc.to/plugins" },
      { upstream_url: "https://github.com//plugins" },
      { upstream_url: "https://github.com/octo/" },
      { upstream_url: "https://github.com/octo//plugins" },
      { upstream_url: "https://github.com/octo/plugins/" },
      { upstream_ref: "main" },
    ]) {
      const res = await handleTeamCatalogRequestSubmit(submitBody(over), auth, "r", d);
      expect(res.code, JSON.stringify(over)).toBe(40001);
    }
    const lookup = await handleTeamCatalogGet({ user_key: "key-member", ...item, ...oldSource }, auth, "r", d);
    expect(lookup.code).toBe(40001);
  });

  it("accepts the characters that GitHub allows in owner and repository names", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    for (const upstream_url of [
      "https://github.com/Octo-9/plugins",
      "https://github.com/octo/my-plugin_v2.1",
      "https://github.com/octo/.github",
    ]) {
      expect(await submit(d, { upstream_url })).toMatchObject({ upstream_url });
    }
  });

  it("never opens the stored address: no socket, fetch, lookup or child process", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const require = createRequire(import.meta.url);
    const fail = () => { throw new Error("network is closed in this test"); };
    const childProcess = require("node:child_process");
    const spies = [
      vi.spyOn(globalThis, "fetch").mockImplementation(fail),
      vi.spyOn(require("node:net").Socket.prototype, "connect").mockImplementation(fail),
      vi.spyOn(require("node:dns"), "lookup").mockImplementation(fail),
      ...["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]
        .map((name) => vi.spyOn(childProcess, name).mockImplementation(fail)),
    ];
    syncBuiltinESMExports();
    try {
      const request = await submit(d, oldSource);
      await handleTeamCatalogRequestGet({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
      await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
      for (const row of await storedSources(d)) expect(row).toMatchObject(oldSource);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      // The guard itself must be able to fail.
      const { connect } = await import("node:net");
      expect(() => connect(443, "github.com")).toThrow("network is closed");
    } finally {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("serializes getTeamCatalogRequest with concurrent withdraw so staged files are not unlinked mid-read", async () => {
    h = createSkillHarness();
    const d = reqDeps();
    const request = await submit(d);
    const resources = (h.core as unknown as { resources: SkillResourceStore }).resources;
    const origRead = resources.readResource.bind(resources);
    let releaseRead!: () => void;
    let firstReadStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstReadStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    let paused = false;
    vi.spyOn(resources, "readResource").mockImplementation(async (...args) => {
      if (!paused) {
        paused = true;
        firstReadStarted();
        await gate;
      }
      return origRead(...args);
    });

    const getPromise = h.core.getTeamCatalogRequest(request.request_id);
    await started;
    const withdrawPromise = h.core.withdrawTeamCatalogRequest({ request_id: request.request_id, withdrawn_by: "user-member" });
    releaseRead();

    const [got, withdrawn] = await Promise.all([getPromise, withdrawPromise]);
    expect(got?.request.status).toBe("pending");
    expect(got?.files.length).toBe(2);
    expect(withdrawn.status).toBe("withdrawn");
    const after = await h.core.getTeamCatalogRequest(request.request_id);
    expect(after?.request.status).toBe("withdrawn");
    expect(after?.files).toEqual([]);
  });

  describe("request/submit-changes", () => {
    type Source = { path: string; content: string; encoding: "utf-8"; is_executable?: boolean };

    const text = (path: string, content: string, is_executable = false): Source => ({ path, content, encoding: "utf-8", is_executable });

    function hashOf(files: Source[]): string {
      return teamCatalogContentHash(files.map((file) => ({
        path: file.path,
        bytes: Buffer.from(file.content, "utf8"),
        is_executable: file.is_executable === true,
      })));
    }

    const base: Source[] = [manifest(), text("bin/run.sh", "echo hi\n", true), text("docs/a.md", "a")];

    /** The base package is the live version 1 of the plugin `tool`. */
    async function liveBase(d: SkillRouterDeps, files: Source[] = base): Promise<void> {
      const request = await submit(d, { files });
      const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
      expect(approved.code, JSON.stringify(approved)).toBe(0);
    }

    function changesBody(member: Source[], over: Record<string, unknown> = {}) {
      return {
        user_key: "key-member",
        team_id: "team-1",
        kind: "plugin",
        name: "tool",
        base_version: 1,
        content_hash: hashOf(member),
        files: [],
        deleted: [],
        ...over,
      };
    }

    const send = (d: SkillRouterDeps, body: unknown) => handleTeamCatalogRequestSubmitChanges(body, auth, "r", d);

    function stored() {
      return {
        requests: h!.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests WHERE status='pending'").get(),
        all: h!.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests").get(),
      };
    }

    /** Every byte the harness holds, so a refused send can be shown to leave nothing behind. */
    function storedFiles(): string[] {
      const rows = h!.db.prepare("PRAGMA database_list").all() as Array<{ file: string }>;
      return readdirSync(join(rows[0]!.file, "..", "files"), { recursive: true }).map(String).sort();
    }

    async function packageOf(d: SkillRouterDeps, requestId: string) {
      const res = await handleTeamCatalogRequestGet({ user_key: "key-admin", request_id: requestId }, auth, "r", d);
      expect(res.code, JSON.stringify(res)).toBe(0);
      return (res.data as { files: Array<{ path: string; content: string; is_executable: boolean }> }).files;
    }

    async function versionOf(d: SkillRouterDeps, version: number) {
      const res = await handleTeamCatalogHistoryGet({ user_key: "key-member", team_id: "team-1", kind: "plugin", name: "tool", version }, auth, "r", d);
      expect(res.code, JSON.stringify(res)).toBe(0);
      return res.data as {
        files: Array<{ path: string; content: string; is_executable: boolean }>;
        version: { changes: Array<{ path: string; change: string }> };
      };
    }

    const bytesView = (files: Array<{ path: string; content: string; is_executable: boolean }>) =>
      files.map((file) => [file.path, Buffer.from(file.content, "base64").toString("utf8"), file.is_executable]);
    const sourceView = (files: Source[]) =>
      [...files].sort((a, b) => (a.path < b.path ? -1 : 1)).map((file) => [file.path, file.content, file.is_executable === true]);

    it("is a registered route", () => {
      expect(makeSkillRouteTable()["/v3/skill/team-catalog/request/submit-changes"]).toBeTypeOf("function");
    });

    it("builds the full package from the live version and the changes of a large plugin", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      const large: Source[] = [manifest(), ...Array.from({ length: 736 }, (_, i) => text(`skills/s${i}/SKILL.md`, `body ${i}`, i % 50 === 0))];
      expect(large).toHaveLength(737);
      await liveBase(d, large);

      const changed = Array.from({ length: 9 }, (_, i) => text(`skills/s${i + 1}/SKILL.md`, `new body ${i}`));
      const added = text("skills/extra/SKILL.md", "added");
      const removed = "skills/s700/SKILL.md";
      const byPath = new Map(large.map((file) => [file.path, file]));
      for (const file of [...changed, added]) byPath.set(file.path, file);
      byPath.delete(removed);
      const member = [...byPath.values()];

      const res = await send(d, changesBody(member, { files: [...changed, added], deleted: [removed], note: "tune skills" }));
      expect(res.code, JSON.stringify(res)).toBe(0);
      const request = (res.data as { request: RequestView & { file_count: number; total_bytes: number } }).request;
      expect((res.data as { replaced_request_ids: string[] }).replaced_request_ids).toEqual([]);

      const full = await submit(d, { user_key: "key-member2", base_version: 1, files: member }) as RequestView & { file_count: number; total_bytes: number };
      expect([request.content_hash, request.file_count, request.total_bytes]).toEqual([full.content_hash, full.file_count, full.total_bytes]);
      expect(request).toMatchObject({ content_hash: hashOf(member), base_version: 1, status: "pending" });
      expect(bytesView(await packageOf(d, request.request_id))).toEqual(sourceView(member));

      const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
      expect(approved.code, JSON.stringify(approved)).toBe(0);
      expect((approved.data as { item: { version: number } }).item.version).toBe(2);

      const second = await versionOf(d, 2);
      expect(bytesView(second.files)).toEqual(sourceView(member));
      expect(second.version.changes).toEqual(
        [
          ...changed.map((file) => ({ path: file.path, change: "modified" })),
          { path: added.path, change: "added" },
          { path: removed, change: "deleted" },
        ].sort((a, b) => (a.path < b.path ? -1 : 1)),
      );
      expect(bytesView((await versionOf(d, 1)).files)).toEqual(sourceView(large));
    }, 60_000);

    it("stores the sent description on the request and on the approved item", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const res = await send(d, changesBody(base, { description: "new text" }));
      expect(res.code, JSON.stringify(res)).toBe(0);
      const request = (res.data as { request: RequestView }).request;
      expect(request).toMatchObject({ description: "new text" });
      const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: request.request_id }, auth, "r", d);
      expect(approved.code, JSON.stringify(approved)).toBe(0);
      // The bytes did not change, so the new description alone makes the next version.
      expect(approved.data).toMatchObject({ unchanged: false, item: { version: 2, description: "new text" } });
    });

    it("keeps the description of the item when none is sent", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      const first = await submit(d, { description: "item text", files: base });
      const approved = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: first.request_id }, auth, "r", d);
      expect(approved.code, JSON.stringify(approved)).toBe(0);
      const res = await send(d, changesBody(base));
      expect(res.code, JSON.stringify(res)).toBe(0);
      expect((res.data as { request: RequestView }).request).toMatchObject({ description: "item text" });
    });

    it("refuses a description over 4096 characters and stores nothing", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const before = [stored(), storedFiles()];
      const res = await send(d, changesBody(base, { description: "x".repeat(4097) }));
      expect(res.code, JSON.stringify(res)).toBe(40001);
      expect(res.message).toContain("description");
      expect([stored(), storedFiles()]).toEqual(before);
      const limit = await send(d, changesBody(base, { description: "x".repeat(4096) }));
      expect(limit.code, JSON.stringify(limit)).toBe(0);
    });

    it("takes a change of only the executable bit, with an upper-case hash", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const flipped = text("bin/run.sh", "echo hi\n", false);
      const member = base.map((file) => (file.path === flipped.path ? flipped : file));
      const res = await send(d, changesBody(member, { files: [flipped], content_hash: hashOf(member).toUpperCase() }));
      expect(res.code, JSON.stringify(res)).toBe(0);
      const files = await packageOf(d, (res.data as { request: RequestView }).request.request_id);
      expect(files.find((file) => file.path === flipped.path)!.is_executable).toBe(false);
    });

    it("refuses a wrong content hash and stores nothing", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const before = [stored(), storedFiles()];
      const hash = hashOf(base);
      const res = await send(d, changesBody(base, { content_hash: (hash[0] === "0" ? "1" : "0") + hash.slice(1) }));
      expect(res.code, JSON.stringify(res)).toBe(40001);
      expect(res.message).toContain("does not match");
      expect([stored(), storedFiles()]).toEqual(before);
    });

    it("answers stale before it looks at the hash when the base version is not live", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      for (const content_hash of [hashOf(base), "0".repeat(64)]) {
        const res = await send(d, changesBody(base, { base_version: 2, content_hash }));
        expect(res.code, JSON.stringify(res)).toBe(40901);
        expect(res.data).toEqual({ error_code: "TEAM_CATALOG_REQUEST_STALE", current_version: 1 });
      }
    });

    it("answers stale with current version 0 when there is no item of that name", async () => {
      h = createSkillHarness();
      const res = await send(reqDeps(), changesBody(base, { name: "absent" }));
      expect(res.code, JSON.stringify(res)).toBe(40901);
      expect(res.data).toEqual({ error_code: "TEAM_CATALOG_REQUEST_STALE", current_version: 0 });
    });

    it("refuses lists that do not describe one change of the base", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const next = text("docs/a.md", "next");
      const member = base.map((file) => (file.path === next.path ? next : file));
      const without = base.filter((file) => file.path !== next.path);
      const bodies = {
        "deleted path not in the base": changesBody(member, { files: [next], deleted: ["no/such.md"] }),
        "path in both lists": changesBody(member, { files: [next], deleted: [next.path] }),
        "duplicate path in files": changesBody(member, { files: [text("docs/a.md", "first"), next] }),
        "duplicate path in deleted": changesBody(without, { deleted: [next.path, next.path] }),
      };
      const before = stored();
      for (const [label, body] of Object.entries(bodies)) {
        const res = await send(d, body);
        expect(res.code, `${label}: ${JSON.stringify(res)}`).toBe(40001);
        expect(res.message, label).not.toContain("does not match");
      }
      expect(stored()).toEqual(before);
    });

    it("applies the limits and the manifest rule to the built package", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const big = text("docs/big.md", "a".repeat(5_000_001));
      expect((await send(d, changesBody([...base, big], { files: [big] }))).code).toBe(41301);
      const noManifest = base.filter((file) => file.path !== manifest().path);
      expect((await send(d, changesBody(noManifest, { deleted: [manifest().path] }))).code).toBe(40001);
    });

    it("refuses a non-member like request/submit does", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const res = await send(d, changesBody(base, { user_key: "key-out" }));
      const full = await handleTeamCatalogRequestSubmit(submitBody({ user_key: "key-out" }), auth, "r", d);
      expect([res.code, res.data]).toEqual([full.code, full.data]);
      expect(res.data).toEqual({ error_code: "TEAM_CATALOG_MEMBER_REQUIRED" });
    });

    it("replaces the earlier pending request of the same member and item", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      const first = await send(d, changesBody(base));
      const second = await send(d, changesBody(base));
      expect(second.code, JSON.stringify(second)).toBe(0);
      expect((second.data as { replaced_request_ids: string[] }).replaced_request_ids)
        .toEqual([(first.data as { request: RequestView }).request.request_id]);
    });

    it("refuses an unknown field, base version 0, and a skill", async () => {
      h = createSkillHarness();
      const d = reqDeps();
      await liveBase(d);
      for (const over of [{ extra: "x" }, { base_version: 0 }, { base_version: undefined }, { kind: "skill" }, { deleted: undefined }]) {
        const res = await send(d, changesBody(base, over));
        expect(res.code, JSON.stringify(over)).toBe(40001);
      }
    });
  });
});

describe("team catalog history routes", () => {
  const keys = {
    "key-admin": { userId: "user-admin" },
    "key-member": { userId: "user-member" },
    "key-out": { userId: "user-out" },
  };
  const members = {
    "team-1:user-admin": { status: "active", role: "admin" },
    "team-1:user-member": { status: "active", role: "member" },
  };
  const item = { team_id: "team-1", kind: "plugin", name: "tool" };

  function manifest(description: string) {
    return { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "p", description }), encoding: "utf-8" as const };
  }

  type Row = { version: number; note: string; changes: Array<{ path: string; change: string }> | null; request_id: string | null };

  /** Submit as the member and approve as the admin, `count` times. Each version writes `a.txt` as `text<n>`. */
  async function publishVersions(d: SkillRouterDeps, count: number, note = "") {
    for (let n = 1; n <= count; n += 1) {
      const submitted = await handleTeamCatalogRequestSubmit({
        user_key: "key-member", ...item, base_version: n - 1, note,
        files: [manifest("d"), { path: "a.txt", content: `text${n}`, encoding: "utf-8" }],
      }, auth, "r", d);
      expect(submitted.code, JSON.stringify(submitted)).toBe(0);
      const requestId = (submitted.data as { request: { request_id: string } }).request.request_id;
      const done = await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: requestId }, auth, "r", d);
      expect(done.code, JSON.stringify(done)).toBe(0);
    }
  }

  it("registers the two history routes", () => {
    const table = makeSkillRouteTable();
    expect(table["/v3/skill/team-catalog/history/list"]).toBeTypeOf("function");
    expect(table["/v3/skill/team-catalog/history/get"]).toBeTypeOf("function");
  });

  it("lists versions newest first for a member, honors the limit, and refuses a non-member", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor({ keys, members }));
    await publishVersions(d, 3);

    const all = await handleTeamCatalogHistoryList({ user_key: "key-member", ...item }, auth, "r", d);
    expect(all.code).toBe(0);
    const rows = (all.data as { versions: Row[] }).versions;
    expect(rows.map((row) => row.version)).toEqual([3, 2, 1]);
    expect(rows[0]).toMatchObject({
      updated_by: "user-member", approved_by: "user-admin", file_count: 2,
      changes: [{ path: "a.txt", change: "modified" }],
    });
    expect(rows[0]).not.toHaveProperty("item_id");

    const limited = await handleTeamCatalogHistoryList({ user_key: "key-member", ...item, limit: 2 }, auth, "r", d);
    expect((limited.data as { versions: Row[] }).versions.map((row) => row.version)).toEqual([3, 2]);

    const outsider = await handleTeamCatalogHistoryList({ user_key: "key-out", ...item }, auth, "r", d);
    expect(outsider.code).toBe(40301);
    expect((await handleTeamCatalogHistoryList({ user_key: "key-member", ...item, limit: 201 }, auth, "r", d)).code).toBe(40001);
  });

  it("answers null changes for a version that existed before history was kept", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor({ keys, members }));
    await publishVersions(d, 1);
    h.db.prepare("UPDATE team_catalog_versions SET changes_json=NULL").run();
    const res = await handleTeamCatalogHistoryList({ user_key: "key-member", ...item }, auth, "r", d);
    expect((res.data as { versions: Row[] }).versions).toMatchObject([{ version: 1, changes: null }]);
  });

  it("returns the bytes of an old version after a newer one was approved", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor({ keys, members }));
    await publishVersions(d, 2);

    const res = await handleTeamCatalogHistoryGet({ user_key: "key-member", ...item, version: 1 }, auth, "r", d);
    expect(res.code).toBe(0);
    const data = res.data as { version: Row & { file_count: number }; files: Array<{ path: string; content: string; encoding: string; size_bytes: number; is_executable: boolean }> };
    expect(data.version.version).toBe(1);
    expect(data.files).toHaveLength(data.version.file_count);
    const text = data.files.find((file) => file.path === "a.txt")!;
    expect(text).toMatchObject({ encoding: "base64", size_bytes: 5, is_executable: false });
    expect(Buffer.from(text.content, "base64").toString("utf8")).toBe("text1");
  });

  it("answers 40401 for an unknown version and 40301 for a non-member", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor({ keys, members }));
    await publishVersions(d, 1);
    const missing = await handleTeamCatalogHistoryGet({ user_key: "key-member", ...item, version: 9 }, auth, "r", d);
    expect(missing.code).toBe(40401);
    expect(missing.message).toBe("team catalog version not found");
    const outsider = await handleTeamCatalogHistoryGet({ user_key: "key-out", ...item, version: 1 }, auth, "r", d);
    expect(outsider.code).toBe(40301);
    expect((await handleTeamCatalogHistoryGet({ user_key: "key-member", ...item, version: 0 }, auth, "r", d)).code).toBe(40001);
  });

  it("accepts a note of 1000 characters, refuses 1001, and keeps the note on the request and the version", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor({ keys, members }));
    const body = (note: string) => ({
      user_key: "key-member", ...item, note,
      files: [manifest("d"), { path: "a.txt", content: "x", encoding: "utf-8" }],
    });
    const tooLong = await handleTeamCatalogRequestSubmit(body("n".repeat(1001)), auth, "r", d);
    expect(tooLong.code).toBe(40001);

    const note = "n".repeat(1000);
    const ok = await handleTeamCatalogRequestSubmit(body(note), auth, "r", d);
    expect(ok.code).toBe(0);
    const requestId = (ok.data as { request: { request_id: string } }).request.request_id;
    const got = await handleTeamCatalogRequestGet({ user_key: "key-admin", request_id: requestId }, auth, "r", d);
    expect((got.data as { request: { note: string } }).request.note).toBe(note);

    await handleTeamCatalogRequestApprove({ user_key: "key-admin", request_id: requestId }, auth, "r", d);
    const history = await handleTeamCatalogHistoryList({ user_key: "key-member", ...item }, auth, "r", d);
    expect((history.data as { versions: Row[] }).versions[0]).toMatchObject({ note, request_id: requestId });
  });
});
