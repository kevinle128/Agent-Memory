/** The read routes of skill loads: who may read them, and which skill and version a load is. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { SkillResourceStore } from "../core/skill/skill-resource-store.js";
import { teamCatalogContentHash, teamCatalogFileKey } from "../core/skill/team-catalog.js";
import { DeviceCaptureService, l0Id } from "../device-capture/service.js";
import { detectSkillLoads, skillBodyText, skillTextSha, type SkillLoad } from "../device-capture/skill-loads.js";
import { DeviceCaptureStore } from "../device-capture/store.js";
import { httpRequest, httpResponse } from "../device-capture/test-support.js";
import { deviceIdOf } from "../device-logins/identity.js";
import { SkillSuggestionStore } from "../skill-suggestions/store.js";
import { createGroupTable, GroupStore } from "../skill-judge/group-store.js";
import { knownProblems, problemCounts } from "../skill-judge/group-uses.js";
import { makeSkillLoadRouteTable, resolver } from "./skill-load-handlers.js";

const AUTH = { serviceId: "default", apiKey: "key" };
const T0 = Date.parse("2026-12-09T04:00:00Z");

/** Team members by key; `gone` left the team, `outside` never was in it. */
const USERS: Record<string, { role?: string; status?: string; userType?: string }> = {
  admin: { role: "admin", status: "active" },
  ana: { role: "member", status: "active" },
  ben: { role: "member", status: "active" },
  owner: {},
  gone: { role: "member", status: "removed" },
  outside: {},
  root: { userType: "system_admin" },
};

let dir: string;
let store: DeviceCaptureStore;
let h: SkillHarness;
/** The visibility and owner of each Core skill's asset. */
let assets: Record<string, { visibility: string; owner: string }>;
let turnNo = 0;

/** A start of Core over the same folder, with the sessions file switched on or off. */
function open(sessionsFile: boolean) {
  store = new DeviceCaptureStore(path.join(dir, "capture.db"), { sessionsFile });
  store.init();
  store.enableSkillLoads(T0);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "skill-load-routes-"));
  open(true);
  h = createSkillHarness();
  assets = {};
});
afterEach(() => {
  store.close();
  h.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const meta = {
  isConfiguredMemorySystemUserKey: () => false,
  verifyAuth: async (key: string) => (USERS[key] ? { user_id: key, user_type: USERS[key].userType ?? "normal" } : null),
  getTeamMember: async (teamId: string, userId: string) => (teamId === "team-1" && USERS[userId]?.status ? USERS[userId] : null),
  getTeamById: async () => ({ owner_user_id: "owner" }),
  getAssetById: async (id: string) => (assets[id] ? { visibility: assets[id].visibility, owner_user_id: assets[id].owner } : null),
  checkAssetPermission: async ({ user_id, asset_id }: { user_id: string; asset_id: string }) => ({
    allowed: !!assets[asset_id] && (assets[asset_id].owner === user_id || assets[asset_id].visibility === "team"),
  }),
};

async function call(route: "session" | "skill", body: unknown) {
  const handler = makeSkillLoadRouteTable()[`/v3/session-history/skill-loads/${route}`]!;
  return (await handler(body, AUTH, "r", { getSkillLoadStore: () => store, getSkillCore: () => h.core, getMetadataService: async () => meta })) as { code: number; data: any };
}

const load = (over: Partial<SkillLoad> = {}): SkillLoad => ({ itemKey: "s1.0", callId: null, how: "body", name: "alpha", path: "/home/u1/.claude/skills/alpha/SKILL.md", partial: false, edited: false, sha256: null, ts: T0 + 1000, ...over });

/** One stored turn of a user with its loads; returns its session id. */
function turn(userId: string, loads: SkillLoad[], o: { teamId?: string; sessionId?: string; tool?: string; endedAt?: number; stream?: string } = {}): string {
  const turnId = `t${++turnNo}`;
  const sessionId = o.sessionId ?? `sess-${turnId}`;
  store.connection().prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, team_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1, ?)")
    .run(deviceIdOf(userId, "machine-a"), o.stream ?? "s1", turnId, userId, sessionId, o.tool ?? "claude", o.endedAt ?? T0 + 1000, o.teamId ?? "team-1");
  expect(store.setTimeline(store.turnsOf(userId, 1, 0, { turnId })[0]!, [], undefined, loads)).toBeUndefined();
  return sessionId;
}

const session = (userKey: string, userId: string, sessionId: string, teamId = "team-1") => call("session", { user_key: userKey, team_id: teamId, user_id: userId, session_id: sessionId });
const ofSkill = (userKey: string, skill: unknown, teamId = "team-1") => call("skill", { user_key: userKey, team_id: teamId, skill });

/** A team skill with three versions; `bodies[n]` is the body of version n + 1. */
async function coreSkill(name: string, visibility = "team", owner = "ana") {
  const bodies = ["First.", "Second.", "Third."];
  const ids = { team_id: "team-1", agent_id: "agent-1", user_id: owner };
  const made = await h.core.create({ ...ids, name, content: skillMd(name, bodies[0]) });
  for (const [i, body] of bodies.slice(1).entries()) await h.core.update({ ...ids, skill_id: made.skill_id, expected_version: i + 1, content: skillMd(name, body) });
  assets[made.skill_id] = { visibility, owner };
  return { id: made.skill_id, bodies };
}

describe("loads of one session", () => {
  it("are for a team admin, the team owner and a system admin only", async () => {
    const s = turn("ana", [load()]);
    for (const key of ["admin", "owner", "root"]) expect((await session(key, "ana", s)).code).toBe(0);
    for (const key of ["ana", "ben", "gone", "outside"]) expect((await session(key, "ana", s)).code).toBe(403);
    expect((await session("nobody", "ana", s)).code).toBe(401);
    expect((await session("admin", "ana", s, "team-2")).code).toBe(403);
  });

  it("show the loads of both streams, with their turn's fields and what is not recorded", async () => {
    const s = turn("ana", [load()], { sessionId: "sess-x" });
    turn("ana", [load({ name: "beta", path: null, how: "skill_call", callId: "c1" })], { sessionId: "sess-x", stream: "s2", tool: "codex" });
    const { data } = await session("admin", "ana", s);
    expect(data.loads.map((l: any) => [l.name, l.stream_id, l.harness, l.skill.kind, l.version])).toEqual([["alpha", "s1", "claude", "unknown", "unknown"], ["beta", "s2", "codex", "unknown", "unknown"]]);
    expect(data.loads[0]).toMatchObject({ session_id: "sess-x", user_id: "ana", item_key: "s1.0", how: "body", partial: false, edited: false, project: null, ts: new Date(T0 + 1000).toISOString() });
    expect(data.recording_since).toBe(new Date(T0).toISOString());
    expect(data).not.toHaveProperty("no_record_before");
    expect(data.not_recorded).toEqual(["claude_subagent_loads"]);
  });

  it("are still read with the sessions file switched off, and say that new loads are not recorded", async () => {
    const skill = await coreSkill("alpha");
    const s = turn("ana", [load({ sha256: skillTextSha(skill.bodies[2]!) })]);
    store.close();
    open(false);
    for (const { data } of [await session("admin", "ana", s), await ofSkill("admin", { kind: "core", skill_id: skill.id })]) {
      expect(data.loads.map((l: any) => l.name)).toEqual(["alpha"]);
      expect(data.not_recorded).toEqual(["claude_subagent_loads", "loads_while_capture_sessions_file_off"]);
    }
  });

  it("say that there is no record of a session that began before the start", async () => {
    const s = turn("ana", [], { sessionId: "old", endedAt: T0 - 1000 });
    expect((await session("admin", "ana", s)).data).toMatchObject({ loads: [], no_record_before: new Date(T0).toISOString() });
  });
});

describe("the skill and version of a load", () => {
  it("is the Core version whose body the Claude text equals; a partial read is unknown", async () => {
    const skill = await coreSkill("alpha");
    const s = turn("ana", [
      load({ sha256: skillTextSha(skill.bodies[2]!) }),
      load({ itemKey: "s2.0", how: "read", sha256: skillTextSha(skillMd("alpha", skill.bodies[1])) }),
      load({ itemKey: "s3.0", how: "read", partial: true }),
      load({ itemKey: "s4.0", sha256: skillTextSha("Some other text.") }),
    ]);
    const { data } = await session("admin", "ana", s);
    const core = { kind: "core", skill_id: skill.id };
    expect(data.loads.map((l: any) => [l.skill, l.version])).toEqual([[core, 3], [core, 2], [{ kind: "unknown" }, "unknown"], [{ kind: "unknown" }, "unknown"]]);
  });

  it("is not the private synced copy of another person that holds the same text", async () => {
    const content = skillMd("alpha", "Mine.");
    const { skill_id } = await h.core.receiveSyncedSkill({
      user_id: "ben", team_id: "team-1", machine_id: "machine-a", harness: "claude", root_kind: "claude_user",
      relative_path: "alpha/SKILL.md",
      folder_hash: teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(content), is_executable: false }]),
      files: [{ path: "SKILL.md", content, encoding: "utf-8" }],
    }, { ownerOf: async () => "ben", listOf: async () => [] });
    assets[skill_id!] = { owner: "ben", visibility: "private" };
    const s = turn("ana", [load({ how: "read", sha256: skillTextSha(content) })]);

    const { data } = await session("admin", "ana", s);

    expect(data.loads.map((l: any) => l.skill)).toEqual([{ kind: "unknown" }]);
  });

  it("is the local skill of the same user, machine and home folder", async () => {
    const hash = skillTextSha("# local\n");
    h.core.replaceLocalSkillInventory({ user_id: "ana", machine_id: "machine-a", items: [{ harness: "codex", source: "user", name: "local-notes", root_kind: "codex_user", relative_path: "local-notes/SKILL.md", content_hash: hash }] });
    const mine = { kind: "local", user_id: "ana", machine_id: "machine-a", harness: "codex", root_kind: "codex_user", relative_path: "local-notes/SKILL.md" };
    const read = (over: Partial<SkillLoad>) => load({ how: "read", name: "local-notes", path: "/home/u1/.codex/skills/local-notes/SKILL.md", ...over });
    const s = turn("ana", [
      read({ sha256: hash }),
      read({ itemKey: "s2.0", partial: true }),
      read({ itemKey: "s3.0", sha256: hash, path: "/work/repo/plugins/local-notes/SKILL.md" }),
      // A project copy of the same name is not the skill of the home folder.
      read({ itemKey: "s4.0", sha256: hash, path: "/work/repo/.codex/skills/local-notes/SKILL.md" }),
    ], { tool: "codex" });
    const { data } = await session("admin", "ana", s);
    const unknown = [{ kind: "unknown" }, "unknown"];
    expect(data.loads.map((l: any) => [l.skill, l.version])).toEqual([[mine, hash], [mine, "unknown"], unknown, unknown]);

    expect((await ofSkill("ana", mine)).data).toMatchObject({ total: 2, flagged: 0 });
    expect((await ofSkill("admin", mine)).data.loads).toHaveLength(2);
    expect((await ofSkill("ben", mine)).code).toBe(403);
  });

  it("has the hash of a complete Codex or Antigravity read as its version, also when the inventory lists another one", async () => {
    h.core.replaceLocalSkillInventory({ user_id: "ana", machine_id: "machine-a", items: [{ harness: "codex", source: "user", name: "local-notes", root_kind: "codex_user", relative_path: "local-notes/SKILL.md", content_hash: skillTextSha("the latest file") }] });
    const older = skillTextSha("an older file");
    const read = (over: Partial<SkillLoad>) => load({ how: "read", name: "local-notes", path: "/home/u1/.codex/skills/local-notes/SKILL.md", sha256: older, ...over });
    const versions = async (tool: string, loads: SkillLoad[]) => (await session("admin", "ana", turn("ana", loads, { tool }))).data.loads.map((l: any) => [l.skill.kind, l.version]);
    expect(await versions("codex", [read({}), read({ itemKey: "s2.0", partial: true, sha256: null })])).toEqual([["local", older], ["local", "unknown"]]);
    expect(await versions("agy", [read({}), read({ itemKey: "s2.0", partial: true, sha256: null })])).toEqual([["local", older], ["local", "unknown"]]);
    // A Claude read is not named by that rule: it has a version only when the inventory lists the same hash.
    expect(await versions("claude", [read({})])).toEqual([["local", "unknown"]]);
  });

  it("is the project skill only in the workspace whose hash the inventory lists", async () => {
    const workspace = "/work/repo";
    const relative_path = `ws-${skillTextSha(workspace).slice(0, 12)}/build-steps/SKILL.md`;
    h.core.replaceLocalSkillInventory({ user_id: "ana", machine_id: "machine-a", items: [{ harness: "claude", source: "project", name: "build-steps", root_kind: "claude_project", relative_path, content_hash: skillTextSha("x") }] });
    const read = (itemKey: string, at: string) => load({ itemKey, how: "read", name: "build-steps", path: `${at}/.claude/skills/build-steps/SKILL.md` });
    const s = turn("ana", [read("s1.0", workspace), read("s2.0", "/work/other")]);
    const { data } = await session("admin", "ana", s);
    expect(data.loads.map((l: any) => l.skill.kind)).toEqual(["local", "unknown"]);
  });

  it("is the team plugin skill and catalog version whose file the text equals", async () => {
    const publish = async (body: string, extra: string) => {
      const existing = h.core.listTeamCatalog(["team-1"], "plugin")[0];
      const files = [
        { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "kit", version: extra }), encoding: "utf-8" as const },
        { path: "skills/alpha/SKILL.md", content: skillMd("alpha", body), encoding: "utf-8" as const },
      ];
      const { request } = await h.core.submitTeamCatalogRequest({ team_id: "team-1", kind: "plugin", name: "kit", description: "kit", base_version: existing?.version ?? 0, submitted_by: "admin", files: files as never });
      await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "admin" });
    };
    await publish("First.", "1");
    await publish("Second.", "2");
    await publish("Second.", "3");
    const pluginPath = "/home/u1/.claude/plugins/cache/team/kit/1.0.0/skills/alpha/SKILL.md";
    const s = turn("ben", [load({ path: pluginPath, sha256: skillTextSha("First.") }), load({ itemKey: "s2.0", path: pluginPath, sha256: skillTextSha("Second."), edited: true })]);
    const { data } = await session("admin", "ben", s);
    const item = h.core.listTeamCatalog(["team-1"], "plugin")[0]!;
    const key = { kind: "team_plugin", item_id: item.item_id, path: "skills/alpha/SKILL.md" };
    // Two versions hold the second text, so which of them was loaded is not known.
    expect(data.loads.map((l: any) => [l.skill, l.version])).toEqual([[key, 1], [key, "unknown"]]);
    expect((await ofSkill("ana", key)).data).toMatchObject({ loads: [], total: 2, flagged: 1 });
  });
});

