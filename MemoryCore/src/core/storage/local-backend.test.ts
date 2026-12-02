import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalStorageBackend } from "./local-backend.js";

describe("LocalStorageBackend.putObject", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "local-backend-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("never lets a concurrent reader see an empty or partial file", async () => {
    const backend = new LocalStorageBackend(root);
    const a = JSON.stringify({ v: "a".repeat(2_000_000) });
    const b = JSON.stringify({ v: "b".repeat(2_000_000) });
    await backend.putObject(".metadata/checkpoint.json", a);

    let writing = true;
    const seen = new Set<string>();
    const reader = (async () => {
      while (writing) {
        const obj = await backend.getObject(".metadata/checkpoint.json");
        const text = obj?.content.toString("utf-8") ?? "";
        seen.add(text === a ? "a" : text === b ? "b" : `torn:${text.length}`);
      }
    })();
    for (let i = 0; i < 20; i++) await backend.putObject(".metadata/checkpoint.json", i % 2 ? a : b);
    writing = false;
    await reader;

    expect([...seen].filter((s) => s.startsWith("torn"))).toEqual([]);
    expect(await readdir(join(root, ".metadata"))).toEqual(["checkpoint.json"]);
  });

  it("does not list the temp file of a write", async () => {
    const backend = new LocalStorageBackend(root);
    await backend.putObject("dir/a.json", "{}");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(root, "dir", "a.json.tmp.0a1b2c3d"), "partial");
    expect((await backend.listObjects("dir/")).entries.map((e) => e.key)).toEqual(["dir/a.json"]);
    expect((await backend.listObjects("dir/", { recursive: true })).entries.map((e) => e.key)).toEqual(["dir/a.json"]);
  });
});
