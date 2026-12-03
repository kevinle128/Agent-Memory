/**
 * The Codex injection is kept for a whole session, so a block that is incomplete because a Core call
 * failed must not be kept: the failing injector returns no block and does not throw.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetFrozenInjectionsForTests } from "../../../common/codex-injection.js";
import { TdaiClient } from "../../../tdai/client.js";
import { makeConfig } from "../../../subscription-pool/__tests__/test-harness.js";
import { resolveCodexInjectionText, type CodexInjectionTextArgs } from "../codex.js";

const core = vi.hoisted(() => ({
  fail: false,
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
  config: makeConfig(), sessionInfo: { session_id: "s", team_id: "t", agent_id: "a" }, agentDetail: null, taskDetail: null,
  traceId: "t", keyId: "k", modelId: "m", isStream: true, agentSource: "codex", userId: "u", spaceId: "sp", sessionKey: "sess",
  turnSeq: 0, requestPath: "/codex/sp/responses", callerUserKey: null, freezeSessionId: "sess",
});

beforeEach(() => {
  resetFrozenInjectionsForTests();
  core.fail = false;
  core.cache.clear();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("injection that a Core failure left incomplete", () => {
  it("is not kept when the skill listing failed, and the next request keeps the complete one", async () => {
    core.fail = true;
    const first = await resolveCodexInjectionText(args());
    expect(first).not.toContain("deploy");

    core.fail = false;
    const second = await resolveCodexInjectionText(args());
    expect(second).toContain("deploy");

    core.fail = true;
    expect(await resolveCodexInjectionText(args())).toBe(second);
  });

  it("does not put a degraded block into the session hook cache, so the next request cannot freeze it", async () => {
    core.fail = true;
    const first = await resolveCodexInjectionText(args());
    expect(first).not.toContain("deploy");
    expect(core.cache.size).toBe(0);

    core.fail = false;
    const second = await resolveCodexInjectionText(args());
    expect(second).toContain("deploy");
    expect(core.cache.size).toBe(1);

    // The healthy block is cached and kept: a later Core failure changes nothing.
    core.fail = true;
    expect(await resolveCodexInjectionText(args())).toBe(second);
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
