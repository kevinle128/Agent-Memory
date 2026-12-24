/**
 * The Codex injection is kept for a whole session, so a block that is incomplete because a Core call
 * failed must not be kept: the failing injector returns no block and does not throw.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { freezeInjection, getFrozenInjection, resetFrozenInjectionsForTests } from "../../../common/codex-injection.js";
import { markDegraded } from "../../../injection/degraded.js";
import { KnowledgeToolsInjector } from "../../../injection/injectors/knowledge-tools-injector.js";
import { resolveFixedAssetCtxs } from "../../../injection/injectors/tdai-fixed-asset.js";
import { TdaiProfileMemoryInjector } from "../../../injection/injectors/tdai-profile-memory-injector.js";
import { prewarmAll } from "../../../injection/prewarm.js";
import { HookRegistryImpl } from "../../../injection/registry.js";
import { CoreKnowledgeClient } from "../../../knowledge/core-client.js";
import { setMetadataClient, type MetadataClient } from "../../../meta/client.js";
import { TdaiClient } from "../../../tdai/client.js";
import { makeConfig } from "../../../subscription-pool/__tests__/test-harness.js";
import { resolveCodexInjectionText, type CodexInjectionTextArgs } from "../codex.js";

const core = vi.hoisted(() => ({
  fail: false,
  nonEmptyDegraded: false,
  /** The per-session hook cache of the pipeline: hook id to the cached blocks. */
  cache: new Map<string, unknown[]>(),
}));

vi.mock("../../../injection/index.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../injection/index.js")>();
  const { SkillInjector: Skill } = await import("../../../injection/injectors/skill-injector.js");
  const { OpenAIAdapter: Adapter } = await import("../../../injection/adapters/openai.js");
  const { InjectionPipeline: Pipeline } = await import("../../../injection/pipeline.js");
  const { HookRegistryImpl: Registry } = await import("../../../injection/registry.js");
  return {
    ...real,
    getInjectionPipeline: () => {
      const registry = new Registry();
      registry.register(new Skill({ coreSkill: {}, profileScopeMode: "legacy" } as never, {
        listListing: async () => {
          if (core.fail) throw new Error("core down");
          return { mode: "full", listing: "- name: deploy", hits: [{ skill_id: "s", version: 1, name: "deploy" }] };
        },
      } as never));
      if (core.nonEmptyDegraded) {
        registry.register({
          id: "partial-memory-hook",
          point: "system.suffix",
          priority: 200,
          description: "emits a non-empty fallback block when degraded",
          cacheStrategy: "session_init",
          execute: async (ctx) => {
            if (core.fail) {
              markDegraded(ctx);
              return [{ type: "text", content: "FALLBACK_GUIDE", metadata: { source: "partial-memory-hook" } }];
            }
            return [{ type: "text", content: "FULL_MEMORY", metadata: { source: "partial-memory-hook" } }];
          },
        });
      }
      const hookCacheRepo = {
        put: (_s: string, _u: string, _a: string, _sid: string, id: string, blocks: unknown[]) => { core.cache.set(id, blocks); },
        putMany: () => undefined,
        get: async (_s: string, _u: string, _a: string, _sid: string, id: string) => core.cache.get(id) ?? null,
        getAllForSession: async () => [],
        clearBySession: () => core.cache.clear(),
      };
      return new Pipeline(registry, new Map([["openai", new Adapter()]]), { hookCacheRepo: hookCacheRepo as never });
    },
  };
});

const args = (): CodexInjectionTextArgs => ({
  config: makeConfig(), sessionInfo: { session_id: "s", team_id: "t", agent_id: "a" },
  agentDetail: { id: "a", name: "Agent" } as never, taskDetail: null,
  traceId: "t", keyId: "k", modelId: "m", isStream: true, agentSource: "codex", userId: "u", spaceId: "sp", sessionKey: "sess",
  turnSeq: 0, requestPath: "/codex/sp/responses", callerUserKey: null, freezeSessionId: "sess",
});

