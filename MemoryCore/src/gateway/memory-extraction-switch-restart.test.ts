import { createServer, type Server } from "node:http";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { batch, exchanges, mark } from "../device-capture/sessions-test-support.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { channel, inside, portOf, API_KEY, stubGatewayEnv } from "./server-lifecycle-test-support.js";
import { TdaiGateway } from "./server.js";

const TEAM = "team-a";
const OTHER_TEAM = "team-b";
const OWNER = "user-a";
const MEMBER = "user-b";
const DEVICE = "user-device";
const OUTSIDER = "user-x";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function modelServer() {
  const state = { bodies: [] as string[] };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      state.bodies.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "reply", object: "chat.completion", created: 0, model: "stub",
        choices: [{ index: 0, message: { role: "assistant", content: "[]" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { state, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
}

async function prepare() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "memory-extraction-switch-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  stubGatewayEnv(dir);
  process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "metadata");
  const metadataDir = path.join(dir, "metadata", "tdai_metadata_default");
  await (await import("node:fs/promises")).mkdir(metadataDir, { recursive: true });
  const seed = new SqliteMetadataStore(path.join(metadataDir, "metadata.db"));
  await seed.init();
  const owner = await seed.createUser({ user_id: OWNER, username: OWNER, external_id: OWNER, auth_provider: "local", user_type: "system_admin" });
  const member = await seed.createUser({ user_id: MEMBER, username: MEMBER, external_id: MEMBER, auth_provider: "local", user_type: "normal" });
  const device = await seed.createUser({ user_id: DEVICE, username: DEVICE, external_id: DEVICE, auth_provider: "local", user_type: "normal" });
  const outsider = await seed.createUser({ user_id: OUTSIDER, username: OUTSIDER, external_id: OUTSIDER, auth_provider: "local", user_type: "normal" });
  await seed.createTeam({ team_id: TEAM, name: TEAM, owner_user_id: owner.user_id });
  await seed.createTeam({ team_id: OTHER_TEAM, name: OTHER_TEAM, owner_user_id: owner.user_id });
  await seed.addTeamMember({ team_id: TEAM, user_id: member.user_id, role: "admin" });
  await seed.addTeamMember({ team_id: TEAM, user_id: device.user_id, role: "member" });
  const keys = {
    owner: (await seed.getDefaultUserKey(OWNER))!.key_value,
    member: (await seed.getDefaultUserKey(MEMBER))!.key_value,
    outsider: (await seed.getDefaultUserKey(OUTSIDER))!.key_value,
  };
  await seed.close();
  const model = await modelServer();
  await writeFile(path.join(dir, "gateway.json"), JSON.stringify({ memory: { extraction: { enabled: true }, pipeline: { enableWarmup: false, everyNConversations: 1 } } }));
  return { dir, model, keys };
}

async function start(dir: string, baseUrl: string) {
  const gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1", apiKey: API_KEY },
    data: { baseDir: dir },
    llm: { baseUrl, apiKey: "test-key", model: "stub" },
  });
  cleanups.push(() => gateway.stop());
  await gateway.start();
  return gateway;
}

