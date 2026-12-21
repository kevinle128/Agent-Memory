import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";

interface Reply { status: number; body: { code: number; message?: string; data?: any } }

describe("embedding provider routes", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let adminKey: string;

  async function call(pathname: string, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    const handled = await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": adminKey } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      pathname,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => { reply = { status, body: payload as Reply["body"] }; },
      { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => [] },
    );
    expect(handled).toBe(true);
    return reply!;
  }

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    const user = await store.createUser({ auth_provider: "local", external_id: "root", username: "root", user_type: "system_admin" });
    adminKey = (await store.getDefaultUserKey(user.user_id))!.key_value;
    service = new MetadataService(store);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3] }] }), { status: 200 })));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await store.close();
  });

  it("creates and reads a key-free OpenAI config after one probe", async () => {
    const res = await call("/v3/meta/instance-upstream/embedding/create", {
      provider: "openai", endpoint: "https://api.openai.com/v1", model: "text-embedding-3-small", api_key: "secret-key", dimensions: 3,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ configured: true, enabled: true, provider: "openai", dimensions: 3, api_key_configured: true });
    expect(JSON.stringify(res.body)).not.toContain("secret-key");
    expect(fetch).toHaveBeenCalledTimes(1);
    const view = await call("/v3/meta/instance-upstream/embedding/get", {});
    expect(view.body.data).toMatchObject({ enabled: true, model: "text-embedding-3-small" });
    expect(JSON.stringify(view.body)).not.toContain("secret-key");
  });

  it("rejects a bad endpoint without probing or storing", async () => {
    const res = await call("/v3/meta/instance-upstream/embedding/create", {
      provider: "openai", endpoint: "https://user:pass@example.com/v1", model: "m", api_key: "secret-key", dimensions: 3,
    });
    expect(res.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect((await call("/v3/meta/instance-upstream/embedding/get", {})).body.data.configured).toBe(false);
  });

  it("disables only the matching version after runtime auth failure", async () => {
    await call("/v3/meta/instance-upstream/embedding/create", {
      provider: "openai", endpoint: "https://api.openai.com/v1", model: "m", api_key: "secret-key", dimensions: 3,
    });
    const config = (await service.getEmbeddingRuntimeConfig())!;
    await service.disableEmbeddingIfVersion(config.version);
    expect((await call("/v3/meta/instance-upstream/embedding/get", {})).body.data.enabled).toBe(false);
  });
});
