/** A deletion removes each record that names what it deletes, and no record of it comes later. */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type http from "node:http";

import { handleV2Route, type V2RouterDeps } from "../../gateway/v2-router.js";
import { MetadataService } from "../../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../../metadata/store/sqlite-adapter.js";
import { skillJudge, type SkillJudgeDeps } from "../../skill-judge/judge.js";
import { judging, oneUse } from "../../skill-judge/test-support.js";
import { SkillJudgeWorker } from "../../skill-judge/worker.js";
import { extractL1Memories } from "../record/l1-extractor.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { LLMRunner } from "../types.js";
import {
  DEFAULT_LLM_CALL_LOG_CONFIG, keepModelCall, LlmCallRecordingRunner, modelCallsWritten, type LlmCallRecorderOptions,
} from "./llm-call-recorder.js";
import type { ModelCallRecord, ModelCallSession } from "./llm-call-types.js";
import { MODEL_CALLS_FILE, modelCallEraser, settleModelCallMarks } from "./model-call-store.js";
import { modelCall, queryModelCalls, storedCalls } from "./model-call-test-support.js";

// Whether a record is written depends on the free space, so no test may depend on the disk of its machine.
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ bsize: 4096, bavail: 1e9 }) }));

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

let dir: string;
let store: VectorStore;
let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
let passes: ReturnType<typeof settleModelCallMarks>[];
const stopPasses = () => passes.forEach((pass) => pass.stop());

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-call-deletion-"));
  store = new VectorStore(join(dir, "vectors.db"), 0);
  store.init();
  warn = vi.fn<(message: string) => void>();
  passes = [];
});
afterEach(async () => {
  stopPasses();
  await modelCallsWritten();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const callLog = (): LlmCallRecorderOptions => ({
  config: { ...DEFAULT_LLM_CALL_LOG_CONFIG, keepTextStages: ["memory.l1-extract", "skill_judge"] },
  getStore: () => store, getInstanceId: () => "inst-1", logger: { warn },
});
const create = { create: true };
const session = (userId: string, sessionId: string): ModelCallSession => ({ userId, sessionId });
/** One record with this name, and the team, the user and the sessions that it names. */
const keep = (name: string, over: Partial<ModelCallRecord> = {}) => store.keepModelCall(modelCall({ answer: name, system: `system of ${name}`, ...over }));
const names = () => storedCalls(dir).map((c) => c.answer).sort();
const texts = () => queryModelCalls(dir, "SELECT text FROM model_call_texts").map((r) => r.text).sort();

describe("a deletion of a session", () => {
  beforeEach(() => {
    keep("own", { sessions: [session("user-1", "sess-1")] });
    keep("in another team", { teamId: "team-2", sessions: [session("user-1", "sess-1")] });
    keep("of another user with the same id", { userId: "user-2", sessions: [session("user-2", "sess-1")] });
    keep("of a group that names it", { userId: "user-2", sessions: [session("user-2", "sess-9"), session("user-1", "sess-1")] });
    keep("of another session", { sessions: [session("user-1", "sess-2")] });
  });

  it("removes each record that names it for this user, with the system texts that no record uses any more", async () => {
    await store.deleteModelCalls("session", ["sess-1"], { userId: "user-1", ...create });
    expect(names()).toEqual(["of another session", "of another user with the same id"]);
    expect(texts()).toEqual(["system of of another session", "system of of another user with the same id"]);
    expect(queryModelCalls(dir, "SELECT DISTINCT session_id FROM model_call_sessions ORDER BY 1")).toEqual([{ session_id: "sess-1" }, { session_id: "sess-2" }]);
  });

  it("removes only the records of the team that the request names", async () => {
    await store.deleteModelCalls("session", ["sess-1"], { userId: "user-1", teamId: "team-1", ...create });
    expect(names()).toContain("in another team");
    expect(names()).not.toContain("own");
  });

  it("of a request without a user removes the records of every user", async () => {
    await store.deleteModelCalls("session", ["sess-1"], create);
    expect(names()).toEqual(["of another session"]);
    keep("later", { userId: "user-3", sessions: [session("user-3", "sess-1")] });
    expect(names()).toEqual(["of another session"]);
  });

  it("keeps no later record that names it", async () => {
    await store.deleteModelCalls("session", ["sess-1"], { userId: "user-1", ...create });
    keep("later", { sessions: [session("user-1", "sess-1")] });
    keep("later, by a group", { userId: "user-2", sessions: [session("user-2", "sess-9"), session("user-1", "sess-1")] });
    keep("later, of the other user", { userId: "user-2", sessions: [session("user-2", "sess-1")] });
    expect(names()).toEqual(["later, of the other user", "of another session", "of another user with the same id"]);
  });
});

describe("a deletion of a team or a user", () => {
  beforeEach(() => {
    keep("of team 1 and user 1", { sessions: [session("user-1", "sess-1")] });
    keep("of team 2 and user 1", { teamId: "team-2", sessions: [session("user-1", "sess-2")] });
    keep("of user 2 with a session of user 1", { teamId: "team-2", userId: "user-2", sessions: [session("user-2", "sess-3"), session("user-1", "sess-1")] });
    keep("of user 2", { teamId: "team-2", userId: "user-2", sessions: [session("user-2", "sess-3")] });
  });

  it("removes the records of the team and keeps no later one", async () => {
    await store.deleteModelCalls("team", ["team-2"], create);
    expect(names()).toEqual(["of team 1 and user 1"]);
    keep("later", { teamId: "team-2" });
    expect(names()).toEqual(["of team 1 and user 1"]);
  });

  it("removes the records of the user and those that name one of their sessions, and keeps no later one", async () => {
    await store.deleteModelCalls("user", ["user-1"], create);
    expect(names()).toEqual(["of user 2"]);
    keep("later, their own");
    keep("later, with their session", { userId: "user-2", sessions: [session("user-1", "sess-7")] });
    expect(names()).toEqual(["of user 2"]);
  });

  it("works in parts, and lets other work run between them", async () => {
    for (let i = 0; i < 450; i++) keep(`n${i}`, { teamId: "team-big" });
    let turns = 0;
    let on = true;
    const count = () => { if (on) { turns++; setImmediate(count); } };
    setImmediate(count);
    await store.deleteModelCalls("team", ["team-big"], create);
    on = false;
    expect(turns).toBeGreaterThanOrEqual(2);
    expect(names()).toHaveLength(4);
  });
});

describe("the file of a deletion", () => {
  it("is made for a mark only when asked, and a deletion reads it when it is there", async () => {
    await store.deleteModelCalls("team", ["team-1"], { create: false });
    expect(existsSync(join(dir, MODEL_CALLS_FILE))).toBe(false);
    await store.deleteModelCalls("team", ["team-1"], create);
    keep("later", { teamId: "team-1" });
    expect(names()).toEqual([]);
    keep("of team 2", { teamId: "team-2" });
    await store.deleteModelCalls("team", ["team-2"], { create: false });
    expect(names()).toEqual([]);
  });

  it("is written in the safe mode, and the mode goes back after it", async () => {
    const db = spyOnModelCallDb(() => keep("own"));
    try {
      await store.deleteModelCalls("team", ["team-1"], create);
    } finally {
      db.restore();
    }
    expect(db.seen.filter((s) => s === "COMMIT").length).toBeGreaterThanOrEqual(2);
    expect(safeAtEachCommit(db.seen)).toBe(true);
    expect(db.seen.findLast((s) => s.startsWith("PRAGMA synchronous"))).toBe("PRAGMA synchronous = NORMAL");
  });
});

/** The statements that the database of the model calls runs from now on; `failing` makes this statement throw. */
function spyOnModelCallDb(touch: () => void, failing?: string) {
  const exec = DatabaseSync.prototype.exec;
  const seen: string[] = [];
  let db: unknown;
  let touching = true;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: InstanceType<typeof DatabaseSync>, sql: string) {
    if (touching) db = this;
    else if (this === db) {
      seen.push(sql);
      if (sql === failing) throw new Error("no commit");
    }
    return exec.call(this, sql);
  });
  touch();
  touching = false;
  return { seen, restore: () => spy.mockRestore() };
}

