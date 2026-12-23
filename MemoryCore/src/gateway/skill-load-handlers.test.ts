/** The read routes of skill loads: who may read them, and which skill and version a load is. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { skillTextSha, type SkillLoad } from "../device-capture/skill-loads.js";
import { DeviceCaptureStore } from "../device-capture/store.js";
import { deviceIdOf } from "../device-logins/identity.js";
import { makeSkillLoadRouteTable } from "./skill-load-handlers.js";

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

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "skill-load-routes-"));
  store = new DeviceCaptureStore(path.join(dir, "capture.db"));
  store.init();
  store.enableSkillLoads(T0);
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
  getAssetById: async (id: string) => (assets[id] ? { visibility: assets[id].visibility } : null),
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

  it("is the local skill of the same user, machine and home folder; the version is the hash only when it is the listed one", async () => {
    const hash = skillTextSha("# local\n");
    h.core.replaceLocalSkillInventory({ user_id: "ana", machine_id: "machine-a", items: [{ harness: "codex", source: "user", name: "local-notes", root_kind: "codex_user", relative_path: "local-notes/SKILL.md", content_hash: hash }] });
    const mine = { kind: "local", user_id: "ana", machine_id: "machine-a", harness: "codex", root_kind: "codex_user", relative_path: "local-notes/SKILL.md" };
    const read = (over: Partial<SkillLoad>) => load({ how: "read", name: "local-notes", path: "/home/u1/.codex/skills/local-notes/SKILL.md", ...over });
    const s = turn("ana", [
      read({ sha256: hash }),
      read({ itemKey: "s2.0", partial: true }),
      read({ itemKey: "s3.0", sha256: skillTextSha("an older file") }),
      read({ itemKey: "s4.0", sha256: hash, path: "/work/repo/plugins/local-notes/SKILL.md" }),
      // A project copy of the same name is not the skill of the home folder.
      read({ itemKey: "s5.0", sha256: hash, path: "/work/repo/.codex/skills/local-notes/SKILL.md" }),
    ], { tool: "codex" });
    const { data } = await session("admin", "ana", s);
    const unknown = [{ kind: "unknown" }, "unknown"];
    expect(data.loads.map((l: any) => [l.skill, l.version])).toEqual([[mine, hash], [mine, "unknown"], [mine, "unknown"], unknown, unknown]);

    expect((await ofSkill("ana", mine)).data).toMatchObject({ total: 3, flagged: 0 });
    expect((await ofSkill("admin", mine)).data.loads).toHaveLength(3);
    expect((await ofSkill("ben", mine)).code).toBe(403);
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

  it("is the team plugin skill for a plugin path even when a core skill has the same name and text", async () => {
    const skill = await coreSkill("alpha");
    const files = [
      { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "kit" }), encoding: "utf-8" as const },
      { path: "skills/alpha/SKILL.md", content: skillMd("alpha", skill.bodies[0]), encoding: "utf-8" as const },
    ];
    const { request } = await h.core.submitTeamCatalogRequest({ team_id: "team-1", kind: "plugin", name: "kit", description: "kit", base_version: 0, submitted_by: "admin", files: files as never });
    await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "admin" });
    const sha256 = skillTextSha(skill.bodies[0]!);
    const s = turn("ben", [load({ path: "/home/u1/.claude/plugins/cache/team/kit/1.0.0/skills/alpha/SKILL.md", sha256 }), load({ itemKey: "s2.0", sha256 })]);
    const { data } = await session("admin", "ben", s);
    const item = h.core.listTeamCatalog(["team-1"], "plugin")[0]!;
    expect(data.loads.map((l: any) => [l.skill, l.version])).toEqual([
      [{ kind: "team_plugin", item_id: item.item_id, path: "skills/alpha/SKILL.md" }, 1],
      [{ kind: "core", skill_id: skill.id }, 1],
    ]);
  });

  it("stays the core skill for a repository plugins folder that is no plugin installation", async () => {
    const skill = await coreSkill("alpha");
    const files = [
      { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "kit" }), encoding: "utf-8" as const },
      { path: "skills/alpha/SKILL.md", content: skillMd("alpha", skill.bodies[0]), encoding: "utf-8" as const },
    ];
    const { request } = await h.core.submitTeamCatalogRequest({ team_id: "team-1", kind: "plugin", name: "kit", description: "kit", base_version: 0, submitted_by: "admin", files: files as never });
    await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "admin" });
    const sha256 = skillTextSha(skill.bodies[0]!);
    const s = turn("ben", [
      load({ path: "/work/repo/plugins/kit/skills/alpha/SKILL.md", sha256 }),
      load({ itemKey: "s1.1", path: "/work/repo/.cache/plugins/kit/skills/alpha/SKILL.md", sha256 }),
    ]);
    const { data } = await session("admin", "ben", s);
    expect(data.loads.map((l: any) => [l.skill, l.version])).toEqual([
      [{ kind: "core", skill_id: skill.id }, 1],
      [{ kind: "core", skill_id: skill.id }, 1],
    ]);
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
    expect(admin).not.toHaveProperty("score");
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
