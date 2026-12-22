/**
 * Copy of a teammate's skill: who may see and move a copy, the states it passes, and what happens to
 * the files. The handlers run on a real SkillCore with a sqlite store and a local file store.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSkillHarness, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { SKILL_COPY_CLOSED_LIST_MS, SKILL_COPY_READY_TTL_MS } from "../core/skill/skill-copy.js";
import { SkillCore } from "../core/skill/skill-core.js";
import type { SkillResourceStore } from "../core/skill/skill-resource-store.js";
import { LOCAL_SKILL_INVENTORY_DDL } from "../core/skill/skill-store-ddl.js";
import { SqliteSkillStore } from "../core/store/sqlite/skill-store.js";
import {
  handleSkillCopyClose,
  handleSkillCopyGet,
  handleSkillCopyList,
  handleSkillCopyRequest,
  handleSkillCopySend,
  handleTeamSkillsList,
  makeSkillRouteTable,
  type SkillHandler,
  type SkillRouterDeps,
} from "./skill-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<SkillHandler>[1];
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

/** user-an and user-binh share team-1. user-old shares only an archived team, user-gone left team-1. */
const USERS: Record<string, { username: string; display_name?: string }> = {
  "user-an": { username: "an", display_name: "An" },
  "user-binh": { username: "binh" },
  "user-out": { username: "out" },
  "user-gone": { username: "gone" },
  "user-old": { username: "old" },
};

let members: Record<string, Record<string, string>>;
let archived: Set<string>;
let h: SkillHarness;
let clock: number;
let online: Set<string>;
let nudges: string[];
let logs: string[];

beforeEach(() => {
  members = {
    "team-1": { "user-an": "active", "user-binh": "active", "user-gone": "removed" },
    "team-2": { "user-out": "active" },
    "team-old": { "user-binh": "active", "user-old": "active" },
  };
  archived = new Set(["team-old"]);
  clock = 1_000_000;
  online = new Set();
  nudges = [];
  logs = [];
  h = createSkillHarness({ coreOptions: { now: () => clock } });
});
afterEach(() => h.dispose());

const meta = {
  isConfiguredMemorySystemUserKey: () => false,
  verifyAuth: async (key: string) => {
    const userId = key.replace("key-", "user-");
    return USERS[userId] ? { user_id: userId, user_type: "normal", username: USERS[userId]!.username, created_at: 0 } : null;
  },
  getTeamMember: async (teamId: string, userId: string) => {
    const status = members[teamId]?.[userId];
    return status ? { status, role: "member" } : null;
  },
  listTeamsByUser: async (userId: string, page: { limit: number; offset: number }) => {
    const all = Object.keys(members)
      .filter((teamId) => members[teamId]![userId])
      .map((team_id) => ({ team_id, status: archived.has(team_id) ? "archived" : "active" }));
    return { items: all.slice(page.offset, page.offset + 1), total: all.length };
  },
  listTeamMembers: async (teamId: string, page: { limit: number; offset: number }) => {
    const all = Object.entries(members[teamId] ?? {}).map(([user_id, status]) => ({ user_id, status }));
    return { items: all.slice(page.offset, page.offset + 1), total: all.length };
  },
  getUserById: async (userId: string) => USERS[userId] ?? null,
};

function deps(over: Partial<SkillRouterDeps> = {}): SkillRouterDeps {
  const log = (message: unknown) => { logs.push(String(message)); };
  return {
    getSkillCore: () => h.core,
    getMetadataService: async () => meta,
    logger: { info: log, warn: log, error: log, debug: log },
    isMachineOnline: (userId: string, machineId: string) => online.has(`${userId}/${machineId}`),
    nudgeMachine: (userId: string, machineId: string) => { nudges.push(`${userId}/${machineId}`); },
    ...over,
  } as unknown as SkillRouterDeps;
}

type Reply = { code: number; message?: string; data?: any };
const call = async (handler: SkillHandler, body: unknown, d = deps()): Promise<Reply> =>
  (await handler(body, auth, "req-1", d)) as Reply;

