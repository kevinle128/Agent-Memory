/**
 * A Proxy session belongs to the user who started it. The tests go through the entries that the
 * routes use (session start, reset, `mem:` commands), with the real metadata client on a fake Core
 * and with each session store.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initAuth } from "../../auth.js";
import { DEFAULT_CONFIG } from "../../config.js";
import { RedisBindingRepo, type BindingRepo, type SessionBinding } from "../../db/binding-repo.js";
import { getDb } from "../../db/index.js";
import { KvBindingRepo } from "../../db/kv-binding-repo.js";
import { KvSessionRepo } from "../../db/kv-session-repo.js";
import { RedisSessionRepo } from "../../db/redis-session-repo.js";
import { __resetSessionRepoForTests, getSessionRepo, setSessionRepo, type SessionRepo } from "../../db/sessionRepo.js";
import { executeMemCommand } from "../../mem-command/index.js";
import { loadSessionIdsL1 } from "../../memory/memory-bridge.js";
import { MetadataClient } from "../../meta/client.js";
import { stageSessionInitOrchestrate } from "../../pipeline/stages/session-init-orchestrate.js";
import { stageSessionResetPreHook } from "../../pipeline/stages/session-reset-pre-hook.js";
import { createHookRecallHandler } from "../../routes/hook-recall.js";
import { CosStorage, type CosLikeBackend } from "../../storage/cos-storage.js";
import { FsStorage } from "../../storage/fs-storage.js";
import { MemoryStorage } from "../../storage/memory-storage.js";
import type { ProxyStorage } from "../../storage/proxy-storage.js";
import { SqliteStorage } from "../../storage/sqlite-storage.js";
import type { ProxyConfig } from "../../types.js";
import { handleSessionInit } from "../index.js";
import type { SessionInitState } from "../types.js";
import { __resetSessionStoreForTests, getSessionStore, SessionStore } from "../store.js";

const SPACE = "sp";
const SID = "s1";
const TEAM = "tm-1";
const TASK = "tsk-1";

// ── Fake Core ────────────────────────────────────────────────────────────────

const AGENTS = [
  { agent_id: "agt-a1", team_id: TEAM, owner_user_id: "usr-a", name: "a-one" },
  { agent_id: "agt-a2", team_id: TEAM, owner_user_id: "usr-a", name: "a-two" },
  { agent_id: "agt-b1", team_id: TEAM, owner_user_id: "usr-b", name: "b-one" },
  { agent_id: "agt-b2", team_id: TEAM, owner_user_id: "usr-b", name: "b-two" },
];

let createdTasks: Array<Record<string, unknown>>;
let coreRequests: Array<Record<string, string>>;
/** Holds back the answer of one Core request, to order two requests without load. */
let holdCore: ((path: string, body: Record<string, string>) => Promise<void> | undefined) | undefined;
let testNo = 0;
let coreUrl: string;

async function fakeFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const path = new URL(String(url)).pathname;
  if (!String(url).startsWith(coreUrl) || !path.startsWith("/v3/")) return new Response("no model here", { status: 500 });
  const body = JSON.parse(String(init?.body)) as Record<string, string>;
  await holdCore?.(path, body);
  coreRequests.push(body);
  const ok = (data: unknown) => Response.json({ code: 0, data });
  const page = (items: unknown[]) => ok({ items, total: items.length });
  switch (path) {
    case "/v3/meta/auth/verify":
      return ok({ valid: true, user: { user_id: body.user_key.replace("sk-", "") } });
    case "/v3/meta/team/list":
      return page([{ team_id: TEAM, name: "Team" }]);
    case "/v3/meta/agent/list":
      return page(AGENTS.filter((a) => !body.owner_user_id || a.owner_user_id === body.owner_user_id));
    case "/v3/meta/task/list":
      return page([{ task_id: TASK, team_id: TEAM, title: "Task" }]);
    case "/v3/meta/agent/get":
      return ok(AGENTS.find((a) => a.agent_id === body.agent_id));
    case "/v3/meta/task/get":
      return ok({ task_id: body.task_id, team_id: TEAM, title: "Task" });
    case "/v3/meta/task/create":
      createdTasks.push(body);
      return ok({ ...body, task_id: "tsk-new" });
    case "/v3/meta/user-session-default/get":
      return Response.json({ code: 404, message: "entity_not_found" });
    default:
      return ok({});
  }
}

