/**
 * Login store on the Core metadata SQLite file. It opens its own connection and owns
 * five tables, so the shared metadata adapter stays unchanged. Logins are sealed
 * with AES-256-GCM before they reach a row. Every login has an owner user.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import type { DeviceLoginKeyring } from "./config.js";
import { blobAad, openBlob, sealBlob } from "./crypto.js";
import { checkLoginType, REFRESH_TOKEN_ROTATES, type DeviceLoginProvider } from "./login-type-check.js";

export type RefreshState = "fresh" | "refreshing" | "failed" | "needs_login";

export interface LoginAccount {
  id: string;
  ownerUserId: string;
  provider: DeviceLoginProvider;
  label: string;
  email: string;
  enabled: boolean;
  disabledReason: string;
  version: number;
  accessExpiresAtMs: number;
  lastRefreshDevice: string;
  state: RefreshState;
  /** The refresh token lineage may be known to a revoked device. */
  needsRotate: boolean;
  keyId: string;
  /** The provider said the quota is used up until this time (ms); 0 when it is not exhausted. */
  exhaustedUntilMs: number;
  /** When the newest quota report was observed (device time of the provider's reply, ms); older reports are ignored. */
  quotaObservedAtMs: number;
}

/** The account a device really uses for a tool: what it reported, or what it confirmed after a `use`. */
export interface AssignmentRow {
  deviceId: string;
  tool: DeviceLoginProvider;
  accountId: string;
}

/** A move that was sent to a device and is not confirmed yet. Each delivery has its own id; only that id confirms it. */
export interface PendingMove {
  deviceId: string;
  tool: DeviceLoginProvider;
  accountId: string;
  deliveryId: string;
  /** The owner asked for it (`move`): the replay keeps the manual rule, and a failed replay is reported as a failed move. */
  manual: boolean;
}

export interface DeviceRow {
  deviceId: string;
  userId: string;
  os: string;
  lastSeenAt: number;
  revokedAt: number | null;
}

export interface LeaseRow {
  leaseId: string;
  accountId: string;
  deviceId: string;
  baseVersion: number;
  startedMs: number;
  leaseUntilMs: number;
  endedMs: number | null;
  /** Devices already asked for this refresh round. */
  tried: string[];
}

export type PutLoginResult =
  | { ok: true; account: LoginAccount }
  | { ok: false; reason: string; currentVersion?: number };

export interface PutLoginInput {
  accountId: string;
  ownerUserId: string;
  baseVersion: number;
  blob: Record<string, unknown>;
  /** Needed when the account does not exist yet. */
  provider?: DeviceLoginProvider;
  email?: string;
  label?: string;
  deviceId: string;
  nowMs: number;
  /** The refresh due time is committed with the version: access expiry minus this lead. */
  refreshLeadMs: number;
}

export interface DeviceKeyRecord {
  keyId: string;
  userId: string;
  /** The key's name in Core, for display only: it grants nothing. */
  name: string;
  status: string;
  /** Set only by the device-key issuing path (metadata_json.kind). The key's name grants nothing. */
  isDevice: boolean;
}

const nodeRequire = createRequire(import.meta.url);

export class DeviceLoginStore {
  private db!: DatabaseSync;

  constructor(
    private readonly dbPath: string,
    private readonly keyring: DeviceLoginKeyring,
  ) {}

