/**
 * A standalone Core delivers the outbox rows left from before a restart without any request, and
 * stops the worker on shutdown.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { TdaiGateway } from "./server.js";

const SECRET = "Zq7Kp2Xm9LwEr4TyUi5OpAs8DfGhJk1N";

describe("gateway start with a pending webhook row", () => {
  let dir: string;
  let receiver: http.Server;
  const hits: Array<{ signature: string | undefined; body: any }> = [];
  const envBackup: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "gateway-webhook-"));
    hits.length = 0;
    for (const key of ["TDAI_METADATA_SQLITE_BASE_DIR", "TDAI_METADATA_BACKEND"]) envBackup[key] = process.env[key];
    process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "metadata");
    delete process.env.TDAI_METADATA_BACKEND;
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise<void>((resolve) => { receiver?.closeAllConnections(); receiver?.close(() => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends the pending row at start, with no request, and stops cleanly", async () => {
    receiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        hits.push({ signature: req.headers["x-am-signature"] as string | undefined, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        res.writeHead(200);
        res.end();
      });
    });
    const port = await new Promise<number>((resolve) => receiver.listen(0, "127.0.0.1", () => resolve((receiver.address() as AddressInfo).port)));

    // A database as a Core left it: one Plane session whose snapshot waited in the outbox.
    const dbDir = path.join(dir, "metadata", "tdai_metadata_default");
    mkdirSync(dbDir, { recursive: true });
    const seed = new SqliteMetadataStore(path.join(dbDir, "metadata.db"));
    await seed.init();
    const owner = await seed.createUser({ auth_provider: "local", external_id: "o", username: "owner" });
    const team = await seed.createTeam({ name: "t", owner_user_id: owner.user_id });
    await seed.upsertWebhook({ team_id: team.team_id, plane_host: "https://plane.local", workspace_slug: "vtc", url: `http://127.0.0.1:${port}/hook`, secret: SECRET, created_by_user_id: owner.user_id });
    const task = await seed.upsertTask({ task_id: crypto.randomUUID(), team_id: team.team_id, plane_host: "https://plane.local", workspace_slug: "vtc", creator_user_id: owner.user_id, source_type: "plane", source_key: "NT-1", title: "T" });
    if (!("task" in task)) throw new Error("seed failed");
    await seed.bindSession({ session_id: "s-restart", task_id: task.task.task_id, team_id: team.team_id, user_id: owner.user_id });
    expect(await seed.listOutbox()).toHaveLength(1);
    await seed.close();

    const gateway = new TdaiGateway({
      deployMode: "standalone",
      instanceId: "default",
      server: { port: 0, host: "127.0.0.1" },
      data: { baseDir: dir },
    });
    await gateway.start();
    try {
      const start = Date.now();
      while (hits.length === 0 && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 50));
      expect(hits).toHaveLength(1);
      expect(hits[0]!.signature).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(hits[0]!.body.session).toMatchObject({ session_id: "s-restart", task_key: "NT-1", state: "active" });
    } finally {
      await gateway.stop();
    }
  }, 60_000);

  it("does not start when the metadata store cannot be opened, so the server never answers /health", async () => {
    // A file where the store directory must be: opening the store fails.
    writeFileSync(path.join(dir, "blocked"), "x");
    process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "blocked", "metadata");
    const gateway = new TdaiGateway({
      deployMode: "standalone",
      instanceId: "default",
      server: { port: 0, host: "127.0.0.1" },
      data: { baseDir: dir },
    });
    await expect(gateway.start()).rejects.toThrow();
    await gateway.stop();
  }, 60_000);
});