function makeConfig(): ProxyConfig {
  return {
    ...DEFAULT_CONFIG,
    coreSkill: { ...DEFAULT_CONFIG.coreSkill, endpoint: coreUrl, serviceToken: "t", timeoutMs: 2000 },
    sessionInit: { ...DEFAULT_CONFIG.sessionInit!, enabled: true },
    hookRecall: { enabled: true, allowAgentIds: [], allowUserIds: ["usr-a"], topK: 3, minScore: 0.5, maxTokens: 500, timeoutMs: 1500 },
  } as ProxyConfig;
}

// ── Stores ───────────────────────────────────────────────────────────────────

/** The Redis commands that the two Redis stores use. */
class FakeRedis {
  data = new Map<string, string | Record<string, string>>();
  failOn: ((command: string, key: string) => boolean) | undefined;

  private check(command: string, key: string): void {
    if (this.failOn?.(command, key)) throw new Error("redis down");
  }
  async get(key: string) { return (this.data.get(key) as string | undefined) ?? null; }
  async set(key: string, value: string, ...options: unknown[]) {
    this.check("set", key);
    if (options.includes("NX") && this.data.has(key)) return null;
    this.data.set(key, value);
    return "OK";
  }
  async setex(key: string, _ttl: number, value: string) { this.check("setex", key); this.data.set(key, value); return "OK"; }
  async del(key: string) { this.check("del", key); return this.data.delete(key) ? 1 : 0; }
  async expire() { return 1; }
  async hset(key: string, field: Record<string, string> | string, value?: string) {
    this.check("hset", key);
    const fields = typeof field === "string" ? { [field]: value! } : field;
    this.data.set(key, { ...(this.data.get(key) as Record<string, string> | undefined), ...fields });
    return 1;
  }
  async hgetall(key: string) { return { ...((this.data.get(key) as Record<string, string> | undefined) ?? {}) }; }
  async scan(_cursor: string, _match: string, pattern: string) {
    return ["0", [...this.data.keys()].filter((k) => k.startsWith(pattern.slice(0, -1)))];
  }
  async mget(...keys: string[]) { return keys.map((k) => (this.data.get(k) as string | undefined) ?? null); }
  multi() {
    const queue: Array<() => Promise<unknown>> = [];
    const chain = {
      del: (key: string) => (queue.push(() => this.del(key)), chain),
      hset: (key: string, fields: Record<string, string>) => (queue.push(() => this.hset(key, fields)), chain),
      expire: () => chain,
      exec: async () => {
        for (const run of queue) await run();
        return [];
      },
    };
    return chain;
  }
}

function fakeObjectStore(): CosLikeBackend {
  const objects = new Map<string, Buffer>();
  return {
    putObject: async (key: string, value: Buffer, headers?: Record<string, string>) => {
      if (headers?.["If-None-Match"] && objects.has(key)) throw Object.assign(new Error("exists"), { statusCode: 412 });
      objects.set(key, value);
    },
    getObject: async (key: string) => objects.get(key) ?? null,
    headObject: async (key: string) => objects.has(key),
    deleteObject: async (key: string) => void objects.delete(key),
    listKeys: async (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix)),
  } as unknown as CosLikeBackend;
}

const NO_SESSION_REPO: SessionRepo = {
  upsert: async () => {},
  getBySessionId: async () => null,
  deleteBySessionId: () => {},
  loadAllInitialized: async () => [],
};

interface Env {
  repo(): SessionRepo;
  binding: BindingRepo;
  /** Where the binding records lie, for a KV store. */
  storage?: ProxyStorage;
  /** Drops each stored session row, as their expiry does. */
  expire(): Promise<unknown>;
  /** Makes the next write of one binding record fail: the shared one, or the one of a user. */
  failOnce?(which: "shared" | "own"): void;
}

let tmp: string;
const SHARED_KEY = `nottl/${SPACE}/${SID}/binding.json`;

function kv(storage: ProxyStorage): Env {
  return {
    repo: () => new KvSessionRepo(storage),
    binding: new KvBindingRepo(storage),
    storage,
    expire: () => storage.delPrefix("ttl/"),
    failOnce(which) {
      let armed = true;
      const hit = (key: string) => (which === "shared" ? key === SHARED_KEY : key.endsWith("/own-binding.json"));
      for (const name of ["putText", "putTextIfAbsent", "mutateJSON"] as const) {
        const real = (storage[name] as ((...args: unknown[]) => Promise<unknown>) | undefined)?.bind(storage);
        if (!real) continue;
        (storage as unknown as Record<string, unknown>)[name] = async (key: string, ...rest: unknown[]) => {
          if (armed && hit(key)) {
            armed = false;
            throw new Error("storage down");
          }
          return real(key, ...rest);
        };
      }
    },
  };
}

