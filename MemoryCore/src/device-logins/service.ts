/**
 * Device login service: wires the store, registry, coordinator and the device channel
 * (`WSS /v1/devices/connect`). The gateway hands it the HTTP upgrade after it has
 * authenticated the device key; the service never calls a provider.
 *
 * This module imports `ws`, so it is loaded only when the feature flag is on (see index.ts).
 *
 * The logins are the Subscription Accounts of the Member's Team pool. A Device is one install of the
 * plugin (its install id), bound to one pool account per installed Client Type. A Device may read,
 * refresh and receive only the logins of the pool that serves its Member. Core pushes a login
 * without a refresh token; the refresh token goes only to the Device that Core picks to refresh.
 */

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { DeviceLoginConfig } from "./config.js";
import { RefreshCoordinator, type RefreshStoreResult } from "./coordinator.js";
import { readRefreshedLogin } from "./login-blob.js";
import { clientMessageSchema, type ClientMessage, type ServerMessage } from "./messages.js";
import { accountExhausted, accountUserLimitReached, sameTokenPair } from "./pool-accounts.js";
import type { PoolPort } from "./pool-port.js";
import { sharedQuotaExhaustedUntil } from "../subscription-pool/quota-exhaustion.js";
import { deviceIdOf } from "./identity.js";
import { DeviceRegistry, type DeviceConnection, type SessionCounts, type ToolName } from "./registry.js";
import type { RefreshKeys } from "./refresh-keys.js";
import { AccountAssigner, type AssignResult, type MoveResult } from "./assignment.js";
import type { DeviceLoginStore, LoginAccount } from "./store.js";

const SWEEP_MS = 15_000;
// The plugin shows this notice for six hours, so retry one hour before it expires.
const NO_ACCOUNT_REPEAT_MS = 5 * 60 * 60_000;
/** A stored token good for longer than this is fresh enough: the Device that asked gets it as a `login` instead of a refresh. */
const NEED_REFRESH_FRESH_MS = 60_000;
/** Name of the Quota Window a Device report writes; a newer report of the same name replaces it. */
const DEVICE_WINDOW = "device report";
const MAX_FRAME_BYTES = 512 * 1024;
/** A graceful close that the peer does not answer is cut after this long. */
const CLOSE_GRACE_MS = 2_000;

/** Two quota reports closer than this are a tie: the clocks cannot order them, so `exhausted` wins over `ok`. */
const QUOTA_TIE_MS = 2_000;

/**
 * Whether a quota report changes the stored state. A report clearly newer than the newest one applies; one
 * clearly older does not. Within the tie window `exhausted` wins: it applies over a cleared or older state,
 * and an `ok` never clears an exhausted one. (An ok is the dangerous one to believe: a wrong ok hands out an
 * account that has no quota.)
 */
export function quotaReportApplies(state: "exhausted" | "ok", observed: number, stored: number, storedExhausted: boolean): boolean {
  if (observed > stored + QUOTA_TIE_MS) return true;
  if (observed < stored - QUOTA_TIE_MS) return false;
  if (state === "exhausted") return !storedExhausted || observed > stored;
  return !storedExhausted && observed > stored;
}

export interface DeviceIdentity {
  /** The Device id: the Member and the install id (see identity.ts). */
  deviceId: string;
  /** The user that owns the key. */
  userId: string;
  installId: string;
  /** The id of the Device Key of this connect. It authenticates the device and is not its identity. */
  keyId: string;
  /** The key's name in Core, shown in the overview. */
  keyName: string;
  /** The device key of this connect. It stays in memory for the life of the connection and goes to the capture provisioner for one call; it is never logged. */
  userKey: string;
  /** Checks the device key again. False closes the channel (key expired) or revokes the device (key removed). */
  reverify: () => Promise<boolean>;
}

type Logger = { info(msg: string): void; warn(msg: string): void };

/** Handles one binary capture frame of a device; the answer is the one `capture-result` for it, or null when the frame has no request id to answer to. */
export type CaptureHandler = (identity: DeviceIdentity, frame: Buffer) => Promise<ServerMessage | null>;

export class DeviceLoginService {
  readonly registry: DeviceRegistry;
  readonly coordinator: RefreshCoordinator;
  readonly assigner: AccountAssigner;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly identities = new Map<string, DeviceIdentity>();
  /** The login version of each pool account as last seen here, to tell a login that changed outside a refresh. */
  private readonly knownVersions = new Map<string, number>();
  /** Per Exhausted account: the `exhausted_until` of the episode and the `device:tool` pairs already sent `reassign`. */
  private readonly reassignSent = new Map<string, { until: number; targets: Set<string> }>();
  /**
   * Devices that were moved from an account above the User limit to an Exhausted account, by `device:tool`. They
   * wait there for an account under the limit; the Exhausted sweep leaves them alone, so they do not move back.
   */
  private readonly parked = new Map<string, { deviceId: string; tool: ToolName; accountId: string }>();
  /**
   * Devices whose live session counts Core has seen since the connect. Until then Core cannot tell an idle Device
   * from a busy one, so it moves none of them to an "Only me" account.
   */
  private readonly sessionsKnown = new Set<string>();
  /** Per connected device, the login version it last confirmed for each account. A 401 report is about that login. */
  private readonly confirmed = new Map<string, Map<string, number>>();
  /** Keeps the last successful none message so equal heartbeats stay silent. */
  private readonly lastNoAccount = new Map<string, Map<ToolName, [string, number]>>();
  private sweep: NodeJS.Timeout | null = null;

  constructor(
    readonly store: DeviceLoginStore,
    private readonly keys: RefreshKeys,
    private readonly config: DeviceLoginConfig,
    private readonly log: Logger,
    private readonly pool: PoolPort,
  ) {
    this.registry = new DeviceRegistry(config.heartbeatTimeoutMs);
    this.assigner = new AccountAssigner(
      store,
      Date.now,
      (deviceId, tool) => this.registry.withSession([deviceId], tool, Date.now()).length > 0,
    );
    this.coordinator = new RefreshCoordinator({
      store,
      registry: this.registry,
      keys,
      config,
      storeLogin: (input) => this.storeLogin(input),
      markNeedsLogin: (accountId) => this.pool.markNeedsLogin(accountId),
      // A Device that does not hold the account has no copy of its login to refresh: it gets one before the command.
      prepareDevice: (deviceId, account) => { if (!this.holds(deviceId, account)) this.pushLoginTo(deviceId, account); },
      log,
    });
  }

  /** Resumes stored leases, arms every pool account and acts on refreshes that came due while Core was down. */
  async start(): Promise<void> {
    // Refusals of accounts that left the pool while Core was stopped, and the ended ones, are dropped.
    this.store.pruneRefusals(this.store.listAccounts().map((a) => a.id), Date.now());
    this.coordinator.restore();
    await this.syncPool();
    await this.coordinator.reconcile();
    this.sweep = setInterval(() => void this.sweepChannels().catch((err) => this.log.warn(`device-logins: sweep failed err=${(err as Error).message}`)), SWEEP_MS);
    this.sweep.unref?.();
  }

