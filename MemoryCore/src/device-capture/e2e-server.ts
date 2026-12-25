/**
 * End-to-end harness: the capture side of Core on its own port, for a run on a test machine. Real pieces: the metadata store
 * with real users and a device key, the device gateway, the capture service and its plain history, and the real SQLite L0 store
 * that extraction reads, and the metadata routes that the Panel calls. Not in it: the rest of the gateway (search, LLM calls).
 * `/_e2e/*` routes read the L0 store, move the clock of the staged-part cleanup and add people and turns; they exist only in
 * this file.
 *
 *   npx tsx src/device-capture/e2e-server.ts <work dir>      (writes <work dir>/core.json with the port and the keys)
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { answerRetiredCaptureRoute, DeviceGateway, isRetiredCaptureRoute } from "../device-logins/gateway-glue.js";
import { poolPortOf } from "../device-logins/pool-port.js";
import { MemoryRefreshKeys } from "../device-logins/refresh-keys.js";
import { DeviceLoginService } from "../device-logins/service.js";
import { DeviceLoginStore } from "../device-logins/store.js";
import { testConfig } from "../device-logins/test-fixtures.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { createIdentityResolver } from "./identity.js";
import { handleV3MetaRoute } from "../metadata/router/v3-meta-router.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { DeviceCaptureService } from "./service.js";
import { DeviceCaptureStore, captureDbPath } from "./store.js";
import { claudeExchangeRows } from "./test-support.js";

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

const server = http.createServer((req, res) => {
  // As in Core, a retired capture route is answered before any body is read.
  if (isRetiredCaptureRoute(new URL(req.url ?? "/", "http://x").pathname)) return answerRetiredCaptureRoute(req, res);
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
      // A second person of the harness: `role` "admin" or "member" joins the team; "system_admin" joins nothing.
      if (url === "/_e2e/person") {
        const username = String(body.username);
        const user = await metaStore.createUser({ auth_provider: "local", external_id: username, username, user_type: body.role === "system_admin" ? "system_admin" : undefined });
        if (body.role === "admin" || body.role === "member") await metaStore.addTeamMember({ team_id: identity.team, user_id: user.user_id, role: body.role });
        const deviceKey = await (meta as unknown as { createUserKey(u: string, i: object, admin?: boolean): ReturnType<MetadataService["createUserKey"]> }).createUserKey(user.user_id, { name: `paseo:${username}`, kind: "device" }, true);
        return send(res, 200, { userId: user.user_id, userKey: (await metaStore.getDefaultUserKey(user.user_id))!.key_value, deviceKey: deviceKey.key_value });
      }
      // One complete turn of a person in the team, on one of the two seeded tasks or on none.
      if (url === "/_e2e/turn") {
        const userId = String(body.userId);
        const turnId = String(body.turnId);
        const agent = `ag-${turnId}`;
        const ended = Date.now() - 1000;
        await capture.ingest({ deviceId: `dev-${userId}`, userId }, {
          batch_id: `b-${turnId}`, stream_id: `s-${turnId}`, from_seq: 1, to_seq: 3,
          rows: claudeExchangeRows(1, agent, String(body.prompt), String(body.answer), ended),
          turns: [{ turn_id: turnId, session_id: String(body.sessionId), tool: "claude", key: { agent }, end_seq: 3, ended_at: ended, injected: null }],
        });
        await capture.settle();
        const stored = captureStore.turnsOf(userId, 1, 0, { turnId })[0]!;
        captureStore.setTaskAndTeam(stored, identity.tasks[Number(body.task)] ?? null, identity.team);
        return send(res, 200, { ok: true });
      }
      if (url === "/_e2e/counts") return send(res, 200, { ...captureStore.counts(), l0: Number(await memory.countL0Exact?.()) });
      if (url === "/_e2e/clock") {
        offsetMs = Number(body.offset_days) * 86_400_000;
        return send(res, 200, { ok: true });
      }
      if (url === "/_e2e/retention") return send(res, 200, await capture.runRetention());
      if (url.startsWith("/v3/meta/")) {
        if (req.headers.authorization !== BEARER) return send(res, 401, { code: 401, message: "unauthorized" });
        const handled = await handleV3MetaRoute(req, res, url, req.method ?? "", async <T>() => body as T, send, {
          getMetadataService: () => meta,
          logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
          getSupportedAgents: () => [],
        });
        if (handled) return;
      }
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