const STORES: Array<[string, () => Env]> = [
  ["KV in memory", () => kv(new MemoryStorage())],
  ["KV on files", () => kv(new FsStorage(join(tmp, "kv")))],
  ["KV on SQLite", () => kv(new SqliteStorage(new Database(":memory:")))],
  ["KV on object storage", () => kv(new CosStorage(fakeObjectStore()))],
  ["SQLite rows", () => {
    const storage = new FsStorage(join(tmp, "bindings"));
    return {
      repo: () => {
        __resetSessionRepoForTests();
        return getSessionRepo();
      },
      binding: new KvBindingRepo(storage),
      storage,
      expire: async () => getDb()!.prepare("DELETE FROM sessions").run(),
    };
  }],
  ["Redis", () => {
    const redis = new FakeRedis();
    return {
      repo: () => new RedisSessionRepo(redis as never),
      binding: new RedisBindingRepo(redis as never),
      expire: async () => {
        for (const key of redis.data.keys()) if (key.startsWith("inj:sess:")) redis.data.delete(key);
      },
      failOnce(which) {
        let armed = true;
        redis.failOn = (command, key) => {
          const hit = which === "shared" ? command === "hset" && key.startsWith("inj:binding:") : command === "set" && key.startsWith("inj:own");
          if (!armed || !hit) return false;
          armed = false;
          return true;
        };
      },
    };
  }],
  ["no stored rows", () => ({ ...kv(new MemoryStorage()), repo: () => NO_SESSION_REPO })],
];

let env: Env;

/** A new process on the same storage. */
async function restart() {
  __resetSessionStoreForTests();
  setSessionRepo(env.repo());
  const store = getSessionStore();
  store.setBindingRepo(env.binding);
  await store.hydrateFromDb();
}

async function use(make: () => Env) {
  env = make();
  await restart();
}

// ── Requests ─────────────────────────────────────────────────────────────────

interface Request {
  client?: string;
  agent?: string;
  space?: string;
  key?: string;
  messages?: Record<string, unknown>[];
}

/** One request, with the arguments that the runners give. */
async function request(userId: string, { client = "claude-code", agent, space = SPACE, key, messages = [] }: Request = {}) {
  const result = await stageSessionInitOrchestrate({
    agentSourceForState: client,
    compositeKeyOverride: `${client}:${SID}`,
    sessionKey: SID,
    userId,
    spaceId: space,
    config: makeConfig() as never,
    kernelUserKey: key ?? `sk-${userId}`,
    headers: agent ? { "x-team-id": TEAM, "x-agent-id": agent, "x-task-id": TASK } : {},
    synthesizeMessages: () => messages,
    recoveryMessages: [],
    buildRecoverInitResult: () => ({}),
    buildReqCtx: () => ({ stream: false, modelId: "m" }),
    buildInterceptResponse: () => new Response("form"),
  });
  const info = result.initResult?.sessionInfo;
  return {
    /** The user and the agent that the injection of this request reads with. */
    who: info ? [info.user_id, info.agent_id] : null,
    form: !result.proceed,
    bypassed: !!result.initResult?.bypassed,
  };
}

const A = ["usr-a", "agt-a2"];
const startA = (extra: Request = {}) => request("usr-a", { agent: "agt-a2", ...extra });
const startB = (extra: Request = {}) => request("usr-b", { agent: "agt-b1", ...extra });
/** The next request of A. Its headers name another agent, so only a resume gives the first one. */
const resumeA = (extra: Request = {}) => request("usr-a", { agent: "agt-a1", ...extra });

function memCommand(userId: string, command: string, args = "", client = "claude-code") {
  return executeMemCommand({ command, args } as never, {
    sessionKey: SID, agentSource: client, config: makeConfig(), spaceId: SPACE, userId, apiKey: `sk-${userId}`,
    sessionInfo: { team_id: TEAM }, protocol: "anthropic", stream: false, args, model: "m", upstreamUrl: "http://llm.test/v1",
    bodyMessages: [{ role: "user", content: "hello" }],
  } as never);
}

const resetBy = (userId: string) => memCommand(userId, "session-reset");

const sharedRecord = (binding: Partial<SessionBinding>) =>
  env.binding.putBinding(SPACE, SID, {
    outcome: "initialized", userId: "usr-a", teamId: TEAM, agentId: "agt-a2", taskId: TASK,
    agentSource: "claude-code", ...binding,
  } as SessionBinding);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "session-per-user-"));
  coreUrl = `http://core-${++testNo}.test`;
  createdTasks = [];
  coreRequests = [];
  holdCore = undefined;
  vi.stubGlobal("fetch", fakeFetch);
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  __resetSessionStoreForTests();
  __resetSessionRepoForTests();
  initAuth({ enabled: false } as never);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

