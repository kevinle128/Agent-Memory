/**
 * What a started Core gives to the task analysis switch of a team: the search of the server, the model that splits and the
 * stops of the search. Read over HTTP, as the web reads it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseConfig } from "../config.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { SkillSuggestionStore } from "../skill-suggestions/store.js";
import { TdaiGateway } from "./server.js";

describe("the task analysis switch on a started gateway", () => {
  let dir: string;
  const envBackup: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gateway-analysis-"));
    for (const key of ["TDAI_METADATA_SQLITE_BASE_DIR", "TDAI_METADATA_BACKEND", "DEVICE_LOGINS_ENABLED"]) envBackup[key] = process.env[key];
    process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "metadata");
    delete process.env.TDAI_METADATA_BACKEND;
    delete process.env.DEVICE_LOGINS_ENABLED;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** `split` saves a source and the setting of the model that splits, as its update route does. */
  async function read(searchOn: boolean, during: (gateway: TdaiGateway, teamId: string) => void = () => {}, split = false) {
    const dbDir = path.join(dir, "metadata", "tdai_metadata_default");
    mkdirSync(dbDir, { recursive: true });
    const seed = new SqliteMetadataStore(path.join(dbDir, "metadata.db"));
    await seed.init();
    const owner = await seed.createUser({ auth_provider: "local", external_id: "o", username: "owner", user_type: "system_admin" });
    const team = await seed.createTeam({ name: "t", owner_user_id: owner.user_id });
    const key = (await seed.getDefaultUserKey(owner.user_id))!.key_value;
    if (split) {
      const seen = "2026-01-01T00:00:00.000Z";
      const source = await seed.createInstanceUpstreamGroup({
        group_type: "custom", name: "api-a", mode: "custom_unified", base_url: "https://models.example.com", api_key: "test-key", enabled: true,
        source_name: "api-a", source_provider: "other", source_formats: ["anthropic-messages"], source_agents: [], source_enabled: true,
        source_models: [{ id: "split-model", display_name: "split-model", enabled: true, available: true, first_seen_at: seen, last_seen_at: seen }],
      } as never);
      await seed.upsertConfigParam({
        scope: "global", user_id: null, module: "skill_split", param_name: "setting", description: "d",
        param_value: JSON.stringify({ enabled: true, source_group_id: source.group_id, model: "split-model", thinking: "medium" }),
      });
    }
    await seed.close();

    const gateway = new TdaiGateway({
      deployMode: "standalone",
      instanceId: "default",
      server: { port: 0, host: "127.0.0.1" },
      data: { baseDir: dir },
      llm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key", model: "server-model", provider: "openai" },
      memory: parseConfig({ llm: { enabled: true, baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key", model: "server-model", provider: "openai" }, skillSuggestions: { enabled: searchOn } }),
    });
    await gateway.start();
    try {
      during(gateway, team.team_id);
      const { port } = (gateway as unknown as { server: { address(): AddressInfo } }).server.address();
      const response = await fetch(`http://127.0.0.1:${port}/v3/meta/team-skill-analysis/get`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": key },
        body: JSON.stringify({ team_id: team.team_id }),
      });
      return ((await response.json()) as { data: any }).data;
    } finally {
      await gateway.stop();
    }
  }

  it("answers without the database of the search, and says that the search is off", async () => {
    expect(await read(false)).toMatchObject({
      mode: "off", user_ids: [], server_enabled: false, sessions: null,
      // The server has a model of its own, and it does not count.
      models: { model: { state: "missing", stop: null }, pair: { state: "missing" }, embedding: { state: "missing" }, judge: { state: "missing" }, group: { state: "missing" } },
    });
  }, 60_000);

  it("answers that the model that splits is ready once its setting is saved", async () => {
    expect(await read(false, () => {}, true)).toMatchObject({ models: { model: { state: "ready", stop: null } } });
  }, 60_000);

  it("says that the search is on, and shows the stops that the search stored", async () => {
    const db = new DatabaseSync(":memory:");
    const stops = new SkillSuggestionStore(db);
    stops.init();
    stops.stopProvider("model", "split", "provider_quota status=429 provider=openai step=split", 1_000, 2_000);
    const data = await read(true, (gateway, teamId) => {
      stops.noteTurns([{ userId: "u", sessionId: "s", agentKey: "a", endedAt: 1_000 }], 1_000, 0);
      stops.openWork(stops.takeDue(2_000)!, teamId, "digest", "version", false);
      (gateway as unknown as { skillReader: { store: SkillSuggestionStore } }).skillReader = { store: stops };
    }, true);
    db.close();
    expect(data).toMatchObject({
      server_enabled: true,
      sessions: { done: 0, waiting: 1, failed: 0 },
      models: {
        model: {
          state: "stopped",
          stop: {
            step: "split", model: "split-model", reason: "provider_quota", problem: "quota",
            since: new Date(1_000).toISOString(), next_at: new Date(2_000).toISOString(),
          },
        },
      },
    });
  }, 60_000);
});
