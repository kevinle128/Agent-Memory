/**
 * The suggestions for a private synced copy on a real Core and capture: who lists them, what stands behind each one,
 * and who decides.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { teamCatalogContentHash } from "../core/skill/team-catalog.js";
import { l0Id } from "../device-capture/service.js";
import { skillTextSha, type SkillLoad } from "../device-capture/skill-loads.js";
import { DeviceCaptureStore } from "../device-capture/store.js";
import { deviceIdOf } from "../device-logins/identity.js";
import { createGroupTable } from "../skill-judge/group-store.js";
import { createImproveTable } from "../skill-judge/improve-store.js";
import { SkillSuggestionStore } from "../skill-suggestions/store.js";
import { handleProposalApprove, handleProposalReject, type SkillRouterDeps } from "./skill-handlers.js";
import { makeSkillImprovementRouteTable } from "./skill-improvement-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleProposalReject>[1];
const T1 = "team-1";
const T0 = Date.parse("2026-12-09T04:00:00Z");
const BUILD = "1. Run `make build`.";
const REASON = "Lệnh build đã đổi tên.";

/** an and binh are members of team-1, lead is its admin and lead2 the admin of team-2. */
const MEMBERS: Record<string, { team: string; role: "member" | "admin" }> = {
  an: { team: T1, role: "member" },
  binh: { team: T1, role: "member" },
  lead: { team: T1, role: "admin" },
  lead2: { team: "team-2", role: "admin" },
};

let dir: string;
let store: DeviceCaptureStore;
let h: SkillHarness;
let assets: Map<string, { owner_user_id: string; visibility: string }>;
/** Users whose membership rows say that they left. */
let left: Set<string>;
let clock: number;
let turnNo: number;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "skill-improvement-routes-"));
  store = new DeviceCaptureStore(path.join(dir, "capture.db"), { sessionsFile: true });
  store.init();
  store.enableSkillLoads(T0);
  new SkillSuggestionStore(store.connection()).init({ judge: true });
  createGroupTable(store.connection());
  createImproveTable(store.connection());
  clock = T0;
  turnNo = 0;
  assets = new Map();
  left = new Set();
  h = createSkillHarness({ coreOptions: { now: () => clock } });
});
afterEach(() => {
  store.close();
  h.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const meta = {
  isConfiguredMemorySystemUserKey: () => false,
  verifyAuth: async (key: string) => (MEMBERS[key] ? { user_id: key, user_type: "normal", username: key, created_at: 0 } : null),
  listTeamsByUser: async (userId: string) => ({ items: [{ team_id: MEMBERS[userId]!.team, status: "active" }], total: 1 }),
  getTeamMember: async (teamId: string, userId: string) => {
    const member = MEMBERS[userId];
    return member?.team === teamId ? { role: member.role, status: left.has(userId) ? "removed" : "active" } : null;
  },
  getAssetById: async (id: string) => assets.get(id) ?? null,
  // Today's rule lets an admin and a write grant decide; these tests are about the rule of a private copy.
  checkAssetPermission: async () => ({ allowed: true }),
};

const deps = (over: object = {}) =>
  ({
    getSkillCore: () => h.core,
    getSkillLoadStore: () => store,
    getMetadataService: async () => meta,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...over,
  }) as unknown as SkillRouterDeps;

// ── the copy, its uses and its suggestion ──

/** One send of the folder of a skill from the machine of a user; the copy gets its asset when it is new. */
async function send(userId: string, content: string, name = "alpha", marketplace?: string) {
  const files = [{ path: "SKILL.md", content }];
  const { skill_id } = await h.core.receiveSyncedSkill({
    user_id: userId, team_id: T1, machine_id: "machine-a", harness: "claude", root_kind: "claude_user", relative_path: `${name}/SKILL.md`,
    ...(marketplace && { marketplace, plugin: "tools", skill_path: `skills/${name}` }),
    folder_hash: teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(content), is_executable: false }]),
    files: files.map((f) => ({ ...f, encoding: "utf-8" as const })),
  }, { ownerOf: async () => userId, listOf: async () => [] });
  if (!assets.has(skill_id!)) assets.set(skill_id!, { owner_user_id: userId, visibility: marketplace ? "team" : "private" });
  h.core.replaceLocalSkillInventory({
    user_id: userId, machine_id: "machine-a",
    items: [{ harness: "claude", source: "user", name, root_kind: "claude_user", relative_path: `${name}/SKILL.md`, content_hash: skillTextSha(content) }],
  });
  return skill_id!;
}

