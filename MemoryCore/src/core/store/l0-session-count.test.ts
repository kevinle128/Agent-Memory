import { describe, expect, it } from "vitest";
import { MongoMemoryStore } from "./mongodb/memory-store.js";
import { TcvdbMemoryStore } from "./tcvdb/memory-store.js";

const since = Date.parse("2026-11-15T02:00:00.000Z");
const until = Date.parse("2026-11-20T02:00:00.000Z");
const filter = { userId: "usr-1", timeStartMs: since, timeEndMs: until };

describe("TCVDB session count", () => {
  function storeWith(count: (collection: string, expression?: string) => Promise<number>): TcvdbMemoryStore {
    const store = new TcvdbMemoryStore({
      url: "http://127.0.0.1:1",
      username: "reader",
      apiKey: "not-a-secret",
      database: "mem",
      embeddingModel: "none",
      timeout: 1,
    });
    (store as unknown as { client: { count: typeof count } }).client = { count };
    return store;
  }

  it("filters timestamp and lets countL0 hide a failed read", async () => {
    let expression = "";
    const store = storeWith(async (_collection, value) => {
      expression = value ?? "";
      return 1;
    });
    await expect(store.countL0Exact(filter)).resolves.toBe(1);
    expect(expression).toContain('user_id = "usr-1"');
    expect(expression).toContain(`timestamp >= ${since}`);
    expect(expression).toContain(`timestamp <= ${until}`);
    expect(expression).not.toContain("recorded_at_ms");

    const failing = storeWith(async () => {
      throw new Error("tcvdb 503");
    });
    await expect(failing.countL0Exact(filter)).rejects.toThrow(/503/);
    await expect(failing.countL0(filter)).resolves.toBe(0);

    (store as unknown as { degraded: boolean }).degraded = true;
    await expect(store.countL0Exact(filter)).rejects.toThrow(/degraded/);
    await expect(store.countL0(filter)).resolves.toBe(0);
  });
});

describe("MongoDB session count", () => {
  function storeWith(countDocuments: (query: Record<string, unknown>) => Promise<number>): MongoMemoryStore {
    const store = new MongoMemoryStore({ pool: {} as never, mongoConfig: {} as never });
    (store as unknown as { db: { collection: () => { countDocuments: typeof countDocuments } } }).db = {
      collection: () => ({ countDocuments }),
    };
    return store;
  }

  it("filters timestamp and propagates a failed read from both counts", async () => {
    let query: Record<string, unknown> = {};
    const store = storeWith(async (value) => {
      query = value;
      return 1;
    });
    await expect(store.countL0Exact(filter)).resolves.toBe(1);
    expect(query).toEqual({ user_id: "usr-1", timestamp: { $gte: since, $lte: until } });

    const failing = storeWith(async () => {
      throw new Error("mongo timeout");
    });
    await expect(failing.countL0Exact(filter)).rejects.toThrow(/timeout/);
    await expect(failing.countL0(filter)).rejects.toThrow(/timeout/);

    (store as unknown as { degraded: boolean }).degraded = true;
    await expect(store.countL0Exact(filter)).rejects.toThrow(/degraded/);
  });

  it("ensures a compound (user_id, timestamp) index on L0 for session presence queries", async () => {
    const store = new MongoMemoryStore({ pool: {} as never, mongoConfig: {} as never });
    const createdByCollection = new Map<string, Array<{ key: Record<string, number> }>>();
    const fakeDb = {
      collection: (name: string) => ({
        createIndexes: async (specs: Array<{ key: Record<string, number> }>) => {
          createdByCollection.set(name, specs);
          return [];
        },
      }),
    };
    await (store as unknown as { ensureSupportingIndexes(db: unknown): Promise<void> }).ensureSupportingIndexes(fakeDb);
    const l0Indexes = createdByCollection.get("l0_conversations") ?? [];
    expect(l0Indexes).toContainEqual({ key: { user_id: 1, timestamp: 1 } });
  });
});