  /** Closes the socket of every Device, which connects again, and takes no new one. */
  closeChannel(): void {
    this.registry.closeAll(1001, "core stopping");
    this.wss.close();
  }

  async stop(): Promise<void> {
    if (this.sweep) clearInterval(this.sweep);
    this.coordinator.stop();
    this.closeChannel();
    await this.keys.close();
    this.store.close();
  }

  /**
   * Compares the pool with what was seen before. A login that changed outside a Device refresh (an admin
   * logged the account in again) gets a new due time and goes to the Devices that hold it. A login whose version
   * moved with the same tokens (the plan fields of the blob changed) goes to the Devices that hold it and changes
   * nothing else: the due time and a running lease stay. An account without a due time gets one; an account that
   * left the pool is dropped.
   */
  async syncPool(): Promise<void> {
    const accounts = this.store.listAccounts();
    const seen = new Set<string>();
    for (const account of accounts) {
      seen.add(account.id);
      // An admin who turns the account off ends the refusals of devices: turned on again, it is a fresh account for them.
      if (!account.enabled) this.store.clearRefusals(account.id);
      const known = this.knownVersions.get(account.id);
      if (known !== undefined && known !== account.version) {
        if (account.tokenVersion > known) {
          this.knownVersions.set(account.id, account.version);
          this.coordinator.supersede(account);
          this.armFor(account);
          await this.coordinator.schedule(account);
          this.pushLogin(account);
          continue;
        }
        // The holder of a running lease must not get a login now: its refresh result may still be on its way to
        // Core, and a login of a newer version makes the plugin drop a result it has not seen acked. The version
        // stays unseen, so the next pass pushes if the lease ended without a result; a result that is stored
        // pushes the current login to the other Devices at once (see storeLogin).
        if (this.coordinator.isRefreshing(account.id)) continue;
        this.knownVersions.set(account.id, account.version);
        // An account that needs a new login holds no usable token; its Devices are told so when they ask.
        if (account.state !== "needs_login") this.pushLogin(account);
        continue;
      }
      this.knownVersions.set(account.id, account.version);
      if (this.store.getPending(account.id) === null) {
        // Only an account that can be refreshed gets a due time; the others are checked again when they change.
        if (account.enabled && account.state !== "needs_login" && account.accessExpiresAtMs > 0) {
          this.armFor(account);
          await this.coordinator.schedule(account);
        }
      } else if (account.enabled && (known === undefined || this.store.getPending(account.id) !== account.accessExpiresAtMs - this.config.refreshLeadMs)) {
        // First pass after a start: the stored due time may come from another lead, so it is computed again.
        // The same holds when the expiry moved without a new token pair (the provider refused the token and Core expired it).
        this.armFor(account);
        await this.coordinator.rearm(account.id);
      }
    }
    for (const id of [...this.knownVersions.keys()]) {
      if (seen.has(id)) continue;
      this.knownVersions.delete(id);
      this.reassignSent.delete(id);
      this.store.clearRefusals(id);
      this.store.clearPending(id);
      await this.keys.disarm(id).catch(() => {});
      this.moveBindingsOff(id);
    }
    for (const account of accounts) this.moveBindingsOff(account.id);
  }

  /** Commits the due time of a login: its expiry minus the lead. A login with no known expiry has none. */
  private armFor(account: LoginAccount): void {
    if (account.accessExpiresAtMs > 0 && account.enabled && account.state !== "needs_login") {
      this.store.setPending(account.id, account.accessExpiresAtMs - this.config.refreshLeadMs);
    } else this.store.clearPending(account.id);
  }

  /**
   * The pool changed an account (called by the metadata service at the write). An account that was turned off or
   * removed ends the refusals of every device for it, whether or not a sweep saw the change.
   */
  onAccountChanged(change: { accountId: string; account: { enabled: boolean } | null }): void {
    if (change.account === null || !change.account.enabled) this.store.clearRefusals(change.accountId);
  }