// ── A second user with the same session id ───────────────────────────────────

const CLIENTS = [
  ["Claude Code", "claude-code"],
  ["Codex and the Responses route of WorkBuddy", "codex"],
  ["CodeBuddy", "codebuddy"],
  ["the chat route of WorkBuddy", "workbuddy"],
  ["a client that sends only headers", "hermes"],
] as const;

describe.each(CLIENTS)("a second user with the same session id (%s)", (_name, client) => {
  beforeEach(() => use(STORES.find(([n]) => n === "SQLite rows")![1]));

  it("starts their own session from their headers", async () => {
    expect((await startA({ client })).who).toEqual(A);
    expect((await startB({ client })).who).toEqual(["usr-b", "agt-b1"]);
    expect((await resumeA({ client })).who).toEqual(A);
  });

  it("starts a new session without headers", async () => {
    await startA({ client });
    expect((await request("usr-b", { client })).who).toBeNull();
    expect((await resumeA({ client })).who).toEqual(A);
  });
});

describe("one user in two places", () => {
  beforeEach(() => use(STORES.find(([n]) => n === "SQLite rows")![1]));

  it("keeps one session for each space", async () => {
    expect((await startA()).who).toEqual(A);
    expect((await request("usr-a", { agent: "agt-a1", space: "sp2" })).who).toEqual(["usr-a", "agt-a1"]);
    expect((await resumeA()).who).toEqual(A);
  });
});

// ── The owner ────────────────────────────────────────────────────────────────