const publishPlugin = async (name: string, body: string) => {
  const files = [
    { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name, version: "1" }), encoding: "utf-8" as const },
    { path: "skills/alpha/SKILL.md", content: skillMd("alpha", body), encoding: "utf-8" as const },
  ];
  const { request } = await h.core.submitTeamCatalogRequest({ team_id: "team-1", kind: "plugin", name, description: name, base_version: 0, submitted_by: "admin", files: files as never });
  await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "admin" });
};
describe("a load that more than one stored skill can be", () => {
  /** An inventory row whose folder matches the loaded path, so a path match is possible too. */
  const listLocally = (root_kind: string, harness: "claude" | "codex" | "agy", relative_path: string) =>
    h.core.replaceLocalSkillInventory({ user_id: "ana", machine_id: "machine-a", items: [{ harness, source: "user", name: "alpha", root_kind, relative_path, content_hash: skillTextSha("x") }] });
  const resolved = async (path: string, sha256: string, over: Partial<SkillLoad> = {}, tool = "claude") =>
    (await session("admin", "ana", turn("ana", [load({ path, sha256, ...over })], { tool }))).data.loads.map((l: any) => [l.skill.kind, l.version]);

  const PATHS = [
    ["a Claude plugin cache", "/home/u1/.claude/plugins/cache/team/kit/1.0.0/skills/alpha/SKILL.md"],
    ["an Antigravity plugin folder", "/home/u1/.gemini/config/plugins/kit/skills/alpha/SKILL.md"],
    ["a repository", "/work/repo/.claude/skills/alpha/SKILL.md"],
  ] as const;

  it.each(PATHS)("is unknown when a Core skill and a team plugin skill hold the text, loaded from %s", async (_, path) => {
    const skill = await coreSkill("alpha");
    await publishPlugin("kit", skill.bodies[0]!);
    expect(await resolved(path, skillTextSha(skill.bodies[0]!))).toEqual([["unknown", "unknown"]]);
  });

  it("is unknown when two Core skills with the same name hold the text and one plugin skill does too", async () => {
    const skill = await coreSkill("alpha");
    await h.core.create({ team_id: "team-1", agent_id: "agent-2", user_id: "ben", name: "alpha", content: skillMd("alpha", skill.bodies[0]) });
    await publishPlugin("kit", skill.bodies[0]!);
    expect(await resolved(PATHS[0][1], skillTextSha(skill.bodies[0]!))).toEqual([["unknown", "unknown"]]);
  });

  it("is not given to a local skill when two stored skills hold its text", async () => {
    await publishPlugin("kit", "Shared.");
    await publishPlugin("tools", "Shared.");
    listLocally("claude_user", "claude", "alpha/SKILL.md");
    expect(await resolved("/home/u1/.claude/skills/alpha/SKILL.md", skillTextSha("Shared."))).toEqual([["unknown", "unknown"]]);
  });

  it("is the stored skill whose text it is, before the local skill whose path it is", async () => {
    const skill = await coreSkill("alpha");
    listLocally("claude_user", "claude", "alpha/SKILL.md");
    const path = "/home/u1/.claude/skills/alpha/SKILL.md";
    expect(await resolved(path, skillTextSha(skill.bodies[1]!))).toEqual([["core", 2]]);
    await publishPlugin("kit", "Plugin only.");
    expect(await resolved(path, skillTextSha("Plugin only."))).toEqual([["team_plugin", 1]]);
    expect(await resolved(path, skillTextSha("In no stored skill."))).toEqual([["local", "unknown"]]);
  });

  it("is unknown when two Core skills with the same name hold the text, also when the path is in the inventory", async () => {
    const skill = await coreSkill("alpha");
    await h.core.create({ team_id: "team-1", agent_id: "agent-2", user_id: "ben", name: "alpha", content: skillMd("alpha", skill.bodies[0]) });
    listLocally("claude_user", "claude", "alpha/SKILL.md");
    expect(await resolved("/home/u1/.claude/skills/alpha/SKILL.md", skillTextSha(skill.bodies[0]!))).toEqual([["unknown", "unknown"]]);
  });

  it("is found by reading only the skill file of that folder, in the plugins that hold it", async () => {
    const publish = async (name: string, folder: string, body: string, release: string) => {
      const existing = h.core.listTeamCatalog(["team-1"], "plugin").find((i) => i.name === name);
      const files = [
        { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name, version: release }), encoding: "utf-8" as const },
        { path: `skills/${folder}/SKILL.md`, content: skillMd(folder, body), encoding: "utf-8" as const },
        { path: `skills/${folder}/notes.md`, content: "notes", encoding: "utf-8" as const },
      ];
      const { request } = await h.core.submitTeamCatalogRequest({ team_id: "team-1", kind: "plugin", name, description: name, base_version: existing?.version ?? 0, submitted_by: "admin", files: files as never });
      await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "admin" });
    };
    for (const n of [1, 2, 3, 4, 5]) await publish(`other-${n}`, `beta-${n}`, "Other.", "1");
    await publish("kit", "alpha", "Old.", "1");
    await publish("kit", "alpha", "New.", "2");
    await publish("tools", "alpha", "Tools.", "1");
    await coreSkill("gamma");
    const items = new Map(h.core.listTeamCatalog(["team-1"], "plugin").map((i) => [i.item_id, i.name]));
    const reads = vi.spyOn(SkillResourceStore.prototype, "readResource");
    const versions = vi.spyOn(h.core, "listVersions");

    expect(await resolved("/work/repo/.claude/skills/alpha/SKILL.md", skillTextSha("Old."))).toEqual([["team_plugin", 1]]);
    expect(reads.mock.calls.map(([id, version]) => `${items.get(id)}@${version}`).sort()).toEqual(["kit@1", "kit@2", "tools@1"]);
    expect(new Set(reads.mock.calls.map((c) => c[2]))).toEqual(new Set([teamCatalogFileKey("skills/alpha/SKILL.md")]));
    // A Core skill of another folder is not read either.
    expect(versions).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("is the one plugin skill with the text, also when the path does not name the plugin", async () => {
    await publishPlugin("kit", "Plugin only.");
    expect(await resolved("/work/repo/.claude/skills/alpha/SKILL.md", skillTextSha("Plugin only."))).toEqual([["team_plugin", 1]]);
  });
});

