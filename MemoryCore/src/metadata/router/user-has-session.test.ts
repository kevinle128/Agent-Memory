import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as http from "node:http";
import { VectorStore } from "../../core/store/sqlite/memory-store.js";
import { handleInternalMetaRoute } from "./internal-meta-router.js";

const PATH = "/v3/internal/meta/user/has-session";

function dispatch(
  body: unknown,
  store?: { isDegraded?: () => boolean; countL0Exact?: ReturnType<typeof vi.fn> } | undefined,
  resolve?: () => Promise<typeof store>,
) {
  let status = 0;
  let result: unknown;
  const handled = handleInternalMetaRoute(
    { headers: { "x-tdai-service-id": "default" } } as http.IncomingMessage,
    {} as http.ServerResponse,
    PATH,
    "POST",
    async () => body,
    (_res, code, payload) => {
      status = code;
      result = payload;
    },
    {
      getMetadataService: () => ({}) as never,
      getSupportedAgents: () => [],
      logger: {},
      resolveMemoryStore: resolve ?? (async () => store),
    },
  );
  return handled.then((ok) => ({ ok, status, result }));
}

describe("internal user/has-session", () => {
  it("reports a session when the exact count is positive inside the window", async () => {
    const countL0Exact = vi.fn(async () => 2);
    const since = "2026-11-15T02:00:00.000Z";
    const until = "2026-11-20T02:00:00.000Z";
    const { ok, status, result } = await dispatch(
      { user_id: "usr-1", since, until },
      { isDegraded: () => false, countL0Exact },
    );
    expect(ok).toBe(true);
    expect(status).toBe(200);
    expect(result).toMatchObject({ code: 0, data: { has_session: true } });
    expect(countL0Exact).toHaveBeenCalledWith({
      userId: "usr-1",
      timeStartMs: Date.parse(since),
      timeEndMs: Date.parse(until),
    }, 1);
    expect(JSON.stringify(result)).not.toMatch(/key_value|sk-mem-/);
  });

  it("reports no session when the ready store counts zero", async () => {
    const { status, result } = await dispatch(
      { user_id: "usr-1", since: "2026-11-15T02:00:00.000Z", until: "2026-11-20T02:00:00.000Z" },
      { isDegraded: () => false, countL0Exact: vi.fn(async () => 0) },
    );
    expect(status).toBe(200);
    expect(result).toMatchObject({ code: 0, data: { has_session: false } });
  });

  it("returns 503 without counting when the store is missing or degraded", async () => {
    const countL0Exact = vi.fn(async () => 0);
    const degraded = await dispatch(
      { user_id: "usr-1", since: "2026-11-15T02:00:00.000Z", until: "2026-11-20T02:00:00.000Z" },
      { isDegraded: () => true, countL0Exact },
    );
    expect(degraded.status).toBe(503);
    expect(degraded.result).toMatchObject({ code: 503, message: expect.stringContaining("store_unavailable") });
    expect(countL0Exact).not.toHaveBeenCalled();

    const tolerant = await dispatch(
      { user_id: "usr-1", since: "2026-11-15T02:00:00.000Z", until: "2026-11-20T02:00:00.000Z" },
      { isDegraded: () => false },
    );
    expect(tolerant.status).toBe(503);

    const missing = await dispatch(
      { user_id: "usr-1", since: "2026-11-15T02:00:00.000Z", until: "2026-11-20T02:00:00.000Z" },
      undefined,
    );
    expect(missing.status).toBe(503);
  });

  it("returns 503 when the store lookup or the count fails", async () => {
    const thrown = await dispatch(
      { user_id: "usr-1", since: "2026-11-15T02:00:00.000Z", until: "2026-11-20T02:00:00.000Z" },
      undefined,
      async () => {
        throw new Error("pool down");
      },
    );
    expect(thrown.status).toBe(503);
    const counted = await dispatch(
      { user_id: "usr-1", since: "2026-11-15T02:00:00.000Z", until: "2026-11-20T02:00:00.000Z" },
      { isDegraded: () => false, countL0Exact: vi.fn(async () => { throw new Error("timeout"); }) },
    );
    expect(counted.status).toBe(503);
  });

  it("rejects a reversed or unparseable window", async () => {
    const reversed = await dispatch(
      { user_id: "usr-1", since: "2026-11-20T02:00:00.000Z", until: "2026-11-15T02:00:00.000Z" },
      { isDegraded: () => false, countL0Exact: vi.fn(async () => 1) },
    );
    expect(reversed.status).toBe(400);
    const bad = await dispatch({ user_id: "", since: "yesterday", until: "today" });
    expect(bad.status).toBe(400);
  });
});