describe.each(STORES)("the owner keeps the session (%s)", (name, make) => {
  beforeEach(() => use(make));
  const rows = name !== "no stored rows";

  it("resumes it from memory, from the stored row and from a binding", async () => {
    await startA();
    expect((await resumeA()).who).toEqual(A);
    await restart();
    expect((await resumeA()).who).toEqual(A);
    await env.expire();
    await restart();
    expect((await resumeA()).who).toEqual(A);
  });

  it("resumes it after a request of another user", async () => {
    await startA();
    await startB();
    expect((await resumeA()).who).toEqual(A);
  });

  it("resumes it after a request of another user and a restart", async () => {
    await startA();
    await startB();
    await restart();
    expect((await resumeA()).who).toEqual(A);
    expect((await startB({ agent: "agt-b2" })).who).toEqual(["usr-b", "agt-b1"]);
  });

  it("resumes it with a new key when the stored row has expired", async () => {
    await startA();
    await startB();
    await env.expire();
    await restart();
    expect((await resumeA({ key: "sk-another" })).who).toEqual(A);
  });

  it("resumes a session that only the shared record knows", async () => {
    await sharedRecord({});
    await startB();
    await env.expire();
    await restart();
    expect((await resumeA()).who).toEqual(A);
  });

  it("keeps it through a reset by another user", async () => {
    await startA();
    await startB();
    await resetBy("usr-b");
    await env.expire();
    await restart();
    expect((await resumeA()).who).toEqual(A);
  });

  it("keeps it through a reset by another user of the other reset entry", async () => {
    await startA();
    await startB();
    await stageSessionResetPreHook({
      c: {} as never, config: makeConfig(), body: { messages: [{ role: "user", content: "mem:session-reset" }] },
      agentSource: "claude-code", sessionKey: SID, spaceId: SPACE, userId: "usr-b", isAuxiliary: false,
      dshHeadless: false, isStream: false, protocol: "anthropic", enabled: true,
    });
    expect((await startB()).who).toEqual(["usr-b", "agt-b1"]);
    await env.expire();
    await restart();
    expect((await resumeA()).who).toEqual(A);
  });

  it("does not bring the old choice back after a reset by the owner", async () => {
    await startA();
    await resetBy("usr-a");
    await startB();
    await env.expire();
    await restart();
    expect((await resumeA()).who).toEqual(["usr-a", "agt-a1"]);
  });

  it("resumes the new choice after the owner changed it", async () => {
    await startA();
    await resetBy("usr-a");
    await request("usr-a", { agent: "agt-a1" });
    await startB();
    await env.expire();
    await restart();
    expect((await startA()).who).toEqual(["usr-a", "agt-a1"]);
  });

  it("keeps one session for each client of the owner", async () => {
    expect((await startA({ client: "codex" })).who).toEqual(A);
    expect((await request("usr-a", { agent: "agt-a1", client: "claude-code" })).who).toEqual(["usr-a", "agt-a1"]);
    await env.expire();
    await restart();
    expect((await request("usr-a", { client: "codex", agent: "agt-b1" })).who).toEqual(A);
    expect((await request("usr-a", { client: "claude-code", agent: "agt-a2" })).who).toEqual(["usr-a", "agt-a1"]);
  });

  /** One user, one session id, two clients: the second registers later, so the shared record names it. */
  async function twoClients() {
    await startA({ client: "codex" });
    await request("usr-a", { agent: "agt-a1", client: "claude-code" });
  }
  const ownAgent = async (agentSource: string) =>
    (await env.binding.getOwnBinding(SPACE, SID, { userId: "usr-a", agentSource }))?.agentId;

  it("keeps the shared record of the other client on a reset", async () => {
    await twoClients();
    await memCommand("usr-a", "session-reset", "", "codex");
    expect(await env.binding.getBinding(SPACE, SID)).toMatchObject({ agentSource: "claude-code", agentId: "agt-a1" });
    expect([await ownAgent("codex"), await ownAgent("claude-code")]).toEqual([undefined, "agt-a1"]);
  });

  it("removes the shared record on a reset of the client that it names", async () => {
    await twoClients();
    await memCommand("usr-a", "session-reset", "", "claude-code");
    expect(await env.binding.getBinding(SPACE, SID)).toBeNull();
    expect([await ownAgent("codex"), await ownAgent("claude-code")]).toEqual(["agt-a2", undefined]);
  });

  it.runIf(rows)("gives each user their own row after a start with two rows for one id", async () => {
    for (const [userId, agentId] of [A, ["usr-b", "agt-b1"]]) {
      await env.repo().upsert(SPACE, userId, "claude-code", SID, {
        status: "initialized", keyId: SID, startedAt: Date.now(), attemptCount: 0, userId,
        sessionInfo: { session_id: SID, user_id: userId, team_id: TEAM, agent_id: agentId },
      });
    }
    await restart();
    expect((await resumeA()).who).toEqual(A);
    expect((await startB({ agent: "agt-b2" })).who).toEqual(["usr-b", "agt-b1"]);
  });

  it.runIf(rows)("resumes a stored row that names no user", async () => {
    await env.repo().upsert(SPACE, "usr-a", "claude-code", SID, {
      status: "initialized", keyId: SID, startedAt: Date.now(), attemptCount: 0,
      sessionInfo: { session_id: SID, user_id: "usr-a", team_id: TEAM, agent_id: "agt-a2" },
    });
    await restart();
    await startB();
    expect((await resumeA()).who).toEqual(A);
  });

  it.runIf(rows)("uses a stored row only when its state is of the user in its key", async () => {
    // A stored row whose state names another user than its key.
    await env.repo().upsert(SPACE, "usr-b", "claude-code", SID, {
      status: "initialized", keyId: SID, startedAt: Date.now(), attemptCount: 0, userId: "usr-a",
      sessionInfo: { session_id: SID, user_id: "usr-a", team_id: TEAM, agent_id: "agt-a2" },
    });
    await restart();
    const identity = { userId: "usr-b", agentSource: "claude-code", sessionId: SID, spaceId: SPACE };
    expect(await getSessionStore().peekForTeam(`claude-code:${SID}`, identity)).toEqual({ state: "none" });
    expect((await startB()).who).toEqual(["usr-b", "agt-b1"]);
  });

  it.runIf(name !== "Redis")("uses the newer shared record, not a record of the earlier key form", async () => {
    // The key form from before the flat keys. Its records have no end date and are not read.
    await env.storage!.putJSON(`nottl/${SPACE}/usr-a/claude-code/${SID}/binding.json`, {
      outcome: "initialized", userId: "usr-a", teamId: TEAM, agentId: "agt-a1", taskId: TASK,
      created_at: 1, last_seen: 1,
    });
    await sharedRecord({});
    expect((await request("usr-a", { agent: "agt-b1" })).who).toEqual(A);
    await startB();
    await env.expire();
    await restart();
    expect((await request("usr-a", { agent: "agt-b1" })).who).toEqual(A);
  });

  for (const which of ["shared", "own"] as const) {
    it.runIf(name !== "SQLite rows")(`resumes it when the write of the ${which} binding failed once`, async () => {
      env.failOnce!(which);
      await startA();
      await startB();
      await env.expire();
      await restart();
      expect((await resumeA()).who).toEqual(A);
    });
  }
});

// ── Order of two users ───────────────────────────────────────────────────────

