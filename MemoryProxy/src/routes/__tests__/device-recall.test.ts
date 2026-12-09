import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyUserKey = vi.hoisted(() => vi.fn());
const searchL1InCtxs = vi.hoisted(() => vi.fn());
const resolveMemoryCtxs = vi.hoisted(() => vi.fn());
const fetchTeamsAndAgents = vi.hoisted(() => vi.fn());
const getUserSessionDefault = vi.hoisted(() => vi.fn());
const writeRecallLog = vi.hoisted(() => vi.fn());

vi.mock("../../auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auth.js")>()),
  verifyUserKey: (...args: unknown[]) => verifyUserKey(...args),
}));
vi.mock("../../tdai/l1-recall.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tdai/l1-recall.js")>()),
  searchL1InCtxs: (...args: unknown[]) => searchL1InCtxs(...args),
}));
vi.mock("../../memory/memory-bridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../memory/memory-bridge.js")>()),
  resolveMemoryCtxs: (...args: unknown[]) => resolveMemoryCtxs(...args),
}));
vi.mock("../../session/claude-code/init.js", () => ({
  fetchTeamsAndAgents: (...args: unknown[]) => fetchTeamsAndAgents(...args),
}));
vi.mock("../../meta/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../meta/client.js")>()),
  getMetadataClient: () => ({ getUserSessionDefault }),
}));
vi.mock("../../tdai/client.js", () => ({ buildTdaiClientForRequest: () => ({}) }));
vi.mock("../../db/hook-recall-log.js", () => ({ writeRecallLog: (...args: unknown[]) => writeRecallLog(...args) }));

import { createDeviceRecallHandler } from "../device-recall.js";
import type { ProxyConfig } from "../../types.js";

const config = {
  hookRecall: { enabled: true, allowAgentIds: [], allowUserIds: ["user-1"], topK: 3, minScore: 0.5, maxTokens: 500, timeoutMs: 1500 },
  sessionInit: { defaultTaskId: "default" },
  coreSkill: { serviceId: "sp" },
} as unknown as ProxyConfig;

const teams = [{ team_id: "team-1", team_name: "T", agents: [{ agent_id: "agt-1", agent_name: "A" }], tasks: [] }];
const REMOTE = "https://git.example.com/org/repo.git";
// The project hash of REMOTE, as the proxy computes it for every recall.
const projectHash = async () =>
  (await import("../../project-scope/project-key.js")).buildProjectIdentity({ gitRemote: REMOTE, deviceId: "dev-1" }).projectHash;

const body = (over: Record<string, unknown> = {}) => ({
  tool: "claude",
  session_id: "sess-1",
  prompt: "how do I deploy this",
  cwd: "/work/repo",
  git_remote: REMOTE,
  device_id: "dev-1",
  ...over,
});

function post(payload: unknown, headers: Record<string, string> = {}) {
  const app = new Hono();
  app.post("/v1/devices/recall", (c) => createDeviceRecallHandler(config)(c));
  return app.request("/v1/devices/recall", {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-user-key": "device-key", "x-tdai-service-id": "sp", ...headers },
    body: JSON.stringify(payload),
  });
}

beforeEach(async () => {
  for (const mock of [verifyUserKey, searchL1InCtxs, resolveMemoryCtxs, fetchTeamsAndAgents, getUserSessionDefault, writeRecallLog]) mock.mockReset();
  verifyUserKey.mockResolvedValue({ userId: "user-1", rejected: false });
  fetchTeamsAndAgents.mockResolvedValue({ teams });
  getUserSessionDefault.mockResolvedValue({ team_id: "team-1", agent_id: "agt-1", task_id: "default" });
  resolveMemoryCtxs.mockResolvedValue([{ teamId: "team-1", userId: "user-1", agentId: "agt-1", agentName: "A", isSelf: true }]);
  searchL1InCtxs.mockResolvedValue([
    { id: "m1", content: "deploys use the blue pipeline", type: "instruction", score: 0.9, projectHash: await projectHash(), fromAgentId: "agt-1", fromAgentName: "A", isSelf: true },
    { id: "m2", content: "other project fact", type: "episodic", score: 0.9, projectHash: "other", fromAgentId: "agt-1", fromAgentName: "A", isSelf: true },
    { id: "m3", content: "weak fact", type: "episodic", score: 0.1, projectHash: await projectHash(), fromAgentId: "agt-1", fromAgentName: "A", isSelf: true },
  ]);
});

describe("POST /v1/devices/recall", () => {
  it.each(["claude", "codex", "agy"])("answers the recall block for %s without a registered session", async (tool) => {
    const res = await post(body({ tool }));
    expect(res.status).toBe(200);
    const { text } = (await res.json()) as { text: string };
    expect(text).toContain("<tdai_recalled_l1_memories>");
    expect(text).toContain("deploys use the blue pipeline");
    expect(text).not.toContain("other project fact");
    expect(text).not.toContain("weak fact");
    expect(resolveMemoryCtxs).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ user_id: "user-1", team_id: "team-1", agent_id: "agt-1", user_key: "device-key", space_id: "sp" }),
      expect.any(String),
    );
    expect(searchL1InCtxs.mock.calls[0]?.[2]).toBe("how do I deploy this");
  });

  it("answers 204 and searches nothing when the user has no default agent", async () => {
    getUserSessionDefault.mockResolvedValue(null);
    expect((await post(body())).status).toBe(204);
    expect(searchL1InCtxs).not.toHaveBeenCalled();
  });

  it("answers 204 when the request names no project", async () => {
    expect((await post(body({ git_remote: undefined, git_toplevel: undefined }))).status).toBe(204);
    expect(searchL1InCtxs).not.toHaveBeenCalled();
  });

  it("answers 204 when the search finds nothing for this project", async () => {
    searchL1InCtxs.mockResolvedValue([]);
    expect((await post(body())).status).toBe(204);
  });

  it("answers 204 when recall is off or the user is not allowed", async () => {
    verifyUserKey.mockResolvedValue({ userId: "user-2", rejected: false });
    expect((await post(body())).status).toBe(204);
    expect(searchL1InCtxs).not.toHaveBeenCalled();
  });

  it("answers 204 when the search fails", async () => {
    searchL1InCtxs.mockRejectedValue(new Error("core down"));
    expect((await post(body())).status).toBe(204);
  });

  it("refuses a key that Core refuses, and says so when Core is down", async () => {
    verifyUserKey.mockResolvedValueOnce({ userId: "", rejected: true, rejectReason: "invalid user_key" });
    expect((await post(body())).status).toBe(401);
    verifyUserKey.mockResolvedValueOnce({ userId: "", rejected: true, rejectReason: "timeout", unavailable: true });
    expect((await post(body())).status).toBe(503);
  });

  it.each([
    { tool: "gemini" },
    { prompt: "" },
    { prompt: 5 },
    { session_id: "" },
    { prompt: "x".repeat(20_001) },
  ])("refuses a bad body %j", async (over) => {
    expect((await post(body(over))).status).toBe(400);
    expect(searchL1InCtxs).not.toHaveBeenCalled();
  });

  it("logs a recall the way the hook route does, with the tool as client", async () => {
    await post(body({ tool: "codex" }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(writeRecallLog).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ client: "codex", userId: "user-1", agentId: "agt-1", outcome: "injected", injectedCount: 1 }),
    );
  });
});