describe("a Claude skill body, from the request to the read route", () => {
  it("is found by the timeline, stored with the turn and read with the version whose body it is", async () => {
    const skill = await coreSkill("release-steps");
    const service = new DeviceCaptureService({
      store,
      sink: { upsert: async () => undefined, deleteIds: async () => undefined },
      resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
      afterL0: async () => undefined,
      now: () => T0 + 10_000,
      log: { info: () => undefined, warn: () => undefined },
    });
    const { exchanges } = JSON.parse(readFileSync(new URL("../device-capture/__fixtures__/skill-loads-claude-body.json", import.meta.url), "utf8")) as { exchanges: { messages: unknown[]; reply: unknown[] }[] };
    const rows = exchanges.flatMap((x, i) => {
      const common = { t: T0, ex: `e${i}`, tool: "claude" as const, agent: "ag1", pid: null };
      return [
        { ...common, seq: i * 2 + 1, kind: "req", raw: httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 100, messages: x.messages }).toString("base64") },
        { ...common, seq: i * 2 + 2, kind: "res", status: 200, raw: httpResponse(200, JSON.stringify({ content: x.reply }), { type: "application/json" }).toString("base64") },
      ];
    });
    await service.ingest({ deviceId: "dev-a", userId: "ana" }, {
      batch_id: "b1", stream_id: "s1", from_seq: 1, to_seq: rows.length, rows,
      turns: [{ turn_id: "body-turn", session_id: "sess-body", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: rows.length, ended_at: T0 + 1000, injected: null }],
    });
    await service.settle();

    const key = { kind: "core", skill_id: skill.id };
    expect((await session("admin", "ana", "sess-body")).data.loads).toEqual([
      expect.objectContaining({ skill: key, version: 3, how: "body", name: "release-steps", path: "/home/u1/.claude/skills/release-steps/SKILL.md", call_id: "tu1", partial: false, edited: false }),
    ]);
    expect((await ofSkill("ana", key)).data).toMatchObject({ total: 1, flagged: 0 });
  });
});

describe("loads of one skill", () => {
  it("give a member their own loads and the totals of the team, and an admin all of them", async () => {
    const skill = await coreSkill("alpha");
    const sha256 = skillTextSha(skill.bodies[0]!);
    turn("ana", [load({ sha256 })]);
    turn("ben", [load({ sha256, edited: true })]);
    turn("ben", [load({ sha256, name: "other", path: "/home/u1/.claude/skills/other/SKILL.md" })]);
    const key = { kind: "core", skill_id: skill.id };
    const ana = (await ofSkill("ana", key)).data;
    expect([ana.loads.map((l: any) => l.user_id), ana.total, ana.flagged]).toEqual([["ana"], 2, 1]);
    const admin = (await ofSkill("admin", key)).data;
    expect([admin.loads.map((l: any) => l.user_id), admin.total, admin.flagged]).toEqual([["ana", "ben"], 2, 1]);
    expect(admin).not.toHaveProperty("uses");
  });

  it("show a private skill to its owner and the admins only", async () => {
    const skill = await coreSkill("alpha", "private", "ana");
    const sha256 = skillTextSha(skill.bodies[0]!);
    turn("ana", [load({ sha256 })]);
    turn("ben", [load({ sha256 })]);
    const key = { kind: "core", skill_id: skill.id };
    expect((await ofSkill("ben", key)).code).toBe(403);
    expect((await ofSkill("ana", key)).data).toMatchObject({ total: 1, flagged: 0 });
    expect((await ofSkill("admin", key)).data.loads).toHaveLength(2);
  });

  it("give nothing to a person outside the team or who left it", async () => {
    const skill = await coreSkill("alpha");
    turn("gone", [load({ sha256: skillTextSha(skill.bodies[0]!) })]);
    const key = { kind: "core", skill_id: skill.id };
    for (const who of ["gone", "outside", "root"]) expect((await ofSkill(who, key)).code).toBe(403);
    expect((await ofSkill("ana", key, "team-2")).code).toBe(403);
  });

  it("refuse a field that the request does not have", async () => {
    expect((await ofSkill("ana", { kind: "core", skill_id: "x", name: "alpha" })).code).toBe(400);
  });
});

describe("an unknown skill", () => {
  it("is not found, whatever its kind", async () => {
    expect((await ofSkill("admin", { kind: "core", skill_id: "skl_none" })).code).toBe(404);
    expect((await ofSkill("admin", { kind: "team_plugin", item_id: "none", path: "skills/a/SKILL.md" })).code).toBe(404);
  });
});

// ── the judgements of the uses ──

interface JudgedRow {
  status?: string;
  reason?: string;
  goal?: string | null;
  follow?: string | null;
  model?: string | null;
  source?: string | null;
  note?: string | null;
  evidence?: unknown[];
  teamId?: string;
  replaced?: boolean;
  label?: string;
}

let rowNo = 0;

/** One stored turn with one load, and the judgement row of that load. */
function use(userId: string, over: Partial<SkillLoad>, row: JudgedRow = {}, o: Parameters<typeof turn>[2] = {}) {
  new SkillSuggestionStore(store.connection()).init({ judge: true });
  const sessionId = turn(userId, [load(over)], o);
  const at = { deviceId: deviceIdOf(userId, "machine-a"), streamId: o.stream ?? "s1", turnId: `t${turnNo}` };
  judge(userId, sessionId, at, over.itemKey ?? "s1.0", row);
  return { sessionId, ...at };
}

function judge(userId: string, sessionId: string, at: { deviceId: string; streamId: string; turnId: string }, itemKey: string, row: JudgedRow) {
  const taskId = `task-${++rowNo}`;
  const db = store.connection();
  db.prepare("INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind) VALUES (?, ?, ?, ?, ?, ?, '[]', 'done', 'work')")
    .run(taskId, row.teamId ?? "team-1", userId, sessionId, sessionId, row.label ?? "Release the build");
  const judged = (row.status ?? "judged") === "judged";
  db.prepare(`INSERT INTO skill_use_judgements (team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, task_id, digest, status, reason,
      goal, follow, note, evidence, source_name, model, thinking, prompt_version, judged_at, tokens_in, tokens_out, replaced_at, next_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'digest', ?, ?, ?, ?, ?, ?, ?, ?, 'medium', 'prompt-1', ?, 100, 10, ?, 0)`)
    .run(
      row.teamId ?? "team-1", userId, sessionId, at.deviceId, at.streamId, at.turnId, itemKey, taskId, row.status ?? "judged", row.reason ?? "",
      row.goal === undefined ? (judged ? "yes" : null) : row.goal, row.follow === undefined ? (judged ? "full" : null) : row.follow,
      row.note === undefined ? (judged ? `note of ${userId}` : null) : row.note, row.evidence ? JSON.stringify(row.evidence) : null,
      row.source === undefined ? "Invented source" : row.source,
      row.model === undefined ? "model-a" : row.model, judged ? T0 + 5000 : null, row.replaced ? T0 + 6000 : null,
    );
}

