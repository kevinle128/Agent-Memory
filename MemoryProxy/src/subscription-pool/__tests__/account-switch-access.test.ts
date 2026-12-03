import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __primeCacheForTests, clearCache, type InstanceUpstreamRow } from "../../instance-upstream-cache.js";
import { canUseAccountSwitch, resetAccountSwitchAccessForTests, resolveSwitchPool } from "../account-switch-access.js";
import { setMetadataClient, type MetadataClient } from "../../meta/client.js";
import { __primeMembershipForTests, clearTeamCaches } from "../pool-team.js";

const CONFIG = {
  coreSkill: { endpoint: "http://core.test", serviceToken: "svc", timeoutMs: 1000 },
  instanceUpstream: { cacheTtlSec: 30 },
};

function listResponse(items: unknown[]): Response {
  return new Response(JSON.stringify({ code: 0, data: { items, total: items.length, limit: 1, offset: 0 } }), { status: 200 });
}

describe("canUseAccountSwitch", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resetAccountSwitchAccessForTests();
    fetchMock = vi.fn(async () => listResponse([{ user_id: "u-admin", user_type: "system_admin" }]));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("allows a system admin and caches the answer", async () => {
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(true);
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://core.test/v3/internal/meta/user/list-by-instance");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-tdai-service-id"]).toBe("sp1");
    expect(headers["Authorization"]).toBe("Bearer svc");
    expect(JSON.parse(init.body as string)).toEqual({ user_ids: ["u-admin"], user_type: "system_admin", limit: 1 });
  });

  it("denies a normal user", async () => {
    // Core filters by role, so a normal user gives an empty list.
    fetchMock.mockImplementation(async () => listResponse([]));
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-normal" })).toBe(false);
  });

  it("denies when Core ignores the role filter and returns a normal user", async () => {
    fetchMock.mockImplementation(async () => listResponse([{ user_id: "u-normal", user_type: "normal" }]));
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-normal" })).toBe(false);
  });

  it("denies when Core returns the row of another user", async () => {
    fetchMock.mockImplementation(async () => listResponse([{ user_id: "u-other", user_type: "system_admin" }]));
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(false);
  });

  it("denies when the user is missing from the instance", async () => {
    fetchMock.mockImplementation(async () => listResponse([]));
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp-other", userId: "u-admin" })).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("denies without a Core call when the space or user is missing or anonymous", async () => {
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "", userId: "u-admin" })).toBe(false);
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "" })).toBe(false);
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "anonymous" })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("denies and does not cache when Core fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ code: 500, message: "INTERNAL: boom" }), { status: 500 }));
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("svc");

    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("denies and does not cache when Core is unreachable or returns no items", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockImplementationOnce(async () => { throw new TypeError("fetch failed"); });
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(false);
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }));
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(false);
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keys the cache by instance", async () => {
    await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" });
    await canUseAccountSwitch(CONFIG, { spaceId: "sp2", userId: "u-admin" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const spaces = fetchMock.mock.calls.map((call) => ((call[1] as RequestInit).headers as Record<string, string>)["x-tdai-service-id"]);
    expect(spaces).toEqual(["sp1", "sp2"]);
  });

  it("shares one Core call between concurrent checks", async () => {
    const results = await Promise.all([
      canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" }),
      canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" }),
      canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" }),
    ]);
    expect(results).toEqual([true, true, true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps an allow for five minutes and a deny for one minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" });
    fetchMock.mockImplementation(async () => listResponse([]));
    await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-normal" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(1_800_000_000_000 + 61_000);
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-normal" });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    vi.setSystemTime(1_800_000_000_000 + 5 * 60_000 + 1_000);
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-admin" })).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("evicts the oldest entry when the cache is full", async () => {
    for (let i = 0; i < 1000; i++) {
      await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: `u-${i}` });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1000);
    await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-1000" });
    await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-999" });
    expect(fetchMock).toHaveBeenCalledTimes(1001);
    await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-0" });
    expect(fetchMock).toHaveBeenCalledTimes(1002);
  });
});

