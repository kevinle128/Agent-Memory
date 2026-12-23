/** The skills a team already has, read from a real skill core. */

import { afterEach, describe, expect, it } from "vitest";
import { createSkillHarness, IDS, skillMd, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { teamCatalog, type SkillSources, type TeamMembers } from "./catalog.js";

let h: SkillHarness | undefined;
afterEach(() => h?.dispose());

/** Two members of the team, one of them removed, one for each page. */
const members: TeamMembers = {
  listTeamMembers: async (_teamId, { offset }) => ({
    items: [{ user_id: "user-1", status: "active" }, { user_id: "user-gone", status: "removed" }].slice(offset, offset + 1),
    total: 2,
  }),
};

const folder = (name: string) => ({ harness: "claude" as const, source: "user" as const, name, root_kind: "claude-user", relative_path: name, content_hash: "0".repeat(64) });

describe("the skill catalog of a team", () => {
  it("holds its skills and plugins, and the folders of its active members by name, without the process skills", async () => {
    h = createSkillHarness();
    const create = (name: string, teamId: string = IDS.team_id) => h!.core.create({ ...IDS, team_id: teamId, name, content: skillMd(name) });
    for (const name of ["fix-build", "ak-cook"]) await create(name);
    await create("other-team-skill", "team-2");
    const { request } = await h.core.submitTeamCatalogRequest({
      team_id: IDS.team_id, kind: "plugin", name: "release-tool", description: "Release\na build.", base_version: 0, submitted_by: "user-1",
      files: [{ path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "release-tool", description: "Release a build." }), encoding: "utf-8" }],
    });
    await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "user-admin" });
    h.core.replaceLocalSkillInventory({ user_id: "user-1", machine_id: "machine-1", items: ["fix-build", "local-only", "ck-plan"].map(folder) });
    h.core.replaceLocalSkillInventory({ user_id: "user-gone", machine_id: "machine-2", items: [folder("left-behind")] });

    expect(await teamCatalog(h.core, members, IDS.team_id)).toEqual([
      { name: "fix-build", description: "fix-build description", byName: false },
      { name: "local-only", description: "", byName: true },
      { name: "release-tool", description: "Release a build.", byName: false },
    ]);
  });

  const sources = (fail: () => never): SkillSources => ({
    list: async () => ({ items: [{ name: "fix-build", description: "Fix a build." }], total: 1 }),
    listTeamCatalog: fail,
    listTeamSkillEntries: fail,
  });

  it("takes a part that the skill store does not offer as holding no skill", async () => {
    const unsupported = () => {
      throw Object.assign(new Error("not offered"), { code: "UNSUPPORTED" });
    };
    expect(await teamCatalog(sources(unsupported), members, IDS.team_id)).toEqual([{ name: "fix-build", description: "Fix a build.", byName: false }]);
  });

  it("fails on every other failure of a part, so that no skill is missed in silence", async () => {
    const broken = () => {
      throw new Error("database is locked");
    };
    await expect(teamCatalog(sources(broken), members, IDS.team_id)).rejects.toThrow("database is locked");
  });
});