  init(): void {
    const { DatabaseSync: Db } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
    if (this.dbPath !== ":memory:") mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Db(this.dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_login_accounts (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        disabled_reason TEXT NOT NULL DEFAULT '',
        key_id TEXT NOT NULL,
        blob BLOB NOT NULL,
        version INTEGER NOT NULL,
        access_expires_at INTEGER NOT NULL,
        refresh_hash TEXT NOT NULL,
        last_refresh_device TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'fresh',
        needs_rotate INTEGER NOT NULL DEFAULT 0,
        exhausted_until INTEGER NOT NULL DEFAULT 0,
        quota_observed_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_login_pending (
        account_id TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_login_devices (
        device_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        os TEXT NOT NULL DEFAULT '',
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS device_login_holders (
        device_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        PRIMARY KEY (device_id, account_id)
      );
      CREATE TABLE IF NOT EXISTS device_login_leases (
        lease_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        base_version INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL,
        ended_at INTEGER,
        tried TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS device_login_assignments (
        device_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        account_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, tool)
      );
      CREATE TABLE IF NOT EXISTS device_login_moves (
        device_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        account_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        manual INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, tool)
      );
    `);
    // A database made before the quota state existed gets the column here.
    const cols = this.db.prepare("PRAGMA table_info(device_login_accounts)").all().map((r) => r.name as string);
    if (!cols.includes("exhausted_until")) {
      this.db.exec("ALTER TABLE device_login_accounts ADD COLUMN exhausted_until INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.includes("quota_observed_at")) {
      this.db.exec("ALTER TABLE device_login_accounts ADD COLUMN quota_observed_at INTEGER NOT NULL DEFAULT 0");
    }
  }

  close(): void {
    this.db?.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw err;
    }
  }

  // ---- accounts ----

  private toAccount(r: Record<string, unknown>): LoginAccount {
    return {
      id: r.id as string,
      ownerUserId: r.owner_user_id as string,
      provider: r.provider as DeviceLoginProvider,
      label: r.label as string,
      email: r.email as string,
      enabled: r.enabled === 1,
      disabledReason: r.disabled_reason as string,
      version: r.version as number,
      accessExpiresAtMs: r.access_expires_at as number,
      lastRefreshDevice: r.last_refresh_device as string,
      state: r.state as RefreshState,
      needsRotate: r.needs_rotate === 1,
      keyId: r.key_id as string,
      exhaustedUntilMs: (r.exhausted_until as number | undefined) ?? 0,
      quotaObservedAtMs: (r.quota_observed_at as number | undefined) ?? 0,
    };
  }

  getAccount(id: string): LoginAccount | null {
    const r = this.db.prepare("SELECT * FROM device_login_accounts WHERE id = ?").get(id);
    return r ? this.toAccount(r) : null;
  }

  listAccounts(): LoginAccount[] {
    return this.db.prepare("SELECT * FROM device_login_accounts ORDER BY id").all().map((r) => this.toAccount(r));
  }

  /** The accounts of one owner, by id. */
  listAccountsOf(ownerUserId: string): LoginAccount[] {
    return this.db.prepare("SELECT * FROM device_login_accounts WHERE owner_user_id = ? ORDER BY id")
      .all(ownerUserId).map((r) => this.toAccount(r));
  }

  /** The decrypted login of the current version. */
  readLogin(id: string): { account: LoginAccount; blob: Record<string, unknown> } | null {
    const r = this.db.prepare("SELECT * FROM device_login_accounts WHERE id = ?").get(id);
    if (!r) return null;
    const account = this.toAccount(r);
    const text = openBlob(this.keyring, { keyId: account.keyId, data: Buffer.from(r.blob as Uint8Array) }, blobAad(id, account.version));
    return { account, blob: JSON.parse(text) as Record<string, unknown> };
  }

  /**
   * Stores a login when `baseVersion` is the current version (0 for a new account) and the
   * caller owns the account. The check and the write are one transaction, so two uploads
   * never both win. Only the fields the type check allows are stored.
   */
  putLogin(input: PutLoginInput): PutLoginResult {
    return this.tx((): PutLoginResult => {
      const current = this.getAccount(input.accountId);
      if (current && current.ownerUserId !== input.ownerUserId) return { ok: false, reason: "account_not_owned" };
      const provider = current?.provider ?? input.provider;
      if (!provider) return { ok: false, reason: "provider_required" };
      const check = checkLoginType(provider, input.blob);
      if (!check.ok) return { ok: false, reason: check.reason };
      // A login whose access token has ended is an old copy (a backup restored, a stale file), not a login to hand
      // out. Expiry is only a validity check here, never an ordering: a live login is never replaced by a dead one.
      if (check.accessExpiresAtMs <= input.nowMs) return { ok: false, reason: "stale_login" };
      const currentVersion = current?.version ?? 0;
      if (input.baseVersion !== currentVersion) {
        return { ok: false, reason: "version_conflict", currentVersion };
      }
      // A refresh token that does not rotate (Google) stays valid for a revoked device, so only a
      // login with a different refresh token (a new login) ends the "rotate" state.
      const prevHash = current
        ? (this.db.prepare("SELECT refresh_hash FROM device_login_accounts WHERE id=?").get(input.accountId)!.refresh_hash as string)
        : "";
      const sameLineage = prevHash === check.refreshHash;
      if (current?.needsRotate && !REFRESH_TOKEN_ROTATES[provider] && sameLineage) {
        return { ok: false, reason: "needs_new_login" };
      }
      const needsRotate = current?.needsRotate && sameLineage ? 1 : 0;
      const version = currentVersion + 1;
      const sealed = sealBlob(this.keyring, JSON.stringify(check.login), blobAad(input.accountId, version));
      if (current) {
        this.db.prepare(
          `UPDATE device_login_accounts SET key_id=?, blob=?, version=?, access_expires_at=?, refresh_hash=?,
             last_refresh_device=?, state='fresh', needs_rotate=?, updated_at=? WHERE id=?`,
        ).run(sealed.keyId, sealed.data, version, check.accessExpiresAtMs, check.refreshHash, input.deviceId, needsRotate, input.nowMs, input.accountId);
      } else {
        this.db.prepare(
          `INSERT INTO device_login_accounts
             (id, owner_user_id, provider, label, email, key_id, blob, version, access_expires_at, refresh_hash, last_refresh_device, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          input.accountId, input.ownerUserId, provider, input.label ?? "", (input.email ?? "").toLowerCase(),
          sealed.keyId, sealed.data, version, check.accessExpiresAtMs, check.refreshHash, input.deviceId, input.nowMs,
        );
      }
      // The due time belongs to the version just written, so both commit or neither does.
      // A login that still has to rotate (its device was revoked) stays due now: an upload of the same token must not postpone it.
      if (current && !current.enabled) this.clearPending(input.accountId);
      else this.setPending(input.accountId, needsRotate ? input.nowMs : check.accessExpiresAtMs - input.refreshLeadMs);
      return { ok: true, account: this.getAccount(input.accountId)! };
    });
  }

