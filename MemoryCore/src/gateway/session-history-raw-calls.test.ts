/**
 * `/v3/session-history/raw-calls` and `raw-call`: the model calls of a session as they are in the Langfuse of the team,
 * over a real capture store and a Langfuse on a local port.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeviceCaptureService, type CaptureRow, type CaptureTurnMark } from "../device-capture/service.js";
import { turnTraceId } from "../device-capture/langfuse-trace.js";
import { DeviceCaptureStore, type TurnRecord } from "../device-capture/store.js";
import { claudeExchangeRows, fakeLangfuse, sendJson, type FakeRequest } from "../device-capture/test-support.js";
import type { TeamLangfuseEntity } from "../metadata/types.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { loadGatewayConfig } from "./config.js";
import { TdaiGateway } from "./server.js";
import { makeSessionHistoryRouteTable } from "./session-history-handlers.js";

const T0 = Date.parse("2026-12-26T04:00:00Z");
const AUTH = { serviceId: "default", apiKey: "key" };
const CALLER = { userKey: "k", serviceId: "default" };
const SECRET = "sk-lf-very-secret-value";

const traceOf = (turnId: string, device = "dev-a") => turnTraceId({ deviceId: device, streamId: "s1", sessionId: "sess-1", turnId });

let dir: string;
let store: DeviceCaptureStore;
let service: DeviceCaptureService;
let langfuse: Awaited<ReturnType<typeof fakeLangfuse>>;
/** The pages that Langfuse answers to a list, by cursor (`""` is the first), and the call that it answers to a read. */
let pages: Record<string, { ids: [string, string][]; next?: string }>;
let one: Record<string, unknown> | null;
let status: number;
let connection: TeamLangfuseEntity | null;

const observation = ([id, traceId]: [string, string]) => ({
  id, traceId, startTime: "2026-12-26T04:00:01.000Z", endTime: "2026-12-26T04:00:02.000Z", model: "claude-x", usageDetails: { input: 3, output: 4 },
});

function answer(req: FakeRequest, res: Parameters<Parameters<typeof fakeLangfuse>[0]>[1]): void {
  if (status !== 200) return sendJson(res, {}, status);
  // What the export asks: the health, then the POST of a turn.
  if (req.path === "/api/public/health" || req.path === "/api/public/otel/v1/traces") return sendJson(res, {});
  if (req.query.has("filter")) return sendJson(res, { data: one ? [one] : [], meta: {} });
  const page = pages[req.query.get("cursor") ?? ""]!;
  sendJson(res, { data: page.ids.map(observation), meta: page.next ? { cursor: page.next } : {} });
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "raw-calls-"));
  store = new DeviceCaptureStore(path.join(dir, "metadata.db"));
  store.init();
  service = new DeviceCaptureService({
    store,
    sink: { upsert: async () => undefined, deleteIds: async () => undefined },
    checkTask: async ({ claim }) => ({ taskId: claim ?? null, teamId: claim ?? null, refused: false }),
    resolveIdentity: async (_userId, taskTeamId) => {
      const teamId = taskTeamId ?? "team-a";
      return { teamId, identity: { teamId, agentId: "agent-1", taskId: "default" }, reason: null };
    },
    now: () => T0 + 3_600_000,
    log: { info: () => undefined, warn: () => undefined },
  });
  const add = async (device: string, userId: string, turnId: string, seq: number, team?: string) => {
    const rows = claudeExchangeRows(seq, "ag1", `question ${turnId}`, "answer", T0 + seq * 1000) as CaptureRow[];
    const mark: CaptureTurnMark = { turn_id: turnId, session_id: "sess-1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: seq + 2, ended_at: T0 + seq * 1000, injected: null, ...(team ? { task_id: team } : {}) };
    await service.ingest({ deviceId: device, userId }, { batch_id: `${device}-${turnId}`, stream_id: "s1", from_seq: seq, to_seq: seq + 2, rows, turns: [mark] }, CALLER);
    await service.settle();
  };
  await add("dev-a", "user-a", "t1", 1);
  await add("dev-a", "user-a", "t2", 4);
  await add("dev-a", "user-a", "of-team-b", 7, "team-b");
  await add("dev-b", "user-b", "of-user-b", 1);
  status = 200;
  pages = { "": { ids: [["o2", traceOf("t2")], ["x1", traceOf("of-team-b")], ["x2", traceOf("of-user-b", "dev-b")], ["x3", "not-a-trace-of-core"], ["o1", traceOf("t1")]] } };
  one = { id: "o1", traceId: traceOf("t1"), input: "the request", output: "the response", metadata: { cut: "true" } };
  langfuse = await fakeLangfuse(answer);
  connection = { team_id: "team-a", enabled: true, host: langfuse.url, public_key: "pk", secret_key: SECRET, project_name: "A", version: 1, updated_at: "2026-12-26T00:00:00.000Z" };
});