describe("internal user/has-session against a real SQLite store", () => {
  it("uses the inclusive timestamp window and preserves unavailable-store errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l0-session-"));
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    try {
      await store.init();
      const since = Date.parse("2026-11-15T02:00:00.000Z");
      const until = Date.parse("2026-11-20T02:00:00.000Z");
      const row = (id: string, userId: string, timestamp: number) => ({
        id,
        sessionKey: "sk-session",
        sessionId: "sid-session",
        role: "user",
        messageText: "hello",
        userId,
        recordedAt: new Date(timestamp).toISOString(),
        timestamp,
      });
      expect(await store.upsertL0(row("at-since", "usr-at-since", since))).toBe(true);
      expect(await store.upsertL0(row("at-until", "usr-at-until", until))).toBe(true);
      expect(await store.upsertL0(row("before-since", "usr-before", since - 1))).toBe(true);
      expect(await store.upsertL0(row("after-until", "usr-after", until + 1))).toBe(true);
      for (let i = 0; i < 5; i += 1) {
        expect(await store.upsertL0(row(`outside-${i}`, "usr-many-outside", until + 10 + i))).toBe(true);
      }
      expect(await store.upsertL0(row("other-user", "usr-other", since))).toBe(true);
      const update = store.getRawDb().prepare("UPDATE l0_conversations SET timestamp = ? WHERE record_id = ?");
      for (const [id, userId, timestamp] of [
        ["null-timestamp", "usr-null", null],
        ["text-timestamp", "usr-text", "not-a-number"],
        ["empty-timestamp", "usr-empty", ""],
        ["real-timestamp", "usr-real", since + 0.5],
      ] as const) {
        expect(await store.upsertL0(row(id, userId, since), undefined)).toBe(true);
        expect(update.run(timestamp, id).changes).toBe(1);
      }

      const check = async (userId: string, from: number, to: number) => dispatch(
        { user_id: userId, since: new Date(from).toISOString(), until: new Date(to).toISOString() },
        undefined,
        async () => store,
      );
      for (const [label, userId, from, to, hasSession] of [
        ["at since", "usr-at-since", since, until, true],
        ["at until", "usr-at-until", since, until, true],
        ["before since", "usr-before", since, until, false],
        ["after until", "usr-after", since, until, false],
        ["many messages outside", "usr-many-outside", since, until, false],
        ["person without a message", "usr-missing", since, until, false],
        ["only another person has messages", "usr-live", since, until, false],
        ["NULL timestamp", "usr-null", since, until, false],
      ] as const) {
        const result = await check(userId, from, to);
        expect(result.status, label).toBe(200);
        expect(result.result, label).toMatchObject({ code: 0, data: { has_session: hasSession } });
      }
      const oldStatement = store.getRawDb().prepare(
        "SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM l0_conversations NOT INDEXED WHERE user_id = ? AND timestamp >= ? AND timestamp <= ? LIMIT ?)",
      );
      for (const [userId, from, to] of [
        ["usr-text", 0, 1],
        ["usr-empty", 0, 1],
        ["usr-real", since, until],
        ["usr-real", since - 1, since],
      ] as const) {
        const expected = Number((oldStatement.get(userId, from, to, 1) as { cnt: number }).cnt) > 0;
        const result = await check(userId, from, to);
        expect(result.status).toBe(200);
        expect(result.result, userId).toMatchObject({ code: 0, data: { has_session: expected } });
      }

      expect(store.isDegraded()).toBe(false);
      store.getRawDb().close();
      expect(store.isDegraded()).toBe(false);
      expect(store.countL0({ userId: "usr-at-since" })).toBe(0);
      expect(() => store.countL0Exact({ userId: "usr-at-since" })).toThrow(/not open/);

      const closed = await dispatch(
        { user_id: "usr-at-since", since: new Date(since).toISOString(), until: new Date(until).toISOString() },
        undefined,
        async () => store,
      );
      expect(closed.status).toBe(503);
      expect(closed.result).toMatchObject({ code: 503, message: expect.stringContaining("store_unavailable") });
      expect(JSON.stringify(closed.result)).not.toMatch(/has_session/);
    } finally {
      try { store.getRawDb().close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