describe("requests of two users that are mixed", () => {
  beforeEach(() => use(STORES.find(([n]) => n === "SQLite rows")![1]));

  it("start at the same time", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    holdCore = (path, body) => (path === "/v3/meta/agent/get" && body.agent_id === "agt-a2" ? held : undefined);
    const first = startA();
    const second = await startB();
    release();
    expect((await first).who).toEqual(A);
    expect(second.who).toEqual(["usr-b", "agt-b1"]);
    expect((await resumeA()).who).toEqual(A);
    expect((await startB({ agent: "agt-b2" })).who).toEqual(["usr-b", "agt-b1"]);
  });

  const answer = [{ role: "user", content: '<question_answer><question_item id="agent"><answers>a-two</answers></question_item><question_item id="task"><answers>Task</answers></question_item></question_answer>' }];
  /** A form that waits for the choice of the agent: the headers name only the team. */
  const teamOnly = () =>
    stageSessionInitOrchestrate({
      agentSourceForState: "codebuddy", sessionKey: SID, userId: "usr-a", spaceId: SPACE, config: makeConfig() as never,
      kernelUserKey: "sk-usr-a", headers: { "x-team-id": TEAM }, synthesizeMessages: () => [], recoveryMessages: [],
      buildRecoverInitResult: () => ({}), buildReqCtx: () => ({ stream: false, modelId: "m" }),
      buildInterceptResponse: () => new Response("form"),
    });

  it("lets a user finish a form after another user started a session", async () => {
    expect((await teamOnly()).proceed).toBe(false);
    await startB({ client: "codebuddy" });
    expect((await request("usr-a", { client: "codebuddy", messages: answer })).who).toEqual(A);
  });

  it("keeps the form of a user when another user writes between two reads of it", async () => {
    await teamOnly();
    const metadataClient = new MetadataClient(makeConfig().coreSkill, SPACE, "sk-usr-a");
    const store = getSessionStore();
    const key = `codebuddy:${SID}`;
    await store.getOrRecover(key, { userId: "usr-a", agentSource: "codebuddy", sessionId: SID, spaceId: SPACE }, { metadataClient, messages: [], presetIdentity: {} });
    await startB({ client: "codebuddy" });
    const result = await handleSessionInit(SID, "usr-a", answer, makeConfig().sessionInit!, store, { stream: false, modelId: "m" }, "codebuddy", metadataClient, "sk-usr-a", SPACE, {});
    expect([result.sessionInfo?.user_id, result.sessionInfo?.agent_id]).toEqual(A);
  });

  it("rebuild both from their bindings at the same time", async () => {
    await use(STORES.find(([n]) => n === "no stored rows")![1]);
    await startA();
    await startB();
    await restart();
    const [a, b] = await Promise.all([resumeA(), startB({ agent: "agt-b2" })]);
    expect(a.who).toEqual(A);
    expect(b.who).toEqual(["usr-b", "agt-b1"]);
  });

  it("do not drop the session of one user when a form of the other one expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await startA();
    expect((await request("usr-b")).form).toBe(true);
    vi.setSystemTime(Date.now() + 31 * 60_000);
    await request("usr-b");
    await restart();
    expect((await resumeA()).who).toEqual(A);
  });
});

describe("expired forms of two users", () => {
  const key = `claude-code:${SID}`;
  const form = (startedAt: number): SessionInitState =>
    ({ status: "pending_team_select", keyId: SID, startedAt, attemptCount: 0 });
  /** The ids for which the store still names a last user. */
  const namedIds = (store: SessionStore) => [...(store as unknown as { lastUser: Map<string, string> }).lastUser.keys()];

  it("leave no entry behind", async () => {
    const store = new SessionStore(60_000);
    await store.forUser("usr-a", SPACE).set(key, form(0));
    await store.forUser("usr-b", SPACE).set(key, form(0));
    store.cleanup();
    expect(namedIds(store)).toEqual([]);
    expect((store as unknown as { lastUserInSpace: Map<string, string> }).lastUserInSpace.size).toBe(0);
  });

  it("do not remove the entry of a user who used the id later", async () => {
    const store = new SessionStore(60_000);
    await store.forUser("usr-a", SPACE).set(key, form(0));
    await store.forUser("usr-b", SPACE).set(key, form(Date.now()));
    store.cleanup();
    expect(store.getForLastUser(key)?.userId).toBe("usr-b");
    expect(namedIds(store)).toEqual([key]);
  });
});

