/**
 * Shared set-up for the device channel tests: a real metadata store with real users, teams, pools and
 * keys, the gateway glue, an HTTP server with the upgrade, and a WebSocket client.
 *
 * Alice is the admin of team A and Carol a plain member of it; Bob is the admin of team B. Each team has a
 * pool of every provider. `seedLogin` adds a pool account to the team of a client.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import type { Provisioner } from "../device-capture/default-agent.js";
import { DeviceCaptureService, type CaptureResult, type L0Row } from "../device-capture/service.js";
import { captureFrame } from "../device-capture/test-support.js";
import { DeviceCaptureStore, captureDbPath } from "../device-capture/store.js";
import { parseJsonBody } from "../gateway/server.js";
import { resolveCaptureBodyLimits } from "../utils/env-config.js";
import type { DeviceLoginConfig } from "./config.js";
import { DeviceGateway } from "./gateway-glue.js";
import { deviceIdOf } from "./identity.js";
import type { ServerMessage } from "./messages.js";
import { SubscriptionProviderError, type SubscriptionProviderAdapter } from "../subscription-pool/providers/types.js";
import type { SubscriptionQuotaWindow } from "../metadata/types.js";
import { poolPortOf, type PoolPort } from "./pool-port.js";
import { MemoryRefreshKeys, type RefreshKeys } from "./refresh-keys.js";
import { DeviceLoginService } from "./service.js";
import { DeviceLoginStore } from "./store.js";
import { testConfig } from "./test-fixtures.js";

export const INSTANCE = "default";
export const BEARER = "Bearer gateway-secret";
export const ID = "claude:a@x.com";

const POOL_AGENTS = [
  { agent_source: "claude-code", protocol: "anthropic", display_name: "Claude Code" },
  { agent_source: "codex", protocol: "openai-responses", display_name: "Codex" },
] as const;

const POOL_PROVIDER = { claude: "claude", codex: "codex", agy: "antigravity" } as const;

/** The install id the test client sends for a user key: one install per key unless a test names another. */
export const installOf = (userKey: string): string => `inst-${createHash("sha1").update(userKey).digest("hex").slice(0, 12)}`;

export interface Client {
  userId: string;
  deviceId: string;
  ws: WebSocket;
  frames: ServerMessage[];
  send(m: unknown): void;
  waitFor(type: string): Promise<ServerMessage>;
  /** Sends one capture message (kind 1 batch, 2 part) and resolves with the `capture-result` that carries its request id. */
  capture(kind: 1 | 2, body: unknown, requestId?: string): Promise<CaptureResult>;
  closed: Promise<{ code: number; reason: string }>;
}

let cleanup: Array<() => Promise<void> | void> = [];
/** Call from afterEach: stops every gateway, service and database a test opened. */
export async function runCleanup(): Promise<void> {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
}

