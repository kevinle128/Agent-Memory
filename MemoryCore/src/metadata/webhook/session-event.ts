/**
 * The body and the signature of the session webhook sent to Plane.
 *
 * The body is the `session.upserted` event: the newest state of one session. `session.updated_at`
 * lets the receiver drop an event older than the row it already holds.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { TaskEntity, TaskSessionEntity, UserEntity } from "../types.js";

/** Name of the header that carries the signature. */
export const SIGNATURE_HEADER = "X-AM-Signature";

/** The `auth_provider` that the VTC sign-in writes on the users it creates. */
const VTC_AUTH_PROVIDER = "vtc-sso";

export interface SessionUpsertedPayload {
  event: "session.upserted";
  event_id: string;
  team_id: string;
  session: {
    session_id: string;
    task_id: string;
    task_key: string | null;
    user: { email: string | null; name: string; username: string; vtc_user_id?: string };
    harness: string | null;
    repo: string | null;
    state: TaskSessionEntity["state"];
    started_at: string;
    ended_at: string | null;
    turns: number;
    updated_at: string;
    /** Every session today is a Paseo user session that implements the task. */
    purpose: "implement";
  };
}

export function buildSessionUpsertedPayload(args: {
  eventId: string;
  session: TaskSessionEntity;
  task: Pick<TaskEntity, "source_key">;
  user: Pick<UserEntity, "email" | "display_name" | "username" | "auth_provider" | "external_id">;
}): SessionUpsertedPayload {
  const { eventId, session, task, user } = args;
  return {
    event: "session.upserted",
    event_id: eventId,
    team_id: session.team_id,
    session: {
      session_id: session.session_id,
      task_id: session.task_id,
      task_key: task.source_key ?? null,
      user: {
        email: user.email ?? null,
        name: user.display_name ?? user.username,
        // Plane matches users who did not sign in with VTC by this Agent-Memory username.
        username: user.username,
        // Plane can match the user by this id when the user signed in with VTC; other users have none.
        ...(user.auth_provider === VTC_AUTH_PROVIDER ? { vtc_user_id: user.external_id } : {}),
      },
      harness: session.harness,
      repo: session.repo,
      state: session.state,
      started_at: session.started_at,
      ended_at: session.ended_at,
      turns: session.turns,
      updated_at: session.updated_at,
      purpose: "implement",
    },
  };
}

/** `sha256=` and the lowercase hex HMAC-SHA256 of the raw body bytes. */
export function signBody(secret: string, body: string | Uint8Array): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** Constant-time check of a signature header value, for receivers and tests. */
export function verifySignature(secret: string, body: string | Uint8Array, header: string): boolean {
  const expected = Buffer.from(signBody(secret, body));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