describe("the same session id in two spaces", () => {
  const key = `claude-code:${SID}`;
  const done = (user: string, space: string): SessionInitState =>
    ({
      status: "initialized", keyId: SID, startedAt: Date.now(), attemptCount: 0,
      sessionInfo: { user_id: user, space_id: space, team_id: TEAM, agent_id: `agt-${user}` },
    }) as unknown as SessionInitState;

  it("gives a reader with a space only the session of that space", async () => {
    const store = new SessionStore(60_000);
    await store.forUser("usr-a", "sp-1").set(key, done("usr-a", "sp-1"));
    await store.forUser("usr-b", "sp-2").set(key, done("usr-b", "sp-2"));
    expect(store.getForLastUser(key, "sp-1")).toMatchObject({ userId: "usr-a", spaceId: "sp-1" });
    expect(store.getForLastUser(key, "sp-2")).toMatchObject({ userId: "usr-b", spaceId: "sp-2" });
    expect(store.getForLastUser(key, "sp-3")).toBeUndefined();
    expect(store.getForLastUser(key)?.userId).toBe("usr-b");
  });

  it("still gives a reader with a space a session stored without a space", async () => {
    const store = new SessionStore(60_000);
    await store.forUser("usr-a").set(key, done("usr-a", "sp-1"));
    expect(store.getForLastUser(key, "sp-1")?.userId).toBe("usr-a");
  });

  it("still gives a session stored without a space after the id is used in another space", async () => {
    const store = new SessionStore(60_000);
    await store.forUser("usr-a").set(key, done("usr-a", "sp-1"));
    await store.forUser("usr-b", "sp-2").set(key, done("usr-b", "sp-2"));
    expect(store.getForLastUser(key, "sp-3")?.userId).toBe("usr-a");
    expect(store.getForLastUser(key, "sp-2")?.userId).toBe("usr-b");
  });
});

// ── Commands and other readers ───────────────────────────────────────────────

describe("readers of a session", () => {
  beforeEach(() => use(STORES.find(([n]) => n === "SQLite rows")![1]));

  it("keeps the task commands to the sessions of the user who sends them", async () => {
    await startA();
    for (const [command, args] of [["create-task", "x"], ["create-task", "confirm"], ["update-task", "new text"], ["update-task", "confirm"]]) {
      expect((await memCommand("usr-b", command, args)).success, `${command} ${args}`).toBe(false);
    }
    expect(createdTasks).toEqual([]);
  });

  it("keeps the task draft of the owner when another user cancels", async () => {
    await startA();
    await memCommand("usr-a", "create-task", "Fix it");
    await memCommand("usr-b", "create-task", "cancel");
    expect((await memCommand("usr-a", "create-task", "confirm")).success).toBe(true);
    expect(createdTasks).toMatchObject([{ team_id: TEAM, creator_user_id: "usr-a" }]);
  });

  it("gives the client hook of the owner their session after another user used the id", async () => {
    await startA();
    await startB();
    initAuth({ enabled: true, url: coreUrl, timeoutMs: 1000 } as never);
    const app = new Hono();
    app.post("/:agent/:spaceId/v3/hook/recall", (c) => createHookRecallHandler(makeConfig())(c));
    await app.request(`/claude-code/${SPACE}/v3/hook/recall`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-user-key": "sk-usr-a" },
      body: JSON.stringify({ device_id: "dev-1", session_id: SID, cwd: "/w", client: "claude-code", hook_version: "1", prompt: "deploy" }),
    });
    expect(vi.mocked(console.log).mock.calls.map(String).join("\n")).toContain(`session=${SID} user=usr-a agent=agt-a2`);
  });

  it("gives a bridge, which has only the session id, the session of its one user", async () => {
    await startA();
    expect(loadSessionIdsL1(SID)).toMatchObject({ user_id: "usr-a", agent_id: "agt-a2" });
  });

  it.each(["sync", "create-skill"])("runs mem:%s of the owner on the session of the owner", async (command) => {
    await startA();
    await startB();
    coreRequests = [];
    await memCommand("usr-a", command);
    const used = coreRequests.map((r) => r.agent_id).filter(Boolean);
    expect(used.length).toBeGreaterThan(0);
    expect([...new Set(used)]).toEqual(["agt-a2"]);
    expect([...new Set(coreRequests.map((r) => r.user_id).filter(Boolean))].filter((u) => u !== "usr-a")).toEqual([]);
  });

  /** The reset entry as the Responses route of WorkBuddy calls it: its own client name, the `codex:` key. */
  const workbuddyReset = async (userId: string) => {
    const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "mem:session-reset" }] }];
    await stageSessionResetPreHook({
      c: {} as never, config: makeConfig(), body: { input }, agentSource: "workbuddy", sessionKey: SID, spaceId: SPACE,
      userId, isAuxiliary: false, dshHeadless: false, isStream: false, protocol: "responses",
      userText: "mem:session-reset", enabled: true, compositeKeyOverride: `codex:${SID}`,
    });
  };

  it("lets the owner reset a session on the Responses route of WorkBuddy", async () => {
    await startA({ client: "codex" });
    await workbuddyReset("usr-a");
    expect((await resumeA({ client: "codex" })).who).toEqual(["usr-a", "agt-a1"]);
  });

  it("keeps the session of the owner on a reset by another user on that route", async () => {
    await startA({ client: "codex" });
    await startB({ client: "codex" });
    await workbuddyReset("usr-b");
    await restart();
    expect((await resumeA({ client: "codex" })).who).toEqual(A);
  });

  it("does not ask the owner again after the owner said no", async () => {
    expect((await request("usr-a", { client: "codebuddy" })).form).toBe(true);
    const no = [{ role: "user", content: "否，本次不关联" }];
    expect((await request("usr-a", { client: "codebuddy", messages: no })).bypassed).toBe(true);
    await startB({ client: "codebuddy" });
    expect(await request("usr-a", { client: "codebuddy" })).toMatchObject({ form: false, bypassed: true });
    await env.expire();
    await restart();
    expect(await request("usr-a", { client: "codebuddy" })).toMatchObject({ form: false, bypassed: true });
  });
});