function report(
  userId: string,
  machineId: string,
  skills: Array<{ name: string; hash?: string; harness?: "claude" | "codex"; source?: "user" | "project" | "third_party_plugin" }>,
) {
  h.core.replaceLocalSkillInventory({
    user_id: userId,
    machine_id: machineId,
    items: skills.map((skill) => ({
      harness: skill.harness ?? "claude",
      source: skill.source ?? "user",
      name: skill.name,
      root_kind: `${skill.harness ?? "claude"}_user`,
      relative_path: `${skill.name}/SKILL.md`,
      content_hash: skill.hash ?? HASH_A,
    })),
  });
}

const teamSkills = async (key = "key-binh") => (await call(handleTeamSkillsList, { user_key: key })).data.items as any[];

async function inventoryId(name: string): Promise<number> {
  return (await teamSkills()).find((skill) => skill.name === name).inventory_id;
}

const request = (id: number, key = "key-binh", machine = "binh-pc") =>
  call(handleSkillCopyRequest, { user_key: key, inventory_id: id, machine_id: machine });

const file = (path: string, content = `content of ${path}`) => ({ path, content, encoding: "utf-8" as const });
const skillFiles = () => [file("SKILL.md", "---\nname: notes\n---\n"), file("scripts/run.sh", "echo hi\n")];

const send = (copyId: string, over: Record<string, unknown> = {}) =>
  call(handleSkillCopySend, {
    user_key: "key-an", copy_id: copyId, machine_id: "an-laptop",
    ...("reason" in over ? {} : { files: skillFiles() }), ...over,
  });
const get = (copyId: string, key = "key-binh", machine = "binh-pc") =>
  call(handleSkillCopyGet, { user_key: key, copy_id: copyId, machine_id: machine });
const close = (copyId: string, result: string, over: Record<string, unknown> = {}) =>
  call(handleSkillCopyClose, { user_key: "key-binh", copy_id: copyId, machine_id: "binh-pc", result, ...over });
const list = async (key = "key-binh", machine = "binh-pc") =>
  (await call(handleSkillCopyList, { user_key: key, machine_id: machine })).data.items as any[];

const storedFiles = async (copyId: string) =>
  (await (h.core as unknown as { resources: SkillResourceStore }).resources.listResources(copyId, 1)).length;

/** A waiting copy of An's skill for Binh. */
async function waitingCopy(): Promise<string> {
  report("user-an", "an-laptop", [{ name: "notes" }]);
  return (await request(await inventoryId("notes"))).data.copy_id;
}

describe("team skills list", () => {
  it("shows personal skills of active teammates only, with no path or machine id", async () => {
    report("user-an", "an-laptop", [
      { name: "notes" },
      { name: "secret-project", source: "project" },
      { name: "vendor", source: "third_party_plugin" },
    ]);
    report("user-binh", "binh-pc", [{ name: "mine" }]);
    report("user-out", "out-pc", [{ name: "other-team" }]);
    report("user-gone", "gone-pc", [{ name: "left" }]);
    report("user-old", "old-pc", [{ name: "archived" }]);

    const items = await teamSkills();

    expect(items).toEqual([{
      inventory_id: expect.any(Number), owner_user_id: "user-an", owner_name: "An", name: "notes",
      content_hash: HASH_A, harness: "claude", online: false, reported_at_ms: expect.any(Number),
    }]);
    expect(JSON.stringify(items)).not.toContain("SKILL.md");
    expect(JSON.stringify(items)).not.toContain("an-laptop");
  });

  it("makes one entry of one owner's copies of a name and hash, and keeps the online machine", async () => {
    report("user-an", "an-laptop", [{ name: "notes" }, { name: "notes", harness: "codex" }, { name: "deploy" }]);
    report("user-an", "an-desktop", [{ name: "notes" }, { name: "deploy", hash: HASH_B }]);
    online.add("user-an/an-desktop");
    const chosen = await teamSkills();
    expect(chosen.map((s) => [s.name, s.content_hash, s.online])).toEqual([
      ["deploy", HASH_A, false], ["deploy", HASH_B, true], ["notes", HASH_A, true],
    ]);

    const notes = chosen.find((s) => s.name === "notes");
    await request(notes.inventory_id);
    expect(nudges).toEqual(["user-an/an-desktop"]);
  });

  it("answers 50301 when the store cannot keep copies", async () => {
    const core = new SkillCore({ store: {} } as never);
    const reply = await call(handleTeamSkillsList, { user_key: "key-binh" }, deps({ getSkillCore: () => core }));
    expect(reply.code).toBe(50301);
  });
});

