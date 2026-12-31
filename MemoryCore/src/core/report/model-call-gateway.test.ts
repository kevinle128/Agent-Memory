/** A started gateway removes the records with a team or a session, and finishes a removal that a stop left open. */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../../config.js";
import { TdaiGateway } from "../../gateway/server.js";
import { SqliteMetadataStore } from "../../metadata/store/sqlite-adapter.js";
import { keepModelCall } from "./llm-call-recorder.js";
import type { LlmCallStore } from "./llm-call-types.js";
import { MODEL_CALLS_FILE, ModelCallFile } from "./model-call-store.js";
import { modelCall, queryModelCalls } from "./model-call-test-support.js";

// Whether a record is written depends on the free space, so no test may depend on the disk of its machine.
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ bsize: 4096, bavail: 1e9 }) }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "model-call-gateway-"));
  vi.stubEnv("TDAI_METADATA_SQLITE_BASE_DIR", path.join(dir, "metadata"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function start() {
  const gateway = new TdaiGateway({
    deployMode: "standalone", instanceId: "default", server: { port: 0, host: "127.0.0.1" }, data: { baseDir: dir },
    memory: parseConfig({ llmCallLog: { keepTextStages: ["memory.l1-extract"] } }),
  });
  await gateway.start();
  const parts = gateway as unknown as { server: { address(): AddressInfo }; core: { getVectorStore(): Required<LlmCallStore> } };
  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${parts.server.address().port}${route}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-tdai-service-id": "default", authorization: "Bearer local", ...headers },
    });
    return res.status;
  };
  return { gateway, post, store: () => parts.core.getVectorStore() };
}

/** An admin with a key and one team, as a Core left them. */
async function seeded() {
  const dbDir = path.join(dir, "metadata", "tdai_metadata_default");
  mkdirSync(dbDir, { recursive: true });
  const seed = new SqliteMetadataStore(path.join(dbDir, "metadata.db"));
  await seed.init();
  const owner = await seed.createUser({ auth_provider: "local", external_id: "o", username: "owner", user_type: "system_admin" });
  const team = await seed.createTeam({ name: "t", owner_user_id: owner.user_id });
  const key = (await seed.getDefaultUserKey(owner.user_id))!.key_value;
  await seed.close();
  return { team: team.team_id, key };
}

const count = () => Number(queryModelCalls(dir, "SELECT COUNT(*) AS n FROM model_calls")[0]!.n);
const marks = () => queryModelCalls(dir, "SELECT kind, state FROM model_call_deleted ORDER BY kind");

describe("a started gateway", () => {
  it("removes the records with the session and the team that its routes delete", async () => {
    const { team, key } = await seeded();
    const g = await start();
    try {
      // Before the first record: the mark needs the file.
      expect(existsSync(path.join(dir, MODEL_CALLS_FILE))).toBe(false);
      expect(await g.post("/v2/conversation/delete", { session_ids: ["sess-0"] })).toBe(200);
      expect(marks()).toEqual([{ kind: "session", state: "done" }]);
      g.store().keepModelCall(modelCall({ teamId: team }));
      expect(count()).toBe(1);
      expect(await g.post("/v3/meta/team/delete", { team_ids: [team] }, { "x-tdai-user-key": key })).toBe(200);
      expect(count()).toBe(0);
      expect(marks()).toEqual([{ kind: "session", state: "done" }, { kind: "team", state: "done" }]);
    } finally {
      await g.gateway.stop();
    }
  }, 60_000);

  it("finishes after a start the removal of a team that is gone", async () => {
    await seeded();
    // As a stop between the removal in the store of the teams and the close of the mark leaves the file.
    const left = new ModelCallFile(path.join(dir, MODEL_CALLS_FILE));
    await left.delete("team", ["team-gone"], { create: true });
    left.close();
    expect(marks()).toEqual([{ kind: "team", state: "open" }]);

    const g = await start();
    try {
      await vi.waitFor(() => expect(marks()).toEqual([{ kind: "team", state: "done" }]), { timeout: 10_000 });
    } finally {
      await g.gateway.stop();
    }
  }, 60_000);

  it("keeps no pass of a failed removal that has ended", async () => {
    const { team, key } = await seeded();
    const g = await start();
    vi.spyOn(SqliteMetadataStore.prototype, "deleteTeams").mockImplementation(() => {
      throw new Error("forced failure");
    });
    const { modelCallPasses } = g.gateway as unknown as { modelCallPasses: Map<unknown, unknown> };
    try {
      g.store().keepModelCall(modelCall({ teamId: team }));
      expect(await g.post("/v3/meta/team/delete", { team_ids: [team] }, { "x-tdai-user-key": key })).not.toBe(200);
      // The team is there: the pass takes the mark away and ends.
      await vi.waitFor(() => expect(marks()).toEqual([]));
      // The pass of the start of Core stays: there is one for each served instance.
      await vi.waitFor(() => expect([...modelCallPasses.keys()]).toEqual(["default"]));
    } finally {
      vi.restoreAllMocks();
      await g.gateway.stop();
    }
  }, 60_000);

  it("stops the pass that a failed removal started, while it waits to read again", async () => {
    const { team, key } = await seeded();
    const g = await start();
    const { modelCallPasses } = g.gateway as unknown as { modelCallPasses: Map<unknown, { done: Promise<void> }> };
    let running: { done: Promise<void> }[] = [];
    let reads = 0;
    let failed = false;
    const read = SqliteMetadataStore.prototype.getTeamById;
    vi.spyOn(SqliteMetadataStore.prototype, "deleteTeams").mockImplementation(() => {
      failed = true;
      throw new Error("forced failure");
    });
    vi.spyOn(SqliteMetadataStore.prototype, "getTeamById").mockImplementation(function (this: SqliteMetadataStore, id) {
      if (!failed) return read.call(this, id);
      reads++;
      throw new Error("the read fails");
    });
    try {
      g.store().keepModelCall(modelCall({ teamId: team }));
      expect(await g.post("/v3/meta/team/delete", { team_ids: [team] }, { "x-tdai-user-key": key })).not.toBe(200);
      await vi.waitFor(() => expect(reads).toBeGreaterThan(0));
      // The start of Core has one pass, the failed removal has its own.
      expect(modelCallPasses.size).toBe(2);
      running = [...modelCallPasses.values()];
    } finally {
      await g.gateway.stop();
      vi.restoreAllMocks();
    }
    const ended = Promise.all(running.map((pass) => pass.done)).then(() => "ended");
    expect(await Promise.race([ended, new Promise((r) => setTimeout(() => r("waits"), 1000))])).toBe("ended");
    expect(marks()).toEqual([{ kind: "team", state: "open" }]);
  }, 60_000);

  it("writes the record of a call that ended just before the stop", async () => {
    await seeded();
    const g = await start();
    const store = g.store();
    // As a call whose answer went back a moment ago: its record is not written yet.
    const config = parseConfig({ llmCallLog: { keepTextStages: ["memory.l1-extract"] } }).llmCallLog;
    keepModelCall({ config, getStore: () => new Promise<LlmCallStore>((go) => setTimeout(() => go(store), 400)) }, modelCall());
    await g.gateway.stop();
    expect(count()).toBe(1);
  }, 60_000);
});
