import { afterEach, describe, expect, it } from "vitest";
import { runCleanup, setup } from "../device-logins/test-gateway.js";
import { claudeExchangeRows } from "./test-support.js";

afterEach(runCleanup);

const T = Date.parse("2026-12-09T04:00:00Z");
const batch = (id: string, rows = claudeExchangeRows(1, "ag1", "route question", "route answer", T), marks = true) => ({
  batch_id: id, stream_id: "s1", from_seq: 1, to_seq: 3, rows,
  turns: marks ? [{ turn_id: "t1", session_id: "sess-1", tool: "claude", key: { agent: "ag1" }, end_seq: 3, ended_at: T + 1000, injected: null }] : [],
});

describe("capture routes", () => {
  it("a device key uploads a batch for itself: acked, L0 written, and a repeat is acked as a duplicate", async () => {
    const h = await setup();
    const first = await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ ack: true, batch_id: "b1", duplicate: false, stored: 3, turns_completed: 1 });
    expect([...h.l0.values()].map((r) => `${r.role}:${r.messageText}`).sort()).toEqual(["assistant:route answer", "user:route question"]);
    expect([...h.l0.values()][0]).toMatchObject({ userId: h.userA });
    const again = await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    expect(again.body.data).toMatchObject({ ack: true, duplicate: true, stored: 0 });
    expect(h.l0.size).toBe(2);
  });

  it("a gap is a 409 with the number the stream stands at, and a bad body is a 400", async () => {
    const h = await setup();
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1", claudeExchangeRows(1, "ag1", "q", "a", T), false));
    const gap = await h.api(h.keys.a1.key_value, "/v1/devices/capture", { ...batch("b2", claudeExchangeRows(10, "ag1", "q", "a", T), false), from_seq: 10, to_seq: 12 });
    expect(gap.status).toBe(409);
    expect(gap.body.data).toMatchObject({ through: 3 });
    const bad = await h.api(h.keys.a1.key_value, "/v1/devices/capture", { batch_id: "", rows: "x" });
    expect(bad.status).toBe(400);
  });

  it("history and export are for the owner's user key only: not a device key, not another user, not an admin acting for the owner", async () => {
    const h = await setup();
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    const owner = await h.api(h.keys.aDefault.key_value, "/v1/devices/history", { limit: 10 });
    expect(owner.status).toBe(200);
    expect(JSON.stringify(owner.body.data)).toContain("sess-1");
    const other = await h.api(h.keys.bDefault.key_value, "/v1/devices/history", { limit: 10 });
    expect(other.body.data.turns).toEqual([]);
    expect((await h.api(h.keys.a1.key_value, "/v1/devices/history", { limit: 10 })).status).toBe(403);
    const acting = await h.api(h.keys.admin.key_value, "/v1/devices/history", { limit: 10, acting_user_id: h.userA });
    expect(acting.status).toBe(403);
    expect((await h.api(h.keys.admin.key_value, "/v1/devices/export", { acting_user_id: h.userA })).status).toBe(403);
    const exported = await h.api(h.keys.aDefault.key_value, "/v1/devices/export", {});
    expect(exported.body.data.lines).toHaveLength(1);
    expect(exported.body.data.next_offset).toBeNull();
    // Without the gateway token a user key gets nothing either.
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history", {}, { authorization: "" })).status).toBe(401);
    expect(h.captureStore.auditRows(h.userA).map((r) => r.action)).toEqual(["history-read", "history-export"]);
  });

  it("tells the oldest stored turn of the owner", async () => {
    const h = await setup();
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history-info", {})).body.data).toEqual({ oldest_turn_at: null });
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    expect((await h.api(h.keys.aDefault.key_value, "/v1/devices/history-info", {})).body.data).toEqual({ oldest_turn_at: T + 1000 });
  });

  it("a device key of one user cannot write into another user's history", async () => {
    const h = await setup();
    await h.api(h.keys.a1.key_value, "/v1/devices/capture", batch("b1"));
    await h.api(h.keys.b1.key_value, "/v1/devices/capture", batch("b1", claudeExchangeRows(1, "ag1", "bob question", "bob answer", T)));
    const bobs = await h.api(h.keys.bDefault.key_value, "/v1/devices/history", { limit: 10 });
    expect(JSON.stringify(bobs.body.data)).not.toContain("route question");
    expect([...h.l0.values()].filter((r) => r.userId === h.userB).length).toBe(2);
  });
});