interface Use {
  /** The text of the loaded `SKILL.md`. */
  text: string;
  problem?: string;
  group?: number;
  correction?: boolean;
  follow?: string;
  goal?: string;
  label?: string;
  tool?: "claude" | "codex";
  name?: string;
  user?: string;
}

interface Stored {
  id: number;
  userId: string;
  sessionId: string;
  deviceId: string;
  turnId: string;
  at: number;
}

/** One stored turn with a load of the skill, and the judgement of that use. */
function use(u: Use): Stored {
  const n = ++turnNo;
  const userId = u.user ?? "an";
  const name = u.name ?? "alpha";
  const at = T0 + n * 1000;
  const [turnId, sessionId, deviceId] = [`t${n}`, `sess-${n}`, deviceIdOf(userId, "machine-a")];
  const load: SkillLoad = {
    itemKey: "s1.0", callId: null, how: "read", name, path: `/home/u1/.claude/skills/${name}/SKILL.md`, partial: false, edited: false, sha256: skillTextSha(u.text), ts: at,
  };
  const db = store.connection();
  db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, team_id) VALUES (?, 's1', ?, ?, ?, ?, 1, ?, 1, ?)")
    .run(deviceId, turnId, userId, sessionId, u.tool ?? "claude", at, T1);
  expect(store.setTimeline(store.turnsOf(userId, 1, 0, { turnId })[0]!, [], undefined, [load])).toBeUndefined();
  db.prepare("INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind) VALUES (?, ?, ?, ?, ?, ?, '[]', 'done', 'work')")
    .run(`task-${n}`, T1, userId, sessionId, sessionId, u.label ?? `task ${n}`);
  const { lastInsertRowid } = db.prepare(`INSERT INTO skill_use_judgements (team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, task_id, digest, status, reason,
      goal, follow, note, problem_step, problem_text, correction, judged_at, next_at)
    VALUES (?, ?, ?, ?, 's1', ?, 's1.0', ?, 'digest', 'judged', '', ?, ?, ?, ?, ?, ?, ?, 0)`).run(
    T1, userId, sessionId, deviceId, turnId, `task-${n}`, u.goal ?? "yes", u.follow ?? (u.problem ? "broken" : "full"), `note ${n}`,
    u.problem ? JSON.stringify({ id: "S1", line: BUILD }) : null, u.problem ?? null, u.correction ? "item-1" : null, at + 500,
  );
  const id = Number(lastInsertRowid);
  if (u.group !== undefined) {
    db.prepare("INSERT INTO skill_problem_links (judgement_id, group_id, status, next_at, at) VALUES (?, ?, 'grouped', 0, ?)").run(id, u.group, at);
  }
  return { id, userId, sessionId, deviceId, turnId, at };
}

/** A waiting suggestion, with the row of the step that wrote it. */
async function suggest(skillId: string, content: string, named: Stored[] = [], kind = "outdated_command") {
  const [head] = (await h.core.listVersions({ skill_id: skillId, team_id: T1, pagination: { limit: 1 } })).items;
  clock += 1;
  const { proposal_id } = await h.core.suggestForSyncedCopy({ skill_id: skillId, team_id: T1, base_version: head!.version, content, reason: REASON, kind });
  if (named.length) {
    const ids = named.map((u) => u.id);
    store.connection().prepare("INSERT INTO skill_improvements (judgement_id, status, next_at, skill_id, version, uses, kind, proposal_id, at) VALUES (?, 'done', 0, ?, ?, ?, ?, ?, ?)")
      .run(ids[0]!, skillId, head!.version, JSON.stringify({ seen: ids, named: ids }), kind, proposal_id, clock);
  }
  return proposal_id;
}