afterEach(async () => {
  service.stop();
  store.close();
  await langfuse.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(route: "raw-calls" | "raw-call", over: Record<string, unknown> = {}) {
  const deps = { getTeamLangfuse: async (_instanceId: string, teamId: string) => (connection?.team_id === teamId ? connection : null), getCaptureStore: () => store };
  const body = { team_id: "team-a", user_id: "user-a", session_id: "sess-1", ...over };
  return await makeSessionHistoryRouteTable()[`/v3/session-history/${route}`]!(body, AUTH, "req-1", deps) as { code: number; message: string; data: any };
}

describe("the list of the raw calls", () => {
  it("keeps the team rows from a long session in their old order", async () => {
    const all = Array.from({ length: 514 }, (_, i) => ({
      deviceId: i < 257 ? "dev-old" : "dev-sessions", streamId: "s1", turnId: `long-${i}`, userId: "user-a", sessionId: "sess-1",
      tool: "claude", agentKey: "ag1", pid: null, startSeq: i * 3, endSeq: i * 3 + 2, endedAt: T0 + i,
      injected: null, project: null, complete: true, l0Done: true, recorded: true, taskClaim: null, taskClaimKind: "absent",
      taskId: null, teamId: i % 2 === 0 ? "team-a" : "team-b", resolved: true, l0Rounds: 0, rev: 0,
    })) as TurnRecord[];
    const expected = all.filter((turn) => turn.teamId === "team-a").sort((a, b) => b.endedAt - a.endedAt || (a.turnId < b.turnId ? 1 : -1));
    const read = vi.spyOn(store, "sessionTurns").mockResolvedValue(all);
    pages = { "": { ids: expected.map((turn, i) => [`o${i}`, turnTraceId(turn)]) } };

    const reply = await call("raw-calls");

    expect(reply.data.calls.map((row: { trace_id: string }) => row.trace_id)).toEqual(expected.map(turnTraceId));
    expect(reply.data.calls.length).toBe(257);
    expect(read).toHaveBeenCalledWith("user-a", "sess-1", 0, Number.MAX_SAFE_INTEGER);
  });

  it("lists only the calls of turns of this team, user and session", async () => {
    const reply = await call("raw-calls");
    expect(reply.code).toBe(0);
    expect(reply.data).toEqual({
      calls: ["o2", "o1"].map((id) => ({ id, trace_id: traceOf(id === "o2" ? "t2" : "t1"), started_at: "2026-12-26T04:00:01.000Z", ended_at: "2026-12-26T04:00:02.000Z", model: "claude-x", input_tokens: 3, output_tokens: 4 })),
      next_cursor: null,
    });
    const asked = langfuse.requests[0]!.query;
    expect([asked.get("sessionId"), asked.get("userId")]).toEqual(["sess-1", "user-a"]);
    // One day before the turn that ended first.
    expect(asked.get("fromStartTime")).toBe(new Date(T0 + 1000 - 86_400_000).toISOString());
  });

  it("goes on from the cursor, and follows pages with no call of the session for at most five pages", async () => {
    pages = { c0: { ids: [["o2", traceOf("t2")]], next: "c1" } };
    expect((await call("raw-calls", { cursor: "c0" })).data).toMatchObject({ calls: [{ id: "o2" }], next_cursor: "c1" });

    const foreign: [string, string][] = [["x", traceOf("of-team-b")]];
    pages = { "": { ids: foreign, next: "1" }, 1: { ids: [], next: "2" }, 2: { ids: [["o1", traceOf("t1")]], next: "3" } };
    expect((await call("raw-calls")).data).toMatchObject({ calls: [{ id: "o1" }], next_cursor: "3" });

    pages = Object.fromEntries(["", "1", "2", "3", "4", "5"].map((c, i) => [c, { ids: foreign, next: String(i + 1) }]));
    const before = langfuse.requests.length;
    expect((await call("raw-calls")).data).toEqual({ calls: [], next_cursor: "5" });
    expect(langfuse.requests.length - before).toBe(5);
  });

  it("asks nothing for a session that Core does not know as one of this team and user", async () => {
    for (const over of [{ session_id: "other" }, { user_id: "nobody" }]) {
      expect((await call("raw-calls", over)).data).toEqual({ calls: [], next_cursor: null });
    }
    expect(langfuse.requests).toEqual([]);
  });
});

describe("one raw call", () => {
  const ref = { trace_id: traceOf("t1"), id: "o1" };

  it("gives the request and the response, and says that the call was cut", async () => {
    expect((await call("raw-call", ref)).data).toEqual({ request: "the request", response: "the response", cut: true });
  });

  it.each([
    ["another team", { trace_id: traceOf("of-team-b"), id: "x1" }],
    ["another user", { trace_id: traceOf("of-user-b", "dev-b"), id: "x2" }],
    ["no turn of Core", { trace_id: "not-a-trace-of-core", id: "x3" }],
  ])("refuses a call of %s before it asks Langfuse", async (_name, over) => {
    expect(await call("raw-call", over)).toMatchObject({ code: 404, message: "RAW_CALL_NOT_FOUND" });
    expect(langfuse.requests).toEqual([]);
  });

  it("refuses an answer with another id or trace, and a call that Langfuse does not have", async () => {
    for (const answerOfLangfuse of [{ ...one, id: "o9" }, { ...one, traceId: traceOf("of-team-b") }, null]) {
      one = answerOfLangfuse;
      expect(await call("raw-call", ref)).toMatchObject({ code: 404, message: "RAW_CALL_NOT_FOUND" });
    }
  });
});

describe("the raw routes without a working Langfuse", () => {
  const ref = { trace_id: traceOf("t1"), id: "o1" };

  it("say that the team has no connection, or that it is off", async () => {
    for (const row of [null, { ...connection!, enabled: false }]) {
      connection = row;
      expect(await call("raw-calls")).toMatchObject({ code: 409, message: "LANGFUSE_NOT_ENABLED" });
      expect(await call("raw-call", ref)).toMatchObject({ code: 409, message: "LANGFUSE_NOT_ENABLED" });
    }
    expect(langfuse.requests).toEqual([]);
  });

  it.each([[401, 422, "LANGFUSE_KEYS_REFUSED"], [500, 503, "LANGFUSE_UNREACHABLE"]])("report HTTP %i of Langfuse as %i %s, with no secret", async (from, code, message) => {
    status = from;
    for (const reply of [await call("raw-calls"), await call("raw-call", ref)]) {
      expect(reply).toMatchObject({ code, message });
      expect(JSON.stringify(reply)).not.toContain(SECRET);
    }
  });

  it("ask for the fields they need", async () => {
    expect(await call("raw-call", { id: "o1" })).toMatchObject({ code: 400 });
    expect(await call("raw-calls", { user_id: undefined })).toMatchObject({ code: 400 });
  });
});

describe("a running gateway", () => {
  const ENV = ["TDAI_METADATA_SQLITE_BASE_DIR", "TDAI_METADATA_BACKEND", "DEVICE_LOGINS_ENABLED", "DEVICE_LOGIN_KEYS", "DEVICE_LOGIN_REDIS_URL", "LANGFUSE_ENABLED"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV) (saved[key] = process.env[key], delete process.env[key]);
    process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "gateway-metadata");
    process.env.DEVICE_LOGINS_ENABLED = "true";
    process.env.DEVICE_LOGIN_KEYS = `k1:${randomBytes(32).toString("base64")}`;
  });
  afterEach(() => {
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("sends a turn to the Langfuse of its team and reads it back through the raw route", async () => {
    const gateway = new TdaiGateway({ deployMode: "standalone", instanceId: "default", server: { port: 0, host: "127.0.0.1" }, data: { baseDir: dir }, memory: loadGatewayConfig().memory });
    await gateway.start();
    try {
      const inside = gateway as unknown as { server: Server; deviceCapture: DeviceCaptureService; deviceCaptureStore: DeviceCaptureStore; ensureMetadataService(id: string): Promise<MetadataService> };
      const meta = await inside.ensureMetadataService("default");
      const { store: metaStore } = meta as unknown as { store: import("../metadata/store/interface.js").IMetadataStore };
      const user = await metaStore.createUser({ auth_provider: "local", external_id: "u", username: "u" });
      const team = await metaStore.createTeam({ name: "t", owner_user_id: user.user_id });
      await metaStore.addTeamMember({ team_id: team.team_id, user_id: user.user_id, role: "admin" });
      await metaStore.upsertTeamLangfuse({ team_id: team.team_id, enabled: true, host: langfuse.url, public_key: "pk", secret_key: SECRET, project_name: "A" });

      const rows = claudeExchangeRows(1, "ag1", "question", "answer", Date.now() - 5000) as CaptureRow[];
      await inside.deviceCapture.ingest({ deviceId: "dev-g", userId: user.user_id }, {
        batch_id: "g1", stream_id: "s1", from_seq: 1, to_seq: 3, rows,
        turns: [{ turn_id: "g-turn", session_id: "sess-1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: 3, ended_at: Date.now(), injected: null }],
      }, CALLER);
      await inside.deviceCapture.settle();
      await inside.deviceCapture.exportPass();
      expect(langfuse.requests.map((r) => r.path)).toContain("/api/public/otel/v1/traces");

      pages = { "": { ids: [["o-g", traceOf("g-turn", "dev-g")]] } };
      const { port } = inside.server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/v3/session-history/raw-calls`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": "default" },
        body: JSON.stringify({ team_id: team.team_id, user_id: user.user_id, session_id: "sess-1" }),
      });
      expect(await res.json()).toMatchObject({ code: 0, data: { calls: [{ id: "o-g" }] } });
    } finally {
      await gateway.stop();
    }
  }, 30_000);
});