  setState(id: string, state: RefreshState): void {
    this.db.prepare("UPDATE device_login_accounts SET state=? WHERE id=?").run(state, id);
  }

  setNeedsRotate(id: string, value: boolean): void {
    this.db.prepare("UPDATE device_login_accounts SET needs_rotate=? WHERE id=?").run(value ? 1 : 0, id);
  }

  /** Records the provider's "quota used up" state until `untilMs` (0 clears it), and when that was observed. */
  setExhausted(id: string, untilMs: number, observedAtMs?: number): void {
    this.db.prepare("UPDATE device_login_accounts SET exhausted_until=?, quota_observed_at=COALESCE(?, quota_observed_at) WHERE id=?")
      .run(untilMs, observedAtMs ?? null, id);
  }

  setEnabled(id: string, enabled: boolean, reason = ""): void {
    this.db.prepare("UPDATE device_login_accounts SET enabled=?, disabled_reason=? WHERE id=?")
      .run(enabled ? 1 : 0, enabled ? "" : reason, id);
  }

  // ---- pending refresh records ----

  setPending(accountId: string, dueAtMs: number): void {
    this.db.prepare(
      "INSERT INTO device_login_pending (account_id, due_at) VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET due_at=excluded.due_at",
    ).run(accountId, dueAtMs);
  }

  clearPending(accountId: string): void {
    this.db.prepare("DELETE FROM device_login_pending WHERE account_id=?").run(accountId);
  }

  getPending(accountId: string): number | null {
    const r = this.db.prepare("SELECT due_at FROM device_login_pending WHERE account_id=?").get(accountId);
    return r ? (r.due_at as number) : null;
  }