/** The message rows of a turn as the capture wrote them, in the given order of their places in the turn. */
function messages(at: { deviceId: string; streamId: string; turnId: string }, sessionId: string, order: number[]) {
  for (const index of order) {
    store.connection().prepare("INSERT INTO device_capture_turn_l0 (device_id, stream_id, turn_id, l0_id) VALUES (?, ?, ?, ?)")
      .run(at.deviceId, at.streamId, at.turnId, l0Id(at.deviceId, at.streamId, sessionId, at.turnId, index));
  }
}

const first = (at: { deviceId: string; streamId: string; turnId: string }, sessionId: string) => l0Id(at.deviceId, at.streamId, sessionId, at.turnId, 0);

async function teamSkill(visibility = "team") {
  const skill = await coreSkill("alpha", visibility);
  return { key: { kind: "core", skill_id: skill.id }, v1: skillTextSha(skill.bodies[0]!), v2: skillTextSha(skill.bodies[1]!) };
}

const counts = (over: Record<string, unknown> = {}) => ({ full: 0, broken: 0, not_used: 0, follow_unknown: 0, goal_yes: 0, goal_no: 0, goal_unknown: 0, score: null, goal_share: null, models: [], ...over });

describe("the judgement on a load", () => {
  it("is on the first load of a use, with the task, the model and the message of each cited item", async () => {
    const { v1 } = await teamSkill();
    const at = use("ana", { sha256: v1 }, {
      goal: "no", follow: "broken", label: "Release 0.12",
      evidence: [{ key: "k-1", deviceId: deviceIdOf("ana", "machine-a"), streamId: "s1", turnId: "t-none" }],
    });
    messages(at, at.sessionId, [2, 0, 1]);
    store.connection().prepare("UPDATE skill_use_judgements SET problem_step = ?, problem_text = 'no such command', correction = 'k-2'").run(JSON.stringify({ id: "S4", line: "Build the image" }));
    // A second load of the same use has no row of its own.
    store.connection().prepare("INSERT INTO device_capture_skill_loads SELECT device_id, stream_id, turn_id, 's2.0', call_id, how, skill_name, skill_path, partial, edited, sha256, loaded_at + 1 FROM device_capture_skill_loads").run();

    const { data } = await session("admin", "ana", at.sessionId);
    expect(data.loads[0].judgement).toEqual({
      status: "judged", reason: null, task_label: "Release 0.12", goal: "no", follow: "broken", note: "note of ana",
      problem: { step: { id: "S4", line: "Build the image" }, text: "no such command" }, correction: "k-2",
      evidence: [{ item_key: "k-1", message_id: null }], source_name: "Invented source", model: "model-a", thinking: "medium", prompt_version: "prompt-1", judged_at: new Date(T0 + 5000).toISOString(),
    });
    expect(data.loads.map((l: any) => l.message_id)).toEqual([first(at, at.sessionId), first(at, at.sessionId)]);
    expect(data.loads[1]).not.toHaveProperty("judgement");
    expect(JSON.stringify(data)).not.toMatch(/tokens|digest|base_url|api_key|source_id/);
  });

  it("gives the name of the source of a stopped use, and none of a waiting use or without a stored name", async () => {
    const of = async (row: JudgedRow) => {
      const at = use("ana", {}, row);
      return (await session("admin", "ana", at.sessionId)).data.loads[0].judgement.source_name;
    };
    expect(await of({ status: "stopped", reason: "timeout" })).toBe("Invented source");
    expect(await of({ status: "waiting" })).toBeNull();
    expect(await of({ source: null })).toBeNull();
    expect(await of({ source: "" })).toBeNull();
  });

  it("gives the first message of the turn of a cited item, whatever the order of the stored messages", async () => {
    const { v1 } = await teamSkill();
    const cited = use("ana", { sha256: v1 }, { status: "waiting" });
    messages(cited, cited.sessionId, [1, 0]);
    const at = use("ana", { sha256: v1 }, { evidence: [{ key: "k-1", deviceId: cited.deviceId, streamId: cited.streamId, turnId: cited.turnId }] }, { sessionId: cited.sessionId, stream: "s2" });

    const { data } = await session("admin", "ana", at.sessionId);
    expect(data.loads.map((l: any) => l.message_id).filter(Boolean)).toEqual([first(cited, cited.sessionId)]);
    expect(data.loads.find((l: any) => l.stream_id === "s2")).toMatchObject({ message_id: null, judgement: { evidence: [{ item_key: "k-1", message_id: first(cited, cited.sessionId) }] } });
  });

  it("is null for a turn whose first message is not stored", async () => {
    const at = use("ana", {});
    messages(at, at.sessionId, [1]);
    expect((await session("admin", "ana", at.sessionId)).data.loads[0].message_id).toBeNull();
  });

  it("says why a use waits, without the answer fields and the place in the code", async () => {
    const at = use("ana", {}, { status: "waiting", reason: "internal_error TypeError at store.ts:1" });
    const { data } = await session("admin", "ana", at.sessionId);
    expect(data.loads[0].judgement).toMatchObject({ status: "waiting", reason: "internal_error", goal: null, follow: null, note: null, model: null, judged_at: null, evidence: [] });
  });

  it("is not there for a replaced row, for the row of another team, or without the table", async () => {
    const plain = turn("ana", [load()]);
    expect((await session("admin", "ana", plain)).data.loads[0]).not.toHaveProperty("judgement");
    const replaced = use("ana", {}, { replaced: true });
    const other = use("ana", {}, { teamId: "team-2" });
    for (const at of [replaced, other]) expect((await session("admin", "ana", at.sessionId)).data.loads[0]).not.toHaveProperty("judgement");
  });

  it("gives a member the notes of their own uses only", async () => {
    const { key, v1 } = await teamSkill();
    use("ana", { sha256: v1 });
    use("ben", { sha256: v1 }, { source: "Source of ben" });
    const mine = (await ofSkill("ana", key)).data;
    expect(mine.loads.map((l: any) => [l.judgement.note, l.judgement.source_name])).toEqual([["note of ana", "Invented source"]]);
    expect(JSON.stringify(mine)).not.toMatch(/note of ben|Source of ben/);
    expect(mine.score).toMatchObject({ full: 2 });
  });
});

describe("the score of a skill", () => {
  it("is a number from 5 judged uses, and leaves out unknown, replaced, waiting and edited ones", async () => {
    const { key, v1 } = await teamSkill();
    for (const follow of ["full", "full", "full", "broken"]) use("ana", { sha256: v1 }, { follow });
    use("ana", { sha256: v1 }, { follow: "unknown", goal: "unknown", reason: "no_skill_text", model: null });
    use("ana", { sha256: v1 }, { replaced: true, model: "model-old" });
    use("ana", { sha256: v1 }, { status: "waiting", model: "model-waiting" });
    use("ana", { sha256: v1, edited: true }, { model: "model-edited" });
    expect((await ofSkill("admin", key)).data.score).toMatchObject({ full: 3, broken: 1, follow_unknown: 1, goal_yes: 4, goal_unknown: 1, score: null, goal_share: 1, models: ["model-a"] });

    use("ana", { sha256: v1 }, { follow: "not_used", goal: "no", model: "model-b" });
    expect((await ofSkill("admin", key)).data.score).toMatchObject({ full: 3, broken: 1, not_used: 1, score: 60, goal_share: 0.8, models: ["model-a", "model-b"] });
  });

  it("counts a use with an unknown version for the skill and for no version", async () => {
    const skill = await coreSkill("alpha");
    // The first body is now the text of versions 1 and 4, so a load of it names no version.
    await h.core.update({ team_id: "team-1", agent_id: "agent-1", user_id: "ana", skill_id: skill.id, expected_version: 3, content: skillMd("alpha", skill.bodies[0]) });
    use("ana", { sha256: skillTextSha(skill.bodies[0]!) });
    use("ana", { sha256: skillTextSha(skill.bodies[1]!) });
    use("ana", { sha256: skillTextSha(skill.bodies[2]!) }, { follow: "broken", model: "model-b" });
    const { score } = (await ofSkill("admin", { kind: "core", skill_id: skill.id })).data;
    expect(score).toMatchObject({ full: 2, broken: 1, models: ["model-a", "model-b"] });
    expect(score.versions).toEqual([
      { version: 2, ...counts({ full: 1, goal_yes: 1, goal_share: 1, models: ["model-a"] }) },
      { version: 3, ...counts({ broken: 1, goal_yes: 1, goal_share: 1, models: ["model-b"] }) },
    ]);
  });

  it("counts for a member what the member may count, with the models of those uses", async () => {
    const own = await teamSkill("private");
    use("ana", { sha256: own.v1 });
    use("ben", { sha256: own.v1 }, { model: "model-of-ben" });
    expect((await ofSkill("ana", own.key)).data.score).toMatchObject({ full: 1, models: ["model-a"] });
    expect((await ofSkill("admin", own.key)).data.score).toMatchObject({ full: 2, models: ["model-a", "model-of-ben"] });
  });

  it("lets other work of Core run while it reads a long list of loads", async () => {
    const { key, v1 } = await teamSkill();
    for (let i = 0; i < 250; i++) turn("ana", [load({ sha256: v1 })]);
    let other = false;
    setImmediate(() => (other = true));
    const { data } = await ofSkill("admin", key);
    expect(other).toBe(true);
    expect(data.loads).toHaveLength(250);
  });

  it("gives the last five weeks, and counts from a time on request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = T0 + 40 * 86_400_000;
    vi.setSystemTime(now);
    const { key, v1 } = await teamSkill();
    const daysAgo = (n: number) => now - n * 86_400_000;
    for (const n of [1, 8, 30, 39]) use("ana", { sha256: v1, ts: daysAgo(n) });
    const all = (await ofSkill("admin", key)).data.score;
    expect(all.full).toBe(4);
    expect(all.weeks.map((w: any) => [w.from, w.to, w.full])).toEqual([4, 3, 2, 1, 0].map((n, i) => [new Date(daysAgo((n + 1) * 7)).toISOString(), new Date(daysAgo(n * 7)).toISOString(), [1, 0, 0, 1, 1][i]]));
    const since = (await call("skill", { user_key: "admin", team_id: "team-1", skill: key, since: new Date(daysAgo(10)).toISOString() })).data;
    expect(since.score.full).toBe(2);
    expect(since.total).toBe(4);
    expect((await call("skill", { user_key: "admin", team_id: "team-1", skill: key, since: "last week" })).code).toBe(400);
    vi.useRealTimers();
  });
});

