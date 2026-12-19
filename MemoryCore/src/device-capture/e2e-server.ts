/**
 * End-to-end harness: the capture side of Core on its own port, for a run on a test machine. Real pieces: the metadata store
 * with real users and a device key, the device gateway, the capture service and its plain history, and the real SQLite L0 store
 * that extraction reads. Not in it: the rest of the gateway (search, LLM calls). `/_e2e/*` routes read the L0 store and move
 * the clock of the retention; they exist only in this file.
 *
 *   npx tsx src/device-capture/e2e-server.ts <work dir>      (writes <work dir>/core.json with the port and the keys)
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { parseJsonBody } from "../gateway/server.js";
import { DeviceGateway } from "../device-logins/gateway-glue.js";
import { poolPortOf } from "../device-logins/pool-port.js";
import { MemoryRefreshKeys } from "../device-logins/refresh-keys.js";
import { DeviceLoginService } from "../device-logins/service.js";
import { DeviceLoginStore } from "../device-logins/store.js";
import { testConfig } from "../device-logins/test-fixtures.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { createIdentityResolver } from "./identity.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { resolveCaptureBodyLimits } from "../utils/env-config.js";
import { DeviceCaptureService } from "./service.js";
import { DeviceCaptureStore, captureDbPath } from "./store.js";

const work = process.argv[2];
if (!work) throw new Error("usage: e2e-server.ts <work dir>");
mkdirSync(work, { recursive: true, mode: 0o700 });
const BEARER = "Bearer e2e-gateway-token";
const INSTANCE = "default";

const metaFile = path.join(work, "metadata.db");
// A work folder that a run left behind keeps its owner and keys, so Core of another revision can start on the same data.
// Both files must be there: init() below creates the database, so the check has to come first.
const coreFile = path.join(work, "core.json");
type Identity = { userId: string; deviceKey: string; ownerKey: string; team: string; agent: string; tasks: string[] };
const previous = existsSync(coreFile) && existsSync(metaFile) ? (JSON.parse(readFileSync(coreFile, "utf8")) as Identity) : null;
const metaStore = new SqliteMetadataStore(metaFile);
await metaStore.init();
const meta = new MetadataService(metaStore);
let identity: Identity;
if (previous) identity = previous;
else {
  const user = await metaStore.createUser({ auth_provider: "local", external_id: "owner", username: "owner" });
  const deviceKey = await (meta as unknown as { createUserKey(u: string, i: object, admin?: boolean): ReturnType<MetadataService["createUserKey"]> }).createUserKey(user.user_id, { name: "paseo:e2e", kind: "device" }, true);
  const ownerKey = (await metaStore.getDefaultUserKey(user.user_id))!;
  // One team with the owner in it, the owner's own agent, and two tasks, so a session can be bound to one and moved to the other.
  const team = await metaStore.createTeam({ name: "e2e-team", owner_user_id: user.user_id });
  const agent = await metaStore.createAgent({ team_id: team.team_id, owner_user_id: user.user_id, name: "e2e-agent" });
  const tasks = [];
  for (const title of ["e2e task A", "e2e task B"]) tasks.push((await metaStore.createTask({ team_id: team.team_id, creator_user_id: user.user_id, title })).task_id);
  identity = { userId: user.user_id, deviceKey: deviceKey.key_value, ownerKey: ownerKey.key_value, team: team.team_id, agent: agent.agent_id, tasks };
}

const config = testConfig({ keyring: { activeId: "k1", keys: new Map([["k1", randomBytes(32)]]) } });
const loginStore = new DeviceLoginStore(metaFile);
loginStore.init();
const logins = new DeviceLoginService(loginStore, new MemoryRefreshKeys(), config, { info: () => {}, warn: () => {} }, poolPortOf(meta));
await logins.start();

const memory = new VectorStore(path.join(work, "memory.db"), 0);
await memory.init();

const resolver = createIdentityResolver(async () => meta, { warn: (m) => console.log(m) });
let offsetMs = 0;
const captureStore = new DeviceCaptureStore(captureDbPath(metaFile));
captureStore.init();
const capture = new DeviceCaptureService({
  store: captureStore,
  sink: {
    upsert: async (records) => {
      for (const r of records) if (!memory.upsertL0(r, undefined)) throw new Error(`upsertL0 failed for ${r.id}`);
    },
    deleteIds: async (ids) => {
      for (const id of ids) await memory.deleteL0(id);
    },
  },
  resolveIdentity: (userId, taskTeamId) => resolver.resolve(userId, taskTeamId),
  checkTask: (claim) => resolver.checkTask(claim),
  now: () => Date.now() + offsetMs,
  log: { info: (m) => console.log(m), warn: (m) => console.log(m) },
});

const gateway = new DeviceGateway({
  service: logins,
  capture,
  instanceId: INSTANCE,
  checkBearer: (req) => req.headers.authorization === BEARER,
  getMetadataService: async () => meta,
  log: { warn: () => {} },
});

const send = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const limits = resolveCaptureBodyLimits();
const server = http.createServer((req, res) => {
  // The capture route goes through the real parser with its limits, as in Core.
  if (req.method === "POST" && new URL(req.url ?? "/", "http://x").pathname.startsWith("/v1/devices/capture")) {
    void parseJsonBody(req, limits.wire, limits.decoded)
      .then((body) => gateway.handleHttp(req, res, body, send))
      .catch((e: Error) => send(res, 400, { error: e.message }));
    return;
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    void (async () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? "/", "http://x").pathname;
      if (url === "/_e2e/l0") {
        const rows = await memory.queryL0ForL1(String(body.session_key), 0, 200);
        return send(res, 200, { rows: rows.map((r) => ({ id: r.record_id, session: r.session_id, role: r.role, text: r.message_text, team: r.team_id, user: r.user_id, agent: r.agent_id, task: r.task_id, at: r.recorded_at })) });
      }
      // Binds a session of the owner to one of the two seeded tasks (`task`: 0 or 1), as the plugin does for a linked pane.
      if (url === "/_e2e/bind") {
        const task = identity.tasks[Number(body.task)];
        if (!task) return send(res, 400, { error: "task must be 0 or 1" });
        const bound = await meta.bindSessionForCaller({ session_id: String(body.session_id), task_id: task }, { token: "e2e", userId: identity.userId, isAdmin: false, isSystemAdmin: false });
        return send(res, 200, { task, session: bound.session_id });
      }
      if (url === "/_e2e/counts") return send(res, 200, { ...captureStore.counts(), l0: Number(await memory.countL0Exact?.()) });
      if (url === "/_e2e/clock") {
        offsetMs = Number(body.offset_days) * 86_400_000;
        return send(res, 200, { ok: true });
      }
      if (url === "/_e2e/retention") return send(res, 200, await capture.runRetention());
      if (url.startsWith("/v1/devices/") && req.method === "POST") return void (await gateway.handleHttp(req, res, body, send));
      res.writeHead(404).end();
    })().catch((e: Error) => send(res, 500, { error: e.message }));
  });
});
gateway.attach(server);
await new Promise<void>((r) => server.listen(Number(process.env.E2E_CORE_PORT ?? 0), "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
writeFileSync(coreFile, JSON.stringify({ port, bearer: BEARER, instance: INSTANCE, ...identity, pid: process.pid }), { mode: 0o600 });
console.log(`e2e core on ${port}`);
process.on("SIGTERM", () => process.exit(0));