describe("canUseAccountSwitch for a team admin", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let getTeamMember: ReturnType<typeof vi.fn>;
  const input = { spaceId: "sp1", userId: "u-lead", teamId: "t1", userKey: "key-lead" };

  beforeEach(() => {
    resetAccountSwitchAccessForTests();
    // The user is not a System Admin: Core returns no row for the role filter.
    fetchMock = vi.fn(async () => listResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    getTeamMember = vi.fn(async () => ({ role: "admin", status: "active" }));
    setMetadataClient({ getTeamMember } as unknown as MetadataClient);
  });
  afterEach(() => {
    setMetadataClient(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("allows an active admin of the team of the session and caches the answer", async () => {
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(true);
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(true);
    expect(getTeamMember).toHaveBeenCalledTimes(1);
    expect(getTeamMember).toHaveBeenCalledWith("t1", "u-lead");
  });

  it("denies a plain member of the team", async () => {
    getTeamMember.mockResolvedValue({ role: "member", status: "active" });
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(false);
  });

  it("denies an admin whose membership is not active", async () => {
    getTeamMember.mockResolvedValue({ role: "admin", status: "removed" });
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(false);
  });

  it("does not carry an answer to another team of the same user", async () => {
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(true);
    getTeamMember.mockResolvedValue({ role: "member", status: "active" });
    expect(await canUseAccountSwitch(CONFIG, { ...input, teamId: "t2" })).toBe(false);
    expect(getTeamMember).toHaveBeenLastCalledWith("t2", "u-lead");
  });

  it("denies when no team or no user key is given, without asking Core for the team", async () => {
    expect(await canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-lead" })).toBe(false);
    expect(await canUseAccountSwitch(CONFIG, { ...input, userKey: "" })).toBe(false);
    expect(getTeamMember).not.toHaveBeenCalled();
  });

  it("denies and caches authoritative membership denials from Core", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    getTeamMember.mockRejectedValue(
      new Error('[meta-client] /v3/meta/team-member/get HTTP 403: {"code":403,"message":"permission_denied: not a team member"}'),
    );
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(false);
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(false);
    expect(getTeamMember).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    getTeamMember.mockRejectedValue(
      new Error('[meta-client] /v3/meta/team-member/get HTTP 404: {"code":404,"message":"member_not_found"}'),
    );
    expect(await canUseAccountSwitch(CONFIG, { ...input, teamId: "t2" })).toBe(false);
    expect(await canUseAccountSwitch(CONFIG, { ...input, teamId: "t2" })).toBe(false);
    expect(getTeamMember).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("denies when the member lookup fails, and asks Core again next time", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getTeamMember.mockRejectedValueOnce(new Error("HTTP 503"));
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(false);
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(true);
    expect(getTeamMember).toHaveBeenCalledTimes(2);
  });

  it("does not ask for the team when the user is a System Admin", async () => {
    fetchMock.mockImplementation(async () => listResponse([{ user_id: "u-lead", user_type: "system_admin" }]));
    expect(await canUseAccountSwitch(CONFIG, input)).toBe(true);
    expect(getTeamMember).not.toHaveBeenCalled();
  });
});

describe("resolveSwitchPool", () => {
  const SPACE = "sp-pool";
  const session = { userId: "u1", userKey: "sk-mem-u1", teamId: "team-a" };
  const defaultRow: InstanceUpstreamRow = {
    group_id: "d", group_type: "default", name: "default", agents: ["claude-code", "codex", "codebuddy"], enabled: true,
    mode: "official", base_url: "", api_key: "", model_id: "",
  };
  function poolRow(partial: Partial<InstanceUpstreamRow>): InstanceUpstreamRow {
    return {
      group_id: "pool", group_type: "custom", name: "pool", agents: [], enabled: true,
      mode: "subscription_pool", team_id: "team-a", base_url: "", api_key: "", model_id: "", ...partial,
    };
  }

  beforeEach(() => {
    clearCache();
    clearTeamCaches();
    __primeMembershipForTests(SPACE, "u1", ["team-a", "team-b"]);
    // Any Core call means the primed instance config or team list was not used.
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected Core call"); }));
  });
  afterEach(() => {
    clearCache();
    clearTeamCaches();
    vi.unstubAllGlobals();
  });

  it("maps a pool for claude-code to the claude provider", async () => {
    const row = poolRow({ agents: ["claude-code"] });
    __primeCacheForTests(SPACE, [defaultRow, row]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "claude-code", session)).toEqual({ provider: "claude", row });
  });

  it("maps a pool for codex to the codex provider", async () => {
    const row = poolRow({ agents: ["codex"] });
    __primeCacheForTests(SPACE, [defaultRow, row]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", session)).toEqual({ provider: "codex", row });
  });

  it("returns null for an agent without account switch support", async () => {
    __primeCacheForTests(SPACE, [defaultRow, poolRow({ agents: ["codebuddy"] })]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codebuddy", session)).toBeNull();
  });

  it("returns null when the agent group is custom_unified", async () => {
    __primeCacheForTests(SPACE, [defaultRow, poolRow({ agents: ["codex"], mode: "custom_unified", base_url: "http://x", team_id: "" })]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", session)).toBeNull();
  });

  it("returns null when the pool group is disabled", async () => {
    __primeCacheForTests(SPACE, [defaultRow, poolRow({ agents: ["codex"], enabled: false })]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", session)).toBeNull();
  });

  it("returns null when the agent uses the default group", async () => {
    __primeCacheForTests(SPACE, [defaultRow]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "claude-code", session)).toBeNull();
  });

  it("switch lists accounts of the session team only: the pool of another team of the user is never returned", async () => {
    const poolA = poolRow({ group_id: "pool-a", team_id: "team-a", agents: ["codex"] });
    const poolB = poolRow({ group_id: "pool-b", team_id: "team-b", agents: ["codex"] });
    __primeCacheForTests(SPACE, [defaultRow, poolB, poolA]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", session)).toEqual({ provider: "codex", row: poolA });
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", { ...session, teamId: "team-b" })).toEqual({ provider: "codex", row: poolB });
  });

  it("returns null for a session team that has no pool, even when another team of the user has one", async () => {
    __primeCacheForTests(SPACE, [defaultRow, poolRow({ team_id: "team-b", agents: ["codex"] })]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", session)).toBeNull();
  });

  it("returns null when the user left the team of the session", async () => {
    clearTeamCaches();
    __primeMembershipForTests(SPACE, "u1", ["team-b"]);
    __primeCacheForTests(SPACE, [defaultRow, poolRow({ agents: ["codex"] })]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", session)).toBeNull();
  });

  it("returns null for a session without a team or without the user key", async () => {
    __primeCacheForTests(SPACE, [defaultRow, poolRow({ agents: ["codex"] })]);
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", { ...session, teamId: "" })).toBeNull();
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", { ...session, userKey: "" })).toBeNull();
  });

  it("returns null when the team list cannot be read", async () => {
    clearTeamCaches();
    __primeCacheForTests(SPACE, [defaultRow, poolRow({ agents: ["codex"] })]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await resolveSwitchPool(CONFIG, SPACE, "codex", session)).toBeNull();
  });
});

describe("lookup failure of one request", () => {
  beforeEach(() => resetAccountSwitchAccessForTests());
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("is reported to the request whose lookup failed, not to a concurrent request that succeeded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { user_ids: string[] };
      if (body.user_ids[0] === "u-broken") return new Response("down", { status: 503 });
      return listResponse([{ user_id: "u-fine", user_type: "system_admin" }]);
    });
    const failed: string[] = [];
    const [broken, fine] = await Promise.all([
      canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-broken", onLookupFailure: () => failed.push("broken") }),
      canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-fine", onLookupFailure: () => failed.push("fine") }),
    ]);
    expect(broken).toBe(false);
    expect(fine).toBe(true);
    expect(failed).toEqual(["broken"]);
  });

  it("is reported to every request that joined the failed lookup", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    const failed: string[] = [];
    await Promise.all(["a", "b"].map((name) => canUseAccountSwitch(CONFIG, { spaceId: "sp1", userId: "u-same", onLookupFailure: () => failed.push(name) })));
    expect(failed.sort()).toEqual(["a", "b"]);
  });

  it("does not fire onLookupFailure when lookupSystemAdmin fails but fallback lookupTeamAdmin grants access", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    setMetadataClient({ getTeamMember: async () => ({ role: "admin", status: "active" }) } as unknown as MetadataClient);
    let failures = 0;
    try {
      const allowed = await canUseAccountSwitch(CONFIG, {
        spaceId: "sp1", userId: "u-team-admin", teamId: "t1", userKey: "uk1",
        onLookupFailure: () => { failures++; },
      });
      expect(allowed).toBe(true);
      expect(failures).toBe(0);
    } finally {
      setMetadataClient(null);
    }
  });
});