// ── the version of a local skill from the synced copy of its folder ──

const ownerOf = async (skillId: string) => assets[skillId]?.owner ?? null;
const privateOwnerOf = async (skillId: string) => (assets[skillId]?.visibility === "private" ? assets[skillId].owner : null);
const alpha = (body: string) => skillMd("alpha", body);
const BODIES = ["First.", "Second.", "Third."] as const;

interface Folder {
  team_id?: string;
  harness?: "claude" | "codex" | "agy";
  root_kind?: string;
  relative_path?: string;
  marketplace?: string;
  git_remote?: string;
  repo_path?: string;
  machine_id?: string;
}

const folderKey = (userId: string, o: Folder = {}) => ({
  user_id: userId, team_id: o.team_id ?? "team-1", machine_id: o.machine_id ?? "machine-a", harness: o.harness ?? "claude",
  root_kind: o.root_kind ?? "claude_user", relative_path: o.relative_path ?? "alpha/SKILL.md",
});

/** One send of a folder from the machine of a user; the copy gets its asset when it is new. */
async function sync(userId: string, content: string, o: Folder & { notes?: string } = {}) {
  const files = [{ path: "SKILL.md", content }, ...(o.notes ? [{ path: "notes.md", content: o.notes }] : [])];
  const { notes: _notes, ...folder } = o;
  const { skill_id } = await h.core.receiveSyncedSkill({
    ...folder, ...folderKey(userId, o),
    folder_hash: teamCatalogContentHash(files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content), is_executable: false }))),
    files: files.map((f) => ({ ...f, encoding: "utf-8" as const })),
  }, { ownerOf, listOf: async () => [] });
  if (skill_id && !assets[skill_id]) assets[skill_id] = { owner: userId, visibility: o.marketplace ? "team" : "private" };
  return skill_id!;
}

/** The inventory of the machine, which holds only the latest file of each folder. */
const inventory = (userId: string, folders: Array<Folder & { content: string }>) =>
  h.core.replaceLocalSkillInventory({ user_id: userId, machine_id: "machine-a", items: folders.map((o) => ({ harness: o.harness ?? "claude", source: "user" as const, name: "alpha", root_kind: o.root_kind ?? "claude_user", relative_path: o.relative_path ?? "alpha/SKILL.md", content_hash: skillTextSha(o.content) })) });
const listed = (userId: string, content: string, o: Folder = {}) => inventory(userId, [{ ...o, content }]);

/** A folder that was synced three times; the inventory lists the last file. */
async function threeVersions() {
  let skillId = "";
  for (const body of BODIES) skillId = await sync("ana", alpha(body));
  listed("ana", alpha(BODIES[2]));
  return skillId;
}

const bodyLoad = (text: string, over: Partial<SkillLoad> = {}) => load({ sha256: skillTextSha(text), ...over });
const readLoad = (content: string, over: Partial<SkillLoad> = {}) => load({ how: "read", sha256: skillTextSha(content), ...over });
const mineKey = (userId = "ana") => ({ kind: "local", user_id: userId, machine_id: "machine-a", harness: "claude", root_kind: "claude_user", relative_path: "alpha/SKILL.md" });
const copyKey = (skillId: string) => ({ kind: "core", skill_id: skillId });
const found = async (loads: SkillLoad[], o: Parameters<typeof turn>[2] = {}, userId = "ana") =>
  (await session("admin", userId, turn(userId, loads, o))).data.loads.map((l: any) => [l.skill.kind, l.version]);

