import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildSessionUpsertedPayload, signBody, verifySignature, SIGNATURE_HEADER } from "./session-event.js";
import type { TaskSessionEntity } from "../types.js";

const session: TaskSessionEntity = {
  session_id: "agent-1",
  team_id: "team-1",
  task_id: "0b1c6f0e-1111-4222-8333-444455556666",
  user_id: "usr-1",
  state: "active",
  harness: "Claude Code",
  repo: "WAL",
  turns: 38,
  started_at: "2026-12-14T08:00:00.000Z",
  ended_at: null,
  created_at: "2026-12-14T08:00:00.000Z",
  updated_at: "2026-12-14T08:05:00.000Z",
};
const task = { source_key: "NT-42" };
const localUser = { email: "a@example.com", display_name: "Ann", username: "ann", auth_provider: "local", external_id: "ann" };

describe("buildSessionUpsertedPayload", () => {
  it("has exactly the fields of the session event", () => {
    const body = buildSessionUpsertedPayload({ eventId: "ev-1", session, task, user: localUser });
    expect(body).toEqual({
      event: "session.upserted",
      event_id: "ev-1",
      team_id: "team-1",
      session: {
        session_id: "agent-1",
        task_id: "0b1c6f0e-1111-4222-8333-444455556666",
        task_key: "NT-42",
        user: { email: "a@example.com", name: "Ann", username: "ann" },
        harness: "Claude Code",
        repo: "WAL",
        state: "active",
        started_at: "2026-12-14T08:00:00.000Z",
        ended_at: null,
        turns: 38,
        updated_at: "2026-12-14T08:05:00.000Z",
        purpose: "implement",
      },
    });
  });

  it("falls back to the username for the name and to null for a missing email", () => {
    const body = buildSessionUpsertedPayload({
      eventId: "ev-1",
      session,
      task,
      user: { ...localUser, email: undefined, display_name: null },
    });
    expect(body.session.user).toEqual({ email: null, name: "ann", username: "ann" });
  });

  it("adds vtc_user_id only for a user who signed in with VTC", () => {
    const vtc = buildSessionUpsertedPayload({
      eventId: "ev-1",
      session,
      task,
      user: { ...localUser, auth_provider: "vtc-sso", external_id: "vtc-1234" },
    });
    expect(vtc.session.user).toEqual({ email: "a@example.com", name: "Ann", username: "ann", vtc_user_id: "vtc-1234" });
    const other = buildSessionUpsertedPayload({ eventId: "ev-1", session, task, user: { ...localUser, auth_provider: "woa" } });
    expect(other.session.user).not.toHaveProperty("vtc_user_id");
  });

  it("keeps ended_at, harness and repo as null when they are not set, and the task key null for a task without one", () => {
    const body = buildSessionUpsertedPayload({
      eventId: "ev-1",
      session: { ...session, harness: null, repo: null, ended_at: "2026-12-14T09:00:00.000Z", state: "completed" },
      task: { source_key: null },
      user: localUser,
    });
    expect(body.session).toMatchObject({ harness: null, repo: null, ended_at: "2026-12-14T09:00:00.000Z", state: "completed", task_key: null });
  });
});

describe("signBody", () => {
  it("is sha256= and the lowercase hex HMAC-SHA256 of the raw body", () => {
    const secret = "0123456789abcdef0123456789abcdef";
    const body = JSON.stringify({ a: 1, text: "héllo" });
    const expected = `sha256=${createHmac("sha256", secret).update(Buffer.from(body, "utf8")).digest("hex")}`;
    expect(signBody(secret, body)).toBe(expected);
    expect(signBody(secret, body)).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature(secret, body, expected)).toBe(true);
    expect(verifySignature(secret, body + " ", expected)).toBe(false);
    expect(verifySignature("another-secret-value-here-0000", body, expected)).toBe(false);
    expect(verifySignature(secret, body, "sha256=short")).toBe(false);
  });

  it("names the header X-AM-Signature", () => {
    expect(SIGNATURE_HEADER).toBe("X-AM-Signature");
  });
});
