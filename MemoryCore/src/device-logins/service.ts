/**
 * Device login service: wires the store, registry, coordinator and the device channel
 * (`WSS /v1/devices/connect`). The gateway hands it the HTTP upgrade after it has
 * authenticated the device key; the service never calls a provider.
 *
 * This module imports `ws`, so it is loaded only when the feature flag is on (see index.ts).
 *
 * Every login has an owner user. A device may read, upload, refresh and receive only the
 * logins of its own user. Extension points for the assignment API: `store`, `registry`,
 * `pushUse` and `holdersOf`.
 */

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { DeviceLoginConfig } from "./config.js";
import { RefreshCoordinator } from "./coordinator.js";
import { clientMessageSchema, type ClientMessage, type ServerMessage } from "./messages.js";
import { DeviceRegistry, type DeviceConnection, type ToolName } from "./registry.js";
import type { RefreshKeys } from "./refresh-keys.js";
import type { DeviceLoginStore, LoginAccount, PutLoginResult } from "./store.js";

const SWEEP_MS = 15_000;
const MAX_FRAME_BYTES = 512 * 1024;
/** A graceful close that the peer does not answer is cut after this long. */
const CLOSE_GRACE_MS = 2_000;

export interface DeviceIdentity {
  /** The id of the device key in Core. */
  deviceId: string;
  /** The user that owns the key. */
  userId: string;
  /** Checks the device key again. False revokes the device (key revoked or expired). */
  reverify: () => Promise<boolean>;
}

type Logger = { info(msg: string): void; warn(msg: string): void };

export class DeviceLoginService {
  readonly registry: DeviceRegistry;
  readonly coordinator: RefreshCoordinator;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly identities = new Map<string, DeviceIdentity>();
  private sweep: NodeJS.Timeout | null = null;

  constructor(
    readonly store: DeviceLoginStore,
    private readonly keys: RefreshKeys,
    private readonly config: DeviceLoginConfig,
    private readonly log: Logger,
  ) {
    this.registry = new DeviceRegistry(config.heartbeatTimeoutMs);
    this.coordinator = new RefreshCoordinator({
      store,
      registry: this.registry,
      keys,
      config,
      storeLogin: (input) => this.storeLogin(input),
      log,
    });
  }

  /** Resumes stored leases, re-arms every stored account and acts on refreshes that came due while Core was down. */
  async start(): Promise<void> {
    this.coordinator.restore();
    for (const account of this.store.listAccounts()) {
      const due = this.store.getPending(account.id);
      // A pending record that already exists keeps its time; a login without one gets a new one.
      if (due === null) await this.coordinator.schedule(account);
      else if (account.enabled) await this.coordinator.rearm(account.id);
    }
    await this.coordinator.reconcile();
    this.sweep = setInterval(() => void this.sweepChannels(), SWEEP_MS);
    this.sweep.unref?.();
  }

  async stop(): Promise<void> {
    if (this.sweep) clearInterval(this.sweep);
    this.coordinator.stop();
    this.registry.closeAll(1001, "core stopping");
    this.wss.close();
    await this.keys.close();
    this.store.close();
  }

  /** Takes over an authenticated upgrade request. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, identity: DeviceIdentity): void {
    if (this.store.isRevoked(identity.deviceId)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, identity));
  }

  /** The one cleanup path of a socket: only the registered socket of a device is removed, once. */
  private detach(conn: DeviceConnection): void {
    if (!this.registry.remove(conn)) return;
    this.identities.delete(conn.deviceId);
    this.coordinator.onDeviceGone(conn.deviceId);
  }

  private attach(ws: WebSocket, identity: DeviceIdentity): void {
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
    this.store.upsertDevice(identity.deviceId, identity.userId, "", now);
    void this.keys.mirrorPresence(identity.deviceId, this.config.heartbeatTimeoutMs).catch(() => {});
    void this.coordinator.reconcile().catch(() => {});

    ws.on("message", (data) => {
      // A frame from a socket that is no longer the registered one (revoked, replaced) is dropped.
      if (this.registry.get(conn.deviceId)?.conn !== conn) return;
      let parsed: ClientMessage;
      try {
        parsed = clientMessageSchema.parse(JSON.parse(data.toString()));
      } catch {
        conn.send({ type: "error", reason: "invalid_message" });
        return;
      }
      void this.dispatch(conn, parsed).catch((err) => {
        // The error text can come from decryption or the store; it never holds blob data.
        this.log.warn(`device-logins: handler failed device=${conn.deviceId} type=${parsed.type} err=${(err as Error).message}`);
        conn.send({ type: "error", reason: "internal_error" });
      });
    });
    ws.on("close", () => this.detach(conn));
    ws.on("error", () => ws.terminate());
  }

  /** The account, if the user owns it. Another user's account looks like a missing one. */
  private owned(accountId: string, userId: string): LoginAccount | null {
    const a = this.store.getAccount(accountId);
    return a && a.ownerUserId === userId ? a : null;
  }