/** The last setting of the mode before each commit is the safe one. */
const safeAtEachCommit = (seen: string[]) =>
  seen.every((sql, i) => sql !== "COMMIT" || seen.slice(0, i).findLast((s) => s.startsWith("PRAGMA synchronous")) === "PRAGMA synchronous = FULL");

// ── the route of /conversation/delete ──

async function deleteSessions(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const req = { headers: { authorization: "Bearer k", "x-tdai-service-id": "inst-1" } } as unknown as http.IncomingMessage;
  let out: { status: number; body: unknown } = { status: 0, body: undefined };
  await handleV2Route(req, {} as http.ServerResponse, "/v2/conversation/delete", "POST", async () => body as never,
    (_res, status, sent) => void (out = { status, body: sent }),
    { getStore: () => store, getEmbedding: () => undefined, getStorage: () => undefined, deployMode: "standalone", keepsModelCalls: true, logger: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as V2RouterDeps);
  return out;
}

describe("a deletion by the route", () => {
  /** An extraction whose session has two names, as the older capture route gives them. */
  const extract = (answer: () => Promise<string> | string) => {
    const inner: LLMRunner = { modelName: "model-x", run: async () => answer() };
    return extractL1Memories({
      messages: [{ id: `l0_key-1_1790000000000_0_ab12cd`, role: "user", content: "a question about the build", timestamp: 1_790_000_000_000 }],
      sessionKey: "key-1", sessionId: "sess-1", teamId: "team-1", userId: "user-1", agentId: "agent-1",
      baseDir: dir, config: {}, options: { llmRunner: new LlmCallRecordingRunner(inner, callLog()), enableDedup: false },
    });
  };
  const count = async () => {
    await modelCallsWritten();
    return existsSync(join(dir, MODEL_CALLS_FILE)) ? storedCalls(dir).length : 0;
  };

  it.each(["key-1", "sess-1"])("by the name %s removes the record of an extraction", async (name) => {
    await extract(() => "[]");
    expect(await count()).toBe(1);
    expect((await deleteSessions({ session_ids: [name], user_id: "user-1" })).status).toBe(200);
    expect(await count()).toBe(0);
  });

  it.each(["key-1", "sess-1"])("by the name %s, while the extraction runs, leaves no record of it", async (name) => {
    let answer!: (text: string) => void;
    const run = extract(() => new Promise<string>((r) => (answer = r)));
    await vi.waitFor(() => expect(answer).toBeDefined());
    expect((await deleteSessions({ session_ids: [name] })).status).toBe(200);
    answer("[]");
    await run;
    expect(await count()).toBe(0);
  });
});

// ── teams and users ──

async function metadata(file = ":memory:") {
  const meta = new SqliteMetadataStore(file);
  meta.init();
  const service = new MetadataService(meta);
  const admin = (await service.initAdminUser({ username: "root", user_key: "key-root" })).user_id;
  const member = (await service.createNormalUserWithKey({ username: "member", user_key: "key-member" })).user_id;
  const team = (await service.createTeam({ name: "a team", owner_user_id: admin })).team_id;
  const exists = async (kind: "team" | "user", id: string) =>
    !!(await (kind === "team" ? service.getTeamById(id) : service.getUserById(id)));
  const settle = () => void passes.push(settleModelCallMarks({ getStore: () => store, exists, logger: { warn }, everyMs: 5 }));
  service.setModelCallEraser(modelCallEraser({ getStore: () => store, create: true, logger: { warn }, settle }));
  return { meta, service, admin, member, team };
}

describe("a removal of a team or a user by the service", () => {
  it.each(["team", "user"] as const)("of a %s removes its records before the store removes it, and a call that was running gives none", async (kind) => {
    const { meta, service, member, team } = await metadata();
    const id = kind === "team" ? team : member;
    const over = { teamId: team, userId: member, sessions: [session(member, "sess-1")] };
    keep("own", over);
    let left: number | undefined;
    const method = kind === "team" ? "deleteTeams" : "deleteUsers";
    const remove = meta[method].bind(meta);
    vi.spyOn(meta, method).mockImplementation(((ids: string[]) => {
      left = names().length;
      return remove(ids);
    }) as never);
    let answer!: (text: string) => void;
    const runner = new LlmCallRecordingRunner({ run: () => new Promise<string>((r) => (answer = r)) }, callLog());
    const running = runner.run({ taskId: "x", traceName: "memory.l1-extract", prompt: "p", userId: member, sessionId: "sess-1", tags: [`team:${team}`] });

    const result = kind === "team" ? await service.deleteTeams([id]) : await service.deleteUsers([id]);
    expect(result.deleted_ids).toEqual([id]);
    expect(left).toBe(0);
    answer("late");
    await running;
    await modelCallsWritten();
    expect(names()).toEqual([]);
    expect(queryModelCalls(dir, "SELECT kind, id, state FROM model_call_deleted")).toEqual([{ kind, id, state: "done" }]);
  });

  it("leaves the team, and records it again, when the store cannot remove it", async () => {
    const { meta, service, team } = await metadata();
    vi.spyOn(meta, "deleteTeams").mockImplementation((() => { throw new Error("disk"); }) as never);
    await expect(service.deleteTeams([team])).rejects.toThrow("disk");
    await vi.waitFor(() => expect(queryModelCalls(dir, "SELECT * FROM model_call_deleted")).toEqual([]));
    keep("later", { teamId: team });
    expect(names()).toEqual(["later"]);
  });

  it("takes away the mark of an id that the store reports as not removed", async () => {
    const { meta, service, team } = await metadata();
    vi.spyOn(meta, "deleteTeams").mockReturnValue({ deleted_ids: [], failed: [{ id: team, reason: "no" }], deleted_pool_account_ids: [] } as never);
    await service.deleteTeams([team]);
    await vi.waitFor(() => expect(queryModelCalls(dir, "SELECT * FROM model_call_deleted")).toEqual([]));
  });

  it("marks no id that does not exist", async () => {
    const { service } = await metadata();
    await service.deleteTeams(["team-none"]);
    await service.deleteUsers(["usr-none"]);
    keep("own", { teamId: "team-none", userId: "usr-none", sessions: [] });
    expect(names()).toEqual(["own"]);
  });

  it("has the mark and the deletion committed in the safe mode when the store of the teams gets its call", async () => {
    const { meta, service, team } = await metadata();
    const db = spyOnModelCallDb(() => keep("own", { teamId: team }));
    let before: string[] = [];
    const remove = meta.deleteTeams.bind(meta);
    vi.spyOn(meta, "deleteTeams").mockImplementation(((ids: string[]) => {
      before = [...db.seen];
      return remove(ids);
    }) as never);
    try {
      await service.deleteTeams([team]);
    } finally {
      db.restore();
    }
    expect(before.filter((s) => s === "COMMIT").length).toBeGreaterThanOrEqual(2);
    expect(safeAtEachCommit(before)).toBe(true);
  });

  it("does not remove the team when the commit of the mark fails", async () => {
    const { meta, service, team } = await metadata();
    const db = spyOnModelCallDb(() => keep("own", { teamId: team }), "COMMIT");
    const removed = vi.spyOn(meta, "deleteTeams");
    try {
      await expect(service.deleteTeams([team])).rejects.toThrow("no commit");
    } finally {
      db.restore();
    }
    expect(removed).not.toHaveBeenCalled();
    expect(await service.getTeamById(team)).toBeTruthy();
  });

  it("does not remove the team when its records cannot be removed", async () => {
    const { meta, service, team } = await metadata();
    keep("own", { teamId: team });
    const removed = vi.spyOn(meta, "deleteTeams");
    const other = new DatabaseSync(join(dir, MODEL_CALLS_FILE));
    other.exec("BEGIN IMMEDIATE");
    try {
      await expect(service.deleteTeams([team])).rejects.toThrow();
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(removed).not.toHaveBeenCalled();
    expect(await service.getTeamById(team)).toBeTruthy();
  });
});

// ── a removal that fails or is not complete ──

/** A new start of Core on the same files. */
const restart = () => {
  store.close();
  store = new VectorStore(join(dir, "vectors.db"), 0);
  store.init();
};

describe("a removal by the service that fails or is not complete", () => {
  /** Two users, and a store that raises when it deletes from this table. */
  async function users(table: string, when = (_second: string) => "") {
    const file = join(dir, "metadata.db");
    const made = await metadata(file);
    const second = (await made.service.createNormalUserWithKey({ username: "second", user_key: "key-second" })).user_id;
    const other = new DatabaseSync(file);
    other.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON ${table} ${when(second)} BEGIN SELECT RAISE(ABORT, 'forced failure'); END`);
    other.close();
    return { ...made, second, ids: [made.member, second] };
  }
  const later = (name: string, userId: string) => keep(name, { userId, teamId: "team-1", sessions: [] });
  const states = () => queryModelCalls(dir, "SELECT id, state FROM model_call_deleted").map((m) => [m.id, m.state]).sort();

  it("records the users again after a removal that fails, for each is still there", async () => {
    const { service, ids } = await users("meta_user_keys");
    await expect(service.deleteUsers(ids)).rejects.toThrow("forced failure");
    for (const id of ids) expect(await service.getUserById(id)).toBeTruthy();
    await vi.waitFor(() => expect(states()).toEqual([]));
    for (const id of ids) later(id, id);
    expect(names()).toEqual([...ids].sort());
  });

  /** Each read of a user fails from the next removal on, until the returned function is called. */
  function readsFailAfterRemoval(meta: SqliteMetadataStore) {
    let away = false;
    const remove = meta.deleteUsers.bind(meta);
    const read = meta.getUserById.bind(meta);
    vi.spyOn(meta, "deleteUsers").mockImplementation(((ids: string[]) => {
      away = true;
      return remove(ids);
    }) as never);
    vi.spyOn(meta, "getUserById").mockImplementation(((id: string) => {
      if (away) throw new Error("the read fails");
      return read(id);
    }) as never);
    return () => {
      away = false;
    };
  }

  it("leaves the marks open when the read fails too, and a new start settles them", async () => {
    const { meta, service, ids } = await users("meta_user_keys");
    const readsWork = readsFailAfterRemoval(meta);
    await expect(service.deleteUsers(ids)).rejects.toThrow("forced failure");
    for (const id of ids) later(id, id);
    expect(names()).toEqual([]);
    expect(states()).toEqual(ids.map((id) => [id, "open"]).sort());

    // The stop of Core ends the pass of this process.
    stopPasses();
    readsWork();
    restart();
    await settleModelCallMarks({
      getStore: () => store, exists: async (_kind, id) => !!(await service.getUserById(id)), logger: { warn }, everyMs: 5,
    }).done;
    expect(states()).toEqual([]);
    for (const id of ids) later(id, id);
    expect(names()).toEqual([...ids].sort());
  });

  it("shows the open marks to the store, and a repeat of the removal closes one", async () => {
    const { meta, service, member, second, ids } = await users("meta_users", (id) => `WHEN OLD.user_id = '${id}'`);
    const readsWork = readsFailAfterRemoval(meta);
    await expect(service.deleteUsers(ids)).rejects.toThrow("forced failure");
    expect(store.openModelCallMarks().map((m) => m.id).sort()).toEqual([...ids].sort());

    readsWork();
    const other = new DatabaseSync(join(dir, "metadata.db"));
    other.exec("DROP TRIGGER fail_delete");
    other.close();
    expect((await service.deleteUsers([second])).deleted_ids).toEqual([second]);
    // The repeat made the reads fail again. The pass of the first removal settles the user that is still there.
    readsWork();
    await vi.waitFor(() => expect(states()).toEqual([[second, "done"]]));
    later("removed", second);
    later("there", member);
    expect(names()).toEqual(["there"]);
  });

  it("records both users again when the removal fails at the second one", async () => {
    const { service, member, second, ids } = await users("meta_users", (id) => `WHEN OLD.user_id = '${id}'`);
    await expect(service.deleteUsers(ids)).rejects.toThrow("forced failure");
    await vi.waitFor(() => expect(states()).toEqual([]));
    later("first", member);
    later("second", second);
    expect(names()).toEqual(["first", "second"]);
  });

  /** From the next removal on, each read of this kind waits until the test answers it. */
  function holdReadsAfterRemoval(meta: SqliteMetadataStore, kind: "team" | "user", removal: (ids: string[]) => unknown) {
    const method = kind === "team" ? "deleteTeams" : "deleteUsers";
    const find = kind === "team" ? "getTeamById" : "getUserById";
    const read = meta[find].bind(meta);
    const held: { answer: () => void; fail: () => void }[] = [];
    let holding = false;
    const remove = vi.spyOn(meta, method).mockImplementationOnce(((ids: string[]) => {
      holding = true;
      return removal(ids);
    }) as never);
    vi.spyOn(meta, find).mockImplementation(((id: string) => {
      const now = read(id);
      if (!holding) return now;
      return new Promise((resolve, reject) => {
        held.push({ answer: () => resolve(now), fail: () => reject(new Error("the read fails")) });
      });
    }) as never);
    return { held, remove, stop: () => void (holding = false) };
  }
  const raise = () => {
    throw new Error("forced failure");
  };
  /** The result of the work, or "no answer" when it does not end. */
  const inTime = <T>(work: Promise<T>) =>
    Promise.race([work, new Promise<"no answer">((resolve) => setTimeout(() => resolve("no answer"), 1000).unref())]);
  const removeBy = (service: MetadataService, kind: "team" | "user", ids: string[]) =>
    kind === "team" ? service.deleteTeams(ids) : service.deleteUsers(ids);
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  /** The pass reads after the answer to the caller. */
  const asked = (reads: { held: unknown[] }, count = 1) => vi.waitFor(() => expect(reads.held.length).toBeGreaterThanOrEqual(count));

  it.each([["team", "first"], ["team", "second"], ["user", "first"], ["user", "second"]] as const)(
    "keeps no record of a %s with two removals at the same time, when the %s one fails",
    async (kind, failing) => {
      const { meta, service, member, team } = await metadata();
      const id = kind === "team" ? team : member;
      const method = kind === "team" ? "deleteTeams" : "deleteUsers";
      const remove = meta[method].bind(meta);
      const held: { remove: () => void; fail: () => void }[] = [];
      vi.spyOn(meta, method).mockImplementation(((ids: string[]) => new Promise((resolve, reject) => {
        held.push({ remove: () => resolve(remove(ids)), fail: () => reject(new Error("forced failure")) });
      })) as never);
      const call = (name: string) => keep(name, { teamId: team, userId: member, sessions: [] });
      const removals: ReturnType<typeof removeBy>[] = [];
      for (const n of [1, 2]) {
        removals.push(removeBy(service, kind, [id]));
        await vi.waitFor(() => expect(held).toHaveLength(n));
      }
      call("while both run");

      const [fails, removes] = failing === "first" ? [0, 1] : [1, 0];
      held[fails]!.fail();
      await expect(removals[fails]).rejects.toThrow("forced failure");
      await passes.at(-1)!.done;
      call("after the failure");
      expect(states()).toEqual([[id, "open"]]);

      held[removes]!.remove();
      expect((await removals[removes]!).deleted_ids).toEqual([id]);
      call("after both");
      expect(names()).toEqual([]);
      expect(states()).toEqual([[id, "done"]]);
    },
  );

  it.each(["team", "user"] as const)("answers the removal of a %s with the error of the store, also when the read never answers", async (kind) => {
    const { meta, service, member, team } = await metadata();
    const id = kind === "team" ? team : member;
    holdReadsAfterRemoval(meta, kind, raise);
    await expect(inTime(removeBy(service, kind, [id]))).rejects.toThrow("forced failure");
    expect(states()).toEqual([[id, "open"]]);
    expect(store.openModelCallMarks().map((m) => m.id)).toEqual([id]);
    keep("later", { teamId: team, userId: member, sessions: [] });
    expect(names()).toEqual([]);
  });

  it.each(["team", "user"] as const)("has the mark of a removed %s done when it answers", async (kind) => {
    const { service, member, team } = await metadata();
    const id = kind === "team" ? team : member;
    expect((await removeBy(service, kind, [id])).deleted_ids).toEqual([id]);
    expect(states()).toEqual([[id, "done"]]);
  });

  it("closes the mark of a removed user at once, while the read of another one never answers", async () => {
    const { meta, service, member } = await metadata();
    const second = (await service.createNormalUserWithKey({ username: "second", user_key: "key-second" })).user_id;
    const remove = meta.deleteUsers.bind(meta);
    holdReadsAfterRemoval(meta, "user", () => remove([member]));
    expect(await inTime(service.deleteUsers([member, second]))).toMatchObject({ deleted_ids: [member] });
    expect(states()).toEqual([[member, "done"], [second, "open"]].sort());
  });

  it.each(["there", "gone"] as const)("settles the mark when the read answers later and the user is %s", async (outcome) => {
    const { meta, service, member } = await metadata();
    const remove = meta.deleteUsers.bind(meta);
    const reads = holdReadsAfterRemoval(meta, "user", (ids) => {
      if (outcome === "gone") remove(ids);
      raise();
    });
    await expect(inTime(service.deleteUsers([member]))).rejects.toThrow("forced failure");
    expect(states()).toEqual([[member, "open"]]);
    await asked(reads);
    reads.held[0]!.answer();
    await vi.waitFor(() => expect(states()).toEqual(outcome === "gone" ? [[member, "done"]] : []));
    keep("later", { userId: member, sessions: [] });
    expect(names()).toEqual(outcome === "gone" ? [] : ["later"]);
  });

  it.each(["runs", "has ended"] as const)("leaves the mark of a repeated removal that %s when a read of the earlier one answers late", async (repeated) => {
    const { meta, service, member } = await metadata();
    const remove = meta.deleteUsers.bind(meta);
    const reads = holdReadsAfterRemoval(meta, "user", raise);
    await expect(inTime(service.deleteUsers([member]))).rejects.toThrow("forced failure");
    await asked(reads);
    reads.stop();
    let proceed = () => {};
    if (repeated === "runs") {
      reads.remove.mockImplementationOnce(((ids: string[]) =>
        new Promise((resolve) => (proceed = () => resolve(remove(ids))))) as never);
    }
    const repeat = service.deleteUsers([member]);
    if (repeated === "runs") await vi.waitFor(() => expect(reads.remove).toHaveBeenCalledTimes(2));
    else await repeat;
    // "Still there" comes now, after the repeat has made its mark.
    reads.held[0]!.answer();
    await turn();
    proceed();
    await repeat;
    expect(states()).toEqual([[member, "done"]]);
    keep("later", { userId: member, sessions: [] });
    expect(names()).toEqual([]);
  });

  it("reads again after a failed read, with no new start", async () => {
    const { meta, service, member } = await metadata();
    const reads = holdReadsAfterRemoval(meta, "user", raise);
    await expect(inTime(service.deleteUsers([member]))).rejects.toThrow("forced failure");
    for (const n of [0, 1]) {
      await asked(reads, n + 1);
      reads.held[n]!.fail();
    }
    await asked(reads, 3);
    expect(states()).toEqual([[member, "open"]]);
    reads.held[2]!.answer();
    await vi.waitFor(() => expect(states()).toEqual([]));
    keep("later", { userId: member, sessions: [] });
    expect(names()).toEqual(["later"]);
  });

  it.each(["team", "user"] as const)("records a %s again, with no new start, when its records could not be removed", async (kind) => {
    const { meta, service, member, team } = await metadata();
    const id = kind === "team" ? team : member;
    const owner = { teamId: team, userId: member, sessions: [] };
    keep("own", owner);
    const other = new DatabaseSync(join(dir, MODEL_CALLS_FILE));
    other.exec("CREATE TRIGGER fail_part BEFORE DELETE ON model_calls BEGIN SELECT RAISE(ABORT, 'no delete'); END");
    other.close();
    const removed = vi.spyOn(meta, kind === "team" ? "deleteTeams" : "deleteUsers");
    await expect(removeBy(service, kind, [id])).rejects.toThrow("no delete");
    expect(removed).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(states()).toEqual([]));
    keep("later", owner);
    expect(names()).toEqual(["later", "own"]);
  });

  it.each(["answer", "fail"] as const)("raises nothing when the store of the calls is closed before the read can %s", async (end) => {
    const { meta, service, member } = await metadata();
    const reads = holdReadsAfterRemoval(meta, "user", raise);
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      await expect(inTime(service.deleteUsers([member]))).rejects.toThrow("forced failure");
      await asked(reads);
      store.close();
      reads.held[0]![end]();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", note);
      stopPasses();
      store = new VectorStore(join(dir, "vectors.db"), 0);
      store.init();
    }
    expect(unhandled).toEqual([]);
    expect(states()).toEqual([[member, "open"]]);
  });

  it.each([
    ["team", "throws"], ["team", "reports it as not removed"], ["user", "throws"], ["user", "reports it as not removed"],
  ] as const)("keeps no record of a %s that is gone, when the store %s", async (kind, outcome) => {
    const { meta, service, member, team } = await metadata();
    const id = kind === "team" ? team : member;
    const method = kind === "team" ? "deleteTeams" : "deleteUsers";
    const remove = meta[method].bind(meta);
    vi.spyOn(meta, method).mockImplementation(((ids: string[]) => {
      remove(ids);
      if (outcome === "throws") throw new Error("after the row");
      return { deleted_ids: [], failed: [{ id, reason: "no" }], deleted_pool_account_ids: [] };
    }) as never);
    const work = kind === "team" ? service.deleteTeams([id]) : service.deleteUsers([id]);
    if (outcome === "throws") await expect(work).rejects.toThrow("after the row");
    else expect((await work).deleted_ids).toEqual([]);
    keep("later", { teamId: team, userId: member, sessions: [] });
    expect(names()).toEqual([]);
    await vi.waitFor(() => expect(states()).toEqual([[id, "done"]]));
  });
});

// ── a stop of Core inside a removal ──

describe("after a stop inside a removal", () => {
  const big = () => { for (let i = 0; i < 450; i++) keep(`n${i}`, { teamId: "team-1", sessions: [] }); };
  const settle = (there: boolean | (() => boolean)) => settleModelCallMarks({
    getStore: () => store, exists: async () => (typeof there === "function" ? there() : there), logger: { warn }, everyMs: 5,
  });
  const marks = () => queryModelCalls(dir, "SELECT kind, id, state FROM model_call_deleted");

  /** The removal as far as this step, then the stop. */
  const stops: Record<string, () => Promise<void>> = {
    "after the mark": async () => {
      big();
      // The store closes before the first part.
      const work = store.deleteModelCalls("team", ["team-1"], create);
      store.close();
      await expect(work).rejects.toThrow();
    },
    "after half of the records": async () => {
      big();
      const work = store.deleteModelCalls("team", ["team-1"], create);
      await new Promise((r) => setImmediate(r));
      store.close();
      await expect(work).rejects.toThrow();
    },
    "after the records": async () => {
      big();
      await store.deleteModelCalls("team", ["team-1"], create);
    },
  };

  it.each(Object.keys(stops))("%s: the team that is still there gets records again", async (step) => {
    await stops[step]!();
    restart();
    expect(marks()).toEqual([{ kind: "team", id: "team-1", state: "open" }]);
    await settle(true).done;
    expect(marks()).toEqual([]);
    keep("later", { teamId: "team-1" });
    expect(names()).toContain("later");
  });

  it.each([...Object.keys(stops), "after the team"])("%s: the team that is gone has no record", async (step) => {
    await (stops[step] ?? stops["after the records"]!)();
    restart();
    await settle(false).done;
    expect(marks()).toEqual([{ kind: "team", id: "team-1", state: "done" }]);
    expect(names()).toEqual([]);
  });

  it("finishes the deletion of a session", async () => {
    for (let i = 0; i < 450; i++) keep(`n${i}`, { sessions: [session("user-1", "sess-1")] });
    const work = store.deleteModelCalls("session", ["sess-1"], { userId: "user-1", ...create });
    await new Promise((r) => setImmediate(r));
    store.close();
    await expect(work).rejects.toThrow();
    restart();
    expect(names().length).toBeGreaterThan(0);
    await settle(false).done;
    expect(names()).toEqual([]);
    expect(marks()).toEqual([{ kind: "session", id: "sess-1", state: "done" }]);
  });

  it("keeps no record of a call that runs during the pass, and the next call after it is kept", async () => {
    await stops["after the records"]!();
    restart();
    let answer!: (there: boolean) => void;
    const pass = settleModelCallMarks({ getStore: () => store, exists: () => new Promise<boolean>((r) => (answer = r)), logger: { warn }, everyMs: 5 });
    await vi.waitFor(() => expect(answer).toBeDefined());
    const runner = new LlmCallRecordingRunner({ run: async () => "during" }, callLog());
    const params = { taskId: "x", traceName: "memory.l1-extract", prompt: "p", tags: ["team:team-1"] };
    expect(await runner.run(params)).toBe("during");
    await modelCallsWritten();
    answer(true);
    await pass.done;
    expect(names()).not.toContain("during");
    await new LlmCallRecordingRunner({ run: async () => "after" }, callLog()).run(params);
    await modelCallsWritten();
    expect(names()).toContain("after");
  });

  it("keeps the mark and deletes nothing while the team cannot be read, settles it when it can, and then ends", async () => {
    big();
    const work = store.deleteModelCalls("team", ["team-1"], create);
    store.close();
    await expect(work).rejects.toThrow();
    restart();
    let reads = 0;
    const atEachFault: unknown[] = [];
    const pass = settle(() => {
      if (++reads < 4) {
        atEachFault.push([marks()[0]!.state, names().length]);
        throw new Error("PRIVATE metadata is away");
      }
      return false;
    });
    await pass.done;
    expect(atEachFault).toEqual(Array(3).fill(["open", 450]));
    expect(marks()).toEqual([{ kind: "team", id: "team-1", state: "done" }]);
    expect(names()).toEqual([]);
    expect(reads).toBe(4);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).not.toContain("PRIVATE");
    await new Promise((r) => setTimeout(r, 30));
    expect(reads).toBe(4);
  });

  it("stops the repeat at once, also while the read of a team never ends", async () => {
    await stops["after the records"]!();
    restart();
    const pass = settleModelCallMarks({ getStore: () => store, exists: () => new Promise<boolean>(() => {}), logger: { warn }, everyMs: 5 });
    pass.stop();
    await pass.done;
  });

  it("opens no file at a start without one", async () => {
    await settle(false).done;
    expect(existsSync(join(dir, MODEL_CALLS_FILE))).toBe(false);
  });
});

// ── the judge ──

describe("the judge on a session that was deleted", () => {
  it("leaves no record", async () => {
    const h = judging();
    await store.deleteModelCalls("session", ["sess-ag1"], { userId: "user-a", ...create });
    const worker = new SkillJudgeWorker({ ...h.options(), judge: skillJudge({ ...(h.options() as unknown as SkillJudgeDeps), keep: (call) => keepModelCall(callLog(), call) }) });
    await oneUse(h);
    h.clock.now += 60 * 60_000;
    await worker.runDue();
    await modelCallsWritten();
    expect(h.source.asked()).toHaveLength(1);
    expect(names()).toEqual([]);
  });
});
