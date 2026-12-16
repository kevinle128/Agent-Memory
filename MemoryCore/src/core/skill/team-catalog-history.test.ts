/**
 * Version history of team catalog items: one row per version that Core creates, with the note,
 * people, time and file changes, and the bytes of every version still readable.
 */
import { afterEach, describe, expect, it } from "vitest";

import { createSkillHarness, type SkillHarness } from "./__contract__/skill-core-harness.js";

let h: SkillHarness | undefined;
afterEach(() => h?.dispose());

const TEAM = "team-1";

function file(path: string, content: string) {
  return { path, content, encoding: "utf-8" as const };
}

const manifest = (description = "plugin") => file(".claude-plugin/plugin.json", JSON.stringify({ name: "tool", description }));

async function publish(
  core: SkillHarness["core"],
  files: ReturnType<typeof file>[],
  opts: { by?: string; admin?: string; note?: string; description?: string } = {},
) {
  const current = core.listTeamCatalog([TEAM], "plugin").find((item) => item.name === "tool");
  const { request } = await core.submitTeamCatalogRequest({
    team_id: TEAM,
    kind: "plugin",
    name: "tool",
    description: opts.description,
    base_version: current?.version ?? 0,
    note: opts.note,
    submitted_by: opts.by ?? "user-member",
    files,
  });
  return core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: opts.admin ?? "user-admin" });
}

describe("team catalog version history", () => {
  it("records a version row with note, people, request and changes when a request is approved", async () => {
    h = createSkillHarness();
    await publish(h.core, [manifest(), file("skills/a/SKILL.md", "a1"), file("skills/b/SKILL.md", "b1"), file("keep.txt", "k")]);

    const second = await publish(
      h.core,
      [manifest(), file("skills/a/SKILL.md", "a2"), file("skills/c/SKILL.md", "c1"), file("keep.txt", "k")],
      { note: "rework skills", by: "user-ann", admin: "user-bob" },
    );
    expect(second.item).toMatchObject({ version: 2, note: "rework skills", updated_by: "user-ann", approved_by: "user-bob" });
    expect(second.request.note).toBe("rework skills");

    const [row] = h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 1 });
    expect(row).toMatchObject({
      version: 2,
      note: "rework skills",
      updated_by: "user-ann",
      approved_by: "user-bob",
      request_id: second.request.request_id,
      content_hash: second.item.content_hash,
      file_count: 4,
    });
    expect(row!.changes).toEqual([
      { path: "skills/a/SKILL.md", change: "modified" },
      { path: "skills/b/SKILL.md", change: "deleted" },
      { path: "skills/c/SKILL.md", change: "added" },
    ]);
    expect(h.core.getTeamCatalogRequestRecord(second.request.request_id)?.note).toBe("rework skills");
  });

  it("marks every file added for the first version of an item", async () => {
    h = createSkillHarness();
    await publish(h.core, [manifest(), file("skills/a/SKILL.md", "a1")], { note: "first" });
    const [row] = h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 10 });
    expect(row).toMatchObject({ version: 1, note: "first" });
    expect(row!.changes).toEqual([
      { path: ".claude-plugin/plugin.json", change: "added" },
      { path: "skills/a/SKILL.md", change: "added" },
    ]);
  });

  it("treats a changed executable bit as a modification", async () => {
    h = createSkillHarness();
    await publish(h.core, [manifest(), file("bin/run.sh", "echo")]);
    const current = h.core.listTeamCatalog([TEAM], "plugin")[0]!;
    const { request } = await h.core.submitTeamCatalogRequest({
      team_id: TEAM, kind: "plugin", name: "tool", base_version: current.version, submitted_by: "user-member",
      files: [manifest(), { ...file("bin/run.sh", "echo"), is_executable: true }],
    });
    await h.core.approveTeamCatalogRequest({ request_id: request.request_id, approved_by: "user-admin" });
    const [row] = h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 1 });
    expect(row!.changes).toEqual([{ path: "bin/run.sh", change: "modified" }]);
  });

  it("still approves when the previous version's bytes are missing, and records unknown changes", async () => {
    h = createSkillHarness();
    await publish(h.core, [manifest(), file("a.txt", "one")]);
    const resources = (h.core as unknown as { resources: { readResource: (...args: unknown[]) => Promise<unknown> } }).resources;
    const read = resources.readResource.bind(resources);
    // Only the stored item versions lose their bytes; the staged request stays readable.
    resources.readResource = async (...args: unknown[]) => (String(args[0]).startsWith("tcat-") ? null : read(...args));
    const second = await publish(h.core, [manifest(), file("a.txt", "two")]);
    expect(second.item.version).toBe(2);
    const [row] = h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 1 });
    expect(row).toMatchObject({ version: 2, changes: null });
  });

  it("writes no version row when an approval changes nothing", async () => {
    h = createSkillHarness();
    await publish(h.core, [manifest(), file("a.txt", "same")]);
    const again = await publish(h.core, [manifest(), file("a.txt", "same")], { by: "user-other" });
    expect(again.unchanged).toBe(true);
    expect(h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 10 })).toHaveLength(1);
  });

  it("returns the bytes of an old version after a newer one was approved", async () => {
    h = createSkillHarness();
    await publish(h.core, [manifest(), file("a.txt", "one")]);
    await publish(h.core, [manifest(), file("a.txt", "two")]);
    const old = await h.core.getTeamCatalogVersion({ team_id: TEAM, kind: "plugin", name: "tool", version: 1 });
    expect(old?.version.version).toBe(1);
    const a = old!.files.find((entry) => entry.path === "a.txt")!;
    expect(Buffer.from(a.content, "base64").toString("utf8")).toBe("one");
    expect(await h.core.getTeamCatalogVersion({ team_id: TEAM, kind: "plugin", name: "tool", version: 3 })).toBeNull();
  });

  it("lists versions newest first and honors the limit", async () => {
    h = createSkillHarness();
    for (const text of ["one", "two", "three"]) await publish(h.core, [manifest(), file("a.txt", text)]);
    const all = h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 50 });
    expect(all.map((row) => row.version)).toEqual([3, 2, 1]);
    expect(h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 2 }).map((row) => row.version)).toEqual([3, 2]);
  });

  it("deletes the version rows with the item and starts a new history after a recreate", async () => {
    h = createSkillHarness();
    await publish(h.core, [manifest(), file("a.txt", "one")]);
    await publish(h.core, [manifest(), file("a.txt", "two")]);
    expect(await h.core.deleteTeamCatalog({ team_id: TEAM, kind: "plugin", name: "tool" })).toBe(true);
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM team_catalog_versions").get()).toEqual({ c: 0 });

    const again = await publish(h.core, [manifest(), file("a.txt", "fresh")]);
    expect(again.item.version).toBe(3);
    const rows = h.core.listTeamCatalogVersions({ team_id: TEAM, kind: "plugin", name: "tool", limit: 10 });
    expect(rows.map((row) => row.version)).toEqual([3]);
    expect(rows[0]!.changes).toEqual([
      { path: ".claude-plugin/plugin.json", change: "added" },
      { path: "a.txt", change: "added" },
    ]);
  });
});
