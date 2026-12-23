/**
 * `/v3/session-history/*` over a real SQLite store and local file storage.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MemoryGenerationLogStore, buildGenerationLogIdentity, buildPromptGenerationRef } from "../core/memory-generation-log/store.js";
import { generationSessionRows, type MemoryGenerationLog } from "../core/memory-generation-log/types.js";
import { listLocalProfiles } from "../core/profile/profile-sync.js";
import { buildProfileIsolationScope } from "../core/profile/profile-scope.js";
import { scopeProfileStorageView, StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { makeSessionHistoryRouteTable } from "./session-history-handlers.js";
import { handleV2Route } from "./v2-router.js";

const DAY = 24 * 60 * 60 * 1000;
const INSTANCE = "instance-1";
const AUTH = { serviceId: INSTANCE, apiKey: "key" };
const SESSION = { team_id: "team-1", user_id: "user-1", agent_id: "agent-1", session_id: "session-1" };

let dir: string;
let store: VectorStore;
let storage: StorageAdapter;
let messageNo = 0;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-history-test-"));
  store = new VectorStore(path.join(dir, "memory.db"), 0);
  store.init();
  storage = new StorageAdapter(new LocalStorageBackend(path.join(dir, "files")));
});
afterEach(async () => {
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function call(route: "list" | "get", body: unknown, deps: unknown = { getStore: () => store, getStorage: () => storage }) {
  const table = makeSessionHistoryRouteTable();
  return await table[`/v3/session-history/${route}`]!(body, AUTH, "req-1", deps) as { code: number; message: string; data: any };
}

/** One L0 message. `daysAgo` sets the message time. */
function message(session: Partial<typeof SESSION>, o: { id?: string; role?: string; text?: string; daysAgo?: number; atMs?: number } = {}): string {
  const s = { ...SESSION, ...session };
  const id = o.id ?? `msg-${++messageNo}`;
  const timestamp = o.atMs ?? Date.now() - (o.daysAgo ?? 0) * DAY;
  store.upsertL0({
    id, sessionKey: `key-${s.session_id}`, sessionId: s.session_id,
    teamId: s.team_id, userId: s.user_id, agentId: s.agent_id,
    role: o.role ?? "user", messageText: o.text ?? "hello",
    recordedAt: new Date(timestamp).toISOString(), timestamp,
  }, undefined);
  return id;
}

function memory(id: string, sourceIds: string[], session: Partial<typeof SESSION> = {}): void {
  const s = { ...SESSION, ...session };
  const at = "2026-12-01T00:00:00.000Z";
  store.upsertL1({
    id, content: `content of ${id}`, type: "episodic", priority: 50, scene_name: "work",
    source_message_ids: sourceIds, metadata: {}, timestamps: [at], createdAt: at, updatedAt: at,
    sessionKey: `key-${s.session_id}`, sessionId: s.session_id,
    teamId: s.team_id, userId: s.user_id, agentId: s.agent_id,
  }, undefined);
}

/** Write one run log and its session rows, as the pipeline does. */
async function run(
  layer: "l1" | "l2" | "l3",
  atMs: number,
  extra: Partial<MemoryGenerationLog> = {},
  sessions?: Array<{ sessionId: string; userId?: string }>,
): Promise<MemoryGenerationLog> {
  const status = extra.status ?? "succeeded";
  const identity = buildGenerationLogIdentity(layer, atMs, undefined, status);
  const log: MemoryGenerationLog = {
    schema_version: 1, log_id: identity.logId, generation_id: identity.generationId, instance_id: INSTANCE,
    layer, status, team_id: SESSION.team_id, agent_id: SESSION.agent_id,
    user_id: layer === "l3" ? undefined : SESSION.user_id,
    session_id: layer === "l3" ? undefined : SESSION.session_id,
    prompt: buildPromptGenerationRef(undefined, layer), input_refs: [], output_refs: [], started_at_ms: atMs, finished_at_ms: atMs, latency_ms: 0,
    ...extra,
  };
  await new MemoryGenerationLogStore(storage, INSTANCE).write(log, identity.key);
  store.upsertMemoryGenerationSessions(generationSessionRows(
    log, identity.key, sessions ?? (layer === "l3" ? [{ sessionId: "", userId: "" }] : undefined),
  ));
  return log;
}