  /** Every pending record, to rebuild the Redis keys. */
  listPending(): Array<{ accountId: string; dueAtMs: number }> {
    return this.db.prepare("SELECT account_id, due_at FROM device_login_pending")
      .all().map((r) => ({ accountId: r.account_id as string, dueAtMs: r.due_at as number }));
  }

  /** Pending records whose time has passed, oldest first. */
  duePending(nowMs: number): string[] {
    return this.db.prepare("SELECT account_id FROM device_login_pending WHERE due_at <= ? ORDER BY due_at")
      .all(nowMs).map((r) => r.account_id as string);
  }

  // ---- leases ----

  private toLease(r: Record<string, unknown>): LeaseRow {
    return {
      leaseId: r.lease_id as string,
      accountId: r.account_id as string,
      deviceId: r.device_id as string,
      baseVersion: r.base_version as number,
      startedMs: r.started_at as number,
      leaseUntilMs: r.lease_until as number,
      endedMs: (r.ended_at as number | null) ?? null,
      tried: JSON.parse(r.tried as string) as string[],
    };
  }

  insertLease(l: LeaseRow): void {
    this.db.prepare(
      "INSERT INTO device_login_leases (lease_id, account_id, device_id, base_version, started_at, lease_until, ended_at, tried) VALUES (?,?,?,?,?,?,NULL,?)",
    ).run(l.leaseId, l.accountId, l.deviceId, l.baseVersion, l.startedMs, l.leaseUntilMs, JSON.stringify(l.tried));
  }

  getLease(leaseId: string): LeaseRow | null {
    const r = this.db.prepare("SELECT * FROM device_login_leases WHERE lease_id=?").get(leaseId);
    return r ? this.toLease(r) : null;
  }

  setLeaseUntil(leaseId: string, untilMs: number): void {
    this.db.prepare("UPDATE device_login_leases SET lease_until=? WHERE lease_id=?").run(untilMs, leaseId);
  }

  endLease(leaseId: string, nowMs: number): void {
    this.db.prepare("UPDATE device_login_leases SET ended_at=? WHERE lease_id=? AND ended_at IS NULL").run(nowMs, leaseId);
  }

  /** Leases that were running when Core stopped. */
  openLeases(): LeaseRow[] {
    return this.db.prepare("SELECT * FROM device_login_leases WHERE ended_at IS NULL").all().map((r) => this.toLease(r));
  }

  /** Drops lease rows that ended before the cutoff. */
  pruneLeases(cutoffMs: number): void {
    this.db.prepare("DELETE FROM device_login_leases WHERE ended_at IS NOT NULL AND ended_at < ?").run(cutoffMs);
  }

  // ---- devices ----

  upsertDevice(deviceId: string, userId: string, os: string, nowMs: number): void {
    this.db.prepare(
      `INSERT INTO device_login_devices (device_id, user_id, os, last_seen_at) VALUES (?,?,?,?)
       ON CONFLICT(device_id) DO UPDATE SET user_id=excluded.user_id,
         os=CASE WHEN excluded.os='' THEN os ELSE excluded.os END, last_seen_at=excluded.last_seen_at`,
    ).run(deviceId, userId, os, nowMs);
  }

  getDevice(deviceId: string): DeviceRow | null {
    const r = this.db.prepare("SELECT * FROM device_login_devices WHERE device_id=?").get(deviceId);
    return r
      ? { deviceId: r.device_id as string, userId: r.user_id as string, os: r.os as string,
          lastSeenAt: r.last_seen_at as number, revokedAt: (r.revoked_at as number | null) ?? null }
      : null;
  }

  isRevoked(deviceId: string): boolean {
    return this.getDevice(deviceId)?.revokedAt != null;
  }

  noteHolder(deviceId: string, accountId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO device_login_holders (device_id, account_id) VALUES (?,?)").run(deviceId, accountId);
  }

  /** The live (not revoked) devices of an owner. */
  listDevicesOf(ownerUserId: string): DeviceRow[] {
    return this.db.prepare("SELECT * FROM device_login_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY device_id")
      .all(ownerUserId).map((r) => ({
        deviceId: r.device_id as string, userId: r.user_id as string, os: r.os as string,
        lastSeenAt: r.last_seen_at as number, revokedAt: null,
      }));
  }

