import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import { handleV3MetaRoute } from "./v3-meta-router.js";

interface Reply {
  status: number;
  body: { code: number; message?: string; data?: any };
}

/** A device key (kind "device") is changed only by a system admin; an ordinary key keeps today's edit rights. */
describe("user-key/update on device keys", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let owner: { userId: string; key: string };
  let admin: { userId: string; key: string };

  async function makeUser(username: string, userType?: "system_admin") {
    const user = await store.createUser({ auth_provider: "local", external_id: username, username, user_type: userType });
    return { userId: user.user_id, key: (await store.getDefaultUserKey(user.user_id))!.key_value };
  }

  async function call(pathname: string, key: string, body: unknown): Promise<Reply> {
    let reply: Reply | undefined;
    await handleV3MetaRoute(
      { headers: { "x-tdai-service-id": "default", "x-tdai-user-key": key } } as unknown as http.IncomingMessage,
      {} as http.ServerResponse,
      pathname,
      "POST",
      async <T>() => body as T,
      (_res, status, payload) => { reply = { status, body: payload as Reply["body"] }; },
      { getMetadataService: () => service, logger: {} as never, getSupportedAgents: () => [] },
    );
    return reply!;
  }

  const FUTURE = "2027-06-01T00:00:00.000Z";
  const LATER = "2027-07-01T00:00:00.000Z";

  beforeEach(async () => {
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    owner = await makeUser("owner");
    admin = await makeUser("root", "system_admin");
  });
  afterEach(async () => { await store.close(); });

  const createKey = async (kind?: "device") => {
    // A device key is created by the system admin for the owner, the way the Panel does.
    const r = await call("/v3/meta/user-key/create", admin.key, { user_id: owner.userId, name: kind ? "paseo:mac" : "plain", expires_at: FUTURE, ...(kind ? { kind } : {}) });
    expect(r.body.code).toBe(0);
    return r.body.data as { key_id: string; key_value: string };
  };

  it("lets the owner change the expiry of an ordinary key, as before", async () => {
    const k = await createKey();
    const r = await call("/v3/meta/user-key/update", owner.key, { key_id: k.key_id, expires_at: LATER });
    expect(r.body.code).toBe(0);
    expect((await call("/v3/meta/user-key/update", owner.key, { key_id: k.key_id, expires_at: null })).body.code).toBe(0);
  });

  it("refuses the owner any change of expiry on a device key, including removing it", async () => {
    const k = await createKey("device");
    for (const expires_at of [LATER, null, "2020-01-01T00:00:00.000Z"]) {
      const r = await call("/v3/meta/user-key/update", owner.key, { key_id: k.key_id, expires_at });
      expect(r.body.code).not.toBe(0);
      expect(r.body.message).toMatch(/device key|permission/i);
    }
    const kept = await store.getUserKeyById(k.key_id);
    expect(kept?.expires_at).toBe(FUTURE);
  });

  it("refuses the owner to set or clear the device marker", async () => {
    const plain = await createKey();
    expect((await call("/v3/meta/user-key/update", owner.key, { key_id: plain.key_id, kind: "device" })).body.code).not.toBe(0);
  });

  it("lets the owner rename a device key but not change anything else", async () => {
    const k = await createKey("device");
    expect((await call("/v3/meta/user-key/update", owner.key, { key_id: k.key_id, name: "paseo:renamed" })).body.code).toBe(0);
    expect((await store.getUserKeyById(k.key_id))?.expires_at).toBe(FUTURE);
  });

  it("lets a system admin change the expiry of a device key", async () => {
    const k = await createKey("device");
    const r = await call("/v3/meta/user-key/update", admin.key, { key_id: k.key_id, expires_at: LATER });
    expect(r.body.code).toBe(0);
    expect((await store.getUserKeyById(k.key_id))?.expires_at).toBe(LATER);
  });

  describe("conditional update (backfill compare-and-set)", () => {
    const legacy = async (expires_at: string | null) => {
      const r = await call("/v3/meta/user-key/create", admin.key, { user_id: owner.userId, name: "paseo:old", ...(expires_at ? { expires_at } : {}) });
      return r.body.data as { key_id: string };
    };
    const cas = (keyId: string, over: Record<string, unknown> = {}) =>
      call("/v3/meta/user-key/update", admin.key, { key_id: keyId, kind: "device", if_user_id: owner.userId, if_expires_at: FUTURE, ...over });

    it("applies the marker and the expiry together when the key is unchanged", async () => {
      const k = await legacy(FUTURE);
      const r = await cas(k.key_id, { expires_at: LATER });
      expect(r.body.code).toBe(0);
      expect(await store.getUserKeyById(k.key_id)).toMatchObject({ expires_at: LATER });
      expect(JSON.parse((await store.getUserKeyById(k.key_id))!.metadata_json)).toMatchObject({ kind: "device" });
    });

    it("does nothing when a logout moved the expiry after the Panel read it", async () => {
      const k = await legacy(FUTURE);
      // Logout: the Panel sets the expiry to now.
      const NOW = "2026-12-07T00:00:00.000Z";
      expect((await call("/v3/meta/user-key/update", admin.key, { key_id: k.key_id, expires_at: NOW })).body.code).toBe(0);
      const r = await cas(k.key_id, { expires_at: LATER });
      expect(r.body.code).not.toBe(0);
      expect(r.body.message).toMatch(/conflict/i);
      const held = (await store.getUserKeyById(k.key_id))!;
      expect(held.expires_at).toBe(NOW);
      expect(JSON.parse(held.metadata_json || "{}").kind).toBeUndefined();
    });

    it("conflicts for another owner, and expects null to mean no expiry", async () => {
      const k = await legacy(null);
      expect((await cas(k.key_id, { if_user_id: admin.userId, if_expires_at: null })).body.code).not.toBe(0);
      expect((await cas(k.key_id, { if_expires_at: FUTURE })).body.code).not.toBe(0);
      expect((await cas(k.key_id, { if_expires_at: null, expires_at: LATER })).body.code).toBe(0);
    });

    it("conflicts for a revoked key and is for system admins only", async () => {
      const k = await legacy(FUTURE);
      const asOwner = await call("/v3/meta/user-key/update", owner.key, { key_id: k.key_id, name: "x", if_user_id: owner.userId, if_expires_at: FUTURE });
      expect(asOwner.body.code).not.toBe(0);
      await call("/v3/meta/user-key/revoke", admin.key, { key_id: k.key_id });
      expect((await cas(k.key_id)).body.code).not.toBe(0);
    });
  });

  it("shows the marker in the key's public view", async () => {
    const k = await createKey("device");
    const plain = await createKey();
    expect((await call("/v3/meta/user-key/get", admin.key, { key_id: k.key_id })).body.data.kind).toBe("device");
    expect((await call("/v3/meta/user-key/get", admin.key, { key_id: plain.key_id })).body.data.kind).toBeNull();
  });
});
