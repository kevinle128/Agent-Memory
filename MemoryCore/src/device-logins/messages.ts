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
  z.object({ type: z.literal("ack"), account: accountId.optional(), version }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/** Core to device. */
export type ServerMessage =
  | { type: "login"; account: string; version: number; blob: Record<string, unknown> }
  | { type: "refresh-now"; account: string; version: number; lease_id: string }
  /** The login was stored at this version. The device may drop its journal entry. */
  | { type: "ack"; account: string; version: number }
  | { type: "rejected"; account: string; reason: string; current_version?: number }
  /** The account cannot be handed out; the plugin asks for a new login. */
  | { type: "account-state"; account: string; state: "needs_login" }
  | { type: "use"; tool: "claude" | "codex" | "agy"; account: string; version: number }
  | { type: "error"; reason: string };
