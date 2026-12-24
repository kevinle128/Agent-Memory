/**
 * Usage events: strict batches, INSERT OR IGNORE, and per-user listing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSkillHarness, type SkillHarness } from "../core/skill/__contract__/skill-core-harness.js";
import { SkillCore } from "../core/skill/skill-core.js";
import {
  handleUsageList,
  handleUsageRecord,
  makeSkillRouteTable,
  type SkillRouterDeps,
} from "./skill-handlers.js";

const auth = { apiKey: "test", serviceId: "default" } as Parameters<typeof handleUsageRecord>[1];
const HASH = "a".repeat(64);

let h: SkillHarness | undefined;
afterEach(() => h?.dispose());

function deps(keys: Record<string, string>, core = () => h!.core): SkillRouterDeps {
  return {
    getSkillCore: core,
    getMetadataService: async () => ({
      isConfiguredMemorySystemUserKey: () => false,
      verifyAuth: async (userKey: string) => {
        const userId = keys[userKey];
        if (!userId) return null;
        return { user_id: userId, user_type: "normal", username: userId, created_at: 0 };
      },
    }) as unknown as Awaited<ReturnType<NonNullable<SkillRouterDeps["getMetadataService"]>>>,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as SkillRouterDeps;
}

function event(over: Record<string, unknown> = {}) {
  return {
    machine_id: "machine-a",
    harness: "cursor",
    source: "team",
    skill_name: "plugin:demo",
    root_kind: "cursor_user",
    relative_path: "demo/SKILL.md",
    content_hash: HASH,
    used_at_ms: 10,
    ...over,
  };
}

describe("skill usage routes", () => {
  it("registers record and list", () => {
    const table = makeSkillRouteTable();
    expect(table["/v3/skill/usage/record"]).toBeTypeOf("function");
    expect(table["/v3/skill/usage/list"]).toBeTypeOf("function");
  });

  it("counts duplicates inside one batch and keeps the other user's copy", async () => {
    h = createSkillHarness();
    const d = deps({ "key-a": "user-a", "key-b": "user-b" });
    const saved = await handleUsageRecord({
      user_key: "key-a",
      events: [
        event({ event_id: "evt-1", used_at_ms: 10 }),
        event({ event_id: "evt-1", used_at_ms: 11, skill_name: "other" }),
        event({ event_id: "evt-2", used_at_ms: 20, source: "third_party_plugin" }),
      ],
    }, auth, "r", d);
    expect(saved.code).toBe(0);
    expect(saved.data).toEqual({ recorded: 2, duplicates: 1 });

    const other = await handleUsageRecord({
      user_key: "key-b",
      events: [event({ event_id: "evt-1", used_at_ms: 30 })],
    }, auth, "r", d);
    expect(other.data).toEqual({ recorded: 1, duplicates: 0 });

    const asA = await handleUsageList({ user_key: "key-a" }, auth, "r", d);
    const items = (asA.data as { items: Array<{ event_id: string; skill_name: string; used_at_ms: number }> }).items;
    expect(items.map((row) => row.event_id)).toEqual(["evt-2", "evt-1"]);
    expect(items.find((row) => row.event_id === "evt-1")?.skill_name).toBe("plugin:demo");

    const asB = await handleUsageList({ user_key: "key-b" }, auth, "r", d);
    expect((asB.data as { items: unknown[] }).items).toHaveLength(1);
  });

  it("filters list results and orders equal timestamps by usage id", async () => {
    h = createSkillHarness();
    const d = deps({ "key-a": "user-a" });
    await handleUsageRecord({
      user_key: "key-a",
      events: [
        event({ event_id: "old", harness: "claude", skill_name: "alpha", used_at_ms: 5, machine_id: "machine-a" }),
        event({ event_id: "new", harness: "cursor", skill_name: "plugin:demo", used_at_ms: 5, machine_id: "machine-b" }),
      ],
    }, auth, "r", d);
    const filtered = await handleUsageList({
      user_key: "key-a",
      harness: "cursor",
      skill_name: "plugin:demo",
      machine_id: "machine-b",
      limit: 10,
    }, auth, "r", d);
    const items = (filtered.data as { items: Array<{ event_id: string }> }).items;
    expect(items.map((row) => row.event_id)).toEqual(["new"]);

    const ordered = await handleUsageList({ user_key: "key-a", limit: 10 }, auth, "r", d);
    expect((ordered.data as { items: Array<{ event_id: string }> }).items.map((row) => row.event_id)).toEqual([
      "new",
      "old",
    ]);
  });

  it("defaults limit to 100 and accepts a full batch of 200", async () => {
    h = createSkillHarness();
    const d = deps({ "key-a": "user-a" });
    const events = Array.from({ length: 200 }, (_, index) => event({
      event_id: `evt-${index}`,
      used_at_ms: index,
      skill_name: "demo",
    }));
    const saved = await handleUsageRecord({ user_key: "key-a", events }, auth, "r", d);
    expect(saved.data).toEqual({ recorded: 200, duplicates: 0 });
    const listed = await handleUsageList({ user_key: "key-a" }, auth, "r", d);
    expect((listed.data as { items: unknown[] }).items).toHaveLength(100);
    const wide = await handleUsageList({ user_key: "key-a", limit: 1000 }, auth, "r", d);
    expect((wide.data as { items: unknown[] }).items).toHaveLength(200);
  });

  it("rejects an empty batch, 201 events, extra fields, and unsafe values", async () => {
    h = createSkillHarness();
    const d = deps({ "key-a": "user-a" });
    expect((await handleUsageRecord({ user_key: "key-a", events: [] }, auth, "r", d)).code).toBe(40001);
    const tooMany = Array.from({ length: 201 }, (_, index) => event({ event_id: `e-${index}` }));
    expect((await handleUsageRecord({ user_key: "key-a", events: tooMany }, auth, "r", d)).code).toBe(40001);
    expect((await handleUsageRecord({
      user_key: "key-a",
      events: [event()],
      extra: true,
    }, auth, "r", d)).code).toBe(40001);
    expect((await handleUsageRecord({
      user_key: "key-a",
      events: [event({ note: "no" })],
    }, auth, "r", d)).code).toBe(40001);
    for (const skill_name of ["a/b", "a\\b", "..", "a%2e", "a..b"]) {
      expect((await handleUsageRecord({
        user_key: "key-a",
        events: [event({ skill_name })],
      }, auth, "r", d)).code, skill_name).toBe(40001);
    }
    const upper = await handleUsageRecord({
      user_key: "key-a",
      events: [event({ event_id: "evt-upper", content_hash: "A".repeat(64) })],
    }, auth, "r", d);
    expect(upper.code).toBe(0);
    const stored = await handleUsageList({ user_key: "key-a", skill_name: "plugin:demo" }, auth, "r", d);
    expect((stored.data as { items: Array<{ content_hash: string }> }).items[0]?.content_hash).toBe("a".repeat(64));
    expect((await handleUsageRecord({
      user_key: "key-a",
      events: [event({ harness: "unknown" })],
    }, auth, "r", d)).code).toBe(40001);
    expect((await handleUsageRecord({
      user_key: "key-a",
      events: [event({ relative_path: "../SKILL.md" })],
    }, auth, "r", d)).code).toBe(40001);
    expect((await handleUsageList({ user_key: "key-a", limit: 0 }, auth, "r", d)).code).toBe(40001);
    expect((await handleUsageList({ user_key: "key-a", limit: 1001 }, auth, "r", d)).code).toBe(40001);
  });

  it("accepts real event ids and a mixed-case source label", async () => {
    h = createSkillHarness();
    const d = deps({ "key-a": "user-a" });
    const hash = "ab".repeat(32);
    const saved = await handleUsageRecord({
      user_key: "key-a",
      events: [
        event({ event_id: `sha256:${hash}`, source: "Team", skill_name: "sha-skill", used_at_ms: 1 }),
        event({ event_id: "machine-a:1710000000000:plugin:demo", source: "user.name", skill_name: "dot-skill", used_at_ms: 2 }),
        event({ event_id: "owner@host/skills+demo", source: "A_Z-1.2:3", skill_name: "at-skill", used_at_ms: 3 }),
      ],
    }, auth, "r", d);
    expect(saved.code).toBe(0);
    expect(saved.data).toEqual({ recorded: 3, duplicates: 0 });
    expect((await handleUsageRecord({
      user_key: "key-a",
      events: [event({ event_id: " leading" })],
    }, auth, "r", d)).code).toBe(40001);
    expect((await handleUsageRecord({
      user_key: "key-a",
      events: [event({ event_id: "a".repeat(257) })],
    }, auth, "r", d)).code).toBe(40001);
  });

  it("returns 401 for a bad user key and 50301 without sqlite", async () => {
    h = createSkillHarness();
    expect((await handleUsageRecord({ user_key: "key-a", events: [event()] }, auth, "r", deps({}))).code).toBe(401);
    const core = new SkillCore({
      store: {} as never,
      resources: {} as never,
      versioning: {} as never,
      getPromptMode: () => "code",
    });
    const saved = await handleUsageRecord(
      { user_key: "key-a", events: [event()] },
      auth,
      "r",
      deps({ "key-a": "user-a" }, () => core),
    );
    expect(saved.code).toBe(50301);
  });
});

describe("skill usage event without the session keys", () => {
  it("is stored and listed with the same fields", async () => {
    h = createSkillHarness();
    const d = deps({ "key-a": "user-a" });
    expect((await handleUsageRecord({ user_key: "key-a", events: [event({ event_id: "evt-1" })] }, auth, "r", d)).data).toEqual({ recorded: 1, duplicates: 0 });
    const listed = await handleUsageList({ user_key: "key-a" }, auth, "r", d);
    expect((listed.data as { items: unknown[] }).items).toEqual([{ usage_id: 1, event_id: "evt-1", machine_id: "machine-a", harness: "cursor", source: "team", skill_name: "plugin:demo", root_kind: "cursor_user", relative_path: "demo/SKILL.md", content_hash: HASH, used_at_ms: 10 }]);
  });
});

describe("skill usage event with the session keys", () => {
  const columns = () =>
    ((h!.core as unknown as { store: { db: { prepare(sql: string): { all(): unknown[] } } } }).store.db.prepare("SELECT agent_id, turn_id, call_id FROM local_skill_usage_events ORDER BY usage_id").all());

  it("stores the agent, turn and call, and null when they are left out", async () => {
    h = createSkillHarness();
    const d = deps({ "key-a": "user-a" });
    const saved = await handleUsageRecord({ user_key: "key-a", events: [event({ event_id: "evt-1", agent_id: "agent-1", turn_id: "turn-1", call_id: "call-1" }), event({ event_id: "evt-2" })] }, auth, "r", d);
    expect(saved.data).toEqual({ recorded: 2, duplicates: 0 });
    expect(columns()).toEqual([{ agent_id: "agent-1", turn_id: "turn-1", call_id: "call-1" }, { agent_id: null, turn_id: null, call_id: null }]);
  });

  it("still refuses a field it does not know", async () => {
    h = createSkillHarness();
    const out = await handleUsageRecord({ user_key: "key-a", events: [event({ session_id: "s" })] }, auth, "r", deps({ "key-a": "user-a" }));
    expect(out.code).toBe(40001);
  });
});