  // ---- assignments: the account a device uses per tool ----

  private toAssignment(r: Record<string, unknown>): AssignmentRow {
    return { deviceId: r.device_id as string, tool: r.tool as DeviceLoginProvider, accountId: r.account_id as string };
  }

  getAssignments(deviceId: string): AssignmentRow[] {
    return this.db.prepare("SELECT * FROM device_login_assignments WHERE device_id = ? ORDER BY tool")
      .all(deviceId).map((r) => this.toAssignment(r));
  }

  /** Records the account a device really uses for a tool. The same account changes nothing. */
  setAssignment(deviceId: string, tool: DeviceLoginProvider, accountId: string, nowMs: number): void {
    const existing = this.db.prepare("SELECT account_id FROM device_login_assignments WHERE device_id=? AND tool=?").get(deviceId, tool);
    if (existing?.account_id === accountId) return;
    this.db.prepare(
      `INSERT INTO device_login_assignments (device_id, tool, account_id, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(device_id, tool) DO UPDATE SET account_id=excluded.account_id, updated_at=excluded.updated_at`,
    ).run(deviceId, tool, accountId, nowMs);
  }

  // ---- pending moves: a `use` sent and not confirmed yet ----

  private toMove(r: Record<string, unknown>): PendingMove {
    return {
      deviceId: r.device_id as string, tool: r.tool as DeviceLoginProvider, accountId: r.account_id as string,
      deliveryId: r.delivery_id as string, manual: r.manual === 1,
    };
  }

  getPendingMoves(deviceId: string): PendingMove[] {
    return this.db.prepare("SELECT * FROM device_login_moves WHERE device_id=? ORDER BY tool").all(deviceId).map((r) => this.toMove(r));
  }

  getPendingMove(deviceId: string, tool: DeviceLoginProvider): PendingMove | null {
    const r = this.db.prepare("SELECT * FROM device_login_moves WHERE device_id=? AND tool=?").get(deviceId, tool);
    return r ? this.toMove(r) : null;
  }

  /**
   * Opens a move. The same account with the same kind (automatic or manual) keeps its delivery id, so a
   * repeated request does not invalidate the delivery the device may already be acking. A different
   * account, or the owner asking by hand for what an automatic move targets, is a new delivery.
   */
  setPendingMove(deviceId: string, tool: DeviceLoginProvider, accountId: string, manual: boolean, nowMs: number): PendingMove {
    const existing = this.getPendingMove(deviceId, tool);
    const deliveryId = existing && existing.accountId === accountId && existing.manual === manual ? existing.deliveryId : randomUUID();
    this.db.prepare(
      `INSERT INTO device_login_moves (device_id, tool, account_id, delivery_id, manual, created_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(device_id, tool) DO UPDATE SET account_id=excluded.account_id, delivery_id=excluded.delivery_id,
         manual=excluded.manual, created_at=CASE WHEN device_login_moves.delivery_id = excluded.delivery_id THEN device_login_moves.created_at ELSE excluded.created_at END`,
    ).run(deviceId, tool, accountId, deliveryId, manual ? 1 : 0, nowMs);
    return { deviceId, tool, accountId, deliveryId, manual };
  }

  clearPendingMove(deviceId: string, tool: DeviceLoginProvider): void {
    this.db.prepare("DELETE FROM device_login_moves WHERE device_id=? AND tool=?").run(deviceId, tool);
  }

  /**
   * The device confirmed a delivery. Only the pending move with exactly this delivery id counts: an
   * older delivery of the same account (X to Y to X) or an ack with no id changes nothing. On a match the
   * account becomes the one the device uses and the move is closed, in one transaction.
   */
  confirmMove(deviceId: string, deliveryId: string, nowMs = Date.now()): PendingMove | null {
    return this.tx(() => {
      const r = this.db.prepare("SELECT * FROM device_login_moves WHERE device_id=? AND delivery_id=?").get(deviceId, deliveryId);
      if (!r) return null;
      const move = this.toMove(r);
      this.setAssignment(deviceId, move.tool, move.accountId, nowMs);
      this.clearPendingMove(deviceId, move.tool);
      return move;
    });
  }