/** Write topic and profile files of the test team and agent; return their record ids by file name. */
async function documents(files: Record<string, string>): Promise<Record<string, string>> {
  const isolation = { teamId: SESSION.team_id, agentId: SESSION.agent_id };
  const scope = buildProfileIsolationScope(isolation);
  const scoped = scopeProfileStorageView(storage, `profiles/${encodeURIComponent(scope)}/`, isolation);
  for (const [name, text] of Object.entries(files)) {
    await scoped.writeFile(name === "persona.md" ? name : `scene_blocks/${name}`, text);
  }
  const profiles = await listLocalProfiles("", scoped, { scope, isolation });
  return Object.fromEntries(profiles.map((p) => [p.filename, p.id]));
}

const ids = (res: { data: { sessions: Array<{ session_id: string }> } }) => res.data.sessions.map((s) => s.session_id);

describe("session-history/list", () => {
  it("gives the newest session first, with the values of the whole session", async () => {
    message({}, { role: "assistant", text: "welcome", daysAgo: 3 });
    message({}, { text: `first question ${"x".repeat(80)}`, daysAgo: 2 });
    message({}, { text: "second question", daysAgo: 1 });
    message({ session_id: "session-2" }, { daysAgo: 0 });
    memory("m1", []);
    await run("l1", Date.now(), { status: "failed" });

    const res = await call("list", { team_id: "team-1" });

    expect(ids(res)).toEqual(["session-2", "session-1"]);
    const [newest, older] = res.data.sessions;
    expect(older).toMatchObject({
      user_id: "user-1", agent_id: "agent-1", message_count: 3, l1_count: 1, has_failed_run: true,
      first_user_message: `first question ${"x".repeat(45)}`,
    });
    expect(Date.parse(older.first_ts)).toBeLessThan(Date.parse(older.last_ts));
    expect(newest).toMatchObject({ message_count: 1, l1_count: 0, has_failed_run: false });
  });

  it("filters by user and by a part of the session id, with % and _ as plain characters", async () => {
    message({ session_id: "abc_1" });
    message({ session_id: "abcX1" });
    message({ session_id: "50%done", user_id: "user-2" });
    message({ session_id: "500done" });

    expect(ids(await call("list", { team_id: "team-1", user_id: "user-2" }))).toEqual(["50%done"]);
    expect(ids(await call("list", { team_id: "team-1", session_id_contains: "c_1" }))).toEqual(["abc_1"]);
    expect(ids(await call("list", { team_id: "team-1", session_id_contains: "0%d" }))).toEqual(["50%done"]);
  });

  it("never shows the session of messages without a session, or another team", async () => {
    message({ session_id: "default" });
    message({ session_id: "session-of-other-team", team_id: "team-2" });
    message({});

    expect(ids(await call("list", { team_id: "team-1" }))).toEqual(["session-1"]);
  });

  it("selects messages by a time range, when one is given", async () => {
    message({}, { daysAgo: 100 });
    message({}, { daysAgo: 1 });
    message({ session_id: "old-only" }, { daysAgo: 100 });
    const from = new Date(Date.now() - 10 * DAY).toISOString();

    const res = await call("list", { team_id: "team-1", time_start: from });

    expect(ids(res)).toEqual(["session-1"]);
    expect(res.data.sessions[0].message_count).toBe(1);
    expect(ids(await call("list", { team_id: "team-1", time_end: from }))).toEqual(["old-only", "session-1"]);
  });

  it("reaches a session older than 30 days by load more, over months with no session", async () => {
    message({ session_id: "recent" }, { daysAgo: 1 });
    message({ session_id: "three-months" }, { daysAgo: 90 });
    message({ session_id: "seven-months" }, { daysAgo: 210 });

    expect(ids(await call("list", { team_id: "team-1", limit: 2 }))).toEqual(["recent", "three-months"]);
    expect(ids(await call("list", { team_id: "team-1", limit: 2, offset: 2 }))).toEqual(["seven-months"]);
    expect(ids(await call("list", { team_id: "team-1", limit: 1, offset: 1 }))).toEqual(["three-months"]);
    expect(ids(await call("list", { team_id: "team-1", limit: 2, offset: 3 }))).toEqual([]);
  });

  it("gives the values of the whole session on a page that the newest messages fill", async () => {
    const old = Date.now() - 60 * DAY;
    message({}, { text: "first question", atMs: old });
    message({}, { daysAgo: 1 });
    message({ session_id: "older" }, { daysAgo: 90 });

    const [newest] = (await call("list", { team_id: "team-1", limit: 1 })).data.sessions;

    expect(newest).toMatchObject({
      session_id: "session-1", message_count: 2, first_user_message: "first question", first_ts: new Date(old).toISOString(),
    });
  });

  it("finds a session older than 30 days by part of its id and by user", async () => {
    message({ session_id: "recent" });
    message({ session_id: "old-session", user_id: "user-2" }, { daysAgo: 400 });

    expect(ids(await call("list", { team_id: "team-1", session_id_contains: "old" }))).toEqual(["old-session"]);
    expect(ids(await call("list", { team_id: "team-1", user_id: "user-2" }))).toEqual(["old-session"]);
  });

  it("is reachable through the router", async () => {
    message({});
    const req = Object.assign(Readable.from([]), {
      headers: { authorization: "Bearer key", "x-tdai-service-id": INSTANCE },
      method: "POST",
    });
    let sent: any;
    const handled = await handleV2Route(
      req as never, {} as never, "/v3/session-history/list", "POST",
      (async () => ({ team_id: "team-1" })) as never,
      ((_res: unknown, _status: number, body: unknown) => { sent = body; }) as never,
      { getStore: () => store, getStorage: () => storage, getEmbedding: () => undefined, logger: { info() {}, warn() {}, error() {}, debug() {} } } as never,
      makeSessionHistoryRouteTable(),
    );

    expect(handled).toBe(true);
    expect(sent.data.sessions).toHaveLength(1);
  });
});

