/**
 * Team catalog routes: package hash, zip or files, permissions, and sqlite rows.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";

import { createSkillHarness, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { SkillCore } from "../core/skill/skill-core.js";
import { SkillResourceStore } from "../core/skill/skill-resource-store.js";
import { SkillVersioning } from "../core/skill/skill-versioning.js";
import { SqliteSkillStore } from "../core/store/sqlite/skill-store.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { PLUGIN_MANIFEST_PATHS } from "../core/skill/team-catalog.js";
import {
  handleTeamCatalogDelete,
  handleTeamCatalogGet,
  handleTeamCatalogList,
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
    const first = await handleTeamCatalogUpsert(upsertBody({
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

    const again = await handleTeamCatalogUpsert(upsertBody({
      description: "ignored while bytes match",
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
    await handleTeamCatalogUpsert(upsertBody(), auth, "r", d);
    const changed = upsertBody({
      files: [
        { path: "SKILL.md", content: "hello!", encoding: "utf-8" },
        { path: "scripts/run.sh", content: "echo hi\n", encoding: "utf-8", is_executable: true },
      ],
    });
    delete changed.description;
    const next = await handleTeamCatalogUpsert(changed, auth, "r", d);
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
    const saved = await handleTeamCatalogUpsert(extracted, auth, "r", d);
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
    const saved = await handleTeamCatalogUpsert(upsertBody({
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
    const missing = await handleTeamCatalogUpsert(upsertBody({
      files: [{ path: "README.md", content: "x", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(missing.code).toBe(40001);

    const traversal = zipSync({ "../SKILL.md": strToU8("hello") });
    const badZip = await handleTeamCatalogUpsert(upsertBody({
      files: undefined,
      zip_base64: Buffer.from(traversal).toString("base64"),
    }), auth, "r", d);
    expect(badZip.code).toBe(40001);

    const both = await handleTeamCatalogUpsert(upsertBody({
      zip_base64: Buffer.from(zipSync({ "SKILL.md": strToU8("hello") })).toString("base64"),
    }), auth, "r", d);
    expect(both.code).toBe(40001);

    const neither = await handleTeamCatalogUpsert(upsertBody({ files: undefined }), auth, "r", d);
    expect(neither.code).toBe(40001);
  });

  it("checks every plugin manifest path", async () => {
    h = createSkillHarness();
    const d = deps(serviceFor());
    for (const [index, path] of PLUGIN_MANIFEST_PATHS.entries()) {
      const ok = await handleTeamCatalogUpsert(upsertBody({
        kind: "plugin",
        name: `manifest-${index}`,
        files: [{ path, content: JSON.stringify({ name: "p", description: "plugin desc" }), encoding: "utf-8" }],
      }), auth, "r", d);
      expect(ok.code, path).toBe(0);
    }
    const bad = await handleTeamCatalogUpsert(upsertBody({
      kind: "plugin",
      name: "bad-plugin",
      files: [{ path: "plugin.json", content: "[]", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(bad.code).toBe(40001);
    const text = await handleTeamCatalogUpsert(upsertBody({
      kind: "plugin",
      name: "text-plugin",
      files: [{ path: ".cursor-plugin/plugin.json", content: "not-json", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(text.code).toBe(40001);
    const missing = await handleTeamCatalogUpsert(upsertBody({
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
    const saved = await handleTeamCatalogUpsert(upsertBody({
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

  it("allows an admin and a system admin, and refuses a member and a non-member", async () => {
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
    expect((await handleTeamCatalogUpsert(upsertBody(), auth, "r", d)).code).toBe(0);
    expect((await handleTeamCatalogUpsert(upsertBody({ user_key: "key-member", name: "other" }), auth, "r", d)).code).toBe(40301);
    expect((await handleTeamCatalogUpsert(upsertBody({ user_key: "key-out", name: "other" }), auth, "r", d)).code).toBe(40301);
    expect((await handleTeamCatalogUpsert(upsertBody({ user_key: "key-sys", name: "sys" }), auth, "r", d)).code).toBe(0);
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
    await handleTeamCatalogUpsert(upsertBody({
      team_id: "team-b", kind: "skill", name: "zeta", description: "z",
    }), auth, "r", d);
    await handleTeamCatalogUpsert(upsertBody({
      team_id: "team-a", kind: "skill", name: "alpha", description: "a",
    }), auth, "r", d);
    await handleTeamCatalogUpsert(upsertBody({
      team_id: "team-b", kind: "plugin", name: "alpha", description: "p",
      files: [{ path: "plugin.json", content: "{}", encoding: "utf-8" }],
    }), auth, "r", d);
    await handleTeamCatalogUpsert(upsertBody({
      team_id: "team-a", kind: "plugin", name: "alpha", description: "p2",
      files: [{ path: "plugin.json", content: "{\"name\":\"a\"}", encoding: "utf-8" }],
    }), auth, "r", d);
    await handleTeamCatalogUpsert(upsertBody({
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
    await handleTeamCatalogUpsert(upsertBody(), auth, "r", d);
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
      const saved = await handleTeamCatalogUpsert(upsertBody({
        files: [
          { path: "SKILL.md", content: "hello", encoding: "utf-8" },
          { path, content: "x", encoding: "utf-8" },
        ],
      }), auth, "r", d);
      expect(saved.code, path).toBe(40001);
    }
    const badFile = await handleTeamCatalogUpsert(upsertBody({
      files: [{ path: "SKILL.md", content: "%%%not-base64%%%", encoding: "base64" }],
    }), auth, "r", d);
    expect(badFile.code).toBe(40001);
    const badZip = await handleTeamCatalogUpsert(upsertBody({
      files: undefined,
      zip_base64: "%%%not-base64%%%",
    }), auth, "r", d);
    expect(badZip.code).toBe(40001);
  });

  it("returns 41301 when a file or a zip entry exceeds the resource limit", async () => {
    const core = limitedCatalogCore();
    const d = deps(serviceFor(), () => core);
    const saved = await handleTeamCatalogUpsert(upsertBody({
      files: [{ path: "SKILL.md", content: "12345", encoding: "utf-8" }],
    }), auth, "r", d);
    expect(saved.code).toBe(41301);
    const zipped = zipSync({ "SKILL.md": strToU8("12345") });
    const fromZip = await handleTeamCatalogUpsert(upsertBody({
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
    const saved = await handleTeamCatalogUpsert(
      upsertBody(),
      auth,
      "r",
      deps(serviceFor(), () => core),
    );
    expect(saved.code).toBe(50301);
  });

  it("returns 401 for a bad user key", async () => {
    h = createSkillHarness();
    const saved = await handleTeamCatalogUpsert(upsertBody(), auth, "r", deps(serviceFor({ keys: {} })));
    expect(saved.code).toBe(401);
  });
});
