/**
 * HTTP side of the device channel: the WebSocket upgrade and the revoke route.
 *
 * A device proves itself with a device key: a Core user key that the device-key issuing path
 * marked server-side (`kind: "device"`, settable only by a system admin). The key's name grants
 * nothing. The owner is the key's user. The device is the install of the plugin: it sends its install id in
 * `x-tdai-install-id` and its id is derived from the owner and that value (see identity.ts), so a new
 * device key after a new login keeps the same device. A device sends the device key alone, with no gateway
 * Bearer; every other caller of the HTTP routes also sends the Bearer. All send the instance in `x-tdai-service-id`.
 *
 * This module does not import `ws`; the service is passed in.
 */

import type http from "node:http";
import type { Duplex } from "node:stream";
import type { ReadScope, Viewer, ViewerDeps } from "../device-capture/read-access.js";
import type { DeviceCaptureService, SessionRead, SessionSearch } from "../device-capture/service.js";
import { authenticateV3, extractUserKeyHeader } from "../metadata/router/auth.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { DEVICE_CHANNEL_PATH, DEVICE_HTTP_PREFIX, DEVICE_REVOKE_PATH } from "./constants.js";
import { deviceIdOf, INSTALL_ID_PATTERN } from "./identity.js";
import type { DeviceIdentity, DeviceLoginService } from "./service.js";

export { DEVICE_HTTP_PREFIX, DEVICE_REVOKE_PATH };

/** The routes a device key may call, each for its own device. */
const DEVICE_SELF_ROUTES = new Set(["current", "assign", "move"]);

/**
 * The two upload routes that capture left for the device channel. Plugins that still post to them must get a plain 404 before
 * anything is read or checked: they back off and keep their queue, where a 400 or 413 would make them drop it for a placeholder.
 */
export function isRetiredCaptureRoute(pathname: string): boolean {
  return pathname === `${DEVICE_HTTP_PREFIX}capture` || pathname === `${DEVICE_HTTP_PREFIX}capture/part`;
}

/**
 * Answers a request to a retired capture route without parsing its body. The body is drained, not closed on: a reset would reach
 * the client before the answer while it is still sending, and it would never see the 404.
 */
export function answerRetiredCaptureRoute(req: http.IncomingMessage, res: http.ServerResponse): void {
  req.resume();
  const json = JSON.stringify({ code: 404, message: "not_found: capture moved to the device channel" });
  res.writeHead(404, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  res.end(json);
}

const KEY_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Close code of a connect without a usable install id. */
const CLOSE_INSTALL_ID = 4400;

export interface DeviceGatewayDeps {
  service: DeviceLoginService;
  /** The capture history (the recorder's uploads). Without it the history routes answer 404. */
  capture?: DeviceCaptureService;
  /** The one instance whose metadata file holds the pool and the device state. */
  instanceId: string;
  /** True when the gateway Bearer is right (or auth is off). */
  checkBearer(req: http.IncomingMessage): boolean;
  getMetadataService(instanceId: string): Promise<MetadataService>;
  log: { warn(msg: string): void };
}

const header = (req: http.IncomingMessage, name: string): string => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v ?? "").trim();
};

const isText = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is string => typeof v === "string" && v.length >= 1 && v.length <= max;
const isCount = (v: unknown, max: number): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max;

/** The named fields of an object, when each has its type; null otherwise. */
function fields(v: unknown, numbers: string[], texts: string[]): Record<string, unknown> | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!numbers.every((k) => Number.isFinite(o[k])) || !texts.every((k) => typeof o[k] === "string")) return null;
  return Object.fromEntries([...numbers, ...texts].map((k) => [k, o[k]]));
}

/** The body of `history-sessions`, or the name of its first bad field. */
function sessionSearchOf(input: Record<string, unknown>): SessionSearch | string {
  const { session_id_contains: sessionContains, user, team_id: teamId, task_id: taskId, limit = 20, after } = input;
  if (sessionContains !== undefined && !isText(sessionContains, 256)) return "session_id_contains";
  if (user !== undefined && !isText(user)) return "user";
  if (teamId !== undefined && !isText(teamId)) return "team_id";
  if (taskId !== undefined && !isText(taskId)) return "task_id";
  if (!isCount(limit, 50)) return "limit";
  const cursor = after === undefined ? undefined : fields(after, ["as_of", "last_at"], ["user_id", "session_id"]);
  if (cursor === null) return "after";
  return { sessionContains, user, teamId, taskId, limit, after: cursor as SessionSearch["after"] };
}