describe("skill copy access", () => {
  it("refuses a request for a skill the caller cannot see", async () => {
    report("user-an", "an-laptop", [{ name: "notes" }, { name: "secret-project", source: "project" }]);
    report("user-binh", "binh-pc", [{ name: "mine" }]);
    const rows = h.core.listTeamSkillEntries(["user-an", "user-binh"]);
    const notes = rows.find((r) => r.name === "notes")!.inventory_id;
    const mine = rows.find((r) => r.name === "mine")!.inventory_id;
    const project = h.core.listLocalSkillInventory({ user_id: "user-an" }).find((r) => r.source === "project")!.inventory_id;

    for (const reply of [
      await request(notes, "key-out", "out-pc"),
      await request(notes, "key-gone", "gone-pc"),
      await request(notes, "key-old", "old-pc"),
      await request(mine),
      await request(project),
      await request(999_999),
    ]) {
      expect(reply.code).toBe(40401);
      expect(reply.data).toMatchObject({ error_code: "SKILL_COPY_NOT_FOUND" });
    }
    expect(await list("key-an", "an-laptop")).toEqual([]);
  });

  it("refuses a skill folder that the owner has deleted since", async () => {
    report("user-an", "an-laptop", [{ name: "notes" }]);
    const id = await inventoryId("notes");
    report("user-an", "an-laptop", []);
    expect((await request(id)).code).toBe(40401);
  });

  it("lets only the owner machine send and only the requester machine get and close", async () => {
    const copyId = await waitingCopy();

    expect((await send(copyId, { machine_id: "an-desktop" })).code).toBe(40401);
    expect((await send(copyId, { user_key: "key-binh", machine_id: "binh-pc" })).code).toBe(40401);
    expect((await send("skcp-unknown00000")).code).toBe(40401);
    expect((await send(copyId)).code).toBe(0);

    expect((await get(copyId, "key-an", "an-laptop")).code).toBe(40401);
    expect((await get(copyId, "key-binh", "binh-laptop")).code).toBe(40401);
    expect((await get(copyId, "key-out", "out-pc")).code).toBe(40401);
    expect((await close(copyId, "installed", { user_key: "key-an", machine_id: "an-laptop" })).code).toBe(40401);
    expect((await close(copyId, "installed", { machine_id: "binh-laptop" })).code).toBe(40401);
    expect((await get(copyId)).code).toBe(0);
  });

  it("hides the owner's live state from a requester who left the team", async () => {
    online.add("user-an/an-laptop");
    const copyId = await waitingCopy();
    expect(await list()).toMatchObject([{ owner_online: true }]);

    members["team-1"]!["user-binh"] = "removed";
    expect(await list()).toMatchObject([{ copy_id: copyId, owner_online: false }]);
    expect((await close(copyId, "cancelled")).data).toMatchObject({ status: "cancelled", owner_online: false });
  });

  it("gives nothing to a member who left the team, and still lets them cancel", async () => {
    const copyId = await waitingCopy();
    members["team-1"]!["user-binh"] = "removed";
    expect(await list("key-an", "an-laptop")).toEqual([]);
    expect((await send(copyId)).code).toBe(40401);

    members["team-1"]!["user-binh"] = "active";
    await send(copyId);
    members["team-1"]!["user-binh"] = "removed";
    expect((await get(copyId)).code).toBe(40401);
    expect((await close(copyId, "cancelled")).code).toBe(0);
    expect(await storedFiles(copyId)).toBe(0);
  });
});

