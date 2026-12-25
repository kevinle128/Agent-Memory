/**
 * A team plugin package that arrives as one zip in parts: the part route, the submit that names the
 * upload, the limits, and the removal of unfinished parts.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync, type Zippable } from "fflate";

import { createSkillHarness, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { SkillCore } from "../core/skill/skill-core.js";
import { SkillResourceStore } from "../core/skill/skill-resource-store.js";
import { SkillVersioning } from "../core/skill/skill-versioning.js";
import { loadTeamCatalogFiles, teamCatalogContentHash, type TeamCatalogSourceFile } from "../core/skill/team-catalog.js";
import { SqliteSkillStore } from "../core/store/sqlite/skill-store.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import {
  handleTeamCatalogRequestGet,
  handleTeamCatalogRequestList,
  handleTeamCatalogRequestSubmit,
  handleTeamCatalogRequestUploadPart,
  makeSkillRouteTable,
  type SkillRouterDeps,
} from "./skill-handlers.js";

const PART = 256 * 1024;
const HOUR = 60 * 60 * 1000;
const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleTeamCatalogRequestSubmit>[1];

let h: SkillHarness | undefined;
let disposeExtra: (() => void) | undefined;
afterEach(() => {
  h?.dispose();
  h = undefined;
  disposeExtra?.();
  disposeExtra = undefined;
  vi.useRealTimers();
});

const users: Record<string, string> = { "key-member": "user-member", "key-member2": "user-member2", "key-out": "user-out" };
const activeMembers = new Set(["team-1:user-member", "team-2:user-member", "team-1:user-member2"]);

function deps(core: () => SkillCore = () => h!.core): SkillRouterDeps {
  return {
    getSkillCore: core,
    getMetadataService: async () => ({
      isConfiguredMemorySystemUserKey: () => false,
      verifyAuth: async (userKey: string) =>
        users[userKey] ? { user_id: users[userKey], user_type: "normal", username: users[userKey], created_at: 0 } : null,
      getTeamMember: async (teamId: string, userId: string) =>
        activeMembers.has(`${teamId}:${userId}`) ? { status: "active", role: "member" } : null,
      listTeamsByUser: async () => ({ items: [], total: 0 }),
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as SkillRouterDeps;
}

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

const MANIFEST = { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "tool", description: "d" }) };

/** A zip as the plugin makes it: the Unix mode of each entry carries the executable bit. */
function zipOf(files: Array<{ path: string; content: string | Uint8Array; is_executable?: boolean }>): Buffer {
  const entries: Zippable = {};
  for (const file of files) {
    const bytes = typeof file.content === "string" ? strToU8(file.content) : file.content;
    entries[file.path] = [bytes, { os: 3, attrs: ((file.is_executable ? 0o100755 : 0o100644) << 16) >>> 0 }];
  }
  return Buffer.from(zipSync(entries));
}

const smallZip = () => zipOf([MANIFEST, { path: "bin/run.sh", content: "echo hi\n", is_executable: true }]);

interface Upload {
  ref: { upload_id: string; total: number; size: number; sha256: string };
  parts: string[];
}

function cut(zip: Buffer, count = Math.ceil(zip.toString("base64").length / PART)): Upload {
  const text = zip.toString("base64");
  const width = Math.ceil(text.length / count);
  const parts = Array.from({ length: count }, (_, i) => text.slice(i * width, (i + 1) * width));
  return { ref: { upload_id: sha(`user-member:${sha(zip)}`), total: count, size: text.length, sha256: sha(zip) }, parts };
}

function partBody(upload: Upload, index: number, over: Record<string, unknown> = {}) {
  return { user_key: "key-member", team_id: "team-1", name: "tool", ...upload.ref, index, data: upload.parts[index], ...over };
}

/** The same call without `data`: it asks which parts the server holds. */
function probeBody(upload: Upload, over: Record<string, unknown> = {}) {
  const { data: _data, ...body } = partBody(upload, 0, over);
  return body;
}

const sendPart = (body: unknown, d = deps()) => handleTeamCatalogRequestUploadPart(body, auth, "r", d);

