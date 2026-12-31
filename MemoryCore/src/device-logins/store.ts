/**
 * State of the device logins on the Core metadata SQLite file: devices, the account each device is
 * bound to, moves not confirmed yet, refresh leases and due times. It opens its own connection, so
 * the shared metadata adapter stays unchanged. The logins themselves are the Team pool accounts
 * (see pool-accounts.ts); this store holds none.
 */

import { CLOSED_DB } from "../utils/closed-db.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import type { DeviceLoginProvider } from "./login-blob.js";
import { PoolAccounts, type LoginAccount, type RefreshState } from "./pool-accounts.js";

export type { LoginAccount, RefreshState };

/** The account a device really uses for a tool: what it reported, or what it confirmed after a `use`. */
export interface AssignmentRow {
  deviceId: string;
  tool: DeviceLoginProvider;
  accountId: string;
  /** An admin chose this account (Account Switch). Automatic choices leave it alone until the account runs out. */
  manual: boolean;
}

/** A move that was sent to a device and is not confirmed yet. Each delivery has its own id; only that id confirms it. */
export interface PendingMove {
  deviceId: string;
  tool: DeviceLoginProvider;
  accountId: string;
  deliveryId: string;
  /** An admin asked for it (`move`): the replay keeps the manual rule, and a failed replay is reported as a failed move. */
  manual: boolean;
}

export interface DeviceRow {
  deviceId: string;
  userId: string;
  installId: string;
  /** The Device Key of the newest connect. It only authenticates; it is not the identity. */
  keyId: string;
  os: string;
  name: string;
  /** The Client Types installed on the device, from its last heartbeat. */
  tools: DeviceLoginProvider[];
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

/**
 * The refusal row `r` is about a token that the account no longer has. `v` is the account's row of the login
 * versions. False for a row with no login version, and while the account has no version row.
 */
const TOKEN_REPLACED = "COALESCE(r.login_version < v.token_version, 0)";

export class DeviceLoginStore {
  private db!: DatabaseSync;
  /** The pool accounts the logins come from. Set by `init`. */
  pool!: PoolAccounts;

  constructor(private readonly dbPath: string) {}

