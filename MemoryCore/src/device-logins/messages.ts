/**
 * Device channel messages, defined once. Every frame is one JSON object with a `type`.
 * The blob is the tool's own login object; it is only ever sealed or sent, never logged.
 */

import { z } from "zod";
import type { CaptureResult } from "../device-capture/service.js";

const accountId = z.string().min(1).max(256);
const version = z.number().int().min(0);
const blob = z.record(z.string(), z.unknown());
const tool = z.enum(["claude", "codex", "agy"]);
export const REFUSAL_REASONS = ["unauthorized", "org-refused", "other"] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];
/** Why `assign-none` found no account: the device was refused all it could use, all are out of quota, or none is usable. */
export type NoneReason = "refused" | "exhausted" | "none_usable";
/** Live CLI processes per Client Type that sent a provider request. */
const sessionCounts = z.partialRecord(tool, z.number().int().min(0).max(100_000));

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
    /** The Client Types installed on the device. Missing: nothing is pushed to it. */
    tools: z.array(tool).max(3).optional(),
    /** Live CLI processes per Client Type. The same counts ride on every heartbeat. */
    sessions: sessionCounts.optional(),
  }),
  /** Sent at once when a session count goes from none to some or back to none. */
  z.object({ type: z.literal("sessions"), counts: sessionCounts }),
  /** The pushed access token is expired and a request is held. Core answers `refresh-now` or `login`. */
  z.object({ type: z.literal("need-refresh"), account: accountId, tool }),
  /**
   * The provider answered 401 to a request sent with this account's login. Core checks the account itself and
   * acts on the provider's answer; the frame changes nothing on its own and carries no token.
   * `reason` says what the provider answered: `unauthorized` (401), `org-refused` (403, organisation not allowed),
   * `other`. With a reason Core also moves this device alone off the account and keeps the account away from it
   * for a while (a refusal that only `unauthorized` reports made also ends when the account has a new token); without
   * one (older clients) only Core's own check runs.
   */
  z.object({ type: z.literal("token-rejected"), account: accountId, tool, reason: z.enum(REFUSAL_REASONS).optional() }),
  z.object({ type: z.literal("sync"), versions: z.record(accountId, version) }),
  /** Removed: the CLIs cannot refresh any more. Core answers it with `error` `upload_removed`. */
  z.object({
    type: z.literal("upload"),
    account: accountId.optional(),
    base_version: version.optional(),
    blob: blob.optional(),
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
  /** `blob` never holds a refresh token (the field is absent or an empty string). */
  | { type: "login"; account: string; version: number; blob: Record<string, unknown> }
  /**
   * Only the device Core picked gets this, for one refresh, in memory. `refresh_token` is never logged and never
   * written to disk by the device. `oauth_client` is sent for an agy account only: the app Google's token call needs.
   */
  | { type: "refresh-now"; account: string; version: number; lease_id: string; refresh_token: string; oauth_client?: { client_id: string; client_secret: string } }
  /** The login was stored at this version. The device may drop its journal entry. */
  | { type: "ack"; account: string; version: number }
  | { type: "rejected"; account: string; reason: string; current_version?: number }
  /** The account cannot be handed out; the plugin asks for a new login. */
  | { type: "account-state"; account: string; state: "needs_login" }
  /** Apply this account for the tool. The device answers with `ack` (tool, account, version). */
  | { type: "use"; tool: "claude" | "codex" | "agy"; account: string; email: string; version: number; delivery_id?: string; request_id?: string }
  /** No account has quota; nothing moved. `earliest_reset_at` is null when the owner has no usable account at all. */
  | { type: "assign-none"; tool: "claude" | "codex" | "agy"; earliest_reset_at: number | null; reason?: NoneReason; request_id?: string }
  /** `reason` is `no_permission` when the caller is neither a system admin nor an admin of the account's pool Team, and `account_user_limit` when the account reached its User limit and the caller is not a service member. */
  | { type: "move-rejected"; tool: "claude" | "codex" | "agy"; reason: string; request_id?: string }
  | { type: "current-result"; accounts: Partial<Record<"claude" | "codex" | "agy", { account: string; email: string; version: number }>>; request_id?: string }
  /** The account this device uses is exhausted: ask `assign`. */
  | { type: "reassign"; tool: "claude" | "codex" | "agy"; account: string; reset_at: number }
  /** The one reply to a binary capture message (see `device-capture/service.ts`). */
  | CaptureResult
  /** A skill copy of this device changed. It carries no data: the plugin reads its copies over HTTP. */
  | { type: "skill-copies" }
  | { type: "error"; reason: string };
