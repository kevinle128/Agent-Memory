/**
 * Device channel messages, defined once. Every frame is one JSON object with a `type`.
 * The blob is the tool's own login object; it is only ever sealed or sent, never logged.
 */

import { z } from "zod";

const accountId = z.string().min(1).max(256);
const version = z.number().int().min(0);
const blob = z.record(z.string(), z.unknown());
const tool = z.enum(["claude", "codex", "agy"]);

/** Device to Core. */
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("heartbeat"),
    os: z.string().max(64).optional(),
    /** Account in use per tool on this device. */
    accounts: z.partialRecord(tool, accountId).optional(),
    /** The device clock when it sent this (ms). Core measures the clock offset from it to compare quota reports. */
    device_now: z.number().int().positive().optional(),
    /** Per tool, the delivery id of the last `use` the device applied. Only this closes a pending move through a heartbeat. */
    applied_deliveries: z.partialRecord(tool, z.string().min(1).max(64)).optional(),
  }),
  z.object({ type: z.literal("sync"), versions: z.record(accountId, version) }),
  z.object({
    type: z.literal("upload"),
    account: accountId,
    base_version: version,
    blob,
    /** Needed only for the first login of a new account (base_version 0). */
    provider: tool.optional(),
    email: z.string().max(320).optional(),
    label: z.string().max(128).optional(),
  }),
  z.object({
    type: z.literal("refresh-done"),
    lease_id: z.string().min(1),
    base_version: version,
    blob,
  }),
  z.object({
    type: z.literal("refresh-failed"),
    lease_id: z.string().min(1),
    /** invalid_grant: the provider refused the refresh token. */
    reason: z.enum(["invalid_grant", "error"]),
  }),
  z.object({ type: z.literal("refreshing"), lease_id: z.string().min(1) }),
  /**
   * Acks a `login` push (account, version) or a `use` message (also tool and the delivery id of that
   * `use`). Only an ack with the delivery id of the pending move confirms it.
   */
  z.object({ type: z.literal("ack"), account: accountId.optional(), version, tool: tool.optional(), delivery_id: z.string().min(1).max(64).optional() }),
  /** The account per tool this device uses. */
  z.object({ type: z.literal("current"), request_id: z.string().max(64).optional() }),
  /** Ask which account to use for a tool. The answer is `use` or `assign-none`. */
  z.object({ type: z.literal("assign"), tool, request_id: z.string().max(64).optional() }),
  /** The owner's manual switch (`/sub <email>`). The answer is `use` or `move-rejected`. */
  z.object({ type: z.literal("move"), tool, email: z.string().min(3).max(320), request_id: z.string().max(64).optional() }),
  /**
   * What the provider said about the account's quota. `exhausted` needs `reset_at` (ms since epoch);
   * `ok` before the reset time clears the state: the provider's real reply wins over any percentage.
   * `observed_at` is the device time of that reply (ms): a report older than the newest one is ignored.
   */
  z.object({
    type: z.literal("quota"),
    account: accountId,
    tool,
    state: z.enum(["exhausted", "ok"]),
    reset_at: z.number().int().positive().optional(),
    observed_at: z.number().int().positive(),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/** Core to device. */
export type ServerMessage =
  | { type: "login"; account: string; version: number; blob: Record<string, unknown> }
  /** `oauth_client` is sent for an agy account only: the app Google's token call needs. The device uses it once and drops it. */
  | { type: "refresh-now"; account: string; version: number; lease_id: string; oauth_client?: { client_id: string; client_secret: string } }
  /** The login was stored at this version. The device may drop its journal entry. */
  | { type: "ack"; account: string; version: number }
  | { type: "rejected"; account: string; reason: string; current_version?: number }
  /** The account cannot be handed out; the plugin asks for a new login. */
  | { type: "account-state"; account: string; state: "needs_login" }
  /** Apply this account for the tool. The device answers with `ack` (tool, account, version). */
  | { type: "use"; tool: "claude" | "codex" | "agy"; account: string; email: string; version: number; delivery_id?: string; request_id?: string }
  /** No account has quota; nothing moved. `earliest_reset_at` is null when the owner has no usable account at all. */
  | { type: "assign-none"; tool: "claude" | "codex" | "agy"; earliest_reset_at: number | null; request_id?: string }
  | { type: "move-rejected"; tool: "claude" | "codex" | "agy"; reason: string; request_id?: string }
  | { type: "current-result"; accounts: Partial<Record<"claude" | "codex" | "agy", { account: string; email: string; version: number }>>; request_id?: string }
  /** The account this device uses is exhausted: ask `assign`. */
  | { type: "reassign"; tool: "claude" | "codex" | "agy"; account: string; reset_at: number }
  | { type: "error"; reason: string };
