/**
 * In-memory registry of the devices connected to this Core: device id -> socket handle,
 * last heartbeat and the account in use per tool. Presence is a hint; commands go only
 * to a device that has a socket here.
 */

import type { ServerMessage } from "./messages.js";

export type ToolName = "claude" | "codex" | "agy";

export interface DeviceConnection {
  deviceId: string;
  userId: string;
  /** Sends one frame. Must not throw on a closed socket. */
  send(message: ServerMessage): void;
  close(code: number, reason: string): void;
  /** Sends a WebSocket ping; a dead peer then fails to answer and is cut by the heartbeat timeout. */
  ping(): void;
}

interface Entry {
  conn: DeviceConnection;
  os: string;
  lastSeenMs: number;
  /** Core time minus device time (ms), smoothed over the heartbeats; null until the device sent its clock. */
  clockOffsetMs: number | null;
  accounts: Partial<Record<ToolName, string>>;
}

export class DeviceRegistry {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly heartbeatTimeoutMs: number) {}

  /** A new socket of the same device replaces the old one. Returns the replaced socket, which the caller closes. */
  add(conn: DeviceConnection, nowMs: number): DeviceConnection | null {
    const old = this.entries.get(conn.deviceId);
    this.entries.set(conn.deviceId, {
      conn, os: old?.os ?? "", lastSeenMs: nowMs, clockOffsetMs: old?.clockOffsetMs ?? null, accounts: old?.accounts ?? {},
    });
    return old && old.conn !== conn ? old.conn : null;
  }

  /** Removes the entry only if it still belongs to this socket. */
  remove(conn: DeviceConnection): boolean {
    const e = this.entries.get(conn.deviceId);
    if (!e || e.conn !== conn) return false;
    this.entries.delete(conn.deviceId);
    return true;
  }

  heartbeat(deviceId: string, nowMs: number, update?: { os?: string; accounts?: Partial<Record<ToolName, string>> }): void {
    const e = this.entries.get(deviceId);
    if (!e) return;
    e.lastSeenMs = nowMs;
    if (update?.os) e.os = update.os;
    if (update?.accounts) e.accounts = { ...update.accounts };
  }

  /**
   * Measures a device's clock from a heartbeat: the offset is Core's receive time minus the device's own
   * reading, smoothed so one slow packet does not move it much. A reading is only as good as the network
   * delay, which is small against the 2 s window quota reports are compared with.
   */
  noteClock(deviceId: string, deviceNowMs: number, coreNowMs: number): void {
    const e = this.entries.get(deviceId);
    if (!e) return;
    const sample = coreNowMs - deviceNowMs;
    e.clockOffsetMs = e.clockOffsetMs === null ? sample : e.clockOffsetMs + 0.2 * (sample - e.clockOffsetMs);
  }

  /** Add this to a time read on the device's clock to get Core time. Zero for a device that never sent its clock. */
  clockOffset(deviceId: string): number {
    return this.entries.get(deviceId)?.clockOffsetMs ?? 0;
  }

  get(deviceId: string): Entry | undefined {
    return this.entries.get(deviceId);
  }

  isOnline(deviceId: string, nowMs: number): boolean {
    const e = this.entries.get(deviceId);
    return !!e && nowMs - e.lastSeenMs <= this.heartbeatTimeoutMs;
  }

  /** Online devices, most recent heartbeat first. */
  online(nowMs: number): Array<{ deviceId: string; userId: string; lastSeenMs: number; accounts: Partial<Record<ToolName, string>> }> {
    return [...this.entries.entries()]
      .filter(([, e]) => nowMs - e.lastSeenMs <= this.heartbeatTimeoutMs)
      .map(([deviceId, e]) => ({ deviceId, userId: e.conn.userId, lastSeenMs: e.lastSeenMs, accounts: e.accounts }))
      .sort((a, b) => b.lastSeenMs - a.lastSeenMs);
  }

  /** Ids of the owner's online devices that use the account for some tool. */
  usersOf(accountId: string, ownerUserId: string, nowMs: number): string[] {
    return this.online(nowMs)
      .filter((d) => d.userId === ownerUserId && Object.values(d.accounts).includes(accountId))
      .map((d) => d.deviceId);
  }

  /** Devices whose last heartbeat is too old: the channel is dead even if the socket is open. */
  stale(nowMs: number): string[] {
    return [...this.entries.entries()].filter(([, e]) => nowMs - e.lastSeenMs > this.heartbeatTimeoutMs).map(([id]) => id);
  }

  send(deviceId: string, message: ServerMessage): boolean {
    const e = this.entries.get(deviceId);
    if (!e) return false;
    e.conn.send(message);
    return true;
  }

  pingAll(): void {
    for (const e of this.entries.values()) e.conn.ping();
  }

  closeAll(code: number, reason: string): void {
    for (const e of this.entries.values()) e.conn.close(code, reason);
    this.entries.clear();
  }
}
