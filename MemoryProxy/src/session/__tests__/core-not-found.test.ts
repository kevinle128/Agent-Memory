/**
 * Core answers 404 for an agent or a task that is deleted, and for one of a team that the person may not read. These
 * tests run the real metadata client on such an answer through the session rebuild, the memory injection and the
 * session refresh.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BindingRepo, SessionBinding } from "../../db/binding-repo.js";
import type { SessionRepo } from "../../db/sessionRepo.js";
import { DEFAULT_CONFIG } from "../../config.js";
import { resolveFixedAssetCtxs } from "../../injection/injectors/tdai-fixed-asset.js";
import type { AgentContext } from "../../injection/types.js";
import { MetadataClient, setMetadataClient } from "../../meta/client.js";
import { refreshSessionCache } from "../../routes/session-refresh.js";
import type { TdaiIdentity } from "../../tdai/types.js";
import { __resetSessionStoreForTests, getSessionStore, SessionStore } from "../store.js";

const KEY = "claude-code:s1";
const IDENTITY = { userId: "u1", agentSource: "claude-code", sessionId: "s1", spaceId: "sp" };
const CORE = { endpoint: "http://core.invalid", serviceToken: "t", timeoutMs: 1000 };

/** A client whose Core answers 404 for the given routes, and `data` for the others. */
function clientWhere(missing: string[], data: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const client = new MetadataClient(CORE, "sp", "key", (async (url: string) => {
    const route = url.slice(`${CORE.endpoint}/v3/meta/`.length);
    asked.push(route);
    if (missing.includes(route)) {
      return new Response(JSON.stringify({ code: 404, message: "agent_not_found: not found" }), { status: 404 });
    }
    return new Response(JSON.stringify({ code: 0, data: data[route] }), { status: 200 });
  }) as typeof fetch);
  return { client, asked };
}

afterEach(() => {
  setMetadataClient(null);
  __resetSessionStoreForTests();
  vi.restoreAllMocks();
});

describe("session rebuild", () => {
  it("removes the binding and lets session start run again", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const binding: SessionBinding = { outcome: "initialized", userId: "u1", teamId: "team-a", agentId: "agt-1", taskId: "task-1" };
    const bindings = {
      getOwnBinding: vi.fn(async () => null),
      putOwnBinding: vi.fn(async () => {}),
      keepOwnBinding: vi.fn(async () => {}),
      deleteOwnBinding: vi.fn(async () => {}),
      touchOwnBinding: vi.fn(async () => {}),
      getBinding: vi.fn(async () => binding),
      putBinding: vi.fn(async () => {}),
      deleteBinding: vi.fn(async () => {}),
      touchLastSeen: vi.fn(async () => {}),
    };
    const repo = { upsert: vi.fn(async () => {}), getBySessionId: vi.fn(async () => null), deleteBySessionId: vi.fn(), loadAllInitialized: vi.fn(async () => []) };
    const store = new SessionStore(30 * 60_000, repo as unknown as SessionRepo, bindings as unknown as BindingRepo);

    const state = await store.getOrRecover(KEY, IDENTITY, { metadataClient: clientWhere(["agent/get", "task/get"]).client });

    expect(state).toBeUndefined();
    expect(bindings.deleteBinding).toHaveBeenCalledWith("sp", "s1");
    expect(bindings.putBinding).not.toHaveBeenCalled();
  });
});

describe("memory injection", () => {
  const identity = { teamId: "team-a", userId: "u1", agentId: "agt-own" } as TdaiIdentity;
  const request = () => ({ metadata: { custom: { hookReport: { failed: 0, degraded: 0 } } } }) as unknown as AgentContext;
  const degraded = (ctx: AgentContext) => (ctx.metadata.custom as { hookReport: { degraded: number } }).hookReport.degraded;
  const bindingsOfOwnAgent = {
    "agent-fixed-asset/list-with-detail": {
      agent: { agent_id: "agt-own", team_id: "team-a", owner_user_id: "u1" },
      items: [{ asset_id: "chat_memory-team-a-agt-peer", asset_type: "chat_memory", name: "peer" }],
      total: 1,
    },
  };

  it("skips the memory of another agent that agent/get does not find, without a degraded request", async () => {
    const { client, asked } = clientWhere(["agent/get"], bindingsOfOwnAgent);
    const ctx = request();

    const agents = await resolveFixedAssetCtxs(ctx, identity, client);

    expect(agents.map((a) => a.agentId)).toEqual(["agt-own"]);
    expect(degraded(ctx)).toBe(0);
    await resolveFixedAssetCtxs(ctx, identity, client);
    expect(asked).toEqual(["agent-fixed-asset/list-with-detail", "agent/get"]);
  });

  it("goes on with the own memory, degraded and not cached, when the own agent is deleted or its team was left", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { client, asked } = clientWhere(["agent-fixed-asset/list-with-detail"]);
    const ctx = request();

    const agents = await resolveFixedAssetCtxs(ctx, identity, client);

    expect(agents).toEqual([{ teamId: "team-a", userId: "u1", agentId: "agt-own", agentName: "agt-own", isSelf: true }]);
    expect(degraded(ctx)).toBe(1);
    await resolveFixedAssetCtxs(ctx, identity, client);
    expect(asked).toHaveLength(2);
  });
});

describe("session refresh", () => {
  it("goes on and keeps the details that the session has", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    setMetadataClient(clientWhere(["agent/get", "task/get"]).client);
    const agentDetail = { id: "agt-1", name: "a", prompt: "stored prompt" };
    const taskDetail = { id: "task-1", name: "t" };
    await getSessionStore().forUser("u1", "sp").set(KEY, {
      status: "initialized", keyId: "s1", startedAt: Date.now(), attemptCount: 1, userId: "u1",
      sessionInfo: { session_id: "s1", team_id: "team-a", agent_id: "agt-1", task_id: "task-1", user_id: "u1", space_id: "sp", user_key: "key" },
      agentDetail, taskDetail,
    });

    const result = await refreshSessionCache({
      userId: "u1", sessionKey: "s1", agentSource: "claude-code", spaceId: "sp", callerUserKey: "key",
      config: { ...DEFAULT_CONFIG, coreSkill: { ...DEFAULT_CONFIG.coreSkill, ...CORE }, injection: { ...DEFAULT_CONFIG.injection, enabled: false } },
    });

    expect(result).toMatchObject({ success: true, agentRefreshed: false, taskRefreshed: false });
    expect(getSessionStore().getForLastUser(KEY)?.state).toMatchObject({ agentDetail, taskDetail });
  });
});