describe("a local skill with a synced copy", () => {
  const second = skillTextSha(alpha(BODIES[1]));

  it("gives a body load the copy, and the file hash of the synced version whose body it is", async () => {
    const skillId = await threeVersions();
    const s = turn("ana", [bodyLoad(BODIES[1])]);
    expect((await session("admin", "ana", s)).data.loads.map((l: any) => [l.skill, l.version])).toEqual([[copyKey(skillId), second]]);
    expect((await ofSkill("ana", copyKey(skillId))).data.loads.map((l: any) => l.version)).toEqual([second]);
    expect((await ofSkill("ana", mineKey())).data.loads).toEqual([]);
  });

  it("gives a slash command with arguments the same version", async () => {
    await threeVersions();
    const sent = skillBodyText(`Base directory for this skill: /home/u1/.claude/skills/alpha\n\n${BODIES[1]}\n\nARGUMENTS: now`);
    expect(await found([bodyLoad(sent)])).toEqual([["core", second]]);
  });

  it("gives a complete Claude read the same version after the file changed", async () => {
    await threeVersions();
    expect(await found([readLoad(alpha(BODIES[1]))])).toEqual([["core", second]]);
  });

  it("keeps the hash of a complete Codex or Antigravity read as its version", async () => {
    await threeVersions();
    const older = "not a synced text";
    for (const tool of ["codex", "agy"]) expect(await found([readLoad(older)], { tool })).toEqual([["core", skillTextSha(older)]]);
  });

  it("gives a partial read and a skill call no version", async () => {
    await threeVersions();
    expect(await found([load({ how: "read", partial: true }), load({ itemKey: "s2.0", how: "skill_call", callId: "c1" })])).toEqual([["core", "unknown"], ["core", "unknown"]]);
  });

  it("gives a text of no version, or with a filled placeholder, no version", async () => {
    await threeVersions();
    await sync("ana", alpha("Release $ARGUMENTS."));
    expect(await found([bodyLoad("Never synced."), bodyLoad("Release today.", { itemKey: "s2.0" })])).toEqual([["core", "unknown"], ["core", "unknown"]]);
  });

  it("gives a body that two files share no version, and a read its file hash", async () => {
    const [before, after] = [alpha("Same."), alpha("Same.").replace("alpha description", "Another description")];
    await sync("ana", before);
    await sync("ana", after);
    listed("ana", "latest");
    expect(await found([bodyLoad("Same."), readLoad(before, { itemKey: "s2.0" })])).toEqual([["core", "unknown"], ["core", skillTextSha(before)]]);
  });

  it("gives a body no version from a copy with more versions than are read, and a read its file hash", async () => {
    await threeVersions();
    const list = h.core.listVersions.bind(h.core);
    vi.spyOn(h.core, "listVersions").mockImplementation(async (input) => {
      const { items } = await list(input);
      return { items: Array.from({ length: 1000 }, (_, i) => items[i % items.length]!), total: 1001 };
    });
    expect(await found([bodyLoad(BODIES[1]), readLoad(alpha(BODIES[1]), { itemKey: "s2.0" })])).toEqual([["core", "unknown"], ["core", skillTextSha(alpha(BODIES[1]))]]);
    vi.restoreAllMocks();
  });

  it("gives one file hash when two versions differ only in another file", async () => {
    await sync("ana", alpha("Same."), { notes: "one" });
    await sync("ana", alpha("Same."), { notes: "two" });
    listed("ana", alpha("Same."));
    expect(await found([bodyLoad("Same.")])).toEqual([["core", skillTextSha(alpha("Same."))]]);
  });

  it("gives no version for a folder with no sync row or a row without a skill", async () => {
    listed("ana", alpha("Mine."));
    expect(await found([bodyLoad("Mine.")])).toEqual([["local", "unknown"]]);
    await h.core.reportUnsyncedSkill({ ...folderKey("ana"), reason_code: "secret_found", reason_path: ".env" });
    expect(await found([bodyLoad("Mine.")])).toEqual([["local", "unknown"]]);
  });

  it("gives no version for a folder that is linked to a team plugin skill", async () => {
    await publishPlugin("kit", "Kit.");
    const o = { relative_path: "gamma/SKILL.md" };
    expect(await sync("ana", alpha("Kit."), o)).toBeNull();
    expect(h.core.getSyncFolder(folderKey("ana", o))).toMatchObject({ skill_id: null, catalog_item_id: expect.any(String) });
    listed("ana", "latest", o);
    expect(await found([bodyLoad("Kit.", { path: "/home/u1/.claude/skills/gamma/SKILL.md" })])).toEqual([["local", "unknown"]]);
  });

  it("gives no version from a removed copy or from a shared copy of a marketplace", async () => {
    const skillId = await sync("ana", alpha("Mine."));
    listed("ana", "latest");
    await h.core.stopSkillSync({ team_id: "team-1", skill_id: skillId, admin_user_id: "admin" }, { ownerOf, listOf: async () => [{ skill_id: skillId, visibility: "private" }] });
    delete assets[skillId];
    expect(await found([bodyLoad("Mine.")])).toEqual([["local", "unknown"]]);

    const own = await sync("ana", alpha("Own."), { relative_path: "gamma/SKILL.md" });
    listed("ana", "latest", { relative_path: "gamma/SKILL.md" });
    await h.core.delete({ skill_id: own, team_id: "team-1" });
    expect(await found([bodyLoad("Own.", { path: "/home/u1/.claude/skills/gamma/SKILL.md" })])).toEqual([["local", "unknown"]]);

    await sync("ana", alpha("Theirs."), { marketplace: "invented-market", relative_path: "beta/SKILL.md" });
    listed("ana", "latest", { relative_path: "beta/SKILL.md" });
    expect(await found([bodyLoad("Theirs.", { path: "/home/u1/.claude/skills/beta/SKILL.md" })])).toEqual([["local", "unknown"]]);
  });

  it("gives no version from a linked Core skill that is no synced copy", async () => {
    const skill = await coreSkill("gamma");
    expect(await sync("ana", skillMd("gamma", skill.bodies[2]))).toBe(skill.id);
    listed("ana", "latest");
    expect(await found([bodyLoad(skill.bodies[2]!)])).toEqual([["local", "unknown"]]);
  });

  it("gives no version from the copy of another user, also when that user wrote its last version", async () => {
    const workspace = "/work/repo";
    const origin = { root_kind: "claude_project", relative_path: `ws-${skillTextSha(workspace).slice(0, 12)}/alpha/SKILL.md`, git_remote: "git@example.com:invented/repo.git", repo_path: ".claude/skills/alpha" };
    const skillId = await sync("ana", alpha("Shared."), origin);
    expect(await sync("ben", alpha("Shared."), origin)).toBe(skillId);
    for (const userId of ["ana", "ben"]) listed(userId, "latest", origin);
    const use = (userId: string) => found([bodyLoad("Shared.", { path: `${workspace}/.claude/skills/alpha/SKILL.md` })], {}, userId);

    expect(await use("ana")).toEqual([["core", skillTextSha(alpha("Shared."))]]);
    expect(await use("ben")).toEqual([["local", "unknown"]]);
    h.db.prepare("UPDATE skills SET user_id='ben' WHERE skill_id=?").run(skillId);
    expect(await use("ben")).toEqual([["local", "unknown"]]);
  });

  it("reads the copy of the asked team", async () => {
    await sync("ana", alpha("One."));
    await sync("ana", alpha("Two."), { team_id: "team-2" });
    listed("ana", "latest");
    expect(await found([bodyLoad("One."), bodyLoad("Two.", { itemKey: "s2.0" })])).toEqual([["core", skillTextSha(alpha("One."))], ["core", "unknown"]]);
    const resolve = resolver(h.core, "team-2", ownerOf, privateOwnerOf);
    turn("ana", [bodyLoad("Two.")], { teamId: "team-2" });
    const [stored] = store.skillLoadsByName("team-2", "alpha");
    expect((await resolve(stored!)).version).toBe(skillTextSha(alpha("Two.")));
  });

  it("gives a folder that the inventory no longer lists its synced copy, and a folder that was never synced no skill", async () => {
    await threeVersions();
    h.core.replaceLocalSkillInventory({ user_id: "ana", machine_id: "machine-a", items: [] });
    expect(await found([bodyLoad(BODIES[1])])).toEqual([["core", second]]);
    expect(await found([bodyLoad(BODIES[1], { name: "beta", path: "/home/u1/.claude/skills/beta/SKILL.md" })])).toEqual([["unknown", "unknown"]]);
  });

  it("counts the sessions of a problem for the version of body loads", async () => {
    const skillId = await threeVersions();
    for (const n of [1, 2, 3]) use("ana", bodyLoad(BODIES[1]), {}, { sessionId: `p${n}` });
    groupByTool();

    const rows = await problemCounts({ capture: store, resolve: resolver(h.core, "team-1", ownerOf, privateOwnerOf) }, "team-1", "alpha", copyKey(skillId));
    expect(rows.map((r) => [r.version, r.sessions])).toEqual([[second, 3]]);
  });

  it("gives a load stored before the sync its version, without a write", async () => {
    listed("ana", "latest");
    const s = turn("ana", [bodyLoad(BODIES[1])]);
    expect((await session("admin", "ana", s)).data.loads[0]).toMatchObject({ skill: mineKey(), version: "unknown" });
    await threeVersions();
    const writes = () => [store.connection(), h.db].map((db) => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
    const before = writes();
    expect((await session("admin", "ana", s)).data.loads[0].version).toBe(second);
    expect(writes()).toEqual(before);
  });

  it("reads the folder, the versions and the owner once for 1,000 loads of one skill", async () => {
    await threeVersions();
    turn("ana", Array.from({ length: 1000 }, (_, i) => bodyLoad(BODIES[1], { itemKey: `s${i}.0` })));
    const folders = vi.spyOn(h.core, "getSyncFolder");
    const versions = vi.spyOn(h.core, "listVersions");
    const owners = vi.fn(ownerOf);
    const resolve = resolver(h.core, "team-1", owners, privateOwnerOf);
    const out = [];
    for (const stored of store.skillLoadsByName("team-1", "alpha")) out.push((await resolve(stored)).version);
    expect(out).toEqual(Array(1000).fill(second));
    expect([folders.mock.calls.length, versions.mock.calls.length, owners.mock.calls.length]).toEqual([1, 1, 1]);
    vi.restoreAllMocks();
  });

  it("gives no version and no error with a store that keeps no synced copies", async () => {
    await threeVersions();
    (h.core as any).store.getSyncFolder = undefined;
    expect(await found([bodyLoad(BODIES[1])])).toEqual([["local", "unknown"]]);
  });

  it("fails the read when the owner of the copy cannot be read", async () => {
    await threeVersions();
    const resolve = resolver(h.core, "team-1", async () => { throw new Error("metadata is down"); }, privateOwnerOf);
    turn("ana", [bodyLoad(BODIES[1])]);
    await expect(resolve(store.skillLoadsByName("team-1", "alpha")[0]!)).rejects.toThrow("metadata is down");
  });
});

describe("a load whose folder the inventory does not list", () => {
  const workspace = "/work/repo";
  const projectFolder = (at = workspace): Folder => ({ root_kind: "claude_project", relative_path: `ws-${skillTextSha(at).slice(0, 12)}/alpha/SKILL.md` });
  const origin = { git_remote: "git@example.com:invented/repo.git", repo_path: ".claude/skills/alpha" };
  const projectPath = `${workspace}/.claude/skills/alpha/SKILL.md`;
  const codex = { harness: "codex" as const, root_kind: "codex_agents_user" };
  const noRows = () => h.core.replaceLocalSkillInventory({ user_id: "ana", machine_id: "machine-a", items: [] });
  const unknown = [["unknown", "unknown"]];
  const key = async (loads: SkillLoad[], o: Parameters<typeof turn>[2] = {}) =>
    (await session("admin", "ana", turn("ana", loads, o))).data.loads.map((l: any) => [l.skill, l.version]);
  const copyOf = (skillId: string, content: string) => [[copyKey(skillId), skillTextSha(content)]];
  /** Two copies with one folder name and one text: the second one got the text of the first with its next send. */
  const twins = async (other: Folder = codex) => {
    const first = await sync("ana", alpha("Same."));
    await sync("ana", alpha("Other."), other);
    // Another file beside the same skill file, so that the second folder does not join the first copy.
    const second = await sync("ana", alpha("Same."), { ...other, notes: "own notes" });
    expect(second).not.toBe(first);
  };

  it("is the synced copy of a project skill after an inventory with no project", async () => {
    const skillId = await sync("ana", alpha("Mine."), projectFolder());
    noRows();
    expect(await key([bodyLoad("Mine.", { path: projectPath })])).toEqual(copyOf(skillId, alpha("Mine.")));
  });

  it("is the synced copy of a relative path that a Codex read gives", async () => {
    const skillId = await sync("ana", alpha("Mine."), codex);
    expect(await key([readLoad(alpha("Mine."), { path: ".agents/skills/alpha/SKILL.md" })], { tool: "codex" })).toEqual(copyOf(skillId, alpha("Mine.")));
  });

  it("gives each of two private copies that one Codex call printed its own version", async () => {
    const [mine, other] = [alpha("Mine."), skillMd("beta", "Also mine.")];
    const first = await sync("ana", mine, codex);
    const second = await sync("ana", other, { ...codex, relative_path: "beta/SKILL.md" });
    const loads = detectSkillLoads("codex", [{ id: "s2.0", type: "tool_call", ts: T0 + 1000, call_id: "k", name: "exec_command", args: { cmd: "cat .agents/skills/alpha/SKILL.md .agents/skills/beta/SKILL.md" }, status: "ok", result: mine + other }]);
    expect(await key(loads, { tool: "codex" })).toEqual([...copyOf(first, mine), ...copyOf(second, other)]);
  });

  it("is the copy of another folder of the same name and text, as a link gives", async () => {
    const skillId = await sync("ana", alpha("Mine."), codex);
    expect(await key([bodyLoad("Mine.")])).toEqual(copyOf(skillId, alpha("Mine.")));
  });

  it("is the copy, with the file hash of the older version that the loaded text is", async () => {
    let skillId = "";
    for (const body of BODIES) skillId = await sync("ana", alpha(body));
    expect(await key([bodyLoad(BODIES[0])])).toEqual(copyOf(skillId, alpha(BODIES[0])));
  });

  it("is one copy when two folders of two worktrees feed it", async () => {
    const skillId = await sync("ana", alpha("Mine."), { ...origin, ...projectFolder("/work/one") });
    expect(await sync("ana", alpha("Mine."), { ...origin, ...projectFolder("/work/two") })).toBe(skillId);
    expect(await key([bodyLoad("Mine.", { path: projectPath })])).toEqual(copyOf(skillId, alpha("Mine.")));
  });

  it("is unknown when two copies have the folder name and the text", async () => {
    await twins();
    expect(await found([bodyLoad("Same.")])).toEqual(unknown);
  });

  it("is unknown when the text is in two files of one of the two copies", async () => {
    await twins();
    await sync("ana", alpha("Same.").replace("alpha description", "another description"), codex);
    expect(await found([bodyLoad("Same.")])).toEqual(unknown);
  });

  it("is not the copy of another person, or of the same person on another machine", async () => {
    await sync("ben", alpha("Theirs."));
    await sync("ana", alpha("Elsewhere."), { machine_id: "machine-b" });
    expect(await found([bodyLoad("Theirs."), bodyLoad("Elsewhere.", { itemKey: "s2.0" })])).toEqual([...unknown, ...unknown]);
  });

  it("is not the copy that a folder of the person feeds and that another person owns", async () => {
    const skillId = await sync("ana", alpha("Shared."), { ...origin, ...projectFolder() });
    expect(await sync("ben", alpha("Shared."), { ...origin, ...projectFolder() })).toBe(skillId);
    expect(await found([bodyLoad("Shared.", { path: projectPath })], {}, "ben")).toEqual(unknown);
  });

  it("is unknown for a partial read, a call without a text, another text and a body of two files", async () => {
    await sync("ana", alpha("Shared."));
    await sync("ana", alpha("Shared.").replace("alpha description", "another description"));
    expect(await found([
      load({ how: "read", partial: true }),
      load({ itemKey: "s2.0", how: "skill_call", callId: "c1", path: null }),
      bodyLoad("In no version.", { itemKey: "s3.0" }),
      bodyLoad("Shared.", { itemKey: "s4.0" }),
    ])).toEqual([...unknown, ...unknown, ...unknown, ...unknown]);
  });

  it("is not a copy of another folder name, a marketplace copy, a team copy or a removed one", async () => {
    await sync("ana", alpha("Other name."), { relative_path: "beta/SKILL.md" });
    const market = await sync("ana", alpha("Market."), { marketplace: "invented-market", relative_path: "market/alpha/SKILL.md" });
    // Also with a private asset: the marketplace alone rules the folder out.
    assets[market] = { owner: "ana", visibility: "private" };
    const team = await sync("ana", alpha("Team."), { relative_path: "team/alpha/SKILL.md" });
    assets[team] = { owner: "ana", visibility: "team" };
    const removed = await sync("ana", alpha("Removed."), { relative_path: "removed/alpha/SKILL.md" });
    h.store.removeSyncedSkill({ team_id: "team-1", skill_id: removed });
    const texts = ["Other name.", "Market.", "Team.", "Removed."];
    expect(await found(texts.map((t, i) => bodyLoad(t, { itemKey: `s${i}.0` })))).toEqual(texts.map(() => ["unknown", "unknown"]));
  });

  it("is unknown, and no error, with a store that keeps no synced copies", async () => {
    await sync("ana", alpha("Mine."));
    (h.core as any).store.getSyncFolder = undefined;
    expect(await found([bodyLoad("Mine.")])).toEqual(unknown);
  });

  it("is not the copy of another team", async () => {
    await sync("ana", alpha("Mine."), { team_id: "team-2" });
    expect(await found([bodyLoad("Mine.")])).toEqual(unknown);
  });

  it("changes nothing for a load that rows of the inventory fit", async () => {
    const skillId = await sync("ana", alpha("Mine."));
    listed("ana", "latest");
    expect(await found([bodyLoad("In no version.")])).toEqual([["core", "unknown"]]);
    // Two rows fit this path: the one of the home folder and the one of a project at the home folder.
    inventory("ana", [{ content: alpha("Mine.") }, { ...projectFolder("/home/u1"), content: alpha("Mine.") }]);
    expect(await found([bodyLoad("Mine.")])).toEqual(unknown);
    expect(skillId).toBeTruthy();
  });

  it("reads the folders once for a person and each copy once, whatever the number of loads", async () => {
    await twins();
    turn("ana", Array.from({ length: 200 }, (_, i) => bodyLoad(i % 2 ? "Same." : "Other.", { itemKey: `s${i}.0` })));
    const folders = vi.spyOn(h.core, "findSyncFolders");
    const single = vi.spyOn(h.core, "getSyncFolder");
    const versions = vi.spyOn(h.core, "listVersions");
    const privateOwners = vi.fn(privateOwnerOf);
    const resolve = resolver(h.core, "team-1", ownerOf, privateOwners);
    for (const stored of store.skillLoadsByName("team-1", "alpha")) await resolve(stored);
    expect([folders.mock.calls.length, single.mock.calls.length, versions.mock.calls.length, privateOwners.mock.calls.length]).toEqual([1, 0, 2, 2]);
    vi.restoreAllMocks();
  });
});

/** One problem on every judged use; the uses of each tool form their own group, as before two folders were one skill. */
function groupByTool(apart = false) {
  const db = store.connection();
  db.prepare("UPDATE skill_use_judgements SET problem_step = ?, problem_text = 'no such command'").run(JSON.stringify({ id: "S4", line: "## Build" }));
  createGroupTable(db);
  const groups = new GroupStore(db);
  groups.takeOver(T0);
  const rows = db.prepare("SELECT j.id, t.tool FROM skill_use_judgements j JOIN device_capture_turns t ON t.turn_id = j.turn_id AND t.user_id = j.user_id ORDER BY j.id").all() as { id: number; tool: string }[];
  const first = new Map<string, number>();
  for (const { id, tool } of rows) {
    const key = apart ? tool : "all";
    if (!first.has(key)) first.set(key, id);
    groups.group(id, first.get(key)!, { sourceName: "Invented source", model: "model-a", promptVersion: "p1" }, T0);
  }
}

describe("the folders of one synced copy", () => {
  const codex = { harness: "codex" as const, root_kind: "codex_agents_user" };
  const codexPath = "/home/u1/.agents/skills/alpha/SKILL.md";
  const codexRead = (content: string, over: Partial<SkillLoad> = {}) => readLoad(content, { path: codexPath, ...over });
  const counted = (skill: { kind: string }) => problemCounts({ capture: store, resolve: resolver(h.core, "team-1", ownerOf, privateOwnerOf) }, "team-1", "alpha", skill);

  /** A Claude folder and a Codex folder of Ana with these texts, both synced and listed. */
  async function twoFolders(claudeText = alpha("Same."), codexText = claudeText) {
    const claude = await sync("ana", claudeText);
    const other = await sync("ana", codexText, codex);
    inventory("ana", [{ content: claudeText }, { ...codex, content: codexText }]);
    return { claude, codex: other };
  }
  /** Two Claude sessions and one Codex session that loaded the skill and had the problem. */
  function threeSessions() {
    for (const n of [1, 2]) use("ana", bodyLoad("Same.", { path: "/home/u1/.claude/skills/alpha/SKILL.md" }), {}, { sessionId: `c${n}` });
    use("ana", codexRead(alpha("Same.")), {}, { sessionId: "x1", tool: "codex" });
  }

  it("count one problem in 2 Claude sessions and 1 Codex session as 3 sessions of one skill", async () => {
    const ids = await twoFolders();
    expect(ids.codex).toBe(ids.claude);
    threeSessions();
    groupByTool();
    expect((await counted(copyKey(ids.claude))).map((r) => [r.version, r.sessions])).toEqual([[skillTextSha(alpha("Same.")), 3]]);
    expect((await ofSkill("ana", copyKey(ids.claude))).data.total).toBe(3);
  });

  it("stay one skill with two versions after the text of one folder changed", async () => {
    const ids = await twoFolders();
    expect(await sync("ana", alpha("Changed."))).toBe(ids.claude);
    inventory("ana", [{ content: alpha("Changed.") }, { ...codex, content: alpha("Same.") }]);
    use("ana", bodyLoad("Changed."), {}, { sessionId: "c1" });
    use("ana", codexRead(alpha("Same.")), {}, { sessionId: "x1", tool: "codex" });
    groupByTool();
    expect((await counted(copyKey(ids.claude))).map((r) => [r.version, r.sessions]).sort()).toEqual([[skillTextSha(alpha("Changed.")), 1], [skillTextSha(alpha("Same.")), 1]].sort());
  });

  it("are two skills when their texts differ from the start", async () => {
    const ids = await twoFolders(alpha("One."), alpha("Two."));
    expect(ids.codex).not.toBe(ids.claude);
    const s = turn("ana", [bodyLoad("One."), codexRead(alpha("Two."), { itemKey: "s2.0" })], { tool: "codex" });
    expect((await session("admin", "ana", s)).data.loads.map((l: any) => l.skill)).toEqual([copyKey(ids.claude), copyKey(ids.codex)]);
  });

  it("have one version for two versions of the copy with the same SKILL.md, after another file and after a merge", async () => {
    const skillId = await sync("ana", alpha("Same."), { notes: "one" });
    await sync("ana", alpha("Same."), { notes: "two" });
    const files = [{ path: "SKILL.md", content: alpha("Same.") }, { path: "notes.md", content: "merged" }];
    const merged = await h.core.mergeSyncedSkill({
      team_id: "team-1", user_id: "ana", skill_id: skillId, expected_head_version: 2, merged_from: [1, 2], base_version: null,
      folder_hash: teamCatalogContentHash(files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content), is_executable: false }))),
      files: files.map((f) => ({ ...f, encoding: "utf-8" as const })),
    }, { ownerOf, listOf: async () => [{ skill_id: skillId, visibility: "private" }] });
    expect(merged.version).toBe(3);
    listed("ana", alpha("Same."));
    expect(await found([bodyLoad("Same.")])).toEqual([["core", skillTextSha(alpha("Same."))]]);
  });

  it("of two persons with the same skill and text are two skills", async () => {
    const mine = await sync("ana", alpha("Same."));
    const theirs = await sync("ben", alpha("Same."));
    expect(theirs).not.toBe(mine);
    for (const [userId, id] of [["ana", mine], ["ben", theirs]] as const) {
      listed(userId, alpha("Same."));
      const s = turn(userId, [bodyLoad("Same.")]);
      expect((await session("admin", userId, s)).data.loads[0].skill).toEqual(copyKey(id));
    }
  });

  it("give the copy to its owner and the team admins only", async () => {
    const ids = await twoFolders();
    threeSessions();
    expect((await ofSkill("ben", copyKey(ids.claude))).code).toBe(403);
    for (const who of ["ana", "admin"]) expect((await ofSkill(who, copyKey(ids.claude))).data.total).toBe(3);
  });

  it("keep the uses of groups that were made apart for the two folders", async () => {
    const ids = await twoFolders();
    threeSessions();
    groupByTool(true);
    expect((await counted(copyKey(ids.claude))).map((r) => [r.sessions, r.uses, r.judged])).toEqual([[2, 2, 3], [1, 1, 3]]);
  });
});