describe("skill copy states", () => {
  it("keeps one open row for a repeated request and nudges the owner", async () => {
    report("user-an", "an-laptop", [{ name: "notes" }]);
    const id = await inventoryId("notes");
    const first = await request(id);
    const second = await request(id);

    expect(first.data).toMatchObject({ role: "requester", status: "waiting", name: "notes", owner_name: "An", owner_online: false });
    expect(second.data.copy_id).toBe(first.data.copy_id);
    expect(first.data).not.toHaveProperty("relative_path");
    expect(JSON.stringify(first.data)).not.toContain("an-laptop");
    expect(nudges).toEqual(["user-an/an-laptop", "user-an/an-laptop"]);
    expect(await list()).toHaveLength(1);

    const [work] = await list("key-an", "an-laptop");
    expect(work).toMatchObject({
      role: "owner", copy_id: first.data.copy_id, requester_name: "binh",
      harness: "claude", root_kind: "claude_user", relative_path: "notes/SKILL.md",
    });
  });

  it("keeps one open copy when the same skill of the owner is chosen from another machine", async () => {
    report("user-an", "an-laptop", [{ name: "notes" }]);
    report("user-an", "an-desktop", [{ name: "notes" }]);
    online.add("user-an/an-laptop");
    const first = (await request(await inventoryId("notes"))).data.copy_id;
    online.delete("user-an/an-laptop");
    online.add("user-an/an-desktop");
    const second = (await request(await inventoryId("notes"))).data.copy_id;

    expect(second).toBe(first);
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM skill_copies").get()).toEqual({ c: 1 });
  });

  it("delivers the files, records the sent hash, and reports installed", async () => {
    const copyId = await waitingCopy();
    online.add("user-an/an-laptop");
    nudges = [];

    const sent = await send(copyId);
    expect(sent.data).toMatchObject({ status: "ready", role: "owner" });
    expect(nudges).toEqual(["user-binh/binh-pc"]);
    expect(await list("key-an", "an-laptop")).toEqual([]);

    const got = await get(copyId);
    const sentHash = createHash("sha256").update("---\nname: notes\n---\n").digest("hex");
    expect(got.data.copy).toMatchObject({ status: "ready", requested_hash: HASH_A, sent_hash: sentHash, owner_online: true });
    expect(got.data.files.map((f: any) => [f.path, Buffer.from(f.content, "base64").toString()])).toEqual([
      ["SKILL.md", "---\nname: notes\n---\n"], ["scripts/run.sh", "echo hi\n"],
    ]);

    expect((await close(copyId, "installed")).data.status).toBe("installed");
    expect(await storedFiles(copyId)).toBe(0);
    expect((await get(copyId)).code).toBe(40902);
    expect(await list()).toMatchObject([{ status: "installed" }]);
  });

  it("answers a repeated send with success and keeps the first files", async () => {
    const copyId = await waitingCopy();
    await send(copyId);
    const again = await send(copyId, { files: [file("SKILL.md", "second")] });

    expect(again.code).toBe(0);
    const files = (await get(copyId)).data.files;
    expect(files).toHaveLength(2);
    expect(Buffer.from(files[0].content, "base64").toString()).toBe("---\nname: notes\n---\n");
  });

  it("keeps the files of one send when two sends run at once", async () => {
    const copyId = await waitingCopy();
    const other = "---\nname: notes\n---\nsecond\n";
    const replies = await Promise.all([send(copyId), send(copyId, { files: [file("SKILL.md", other)] })]);

    expect(replies.map((r) => r.code)).toEqual([0, 0]);
    const got = (await get(copyId)).data;
    const skillMd = Buffer.from(got.files[0].content, "base64").toString();
    expect(got.copy.sent_hash).toBe(createHash("sha256").update(skillMd).digest("hex"));
    expect(got.files).toHaveLength(skillMd === other ? 1 : 2);
    expect(await storedFiles(copyId)).toBe(got.files.length);
  });

  it("refuses a send that comes after a cancel", async () => {
    const copyId = await waitingCopy();
    await close(copyId, "cancelled");
    const late = await send(copyId);

    expect(late.code).toBe(40902);
    expect(late.data).toMatchObject({ error_code: "SKILL_COPY_STATE_INVALID", status: "cancelled" });
    expect(await storedFiles(copyId)).toBe(0);
  });

  it("repeats a close as a success and refuses a different end", async () => {
    const copyId = await waitingCopy();
    await send(copyId);
    expect((await close(copyId, "kept_existing")).code).toBe(0);
    expect((await close(copyId, "kept_existing")).data.status).toBe("kept_existing");
    expect((await close(copyId, "installed")).code).toBe(40902);
  });

  it("cannot install a copy whose files never came", async () => {
    const copyId = await waitingCopy();
    expect((await close(copyId, "installed")).code).toBe(40902);
    expect((await close(copyId, "kept_existing")).code).toBe(40902);
    expect((await close(copyId, "failed", { reason: "install_failed" })).data).toMatchObject({ status: "failed", reason: "install_failed" });
  });

  it("stores the reason the owner could not send", async () => {
    const copyId = await waitingCopy();
    nudges = [];
    const failed = await send(copyId, { reason: "secret_found" });

    expect(failed.data).toMatchObject({ status: "failed" });
    expect(nudges).toEqual(["user-binh/binh-pc"]);
    expect(await list()).toMatchObject([{ status: "failed", reason: "secret_found" }]);
    expect((await send(copyId, { reason: "secret_found" })).code).toBe(0);
    expect((await send(copyId, { reason: "not_found" })).code).toBe(40902);
    expect((await send(copyId, { files: skillFiles(), reason: "not_found" })).code).toBe(40001);
    expect((await send(copyId, { files: undefined })).code).toBe(40001);
  });

  it("expires a ready copy after 30 days, and lets a waiting one wait", async () => {
    const ready = await waitingCopy();
    await send(ready);
    report("user-an", "an-laptop", [{ name: "notes" }, { name: "deploy" }]);
    clock += 1;
    const waiting = (await request(await inventoryId("deploy"))).data.copy_id;

    clock += SKILL_COPY_READY_TTL_MS - 1;
    expect((await list()).map((c) => c.status)).toEqual(["ready", "waiting"]);

    clock += 2;
    const rows = await list();
    expect(rows.find((c) => c.copy_id === ready)).toMatchObject({ status: "failed", reason: "expired" });
    expect(rows.find((c) => c.copy_id === waiting)).toMatchObject({ status: "waiting" });
    expect(await storedFiles(ready)).toBe(0);

    clock += SKILL_COPY_CLOSED_LIST_MS + 1;
    expect((await list()).map((c) => c.copy_id)).toEqual([waiting]);
  });

  it("opens a new copy after the last one ended", async () => {
    const first = await waitingCopy();
    await close(first, "cancelled");
    const second = (await request(await inventoryId("notes"))).data.copy_id;
    expect(second).not.toBe(first);
  });
});