async function sendParts(upload: Upload, indexes = upload.parts.map((_, i) => i), over: Record<string, unknown> = {}, d = deps()) {
  for (const index of indexes) {
    const res = await sendPart(partBody(upload, index, over), d);
    expect(res.code, JSON.stringify(res)).toBe(0);
  }
}

function submit(upload: Upload, over: Record<string, unknown> = {}, d = deps()) {
  return handleTeamCatalogRequestSubmit(
    { user_key: "key-member", team_id: "team-1", kind: "plugin", name: "tool", zip_upload: upload.ref, ...over },
    auth, "r", d,
  );
}

function storedParts(db = h!.db): Array<{ user_id: string; team_id: string; upload_id: string; idx: number }> {
  return db.prepare("SELECT user_id, team_id, upload_id, idx FROM team_catalog_upload_parts ORDER BY user_id, team_id, upload_id, idx")
    .all() as Array<{ user_id: string; team_id: string; upload_id: string; idx: number }>;
}

const missing = (indexes: number[]) => ({ error_code: "TEAM_CATALOG_UPLOAD_PARTS_MISSING", missing: indexes });
const restart = { error_code: "TEAM_CATALOG_UPLOAD_PARTS_MISSING", restart: true };

/** A core with its own small package limits, on its own database. */
function limitedCore(maxResourceSizeBytes: number, maxSkillTotalBytes: number): { core: SkillCore; db: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), "team-catalog-parts-limit-"));
  const db = new DatabaseSync(join(dir, "skills.db"));
  const store = new SqliteSkillStore({ db, dimensions: 0 });
  store.init();
  const storage = new StorageAdapter(new LocalStorageBackend(join(dir, "files")));
  const resources = new SkillResourceStore({ storage, maxResourceSizeBytes, maxSkillTotalBytes });
  const versioning = new SkillVersioning({ store, resources, storage });
  disposeExtra = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { core: new SkillCore({ store, resources, versioning, getPromptMode: () => "code" }), db };
}