const OLD = skillMd("alpha", BUILD);
const NEW = skillMd("alpha", "1. Run `make all`.");

/** A copy of "an" whose first step broke in four sessions, three of which the suggestion names, and was followed in four. */
async function suggested() {
  const skill_id = await send("an", OLD);
  const broken = [1, 2, 3, 4].map((n) => use({ text: OLD, problem: `problem ${n}`, group: 7, label: `build ${n}`, tool: n === 2 ? "codex" : "claude", goal: n === 3 ? "no" : "yes" }));
  const good = [5, 6, 7, 8].map((n) => use({ text: OLD, label: `good ${n}` }));
  const named = broken.slice(0, 3);
  const proposal_id = await suggest(skill_id, NEW, named);
  return { skill_id, proposal_id, broken, good, named };
}

// ── the routes ──

async function list(userKey: string, owner = "an", over: object = {}, teamId = T1) {
  const res = await makeSkillImprovementRouteTable()["/v3/skill/improvements/list"]!({ user_key: userKey, team_id: teamId, owner_user_id: owner }, auth, "r", deps(over));
  return { code: res.code, items: (res.data as { items?: any[] } | undefined)?.items };
}

/** The body of the reject route; `user_id` is a claim of the client. */
const decide = (route: typeof handleProposalReject, userKey: string | undefined, proposal_id: string, over: object = {}) =>
  route({ team_id: T1, user_id: userKey, ...(userKey && { user_key: userKey }), proposal_id, ...over }, auth, "r", deps());

const stored = async (skillId: string) => (await h.core.listProposals({ team_id: T1, skill_id: skillId })).items.map((p) => ({ status: p.status, by: p.decided_by, reason: p.decision_reason }));
const WAITS = [{ status: "pending", by: "", reason: "" }];
const versionOf = async (skillId: string) => (await h.core.get({ skill_id: skillId, team_id: T1 })).version;