  /** Takes over an authenticated upgrade request. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, identity: DeviceIdentity, capture?: CaptureHandler): void {
    if (this.store.isRevoked(identity.deviceId, identity.keyId)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, identity, capture));
  }

  /** Completes the upgrade and closes the socket with a reason, so the client can read it (an HTTP error carries none). */
  closeUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, code: number, reason: string): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => ws.terminate());
      ws.close(code, reason);
      setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref?.();
    });
  }

  /** The one cleanup path of a socket: only the registered socket of a device is removed, once. */
  private detach(conn: DeviceConnection): void {
    if (!this.registry.remove(conn)) return;
    this.identities.delete(conn.deviceId);
    this.sessionsKnown.delete(conn.deviceId);
    this.confirmed.delete(conn.deviceId);
    this.lastNoAccount.delete(conn.deviceId);
    this.coordinator.onDeviceGone(conn.deviceId);
    this.mirrorSessionsOf(conn.deviceId);
  }

  private attach(ws: WebSocket, identity: DeviceIdentity, capture?: CaptureHandler): void {
    const conn: DeviceConnection = {
      deviceId: identity.deviceId,
      userId: identity.userId,
      send: (m) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); },
      close: (code, reason) => {
        ws.close(code, reason);
        setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref?.();
      },
      ping: () => { if (ws.readyState === WebSocket.OPEN) ws.ping(); },
    };
    // A second socket of the same device replaces the first; the first one's lease is handed over.
    const old = this.registry.get(identity.deviceId)?.conn;
    if (old) {
      this.detach(old);
      old.close(4000, "replaced");
    }
    const now = Date.now();
    this.registry.add(conn, now);
    this.identities.set(identity.deviceId, identity);
    this.noteDevice(identity, "", now);
    void this.keys.mirrorPresence(identity.deviceId, this.config.heartbeatTimeoutMs).catch(() => {});
    void this.coordinator.reconcile().catch(() => {});
    this.resendPendingMoves(conn.deviceId, conn.userId);

    ws.on("message", (data, isBinary) => {
      // A frame from a socket that is no longer the registered one (revoked, replaced) is dropped.
      if (this.registry.get(conn.deviceId)?.conn !== conn) return;
      if (isBinary) {
        // A capture message runs on its own, so an account frame is never held up behind it.
        void this.onCapture(conn, identity, data as Buffer, capture);
        return;
      }
      let parsed: ClientMessage;
      try {
        parsed = clientMessageSchema.parse(JSON.parse(data.toString()));
      } catch {
        conn.send({ type: "error", reason: "invalid_message" });
        return;
      }
      void this.dispatch(conn, parsed).catch((err) => {
        // The error text can come from the store or the pool; it never holds a token.
        this.log.warn(`device-logins: handler failed device=${conn.deviceId} type=${parsed.type} err=${(err as Error).message}`);
        conn.send({ type: "error", reason: "internal_error" });
      });
    });
    ws.on("close", () => this.detach(conn));
    ws.on("error", () => ws.terminate());
  }

  /** One reply for every capture frame that has a request id, also when the handler fails or capture is off. */
  private async onCapture(conn: DeviceConnection, identity: DeviceIdentity, frame: Buffer, capture?: CaptureHandler): Promise<void> {
    if (!capture) {
      conn.send({ type: "error", reason: "capture_not_enabled" });
      return;
    }
    try {
      const reply = await capture(identity, frame);
      if (reply) conn.send(reply);
    } catch (err) {
      this.log.warn(`device-logins: capture failed device=${conn.deviceId} err=${(err as Error).name}`);
      conn.send({ type: "error", reason: "internal_error" });
    }
  }

  /** Notes the device row for a connect or a heartbeat. */
  private noteDevice(identity: DeviceIdentity, os: string, now: number): void {
    const name = identity.keyName.startsWith("paseo:") ? identity.keyName.slice("paseo:".length) : identity.keyName;
    this.store.upsertDevice({ deviceId: identity.deviceId, userId: identity.userId, installId: identity.installId, keyId: identity.keyId, os, name }, now);
  }

  /** The account, if the pool of this Member serves it. Another Team's account looks like a missing one. */
  private served(accountId: string, userId: string): LoginAccount | null {
    const a = this.store.getAccount(accountId);
    return a && this.store.pool.serves(userId, a) ? a : null;
  }

  /** The Client Types installed on the device: the newest heartbeat, or the last one stored while it has not sent one yet. */
  toolsOf(deviceId: string): ToolName[] {
    const live = this.registry.toolsOf(deviceId);
    return live.length > 0 ? live : (this.store.getDevice(deviceId)?.tools ?? []);
  }

  /** The device has this version of the login of an account its pool serves. The newest frame wins. */
  private noteConfirmed(deviceId: string, accountId: string, version: number): void {
    const versions = this.confirmed.get(deviceId) ?? new Map<string, number>();
    this.confirmed.set(deviceId, versions.set(accountId, version));
  }

  private async dispatch(conn: DeviceConnection, msg: ClientMessage): Promise<void> {
    const now = Date.now();
    switch (msg.type) {
      case "heartbeat": {
        const sessionsBefore = { ...(this.registry.get(conn.deviceId)?.sessions ?? {}) };
        this.registry.heartbeat(conn.deviceId, now, { os: msg.os, accounts: msg.accounts, tools: msg.tools, sessions: msg.sessions });
        if (msg.device_now) this.registry.noteClock(conn.deviceId, msg.device_now, now);
        const identity = this.identities.get(conn.deviceId);
        if (identity && msg.os) this.noteDevice(identity, msg.os, now);
        if (msg.tools) this.store.setDeviceTools(conn.deviceId, msg.tools);
        this.recordReportedUse(conn, msg.accounts, msg.applied_deliveries);
        void this.keys.mirrorPresence(conn.deviceId, this.config.heartbeatTimeoutMs).catch(() => {});
        if (msg.sessions) this.onSessions(conn.deviceId, msg.sessions, now, sessionsBefore);
        return;
      }
      case "sessions":
        this.onSessions(conn.deviceId, msg.counts, now);
        return;
      case "sync": {
        for (const [accountId, version] of Object.entries(msg.versions)) {
          const account = this.served(accountId, conn.userId);
          if (!account) continue;
          this.noteConfirmed(conn.deviceId, accountId, version);
          if (!this.holds(conn.deviceId, account)) continue;
          if (account.state === "needs_login") {
            // No login for an account that needs a new login: the plugin is told so.
            conn.send({ type: "account-state", account: accountId, state: "needs_login" });
            continue;
          }
          if (account.enabled && account.version > version) this.pushLoginTo(conn.deviceId, account);
        }
        return;
      }
      case "upload":
        // The CLIs cannot refresh any more, so there is no login for a Device to upload.
        conn.send({ type: "error", reason: "upload_removed" });
        return;
      case "refresh-done": {
        const result = await this.coordinator.onRefreshDone(conn.deviceId, msg.lease_id, msg.base_version, msg.blob);
        // The plugin does not ack this version, so the stored result is its confirmation. Nothing is kept for a socket
        // that closed during the write.
        if (result.ok && this.registry.get(conn.deviceId)?.conn === conn && this.store.pool.serves(conn.userId, result.account)) {
          this.noteConfirmed(conn.deviceId, result.account.id, result.account.version);
        }
        if (result.accountId) this.reply(conn, result.accountId, result);
        else conn.send({ type: "error", reason: result.ok ? "internal_error" : result.reason });
        return;
      }
      case "refresh-failed":
        this.coordinator.onRefreshFailed(conn.deviceId, msg.lease_id, msg.reason);
        return;
      case "refreshing":
        this.coordinator.onRefreshing(conn.deviceId, msg.lease_id);
        return;
      case "need-refresh": {
        const account = this.served(msg.account, conn.userId);
        if (!account || account.provider !== msg.tool || !this.holds(conn.deviceId, account)) {
          conn.send({ type: "error", reason: "account_not_held" });
          return;
        }
        if (account.state === "needs_login") {
          conn.send({ type: "account-state", account: account.id, state: "needs_login" });
          return;
        }
        // Another Device may have refreshed already: the stored token is then good for a while.
        if (account.accessExpiresAtMs - now > NEED_REFRESH_FRESH_MS) {
          this.pushLoginTo(conn.deviceId, account);
          return;
        }
        // A running lease delivers its result to this Device as a `login`; with none, this Device refreshes.
        this.coordinator.requestRefresh(account.id, conn.deviceId);
        return;
      }
      case "token-rejected": {
        const account = this.served(msg.account, conn.userId);
        if (!account || account.provider !== msg.tool || !this.holds(conn.deviceId, account)) {
          conn.send({ type: "error", reason: "account_not_held" });
          return;
        }
        if (account.state === "needs_login") {
          conn.send({ type: "account-state", account: account.id, state: "needs_login" });
          return;
        }
        this.log.info(`device-logins: token refusal reported account=${account.id} device=${conn.deviceId} reason=${msg.reason ?? "none"}`);
        // A reason moves this device alone; the shared state changes only through Core's own check (401), never on a device's word.
        if (msg.reason) {
          // A 401 is about one token: that of the login the device last confirmed, else of the current one. It is
          // read before the first await, so the frames of this device take effect in the order they were sent.
          const loginVersion = msg.reason === "unauthorized"
            ? Math.min(this.confirmed.get(conn.deviceId)?.get(account.id) ?? account.version, account.version)
            : null;
          this.assigner.refuse(conn.deviceId, msg.tool, account.id, loginVersion);
          this.moveOffUnserved(conn.deviceId, conn.userId, msg.tool, account.id, `refused-${msg.reason}`);
        }
        if (msg.reason === undefined || msg.reason === "unauthorized") await this.pool.reportRefusal(account.id);
        return;
      }
      case "ack":
        if (msg.account && this.served(msg.account, conn.userId)) {
          this.noteConfirmed(conn.deviceId, msg.account, msg.version);
          // Only the delivery id of the pending move confirms a `use`: a stale ack or one without an id does not.
          if (msg.tool && msg.delivery_id) this.store.confirmMove(conn.deviceId, msg.delivery_id);
        }
        return;
      case "current":
        conn.send({ type: "current-result", accounts: this.currentOf(conn.deviceId), request_id: msg.request_id });
        return;
      case "assign": {
        const result = this.assign(conn.deviceId, conn.userId, msg.tool);
        if (result.kind === "none") conn.send({ type: "assign-none", tool: msg.tool, earliest_reset_at: result.earliestResetAt, reason: result.reason, request_id: msg.request_id });
        else this.sendUse(conn.deviceId, msg.tool, result.account, result.deliveryId, msg.request_id);
        return;
      }
      case "move": {
        const result = this.move(conn.deviceId, conn.userId, msg.tool, msg.email);
        if (result.ok) this.sendUse(conn.deviceId, msg.tool, result.account, result.deliveryId, msg.request_id);
        else conn.send({ type: "move-rejected", tool: msg.tool, reason: result.reason, request_id: msg.request_id });
        return;
      }
      case "quota":
        await this.recordQuota(conn.deviceId, conn.userId, msg);
        return;
    }
  }

  private reply(conn: DeviceConnection, accountId: string, result: RefreshStoreResult): void {
    conn.send(result.ok
      ? { type: "ack", account: accountId, version: result.account.version }
      : { type: "rejected", account: accountId, reason: result.reason, current_version: result.currentVersion });
  }

  // ---- sessions ----

  /**
   * The live session counts of a device. When a Client Type goes from no session to one, a refresh that was
   * waiting for a Device with a session is asked now (it does nothing for an account that is not due).
   */
  private onSessions(deviceId: string, counts: SessionCounts, now: number, before: SessionCounts = { ...(this.registry.get(deviceId)?.sessions ?? {}) }): void {
    const started = this.registry.setSessions(deviceId, counts, now);
    this.mirrorSessionsOf(deviceId);
    // The first report after a connect shows which Client Types are idle. After that, a Client Type that went
    // from some sessions to none is idle now: its Device may move to the owner's "Only me" account.
    const firstReport = !this.sessionsKnown.has(deviceId);
    this.sessionsKnown.add(deviceId);
    const idled = (["claude", "codex", "agy"] as ToolName[]).filter((t) => (before[t] ?? 0) > 0 && (counts[t] ?? 0) === 0);
    this.preferOwnFor(deviceId, firstReport ? undefined : idled);
    for (const tool of started) {
      for (const r of this.store.getAssignments(deviceId)) {
        if (r.tool === tool) void this.coordinator.refreshDue(r.accountId).catch(() => {});
      }
    }
  }

  /** Copies, for each account the device is bound to, the list of bound Devices with a live session. */
  private mirrorSessionsOf(deviceId: string): void {
    for (const r of this.store.getAssignments(deviceId)) {
      const bound = this.store.assignmentsOfAccount(r.accountId).filter((x) => x.tool === r.tool).map((x) => x.deviceId);
      const list = this.registry.withSession(bound, r.tool, Date.now());
      void this.keys.mirrorSessions(r.accountId, list, this.config.heartbeatTimeoutMs * 2).catch(() => {});
    }
  }

  // ---- holders and pushes ----

  /** The device is bound to the account, or a move to it is on its way. */
  private holds(deviceId: string, account: LoginAccount): boolean {
    return this.store.getAssignments(deviceId).some((r) => r.accountId === account.id)
      || this.store.getPendingMoves(deviceId).some((m) => m.accountId === account.id);
  }

  /** The device channel of one install of a Member's plugin, as the skill routes see it. */
  isInstallOnline(userId: string, installId: string): boolean {
    return this.registry.isOnline(deviceIdOf(userId, installId), Date.now());
  }

  /** The machine name of each install among the live devices of a Member. A device with no name is left out. */
  machineNamesOf(userId: string): Map<string, string> {
    return new Map(this.store.listDevicesOf(userId).filter((d) => d.name).map((d) => [d.installId, d.name]));
  }

  /** A nudge with no data: the plugin then reads its skill copies over HTTP. */
  nudgeSkillCopies(userId: string, installId: string): void {
    this.registry.send(deviceIdOf(userId, installId), { type: "skill-copies" });
  }

  /**
   * The online devices that hold the account's login: bound to it, or moving to it, with the Client Type installed.
   * A Device of a user the pool does not serve with this account holds nothing, also through a stale binding row:
   * an "Only me" account is pushed to its owner's Devices alone.
   */
  holdersOf(account: LoginAccount): string[] {
    const now = Date.now();
    const ids = new Set([
      ...this.store.assignmentsOfAccount(account.id).map((r) => r.deviceId),
      ...this.store.pendingMovesOfAccount(account.id).map((m) => m.deviceId),
    ]);
    return [...ids].filter((id) => {
      const userId = this.registry.get(id)?.conn.userId;
      return userId !== undefined && this.registry.isOnline(id, now) && this.toolsOf(id).includes(account.provider) && this.store.pool.serves(userId, account);
    });
  }

  /** Sends the login (without a refresh token) of the account to one device. */
  private pushLoginTo(deviceId: string, account: LoginAccount): boolean {
    const stored = this.store.readLogin(account.id);
    if (!stored || !stored.account.enabled) return false;
    return this.registry.send(deviceId, { type: "login", account: account.id, version: stored.account.version, blob: stored.blob });
  }

  /** Pushes the current login of the account to every device that holds it. */
  private pushLogin(account: LoginAccount, exceptDeviceId?: string): void {
    for (const deviceId of this.holdersOf(account)) {
      if (deviceId !== exceptDeviceId) this.pushLoginTo(deviceId, account);
    }
  }

  /**
   * Stores the tokens a Device got from a refresh in the pool row, ends a lease it makes moot, arms the next
   * refresh and pushes the new login to the other Devices that hold the account. Only the Device that held
   * the lease for this version reaches here (see coordinator.onRefreshDone).
   */
  private async storeLogin(input: { accountId: string; baseVersion: number; blob: Record<string, unknown>; deviceId: string }): Promise<RefreshStoreResult> {
    const account = this.store.getAccount(input.accountId);
    if (!account) return { ok: false, reason: "unknown_account" };
    if (!sameTokenPair(account, input.baseVersion)) return { ok: false, reason: "version_conflict", currentVersion: account.version };
    const parsed = readRefreshedLogin(account.provider, input.blob);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    // A login whose access token has ended is an old copy, not a login to hand out.
    if (parsed.expiresAtMs <= Date.now()) return { ok: false, reason: "stale_login" };
    const secret = this.store.pool.readRefreshSecret(account.id);
    if (!secret) return { ok: false, reason: "unknown_account" };
    const stored = await this.pool.storeTokens(
      account.id,
      { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken, expiresAtMs: parsed.expiresAtMs },
      secret.fingerprint,
    );
    if (!stored.ok) {
      return { ok: false, reason: stored.reason === "login_changed" ? "version_conflict" : "unknown_account", currentVersion: this.store.getAccount(account.id)?.version };
    }
    const updated = this.store.getAccount(account.id);
    if (!updated) return { ok: false, reason: "unknown_account" };
    this.knownVersions.set(updated.id, updated.version);
    this.store.setState(updated.id, "fresh");
    this.coordinator.supersede(updated);
    this.armFor(updated);
    void this.coordinator.schedule(updated).catch((err) => this.log.warn(`device-logins: schedule failed err=${(err as Error).message}`));
    this.pushLogin(updated, input.deviceId);
    return { ok: true, account: updated };
  }

  // ---- account assignment ----

  /** The assignment of a device for a tool. Nothing is assigned for a Client Type the device does not have installed. */
  assign(deviceId: string, ownerUserId: string, tool: ToolName): AssignResult {
    if (!this.toolsOf(deviceId).includes(tool)) return { kind: "none", earliestResetAt: null, reason: "none_usable" };
    return this.assigner.assign(deviceId, ownerUserId, tool);
  }

  move(deviceId: string, ownerUserId: string, tool: ToolName, email: string): MoveResult {
    if (!this.toolsOf(deviceId).includes(tool)) return { ok: false, reason: "account_not_found" };
    return this.assigner.move(deviceId, ownerUserId, tool, email);
  }

  /**
   * Sends the login and then `use` to a device if it is online. The pending move stays open until the device
   * acks its delivery id. The login goes first, so the device has the account when it switches.
   */
  sendUse(deviceId: string, tool: ToolName, account: LoginAccount, deliveryId?: string, requestId?: string): boolean {
    this.lastNoAccount.get(deviceId)?.delete(tool);
    this.pushLoginTo(deviceId, account);
    return this.registry.send(deviceId, {
      type: "use", tool, account: account.id, email: account.email, version: account.version, delivery_id: deliveryId, request_id: requestId,
    });
  }

  /**
   * At connect, the moves the device has not confirmed are sent again with the same delivery id, so a
   * move made while it was offline reaches it. The account is checked first: a manual move to an account
   * that was disabled or needs a login since is reported as a failed move; an automatic choice that is no
   * longer usable is chosen again (or answered with none). Only Client Types installed on the device are served.
   */
  private resendPendingMoves(deviceId: string, userId: string): void {
    for (const p of this.store.getPendingMoves(deviceId)) {
      if (!this.toolsOf(deviceId).includes(p.tool)) continue;
      const mine = this.served(p.accountId, userId);
      // A choice the provider refused for this device is chosen again, also when an admin made it.
      const refused = mine !== null && this.assigner.isRefused(deviceId, p.tool, mine.id);
      if (p.manual && !refused) {
        const failure = mine
          ? this.assigner.moveFailure(mine) ?? (this.assigner.blockedByUserLimit(mine, userId) ? "account_user_limit" : null)
          : "account_not_found";
        if (failure || !mine) {
          this.store.clearPendingMove(deviceId, p.tool);
          this.registry.send(deviceId, { type: "move-rejected", tool: p.tool, reason: failure ?? "account_not_found" });
        } else this.sendUse(deviceId, p.tool, mine, p.deliveryId);
      } else if (!p.manual && mine && this.assigner.usableFor(mine, userId) && !refused) {
        this.sendUse(deviceId, p.tool, mine, p.deliveryId);
      } else {
        const r = this.assigner.assign(deviceId, userId, p.tool);
        if (r.kind === "use") this.sendUse(deviceId, p.tool, r.account, r.deliveryId);
        else this.registry.send(deviceId, { type: "assign-none", tool: p.tool, earliest_reset_at: r.earliestResetAt, reason: r.reason });
      }
    }
  }

  /** Why a binding to this account must move: the pool does not hold or serve it, or it cannot be used. Exhausted is no reason: its own pass moves it. */
  private unservedReason(accountId: string, userId: string): "removed" | "unserved" | "disabled" | "needs_login" | null {
    const a = this.store.getAccount(accountId);
    if (!a) return "removed";
    if (!this.store.pool.serves(userId, a)) return "unserved";
    if (!a.enabled) return "disabled";
    return a.state === "needs_login" ? "needs_login" : null;
  }

  /**
   * The device has a move for the tool whose target is still valid: that move is on its way and needs no new `use`.
   * A manual move may go to an Exhausted account but not above the User limit; an automatic one needs a target
   * usable for this user, as in `assign`.
   */
  private hasValidPendingMove(deviceId: string, userId: string, tool: ToolName): boolean {
    const pending = this.store.getPendingMove(deviceId, tool);
    const target = pending && this.served(pending.accountId, userId);
    if (!pending || !target) return false;
    if (this.assigner.isRefused(deviceId, tool, target.id)) return false;
    return pending.manual
      ? this.assigner.moveFailure(target) === null && !this.assigner.blockedByUserLimit(target, userId)
      : this.assigner.usableFor(target, userId);
  }

  /** No account is usable and the pending move goes to an account above the User limit: `moveOffUserLimit` handles it. */
  private leftToUserLimit(deviceId: string, userId: string, tool: ToolName, now: number): boolean {
    const pending = this.store.getPendingMove(deviceId, tool);
    const target = pending && this.store.getAccount(pending.accountId);
    if (!target || !this.assigner.blockedByUserLimit(target, userId, now) || accountExhausted(target, now)) return false;
    return this.assigner.usableAccountsFor(userId, tool, deviceId).length === 0;
  }

  /** Moves every online device bound to the account off it when the account can no longer serve that device. */
  private moveBindingsOff(accountId: string): void {
    const now = Date.now();
    for (const row of this.store.assignmentsOfAccount(accountId)) {
      if (!this.registry.isOnline(row.deviceId, now) || !this.toolsOf(row.deviceId).includes(row.tool)) continue;
      const userId = this.store.getDevice(row.deviceId)?.userId;
      const reason = userId === undefined ? null : this.unservedReason(accountId, userId);
      if (userId !== undefined && reason) this.moveOffUnserved(row.deviceId, userId, row.tool, accountId, reason);
    }
  }

  /**
   * Gives a device another account of its pool in place of one that cannot be used. The check and the send have
   * no await between them, so this cannot interleave with the other passes that move a device.
   */
  private moveOffUnserved(deviceId: string, userId: string, tool: ToolName, oldAccountId: string, reason: string): void {
    if (this.hasValidPendingMove(deviceId, userId, tool)) return;
    const next = this.assigner.assign(deviceId, userId, tool);
    if (next.kind === "use") {
      this.sendUse(deviceId, tool, next.account, next.deliveryId);
    } else {
      const last = this.lastNoAccount.get(deviceId)?.get(tool);
      const current = `${oldAccountId}\0${reason}\0${next.reason}`;
      this.store.clearAssignment(deviceId, tool);
      if (last?.[0] === current && Date.now() - last[1] < NO_ACCOUNT_REPEAT_MS) return;
      const sent = this.registry.send(deviceId, { type: "assign-none", tool, earliest_reset_at: next.earliestResetAt, reason: next.reason });
      if (sent) {
        const repeats = this.lastNoAccount.get(deviceId) ?? new Map<ToolName, [string, number]>();
        repeats.set(tool, [current, Date.now()]);
        this.lastNoAccount.set(deviceId, repeats);
      }
    }
    this.log.info(`device-logins: moved device=${deviceId} tool=${tool} off account=${oldAccountId} reason=${reason} to=${next.kind === "use" ? next.account.id : "none"}`);
  }

  /**
   * A device that lost an account to a 401 gets one when that refusal is over, without asking. The check and the
   * send have no await between them, like the other passes that move a device. A device that is offline, lacks the
   * Client Type, or has an account or a move already needs nothing: its refusal is only dropped, and an offline
   * device asks by itself when it connects.
   */
  private giveBackAfterRefusal(): void {
    const now = Date.now();
    for (const r of this.store.endedTokenRefusals(now)) {
      const userId = this.registry.get(r.deviceId)?.conn.userId;
      if (userId !== undefined && this.registry.isOnline(r.deviceId, now) && this.toolsOf(r.deviceId).includes(r.tool)
        && !this.store.getAssignments(r.deviceId).some((a) => a.tool === r.tool) && !this.store.getPendingMove(r.deviceId, r.tool)) {
        const next = this.assigner.assign(r.deviceId, userId, r.tool);
        // With no account the refusal row stays and the next pass tries again. Nothing is sent, so no `assign-none` every pass.
        if (next.kind !== "use") continue;
        this.sendUse(r.deviceId, r.tool, next.account, next.deliveryId);
      }
      this.store.clearRefusals(r.accountId, r);
    }
  }

  /**
   * Moves an idle Device of an owner to the owner's "Only me" account, for the given Client Types (all installed
   * ones when none are named). Never moves a Device whose session count Core has not seen since the connect.
   */
  private preferOwnFor(deviceId: string, tools?: ToolName[]): void {
    const userId = this.registry.get(deviceId)?.conn.userId;
    if (!userId || !this.sessionsKnown.has(deviceId) || !this.registry.isOnline(deviceId, Date.now())) return;
    const installed = this.toolsOf(deviceId);
    for (const tool of tools ?? installed) {
      if (!installed.includes(tool)) continue;
      const next = this.assigner.preferOwn(deviceId, userId, tool);
      if (next?.kind === "use") this.sendUse(deviceId, tool, next.account, next.deliveryId);
    }
  }

  /**
   * Every pass: an account that became "Only me" leaves the Devices of other users (they get a new choice), and
   * the idle Devices of each owner move to the owner's usable "Only me" account. This is how Core learns that an
   * own account was added, turned on, or released from Exhausted.
   */
  private reconcileOwnedAccounts(): void {
    const owners = new Set<string>();
    for (const account of this.store.listAccounts()) {
      if (account.ownerUserId === null) continue;
      owners.add(account.ownerUserId);
      for (const pending of this.store.pendingMovesOfAccount(account.id)) {
        const device = this.store.getDevice(pending.deviceId);
        if (device && device.userId !== account.ownerUserId) this.store.clearPendingMove(pending.deviceId, pending.tool);
      }
      for (const row of this.store.assignmentsOfAccount(account.id)) {
        const device = this.store.getDevice(row.deviceId);
        if (!device || device.userId === account.ownerUserId) continue;
        if (!this.registry.isOnline(row.deviceId, Date.now()) || !this.toolsOf(row.deviceId).includes(row.tool)) continue;
        // A move off this account is already on its way: sending it again would be a second `use` for one move.
        if (this.hasValidPendingMove(row.deviceId, device.userId, row.tool)) continue;
        const next = this.assigner.assign(row.deviceId, device.userId, row.tool);
        if (next.kind === "use") this.sendUse(row.deviceId, row.tool, next.account, next.deliveryId);
        else this.store.clearAssignment(row.deviceId, row.tool);
      }
    }
    for (const online of this.registry.online(Date.now())) {
      if (owners.has(online.userId)) this.preferOwnFor(online.deviceId);
    }
  }

  /** The account per tool a device uses, with the current version. */
  currentOf(deviceId: string): Partial<Record<ToolName, { account: string; email: string; version: number }>> {
    const out: Partial<Record<ToolName, { account: string; email: string; version: number }>> = {};
    const userId = this.store.getDevice(deviceId)?.userId;
    for (const row of this.store.getAssignments(deviceId)) {
      const a = this.store.getAccount(row.accountId);
      // A stale binding to an account the pool does not serve to this user is not reported.
      if (a && userId !== undefined && this.store.pool.serves(userId, a)) out[row.tool] = { account: a.id, email: a.email, version: a.version };
    }
    return out;
  }

  /**
   * What a device reports in its heartbeat is what it really uses, so it is recorded. That is all an account
   * report does: a pending move closes only on its own delivery id, through an ack or through
   * `applied_deliveries` (the device applied it and its ack was lost). A late report of an earlier move to
   * the same account therefore cannot close a newer one.
   */
  private recordReportedUse(
    conn: DeviceConnection,
    accounts: Partial<Record<ToolName, string>> | undefined,
    applied: Partial<Record<ToolName, string>> | undefined,
  ): void {
    const repeats = this.lastNoAccount.get(conn.deviceId);
    if (repeats) {
      for (const tool of repeats.keys()) if (!accounts?.[tool]) repeats.delete(tool);
    }
    for (const [tool, id] of Object.entries(accounts ?? {}) as Array<[ToolName, string]>) {
      const a = this.served(id, conn.userId);
      // A device that still reports an account the provider refused for it is not bound to it again; it is moved off.
      const refused = a !== null && a.provider === tool && this.assigner.isRefused(conn.deviceId, tool, id);
      // After a 401 the sweep gives the new login to a device with no account only, so no binding is made before it does.
      if (a && a.provider === tool && !refused
        && !this.store.endedTokenRefusals(Date.now()).some((r) => r.deviceId === conn.deviceId && r.tool === tool && r.accountId === id)) {
        this.store.setAssignment(conn.deviceId, tool, id, Date.now());
      }
      // The device keeps a login nobody refreshes while its account is gone or unusable, so it is moved at once.
      const reason = this.unservedReason(id, conn.userId) ?? (refused ? "refused" : null);
      if (reason && this.toolsOf(conn.deviceId).includes(tool) && (!a || a.provider === tool)) {
        this.moveOffUnserved(conn.deviceId, conn.userId, tool, id, reason);
      } else {
        this.lastNoAccount.get(conn.deviceId)?.delete(tool);
      }
    }
    for (const deliveryId of Object.values(applied ?? {})) this.store.confirmMove(conn.deviceId, deliveryId);
  }

  // ---- shared Exhausted state ----

  /**
   * The provider's own reply about an account's quota, from a Device. A report is a signal, not a verdict.
   * `ok` goes to the pool like the proxy's report: it empties the report window and, before the reset time,
   * clears the Exhausted state. `exhausted` is checked first: Core reads the account's usage from the provider,
   * and only a full provider window (or a lock the check itself set) makes the account Exhausted until the
   * provider's reset; on that change every Device Binding on the account moves. A report that the check does not
   * confirm, or a check that fails, changes nothing. Reports for an account the Member's pool does not serve, or
   * for another tool, are ignored. A report is also ignored when it is not newer than the newest one seen:
   * `observed_at` is when the provider answered.
   */
  async recordQuota(
    deviceId: string,
    userId: string,
    msg: { account: string; tool: ToolName; state: "exhausted" | "ok"; reset_at?: number; observed_at: number },
  ): Promise<void> {
    const account = this.served(msg.account, userId);
    if (!account || account.provider !== msg.tool) return;
    const now = Date.now();
    // The device's clock is read as Core time with the offset measured from its heartbeats, so devices whose
    // clocks differ compare fairly. A clock far ahead cannot pin the account against later reports.
    const observed = Math.min(msg.observed_at + this.registry.clockOffset(deviceId), now);
    const wasExhausted = accountExhausted(account, now);
    if (!quotaReportApplies(msg.state, observed, account.quotaObservedAtMs, wasExhausted)) return;
    if (msg.state === "exhausted") {
      await this.recordExhaustedReport(deviceId, userId, account, wasExhausted, observed);
      return;
    }
    // The newest observed time is kept even when an `exhausted` report that is a little older wins a tie.
    this.store.pool.setQuotaObserved(account.id, Math.max(observed, account.quotaObservedAtMs));
    // The report window is emptied first, or the full window would stop the account again at the next report.
    const window = { name: DEVICE_WINDOW, model_scope: null, resets_at: null as number | null, observed_at: observed, source: "device" };
    await this.pool.reportQuota(account.id, { windows: [{ ...window, used_pct: 0 }] });
    if (wasExhausted) await this.pool.clearExhausted(account.id);
    this.reassignSent.delete(account.id);
  }

  /** An `exhausted` report: the account is locked only when a usage check from the provider confirms it. */
  private async recordExhaustedReport(deviceId: string, userId: string, account: LoginAccount, wasExhausted: boolean, observed: number): Promise<void> {
    const checked = await this.pool.checkUsage(account.id);
    // A newer `ok` may have arrived while the check ran: the report order is judged again on the stored state.
    const after = this.served(account.id, userId);
    if (!after || !quotaReportApplies("exhausted", observed, after.quotaObservedAtMs, wasExhausted)) return;
    const notConfirmed = (reason: "room" | "check_failed") => this.log.info(
      `device-logins: exhausted report not confirmed account=${account.id} device=${deviceId} reason=${reason}`,
    );
    if (!checked.ok) return notConfirmed("check_failed");
    const now = Date.now();
    // A device window is the report itself, so only the provider's windows confirm it.
    const full = checked.account.windows
      .filter((w) => w.source !== "device" && w.used_pct >= 100 && w.resets_at !== null && w.resets_at > now)
      .sort((x, y) => x.resets_at! - y.resets_at!);
    // A row that was Exhausted before the check says nothing about this reading.
    const lockedByCheck = !wasExhausted && accountExhausted(after, now) && after.exhaustedUntilMs > now;
    if (full.length === 0 && !lockedByCheck) return notConfirmed("room");
    // Only a confirmed report moves the observed time, so an `ok` is never judged against a report the check refused.
    this.store.pool.setQuotaObserved(after.id, Math.max(observed, after.quotaObservedAtMs));
    // The pool ignores model-scoped windows (an AntiGravity model group), so their lock goes on the shared report
    // window. A full shared window already locked the account in the check, and a fresh check can release it, so
    // the report window is written only when no shared window is full: it would hold the lock to the model reset.
    const providerWindows = checked.account.windows.filter((w) => w.source !== "device");
    const scoped = full.filter((w) => w.model_scope);
    if (scoped.length > 0 && sharedQuotaExhaustedUntil(providerWindows, now) === null) {
      const window = { name: DEVICE_WINDOW, model_scope: null, used_pct: 100, resets_at: scoped[0]!.resets_at, observed_at: observed, source: "device" };
      await this.pool.reportQuota(account.id, { status_code: 429, windows: [window] });
    }
    await this.moveOffExhausted();
  }

  /**
   * Every Device Binding on an Exhausted account moves to the lowest-usage account and is pushed the login and
   * `use`; the Device also gets `reassign`, as before, in case it asks for itself. Every pass retries a Device that
   * got no account before, so an account added or released later still reaches it; `reassign` goes once per Device,
   * tool and episode (one `exhausted_until`). The Exhausted state may come from the proxy, a usage check or a Device.
   */
  async moveOffExhausted(): Promise<void> {
    const now = Date.now();
    for (const account of this.store.listAccounts()) {
      if (!accountExhausted(account, now)) {
        this.reassignSent.delete(account.id);
        continue;
      }
      let sent = this.reassignSent.get(account.id);
      if (!sent || sent.until !== account.exhaustedUntilMs) {
        sent = { until: account.exhaustedUntilMs, targets: new Set() };
        this.reassignSent.set(account.id, sent);
      }
      for (const row of this.store.assignmentsOfAccount(account.id)) {
        if (!this.registry.isOnline(row.deviceId, now) || !this.toolsOf(row.deviceId).includes(row.tool)) continue;
        const device = this.store.getDevice(row.deviceId);
        const key = `${row.deviceId}:${row.tool}`;
        // A move to an account above the User limit is left to `moveOffUserLimit`, which parks the Device (it may have
        // applied that `use` already). It gets no `reassign` either: its `assign` would drop that pending move.
        if (!device || this.parked.has(key) || this.leftToUserLimit(row.deviceId, device.userId, row.tool, now)) continue;
        // A move that is on its way needs no new `use`.
        if (!this.hasValidPendingMove(row.deviceId, device.userId, row.tool)) {
          const next = this.assigner.assign(row.deviceId, device.userId, row.tool);
          if (next.kind === "use") this.sendUse(row.deviceId, row.tool, next.account, next.deliveryId);
        }
        if (sent.targets.has(key)) continue;
        sent.targets.add(key);
        this.registry.send(row.deviceId, { type: "reassign", tool: row.tool, account: account.id, reset_at: account.exhaustedUntilMs });
      }
    }
  }

  /**
   * An account above its User limit is kept for service members. A Device of another user that is bound to it
   * moves to an account under the limit when one is usable. With none, the Device is parked on the Exhausted
   * account that frees up first (the provider then refuses the user); with no Exhausted account either, it keeps
   * its account. A Device with a move to another account pending already has its answer. Parked Devices move on
   * as soon as an account under the limit is usable. An Exhausted account is the business of `moveOffExhausted`.
   */
  moveOffUserLimit(): void {
    const now = Date.now();
    this.releaseParked(now);
    for (const account of this.store.listAccounts()) {
      if (!accountUserLimitReached(account, now) || accountExhausted(account, now)) continue;
      // Devices bound to the account, and Devices with a move to it not confirmed yet (a late ack would bind them).
      const targets = new Map<string, { deviceId: string; tool: ToolName }>();
      for (const r of [...this.store.assignmentsOfAccount(account.id), ...this.store.pendingMovesOfAccount(account.id)]) {
        targets.set(`${r.deviceId}:${r.tool}`, { deviceId: r.deviceId, tool: r.tool });
      }
      for (const { deviceId, tool } of targets.values()) {
        if (!this.registry.isOnline(deviceId, now) || !this.toolsOf(deviceId).includes(tool)) continue;
        const device = this.store.getDevice(deviceId);
        if (!device || this.assigner.isService(device.userId)) continue;
        const pending = this.store.getPendingMove(deviceId, tool);
        if (pending && pending.accountId !== account.id && this.pendingStillValid(deviceId, tool, device.userId, pending)) continue;
        if (this.assigner.usableAccountsFor(device.userId, tool, deviceId).length > 0) {
          const next = this.assigner.assign(deviceId, device.userId, tool);
          if (next.kind === "use") this.sendUse(deviceId, tool, next.account, next.deliveryId);
          continue;
        }
        // Only a bound Device is parked; a first assignment with no usable account is told none.
        const bound = this.store.getAssignments(deviceId).some((r) => r.tool === tool);
        const fallback = bound ? this.assigner.exhaustedFallbackFor(device.userId, tool, deviceId) : null;
        if (fallback) {
          this.parked.set(`${deviceId}:${tool}`, { deviceId, tool, accountId: fallback.id });
          this.sendUse(deviceId, tool, fallback, this.assigner.moveTo(deviceId, tool, fallback).deliveryId);
          continue;
        }
        this.retireStaleMove(deviceId, tool, device.userId);
      }
    }
  }

  /**
   * No account under the limit and no Exhausted account: the Device keeps its confirmed account. A pending move to
   * another account is no longer valid, so a late ack must not bind it: the Device is sent back to its confirmed
   * account with a new delivery (it may already have applied the old one). Without a confirmed account that is
   * enabled and has a working login it is told none.
   */
  private retireStaleMove(deviceId: string, tool: ToolName, userId: string): void {
    const pending = this.store.getPendingMove(deviceId, tool);
    if (!pending) return;
    const usedId = this.store.getAssignments(deviceId).find((r) => r.tool === tool)?.accountId;
    if (pending.accountId === usedId) return;
    // The confirmed account must still have a working login, or the Device is told none.
    const used = usedId ? this.served(usedId, userId) : null;
    if (used && !this.assigner.moveFailure(used) && !this.assigner.isRefused(deviceId, tool, used.id)) {
      this.sendUse(deviceId, tool, used, this.assigner.moveTo(deviceId, tool, used).deliveryId);
      return;
    }
    const r = this.assigner.assign(deviceId, userId, tool);
    if (r.kind === "use") this.sendUse(deviceId, tool, r.account, r.deliveryId);
    else this.registry.send(deviceId, { type: "assign-none", tool, earliest_reset_at: r.earliestResetAt, reason: r.reason });
  }

  /**
   * Whether a pending move still has a destination this user may get: a parking move (left to `releaseParked`),
   * a manual move to an account that passes `move`'s checks, or an automatic move to an account usable for the user.
   */
  private pendingStillValid(deviceId: string, tool: ToolName, userId: string, pending: { accountId: string; manual: boolean }): boolean {
    if (this.parked.get(`${deviceId}:${tool}`)?.accountId === pending.accountId) return true;
    const dest = this.store.getAccount(pending.accountId);
    if (!dest || this.assigner.isRefused(deviceId, tool, dest.id)) return false;
    if (pending.manual) return !this.assigner.moveFailure(dest) && !this.assigner.blockedByUserLimit(dest, userId);
    return this.assigner.usableFor(dest, userId);
  }

  /** A parked Device leaves its Exhausted account for an account under the limit; a stale entry is dropped. */
  private releaseParked(now: number): void {
    for (const [key, p] of [...this.parked]) {
      const account = this.store.getAccount(p.accountId);
      const device = this.store.getDevice(p.deviceId);
      const here = this.store.getAssignments(p.deviceId).find((r) => r.tool === p.tool)?.accountId === p.accountId
        || this.store.getPendingMove(p.deviceId, p.tool)?.accountId === p.accountId;
      // The parking account must still serve the user and pass `exhaustedFallbackFor`'s checks, or another is chosen.
      if (!account || !device || !here || !accountExhausted(account, now)
        || this.assigner.moveFailure(account) || !this.store.pool.serves(device.userId, account)) {
        this.parked.delete(key);
        continue;
      }
      if (!this.registry.isOnline(p.deviceId, now) || this.assigner.usableAccountsFor(device.userId, p.tool, p.deviceId).length === 0) continue;
      const next = this.assigner.assign(p.deviceId, device.userId, p.tool);
      if (next.kind !== "use") continue;
      this.parked.delete(key);
      this.sendUse(p.deviceId, p.tool, next.account, next.deliveryId);
    }
  }

  /** The Member's accounts and devices for the Panel. It carries state only: never a token or a login. */
  overview(ownerUserId: string): {
    accounts: Array<Record<string, unknown>>;
    devices: Array<Record<string, unknown>>;
  } {
    const now = Date.now();
    const assignments = this.store.listOwnerAssignments(ownerUserId);
    const accounts = this.store.listAccountsOf(ownerUserId).map((a) => ({
      account: a.id,
      provider: a.provider,
      label: a.label,
      email: a.email,
      enabled: a.enabled,
      disabled_reason: a.disabledReason,
      version: a.version,
      access_expires_at: a.accessExpiresAtMs,
      state: a.state,
      exhausted_until: accountExhausted(a, now) ? a.exhaustedUntilMs : 0,
      devices: assignments.filter((r) => r.accountId === a.id).map((r) => ({ device_id: r.deviceId, tool: r.tool })),
    }));
    const devices = this.store.listDevicesOf(ownerUserId).map((d) => {
      const online = this.registry.isOnline(d.deviceId, now);
      const used: Record<string, string> = {};
      for (const r of assignments) if (r.deviceId === d.deviceId) used[r.tool] = r.accountId;
      return {
        device_id: d.deviceId,
        name: d.name,
        os: d.os,
        last_seen_at: online ? (this.registry.get(d.deviceId)?.lastSeenMs ?? d.lastSeenAt) : d.lastSeenAt,
        online,
        accounts: used,
      };
    });
    return { accounts, devices };
  }

  /**
   * Revokes a device: it is blocked for the Device Key it had, its channel closes at once and its refresh
   * lease goes to the next Device. No refresh token stays on a device, so there is nothing to rotate.
   */
  revokeDevice(deviceId: string): void {
    this.store.revokeDevice(deviceId, Date.now());
    const conn = this.registry.get(deviceId)?.conn;
    if (conn) {
      this.detach(conn);
      conn.close(4403, "revoked");
    }
  }

  /** Dead sockets, stale heartbeats, keys that stopped working, pool changes, ended 401 refusals and Exhausted accounts are handled here. */
  async sweepChannels(): Promise<void> {
    const now = Date.now();
    for (const deviceId of this.registry.stale(now)) {
      const conn = this.registry.get(deviceId)?.conn;
      if (!conn) continue;
      this.detach(conn);
      conn.close(4408, "heartbeat timeout");
    }
    this.registry.pingAll();
    for (const [deviceId, identity] of [...this.identities]) {
      if (await identity.reverify().catch(() => true)) continue;
      // A key that only expired (and may still be renewed) closes the channel; only a key that is gone,
      // inactive, unmarked or moved to another user revokes the device.
      let key;
      try {
        key = this.store.getKeyRecord(identity.keyId);
      } catch {
        continue; // the key table could not be read: try again at the next sweep
      }
      if (!key || key.status !== "active" || !key.isDevice || key.userId !== identity.userId) {
        this.revokeDevice(deviceId);
        continue;
      }
      const conn = this.registry.get(deviceId)?.conn;
      if (conn) {
        this.detach(conn);
        conn.close(4401, "key expired");
      }
    }
    await this.syncPool();
    // After the pool read, which records the current token versions.
    this.giveBackAfterRefusal();
    await this.moveOffExhausted();
    this.moveOffUserLimit();
    this.reconcileOwnedAccounts();
  }
}
