/**
 * A skill that was synced from a machine is private to its owner. The store list, the store search
 * and every reader that builds on them leave it out. The read by id and the file read still work.
 */
import { afterEach, describe, expect, it } from "vitest";

import { createSkillHarness, IDS, skillMd, type SkillHarness } from "./__contract__/skill-core-harness.js";
import type { SkillVersioning } from "./skill-versioning.js";
import type { Skill } from "./types.js";
import { teamCatalogContentHash } from "./team-catalog.js";

const TEAM = IDS.team_id;
const OWNER = "user-owner";
const WORD = "zebracorn";

let h: SkillHarness | undefined;
afterEach(() => h?.dispose());

const COPIES = { ownerOf: async () => OWNER, listOf: async () => [] };

/** A synced copy, made through the same entry that the sync route uses. */
async function syncCopy(name: string, over: { body?: string; relative_path?: string } = {}) {
  const content = skillMd(name, over.body ?? `${WORD} body`);
  const result = await h!.core.receiveSyncedSkill({
    user_id: OWNER,
    team_id: TEAM,
    machine_id: "machine-a",
    harness: "cursor",
    root_kind: "cursor_user",
    relative_path: over.relative_path ?? `${name}/SKILL.md`,
    folder_hash: teamCatalogContentHash([
      { path: "SKILL.md", bytes: Buffer.from(content), is_executable: false },
      { path: "notes.txt", bytes: Buffer.from(WORD), is_executable: false },
    ]),
    files: [{ path: "SKILL.md", content, encoding: "utf-8" }, { path: "notes.txt", content: WORD, encoding: "utf-8" }],
  }, COPIES);
  return result.skill_id!;
}

function makeCopy(): Promise<string> {
  return syncCopy("private-notes");
}

async function ordinarySkill(): Promise<string> {
  const skill = await h!.core.create({ ...IDS, name: "team-notes", content: skillMd("team-notes", `${WORD} body`) });
  return skill.skill_id;
}

async function expectLeftOut(copyId: string, visibleId: string): Promise<void> {
  const listed = await h!.core.list({ team_id: TEAM, pagination: { limit: 100 } });
  expect(listed.items.map((s) => s.skill_id)).toEqual([visibleId]);
  expect(listed.total).toBe(1);

  const byName = await h!.core.list({ team_id: TEAM, filters: { name_prefix: "private-notes" } });
  expect(byName.items).toEqual([]);

  const hits = await h!.core.search({ team_id: TEAM, query: WORD });
  expect(hits.map((r) => r.skill.skill_id)).toEqual([visibleId]);

  const head = await h!.core.get({ skill_id: copyId, team_id: TEAM });
  expect(head.name).toBe("private-notes");
  const file = await h!.core.readFile({ skill_id: copyId, team_id: TEAM, path: "notes.txt" });
  expect(file.content).toContain(WORD);
}

/**
 * A head version with no folder hash. No route can write one into a synced copy, so it is written
 * below the check, as an older writer or a restored store could leave it.
 */
async function writeHeadWithoutHash(skillId: string): Promise<Skill> {
  const head = await h!.core.get({ skill_id: skillId, team_id: TEAM });
  return (h!.core as unknown as { versioning: SkillVersioning }).versioning.appendNextVersion(
    head,
    { user_id: OWNER, team_id: TEAM, agent_id: "" },
    { content: head.content, name: head.name, description: head.description, forceNewVersion: true },
  );
}

describe("a synced copy and the readers of skills", () => {
  it("is left out of list, search and name lookup, and is still readable by id", async () => {
    h = createSkillHarness();
    const visible = await ordinarySkill();
    const copy = await makeCopy();

    await expectLeftOut(copy, visible);
  });

  it("stays left out when the head is a version that no machine sent", async () => {
    h = createSkillHarness();
    const visible = await ordinarySkill();
    const copy = await makeCopy();
    await syncCopy("private-notes", { body: `${WORD} second body` });

    const head = await writeHeadWithoutHash(copy);

    expect(head.version).toBe(3);
    expect(head.origin).toBe("machine_sync");
    await expectLeftOut(copy, visible);
  });

  it("does not block a second synced copy of one owner with the same name", async () => {
    h = createSkillHarness();
    const copy = await makeCopy();
    await syncCopy("private-notes", { body: `${WORD} second body` });
    await writeHeadWithoutHash(copy);

    const other = await syncCopy("private-notes", { body: "unrelated", relative_path: "other/private-notes/SKILL.md" });

    expect(other).not.toBe(copy);
    expect((await h.core.get({ skill_id: copy, team_id: TEAM })).status).toBe("active");
    expect((await h.core.get({ skill_id: other, team_id: TEAM })).status).toBe("active");
  });

  it("cannot be promoted or marked as a template", async () => {
    h = createSkillHarness();
    const copy = await makeCopy();

    await expect(h.core.promote({ skill_id: copy, team_id: TEAM, user_id: OWNER }))
      .rejects.toMatchObject({ code: "SKILL_CHANGE_INVALID" });
    await expect(h.core.markTemplate({ skill_id: copy, team_id: TEAM, user_id: OWNER }))
      .rejects.toMatchObject({ code: "SKILL_CHANGE_INVALID" });
    expect((await h.core.get({ skill_id: copy, team_id: TEAM })).origin).toBe("machine_sync");
  });
});

describe("the search rows of a synced copy", () => {
  const rows = (table: "skill_fts" | "skill_vec", skillId: string) =>
    (h!.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE skill_id=?`).get(skillId) as { n: number }).n;

  it("are not written by a sync, also on a store with the vector table", async () => {
    h = createSkillHarness({ dimensions: 4 });
    const visibleId = await ordinarySkill();
    const copyId = await makeCopy();
    await syncCopy("private-notes", { body: "a second text" });

    expect([rows("skill_fts", visibleId), rows("skill_fts", copyId)]).toEqual([1, 0]);
    expect(rows("skill_vec", copyId)).toBe(0);
  });

  // No writer of the product makes a vector row for a skill; the row here is made by hand.
  it("go with the copy at delete, when a vector row exists", async () => {
    h = createSkillHarness({ dimensions: 4 });
    const copyId = await makeCopy();
    h.store.upsertEmbedding(copyId, new Float32Array([1, 0, 0, 0]));
    expect(rows("skill_vec", copyId)).toBe(1);

    await h.core.stopSkillSync({ team_id: TEAM, skill_id: copyId, admin_user_id: "lead" }, COPIES);

    expect(rows("skill_vec", copyId)).toBe(0);
  });
});
