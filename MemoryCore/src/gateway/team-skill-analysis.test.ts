/**
 * What a started Core gives to the task analysis switch of a team: the search of the server, the server model and the stops
 * of the search. Read over HTTP, as the web reads it.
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

  async function read(searchOn: boolean, during: (gateway: TdaiGateway) => void = () => {}, provider: "openai" | "proxy" = "openai") {
    const dbDir = path.join(dir, "metadata", "tdai_metadata_default");
    mkdirSync(dbDir, { recursive: true });
    const seed = new SqliteMetadataStore(path.join(dbDir, "metadata.db"));
    await seed.init();
    const owner = await seed.createUser({ auth_provider: "local", external_id: "o", username: "owner", user_type: "system_admin" });
    const team = await seed.createTeam({ name: "t", owner_user_id: owner.user_id });
    const key = (await seed.getDefaultUserKey(owner.user_id))!.key_value;
    await seed.close();

    const gateway = new TdaiGateway({
      deployMode: "standalone",
      instanceId: "default",
      server: { port: 0, host: "127.0.0.1" },
      data: { baseDir: dir },
      llm: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key", model: "server-model", provider: "openai" },
      memory: parseConfig({ llm: { enabled: true, baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key", model: "server-model", provider }, skillSuggestions: { enabled: searchOn } }),
    });
    await gateway.start();
    try {
      during(gateway);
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
      enabled: false, server_enabled: false,
      models: { model: { state: "ready", stop: null }, jev: { state: "missing" }, embedding: { state: "missing" }, judge: { state: "missing" } },
    });
  }, 60_000);

  it("answers that the server model is missing when the server cannot build it", async () => {
    // A proxy provider without the key that it needs.
    expect(await read(false, () => {}, "proxy")).toMatchObject({ models: { model: { state: "missing", stop: null } } });
  }, 60_000);

  it("says that the search is on, and shows the stops that the search stored", async () => {
    const db = new DatabaseSync(":memory:");
    const stops = new SkillSuggestionStore(db);
    stops.init();
    stops.stopProvider("model", "split", "provider_quota status=429 provider=openai step=split", 1_000, 2_000);
    const data = await read(true, (gateway) => {
      (gateway as unknown as { skillReader: { store: SkillSuggestionStore } }).skillReader = { store: stops };
    });
    db.close();
    expect(data).toMatchObject({
      server_enabled: true,
      models: { model: { state: "stopped", stop: { step: "split", model: "server-model", reason: "provider_quota", next_at: new Date(2_000).toISOString() } } },
    });
  }, 60_000);
});
