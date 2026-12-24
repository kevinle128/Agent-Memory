import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sessions = vi.hoisted(() => ({ states: new Map<string, unknown>() }));

vi.mock("../../session/store.js", () => ({
  getSessionStore: () => ({
    getForLastUser: (key: string) => {
      const state = sessions.states.get(key);
      return state && { state };
    },
    getBindingRepo: () => undefined,
  }),
}));
vi.mock("../../memory/bridge-telemetry.js", () => ({
  emitBridgeToolCallTelemetry: vi.fn(),
  emitBridgeRejectTelemetry: vi.fn(),
  emitSkillUsageTelemetry: vi.fn(),
  agentSourceFromSessionKey: (k: string) => k.split(":")[0],
}));

import type { AgentContext } from "../../injection/types.js";
import { SkillInjector } from "../../injection/injectors/skill-injector.js";
import type { CoreSkillConfig, ProxyConfig } from "../../types.js";
import { SkillCandidateProvider } from "../candidate-provider.js";
import { CoreSkillClient } from "../core-client.js";
import { createSkillBridgeHandler } from "../skill-bridge.js";

const coreSkill = { endpoint: "http://core.test", serviceToken: "t", serviceId: "default", timeoutMs: 1000 } as CoreSkillConfig;
const SESSION_ID = "sess-1";
const OWN = { skill_id: "skl-own", version: 1, name: "own-skill", description: "kept" };
const COPY = { skill_id: "skl-copy", version: 1, name: "machine-copy", description: "private" };

/**
 * Fake Core. It holds one skill of the agent and one copy synced from a
 * machine, and leaves the copy out of listing, search and list, as Core does.
 * It has no read by id: Core answers a read by id of a copy as not found to a
 * request without the user key of its owner or team admin, and the bridge adds
 * no user key.
 */
function fakeCore() {
  const routes: string[] = [];
  const fetcher = vi.fn(async (url: string, init: { body: string }) => {
    const route = new URL(url).pathname.replace("/v3/skill/", "");
    routes.push(route);
    const body = JSON.parse(init.body) as Record<string, unknown>;
    const view = {
      ...(body.project_hash ? { project_hash: body.project_hash } : {}),
      ...(body.scope_filter ? { scope_filter: body.scope_filter } : {}),
    };
    const answers: Record<string, unknown> = {
      listing: { mode: "full", listing: `<available_skills>\n- ${OWN.name}\n</available_skills>`, hits: [OWN], candidates: [OWN] },
      search: { items: [OWN] },
      list: { items: [OWN], total: 1 },
    };
    return Response.json({ code: 0, data: { ...(answers[route] as object), ...view } });
  });
  return { fetcher: fetcher as unknown as typeof fetch, routes };
}

beforeEach(() => {
  sessions.states.clear();
  sessions.states.set(`claude-code:${SESSION_ID}`, {
    status: "initialized",
    sessionInfo: { user_id: "u1", user_key: "key", team_id: "t1", agent_id: "a1", session_id: SESSION_ID, space_id: "space1" },
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("a skill copy synced from a machine", () => {
  it("is not injected into the list of available skills", async () => {
    const core = fakeCore();
    const context = {
      messages: [], tools: [], requestParams: {},
      metadata: {
        protocol: "anthropic", traceId: "t", keyId: "k", modelId: "m", stream: false, agentSource: "claude-code",
        custom: { session: { session_id: SESSION_ID, team_id: "t1", user_id: "u1", agent_id: "a1", space_id: "space1" } },
      },
    } as unknown as AgentContext;

    const blocks = await new SkillInjector({ coreSkill }, new CoreSkillClient(coreSkill, core.fetcher)).execute(context);

    expect(JSON.stringify(blocks)).toContain(OWN.name);
    expect(JSON.stringify(blocks)).not.toContain(COPY.name);
    expect(core.routes).toEqual(["listing"]);
  });

  it.each([
    ["listing", undefined],
    ["search", "how to build the release"],
  ])("is not a candidate for selection through %s", async (route, conversationQuery) => {
    const core = fakeCore();
    const provider = new SkillCandidateProvider(coreSkill, undefined, new CoreSkillClient(coreSkill, core.fetcher));

    const set = await provider.get({
      scope: { team_id: "t1", agent_id: "a1", space_id: "space1" },
      agentDetail: null, taskDetail: null, conversationQuery, maxCandidates: 10,
    });

    expect(set.candidates.map((c) => c.skill_id)).toEqual([OWN.skill_id]);
    expect(core.routes).toEqual([route]);
  });

  it("is not found by team search, also when the visible assets name it", async () => {
    const core = fakeCore();
    const app = new Hono();
    app.all("/skill-bridge/v3/skill/*", createSkillBridgeHandler(
      {
        coreSkill, tdai: { serviceId: "default", apiKey: "k" }, skillRuntime: { allowLlmWrite: true },
      } as unknown as ProxyConfig,
      {
        fetcher: core.fetcher,
        coreClient: new CoreSkillClient(coreSkill, core.fetcher),
        resolveVisibleSkillIds: async () => ({ ids: [OWN.skill_id, COPY.skill_id] }),
      },
    ));

    const response = await app.request("/skill-bridge/v3/skill/search", {
      method: "POST",
      headers: { "content-type": "application/json", "x-conversation-id": SESSION_ID, "x-tdai-service-id": "space1" },
      body: JSON.stringify({ query: "release" }),
    });
    const answer = (await response.json()) as { data: { items: Array<{ skill_id: string }> } };

    expect(answer.data.items.map((i) => i.skill_id)).toEqual([OWN.skill_id]);
    expect([...core.routes].sort()).toEqual(["list", "search"]);
  });
});
