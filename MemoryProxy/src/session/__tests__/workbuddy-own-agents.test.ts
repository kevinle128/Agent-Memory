/**
 * WorkBuddy lists the caller's own agents, as the other clients do. The tests use the entry of the
 * two WorkBuddy routes and the real MetadataClient, so they see what the Proxy sends to Core.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stageSessionInitOrchestrate } from "../../pipeline/stages/session-init-orchestrate.js";
import { getSessionStore } from "../store.js";

const AGENTS = [
  { agent_id: "agt-mine", team_id: "tm-1", owner_user_id: "usr-me", name: "Mine" },
  { agent_id: "agt-other", team_id: "tm-1", owner_user_id: "usr-other", name: "Other" },
];

let agentListBodies: Array<Record<string, unknown>>;
let coreCount = 0;

function fakeCore() {
  return async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    const page = (items: unknown[]) => Response.json({ code: 0, data: { items, total: items.length } });
    if (path === "/v3/meta/team/list") return page([{ team_id: "tm-1", name: "Team" }]);
    if (path === "/v3/meta/agent/list") {
      agentListBodies.push(body);
      // Core applies owner_user_id together with team_id (both metadata stores).
      return page(AGENTS.filter((a) => !body.owner_user_id || a.owner_user_id === body.owner_user_id));
    }
    if (path === "/v3/meta/task/list") return page([{ task_id: "tk-1", team_id: "tm-1", title: "Task" }]);
    if (path === "/v3/meta/agent/get") {
      return Response.json({ code: 0, data: AGENTS.find((a) => a.agent_id === body.agent_id) });
    }
    if (path === "/v3/meta/task/get") return Response.json({ code: 0, data: { task_id: "tk-1", title: "Task" } });
    return Response.json({ code: 0, data: null });
  };
}

/** The arguments that the runners give: `codex` state for the Responses route, `workbuddy` for chat. */
function start(source: "codex" | "workbuddy", agentId: string, onMismatch: "form" | "bypass") {
  return stageSessionInitOrchestrate({
    agentSourceForState: source,
    compositeKeyOverride: `${source}:s1`,
    sessionKey: "s1",
    userId: "usr-me",
    spaceId: "default",
    config: {
      // A new endpoint for each call gives a new client, which takes the stubbed fetch.
      coreSkill: { endpoint: `http://core-${coreCount++}.test`, serviceToken: "t", timeoutMs: 1000 },
      sessionInit: {
        enabled: true,
        maxRetries: 3,
        defaultTaskId: "default",
        headerAutoSelect: {
          enabled: true,
          teamHeader: "x-team-id",
          agentHeader: "x-agent-id",
          taskHeader: "x-task-id",
          onMismatch,
        },
      },
    } as never,
    kernelUserKey: "sk-user",
    headers: { "x-team-id": "tm-1", "x-agent-id": agentId, "x-task-id": "tk-1" },
    synthesizeMessages: () => [],
    recoveryMessages: [],
    buildRecoverInitResult: () => ({}),
    buildReqCtx: () => ({ stream: false, modelId: "m" }),
    buildInterceptResponse: () => new Response("form"),
  });
}

beforeEach(() => {
  agentListBodies = [];
  vi.stubGlobal("fetch", fakeCore());
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(["codex", "workbuddy"] as const)("WorkBuddy session start (%s state)", (source) => {
  it("registers the caller's own agent from the headers", async () => {
    const { initResult } = await start(source, "agt-mine", "form");

    expect(initResult?.sessionInfo).toMatchObject({ agent_id: "agt-mine", user_id: "usr-me" });
    expect(getSessionStore().getForLastUser(`${source}:s1`)?.state).toMatchObject({ sessionInfo: { agent_id: "agt-mine" } });
  });

  it.each(["form", "bypass"] as const)(
    "does not register an agent outside the caller's own list (onMismatch %s)",
    async (onMismatch) => {
      const { initResult } = await start(source, "agt-other", onMismatch);

      expect(agentListBodies.length).toBeGreaterThan(0);
      expect(agentListBodies.every((b) => b.owner_user_id === "usr-me")).toBe(true);
      expect(initResult?.sessionInfo ?? null).toBeNull();
      const state = getSessionStore().getForLastUser(`${source}:s1`)?.state;
      expect(state?.sessionInfo ?? null).toBeNull();
      expect(state?.cachedTeams?.flatMap((t) => t.agents.map((a) => a.agent_id))).toEqual(["agt-mine"]);
    },
  );
});