  /** What the live devices of an owner use, so "an account another device already uses" can be found. */
  listOwnerAssignments(ownerUserId: string): AssignmentRow[] {
    return this.db.prepare(
      `SELECT a.* FROM device_login_assignments a JOIN device_login_devices d ON d.device_id = a.device_id
       WHERE d.user_id = ? AND d.revoked_at IS NULL ORDER BY a.device_id, a.tool`,
    ).all(ownerUserId).map((r) => this.toAssignment(r));
  }

  isHolder(deviceId: string, accountId: string): boolean {
    return !!this.db.prepare("SELECT 1 AS x FROM device_login_holders WHERE device_id=? AND account_id=?").get(deviceId, accountId);
  }

  /**
   * Revokes a device in one transaction: the device is marked revoked, and every account it held
   * either needs a rotation (Claude and Codex: the next refresh rotates the tokens, due now) or,
   * when the provider does not rotate its refresh token (Google), needs a new login.
   */
  revokeDevice(deviceId: string, nowMs: number): { rotating: string[]; needsLogin: string[] } {
    return this.tx(() => {
      this.db.prepare(
        `INSERT INTO device_login_devices (device_id, user_id, last_seen_at, revoked_at) VALUES (?, '', ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET revoked_at=excluded.revoked_at`,
      ).run(deviceId, nowMs, nowMs);
      const held = this.db.prepare("SELECT account_id FROM device_login_holders WHERE device_id=?")
        .all(deviceId).map((r) => r.account_id as string);
      const rotating: string[] = [];
      const needsLogin: string[] = [];
      for (const id of held) {
        const account = this.getAccount(id);
        if (!account) continue;
        this.setNeedsRotate(id, true);
        if (REFRESH_TOKEN_ROTATES[account.provider]) {
          this.setPending(id, nowMs);
          rotating.push(id);
        } else {
          this.setState(id, "needs_login");
          this.clearPending(id);
          needsLogin.push(id);
        }
      }
      return { rotating, needsLogin };
    });
  }

  // ---- device keys (issued by the device-key flow, kept in the Core key table) ----

  private toKeyRecord(r: Record<string, unknown>): DeviceKeyRecord {
    let kind: unknown;
    try { kind = (JSON.parse((r.metadata_json as string) || "{}") as { kind?: unknown }).kind; } catch { kind = undefined; }
    return {
      keyId: r.key_id as string, userId: r.user_id as string, name: (r.name as string | null) ?? "",
      status: r.status as string, isDevice: kind === "device",
    };
  }

  /** The active, unexpired Core key with this value, or null. */
  resolveDeviceKey(keyValue: string, nowMs: number): DeviceKeyRecord | null {
    let r: Record<string, unknown> | undefined;
    try {
      r = this.db.prepare(
        "SELECT key_id, user_id, name, status, metadata_json, expires_at FROM meta_user_keys WHERE key_value = ? AND status = 'active'",
      ).get(keyValue);
    } catch (err) {
      // Only a file without the metadata schema reads as "no key"; any other query error (a busy file) is thrown,
      // so a caller never takes a transient failure for a dead or ordinary key.
      if (/no such table: meta_user_keys/i.test((err as Error).message)) return null;
      throw err;
    }
    if (!r) return null;
    const exp = r.expires_at as string | null;
    if (exp && Date.parse(exp) <= nowMs) return null;
    return this.toKeyRecord(r);
  }

  /** A Core key by id, whatever its status, or null when there is no such row. A query error is thrown, never read as "no row". */
  getKeyRecord(keyId: string): DeviceKeyRecord | null {
    const r = this.db.prepare("SELECT key_id, user_id, name, status, metadata_json FROM meta_user_keys WHERE key_id = ?").get(keyId);
    return r ? this.toKeyRecord(r) : null;
  }
}
