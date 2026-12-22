import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import type { DecisionRecord } from "../types.js";
import { handleV3MetaRoute, V3_ROUTES } from "./v3-meta-router.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

const record = (id: string, over: Partial<DecisionRecord> = {}): DecisionRecord => ({
  record_id: id,
  feature: "task_split_review",
  provider: "jev",
  model: "jev-latest",
  model_version: "jev-1.14.0",
  question_version: "task-split-review/v1",
  status: "ok",
  error_reason: "",
  choice: "yes",
  probability: 0.7,
  evidence: { task_id: "t1" },
  created_at: "2026-12-21T00:00:00.000Z",
  ...over,
});

describe("decision record routes", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let normal: string;
  let admin: string;

  async function makeUser(username: string, userType?: "system_admin") {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
    return (await store.getDefaultUserKey(user.user_id))!.key_value;
  }

  async function call(pathname: string, key: string | null, body: unknown): Promise<Reply> {
    const headers: Record<string, string> = { "x-tdai-service-id": "default" };
    if (key) headers["x-tdai-user-key"] = key;
    let reply: Reply | undefined;
    await handleV3MetaRoute(
      { headers } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      pathname,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => {
        reply = { status, body: payload as Reply["body"] };
      },
      { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => [] },
    );
    return reply!;
  }

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    normal = await makeUser("member");
    admin = await makeUser("root", "system_admin");
  });

  afterEach(async () => {
    await store.close();
  });

  it("registers the list route", () => {
    expect(V3_ROUTES).toContain("/v3/meta/decision/records/list");
  });

  it("refuses a caller who is not a system admin", async () => {
    const res = await call("/v3/meta/decision/records/list", normal, {});
    expect(res.status).toBe(403);
    expect(res.body.message).toContain("permission_denied");
  });

  it("lists records for a system admin, newest first, with a feature filter and paging", async () => {
    await service.recordDecision(record("dec-1", { created_at: "2026-12-21T00:00:01.000Z" }));
    await service.recordDecision(record("dec-2", { created_at: "2026-12-21T00:00:02.000Z" }));
    await service.recordDecision(record("dec-3", { feature: "other", created_at: "2026-12-21T00:00:03.000Z" }));

    const all = await call("/v3/meta/decision/records/list", admin, {});
    expect(all.status).toBe(200);
    expect(all.body.data.items.map((r: DecisionRecord) => r.record_id)).toEqual(["dec-3", "dec-2", "dec-1"]);
    expect(all.body.data.items[1]).toMatchObject({ model_version: "jev-1.14.0", evidence: { task_id: "t1" } });

    const filtered = await call("/v3/meta/decision/records/list", admin, { feature: "task_split_review" });
    expect(filtered.body.data.items.map((r: DecisionRecord) => r.record_id)).toEqual(["dec-2", "dec-1"]);

    const paged = await call("/v3/meta/decision/records/list", admin, { limit: 1, offset: 1 });
    expect(paged.body.data.items.map((r: DecisionRecord) => r.record_id)).toEqual(["dec-2"]);
    expect(paged.body.data).toMatchObject({ limit: 1, offset: 1 });
  });
});