  private async dispatch(conn: DeviceConnection, msg: ClientMessage): Promise<void> {
    const now = Date.now();
    switch (msg.type) {
      case "heartbeat": {
        this.registry.heartbeat(conn.deviceId, now, { os: msg.os, accounts: msg.accounts });
        if (msg.os) this.store.upsertDevice(conn.deviceId, conn.userId, msg.os, now);
        for (const id of Object.values(msg.accounts ?? {})) if (this.owned(id, conn.userId)) this.store.noteHolder(conn.deviceId, id);
        void this.keys.mirrorPresence(conn.deviceId, this.config.heartbeatTimeoutMs).catch(() => {});
        return;
      }
      case "sync": {
        for (const [accountId, version] of Object.entries(msg.versions)) {
          if (!this.owned(accountId, conn.userId)) continue;
          const state = this.store.getAccount(accountId)?.state;
          if (state === "needs_login") {
            // No blob for an account that needs a new login: the plugin is told to ask for one.
            conn.send({ type: "account-state", account: accountId, state: "needs_login" });
            continue;
          }
          const stored = this.store.readLogin(accountId);
          if (stored && stored.account.enabled && stored.account.version > version) {
            this.store.noteHolder(conn.deviceId, accountId);
            conn.send({ type: "login", account: accountId, version: stored.account.version, blob: stored.blob });
          }
        }
        return;
      }
      case "upload": {
        const result = this.storeLogin({
          accountId: msg.account, ownerUserId: conn.userId, baseVersion: msg.base_version, blob: msg.blob,
          deviceId: conn.deviceId, provider: msg.provider, email: msg.email, label: msg.label,
        });
        this.reply(conn, msg.account, result);
        return;
      }
      case "refresh-done": {
        const result = this.coordinator.onRefreshDone(conn.deviceId, msg.lease_id, msg.base_version, msg.blob);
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
      case "ack":
        // The device holds this version: remember it as a holder of the account.
        if (msg.account && this.owned(msg.account, conn.userId)) this.store.noteHolder(conn.deviceId, msg.account);
        return;
    }
  }

  private reply(conn: DeviceConnection, accountId: string, result: PutLoginResult): void {
    conn.send(result.ok
      ? { type: "ack", account: accountId, version: result.account.version }
      : { type: "rejected", account: accountId, reason: result.reason, current_version: result.currentVersion });
  }

  /**
   * Stores a login, ends a lease it makes moot, arms its next refresh and pushes it to the
   * owner's other online devices that hold the account. Used for uploads and for refresh results.
   */
  private storeLogin(input: {
    accountId: string; ownerUserId: string; baseVersion: number; blob: Record<string, unknown>; deviceId: string;
    provider?: ToolName; email?: string; label?: string;
  }): PutLoginResult {
    const result = this.store.putLogin({ ...input, nowMs: Date.now(), refreshLeadMs: this.config.refreshLeadMs });
    if (!result.ok) return result;
    const account = result.account;
    this.store.noteHolder(input.deviceId, account.id);
    this.coordinator.supersede(account);
    void this.coordinator.schedule(account).catch((err) => this.log.warn(`device-logins: schedule failed err=${(err as Error).message}`));
    const pushed = this.store.readLogin(account.id);
    if (pushed) {
      for (const deviceId of this.holdersOf(account)) {
        if (deviceId === input.deviceId) continue;
        // Recorded before the blob leaves, so a revoke at any moment after the push rotates this account.
        this.store.noteHolder(deviceId, account.id);
        this.registry.send(deviceId, { type: "login", account: account.id, version: account.version, blob: pushed.blob });
      }
    }
    return result;
  }

  /** The owner's online devices that hold the account's login: they use it now or received it before. */
  holdersOf(account: LoginAccount): string[] {
    const now = Date.now();
    const used = new Set(this.registry.usersOf(account.id, account.ownerUserId, now));
    return this.registry.online(now)
      .filter((d) => d.userId === account.ownerUserId && (used.has(d.deviceId) || this.store.isHolder(d.deviceId, account.id)))
      .map((d) => d.deviceId);
  }

  /** Tells a device to apply an account (result of a move or an assign). */
  pushUse(deviceId: string, tool: ToolName, account: string, version: number): boolean {
    return this.registry.send(deviceId, { type: "use", tool, account, version } satisfies ServerMessage);
  }

  /**
   * Revokes a device. In one transaction the device is marked revoked, and each account it held is
   * queued for an immediate rotation (Claude, Codex) or needs a new login (Google: its refresh token
   * does not rotate). The channel closes at once and another device takes over the rotations.
   */
  revokeDevice(deviceId: string): { rotating: string[]; needsLogin: string[] } {
    const result = this.store.revokeDevice(deviceId, Date.now());
    const conn = this.registry.get(deviceId)?.conn;
    if (conn) {
      this.detach(conn);
      conn.close(4403, "revoked");
    }
    for (const id of result.rotating) void this.coordinator.refreshDue(id).catch(() => {});
    return result;
  }

  /** Dead sockets, stale heartbeats and keys that stopped working close here. */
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
      if (!(await identity.reverify().catch(() => true))) this.revokeDevice(deviceId);
    }
  }
}