async function request(gateway: TdaiGateway, method: string, route: string, key: string, body?: object) {
  const response = await fetch(`http://127.0.0.1:${portOf(gateway)}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "x-tdai-service-id": "default",
      "x-tdai-user-key": key,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

async function save(gateway: TdaiGateway, key: string, mode: "off" | "some" | "all", userIds: string[] = [], teamId = TEAM) {
  return request(gateway, "POST", "/v3/meta/team-memory-extraction/save", key, { team_id: teamId, mode, user_ids: userIds });
}

async function add(gateway: TdaiGateway, key: string, userId: string, content: string, extra: Record<string, unknown> = {}, teamId = TEAM) {
  return request(gateway, "POST", "/v2/conversation/add", key, {
    session_id: "switch-session", team_id: teamId, agent_id: "agent-a", user_id: userId,
    messages: [{ role: "user", content, ...extra }],
  });
}

async function waitForBodies(model: Awaited<ReturnType<typeof modelServer>>, count: number) {
  await vi.waitFor(() => expect(model.state.bodies).toHaveLength(count), { timeout: 30_000, interval: 100 });
}

async function checkpointFiles(dir: string) {
  const paths = [path.join(dir, ".metadata", "checkpoint.json"), path.join(dir, ".metadata", "recall_checkpoint.json")];
  const found: string[] = [];
  for (const file of paths) {
    try { await access(file); found.push(file); } catch { /* this gateway mode may use the other checkpoint name */ }
  }
  return found;
}

async function readCheckpoint(dir: string) {
  for (const file of await checkpointFiles(dir)) {
    const checkpoint = JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
    if (checkpoint.runner_states?.["switch-session"]) return checkpoint;
  }
  throw new Error("no switch-session checkpoint found");
}

async function readCheckpoints(dir: string) {
  const checkpoints: Record<string, any>[] = [];
  for (const file of await checkpointFiles(dir)) checkpoints.push(JSON.parse(await readFile(file, "utf8")) as Record<string, any>);
  return checkpoints.filter((checkpoint) => checkpoint.runner_states?.["switch-session"]);
}

describe("memory extraction switch", () => {
  it("skips old chats after a restart and extracts a new chat after enabling the team", async () => {
    const t = await prepare();
    const first = await start(t.dir, t.model.baseUrl);
    await add(first, t.keys.owner, OWNER, "old chat must stay out");
    expect(t.model.state.bodies).toHaveLength(0);
    await expect(save(first, t.keys.owner, "all")).resolves.toMatchObject({ status: 200 });
    await first.stop();

    const second = await start(t.dir, t.model.baseUrl);
    await vi.waitFor(() => expect(t.model.state.bodies).toHaveLength(0), { timeout: 2_000, interval: 100 });
    await add(second, t.keys.owner, OWNER, "new chat may be extracted");
    await waitForBodies(t.model, 1);
    expect(t.model.state.bodies[0]).toContain("new chat may be extracted");
    expect(t.model.state.bodies[0]).not.toContain("old chat must stay out");
    let checkpoint!: Record<string, any>;
    await vi.waitFor(async () => {
      checkpoint = await readCheckpoint(t.dir);
      expect(checkpoint.runner_states["switch-session"].last_l1_cursor).toBeGreaterThan(0);
    }, { timeout: 5_000, interval: 100 });
    expect(checkpoint.runner_states["switch-session"].last_l1_cursor).toBeGreaterThan(0);
    expect(checkpoint.runner_states["switch-session"].l1_replay_guard).toEqual([]);
    await second.stop();
  }, 60_000);

  it("skips a directly queued L1 task before the first switch and reads only the new chat after enabling", async () => {
    const t = await prepare();
    const gateway = await start(t.dir, t.model.baseUrl);
    await add(gateway, t.keys.owner, OWNER, "old chat must stay out");
    await vi.waitFor(() => expect(t.model.state.bodies).toHaveLength(0), { timeout: 2_000, interval: 100 });

    const backend = (inside(gateway) as unknown as { stateBackend: LocalStateBackend }).stateBackend;
    const query = vi.spyOn(VectorStore.prototype, "queryL0GroupedBySessionId");
    query.mockClear();
    await backend.enqueueTask({
      id: "direct-l1-task", type: "L1", instanceId: "default", sessionId: "switch-session", teamId: TEAM, agentId: "agent-a",
      priority: 0, data: { instanceId: "default", teamId: TEAM, agentId: "agent-a" }, createdAt: Date.now(),
    });
    await vi.waitFor(async () => expect((await readCheckpoint(t.dir)).runner_states["switch-session"].last_l1_cursor).toBeGreaterThan(0), { timeout: 5_000, interval: 100 });
    expect(query).not.toHaveBeenCalled();

    await save(gateway, t.keys.owner, "all");
    await add(gateway, t.keys.owner, OWNER, "new chat may be extracted");
    await waitForBodies(t.model, 1);
    expect(t.model.state.bodies[0]).toContain("new chat may be extracted");
    expect(t.model.state.bodies[0]).not.toContain("old chat must stay out");
  }, 60_000);

  it("extracts selected members first and extracts other members only after all is saved", async () => {
    const t = await prepare();
    const gateway = await start(t.dir, t.model.baseUrl);
    await save(gateway, t.keys.owner, "some", [MEMBER]);
    await add(gateway, t.keys.member, MEMBER, "member chat is enabled");
    await add(gateway, t.keys.owner, OWNER, "owner chat is disabled");
    await waitForBodies(t.model, 1);
    expect(t.model.state.bodies[0]).toContain("member chat is enabled");
    expect(t.model.state.bodies[0]).not.toContain("owner chat is disabled");

    await save(gateway, t.keys.owner, "all");
    await add(gateway, t.keys.owner, OWNER, "owner chat is enabled now");
    await waitForBodies(t.model, 2);
    expect(t.model.state.bodies[1]).toContain("owner chat is enabled now");
    expect(t.model.state.bodies[1]).not.toContain("owner chat is disabled");
  }, 60_000);

  it("uses the chat team when one team is on and another team is off", async () => {
    const t = await prepare();
    const gateway = await start(t.dir, t.model.baseUrl);
    await save(gateway, t.keys.owner, "all", [], OTHER_TEAM);
    await add(gateway, t.keys.owner, OWNER, "chat from the off team", {}, TEAM);
    await add(gateway, t.keys.owner, OWNER, "chat from the on team", {}, OTHER_TEAM);
    await waitForBodies(t.model, 1);
    expect(t.model.state.bodies[0]).toContain("chat from the on team");
    expect(t.model.state.bodies[0]).not.toContain("chat from the off team");
  }, 60_000);

  it("allows team admins and system admins and rejects a non-member", async () => {
    const t = await prepare();
    const gateway = await start(t.dir, t.model.baseUrl);
    expect((await save(gateway, t.keys.member, "all")).status).toBe(200);
    expect((await save(gateway, t.keys.outsider, "off")).status).toBe(403);
    expect((await save(gateway, t.keys.owner, "off")).status).toBe(200);
  });

  it("does not read a chat sent while off when the team is enabled again", async () => {
    const t = await prepare();
    const gateway = await start(t.dir, t.model.baseUrl);
    await save(gateway, t.keys.owner, "all");
    await add(gateway, t.keys.owner, OWNER, "chat before the off switch");
    await waitForBodies(t.model, 1);
    await save(gateway, t.keys.owner, "off");
    await add(gateway, t.keys.owner, OWNER, "chat during the off period");
    await vi.waitFor(() => expect(t.model.state.bodies).toHaveLength(1), { timeout: 2_000, interval: 100 });
    await save(gateway, t.keys.owner, "all");
    await add(gateway, t.keys.owner, OWNER, "chat after enabling again");
    await waitForBodies(t.model, 2);
    expect(t.model.state.bodies[1]).toContain("chat after enabling again");
    expect(t.model.state.bodies[1]).not.toContain("chat during the off period");
  }, 60_000);

  it("closes an old failure while skipping the off-period chat", async () => {
    const t = await prepare();
    const gateway = await start(t.dir, t.model.baseUrl);
    await add(gateway, t.keys.owner, OWNER, "chat from before the switch");
    const checkpointFile = path.join(t.dir, ".metadata", "checkpoint.json");
    const staleCheckpoint = { runner_states: {
      "switch-session": {
        last_l1_cursor: 0,
        l1_failure: {
          group_key: "switch-session",
          failure_class: "transient",
          reason: "old failure",
          det_attempts: 0,
          transient_streak: 1,
          first_at: Date.now() - 3_600_000,
          last_at: Date.now() - 3_600_000,
        },
      },
    } };
    await writeFile(checkpointFile, JSON.stringify(staleCheckpoint));
    await writeFile(path.join(t.dir, ".metadata", "recall_checkpoint.json"), JSON.stringify(staleCheckpoint));
    await expect(save(gateway, t.keys.owner, "all")).resolves.toMatchObject({ status: 200 });
    await gateway.stop();
    const restarted = await start(t.dir, t.model.baseUrl);
    await add(restarted, t.keys.owner, OWNER, "new chat after the switch");
    await waitForBodies(t.model, 1);
    expect(t.model.state.bodies[0]).toContain("new chat after the switch");
    expect(t.model.state.bodies[0]).not.toContain("chat from before the switch");
    await vi.waitFor(async () => {
      const checkpoints = await readCheckpoints(t.dir);
      expect(checkpoints.some((checkpoint) => checkpoint.runner_states["switch-session"].l1_failure === null)).toBe(true);
    }, { timeout: 5_000, interval: 100 });
  }, 60_000);

  it("does not extract late or teamless chats after the team switch", async () => {
    const t = await prepare();
    const gateway = await start(t.dir, t.model.baseUrl);
    const switched = await save(gateway, t.keys.owner, "all");
    const onSince = Date.parse(switched.body.data.on_since as string);
    const old = new Date(onSince - 10_000).toISOString();
    await add(gateway, t.keys.owner, OWNER, "late v2 chat", { timestamp: old, recorded_at: old });
    await add(gateway, t.keys.owner, OWNER, "late v2 fallback timestamp", { timestamp: old });
    const capture = await request(gateway, "POST", "/capture", t.keys.owner, {
      session_key: "teamless-capture", user_content: "teamless old chat", assistant_content: "teamless answer",
    });
    expect(capture.status).toBe(200);
    const meta = await inside(gateway).ensureMetadataService("default");
    const deviceKey = await (meta as unknown as { createUserKey(userId: string, input: object, admin: boolean): Promise<{ key_value: string }> })
      .createUserKey(DEVICE, { name: "paseo:late", kind: "device" }, true);
    const socket = await channel(portOf(gateway), { userKey: deviceKey.key_value, install: "late-install" });
    expect((await socket.capture(1, batch(exchanges(1), [mark("late-device-turn", 3)]))).status).toBe(200);
    await inside(gateway).deviceCapture.settle();
    const newCapture = await request(gateway, "POST", "/capture", t.keys.owner, {
      session_key: "teamless-new-capture", user_content: "teamless new chat", assistant_content: "teamless new answer",
    });
    expect(newCapture.status).toBe(200);
    await vi.waitFor(async () => {
      const checkpoint = await readCheckpoint(t.dir);
      expect(checkpoint.runner_states["switch-session"].last_l1_cursor).toBeGreaterThan(0);
    }, { timeout: 5_000, interval: 100 });
    expect(t.model.state.bodies).toHaveLength(0);
  }, 60_000);
});