// ── Records that are stored already ──────────────────────────────────────────

describe.each(STORES.filter(([n]) => n === "KV in memory" || n === "Redis"))("stored bindings (%s)", (_name, make) => {
  beforeEach(() => use(make));

  it("leaves no field of the record before", async () => {
    await sharedRecord({ userKey: "sk-old" });
    await env.binding.putBinding(SPACE, SID, { outcome: "bypassed", userId: "usr-b" });
    const stored = await env.binding.getBinding(SPACE, SID);
    expect([stored?.teamId, stored?.agentId, stored?.taskId, stored?.userKey]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("writes a shared record with the fields that the version before reads", async () => {
    await startA();
    expect(await env.binding.getBinding(SPACE, SID)).toEqual({
      outcome: "initialized", userId: "usr-a", teamId: TEAM, agentId: "agt-a2", taskId: TASK,
      agentSource: "claude-code", userKey: "sk-usr-a",
    });
  });

  it("uses a bypass without a user, but not its team", async () => {
    await env.binding.putBinding(SPACE, SID, { outcome: "bypassed", teamId: TEAM, agentSource: "claude-code" });
    const identity = { userId: "usr-a", agentSource: "claude-code", sessionId: SID, spaceId: SPACE };
    expect(await getSessionStore().peekForTeam(`claude-code:${SID}`, identity)).toEqual({ state: "registered", teamId: null });
    expect(await resumeA()).toMatchObject({ who: null, bypassed: true, form: false });
  });

  it("resumes from a record that names no client", async () => {
    await sharedRecord({ agentSource: undefined });
    expect((await resumeA()).who).toEqual(A);
  });

  it("does not use a session without a user", async () => {
    await sharedRecord({ userId: undefined });
    expect((await resumeA()).who).toEqual(["usr-a", "agt-a1"]);
  });
});

// ── New operations of the binding stores ─────────────────────────────────────

describe.each(STORES.filter(([n]) => n !== "SQLite rows" && n !== "no stored rows"))("a binding of one user (%s)", (_name, make) => {
  beforeEach(() => use(make));
  const owner = { userId: "usr-a", agentSource: "claude-code" };
  const record = (agentId: string): SessionBinding => ({ outcome: "initialized", userId: "usr-a", teamId: TEAM, agentId, agentSource: "claude-code" });

  it("is kept only when the user has none", async () => {
    await env.binding.keepOwnBinding(SPACE, SID, owner, record("agt-a1"));
    await env.binding.keepOwnBinding(SPACE, SID, owner, record("agt-a2"));
    expect((await env.binding.getOwnBinding(SPACE, SID, owner))?.agentId).toBe("agt-a1");
    await env.binding.deleteOwnBinding(SPACE, SID, owner);
    expect(await env.binding.getOwnBinding(SPACE, SID, owner)).toBeNull();
  });

  it("stays when the user chose again while another user was about to keep the old one", async () => {
    await sharedRecord({});
    const keep = env.binding.keepOwnBinding.bind(env.binding);
    let chosen = false;
    env.binding.keepOwnBinding = async (...args) => {
      if (!chosen) {
        chosen = true;
        await resetBy("usr-a");
        await request("usr-a", { agent: "agt-a1" });
      }
      return keep(...args);
    };
    await startB();
    await env.expire();
    await restart();
    expect((await startA()).who).toEqual(["usr-a", "agt-a1"]);
  });
});