describe("a team plugin package sent in parts", () => {
  it("has its own route", () => {
    expect(makeSkillRouteTable()["/v3/skill/team-catalog/request/upload-part"]).toBeTypeOf("function");
  });

  it("stores the same request from the parts of a 737-file zip as from zip_base64", async () => {
    h = createSkillHarness();
    const files = [MANIFEST, ...Array.from({ length: 736 }, (_, i) => ({
      path: `skills/s${i % 40}/file-${i}.bin`, content: randomBytes(1024), is_executable: i % 97 === 0,
    }))];
    const zip = zipOf(files);
    const upload = cut(zip);
    expect(upload.parts.length).toBeGreaterThan(2);

    await sendParts(upload);
    const fromParts = await submit(upload);
    expect(fromParts.code, JSON.stringify(fromParts)).toBe(0);
    expect(storedParts()).toEqual([]);

    const fromText = await submit(upload, {
      user_key: "key-member2", zip_upload: undefined, zip_base64: zip.toString("base64"),
    });
    const stored = async (res: typeof fromText, userKey: string) => {
      const { request } = res.data as { request: { request_id: string; content_hash: string; file_count: number; total_bytes: number } };
      const got = await handleTeamCatalogRequestGet({ user_key: userKey, request_id: request.request_id }, auth, "r", deps());
      const { files: list } = got.data as { files: unknown[] };
      return { content_hash: request.content_hash, file_count: request.file_count, total_bytes: request.total_bytes, list };
    };
    const a = await stored(fromParts, "key-member");
    expect(a.file_count).toBe(737);
    expect(a).toEqual(await stored(fromText, "key-member2"));

    // The parts are gone, so a second submit of the same upload asks for all of them.
    const again = await submit(upload);
    expect(again.code).toBe(40901);
    expect(again.data).toEqual(missing(upload.parts.map((_, i) => i)));
  });

  it("keeps one row for a part that is sent twice", async () => {
    h = createSkillHarness();
    const upload = cut(smallZip(), 3);
    await sendParts(upload, [0, 1]);
    const repeat = await sendPart(partBody(upload, 1, { data: "AAAA" }));
    expect(repeat.data).toEqual({ have: [0, 1] });
    await sendParts(upload, [2]);
    expect(storedParts()).toHaveLength(3);
    expect((await submit(upload)).code).toBe(0);
  });

  it("names the missing part, keeps the others, and succeeds after that part arrives", async () => {
    h = createSkillHarness();
    const upload = cut(smallZip(), 5);
    await sendParts(upload, [0, 1, 3, 4]);
    const res = await submit(upload);
    expect(res.code).toBe(40901);
    expect(res.data).toEqual(missing([2]));
    expect(storedParts()).toHaveLength(4);
    await sendParts(upload, [2]);
    expect((await submit(upload)).code).toBe(0);
  });

  it.each<[string, Partial<Upload["ref"]>, Partial<Upload["ref"]>]>([
    ["the bytes do not have the named sha256", { sha256: "0".repeat(64) }, { sha256: "0".repeat(64) }],
    ["the joined text does not have the named size", { size: 8 }, { size: 8 }],
    ["the parts name another total", {}, { total: 4 }],
    ["the parts name another size", {}, { size: 8 }],
    ["the parts name another sha256", {}, { sha256: "0".repeat(64) }],
  ])("asks for a new start and deletes the upload when %s", async (_case, sent, named) => {
    h = createSkillHarness();
    const upload = cut(smallZip(), 3);
    await sendParts(upload, undefined, sent);
    const res = await submit({ ...upload, ref: { ...upload.ref, ...named } });
    expect(res.code).toBe(40901);
    expect(res.data).toEqual(restart);
    expect(storedParts()).toEqual([]);
  });

  it("joins only the parts of the caller's own user and team", async () => {
    h = createSkillHarness();
    const upload = cut(smallZip(), 2);
    await sendParts(upload);
    for (const other of [{ user_key: "key-member2" }, { team_id: "team-2" }]) {
      const res = await submit(upload, other);
      expect(res.code, JSON.stringify(other)).toBe(40901);
      expect(res.data).toEqual(missing([0, 1]));
    }
    expect(storedParts()).toHaveLength(2);
    // Parts of others under the same upload_id stay out of the zip, and the submit leaves them.
    await sendParts(upload, undefined, { user_key: "key-member2", data: "AAAA" });
    await sendParts(upload, undefined, { team_id: "team-2", data: "AAAA" });
    expect((await submit(upload)).code).toBe(0);
    expect(storedParts()).toHaveLength(4);
  });

  it.each<[string, Buffer, number]>([
    ["a file is over the file limit", zipOf([MANIFEST, { path: "big.txt", content: new Uint8Array(2_000) }]), 41301],
    ["the package is over the total limit", zipOf([MANIFEST, ...Array.from({ length: 400 }, (_, i) => ({ path: `f${i}`, content: new Uint8Array(1_000) }))]), 41301],
    ["there is no manifest", zipOf([{ path: "readme.md", content: "x" }]), 40001],
  ])("refuses a joined zip as it refuses zip_base64 and deletes the parts when %s", async (_case, zip, code) => {
    const { core, db } = limitedCore(1_000, 300_000);
    const d = deps(() => core);
    const upload = cut(zip, 1);
    await sendParts(upload, undefined, {}, d);
    const fromParts = await submit(upload, {}, d);
    const fromText = await submit(upload, { zip_upload: undefined, zip_base64: zip.toString("base64") }, d);
    expect(fromParts.code, JSON.stringify(fromParts)).toBe(code);
    expect([fromParts.code, fromParts.message]).toEqual([fromText.code, fromText.message]);
    expect(storedParts(db)).toEqual([]);
  });

  it("deletes the parts when the complete package is stale", async () => {
    h = createSkillHarness();
    const upload = cut(smallZip(), 2);
    await sendParts(upload);
    const res = await submit(upload, { base_version: 3 });
    expect(res.data).toMatchObject({ error_code: "TEAM_CATALOG_REQUEST_STALE" });
    expect(storedParts()).toEqual([]);
  });

  it("deletes the parts when the complete package meets the request limit", async () => {
    h = createSkillHarness();
    const zip = smallZip();
    for (let i = 0; i < 10; i++) {
      const res = await submit(cut(zip), { name: `tool-${i}`, zip_upload: undefined, zip_base64: zip.toString("base64") });
      expect(res.code, JSON.stringify(res)).toBe(0);
    }
    const upload = cut(zip, 2);
    await sendParts(upload);
    const res = await submit(upload);
    expect(res.data).toMatchObject({ error_code: "TEAM_CATALOG_REQUEST_LIMIT" });
    expect(storedParts()).toEqual([]);
  });

  it.each(["a request list of another user", "a part call of another upload", "a new store on the same database"])(
    "removes parts older than 24 hours on %s and keeps newer parts",
    async (event) => {
      let clock = 1_000_000_000;
      h = createSkillHarness({ coreOptions: { now: () => clock } });
      const old = cut(smallZip(), 2);
      const newer = cut(zipOf([MANIFEST]), 2);
      await sendParts(old);
      clock += 23 * HOUR;
      await sendParts(newer);
      clock += HOUR + 1;

      if (event === "a request list of another user") {
        const res = await handleTeamCatalogRequestList({ user_key: "key-member2" }, auth, "r", deps());
        expect(res.code, JSON.stringify(res)).toBe(0);
      } else if (event === "a part call of another upload") {
        await sendPart(probeBody(cut(zipOf([MANIFEST, { path: "x", content: "x" }])), { user_key: "key-member2" }));
      } else {
        const db = new DatabaseSync(h.db.location()!);
        new SqliteSkillStore({ db, dimensions: 0, now: () => clock }).init();
        db.close();
      }

      expect(storedParts().map((row) => row.upload_id)).toEqual([newer.ref.upload_id, newer.ref.upload_id]);
    },
  );

  it("has no timer: old parts stay and count against the user's cap until the next event", async () => {
    vi.useFakeTimers();
    h = createSkillHarness();
    const upload = cut(smallZip(), 2);
    await sendParts(upload);
    vi.advanceTimersByTime(48 * HOUR);
    expect(storedParts()).toHaveLength(2);
    const staged = upload.ref.size;
    const next = {
      user_id: "user-member", team_id: "team-1", upload_id: "f".repeat(64),
      idx: 0, total: 1, size: 4, sha256: "0".repeat(64), data: "AAAA", received_at: Date.now(),
    };
    expect(h.store.putTeamCatalogUploadPart(next, staged + 3)).toBe(false);
    expect(h.store.putTeamCatalogUploadPart(next, staged + 4)).toBe(true);
  });

  it("answers a probe with the parts that the caller holds, and stores nothing", async () => {
    h = createSkillHarness();
    const upload = cut(smallZip(), 4);
    expect((await sendPart(probeBody(upload))).data).toEqual({ have: [] });
    expect(storedParts()).toEqual([]);
    await sendParts(upload, [0, 1, 2]);
    expect((await sendPart(probeBody(upload))).data).toEqual({ have: [0, 1, 2] });
    expect((await sendPart(probeBody(upload, { user_key: "key-member2" }))).data).toEqual({ have: [] });
    expect(storedParts()).toHaveLength(3);
  });

  it("gives a probe and a part the same caller and member checks", async () => {
    h = createSkillHarness();
    const upload = cut(smallZip(), 2);
    for (const body of [probeBody(upload, { user_key: "key-out" }), partBody(upload, 0, { user_key: "key-out" })]) {
      const res = await sendPart(body);
      expect(res.data).toEqual({ error_code: "TEAM_CATALOG_MEMBER_REQUIRED" });
    }
    expect((await sendPart(probeBody(upload, { user_key: "key-unknown" }))).code).toBe(401);
    expect(storedParts()).toEqual([]);
  });

  it("refuses a part over the user's cap of 27 MB across all uploads, and stores nothing", async () => {
    h = createSkillHarness();
    const full = (id: string): Upload => ({
      ref: { upload_id: id.repeat(64), total: 54, size: 54 * PART, sha256: "0".repeat(64) },
      parts: Array.from({ length: 54 }, () => "A".repeat(PART)),
    });
    await sendParts(full("a"));
    await sendParts(full("b"), undefined, { team_id: "team-2" });
    const one: Upload = { ref: { upload_id: "c".repeat(64), total: 1, size: 4, sha256: "0".repeat(64) }, parts: ["AAAA"] };
    const res = await sendPart(partBody(one, 0));
    expect(res.code).toBe(41301);
    expect(storedParts()).toHaveLength(108);
    // A part that the server holds adds no bytes, and the cap of one user does not stop another.
    expect((await sendPart(partBody(full("a"), 0))).code).toBe(0);
    expect((await sendPart(partBody(one, 0, { user_key: "key-member2" }))).code).toBe(0);
  });

  it.each<[string, Record<string, unknown>]>([
    ["files and zip_upload", { files: [{ path: MANIFEST.path, content: MANIFEST.content, encoding: "utf-8" }] }],
    ["zip_base64 and zip_upload", { zip_base64: "UEs=" }],
    ["no package at all", { zip_upload: undefined }],
  ])("refuses a submit with %s", async (_case, over) => {
    h = createSkillHarness();
    expect((await submit(cut(smallZip()), over)).code).toBe(40001);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an index that is not below total", { index: 2 }],
    ["data over the part limit", { data: "A".repeat(PART + 1) }],
    ["empty data", { data: "" }],
    ["data that is not base64 text", { data: "é".repeat(4) }],
    ["an upload_id that is not 64 hex characters", { upload_id: "upload-1" }],
  ])("refuses a part with %s", async (_case, over) => {
    h = createSkillHarness();
    expect((await sendPart(partBody(cut(smallZip(), 2), 0, over))).code).toBe(40001);
    expect(storedParts()).toEqual([]);
  });

  it("refuses a total whose parts can exceed the package limit", async () => {
    // 600_000 bytes are 800_000 characters of base64: three parts fit, four do not.
    const { core, db } = limitedCore(1_000, 600_000);
    const d = deps(() => core);
    const upload = cut(smallZip(), 3);
    await sendParts(upload, [0], {}, d);
    for (const total of [4, 1_000_000_000]) {
      expect((await sendPart(partBody(upload, 0, { total }), d)).code).toBe(41301);
      expect((await sendPart(probeBody(upload, { total }), d)).code).toBe(41301);
      expect((await submit({ ...upload, ref: { ...upload.ref, total } }, {}, d)).code).toBe(41301);
    }
    expect(storedParts(db)).toHaveLength(1);
  });
});