/** The body of `history-session`, or the name of its first bad field. */
function sessionReadOf(input: Record<string, unknown>): SessionRead | string {
  const { session_id: sessionId, user, from, limit = 5 } = input;
  if (!isText(sessionId)) return "session_id";
  if (user !== undefined && !isText(user)) return "user";
  if (!isCount(limit, 20)) return "limit";
  const position = from === undefined ? undefined : fields(from, ["ended_at"], ["stream_id", "turn_id"]);
  if (position === null) return "from";
  return { sessionId, user, limit, from: position as SessionRead["from"] };
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export class DeviceGateway {
  constructor(private readonly deps: DeviceGatewayDeps) {}

  /** Registers the upgrade handler. Any other upgrade path is closed. */
  attach(server: http.Server): void {
    server.on("upgrade", (req, socket, head) => {
      // The HTTP server dropped its own error listener for this socket: a reset during the async checks must not crash Core.
      socket.on("error", () => socket.destroy());
      let path: string;
      try {
        path = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        return reject(socket, 400, "Bad Request");
      }
      if (path !== DEVICE_CHANNEL_PATH) return reject(socket, 404, "Not Found");
      void this.upgrade(req, socket, head).catch((err) => {
        this.deps.log.warn(`device-logins: upgrade failed err=${(err as Error).name}`);
        reject(socket, 500, "Internal Server Error");
      });
    });
  }

  /** The device identity of a request, or null. The key must be a live device key of an existing user. */
  private async identify(req: http.IncomingMessage): Promise<{ identity: DeviceIdentity | null; installId: string }> {
    const { service, instanceId } = this.deps;
    const userKey = extractUserKeyHeader(req.headers);
    const meta = await this.deps.getMetadataService(instanceId);
    const auth = await authenticateV3(userKey, meta);
    if (!auth.ok || !auth.ctx?.userId) return { identity: null, installId: "" };
    const record = service.store.resolveDeviceKey(userKey, Date.now());
    if (!record || record.userId !== auth.ctx.userId || !record.isDevice) return { identity: null, installId: "" };
    const installId = header(req, "x-tdai-install-id");
    if (!INSTALL_ID_PATTERN.test(installId)) return { identity: null, installId };
    return {
      installId,
      identity: {
        deviceId: deviceIdOf(record.userId, installId),
        userId: record.userId,
        installId,
        keyId: record.keyId,
        keyName: record.name,
        userKey,
        reverify: async () =>
          (await authenticateV3(userKey, meta)).ok && service.store.resolveDeviceKey(userKey, Date.now())?.keyId === record.keyId,
      },
    };
  }

  private async upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // The device key alone proves the device: Core is reachable on the tailnet only, and the gateway Bearer is a
    // secret a device must not hold. The channel is for device keys only, so no other key gets in without it.
    if (header(req, "x-tdai-service-id") !== this.deps.instanceId) return reject(socket, 403, "Forbidden");
    const { identity, installId } = await this.identify(req);
    if (!identity) {
      // A device key with a missing or malformed install id gets a close reason it can read: an HTTP error carries none.
      // The key itself is checked first, so a caller without a device key learns nothing.
      if (await this.hasDeviceKey(req)) {
        return this.deps.service.closeUpgrade(req, socket, head, CLOSE_INSTALL_ID, installId ? "invalid_install_id" : "install_id_required");
      }
      return reject(socket, 401, "Unauthorized");
    }
    const { capture, instanceId } = this.deps;
    this.deps.service.handleUpgrade(req, socket, head, identity, capture && ((who, frame) => capture.receiveFrame({ deviceId: who.deviceId, userId: who.userId }, frame, { userKey: who.userKey, serviceId: instanceId })));
  }

  private async hasDeviceKey(req: http.IncomingMessage): Promise<boolean> {
    const { service, instanceId } = this.deps;
    const userKey = extractUserKeyHeader(req.headers);
    const auth = await authenticateV3(userKey, await this.deps.getMetadataService(instanceId));
    if (!auth.ok || !auth.ctx?.userId) return false;
    const record = service.store.resolveDeviceKey(userKey, Date.now());
    return !!record && record.userId === auth.ctx.userId && record.isDevice;
  }

  /**
   * The HTTP routes under /v1/devices/ (all POST): current, assign, move, overview, revoke.
   * Every answer is the standard envelope {code, message, data}; an error reads "<error_code>: <text>".
   *
   * The caller is a device (its device key: the device is the key) or a user key. A user key must name
   * the device in `device`, and may only touch devices of its own user. A system admin (the Panel)
   * sends `acting_user_id` to act for that user, and then only that user's data is reachable.
   */
  async handleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
    send: (res: http.ServerResponse, status: number, body: unknown) => void,
  ): Promise<void> {
    const reply = (status: number, code: string, text: string, data: unknown = null): void =>
      send(res, status, { code: status, message: `${code}: ${text}`, data });
    const ok = (data: unknown): void => send(res, 200, { code: 0, message: "ok", data });
    const { service, instanceId } = this.deps;
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname.slice(DEVICE_HTTP_PREFIX.length);
      if (header(req, "x-tdai-service-id") !== instanceId) return reply(403, "wrong_instance", "x-tdai-service-id does not match");
      const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const str = (k: string): string => (typeof input[k] === "string" ? (input[k] as string) : "");

      const userKey = extractUserKeyHeader(req.headers);
      const meta = await this.deps.getMetadataService(instanceId);
      const auth = await authenticateV3(userKey, meta);
      if (!auth.ok || !auth.ctx?.userId) return reply(401, "unauthorized", "invalid user key");
      const callerKey = service.store.resolveDeviceKey(userKey, Date.now());
      // The key must still resolve to the same user; otherwise a device key could pass as an ordinary user key.
      if (!callerKey || callerKey.userId !== auth.ctx.userId) return reply(401, "unauthorized", "invalid user key");
      const isDeviceCaller = callerKey.isDevice;
      // A device key acts for its own device and nothing more: current, assign and move (and the channel).
      // Revoking a device and the overview are for a user key that also presents the gateway Bearer (the Panel
      // and the owner), whoever owns the device key.
      if (isDeviceCaller && !DEVICE_SELF_ROUTES.has(path)) return reply(403, "forbidden", "a device key acts for its own device only");
      if (!isDeviceCaller && !this.deps.checkBearer(req)) return reply(401, "unauthorized", "missing or wrong gateway token");
      // The user whose data this call may touch.
      const acting = str("acting_user_id");
      if (acting && !auth.ctx.isSystemAdmin) return reply(403, "forbidden", "acting_user_id is for system admins");
      const effectiveUser = acting || auth.ctx.userId;

      // The device a device-scoped call is about, checked against the effective user.
      const deviceScoped = async (): Promise<{ deviceId: string } | null> => {
        const named = str("device");
        if (isDeviceCaller) {
          // The id of a device is derived from its owner and its install id; a device key acts for its own device only.
          if (callerKey!.userId !== effectiveUser) { reply(403, "forbidden", "a device key acts for its own device only"); return null; }
          const installId = header(req, "x-tdai-install-id");
          if (!installId) { reply(400, "install_id_required", "x-tdai-install-id is required"); return null; }
          if (!INSTALL_ID_PATTERN.test(installId)) { reply(400, "invalid_install_id", "bad install id"); return null; }
          const deviceId = deviceIdOf(callerKey!.userId, installId);
          if (named && named !== deviceId) { reply(403, "forbidden", "a device key acts for its own device only"); return null; }
          // A device blocked here (its revoke closed the channel, but Core's key may still be live) gets nothing.
          if (service.store.isRevoked(deviceId, callerKey!.keyId)) { reply(403, "device_revoked", "this device was revoked"); return null; }
          // A device that reaches Core only over HTTP still needs a device row for the owner's overview.
          service.store.upsertDevice({ deviceId, userId: callerKey!.userId, installId, keyId: callerKey!.keyId, name: callerKey!.name.replace(/^paseo:/, "") }, Date.now());
          return { deviceId };
        }
        if (!named) { reply(400, "invalid_param", "device is required"); return null; }
        if (!KEY_ID.test(named)) { reply(400, "invalid_device_id", "bad device id"); return null; }
        const target = service.store.getDevice(named);
        if (!target) { reply(404, "device_not_found", "no such device"); return null; }
        if (target.userId !== effectiveUser) { reply(403, "forbidden", "not a device of this user"); return null; }
        if (target.revokedAt !== null) { reply(403, "device_revoked", "this device was revoked"); return null; }
        return { deviceId: named };
      };
      // History is read by a user key with the gateway token, never a device key. The viewer is the key's user, or the user a
      // system admin (the Panel) acts for; the admin's own right does not count then. Null: the 403 is already sent.
      // This finds the viewer and decides no right: each route applies its own rule.
      const callerId = auth.ctx.userId;
      const viewerOf = async (): Promise<Viewer | null> => {
        if (!acting) return { userId: callerId, isSystemAdmin: auth.ctx!.isSystemAdmin };
        const user = await meta.getUserById(acting);
        if (!user || user.status !== "active") return (reply(403, "forbidden", "acting_user_id names no active user"), null);
        return { userId: user.user_id, isSystemAdmin: user.user_type === "system_admin" };
      };
      const roleOf = async (teamId: string, userId: string) => {
        const member = await meta.getTeamMember(teamId, userId);
        return member?.status === "active" ? member.role : null;
      };
      // `history`, `export`, `history-info` and `history-git-blob`: one named owner, and a system admin reads everything.
      const historyRead = async (): Promise<{ owner: string; scope: ReadScope } | null> => {
        const viewer = await viewerOf();
        if (!viewer) return null;
        const owner = str("user_id") || viewer.userId;
        const scope = await this.deps.capture!.readScope(viewer, owner, str("task_id"), roleOf);
        if (scope === "forbidden") return (reply(403, "forbidden", "no permission to read this history"), null);
        return { owner, scope };
      };
      // `history-sessions` and `history-session`: every owner, and no right of a system admin.
      const viewerDeps: ViewerDeps = {
        teamsOf: async (userId) => {
          const ids: string[] = [];
          for (;;) {
            const page = await meta.listTeamsByUser(userId, { limit: 100, offset: ids.length });
            ids.push(...page.items.map((t) => t.team_id));
            if (page.items.length === 0 || ids.length >= page.total) return ids;
          }
        },
        roleOf,
        usernameOf: async (userId) => (await meta.getUserById(userId))?.username ?? "",
      };
      const gone = () => res.destroyed;
      const toolOf = (): "claude" | "codex" | "agy" | null => {
        const t = str("tool");
        return t === "claude" || t === "codex" || t === "agy" ? t : null;
      };
      const useData = (tool: string, a: { id: string; email: string; version: number }, deliveryId?: string) =>
        ({ result: "use", tool, account: a.id, email: a.email, version: a.version, delivery_id: deliveryId ?? null });

      switch (path) {
        case "current": {
          const d = await deviceScoped();
          if (!d) return;
          return ok({ accounts: service.currentOf(d.deviceId) });
        }
        case "assign": {
          const tool = toolOf();
          if (!tool) return reply(400, "invalid_param", "tool must be claude, codex or agy");
          const d = await deviceScoped();
          if (!d) return;
          const r = service.assign(d.deviceId, effectiveUser, tool);
          if (r.kind === "none") return ok({ result: "none", tool, earliest_reset_at: r.earliestResetAt, reason: r.reason });
          service.sendUse(d.deviceId, tool, r.account, r.deliveryId);
          return ok(useData(tool, r.account, r.deliveryId));
        }
        case "move": {
          const tool = toolOf();
          const email = str("email");
          if (!tool || !email) return reply(400, "invalid_param", "tool and email are required");
          const d = await deviceScoped();
          if (!d) return;
          const r = service.move(d.deviceId, effectiveUser, tool, email);
          if (!r.ok) return reply(r.reason === "account_not_found" ? 404 : r.reason === "no_permission" ? 403 : 409, r.reason, "cannot move to that account");
          service.sendUse(d.deviceId, tool, r.account, r.deliveryId);
          return ok(useData(tool, r.account, r.deliveryId));
        }
        case "history": {
          if (!this.deps.capture) return reply(404, "not_found", "capture is not enabled");
          const read = await historyRead();
          if (!read) return;
          const n = (k: string, d0: number) => (typeof input[k] === "number" && Number.isFinite(input[k]) ? (input[k] as number) : d0);
          return ok(await this.deps.capture.history(read.owner, read.scope, { limit: n("limit", 20), offset: n("offset", 0), sessionId: str("session_id") || undefined, turnId: str("turn_id") || undefined }));
        }
        case "export": {
          if (!this.deps.capture) return reply(404, "not_found", "capture is not enabled");
          const read = await historyRead();
          if (!read) return;
          return ok(await this.deps.capture.exportAll(read.owner, read.scope, { offset: typeof input.offset === "number" && Number.isFinite(input.offset) ? (input.offset as number) : 0 }));
        }
        case "history-git-blob": {
          if (!this.deps.capture) return reply(404, "not_found", "capture is not enabled");
          const read = await historyRead();
          if (!read) return;
          const turnId = str("turn_id");
          const sha256 = str("sha256");
          if (!turnId || !sha256) return reply(400, "invalid_param", "turn_id and sha256 are required");
          const num = (k: string): number | undefined => (typeof input[k] === "number" && Number.isFinite(input[k]) ? (input[k] as number) : undefined);
          const slice = this.deps.capture.gitBlobSlice(read.owner, read.scope, { turnId, sha256, offset: num("offset") ?? 0, length: num("length") });
          if (!slice) return reply(404, "not_found", "this turn names no such blob");
          return ok(slice);
        }
        case "history-info": {
          if (!this.deps.capture) return reply(404, "not_found", "capture is not enabled");
          const read = await historyRead();
          if (!read) return;
          return ok({ oldest_turn_at: this.deps.capture.oldestTurnAt(read.owner, read.scope) });
        }
        case "history-sessions": {
          if (!this.deps.capture) return reply(404, "not_found", "capture is not enabled");
          const viewer = await viewerOf();
          if (!viewer) return;
          const q = sessionSearchOf(input);
          if (typeof q === "string") return reply(400, "invalid_param", `${q} is not valid`);
          const found = await this.deps.capture.sessionsFor(viewer.userId, viewerDeps, q, gone);
          return gone() ? undefined : ok(found);
        }
        case "history-session": {
          if (!this.deps.capture) return reply(404, "not_found", "capture is not enabled");
          const viewer = await viewerOf();
          if (!viewer) return;
          const q = sessionReadOf(input);
          if (typeof q === "string") return reply(400, "invalid_param", `${q} is not valid`);
          const read = await this.deps.capture.sessionFor(viewer.userId, viewerDeps, q, gone);
          if (gone()) return;
          if (read.status === "not_found") return reply(404, "not_found", "no readable session with this id");
          if (read.status === "ambiguous") return reply(409, "ambiguous_session", "more than one person has this session id; name one in user", { owners: read.owners });
          const { status: _, ...page } = read;
          return ok(page);
        }
        case "status":
          return ok({ enabled: true });
        case "overview":
          return ok(service.overview(effectiveUser));
        case "revoke":
          return await this.revoke(reply, ok, { meta, str, effectiveUser, acting, isSystemAdmin: auth.ctx.isSystemAdmin, userId: auth.ctx.userId });
        default:
          return reply(404, "not_found", "unknown device route");
      }
    } catch (err) {
      this.deps.log.warn(`device-logins: http failed err=${(err as Error).name}`);
      reply(500, "internal_error", "internal error");
    }
  }

  /**
   * Revokes a device (the `device_id` of the overview). The device's owner or a system admin may call it; with
   * acting_user_id even an admin may revoke only that user's devices. The channel closes and the device is
   * blocked for its Device Key first; then that Core key is revoked. Success is reported only when Core
   * confirms the key is revoked. A new login of the same install gets a new key and connects again.
   */
  private async revoke(
    reply: (status: number, code: string, text: string, data?: unknown) => void,
    ok: (data: unknown) => void,
    ctx: { meta: MetadataService; str: (k: string) => string; effectiveUser: string; acting: string; isSystemAdmin: boolean; userId: string },
  ): Promise<void> {
    const { service } = this.deps;
    const deviceId = ctx.str("device_id");
    if (!KEY_ID.test(deviceId)) return reply(400, "invalid_device_id", "bad device id");
    const device = service.store.getDevice(deviceId);
    if (!device || !device.userId) return reply(404, "device_not_found", "no such device");
    const allowed = ctx.acting ? device.userId === ctx.acting : ctx.isSystemAdmin || device.userId === ctx.userId;
    if (!allowed) return reply(403, "forbidden", "not a device of this user");
    service.revokeDevice(deviceId);
    // No refresh token stays on a device, so no account needs a rotation; the fields stay for older Panel pages.
    const answer = { revoked: true, accounts_to_rotate: [] as string[], accounts_need_login: [] as string[] };
    if (!device.keyId) return ok(answer);
    let target;
    try {
      target = service.store.getKeyRecord(device.keyId);
    } catch {
      return reply(503, "core_unavailable", "cannot read the key table");
    }
    // The Core key is already gone (pruned, or deleted by an earlier attempt): the device is revoked here already.
    if (!target) return ok(answer);
    if (target.userId !== device.userId || !target.isDevice) return ok(answer);
    // The key is what proves the device, so it goes too, and the answer rests on Core's own state.
    await ctx.meta.revokeUserKey(device.keyId).catch(() => {});
    // Core deletes a revoked key, so "confirmed" is: the key is gone or no longer active.
    let confirmed = false;
    try {
      const after = service.store.getKeyRecord(device.keyId);
      confirmed = after === null || after.status !== "active";
    } catch {
      confirmed = false; // the key state could not be read: not confirmed
    }
    // The channel stays blocked either way; on a failure the caller retries the revoke.
    if (!confirmed) return reply(502, "core_key_not_revoked", "the Core key could not be confirmed revoked", { channel_blocked: true });
    ok(answer);
  }
}