describe("the folder names of a synced copy", () => {
  const codex = { harness: "codex" as const, root_kind: "codex_agents_user" };
  const front = (name: string) => skillMd(name, "Same.");
  const claudePath = (folder: string) => `/home/u1/.claude/skills/${folder}/SKILL.md`;
  const codexPath = (folder: string) => `/home/u1/.agents/skills/${folder}/SKILL.md`;
  const claudeLoad = (folder: string) => bodyLoad("Same.", { name: folder, path: claudePath(folder) });
  const codexLoad = (folder: string, content = front("alpha")) => readLoad(content, { name: folder, path: codexPath(folder) });
  const total = async (skillId: string) => {
    const { data } = await ofSkill("admin", copyKey(skillId));
    return [data.total, data.loads.map((l: any) => l.name)];
  };
  const reads = () => ({ capture: store, resolve: resolver(h.core, "team-1", ownerOf, privateOwnerOf) });

  /** A Claude and a Codex folder of one user with these folder names and one text; returns the id of their copy. */
  async function folders(claude: string, other: string, content = front("alpha"), userId = "ana") {
    const a = { relative_path: `${claude}/SKILL.md` };
    const b = { ...codex, relative_path: `${other}/SKILL.md` };
    const skillId = await sync(userId, content, a);
    expect(await sync(userId, content, b)).toBe(skillId);
    inventory(userId, [{ ...a, content }, { ...b, content }]);
    return skillId;
  }

  it("gives the loads of two folders with different names, each one time", async () => {
    const skillId = await folders("alpha", "beta");
    turn("ana", [claudeLoad("alpha")]);
    turn("ana", [codexLoad("beta")], { tool: "codex" });
    expect(await total(skillId)).toEqual([2, ["alpha", "beta"]]);
  });

  it("gives the loads of a folder whose name has a prefix that the front matter does not have", async () => {
    const skillId = await sync("ana", front("alpha"), { relative_path: "x-alpha/SKILL.md" });
    listed("ana", front("alpha"), { relative_path: "x-alpha/SKILL.md" });
    turn("ana", [claudeLoad("x-alpha")]);
    expect(await total(skillId)).toEqual([1, ["x-alpha"]]);
  });

  it("counts a problem of folders with different names together, and knows its groups from each of them", async () => {
    const skillId = await folders("alpha", "beta");
    for (const n of [1, 2]) use("ana", claudeLoad("alpha"), {}, { sessionId: `c${n}` });
    use("ana", codexLoad("beta"), {}, { sessionId: "x1", tool: "codex" });
    groupByTool();
    expect((await problemCounts(reads(), "team-1", "alpha", copyKey(skillId))).map((r) => [r.sessions, r.uses])).toEqual([[3, 3]]);
    store.connection().prepare("DELETE FROM skill_problem_links").run();
    groupByTool(true);
    for (const name of ["alpha", "beta"]) expect((await knownProblems(reads(), "team-1", name, copyKey(skillId))).map((p) => p.sessionId).sort()).toEqual(["c1", "x1"]);
  });

  it("gives the loads of both folders when the front matter name has a prefix and a colon", async () => {
    const skillId = await folders("alpha", "x-alpha", front("x:alpha"));
    turn("ana", [claudeLoad("alpha")]);
    turn("ana", [codexLoad("x-alpha", front("x:alpha"))], { tool: "codex" });
    expect(await total(skillId)).toEqual([2, ["alpha", "x-alpha"]]);
  });

  it("leaves out a folder of the same name that feeds another copy, and the folders of another person", async () => {
    const skillId = await sync("ana", front("alpha"), { relative_path: "x-alpha/SKILL.md" });
    const otherCopy = await sync("ana", skillMd("alpha", "Other."), { ...codex, relative_path: "x-alpha/SKILL.md" });
    expect(otherCopy).not.toBe(skillId);
    inventory("ana", [{ relative_path: "x-alpha/SKILL.md", content: front("alpha") }, { ...codex, relative_path: "x-alpha/SKILL.md", content: skillMd("alpha", "Other.") }]);
    await sync("ben", front("alpha"), { relative_path: "x-alpha/SKILL.md" });
    listed("ben", front("alpha"), { relative_path: "x-alpha/SKILL.md" });
    turn("ana", [claudeLoad("x-alpha")]);
    turn("ana", [readLoad(skillMd("alpha", "Other."), { name: "x-alpha", path: codexPath("x-alpha") })], { tool: "codex" });
    turn("ben", [claudeLoad("x-alpha")]);
    const { data } = await ofSkill("admin", copyKey(skillId));
    expect(data.loads.map((l: any) => [l.user_id, l.harness])).toEqual([["ana", "claude"]]);
  });

  it("takes no folder name from another person", async () => {
    const origin = { root_kind: "claude_project", git_remote: "git@example.com:invented/repo.git", repo_path: ".claude/skills/alpha" };
    const skillId = await sync("ana", front("alpha"), { ...origin, relative_path: "ws-000000000001/alpha/SKILL.md" });
    expect(await sync("ben", front("alpha"), { ...origin, relative_path: "ws-000000000002/theirs/SKILL.md" })).toBe(skillId);
    expect(await resolver(h.core, "team-1", ownerOf, privateOwnerOf).namesOf(copyKey(skillId), "alpha")).toEqual(["alpha"]);
  });
});