describe("the zip that a plugin sends", () => {
  it("gives the same paths, bytes, executable bits and hash as the files input", async () => {
    const files: Array<{ path: string; content: string; is_executable?: boolean }> = [
      MANIFEST,
      { path: "bin/run.sh", content: "#!/bin/sh\necho hi\n", is_executable: true },
      { path: "docs/h\u01b0\u1edbng-d\u1eabn.md", content: "N\u1ed9i dung\n" },
      { path: "skills/a/b/c/SKILL.md", content: "nested" },
      { path: "skills/a/empty.txt", content: "" },
    ];
    const limits = { maxFileBytes: 1_000, maxTotalBytes: 10_000 };
    const explicit: TeamCatalogSourceFile[] = files.map((file) => ({ ...file, encoding: "utf-8" }));
    const fromFiles = await loadTeamCatalogFiles({ files: explicit }, limits);
    const fromZip = await loadTeamCatalogFiles({ zip_base64: zipOf(files).toString("base64") }, limits);

    const view = (list: typeof fromZip) =>
      list.map((f) => [f.path, f.bytes.toString("base64"), f.is_executable]).sort();
    expect(view(fromZip)).toEqual(view(fromFiles));
    expect(teamCatalogContentHash(fromZip)).toBe(teamCatalogContentHash(fromFiles));
  });
});