describe("skill copy files", () => {
  it.each([
    ["no SKILL.md", [file("run.sh")], 40001],
    ["a path out of the folder", [file("SKILL.md"), file("../up.txt")], 40001],
    ["an absolute path", [file("SKILL.md"), file("/etc/passwd")], 40001],
    ["a backslash path", [file("SKILL.md"), file("a\\b")], 40001],
    ["a .env file", [file("SKILL.md"), file("config/.env.local")], 40001],
    ["a private key file", [file("SKILL.md"), file("keys/server.pem")], 40001],
    ["a credentials file", [file("SKILL.md"), file("credentials.json")], 40001],
    ["a stored git login", [file("SKILL.md"), file(".git-credentials")], 40001],
    ["a stored database login", [file("SKILL.md"), file("db/.pgpass")], 40001],
    ["a file over the size limit", [file("SKILL.md"), file("big.bin", "x".repeat(5_000_001))], 41301],
  ])("refuses %s and leaves the copy waiting", async (_name, files, code) => {
    const copyId = await waitingCopy();
    const reply = await send(copyId, { files });

    expect(reply.code).toBe(code);
    expect(await list()).toMatchObject([{ status: "waiting" }]);
    expect(await storedFiles(copyId)).toBe(0);
    expect(logs.join("\n")).not.toMatch(/up\.txt|passwd|\.env|server\.pem|credentials|big\.bin/);
  });

  it("drops bytes that a stopped send left, when the copy fails", async () => {
    const copyId = await waitingCopy();
    const resources = (h.core as unknown as { resources: SkillResourceStore }).resources;
    await resources.writeResource(copyId, 1, { path: "left-over", content: "x", encoding: "utf-8" });

    await send(copyId, { reason: "not_found" });
    expect(await storedFiles(copyId)).toBe(0);
  });

  it("tries again to delete files that could not be deleted", async () => {
    const copyId = await waitingCopy();
    await send(copyId);
    const resources = (h.core as unknown as { resources: SkillResourceStore }).resources;
    const broken = vi.spyOn(resources, "removeResource").mockRejectedValue(new Error("disk"));
    await close(copyId, "cancelled");
    expect(await storedFiles(copyId)).toBe(2);

    broken.mockRestore();
    await list();
    expect(await storedFiles(copyId)).toBe(0);
  });

  it.each(["installed", "kept_existing", "cancelled", "failed"])("drops the files when a copy ends as %s", async (result) => {
    const copyId = await waitingCopy();
    await send(copyId);
    expect(await storedFiles(copyId)).toBeGreaterThan(0);

    await close(copyId, result);
    expect(await storedFiles(copyId)).toBe(0);
  });
});