  init(): void {
    const { DatabaseSync: Db } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
    if (this.dbPath !== ":memory:") mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Db(this.dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrateToInstallIdentity();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_login_pending (
        account_id TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_login_devices (
        device_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        install_id TEXT NOT NULL,
        key_id TEXT NOT NULL DEFAULT '',
        os TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL DEFAULT '',
        tools TEXT NOT NULL DEFAULT '[]',
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_key_id TEXT NOT NULL DEFAULT ''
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
        manual INTEGER NOT NULL DEFAULT 0,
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
      CREATE TABLE IF NOT EXISTS device_login_refusals (
        device_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        account_id TEXT NOT NULL,
        until_at INTEGER NOT NULL,
        login_version INTEGER,
        PRIMARY KEY (device_id, tool, account_id)
      );
    `);
    // A table made before manual choices were kept has no `manual` column; every row there was an automatic choice.
    const assignmentColumns = this.db.prepare("PRAGMA table_info(device_login_assignments)").all().map((c) => String(c.name));
    if (!assignmentColumns.includes("manual")) this.db.exec("ALTER TABLE device_login_assignments ADD COLUMN manual INTEGER NOT NULL DEFAULT 0");
    // An older table has no `login_version`. Its rows stay NULL: why they were made is unknown, so only time or an admin ends them.
    const refusalColumns = this.db.prepare("PRAGMA table_info(device_login_refusals)").all().map((c) => String(c.name));
    if (!refusalColumns.includes("login_version")) this.db.exec("ALTER TABLE device_login_refusals ADD COLUMN login_version INTEGER");
    this.pool = new PoolAccounts(this.db);
    this.pool.init();
  }

  /**
   * The logins are the Team pool accounts now, and a device is identified by its install id instead of
   * the id of its Device Key. The separate login store is dropped, and so are the rows keyed by a key id
   * (devices, bindings, moves, leases): a device creates them again at its next connect.
   */
  private migrateToInstallIdentity(): void {
    const hadLoginStore = this.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'device_login_accounts'").get();
    this.db.exec("DROP TABLE IF EXISTS device_login_accounts; DROP TABLE IF EXISTS device_login_holders;");
    // The due times of the old logins name accounts that are not in the pool; they would be walked at every pass for ever.
    if (hadLoginStore) this.db.exec("DROP TABLE IF EXISTS device_login_pending;");
    const cols = this.db.prepare("PRAGMA table_info(device_login_devices)").all().map((r) => r.name as string);
    if (cols.length > 0 && !cols.includes("install_id")) {
      this.db.exec(`
        DROP TABLE device_login_devices;
        DROP TABLE IF EXISTS device_login_assignments;
        DROP TABLE IF EXISTS device_login_moves;
        DROP TABLE IF EXISTS device_login_leases;
      `);
    }
  }

  close(): void {
    this.db?.close();
    this.db = CLOSED_DB;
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

  // ---- accounts: the Team pool ----

  getAccount(id: string): LoginAccount | null {
    return this.pool.getAccount(id);
  }

  listAccounts(): LoginAccount[] {
    return this.pool.listAccounts();
  }

  /** The accounts of the pool that serves this Member. */
  listAccountsOf(userId: string): LoginAccount[] {
    return this.pool.listAccountsOf(userId);
  }

  /** The login of the current version, without a refresh token. */
  readLogin(id: string, nowMs = Date.now()): { account: LoginAccount; blob: Record<string, unknown> } | null {
    return this.pool.readLogin(id, nowMs);
  }

  setState(id: string, state: RefreshState): void {
    this.pool.setRoundState(id, state);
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

  private toDevice(r: Record<string, unknown>): DeviceRow {
    let tools: DeviceLoginProvider[] = [];
    try {
      const parsed: unknown = JSON.parse((r.tools as string) || "[]");
      if (Array.isArray(parsed)) tools = parsed.filter((t): t is DeviceLoginProvider => t === "claude" || t === "codex" || t === "agy");
    } catch { /* an unreadable list reads as none */ }
    return {
      deviceId: r.device_id as string, userId: r.user_id as string, installId: r.install_id as string, keyId: r.key_id as string,
      os: r.os as string, name: r.name as string, tools, lastSeenAt: r.last_seen_at as number, revokedAt: (r.revoked_at as number | null) ?? null,
    };
  }

  /**
   * Notes a device at connect or HTTP call. A device that was revoked and now connects with another
   * Device Key logged in again, so the revoke ends; the same key stays revoked (see `isRevoked`).
   */
  upsertDevice(d: { deviceId: string; userId: string; installId: string; keyId: string; os?: string; name?: string }, nowMs: number): void {
    this.db.prepare(
      `INSERT INTO device_login_devices (device_id, user_id, install_id, key_id, os, name, last_seen_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(device_id) DO UPDATE SET user_id=excluded.user_id, install_id=excluded.install_id,
         revoked_at=CASE WHEN device_login_devices.revoked_at IS NOT NULL AND device_login_devices.revoked_key_id != excluded.key_id THEN NULL ELSE device_login_devices.revoked_at END,
         key_id=excluded.key_id,
         os=CASE WHEN excluded.os='' THEN device_login_devices.os ELSE excluded.os END,
         name=CASE WHEN excluded.name='' THEN device_login_devices.name ELSE excluded.name END,
         last_seen_at=excluded.last_seen_at`,
    ).run(d.deviceId, d.userId, d.installId, d.keyId, d.os ?? "", d.name ?? "", nowMs);
  }

  getDevice(deviceId: string): DeviceRow | null {
    const r = this.db.prepare("SELECT * FROM device_login_devices WHERE device_id=?").get(deviceId);
    return r ? this.toDevice(r) : null;
  }

  /** True while the device is revoked and `keyId` is the key that was revoked. A new key (a new login) is not blocked. */
  isRevoked(deviceId: string, keyId: string): boolean {
    const r = this.db.prepare("SELECT revoked_at, revoked_key_id FROM device_login_devices WHERE device_id=?").get(deviceId);
    return !!r && r.revoked_at != null && r.revoked_key_id === keyId;
  }

  setDeviceTools(deviceId: string, tools: DeviceLoginProvider[]): void {
    this.db.prepare("UPDATE device_login_devices SET tools=? WHERE device_id=?").run(JSON.stringify([...new Set(tools)].sort()), deviceId);
  }

  /** The live (not revoked) devices of an owner. */
  listDevicesOf(ownerUserId: string): DeviceRow[] {
    return this.db.prepare("SELECT * FROM device_login_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY device_id")
      .all(ownerUserId).map((r) => this.toDevice(r));
  }

  // ---- assignments: the account a device uses per tool (the Device Binding) ----

  private toAssignment(r: Record<string, unknown>): AssignmentRow {
    return { deviceId: r.device_id as string, tool: r.tool as DeviceLoginProvider, accountId: r.account_id as string, manual: r.manual === 1 };
  }

  getAssignments(deviceId: string): AssignmentRow[] {
    return this.db.prepare("SELECT * FROM device_login_assignments WHERE device_id = ? ORDER BY tool")
      .all(deviceId).map((r) => this.toAssignment(r));
  }

  /** The devices bound to an account (any tool) with the tool of each binding. */
  assignmentsOfAccount(accountId: string): AssignmentRow[] {
    return this.db.prepare(
      `SELECT a.* FROM device_login_assignments a JOIN device_login_devices d ON d.device_id = a.device_id
       WHERE a.account_id = ? AND d.revoked_at IS NULL ORDER BY a.device_id, a.tool`,
    ).all(accountId).map((r) => this.toAssignment(r));
  }

  /**
   * Records the account a device really uses for a tool. The same account changes nothing, except that a manual
   * choice marks it. A different account replaces the row and clears the manual mark unless `manual` is set.
   */
  setAssignment(deviceId: string, tool: DeviceLoginProvider, accountId: string, nowMs: number, manual = false): void {
    const existing = this.db.prepare("SELECT account_id, manual FROM device_login_assignments WHERE device_id=? AND tool=?").get(deviceId, tool);
    if (existing?.account_id === accountId) {
      if (manual && existing.manual !== 1) this.db.prepare("UPDATE device_login_assignments SET manual=1 WHERE device_id=? AND tool=?").run(deviceId, tool);
      return;
    }
    this.db.prepare(
      `INSERT INTO device_login_assignments (device_id, tool, account_id, updated_at, manual) VALUES (?,?,?,?,?)
       ON CONFLICT(device_id, tool) DO UPDATE SET account_id=excluded.account_id, updated_at=excluded.updated_at, manual=excluded.manual`,
    ).run(deviceId, tool, accountId, nowMs, manual ? 1 : 0);
  }

  /** Forgets the account a device uses for a tool (a binding the pool no longer serves to its user). */
  clearAssignment(deviceId: string, tool: DeviceLoginProvider): void {
    this.db.prepare("DELETE FROM device_login_assignments WHERE device_id=? AND tool=?").run(deviceId, tool);
  }

  // ---- refusals: an account the provider refused for one device ----
  // `login_version` is the login that got a 401: such a refusal also ends when the account has a newer token.
  // It is NULL when the refusal does not depend on a token. That is the stronger refusal: a later 401 report keeps it.

  /** Keeps the account away from this device (every automatic choice) until `untilMs`. Other devices are not touched. */
  addRefusal(deviceId: string, tool: DeviceLoginProvider, accountId: string, untilMs: number, nowMs: number, loginVersion: number | null = null): void {
    // An ended 401 refusal stays for the sweep, which gives the device an account back.
    this.db.prepare("DELETE FROM device_login_refusals WHERE until_at <= ? AND login_version IS NULL").run(nowMs);
    this.db.prepare(
      `INSERT INTO device_login_refusals (device_id, tool, account_id, until_at, login_version) VALUES (?,?,?,?,?)
       ON CONFLICT(device_id, tool, account_id) DO UPDATE SET until_at=excluded.until_at,
         login_version=CASE WHEN device_login_refusals.login_version IS NULL THEN NULL ELSE excluded.login_version END`,
    ).run(deviceId, tool, accountId, untilMs, loginVersion);
  }

  /**
   * The accounts this device may not be given for the tool now. The token version of an account moves when Core
   * reads the account, so a caller reads the accounts first.
   */
  refusedAccounts(deviceId: string, tool: DeviceLoginProvider, nowMs: number): Set<string> {
    return new Set(
      this.db.prepare(
        `SELECT r.account_id AS account_id FROM device_login_refusals r LEFT JOIN device_login_versions v ON v.account_id = r.account_id
         WHERE r.device_id=? AND r.tool=? AND r.until_at > ? AND NOT ${TOKEN_REPLACED}`,
      ).all(deviceId, tool, nowMs).map((r) => r.account_id as string),
    );
  }

  /** The 401 refusals that are over: the account has a newer token, or the end time has passed. */
  endedTokenRefusals(nowMs: number): Array<{ deviceId: string; tool: DeviceLoginProvider; accountId: string }> {
    return this.db.prepare(
      `SELECT r.device_id AS device_id, r.tool AS tool, r.account_id AS account_id
       FROM device_login_refusals r LEFT JOIN device_login_versions v ON v.account_id = r.account_id
       WHERE r.login_version IS NOT NULL AND (r.until_at <= ? OR ${TOKEN_REPLACED})
       ORDER BY r.device_id, r.tool, r.account_id`,
    ).all(nowMs).map((r) => ({ deviceId: r.device_id as string, tool: r.tool as DeviceLoginProvider, accountId: r.account_id as string }));
  }

  /** Drops the ended refusals and those of accounts that are not in `accountIds` any more. */
  pruneRefusals(accountIds: string[], nowMs: number): void {
    this.db.prepare("DELETE FROM device_login_refusals WHERE until_at <= ?").run(nowMs);
    const alive = new Set(accountIds);
    const stored = this.db.prepare("SELECT DISTINCT account_id FROM device_login_refusals").all().map((r) => r.account_id as string);
    for (const id of stored) if (!alive.has(id)) this.clearRefusals(id);
  }

  /** Ends the refusals of an account for every device, or for one device and tool. */
  clearRefusals(accountId: string, only?: { deviceId: string; tool: DeviceLoginProvider }): void {
    if (only) this.db.prepare("DELETE FROM device_login_refusals WHERE account_id=? AND device_id=? AND tool=?").run(accountId, only.deviceId, only.tool);
    else this.db.prepare("DELETE FROM device_login_refusals WHERE account_id=?").run(accountId);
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

  /** The moves that target an account and are not confirmed: those devices will hold its login next. */
  pendingMovesOfAccount(accountId: string): PendingMove[] {
    return this.db.prepare("SELECT * FROM device_login_moves WHERE account_id=? ORDER BY device_id, tool").all(accountId).map((r) => this.toMove(r));
  }

  /**
   * Opens a move. The same account with the same kind (automatic or manual) keeps its delivery id, so a
   * repeated request does not invalidate the delivery the device may already be acking. A different
   * account, or an admin asking by hand for what an automatic move targets, is a new delivery.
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
      this.setAssignment(deviceId, move.tool, move.accountId, nowMs, move.manual);
      this.clearPendingMove(deviceId, move.tool);
      return move;
    });
  }

  /** What the live devices of an owner use. */
  listOwnerAssignments(ownerUserId: string): AssignmentRow[] {
    return this.db.prepare(
      `SELECT a.* FROM device_login_assignments a JOIN device_login_devices d ON d.device_id = a.device_id
       WHERE d.user_id = ? AND d.revoked_at IS NULL ORDER BY a.device_id, a.tool`,
    ).all(ownerUserId).map((r) => this.toAssignment(r));
  }

  /** How many live devices of the whole instance are bound to each account. */
  bindingCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const r of this.db.prepare(
      `SELECT a.account_id AS account_id, COUNT(*) AS n FROM device_login_assignments a JOIN device_login_devices d ON d.device_id = a.device_id
       WHERE d.revoked_at IS NULL GROUP BY a.account_id`,
    ).all()) counts.set(r.account_id as string, r.n as number);
    return counts;
  }

  /**
   * Revokes a device. Its refresh lease is the caller's to hand over. No refresh token ever stays on a
   * device, so there is nothing to rotate: the logins it held are access tokens that end by themselves.
   */
  revokeDevice(deviceId: string, nowMs: number): void {
    this.db.prepare("UPDATE device_login_devices SET revoked_at=?, revoked_key_id=key_id WHERE device_id=?").run(nowMs, deviceId);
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