describe("session-history/get", () => {
  it("returns the L1 memories with the place of their source messages in the session", async () => {
    const start = Date.now() - DAY;
    message({}, { id: "a", atMs: start });
    message({}, { id: "b", atMs: start + 1000 });
    message({}, { id: "c", atMs: start + 2000 });
    message({ session_id: "session-2" }, { id: "other", atMs: start });
    memory("m1", ["c", "gone", "other", "b"]);

    const res = await call("get", SESSION);

    expect(res.data.l1_records).toHaveLength(1);
    expect(res.data.l1_records[0]).toMatchObject({
      id: "m1", content: "content of m1", source_message_ids: ["c", "gone", "other", "b"], source_positions: [2, 3],
    });
  });

  it("gives the place of the source messages for every L1 decision, stored or not", async () => {
    const start = Date.now() - DAY;
    message({}, { id: "a", atMs: start });
    message({}, { id: "b", atMs: start + 1000 });
    message({}, { id: "c", atMs: start + 2000 });
    const decision = { text: "likes tea", type: "persona" as const, old_memories: [] };
    // No L1 record exists: one memory was skipped, one was not stored.
    await run("l1", 1000, {
      status: "failed",
      decisions: [
        { ...decision, action: "skip", source_message_ids: ["c", "gone", "b"] },
        { ...decision, action: "store", source_message_ids: ["gone"] },
      ],
    });

    const res = await call("get", SESSION);

    expect(res.data.l1_records).toEqual([]);
    expect(res.data.l1_runs[0].decisions.map((d: { source_positions: number[] }) => d.source_positions)).toEqual([[2, 3], []]);
  });

  it("returns the L1 runs, the L2 runs with their changed topics, and the L3 run", async () => {
    const topics = await documents({ "a.md": "topic a\nnew line\n", "b.md": "topic b\n", "persona.md": "profile\n" });
    message({});
    await run("l3", 500);
    await run("l1", 1000, { decisions: [{ text: "likes tea", type: "persona", action: "store", old_memories: [], source_message_ids: [] }] });
    await run("l2", 2000, {
      output_refs: [
        { layer: "l2", record_id: topics["a.md"]! },
        { layer: "l2", record_id: topics["b.md"]! },
      ],
      added_lines: { [topics["a.md"]!]: ["new line"], "profile:v1:removed": [] },
    }, [{ sessionId: "session-1", userId: "user-1" }, { sessionId: "session-2", userId: "user-1" }, { sessionId: "session-3", userId: "user-2" }]);
    const l3 = await run("l3", 3000, {
      output_refs: [{ layer: "l3", record_id: topics["persona.md"]! }],
      added_lines: { [topics["persona.md"]!]: ["profile"] },
    });
    await run("l3", 4000);

    const res = await call("get", SESSION);

    expect(res.data.l1_runs).toHaveLength(1);
    expect(res.data.l1_runs[0].decisions[0].text).toBe("likes tea");
    expect(res.data.l2_runs).toHaveLength(1);
    expect(res.data.l2_runs[0].session_count).toBe(3);
    expect(res.data.l2_runs[0].documents).toEqual([
      { record_id: topics["a.md"], filename: "a.md", content: "topic a\nnew line\n" },
      { record_id: "profile:v1:removed" },
    ]);
    expect(res.data.l3_run.log_id).toBe(l3.log_id);
    expect(res.data.l3_run.documents).toEqual([{ record_id: topics["persona.md"], filename: "persona.md", content: "profile" }]);
  });

  it("gives each of two users who share a session id their own run", async () => {
    const users = ["user-1", "user-2"];
    for (const user_id of users) message({ user_id }, { text: `from ${user_id}` });
    await run("l2", 2000, { status: "failed" }, users.map((userId) => ({ sessionId: "session-1", userId })));

    for (const user_id of users) {
      const res = await call("get", { ...SESSION, user_id });
      expect(res.data.l2_runs).toEqual([expect.objectContaining({ status: "failed", session_count: 2 })]);
    }
    const list = await call("list", { team_id: "team-1" });
    expect(list.data.sessions.map((s: { user_id: string; has_failed_run: boolean }) => [s.user_id, s.has_failed_run]).sort())
      .toEqual([["user-1", true], ["user-2", true]]);
  });

  it("returns the profile for an L3 run that left it unchanged", async () => {
    const files = await documents({ "persona.md": "profile\n" });
    await run("l2", 1000);
    await run("l3", 2000, { empty_reason: "unchanged" });

    const res = await call("get", SESSION);

    expect(res.data.l3_run.added_lines).toEqual({ [files["persona.md"]!]: [] });
    expect(res.data.l3_run.documents).toEqual([{ record_id: files["persona.md"], filename: "persona.md", content: "profile" }]);
  });

  it("reads a log that has no decisions and no added lines", async () => {
    await run("l1", 1000);
    await run("l2", 2000, { output_refs: [{ layer: "l2", record_id: "profile:v1:x" }] });

    const res = await call("get", SESSION);

    expect(res.code).toBe(0);
    expect(res.data.l1_runs).toHaveLength(1);
    expect(res.data.l2_runs[0]).toMatchObject({ added_lines: {}, documents: [], session_count: 1 });
    expect(res.data.l3_run).toBeNull();
  });

  it("gives nothing of a session with the same id in another team", async () => {
    message({});
    memory("m1", []);
    await run("l1", 1000);
    await run("l2", 2000);

    const res = await call("get", { ...SESSION, team_id: "team-2" });

    expect(res.data).toEqual({ l1_records: [], l1_runs: [], l2_runs: [], l3_run: null, recording_since: null });
  });

  it("gives the time of the oldest run row of the team as the start of the record", async () => {
    // No record of the team exists before its oldest row, so the start stays
    // true for a session that has no row, even if the team was quiet for days
    // after recording began.
    await run("l1", 1000, { session_id: "session-9" });
    await run("l1", 5000);

    expect((await call("get", SESSION)).data.recording_since).toBe(new Date(1000).toISOString());
    expect((await call("get", { ...SESSION, session_id: "no-record" })).data.recording_since).toBe(new Date(1000).toISOString());
  });
});

it("answers 501 for a store that cannot serve session history", async () => {
  const deps = { getStore: () => ({ isDegraded: () => false }), getStorage: () => storage };

  expect((await call("list", { team_id: "team-1" }, deps)).code).toBe(501);
  expect((await call("get", SESSION, deps)).code).toBe(501);
});
