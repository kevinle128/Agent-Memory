/**
 * Runs the metadata store contract on MongoDB. It needs a local `mongod` binary, taken from
 * MONGOMS_SYSTEM_BINARY or from PATH. Without one, the suite is skipped.
 */
import { afterAll, beforeAll, describe } from "vitest";
import { execFileSync } from "node:child_process";
import { MongoClient } from "mongodb";
import type { MongoMemoryServer } from "mongodb-memory-server";
import { MongoMetadataStore } from "./mongodb-adapter.js";
import { runMetadataStoreContract } from "./metadata-store.contract.js";
import { runModelSourceServiceContract } from "./model-source.service.contract.js";
import { runClientSourcesServiceContract } from "./client-sources.service.contract.js";
import { runSubscriptionPoolTeamScopeContract } from "./subscription-pool-team-scope.contract.js";
import { runSkillJudgeSettingContract } from "./skill-judge-setting.service.contract.js";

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
  describe.skip("metadata store: mongodb (no mongod binary found)", () => {});
} else {
  let server: MongoMemoryServer;
  let client: MongoClient;
  let dbSeq = 0;

  beforeAll(async () => {
    process.env.MONGOMS_SYSTEM_BINARY = mongodPath;
    const { MongoMemoryServer: Server } = await import("mongodb-memory-server");
    server = await Server.create();
    client = new MongoClient(server.getUri());
    await client.connect();
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await server?.stop();
  });

  runMetadataStoreContract(
    "mongodb",
    async () => {
      dbSeq += 1;
      // A standalone server has no transactions, so the store runs without them.
      return new MongoMetadataStore(client, `meta_store_${dbSeq}`, {
        useTransactions: false,
        ownsClient: false,
      });
    },
    async (store) => {
      await store.close();
    },
    {
      put: async (store, teamId, enabled, periods) => {
        await (store as any).col("meta_team_skill_analysis").insertOne({ team_id: teamId, enabled, periods, version: 1, updated_at: "2026-01-01T00:00:00.000Z" });
      },
      get: async (store, teamId) => {
        const row = await (store as any).col("meta_team_skill_analysis").findOne({ team_id: teamId });
        return { enabled: row.enabled, periods: row.periods };
      },
    },
  );

  runModelSourceServiceContract(
    "mongodb",
    async () => {
      dbSeq += 1;
      return new MongoMetadataStore(client, `meta_source_${dbSeq}`, {
        useTransactions: false,
        ownsClient: false,
      });
    },
    async (store) => {
      await store.close();
    },
  );

  runClientSourcesServiceContract(
    "mongodb",
    async () => {
      dbSeq += 1;
      return new MongoMetadataStore(client, `meta_client_source_${dbSeq}`, {
        useTransactions: false,
        ownsClient: false,
      });
    },
    async (store) => {
      await store.close();
    },
  );

  runSubscriptionPoolTeamScopeContract(
    "mongodb",
    async () => {
      dbSeq += 1;
      return new MongoMetadataStore(client, `meta_pool_team_${dbSeq}`, {
        useTransactions: false,
        ownsClient: false,
      });
    },
    async (store) => {
      await store.close();
    },
  );

  runSkillJudgeSettingContract(
    "mongodb",
    async () => {
      dbSeq += 1;
      return new MongoMetadataStore(client, `meta_skill_judge_${dbSeq}`, {
        useTransactions: false,
        ownsClient: false,
      });
    },
    async (store) => {
      await store.close();
    },
  );
}