describe("skill copy without a device service", () => {
  it("leaves the request waiting with the owner offline", async () => {
    report("user-an", "an-laptop", [{ name: "notes" }]);
    const d = deps({ isMachineOnline: undefined, nudgeMachine: undefined });
    const id = (await call(handleTeamSkillsList, { user_key: "key-binh" }, d)).data.items[0].inventory_id;
    const reply = await call(handleSkillCopyRequest, { user_key: "key-binh", inventory_id: id, machine_id: "binh-pc" }, d);
    expect(reply.data).toMatchObject({ status: "waiting", owner_online: false });
  });

  it("does not fail a request when the nudge throws", async () => {
    report("user-an", "an-laptop", [{ name: "notes" }]);
    const d = deps({ nudgeMachine: () => { throw new Error("socket gone"); } });
    const reply = await call(handleSkillCopyRequest, { user_key: "key-binh", inventory_id: await inventoryId("notes"), machine_id: "binh-pc" }, d);
    expect(reply.code).toBe(0);
  });
});

describe("skill copy routes and store", () => {
  it("are all in the route table and refuse an unknown user key", async () => {
    const table = makeSkillRouteTable();
    const bodies: Record<string, unknown> = {
      "/v3/skill/team-skills/list": {},
      "/v3/skill/skill-copy/request": { inventory_id: 1, machine_id: "m" },
      "/v3/skill/skill-copy/list": { machine_id: "m" },
      "/v3/skill/skill-copy/send": { copy_id: "c", machine_id: "m", reason: "not_found" },
      "/v3/skill/skill-copy/get": { copy_id: "c", machine_id: "m" },
      "/v3/skill/skill-copy/close": { copy_id: "c", machine_id: "m", result: "cancelled" },
    };
    for (const [route, body] of Object.entries(bodies)) {
      const reply = await call(table[route]!, { user_key: "key-nobody", ...(body as object) });
      expect([route, reply.code]).toEqual([route, 401]);
    }
  });

  it("adds the table to an existing database and keeps its rows", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(LOCAL_SKILL_INVENTORY_DDL);
    db.prepare(
      `INSERT INTO local_skill_inventory (
         user_id, machine_id, harness, source, name, root_kind, relative_path, content_hash, reported_at_ms, present
       ) VALUES ('u', 'm', 'cursor', 'user', 'demo', 'cursor_user', 'demo/SKILL.md', '${HASH_A}', 4, 1)`,
    ).run();

    new SqliteSkillStore({ db, dimensions: 0 }).init();
    new SqliteSkillStore({ db, dimensions: 0 }).init();

    expect(db.prepare("SELECT COUNT(*) AS c FROM skill_copies").get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT name FROM local_skill_inventory").all()).toEqual([{ name: "demo" }]);
    db.close();
  });

  it("keeps one open row when the same source is inserted twice", async () => {
    const copyId = await waitingCopy();
    const [row] = h.core.listTeamSkillEntries(["user-an"]);
    const again = h.core.requestSkillCopy({ source: row!, requester_user_id: "user-binh", requester_machine_id: "binh-pc" });
    expect(again.copy_id).toBe(copyId);
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM skill_copies").get()).toEqual({ c: 1 });
  });
});
