/**
 * Core takes the team of a sync from the request, so it checks that the caller is an active member
 * of that team, on the usage record route and on the sync route. A system admin gets no pass.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSkillHarness, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { teamCatalogContentHash } from "../core/skill/team-catalog.js";
import { handleUsageRecord, makeSkillRouteTable, type SkillRouterDeps } from "./skill-handlers.js";
import { makeSkillSyncRouteTable } from "./skill-sync-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleUsageRecord>[1];

let h: SkillHarness | undefined;
afterEach(() => h?.dispose());

/** user-a is active in team-1, left team-2, was never in team-3. root is a system admin in no team. */
const MEMBERSHIP: Record<string, Record<string, string>> = {
  "user-a": { "team-1": "active", "team-2": "left" },
  root: {},
};

function deps(): SkillRouterDeps {
  const keys: Record<string, string> = { "key-a": "user-a", "key-root": "root" };
  return {
    getSkillCore: () => h!.core,
    getMetadataService: async () => ({
      isConfiguredMemorySystemUserKey: () => false,
      verifyAuth: async (userKey: string) => {
        const userId = keys[userKey];
        if (!userId) return null;
        return { user_id: userId, user_type: userId === "root" ? "system_admin" : "normal", username: userId, created_at: 0 };
      },
      listTeamsByUser: async (userId: string) => {
        const items = Object.keys(MEMBERSHIP[userId] ?? {}).map((team_id) => ({ team_id, status: "active" }));
        return { items, total: items.length };
      },
      // Only the first user of these tests sends, so that user owns every copy.
      getAssetById: async () => ({ owner_user_id: keys["key-a"] }),
      listAssetsByTeam: async () => ({ items: [], total: 0 }),
      getTeamMember: async (teamId: string, userId: string) => {
        const status = MEMBERSHIP[userId]?.[teamId];
        return status ? { team_id: teamId, user_id: userId, role: "member", status } : null;
      },
    }) as unknown as Awaited<ReturnType<NonNullable<SkillRouterDeps["getMetadataService"]>>>,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as SkillRouterDeps;
}

const CONTENT = skillMd("deploy", "Deploy it.");
const FOLDER_HASH = teamCatalogContentHash([{ path: "SKILL.md", bytes: Buffer.from(CONTENT), is_executable: false }]);
const FOLDER = { machine_id: "machine-a", harness: "cursor", root_kind: "cursor_user", relative_path: "deploy/SKILL.md" };

function event(over: Record<string, unknown> = {}) {
  return { ...FOLDER, source: "personal", skill_name: "deploy", folder_hash: FOLDER_HASH, used_at_ms: 10, ...over };
}

async function record(userKey: string, events: unknown[]) {
  return handleUsageRecord({ user_key: userKey, events }, auth, "r", deps());
}

async function send(userKey: string, teamId: string) {
  const route = makeSkillSyncRouteTable()["/v3/skill/sync/send"];
  expect(route).toBeTypeOf("function");
  return route!({
    user_key: userKey,
    team_id: teamId,
    ...FOLDER,
    folder_hash: FOLDER_HASH,
    files: [{ path: "SKILL.md", content: CONTENT, encoding: "utf-8" }],
  }, auth, "r", deps());
}

function storedTeams(): Array<string | null> {
  return (h!.db.prepare("SELECT team_id FROM local_skill_usage_events ORDER BY usage_id").all() as Array<{ team_id: string | null }>)
    .map((row) => row.team_id);
}

describe("team of a use", () => {
  it("answers in event order and decides each event of a batch alone", async () => {
    h = createSkillHarness();

    const res = await record("key-a", [
      event({ event_id: "e1", team_id: "team-1" }),
      event({ event_id: "e2", team_id: "team-2" }),
      event({ event_id: "e3", team_id: "team-1" }),
    ]);

    expect(res.code).toBe(0);
    expect(res.data).toEqual({ recorded: 3, duplicates: 0, answers: ["need", null, "need"] });
    expect(storedTeams()).toEqual(["team-1", null, "team-1"]);
  });

  it.each([
    ["a team the user was never in", "key-a", "team-3"],
    ["a system admin who is not a member", "key-root", "team-1"],
  ])("gives no answer for %s", async (_label, userKey, teamId) => {
    h = createSkillHarness();

    const res = await record(userKey, [event({ team_id: teamId })]);

    expect(res.data).toEqual({ recorded: 1, duplicates: 0, answers: [null] });
    expect(storedTeams()).toEqual([null]);
  });

  it("stores an event without a team as before and answers nothing", async () => {
    h = createSkillHarness();

    const res = await record("key-a", [event()]);

    expect(res.data).toEqual({ recorded: 1, duplicates: 0 });
    expect(storedTeams()).toEqual([null]);
  });

  it("answers a resent event again, so that a lost reply cannot stop the sync", async () => {
    h = createSkillHarness();
    await record("key-a", [event({ event_id: "e1", team_id: "team-1" })]);

    const again = await record("key-a", [event({ event_id: "e1", team_id: "team-1" })]);

    expect(again.data).toEqual({ recorded: 0, duplicates: 1, answers: ["need"] });
  });

  it("answers need, then have after the folder is sent", async () => {
    h = createSkillHarness();
    expect((await record("key-a", [event({ team_id: "team-1" })])).data).toMatchObject({ answers: ["need"] });

    expect((await send("key-a", "team-1")).code).toBe(0);

    expect((await record("key-a", [event({ team_id: "team-1" })])).data).toMatchObject({ answers: ["have"] });
  });

  it.each([
    ["a team the user left", "key-a", "team-2"],
    ["a team the user was never in", "key-a", "team-3"],
    ["a system admin who is not a member", "key-root", "team-1"],
  ])("refuses a sync for %s with 403 and writes nothing", async (_label, userKey, teamId) => {
    h = createSkillHarness();

    const res = await send(userKey, teamId);

    expect(res.code).toBe(40301);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM skills").get()).toEqual({ n: 0 });
  });

  it("keeps the usage and sync routes registered", () => {
    expect(makeSkillRouteTable()["/v3/skill/usage/record"]).toBeTypeOf("function");
    expect(makeSkillSyncRouteTable()["/v3/skill/sync/send"]).toBeTypeOf("function");
  });
});
