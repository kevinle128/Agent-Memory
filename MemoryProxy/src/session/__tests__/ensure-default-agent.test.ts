/**
 * A user who owns no active agent in a team gets the default agent from the Panel while session
 * init runs, and init then continues on the real agent list. The Panel being unset or unreachable
 * keeps the old bypass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSessionInit as handleClaudeCode } from "../claude-code/init.js";
import { handleSessionInit as handleCodeBuddy } from "../codebuddy/init.js";
import { MetadataClient } from "../../meta/client.js";
import { __resetSessionStoreForTests, getSessionStore } from "../store.js";
import type { SessionInitConfig } from "../../types.js";

const PANEL = "http://memory-hub.test:8125";
const reqCtx = { stream: false, modelId: "m" };
const messages = [{ role: "user", content: "hello" }];

let agentsByTeam: Record<string, string[]>;
let ensureCalls: Array<{ panelBaseUrl: string; teamId: string }>;
let ensureImpl: (teamId: string) => Promise<string>;

function fakeClient(teams = ["tm-1"]): MetadataClient {
  return {
    listTeams: async () => teams.map((t) => ({ team_id: t, name: t })),
    listAgents: async (teamId: string) =>
      (agentsByTeam[teamId] ?? []).map((a) => ({ agent_id: a, team_id: teamId, name: a })),
    listTasks: async (teamId: string) => [{ task_id: "tk-1", team_id: teamId, title: "Task" }],
    getAgent: async (id: string) => ({ agent_id: id, team_id: "tm-1", name: id }),
    getTask: async (id: string) => ({ task_id: id, team_id: "tm-1", title: id }),
    getUserSessionDefault: async () => null,
    appendParticipationLog: async () => undefined,
    ensureDefaultAgent: async (panelBaseUrl: string, teamId: string) => {
      ensureCalls.push({ panelBaseUrl, teamId });
      return ensureImpl(teamId);
    },
  } as unknown as MetadataClient;
}

function config(extra: Partial<SessionInitConfig> = {}): SessionInitConfig {
  return { enabled: true, maxRetries: 3, skipAssetConfirm: true, panelBaseUrl: PANEL, ...extra };
}

const provisioningCreatesAgent = async (teamId: string) => {
  agentsByTeam[teamId] = ["agt-new"];
  return "agt-new";
};

const flows = [
  {
    name: "claude-code",
    key: "claude-code:s1",
    run: (client: MetadataClient, cfg: SessionInitConfig) =>
      handleClaudeCode("s1", "usr-1", messages, cfg, getSessionStore(), reqCtx, client, "sk-user", "default"),
  },
  {
    name: "codebuddy",
    key: "codebuddy:s1",
    run: (client: MetadataClient, cfg: SessionInitConfig) =>
      handleCodeBuddy("s1", "usr-1", messages, cfg, getSessionStore(), reqCtx, client, "sk-user", "default"),
  },
  {
    // Codex and WorkBuddy reuse the CodeBuddy state machine under their own source name.
    name: "codex",
    key: "codex:s1",
    run: (client: MetadataClient, cfg: SessionInitConfig) =>
      handleCodeBuddy("s1", "usr-1", messages, cfg, getSessionStore(), reqCtx, client, "sk-user", "default", undefined, "codex"),
  },
];

beforeEach(() => {
  __resetSessionStoreForTests();
  agentsByTeam = { "tm-1": [] };
  ensureCalls = [];
  ensureImpl = provisioningCreatesAgent;
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
});
afterEach(() => vi.restoreAllMocks());

describe.each(flows)("session init ($name)", ({ key, run }) => {
  it("provisions the default agent for a user with no agent and registers the session", async () => {
    const result = await run(fakeClient(), config());

    expect(ensureCalls).toEqual([{ panelBaseUrl: PANEL, teamId: "tm-1" }]);
    expect(result.bypassed).not.toBe(true);
    expect(getSessionStore().getForLastUser(key)?.state).toMatchObject({
      status: "initialized",
      sessionInfo: { agent_id: "agt-new", team_id: "tm-1" },
    });
  });

  it("does not call the Panel when the user already owns an agent", async () => {
    agentsByTeam["tm-1"] = ["agt-own"];
    await run(fakeClient(), config());

    expect(ensureCalls).toHaveLength(0);
    expect(getSessionStore().getForLastUser(key)?.state).toMatchObject({ sessionInfo: { agent_id: "agt-own" } });
  });

  it("bypasses as before when the Panel is unreachable", async () => {
    ensureImpl = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const result = await run(fakeClient(), config());

    expect(ensureCalls).toHaveLength(1);
    expect(result.bypassed).toBe(true);
    expect(getSessionStore().getForLastUser(key)?.state).toMatchObject({ status: "initialized", bypassed: true });
  });

  it("bypasses without calling the Panel when panelBaseUrl is unset", async () => {
    const result = await run(fakeClient(), config({ panelBaseUrl: undefined }));

    expect(ensureCalls).toHaveLength(0);
    expect(result.bypassed).toBe(true);
  });

  it("bypasses when the user has no team", async () => {
    const result = await run(fakeClient([]), config());

    expect(ensureCalls).toHaveLength(0);
    expect(result.bypassed).toBe(true);
  });

  it("provisions only the picked team when the user has several", async () => {
    agentsByTeam = { "tm-1": [], "tm-2": [] };
    const store = getSessionStore();
    const client = fakeClient(["tm-1", "tm-2"]);
    const first = await run(client, config());
    expect(first.intercepted).toBe(true);
    expect(ensureCalls).toHaveLength(0);

    const state = store.getForLastUser(key)!.state;
    expect(state.status).toBe("pending_team_select");
    // Answer the team question the way each client's form does: by the team name.
    const answer = [{ role: "user", content: "tm-2" }];
    const second = key.startsWith("claude-code")
      ? await handleClaudeCode("s1", "usr-1", answer, config(), store, reqCtx, client, "sk-user", "default")
      : await handleCodeBuddy("s1", "usr-1", answer, config(), store, reqCtx, client, "sk-user", "default", undefined, key.split(":")[0]);

    expect(second.bypassed).not.toBe(true);
    expect(ensureCalls).toEqual([{ panelBaseUrl: PANEL, teamId: "tm-2" }]);
  });
});

describe.each(["codex", "workbuddy", "codebuddy"])("preset team without an agent (%s)", (source) => {
  const preset = { teamId: "tm-1" };
  const presetConfig = () =>
    config({ headerAutoSelect: { enabled: true, teamHeader: "x-team-id", agentHeader: "x-agent-id", taskHeader: "x-task-id", onMismatch: "form" } });
  const run = (client: MetadataClient) =>
    handleCodeBuddy("s1", "usr-1", messages, presetConfig(), getSessionStore(), reqCtx, client, "sk-user", "default", preset, source);

  it("registers with the provisioned single agent instead of showing a one-option agent form", async () => {
    agentsByTeam = { "tm-1": [], "tm-2": ["agt-a", "agt-b"] };
    // Split-stage clients cannot render a one-option agent form; codebuddy lists the agent in its own form.
    const result = await run(fakeClient(["tm-1", "tm-2"]));

    expect(ensureCalls).toEqual([{ panelBaseUrl: PANEL, teamId: "tm-1" }]);
    if (source === "codebuddy") {
      expect(result.intercepted).toBe(true);
      return;
    }
    expect(result.intercepted).toBe(false);
    expect(result.bypassed).not.toBe(true);
    expect(getSessionStore().getForLastUser(`${source}:s1`)?.state).toMatchObject({
      status: "initialized",
      sessionInfo: { agent_id: "agt-new", team_id: "tm-1" },
    });
  });

  it("bypasses the preset team when provisioning fails, even if another team has agents", async () => {
    agentsByTeam = { "tm-1": [], "tm-2": ["agt-a", "agt-b"] };
    ensureImpl = async () => {
      throw new Error("panel down");
    };
    const result = await run(fakeClient(["tm-1", "tm-2"]));

    expect(result.intercepted).toBe(false);
    expect(result.bypassed).toBe(true);
    expect(getSessionStore().getForLastUser(`${source}:s1`)?.state).toMatchObject({ status: "initialized", bypassed: true });
  });
});

describe("concurrent sessions of one user", () => {
  it("share one Panel call per team", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ensureImpl = async (teamId) => {
      await gate;
      return provisioningCreatesAgent(teamId);
    };
    const client = fakeClient();
    const store = getSessionStore();
    const a = handleClaudeCode("s-a", "usr-1", messages, config(), store, reqCtx, client, "sk-user", "default");
    const b = handleCodeBuddy("s-b", "usr-1", messages, config(), store, reqCtx, client, "sk-user", "default");
    await vi.waitFor(() => expect(ensureCalls.length).toBeGreaterThan(0));
    release();
    const [ra, rb] = await Promise.all([a, b]);

    expect(ensureCalls).toHaveLength(1);
    expect(ra.bypassed).not.toBe(true);
    expect(rb.bypassed).not.toBe(true);
  });
});

describe("MetadataClient.ensureDefaultAgent", () => {
  const make = (fetcher: typeof fetch) =>
    new MetadataClient({ endpoint: "http://core", serviceToken: "svc", timeoutMs: 1500 }, "default", "sk-user", fetcher);
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it("posts the team with the user's own key and no service token", async () => {
    const fetcher = vi.fn(async () => reply(200, { code: 0, data: { agent_id: "agt-1" } }));
    const id = await make(fetcher as unknown as typeof fetch).ensureDefaultAgent(`${PANEL}/`, "tm-1", 1000);

    expect(id).toBe("agt-1");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${PANEL}/api/v1/meta/agent/ensure-default`);
    expect(init.headers).toMatchObject({ "x-tdai-user-key": "sk-user", "x-tdai-service-id": "default" });
    expect(init.headers).not.toHaveProperty("Authorization");
    expect(JSON.parse(init.body as string)).toEqual({ team_id: "tm-1" });
  });

  it("throws on a non-200 answer", async () => {
    const fetcher = vi.fn(async () => reply(403, { code: 403 }));
    await expect(make(fetcher as unknown as typeof fetch).ensureDefaultAgent(PANEL, "tm-1", 1000)).rejects.toThrow("HTTP 403");
  });
});
