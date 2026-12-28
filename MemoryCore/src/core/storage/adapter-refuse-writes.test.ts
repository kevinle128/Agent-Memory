import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeProfileRowStore } from "./__contract__/fake-profile-row-store.js";
import { createScopedStorageAdapter, scopeProfileStorageView, StorageAdapter } from "./adapter.js";
import { CompositeStorageBackend } from "./composite-backend.js";
import { LocalStorageBackend } from "./local-backend.js";
import { ProfileRowStorageBackend } from "./profile-row-backend.js";
import { createProjectScopedStorage } from "./project-scoped-storage.js";

describe("StorageAdapter.refuseWrites", () => {
  let dir: string;
  let base: StorageAdapter;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "refuse-writes-"));
    base = new StorageAdapter(new LocalStorageBackend(dir));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses writes through views and backend references taken before the stop", async () => {
    const scoped = createScopedStorageAdapter(base, "profiles/team/");
    const project = createProjectScopedStorage(base, "0123456789abcdef");
    const retained = base.getBackend();
    const put = retained.putObject;
    await scoped.writeFile("a.md", "before");

    base.refuseWrites();

    await expect(base.writeFile("b.md", "x")).rejects.toThrow("the store is stopped");
    await expect(scoped.writeFile("b.md", "x")).rejects.toThrow("the store is stopped");
    await expect(scoped.getBackend().putObject("b.md", "x")).rejects.toThrow("the store is stopped");
    await expect(project.getBackend().putObject("scene_blocks/b.md", "x")).rejects.toThrow("the store is stopped");
    await expect(retained.appendObject("b.md", "x")).rejects.toThrow("the store is stopped");
    await expect(retained.deleteObject("profiles/team/a.md")).rejects.toThrow("the store is stopped");
    await expect(retained.deleteByPrefix("profiles/")).rejects.toThrow("the store is stopped");
    await expect(put("c.md", "x")).rejects.toThrow("the store is stopped");
    // Reads still work.
    expect(await scoped.readFile("a.md")).toBe("before");
  });

  it("refuses writes through a rowfs view rebound to an isolation before the stop", async () => {
    const rowfs = new StorageAdapter(
      new CompositeStorageBackend({
        profileBackend: new ProfileRowStorageBackend({ store: new FakeProfileRowStore() }),
        others: new LocalStorageBackend(dir),
      }),
    );
    const view = scopeProfileStorageView(rowfs, "", { teamId: "t", agentId: "a" });

    rowfs.refuseWrites();

    await expect(view.writeFile("records/x.jsonl", "x")).rejects.toThrow("the store is stopped");
  });
});
