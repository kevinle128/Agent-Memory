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

  const create = (endpoint: string) => call("/v3/meta/instance-upstream/embedding/create", {
    provider: "openai", endpoint, model: "m", api_key: "secret-key", dimensions: 3,
  });
  const read = async () => (await call("/v3/meta/instance-upstream/embedding/get", {})).body.data;

  it("takes an http address of a private network and stores it as typed", async () => {
    expect((await create("http://10.0.0.5:8080/v1")).status).toBe(200);
    expect((await read()).endpoint).toBe("http://10.0.0.5:8080/v1");
  });

  it.each([
    "http://localhost:8080/v1",
    "https://localhost/v1",
    "http://127.0.0.1:8080/v1",
    "https://127.0.0.1/v1",
    "ftp://10.0.0.5/v1",
    "http://user:pass@10.0.0.5/v1",
    "http://10.0.0.5/v1?tenant=a",
    "http://10.0.0.5/v1#part",
  ])("refuses %s without a probe", async (endpoint) => {
    const res = await create(endpoint);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^EMBEDDING_ENDPOINT_INVALID: endpoint /);
    expect(fetch).not.toHaveBeenCalled();
    expect((await read()).configured).toBe(false);
  });

  const update = (body: unknown) => call("/v3/meta/instance-upstream/embedding/update", body);
  const sentKeys = () => vi.mocked(fetch).mock.calls.map(([, init]) => new Headers(init!.headers).get("authorization"));

  it.each([
    ["another host", "https://other.example.com/v1"],
    ["another port", "https://api.example.com:8443/v1"],
    ["http in place of https", "http://api.example.com/v1"],
  ])("asks for a key for %s before any network call", async (_name, endpoint) => {
    await create("https://api.example.com/v1");
    const before = await read();
    vi.mocked(fetch).mockClear();
    const res = await update({ endpoint });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^MISSING_API_KEY: /);
    expect(res.body.message).not.toContain("secret-key");
    expect(fetch).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);
    expect(await service.getEmbeddingRuntimeConfig()).toMatchObject({ baseUrl: "https://api.example.com/v1", apiKey: "secret-key" });
  });

  it("sends only the new key to a new address", async () => {
    await create("https://api.example.com/v1");
    vi.mocked(fetch).mockClear();
    const res = await update({ endpoint: "https://other.example.com/v1", api_key: "next-key" });
    expect(res.status).toBe(200);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual(["https://other.example.com/v1/embeddings"]);
    expect(sentKeys()).toEqual(["Bearer next-key"]);
    expect(await service.getEmbeddingRuntimeConfig()).toMatchObject({ baseUrl: "https://other.example.com/v1", apiKey: "next-key" });
  });

  it.each([
    "https://api.example.com/openai/v1",
    "https://api.example.com:443/v2",
    "https://API.Example.COM/v2",
  ])("uses the saved key for %s, which is the same origin", async (endpoint) => {
    await create("https://api.example.com/v1");
    vi.mocked(fetch).mockClear();
    expect((await update({ endpoint })).status).toBe(200);
    expect(sentKeys()).toEqual(["Bearer secret-key"]);
    expect(await service.getEmbeddingRuntimeConfig()).toMatchObject({ baseUrl: endpoint, apiKey: "secret-key" });
  });

  it("changes nothing when the probe of a new address fails", async () => {
    await create("https://api.example.com/v1");
    const before = await read();
    vi.mocked(fetch).mockClear();
    vi.mocked(fetch).mockImplementation(async () => new Response("no", { status: 400 }));
    const res = await update({ endpoint: "http://10.0.0.5:8080/v1", api_key: "next-key" });
    expect(res.body.message).toMatch(/^EMBEDDING_PROVIDER_REJECTED/);
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toBe("http://10.0.0.5:8080/v1/embeddings");
    expect(await read()).toEqual(before);
    expect(before).toMatchObject({ enabled: true, endpoint: "https://api.example.com/v1" });
  });

  const leak = "secret-key MARKER";
  const answer = (body: string, status = 200) => async () => new Response(body, { status, statusText: leak });
  const failure = (name: string) => async () => {
    const e = new TypeError(leak, { cause: new Error(leak) });
    if (name === "AbortError") throw new DOMException(leak, name);
    throw e;
  };

  it.each([
    ["401", answer(leak, 401), "the provider refused the key (HTTP 401)"],
    ["403", answer(leak, 403), "the provider refused the key (HTTP 403)"],
    ["404", answer(leak, 404), "the model or the path of the address was not found (HTTP 404)"],
    ["400", answer(leak, 400), "the provider answered with HTTP 400"],
    ["503", answer(leak, 503), "the provider answered with HTTP 503"],
    ["network error", failure("TypeError"), "the address is not reachable"],
    ["time limit", failure("AbortError"), "the address did not answer in time"],
    ["wrong length", answer('{"data":[{"index":0,"embedding":[1,2]}]}'), "the answer has 2 dimensions, but 3 were asked"],
    ["no vectors", answer('{"data":[]}'), "the answer is not a list of vectors"],
    ["JSON null", answer("null"), "the answer is not a list of vectors"],
    ["no data field", answer(JSON.stringify({ note: leak })), "the answer is not a list of vectors"],
    ["no JSON", answer(leak), "the answer is not a list of vectors"],
  ])("tells why the probe failed: %s", async (_name, respond, reason) => {
    vi.mocked(fetch).mockImplementation(respond);
    const res = await create("https://api.example.com/v1");
    expect(res.body.message).toBe(`EMBEDDING_PROVIDER_REJECTED: embedding provider probe failed: ${reason}`);
    expect((await read()).configured).toBe(false);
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