export async function setup(opts: { pool?: (real: PoolPort) => PoolPort; keys?: RefreshKeys; config?: Partial<DeviceLoginConfig>; devicesRefreshTokens?: boolean; provisioner?: Provisioner } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "dl-gw-"));
  const file = path.join(dir, "metadata.db");
  const metaStore = new SqliteMetadataStore(file);
  await metaStore.init();
  const meta = new MetadataService(metaStore);
  // What the provider's usage API answers per pool account. An account with no entry makes the usage call fail.
  const usageReadings = new Map<string, SubscriptionQuotaWindow[]>();
  const usageCalls: string[] = [];
  // An account with a status here makes the usage API answer with it (401: the provider refused the token).
  const usageStatus = new Map<string, number>();
  // Every provider refresh call Core made itself. Devices refresh the tokens when `devicesRefreshTokens` is on.
  const refreshCalls: string[] = [];
  const logs: string[] = [];
  // A usage check of an account with a gate here waits for it, so a test can keep a check running.
  const usageGate = new Map<string, Promise<void>>();
  // The pool tells the service about each account write, as the gateway wires it.
  const live: { service?: DeviceLoginService } = {};
  meta.setSubscriptionPoolHooks({
    onAccountChanged: (_instance, change) => live.service?.onAccountChanged(change),
    devicesRefreshTokens: opts.devicesRefreshTokens,
    adapterFor: (provider) => ({
      provider,
      refresh: async (refreshToken: string) => {
        refreshCalls.push(refreshToken);
        throw new Error("refresh unavailable");
      },
      fetchUsage: async (_token, _providerAccountId, options) => {
        usageCalls.push(options?.accountId ?? "");
        await usageGate.get(options?.accountId ?? "");
        const status = usageStatus.get(options?.accountId ?? "");
        if (status !== undefined) throw new SubscriptionProviderError(`provider returned ${status}`, status === 401, status);
        const windows = usageReadings.get(options?.accountId ?? "");
        if (!windows) throw new Error("usage unavailable");
        return { windows, resetCredits: null };
      },
    } as unknown as SubscriptionProviderAdapter),
  });

  const mkUser = async (name: string, userType?: "system_admin") => {
    const u = await metaStore.createUser({ auth_provider: "local", external_id: name, username: name, user_type: userType });
    return u.user_id;
  };
  const adminId = await mkUser("root", "system_admin");
  const userA = await mkUser("alice");
  const userB = await mkUser("bob");
  const userC = await mkUser("carol");
  // Team A: alice (admin) and carol (member). Team B: bob (admin). Each team has a pool of every provider.
  const teamOf: Record<string, string> = {};
  for (const [name, owner, members] of [["team-a", userA, [[userA, "admin"], [userC, "member"]]], ["team-b", userB, [[userB, "admin"]]]] as const) {
    const team = await metaStore.createTeam({ name, owner_user_id: owner });
    teamOf[name] = team.team_id;
    for (const [user, role] of members) await metaStore.addTeamMember({ team_id: team.team_id, user_id: user, role });
    for (const provider of ["claude", "codex", "antigravity"] as const) await meta.enableSubscriptionPool(team.team_id, provider, [...POOL_AGENTS]);
  }
  const poolGroup = async (teamId: string, provider: string) =>
    (await metaStore.listInstanceUpstreamGroups({ mode: "subscription_pool", team_id: teamId }, [])).find((g) => g.name === `${provider} subscription pool`)!.group_id;
  // Only the issuing path marks a key as a device key; the caller there is a system admin.
  const deviceKey = (userId: string, name: string) =>
    (meta as unknown as { createUserKey(u: string, i: object, admin?: boolean): ReturnType<MetadataService["createUserKey"]> })
      .createUserKey(userId, { name: `paseo:${name}`, kind: "device" }, true);
  const keys = {
    a1: await deviceKey(userA, "laptop"),
    a2: await deviceKey(userA, "desktop"),
    b1: await deviceKey(userB, "bob-laptop"),
    c1: await deviceKey(userC, "carol-laptop"),
    // A device key whose owner is a system admin: it must still act for itself only.
    adminDevice: await deviceKey(adminId, "admin-laptop"),
    aDefault: (await metaStore.getDefaultUserKey(userA))!,
    bDefault: (await metaStore.getDefaultUserKey(userB))!,
    cDefault: (await metaStore.getDefaultUserKey(userC))!,
    admin: (await metaStore.getDefaultUserKey(adminId))!,
    // An ordinary user key that only carries the device name.
    aNamed: await meta.createUserKey(userA, { name: "paseo:evil" }),
  };

  const config = testConfig(opts.config);
  const store = new DeviceLoginStore(file);
  store.init();
  const realPool = poolPortOf(meta);
  const service = new DeviceLoginService(store, opts.keys ?? new MemoryRefreshKeys(), config, { info: (m) => void logs.push(m), warn: () => {} }, opts.pool ? opts.pool(realPool) : realPool);
  live.service = service;
  await service.start();
  // The capture history has its own file beside it, as in Core; the L0 sink is a map here.
  const captureStore = new DeviceCaptureStore(captureDbPath(file));
  captureStore.init();
  const l0 = new Map<string, L0Row>();
  const capture = new DeviceCaptureService({
    store: captureStore,
    sink: { upsert: async (rs) => void rs.forEach((r) => l0.set(r.id, r)), deleteIds: async (ids) => void ids.forEach((i) => l0.delete(i)) },
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    provisioner: opts.provisioner,
    now: Date.now,
    log: { info: () => {}, warn: () => {} },
  });
  const gateway = new DeviceGateway({
    service,
    capture,
    instanceId: INSTANCE,
    checkBearer: (req) => req.headers.authorization === BEARER,
    getMetadataService: async () => meta,
    log: { warn: () => {} },
  });
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/v1/devices/") && req.method === "POST") {
      // The real parser, with the capture limits, so a compressed upload takes the path it takes in Core.
      const limits = resolveCaptureBodyLimits();
      const stats = { wireBytes: 0, decodedBytes: 0 };
      void parseJsonBody(req, limits.wire, limits.decoded, stats).then((body) => gateway.handleHttp(req, res, body, (r, status, out) => {
        r.writeHead(status, { "content-type": "application/json" });
        r.end(JSON.stringify(out));
      }, { ...stats, receiveMs: 0 })).catch(() => { res.writeHead(400); res.end(); });
    } else { res.writeHead(404); res.end(); }
  });
  gateway.attach(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  cleanup.push(async () => {
    await service.stop();
    captureStore.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await metaStore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Opens the channel. The client sends a heartbeat with every Client Type installed, unless `tools` says
   * otherwise (`null`: no heartbeat at all). The install id is the key's own unless a header names another.
   */
  const connect = (userKey: string, headers: Record<string, string> = {}, o: { tools?: string[] | null } = {}) => new Promise<Client>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, {
      headers: { authorization: BEARER, "x-tdai-service-id": INSTANCE, "x-tdai-user-key": userKey, "x-tdai-install-id": installOf(userKey), ...headers },
    });
    const frames: ServerMessage[] = [];
    const waiters: Array<{ type: string; fn: (m: ServerMessage) => void }> = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as ServerMessage;
      // A capture reply belongs to the `capture` call that sent the request, not to `waitFor`.
      if (m.type === "capture-result") return;
      const w = waiters.findIndex((x) => x.type === m.type);
      if (w >= 0) waiters.splice(w, 1)[0]!.fn(m);
      else frames.push(m);
    });
    const closed = new Promise<{ code: number; reason: string }>((r) => ws.on("close", (code, reason) => r({ code, reason: reason.toString() })));
    ws.on("error", reject);
    ws.on("unexpected-response", (_req, res) => reject(new Error(`status ${res.statusCode}`)));
    ws.on("open", () => {
      const record = store.resolveDeviceKey(userKey, Date.now());
      const install = headers["x-tdai-install-id"] ?? installOf(userKey);
      const client: Client = {
        userId: record?.userId ?? "", deviceId: record ? deviceIdOf(record.userId, install) : "",
        ws, frames, closed,
        send: (m) => ws.send(JSON.stringify(m)),
        capture: (kind, body, requestId = randomBytes(16).toString("hex")) => new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error("no capture-result")), 5000);
          const on = (d: Buffer) => {
            const m = JSON.parse(d.toString()) as ServerMessage;
            if (m.type !== "capture-result" || m.request_id !== requestId) return;
            clearTimeout(t);
            ws.off("message", on);
            res(m);
          };
          ws.on("message", on);
          ws.send(captureFrame(kind, requestId, body));
        }),
        waitFor: (type) => new Promise((res, rej) => {
          const hit = frames.findIndex((f) => f.type === type);
          if (hit >= 0) return res(frames.splice(hit, 1)[0]!);
          const t = setTimeout(() => rej(new Error(`no ${type}`)), 3000);
          waiters.push({ type, fn: (m) => { clearTimeout(t); res(m); } });
        }),
      };
      if (o.tools !== null) client.send({ type: "heartbeat", tools: o.tools ?? ["claude", "codex", "agy"] });
      resolve(client);
    });
  });

  /** POST to a device HTTP route; the answer is the standard envelope {code, message, data}. */
  const api = (userKey: string | null, route: string, body: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: { code: number; message?: string; data?: any } }>((resolve) => {
      const json = JSON.stringify(body);
      const h: Record<string, string | number> = {
        authorization: BEARER, "x-tdai-service-id": INSTANCE, "content-type": "application/json", "content-length": Buffer.byteLength(json), ...headers,
      };
      if (userKey) {
        h["x-tdai-user-key"] = userKey;
        if (!("x-tdai-install-id" in h)) h["x-tdai-install-id"] = installOf(userKey);
      }
      const req = http.request({ host: "127.0.0.1", port, path: route, method: "POST", headers: h }, (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      });
      req.end(json);
    });

  /** The revoke route, with the envelope flattened: an error answer reads {error: <code>, ...data}. */
  const revoke = async (userKey: string, deviceId: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const r = await api(userKey, "/v1/devices/revoke", { device_id: deviceId });
    const code = (r.body.message ?? "").split(":")[0]!.trim();
    return { status: r.status, body: r.body.code === 0 ? { ...(r.body.data ?? {}) } : { error: code, ...(r.body.data ?? {}) } };
  };

  // A second connection writes pool rows the way the pool itself would, with ids the tests choose.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA busy_timeout = 5000");
  cleanup.push(() => raw.close());
  const teams = { a: teamOf["team-a"]!, b: teamOf["team-b"]! };
  type Seed = {
    expiresAt?: number; status?: string; enabled?: boolean; exhaustedUntil?: number | null; windows?: unknown[]; thresholdPct?: number; userLimitPct?: number;
    access?: string; refresh?: string; label?: string; projectId?: string; ownerUserId?: string;
  };
  /**
   * Adds a pool account of the team of `who` (a client, a user id or "a"/"b"). The id names the tool: `claude:x@x.com`
   * is an account with the email x@x.com. The pool is read again at once, so its refresh is armed.
   */
  const seedLogin = async (who: Client | string, id: string, tool: "claude" | "codex" | "agy" = "claude", over: Seed = {}) => {
    const userId = typeof who === "string" ? who : who.userId;
    const teamId = who === "a" || who === "b" ? teams[who] : [userA, userC].includes(userId) ? teams.a : teams.b;
    const email = id.includes(":") ? id.split(":")[1]! : id;
    const now = new Date().toISOString();
    raw.prepare(
      `INSERT INTO meta_upstream_subscription_account
        (account_id, group_id, provider, display_name, account_label, enabled, status, access_token, refresh_token, token_expires_at,
         provider_account_id, project_id, usage_json, exhausted_until, threshold_pct, user_limit_pct, owner_user_id, version, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
    ).run(
      id, await poolGroup(teamId, POOL_PROVIDER[tool]), POOL_PROVIDER[tool], id, over.label ?? `${email} Max`, over.enabled === false ? 0 : 1, over.status ?? "active",
      over.access ?? `at-${id}`, over.refresh ?? `rt-${id}`, over.expiresAt ?? Date.now() + 8 * 3600_000, `pa-${id}`, over.projectId ?? null,
      JSON.stringify({ windows: over.windows ?? [] }), over.exhaustedUntil ?? null, over.thresholdPct ?? 95, over.userLimitPct ?? 100, over.ownerUserId ?? null, now, now,
    );
    await service.syncPool();
  };
  /** Changes columns of a pool row, like a usage check, a proxy report or an admin would. */
  const setAccount = (id: string, patch: Record<string, string | number | null>) => {
    const cols = Object.keys(patch);
    raw.prepare(`UPDATE meta_upstream_subscription_account SET ${cols.map((c) => `${c} = ?`).join(", ")}, version = version + 1 WHERE account_id = ?`)
      .run(...cols.map((c) => patch[c]!), id);
  };
  /** Changes the role of a user in team A, like an admin of the team would. */
  const setRole = async (userId: string, role: "admin" | "member" | "service") => {
    await metaStore.updateTeamMemberRole(teams.a, userId, role);
  };
  /** Removes a user from team A, like an admin of the team would. */
  const removeMember = async (userId: string) => {
    await metaStore.removeTeamMember(teams.a, userId);
  };
  const account = (id: string) => raw.prepare("SELECT * FROM meta_upstream_subscription_account WHERE account_id = ?").get(id) as Record<string, unknown> | undefined;
  /** The Device id of a user key's own install. */
  const dev = (userKey: string): string => {
    const record = store.resolveDeviceKey(userKey, Date.now());
    return deviceIdOf(record!.userId, installOf(userKey));
  };
  const devices = { a1: dev(keys.a1.key_value), a2: dev(keys.a2.key_value), b1: dev(keys.b1.key_value), c1: dev(keys.c1.key_value), admin: dev(keys.adminDevice.key_value) };

  return { service, store, meta, usageGate, usageReadings, usageCalls, usageStatus, refreshCalls, logs, file, config, keys, userA, userB, userC, teams, devices, port, connect, revoke, api, capture, captureStore, l0, seedLogin, setAccount, setRole, removeMember, account, dev, raw };
}

/** A full shared usage window that resets at `resetsAt`, as the provider's usage API reads it. */
export const fullWindow = (resetsAt: number): SubscriptionQuotaWindow =>
  ({ name: "weekly", model_scope: null, used_pct: 100, resets_at: resetsAt, observed_at: Date.now(), source: "usage_api" });
/** A shared usage window with room left. */
export const roomWindow = (usedPct: number, resetsAt: number): SubscriptionQuotaWindow =>
  ({ name: "weekly", model_scope: null, used_pct: usedPct, resets_at: resetsAt, observed_at: Date.now(), source: "usage_api" });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