describe("the list of suggestions", () => {
  it("gives the owner the texts, the numbers and each session behind the suggestion", async () => {
    const { skill_id, proposal_id, named, good } = await suggested();
    const shown = named[2]!;
    store.connection().prepare("INSERT INTO device_capture_turn_l0 (device_id, stream_id, turn_id, l0_id) VALUES (?, 's1', ?, ?)")
      .run(shown.deviceId, shown.turnId, l0Id(shown.deviceId, "s1", shown.sessionId, shown.turnId, 0));

    const { code, items } = await list("an");

    expect(code).toBe(0);
    expect(items).toEqual([
      {
        proposal_id, skill_id, name: "alpha", base_version: 1, can_decide: true,
        old_content: OLD, new_content: NEW, reason: REASON, kind: "outdated_command", created_at_ms: T0 + 1,
        numbers: { sessions: 4, uses: 4, judged: 8 },
        uses: [...named].reverse().map((u) => ({
          at_ms: u.at, tool: u === named[1] ? "codex" : "claude", task: `build ${named.indexOf(u) + 1}`,
          goal: u === named[2] ? "no" : "yes", follow: "broken", corrected: false, step: BUILD,
          problem: `problem ${named.indexOf(u) + 1}`, note: `note ${named.indexOf(u) + 1}`,
          message_id: u === shown ? l0Id(u.deviceId, "s1", u.sessionId, u.turnId, 0) : null,
        })),
        good_uses: [...good].reverse().slice(0, 3).map((u, i) => ({ at_ms: u.at, tool: "claude", task: `good ${8 - i}` })),
        protected_fields: [],
      },
    ]);
  });

  it("gives a team admin the same rows, and only the owner decides", async () => {
    await suggested();

    const owner = await list("an");
    const admin = await list("lead");

    expect(admin.items).toEqual(owner.items!.map((item) => ({ ...item, can_decide: false })));
    expect(admin.items).toHaveLength(1);
  });

  it.each([
    ["another member", "binh"],
    ["an admin of another team", "lead2"],
    ["a key that Core does not accept", "nobody"],
  ])("is refused for %s", async (_who, userKey) => {
    await suggested();

    const res = await list(userKey);

    expect(res.code).not.toBe(0);
    expect(res.items).toBeUndefined();
  });

  it.each([
    ["the owner who left the team", "an", "an"],
    ["a former admin", "lead", "lead"],
    ["an admin of the team, once the owner left it", "lead", "an"],
  ])("is refused for %s", async (_who, userKey, gone) => {
    await suggested();
    left.add(gone);

    expect(await list(userKey)).toEqual({ code: 40301, items: undefined });
  });

  it("holds no shared copy and no suggestion for an ordinary skill", async () => {
    const shared = await send("an", OLD, "alpha", "official");
    await suggest(shared, NEW);
    const ordinary = await h.core.create({ user_id: "an", team_id: T1, agent_id: "agent-1", name: "ordinary", content: skillMd("ordinary") });
    assets.set(ordinary.skill_id, { owner_user_id: "an", visibility: "private" });
    h.setMode("code");
    await h.core.changes.submit({
      kind: "update", skill_id: ordinary.skill_id, actor: { team_id: T1, agent_id: "agent-1" }, head: ordinary,
      mutation: { content: skillMd("ordinary", "Suggested."), name: "ordinary", description: ordinary.description },
      source: "extracted", reason: "a fix", summary: ["a fix"],
    });

    expect((await list("an")).items).toEqual([]);
    expect((await list("lead")).items).toEqual([]);
  });

  it("holds only the suggestions of the asked owner", async () => {
    await suggested();

    expect((await list("binh", "binh")).items).toEqual([]);
    expect((await list("lead", "binh")).items).toEqual([]);
  });

  it("leaves out a suggestion whose base is no longer the present version, and a rejected one", async () => {
    const skill_id = await send("an", OLD);
    await suggest(skill_id, NEW);
    // A stop of Core between a new version and the end of its suggestions leaves one waiting.
    vi.spyOn(h.store, "transitionProposal").mockRejectedValueOnce(new Error("stopped"));
    await send("an", skillMd("alpha", "1. Run `make dist`."));
    expect((await stored(skill_id)).map((p) => p.status)).toEqual(["pending"]);
    expect((await list("an")).items).toEqual([]);

    const other = await send("an", skillMd("beta"), "beta");
    const proposal_id = await suggest(other, skillMd("beta", "Suggested."));
    expect((await decide(handleProposalReject, "an", proposal_id, { reason: "Sai." })).code).toBe(0);
    expect((await list("an")).items).toEqual([]);
  });

  it("is newest first", async () => {
    const first = await send("an", OLD);
    const second = await send("an", skillMd("beta"), "beta");
    await suggest(first, NEW);
    await suggest(second, skillMd("beta", "Suggested."));

    expect((await list("an")).items!.map((item) => item.name)).toEqual(["beta", "alpha"]);
  });

  it("counts one session and one use for a single correction of the user", async () => {
    const skill_id = await send("an", OLD);
    const corrected = use({ text: OLD, correction: true, follow: "full" });
    use({ text: OLD });
    await suggest(skill_id, NEW, [corrected], "unclear_text");

    const [item] = (await list("an")).items!;

    expect(item).toMatchObject({ kind: "unclear_text", numbers: { sessions: 1, uses: 1, judged: 2 }, uses: [{ goal: "yes", follow: "full", corrected: true, step: null, problem: null, note: "note 1" }] });
    // A use that the user corrected is no good use.
    expect(item.good_uses.map((u: { at_ms: number }) => u.at_ms)).toEqual([T0 + 2000]);
  });

  it("answers unknown for a use whose new judgement is still to come", async () => {
    const { named } = await suggested();
    store.connection().prepare("UPDATE skill_use_judgements SET status = 'waiting', goal = NULL, follow = NULL, note = NULL, problem_step = NULL, problem_text = NULL WHERE id = ?").run(named[2]!.id);

    const [item] = (await list("an")).items!;

    expect(item.uses[0]).toMatchObject({ goal: "unknown", follow: "unknown", corrected: false, step: null, problem: null, note: "" });
  });

  it("shows a use that was judged again with its new judgement", async () => {
    const { named } = await suggested();
    const db = store.connection();
    db.prepare("UPDATE skill_use_judgements SET replaced_at = ? WHERE id = ?").run(T0, named[0]!.id);
    db.prepare(`INSERT INTO skill_use_judgements (team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, task_id, digest, status, reason,
        goal, follow, note, problem_step, problem_text, judged_at, next_at)
      SELECT team_id, user_id, session_id, device_id, stream_id, turn_id, item_key, task_id, 'digest-2', status, reason, goal, follow, 'judged again', problem_step, problem_text, judged_at, 0
      FROM skill_use_judgements WHERE id = ?`).run(named[0]!.id);

    const [item] = (await list("an")).items!;

    expect(item.uses.map((u: { note: string }) => u.note)).toEqual(["note 3", "note 2", "judged again"]);
  });

  it("leaves out a use whose session was deleted, and still lets the owner decide when none is left", async () => {
    const { proposal_id, named } = await suggested();
    const remove = (u: Stored) => store.deleteTurn(store.turnsOf(u.userId, 1, 0, { turnId: u.turnId })[0]!);

    remove(named[1]!);
    expect((await list("an")).items![0].uses.map((u: { task: string }) => u.task)).toEqual(["build 3", "build 1"]);

    remove(named[0]!);
    remove(named[2]!);
    const [item] = (await list("an")).items!;
    expect(item).toMatchObject({ uses: [], can_decide: true, numbers: { sessions: 1, uses: 1, judged: 5 } });
    expect((await decide(handleProposalReject, "an", proposal_id, { reason: "Sai." })).code).toBe(0);
  });

  it("names the protected frontmatter fields that the change touches", async () => {
    const front = (fields: string, body: string) => `---\nname: alpha\ndescription: The alpha skill\n${fields}---\n\n${body}\n`;
    const skill_id = await send("an", front("allowed-tools: Read\nmodel: small\nargument-hint: x\n", BUILD));
    await suggest(skill_id, front("allowed-tools: Read, Bash\nmodel: small\nargument-hint: y\nhooks:\n  Stop: []\n", BUILD));

    expect((await list("an")).items![0].protected_fields).toEqual(["allowed-tools", "hooks"]);
  });

  // A read of a whole session is one synchronous query, during which Core answers nobody.
  it("reads the loads and the versions of a skill once for a request, and no session", async () => {
    await suggested();
    const byName = vi.spyOn(store, "skillLoadsByName");
    const versions = vi.spyOn(h.core, "listVersions");
    const sessionReads = [vi.spyOn(store, "sessionTurns"), vi.spyOn(store, "firstSessionTurnEnd"), vi.spyOn(store, "skillLoadsOfSession")];

    expect((await list("an")).items![0].uses).toHaveLength(3);

    expect(byName).toHaveBeenCalledTimes(1);
    expect(versions).toHaveBeenCalledTimes(1);
    for (const read of sessionReads) expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ["no capture on the gateway", () => ({ getSkillLoadStore: () => null })],
    ["no capture dependency", () => ({ getSkillLoadStore: undefined })],
  ])("answers without evidence with %s", async (_case, over) => {
    await suggested();

    const { code, items } = await list("an", "an", over());

    expect(code).toBe(0);
    expect(items).toMatchObject([{ name: "alpha", numbers: { sessions: 0, uses: 0, judged: 0 }, uses: [], good_uses: [] }]);
  });

  it.each(["skill_improvements", "skill_use_judgements", "skill_problem_links"])("answers without an error when the table %s is missing", async (table) => {
    await suggested();
    store.connection().exec(`DROP TABLE ${table}`);

    const { code, items } = await list("an");

    expect(code).toBe(0);
    expect(items).toMatchObject([{ name: "alpha", uses: [] }]);
  });
});