beforeEach(() => {
  resetFrozenInjectionsForTests();
  core.fail = false;
  core.nonEmptyDegraded = false;
  core.cache.clear();
  setMetadataClient(null);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("injection that a Core failure left incomplete", () => {
  it("is not kept when the skill listing failed even with non-empty session context, and the next request keeps the complete one", async () => {
    core.fail = true;
    const first = await resolveCodexInjectionText(args());
    expect(first).toContain("Agent");
    expect(first).not.toContain("deploy");

    core.fail = false;
    const second = await resolveCodexInjectionText(args());
    expect(second).toContain("deploy");

    core.fail = true;
    expect(await resolveCodexInjectionText(args())).toBe(second);
  });

  it("does not put a non-empty degraded block into the session hook cache, so the next request cannot freeze it", async () => {
    core.nonEmptyDegraded = true;
    core.fail = true;
    const first = await resolveCodexInjectionText(args());
    expect(first).toContain("FALLBACK_GUIDE");
    expect(core.cache.size).toBe(0);

    core.fail = false;
    const second = await resolveCodexInjectionText(args());
    expect(second).toContain("FULL_MEMORY");
    expect(second).toContain("deploy");
    expect(core.cache.size).toBe(2);

    // The healthy block is cached and kept: a later Core failure changes nothing.
    core.fail = true;
    expect(await resolveCodexInjectionText(args())).toBe(second);
  });

  it("marks degraded when CoreKnowledgeClient fails on a cold cache", async () => {
    const client = new CoreKnowledgeClient(
      { endpoint: "http://core.test", serviceToken: "svc", serviceId: "sp", timeoutMs: 1000 },
      async () => new Response("down", { status: 503 }),
    );
    const injector = new KnowledgeToolsInjector({ coreSkill: { endpoint: "http://core.test", serviceToken: "svc", serviceId: "sp", timeoutMs: 1000 } }, client);
    const hookReport = { failed: 0, degraded: 0 };
    const blocks = await injector.execute({
      messages: [], tools: [], requestParams: {},
      metadata: {
        protocol: "openai", traceId: "t", keyId: "k", modelId: "m", stream: true, agentSource: "codex",
        custom: { session: { team_id: "t1", agent_id: "a1", space_id: "sp" }, hookReport },
      },
    });
    expect(blocks).toEqual([]);
    expect(hookReport.degraded).toBe(1);
  });

  it("returns empty blocks from TdaiProfileMemoryInjector.prewarm when fixed-asset lookup degrades", async () => {
    setMetadataClient({
      getAgentFixedAssets: async () => { throw new Error("timeout"); },
    } as unknown as MetadataClient);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }));
    const injector = new TdaiProfileMemoryInjector(
      { enabled: true, endpoint: "http://core.test", apiKey: "", serviceId: "sp", writeL0: false, recallL1: false, injectL2L3: true, l1Limit: 5, l2Limit: 20, timeoutMs: 1000 } as never,
      { endpoint: "http://core.test", serviceToken: "svc", serviceId: "sp", timeoutMs: 1000 },
    );
    const blocks = await injector.prewarm({
      keyId: "codex:s1", agentSource: "codex", userId: "u1", spaceId: "sp",
      sessionInfo: { session_id: "s1", team_id: "t1", agent_id: "a1", user_id: "u1", user_key: "uk1", space_id: "sp" },
    });
    expect(blocks).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("does not cache degraded fixed-asset fallback in ctx and marks transient getAgent errors degraded", async () => {
    const hookReport = { failed: 0, degraded: 0 };
    const ctx = {
      messages: [], tools: [], requestParams: {},
      metadata: { protocol: "openai" as const, traceId: "t", keyId: "k", modelId: "m", stream: true, custom: { hookReport } },
    };
    const identity = { teamId: "t1", userId: "u1", agentId: "a1" };
    const mc = {
      getAgentFixedAssets: async () => ({
        agent: { agent_id: "a1", team_id: "t1" },
        items: [{ asset_type: "chat_memory", asset_id: "chat_memory-t1-agt2", name: "other" }],
        total: 1,
      }),
      getAgent: async () => { throw new Error("HTTP 503"); },
    } as unknown as MetadataClient;

    await resolveFixedAssetCtxs(ctx, identity, mc);
    expect(hookReport.degraded).toBe(1);
    // Second call on same ctx must not hit a cached degraded fallback.
    await resolveFixedAssetCtxs(ctx, identity, mc);
    expect(hookReport.degraded).toBe(2);
  });

  it("clears frozen Codex injections on prewarmAll(clearBefore) even with zero cached hooks and empty input.spaceId", async () => {
    const key = "codex\0sp1\0u1\0s1\0t1\0a1\0";
    freezeInjection(key, "OLD");
    expect(getFrozenInjection(key)).toBe("OLD");
    const registry = new HookRegistryImpl();
    await prewarmAll(
      registry,
      { clearBySession: async () => undefined, putMany: async () => undefined } as never,
      { keyId: "codex:s1", agentSource: "codex", userId: "u1", spaceId: "", sessionInfo: { session_id: "s1", space_id: "sp1" } },
      { clearBefore: true },
    );
    expect(getFrozenInjection(key)).toBeUndefined();
  });

  it("counts a failed memory read, which the client answers as an empty result", async () => {
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    const client = new TdaiClient({
      enabled: true, endpoint: "http://core.test", apiKey: "", serviceId: "sp", writeL0: false, recallL1: false,
      injectL2L3: true, l1Limit: 5, l2Limit: 20, timeoutMs: 1000,
    } as never);
    expect(await client.readL3ForCtx({ teamId: "t", userId: "u", agentId: "a", agentName: "n" })).toBeNull();
    expect(client.readFailures).toBe(1);
    vi.unstubAllGlobals();
  });
});
