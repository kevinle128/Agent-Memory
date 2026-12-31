import { runMetadataStoreContract } from "./metadata-store.contract.js";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

runMetadataStoreContract(
  "sqlite",
  async () => new SqliteMetadataStore(":memory:"),
  async (store) => {
    await store.close();
  },
  {
    put: async (store, teamId, enabled, periods) => {
      (store as any).db
        .prepare("INSERT INTO meta_team_skill_analysis (team_id, enabled, periods, version, updated_at) VALUES (?,?,?,1,'2026-01-01T00:00:00.000Z')")
        .run(teamId, enabled ? 1 : 0, JSON.stringify(periods));
    },
    get: async (store, teamId) => {
      const row = (store as any).db.prepare("SELECT enabled, periods FROM meta_team_skill_analysis WHERE team_id = ?").get(teamId);
      return { enabled: !!row.enabled, periods: JSON.parse(row.periods) };
    },
  },
);