describe("a decision on a suggestion for a private copy", () => {
  it("is a rejection by the owner with a reason", async () => {
    const { skill_id, proposal_id } = await suggested();

    const res = await decide(handleProposalReject, "an", proposal_id, { reason: " Sai. ", user_id: "binh" });

    expect(res.code).toBe(0);
    // The user of the key decided; the body only claims a user.
    expect(await stored(skill_id)).toEqual([{ status: "rejected", by: "an", reason: "Sai." }]);
    expect(await versionOf(skill_id)).toBe(1);
  });

  it.each([undefined, "", "   "])("needs a reason from the owner, not %o", async (reason) => {
    const { skill_id, proposal_id } = await suggested();

    const res = await decide(handleProposalReject, "an", proposal_id, { reason });

    expect(res).toMatchObject({ code: 40001, message: expect.stringContaining("reason") });
    expect(await stored(skill_id)).toEqual(WAITS);
  });

  it.each([
    ["with a reason", { reason: "Sai." }],
    ["without a reason", {}],
    ["with the owner claimed in the body", { reason: "Sai.", user_id: "an" }],
  ])("is refused for a team admin %s", async (_case, over) => {
    const { skill_id, proposal_id } = await suggested();

    const res = await decide(handleProposalReject, "lead", proposal_id, over);

    expect(res.code).toBe(40301);
    expect(await stored(skill_id)).toEqual(WAITS);
  });

  it.each([
    ["another member", "binh"],
    ["a request with no key", undefined],
  ])("is refused for %s", async (_who, userKey) => {
    const { skill_id, proposal_id } = await suggested();

    const res = await decide(handleProposalReject, userKey, proposal_id, { reason: "Sai.", user_id: "an" });

    expect(res.code).toBe(40401);
    expect(await stored(skill_id)).toEqual(WAITS);
  });

  it.each(["an", "lead"])("is never an approval by route, for %s: the suggestion stays as it is", async (userKey) => {
    const { skill_id, proposal_id } = await suggested();
    const transition = vi.spyOn(h.store, "transitionProposal");

    const res = await decide(handleProposalApprove, userKey, proposal_id);

    expect(res).toMatchObject({ code: 40001, message: expect.stringContaining("machine") });
    // Refused before the claim, so the suggestion never moved.
    expect(transition).not.toHaveBeenCalled();
    expect(await stored(skill_id)).toEqual(WAITS);
    expect(await versionOf(skill_id)).toBe(1);
  });

  it("answers 40901 to an approval of a suggestion whose version is no longer present, as before", async () => {
    const skill_id = await send("an", OLD);
    const proposal_id = await suggest(skill_id, NEW);
    vi.spyOn(h.store, "transitionProposal").mockRejectedValueOnce(new Error("stopped"));
    await send("an", skillMd("alpha", "1. Run `make dist`."));

    const res = await decide(handleProposalApprove, "an", proposal_id);

    expect(res.code).toBe(40901);
    expect((await stored(skill_id)).map((p) => p.status)).toEqual(["stale"]);
    expect(await versionOf(skill_id)).toBe(2);
  });
});
