/**
 * Runs the task and session contract on MongoDB, on a one-node replica set so that transactions work.
 * It needs a local `mongod` binary, taken from MONGOMS_SYSTEM_BINARY or from PATH. Without one, the
 * suite is skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { MongoClient } from "mongodb";
import type { MongoMemoryReplSet } from "mongodb-memory-server";
import { MongoMetadataStore } from "./mongodb-adapter.js";
import { runTaskSessionsContract, makeMappedTeam, upsertInput } from "./task-sessions.contract.js";
import { MetadataService } from "../service/metadata-service.js";

function findMongod(): string | null {
  if (process.env.MONGOMS_SYSTEM_BINARY) return process.env.MONGOMS_SYSTEM_BINARY;
  try {
    const found = execFileSync("which", ["mongod"], { encoding: "utf8" }).trim();
    return found || null;
  } catch {
    return null;
  }
}

const mongodPath = findMongod();

if (!mongodPath) {
  describe.skip("task sessions: mongodb (no mongod binary found)", () => {});
} else {
  let server: MongoMemoryReplSet;
  let client: MongoClient;
  let dbSeq = 0;

  beforeAll(async () => {
    process.env.MONGOMS_SYSTEM_BINARY = mongodPath;
    const { MongoMemoryReplSet: ReplSet } = await import("mongodb-memory-server");
    server = await ReplSet.create({ replSet: { count: 1 } });
    client = new MongoClient(server.getUri());
    await client.connect();
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await server?.stop();
  });

  runTaskSessionsContract(
    "mongodb",
    async () => {
      dbSeq += 1;
      return new MongoMetadataStore(client, `task_sessions_${dbSeq}`, { useTransactions: true, ownsClient: false });
    },
    async (store) => {
      await store.close();
    },
  );

  describe("task sessions: mongodb existing data and transaction mode", () => {
    it("reads, lists and updates a task document written before the source key existed", async () => {
      dbSeq += 1;
      const dbName = `task_sessions_old_${dbSeq}`;
      await client.db(dbName).collection("meta_tasks").insertOne({
        task_id: "task-old-1",
        team_id: "team-old",
        creator_user_id: "usr-old",
        title: "Old task",
        description: null,
        source_type: "manual",
        source_url: null,
        status: "running",
        auto_assign_floating_assets: false,
        risk_level: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        metadata_json: "{}",
      });
      const store = new MongoMetadataStore(client, dbName, { useTransactions: true, ownsClient: false });
      try {
        await store.init();
        expect(await store.getTaskById("task-old-1")).toMatchObject({ title: "Old task", source_key: null });
        expect((await store.listTasks({ creator_user_id: "usr-old" })).items[0]).toMatchObject({ task_id: "task-old-1", source_key: null });
        expect(await store.updateTask("task-old-1", { title: "Renamed" }, "team-old")).toMatchObject({ title: "Renamed", source_key: null });
        const ctx = await makeMappedTeam(store);
        expect(await store.upsertTask({ ...upsertInput(ctx, ctx.owner.user_id), task_id: "task-old-1" })).toEqual({ conflict: "source" });
      } finally {
        await store.close();
      }
    });

    it("an existing session gets one open binding from its last update, and a second start adds none", async () => {
      dbSeq += 1;
      const dbName = `task_sessions_binds_${dbSeq}`;
      await client.db(dbName).collection("meta_task_sessions").insertOne({
        session_id: "s1", team_id: "t1", task_id: "k1", user_id: "u1", state: "active", harness: null, repo: null, turns: 0,
        started_at: "2026-12-14T08:00:00.000Z", ended_at: null, created_at: "2026-12-14T08:00:00.000Z", updated_at: "2026-12-14T09:00:00.000Z",
      });
      for (let i = 0; i < 2; i++) {
        const store = new MongoMetadataStore(client, dbName, { useTransactions: true, ownsClient: false });
        await store.init();
        await store.close();
      }
      const store = new MongoMetadataStore(client, dbName, { useTransactions: true, ownsClient: false });
      try {
        await store.init();
        expect(await client.db(dbName).collection("meta_task_session_binds").countDocuments({ session_id: "s1" })).toBe(1);
        expect(await store.sessionBindingAt("s1", "u1", Date.parse("2026-12-14T09:00:00.000Z"))).toEqual({ task_id: "k1", team_id: "t1" });
        expect(await store.sessionBindingAt("s1", "u1", Date.parse("2026-12-14T08:59:59.999Z"))).toBeNull();
      } finally {
        await store.close();
      }
    });

    it("refuses webhook registration when transactions are off", async () => {
      dbSeq += 1;
      const store = new MongoMetadataStore(client, `task_sessions_notx_${dbSeq}`, { useTransactions: false, ownsClient: false });
      try {
        await store.init();
        expect(store.supportsAtomicOutbox()).toBe(false);
        const service = new MetadataService(store);
        const owner = await store.createUser({ auth_provider: "local", external_id: "root-x", username: "root-x", user_type: "system_admin" });
        const team = await store.createTeam({ name: "t", owner_user_id: owner.user_id });
        await expect(
          service.registerWebhookForCaller(
            { team_id: team.team_id, url: "http://127.0.0.1:1/h", secret: "z".repeat(32), plane_host: "https://plane.local", workspace_slug: "vtc" },
            { token: "t", userId: owner.user_id, isAdmin: false, isSystemAdmin: true },
          ),
        ).rejects.toMatchObject({ code: "webhook_needs_transactions" });
      } finally {
        await store.close();
      }
    });
  });
}
