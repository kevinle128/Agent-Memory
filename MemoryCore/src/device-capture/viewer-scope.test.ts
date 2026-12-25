/**
 * The two routes that list and read sessions over all owners. A viewer reads their own turns, every turn of the teams they
 * administer, and the turns of a task they have a checked turn on. Nobody else reads anything, a system admin included.
 */

import http from "node:http";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BEARER, INSTANCE, runCleanup, setup } from "../device-logins/test-gateway.js";
import type { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import type { ViewerDeps } from "./read-access.js";
import type { CaptureBatch } from "./service.js";
import { batch, DEV, exchanges, mark, rig, STREAM, T0, type Rig } from "./sessions-test-support.js";
import { claudeExchangeRows } from "./test-support.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(async () => {
  vi.restoreAllMocks();
  for (const r of rigs.splice(0)) r.remove();
  await runCleanup();
});

type H = Awaited<ReturnType<typeof setup>>;
const T = Date.parse("2026-12-09T04:00:00Z");
const at = (minutes: number) => T + minutes * 60_000;
const NOT_FOUND = { code: 404, message: "not_found: no readable session with this id", data: null };

const metaStore = (h: H) => (h.meta as unknown as { store: SqliteMetadataStore }).store;
const systemAdmin = (h: H) => (h.keys.admin as unknown as { user_id: string }).user_id;

/** A new user, with a membership in each of these teams. */
async function person(h: H, username: string, teams: string[] = [], provider = "local"): Promise<string> {
  const store = metaStore(h);
  const user = await store.createUser({ auth_provider: provider, external_id: `${provider}-${username}`, username });
  for (const team_id of teams) await store.addTeamMember({ team_id, user_id: user.user_id, role: "member" });
  return user.user_id;
}

interface TurnOptions {
  team?: string | null;
  task?: string | null;
  session?: string;
  at?: number;
  git?: boolean;
}

/** Uploads one turn of a user, then stores the checked task and team on it, as the identity step would. */
async function turn(h: H, user: string, id: string, o: TurnOptions = {}): Promise<void> {
  const agent = `ag-${id}`;
  const ended = o.at ?? T;
  const mark_ = {
    turn_id: id, session_id: o.session ?? `sess-${id}`, tool: "claude", key: { agent }, end_seq: 3, ended_at: ended, injected: null,
    ...(o.git ? { git: { pane: "p", tree_hash: "d".repeat(64) } } : {}),
  };
  await h.capture.ingest({ deviceId: `dev-${user}`, userId: user }, { batch_id: `b-${id}-${user}`, stream_id: `s-${id}-${user}`, from_seq: 1, to_seq: 3, rows: claudeExchangeRows(1, agent, `q-${id}`, `a-${id}`, ended), turns: [mark_] } as CaptureBatch);
  await h.capture.settle();
  h.captureStore.setTaskAndTeam(h.captureStore.turnsOf(user, 10, 0, { turnId: id })[0]!, o.task ?? null, o.team ?? null);
}

/** The Panel's call: its own system key, with the viewer named in `acting_user_id`. */
const search = (h: H, viewer: string, body: Record<string, unknown> = {}) => h.api(h.keys.admin.key_value, "/v1/devices/history-sessions", { acting_user_id: viewer, ...body });
const read = (h: H, viewer: string, body: Record<string, unknown>) => h.api(h.keys.admin.key_value, "/v1/devices/history-session", { acting_user_id: viewer, ...body });

interface Row { session_id: string; user_id: string; username: string; tool: string; team_ids: string[]; task_ids: string[]; first_at: number; last_at: number; turns: number }
async function sessions(h: H, viewer: string, body: Record<string, unknown> = {}): Promise<Row[]> {
  const r = await search(h, viewer, body);
  expect(r.status, r.body.message).toBe(200);
  return r.body.data.sessions as Row[];
}
const found = async (h: H, viewer: string, body: Record<string, unknown> = {}) => (await sessions(h, viewer, body)).map((s) => s.session_id).sort();
async function turnIds(h: H, viewer: string, body: Record<string, unknown>): Promise<string[]> {
  const r = await read(h, viewer, body);
  expect(r.status, r.body.message).toBe(200);
  return (r.body.data.turns as { turn_id: string }[]).map((t) => t.turn_id);
}
/** The viewer finds no such session, and a read of its exact id answers as for an id that does not exist. */
async function hidden(h: H, viewer: string, session: string): Promise<void> {
  expect(await found(h, viewer, { session_id_contains: session })).toEqual([]);
  const r = await read(h, viewer, { session_id: session });
  expect(r.body).toEqual(NOT_FOUND);
  expect((await read(h, viewer, { session_id: "no-such-session" })).body).toEqual(r.body);
}

describe("who reads which session", () => {
  it("the owner reads their own turn that has no team", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1");
    expect(await found(h, h.userC)).toEqual(["sess-t1"]);
    expect(await turnIds(h, h.userC, { session_id: "sess-t1" })).toEqual(["t1"]);
    // The same without `acting_user_id`: the user of the key is the viewer.
    const own = await h.api(h.keys.cDefault.key_value, "/v1/devices/history-sessions", {});
    expect(own.body.data.sessions.map((s: Row) => s.session_id)).toEqual(["sess-t1"]);
    expect((await h.api(h.keys.cDefault.key_value, "/v1/devices/history-session", { session_id: "sess-t1" })).status).toBe(200);
  });

  it("an admin with no turn of their own reads a member's turns of the team, on any task", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1", { team: h.teams.a, task: "task-1" });
    await turn(h, h.userC, "t2", { team: h.teams.a });
    expect(await found(h, h.userA)).toEqual(["sess-t1", "sess-t2"]);
    expect(await turnIds(h, h.userA, { session_id: "sess-t2" })).toEqual(["t2"]);
  });

  it("an admin reads the turns of a person who left the team, by id and by username", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1", { team: h.teams.a });
    await h.removeMember(h.userC);
    expect(await found(h, h.userA, { user: h.userC })).toEqual(["sess-t1"]);
    expect(await found(h, h.userA, { user: "carol" })).toEqual(["sess-t1"]);
    expect(await turnIds(h, h.userA, { session_id: "sess-t1", user: "carol" })).toEqual(["t1"]);
  });

  it("an admin reads nothing of another team, and nothing of a turn without a team", async () => {
    const h = await setup();
    await turn(h, h.userB, "in-b", { team: h.teams.b });
    await turn(h, h.userC, "no-team");
    await hidden(h, h.userA, "sess-in-b");
    await hidden(h, h.userA, "sess-no-team");
  });

  describe("a member with a turn on a task", () => {
    /** Alice is a plain member of team A with a turn on task-1. Carol has one session with a turn on task-1 and one on task-2. */
    async function members() {
      const h = await setup();
      await h.setRole(h.userA, "member");
      await turn(h, h.userA, "alice-1", { team: h.teams.a, task: "task-1", at: at(1) });
      await turn(h, h.userC, "on-task", { team: h.teams.a, task: "task-1", session: "carol-s", at: at(2) });
      await turn(h, h.userC, "off-task", { team: h.teams.a, task: "task-2", session: "carol-s", at: at(3) });
      return h;
    }

    it("reads the turn of another person on that task", async () => {
      const h = await members();
      expect(await found(h, h.userA)).toEqual(["carol-s", "sess-alice-1"]);
      expect(await turnIds(h, h.userA, { session_id: "carol-s" })).toEqual(["on-task"]);
    });

    it("does not see a turn of the same session on another task, also not in the counts", async () => {
      const h = await members();
      const row = (await sessions(h, h.userA, { session_id_contains: "carol-s" }))[0]!;
      expect(row).toMatchObject({ turns: 1, task_ids: ["task-1"], first_at: at(2), last_at: at(2) });
      expect(await turnIds(h, h.userA, { session_id: "carol-s" })).toEqual(["on-task"]);
      expect(await found(h, h.userA, { task_id: "task-2" })).toEqual([]);
    });

    it("does not see the same task id in another team", async () => {
      const h = await members();
      await turn(h, h.userB, "other-team", { team: h.teams.b, task: "task-1" });
      await hidden(h, h.userA, "sess-other-team");
    });

    it("joins a task to the team of the viewer's turn, not to another team of theirs", async () => {
      const h = await setup();
      await h.setRole(h.userA, "member");
      await metaStore(h).addTeamMember({ team_id: h.teams.b, user_id: h.userC, role: "member" });
      await turn(h, h.userC, "own-a", { team: h.teams.a, task: "task-1" });
      await turn(h, h.userC, "own-b", { team: h.teams.b, task: "task-2" });
      await turn(h, h.userA, "cross-1", { team: h.teams.b, task: "task-1" });
      await turn(h, h.userA, "cross-2", { team: h.teams.a, task: "task-2" });
      expect(await found(h, h.userC)).toEqual(["sess-own-a", "sess-own-b"]);
    });
  });

  it("a member with no turn on a task sees nothing of it", async () => {
    const h = await setup();
    await h.setRole(h.userA, "member");
    await turn(h, h.userC, "t1", { team: h.teams.a, task: "task-1" });
    await hidden(h, h.userA, "sess-t1");
  });

  it("a member removed from the team loses the task at once, and keeps their own turns", async () => {
    const h = await setup();
    await h.setRole(h.userA, "member");
    await turn(h, h.userA, "alice-1", { team: h.teams.a, task: "task-1" });
    await turn(h, h.userC, "carol-1", { team: h.teams.a, task: "task-1" });
    expect(await found(h, h.userA)).toEqual(["sess-alice-1", "sess-carol-1"]);
    await h.removeMember(h.userA);
    expect(await found(h, h.userA)).toEqual(["sess-alice-1"]);
    await hidden(h, h.userA, "sess-carol-1");
  });

  it("an admin who becomes a plain member loses the turns with no shared task", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1", { team: h.teams.a });
    expect(await found(h, h.userA)).toEqual(["sess-t1"]);
    await h.setRole(h.userA, "member");
    await hidden(h, h.userA, "sess-t1");
  });

  it("a system admin without a membership sees nothing on the new routes, and still reads an owner by `history`", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1", { team: h.teams.a });
    expect((await metaStore(h).getUserById(systemAdmin(h)))?.user_type).toBe("system_admin");
    await hidden(h, systemAdmin(h), "sess-t1");
    const own = await h.api(h.keys.admin.key_value, "/v1/devices/history-sessions", {});
    expect(own.body.data.sessions).toEqual([]);
    const old = await h.api(h.keys.admin.key_value, "/v1/devices/history", { acting_user_id: systemAdmin(h), user_id: h.userC });
    expect(old.body.data.turns.map((t: { turn_id: string }) => t.turn_id)).toEqual(["t1"]);
  });

  it.each(["history-sessions", "history-session"])("%s refuses a device key, a missing gateway token and a foreign acting_user_id", async (route) => {
    const h = await setup();
    await turn(h, h.userC, "t1", { team: h.teams.a });
    const body = { session_id: "sess-t1" };
    expect((await h.api(h.keys.c1.key_value, `/v1/devices/${route}`, body)).status).toBe(403);
    expect((await h.api(h.keys.cDefault.key_value, `/v1/devices/${route}`, body, { authorization: "" })).status).toBe(401);
    expect((await h.api(h.keys.aDefault.key_value, `/v1/devices/${route}`, { ...body, acting_user_id: h.userC })).status).toBe(403);
    expect((await h.api(h.keys.admin.key_value, `/v1/devices/${route}`, { ...body, acting_user_id: "usr-missing" })).status).toBe(403);
  });

  it("a username that exists in the caller's team and in a foreign team finds the readable owner only", async () => {
    const h = await setup();
    const other = await person(h, "carol", [h.teams.b], "woa");
    await turn(h, h.userC, "mine", { team: h.teams.a });
    await turn(h, other, "theirs", { team: h.teams.b });
    expect((await sessions(h, h.userA, { user: "carol" })).map((s) => s.user_id)).toEqual([h.userC]);
    // A name of a foreign team and an unknown name give the same answer.
    const foreign = await search(h, h.userA, { user: "bob" });
    await turn(h, h.userB, "of-bob", { team: h.teams.b });
    expect((await search(h, h.userA, { user: "bob" })).body).toEqual(foreign.body);
    expect((await search(h, h.userA, { user: "nobody" })).body).toEqual(foreign.body);
    expect(foreign.body.data).toEqual({ sessions: [], next: null });
  });

  it("two readable owners of one session id get 409 with both names, and `user` reads each", async () => {
    const h = await setup();
    const dave = await person(h, "dave", [h.teams.a]);
    await turn(h, h.userC, "of-carol", { team: h.teams.a, session: "dup" });
    await turn(h, dave, "of-dave", { team: h.teams.a, session: "dup" });
    const r = await read(h, h.userA, { session_id: "dup" });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/^ambiguous_session: /);
    expect((r.body.data.owners as { username: string }[]).map((o) => o.username).sort()).toEqual(["carol", "dave"]);
    expect(await turnIds(h, h.userA, { session_id: "dup", user: "carol" })).toEqual(["of-carol"]);
    expect(await turnIds(h, h.userA, { session_id: "dup", user: dave })).toEqual(["of-dave"]);
  });

  it("an unreadable owner of the same session id causes no 409 and is not named", async () => {
    const h = await setup();
    await turn(h, h.userC, "of-carol", { team: h.teams.a, session: "dup" });
    await turn(h, h.userB, "of-bob", { team: h.teams.b, session: "dup" });
    const r = await read(h, h.userA, { session_id: "dup" });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ user_id: h.userC, username: "carol" });
    expect(JSON.stringify(r.body)).not.toContain(h.userB);
    expect((await read(h, h.userA, { session_id: "dup", user: "bob" })).body).toEqual(NOT_FOUND);
    expect((await sessions(h, h.userA)).map((s) => s.user_id)).toEqual([h.userC]);
  });

  it("an admin team past the first page of the memberships still counts", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1", { team: h.teams.a });
    const store = metaStore(h);
    // Newer teams list first, so team A is beyond the first hundred.
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 101; i++) {
      const team = await store.createTeam({ name: `extra-${i}`, owner_user_id: h.userA });
      await store.addTeamMember({ team_id: team.team_id, user_id: h.userA, role: "admin" });
    }
    expect(await found(h, h.userA)).toEqual(["sess-t1"]);
  });
});

describe("what the two routes answer", () => {
  it("a session row and a turn hold their fields, and no git state", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1", { team: h.teams.a, task: "task-1", session: "s", at: at(1), git: true });
    await turn(h, h.userC, "t2", { team: h.teams.a, session: "s", at: at(2) });
    expect(await sessions(h, h.userA)).toEqual([{
      session_id: "s", user_id: h.userC, username: "carol", tool: "claude", team_ids: [h.teams.a], task_ids: ["task-1"], first_at: at(1), last_at: at(2), turns: 2,
    }]);
    const r = await read(h, h.userA, { session_id: "s" });
    expect(Object.keys(r.body.data).sort()).toEqual(["next", "turns", "user_id", "username"]);
    expect(r.body.data.next).toBeNull();
    expect(r.body.data.turns.map((t: { turn_id: string }) => t.turn_id)).toEqual(["t2", "t1"]);
    expect(Object.keys(r.body.data.turns[1]).sort()).toEqual(["ended_at", "items", "recorded", "session_id", "stream_id", "task_id", "team_id", "tool", "turn_id"]);
    expect(JSON.stringify(r.body.data.turns[1].items)).toContain("q-t1");
  });

  it("a turn that two rules match counts once", async () => {
    const h = await setup();
    // Alice is the admin of the team and also has a turn on the task.
    await turn(h, h.userA, "alice-1", { team: h.teams.a, task: "task-1", session: "own" });
    await turn(h, h.userC, "carol-1", { team: h.teams.a, task: "task-1", session: "s" });
    expect((await sessions(h, h.userA)).map((s) => [s.session_id, s.turns]).sort()).toEqual([["own", 1], ["s", 1]]);
    expect(await turnIds(h, h.userA, { session_id: "s" })).toEqual(["carol-1"]);
    expect(await turnIds(h, h.userA, { session_id: "own" })).toEqual(["alice-1"]);
  });

  it("a filter narrows the scope and never widens it", async () => {
    const h = await setup();
    await turn(h, h.userC, "a-1", { team: h.teams.a, task: "task-1" });
    await turn(h, h.userC, "a-2", { team: h.teams.a, task: "task-2" });
    await turn(h, h.userB, "b-1", { team: h.teams.b, task: "task-1" });
    await turn(h, h.userA, "own", { team: h.teams.b, task: "task-3" });
    expect(await found(h, h.userA, { task_id: "task-1" })).toEqual(["sess-a-1"]);
    expect(await found(h, h.userA, { team_id: h.teams.a })).toEqual(["sess-a-1", "sess-a-2"]);
    // Alice is no member of team B: a filter on it leaves only her own turns there.
    expect(await found(h, h.userA, { team_id: h.teams.b })).toEqual(["sess-own"]);
    expect(await found(h, h.userA, { user: h.userC, task_id: "task-2" })).toEqual(["sess-a-2"]);
  });

  it("a part of the id is enough, and % and _ are plain characters", async () => {
    const h = await setup();
    await turn(h, h.userC, "t1", { session: "abc-f24ab28b-9" });
    await turn(h, h.userC, "t2", { session: "100%_a" });
    await turn(h, h.userC, "t3", { session: "100xya" });
    expect(await found(h, h.userC, { session_id_contains: "f24ab28b" })).toEqual(["abc-f24ab28b-9"]);
    expect(await found(h, h.userC, { session_id_contains: "%" })).toEqual(["100%_a"]);
    expect(await found(h, h.userC, { session_id_contains: "_" })).toEqual(["100%_a"]);
  });

  it("a session gives 20 rows a page and a read 5 turns a page when no limit is given", async () => {
    const h = await setup();
    for (let i = 0; i < 21; i++) await turn(h, h.userC, `t${i}`, { at: at(i) });
    for (let i = 0; i < 6; i++) await turn(h, h.userC, `long-${i}`, { session: "long", at: at(100 + i) });
    const list = await search(h, h.userC);
    expect(list.body.data.sessions).toHaveLength(20);
    expect(list.body.data.next).not.toBeNull();
    const page = await read(h, h.userC, { session_id: "long" });
    expect(page.body.data.turns).toHaveLength(5);
    expect(page.body.data.next).toMatchObject({ turn_id: "long-0", ended_at: at(100) });
  });

  it.each([
    ["history-sessions", { session_id_contains: "" }],
    ["history-sessions", { session_id_contains: "x".repeat(257) }],
    ["history-sessions", { limit: 0 }],
    ["history-sessions", { limit: 51 }],
    ["history-sessions", { limit: 1.5 }],
    ["history-sessions", { limit: "5" }],
    ["history-sessions", { user: 5 }],
    ["history-sessions", { team_id: "" }],
    ["history-sessions", { task_id: 1 }],
    ["history-sessions", { after: {} }],
    ["history-sessions", { after: { as_of: 1, last_at: "2", user_id: "u", session_id: "s" } }],
    ["history-session", {}],
    ["history-session", { session_id: "" }],
    ["history-session", { session_id: "s", limit: 21 }],
    ["history-session", { session_id: "s", from: { ended_at: 1 } }],
    ["history-session", { session_id: "s", from: "x" }],
  ])("%s answers 400 invalid_param for %j", async (route, body) => {
    const h = await setup();
    const r = await h.api(h.keys.cDefault.key_value, `/v1/devices/${route}`, body);
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/^invalid_param: /);
  });
});

describe("pages of the session list", () => {
  /** Carol has one turn in each of s1 to s5, s5 the newest. */
  async function five() {
    const h = await setup();
    for (let i = 1; i <= 5; i++) await turn(h, h.userC, `t${i}`, { team: h.teams.a, session: `s${i}`, at: at(i) });
    return h;
  }
  /** Every page from `after` on, with `limit` 2. */
  async function rest(h: H, viewer: string, after: unknown, limit = 2): Promise<Row[]> {
    const out: Row[] = [];
    while (after) {
      const r = await search(h, viewer, { limit, after });
      expect(r.status, r.body.message).toBe(200);
      out.push(...(r.body.data.sessions as Row[]));
      after = r.body.data.next;
    }
    return out;
  }

  it("give each session once while a session gets a new turn between two pages", async () => {
    const h = await five();
    const first = (await search(h, h.userA, { limit: 2 })).body.data;
    expect(first.sessions.map((s: Row) => s.session_id)).toEqual(["s5", "s4"]);
    expect(first.next).toMatchObject({ last_at: at(4), user_id: h.userC, session_id: "s4" });
    // Both turns end after the first page was made, as a turn that just finished does.
    const later = first.next.as_of + 1;
    await turn(h, h.userC, "new-5", { team: h.teams.a, session: "s5", at: later });
    await turn(h, h.userC, "new-1", { team: h.teams.a, session: "s1", at: later });
    await new Promise((r) => setTimeout(r, 5));
    const more = await rest(h, h.userA, first.next);
    expect(more.map((s) => [s.session_id, s.turns])).toEqual([["s3", 1], ["s2", 1], ["s1", 1]]);
    const again = await sessions(h, h.userA);
    expect(again.map((s) => s.session_id).slice(0, 2).sort()).toEqual(["s1", "s5"]);
    expect(again.find((s) => s.session_id === "s1")!.turns).toBe(2);
  });

  it("give every other session once when a late upload changes one session, and a new search shows it", async () => {
    const h = await five();
    const first = (await search(h, h.userA, { limit: 2 })).body.data;
    // s2 was not listed yet; the late turn ended before the first page and lifts s2 above the cursor.
    await turn(h, h.userC, "late", { team: h.teams.a, session: "s2", at: at(4) + 1 });
    expect((await rest(h, h.userA, first.next)).map((s) => s.session_id)).toEqual(["s3", "s1"]);
    expect((await sessions(h, h.userA)).find((s) => s.session_id === "s2")).toMatchObject({ turns: 2, last_at: at(4) + 1 });
  });

  it("follow the new scope when the viewer is removed from the team between two pages", async () => {
    const h = await five();
    await turn(h, h.userA, "own", { session: "own", at: at(0) });
    const first = (await search(h, h.userA, { limit: 2 })).body.data;
    await h.removeMember(h.userA);
    expect((await rest(h, h.userA, first.next)).map((s) => s.session_id)).toEqual(["own"]);
  });

  it("follow the new scope when a late turn of the viewer opens a task between two pages", async () => {
    const h = await setup();
    await h.setRole(h.userA, "member");
    await turn(h, h.userA, "alice-1", { team: h.teams.a, task: "task-1", at: at(1) });
    for (const [id, task, minute] of [["one-30", "task-1", 30], ["one-10", "task-1", 10], ["two-40", "task-2", 40], ["two-20", "task-2", 20], ["two-5", "task-2", 5]] as const) {
      await turn(h, h.userC, id, { team: h.teams.a, task, session: id, at: at(minute) });
    }
    const first = (await search(h, h.userA, { limit: 1 })).body.data;
    expect(first.sessions.map((s: Row) => s.session_id)).toEqual(["one-30"]);
    await turn(h, h.userA, "alice-2", { team: h.teams.a, task: "task-2", session: "alice-2", at: at(2) });
    expect((await rest(h, h.userA, first.next)).map((s) => s.session_id)).toEqual(["two-20", "one-10", "two-5", "alice-2", "sess-alice-1"]);
    expect(await found(h, h.userA)).toEqual(["alice-2", "one-10", "one-30", "sess-alice-1", "two-20", "two-40", "two-5"]);
  });

  it("order sessions of the same end time by owner and id, and give each once", async () => {
    const h = await setup();
    const dave = await person(h, "dave", [h.teams.a]);
    for (const [user, session] of [[h.userC, "x"], [h.userC, "y"], [dave, "x"], [dave, "y"]] as const) await turn(h, user, `${session}-${user}`, { team: h.teams.a, session, at: at(1) });
    const first = (await search(h, h.userA, { limit: 1 })).body.data;
    const all = [...(first.sessions as Row[]), ...(await rest(h, h.userA, first.next, 1))].map((s) => `${s.user_id}/${s.session_id}`);
    expect(all).toEqual([`${h.userC}/x`, `${h.userC}/y`, `${dave}/x`, `${dave}/y`].sort().reverse());
  });
});

describe("pages of one session", () => {
  async function long() {
    const h = await setup();
    for (let i = 1; i <= 12; i++) await turn(h, h.userC, `t${String(i).padStart(2, "0")}`, { team: h.teams.a, session: "long", at: at(i) });
    return h;
  }
  const ids = (turns: { turn_id: string }[]) => turns.map((t) => t.turn_id);

  it("give each of 12 turns once while a new turn arrives", async () => {
    const h = await long();
    const first = (await read(h, h.userA, { session_id: "long" })).body.data;
    await turn(h, h.userC, "t13", { team: h.teams.a, session: "long", at: at(13) });
    const all = ids(first.turns);
    let from = first.next;
    while (from) {
      const page = (await read(h, h.userA, { session_id: "long", from })).body.data;
      all.push(...ids(page.turns));
      from = page.next;
    }
    expect(all).toEqual(Array.from({ length: 12 }, (_, i) => `t${String(12 - i).padStart(2, "0")}`));
  });

  it.each([
    ["is opened again", "UPDATE device_capture_turns SET complete = 0 WHERE turn_id = 't07'"],
    ["is rebuilt with a later end", "UPDATE device_capture_turns SET ended_at = ended_at + 1000 WHERE turn_id = 't07'"],
  ])("give the older turns once when the turn of `from` %s", async (_name, change) => {
    const h = await long();
    const first = (await read(h, h.userA, { session_id: "long" })).body.data;
    expect(first.next.turn_id).toBe("t07");
    h.captureStore.connection().exec(change);
    const page = (await read(h, h.userA, { session_id: "long", from: first.next, limit: 20 })).body.data;
    expect(ids(page.turns)).toEqual(["t06", "t05", "t04", "t03", "t02", "t01"]);
    expect(page.next).toBeNull();
  });

  it("keep the reply under its size limit, and always give one turn", async () => {
    const h = await long();
    const out = await h.capture.sessionFor(h.userC, viewer(), { sessionId: "long", limit: 20, maxBytes: 10 });
    expect(out).toMatchObject({ status: "ok", turns: [{ turn_id: "t12" }], next: { turn_id: "t11" } });
  });
});

/** The reads of a viewer who is the admin of `adminOf` and a member of no other team. */
function viewer(adminOf: string[] = []): ViewerDeps {
  return { teamsOf: async () => adminOf, roleOf: async (teamId) => (adminOf.includes(teamId) ? "admin" : null), usernameOf: async (id) => id };
}

describe("turns in two capture files", () => {
  /** Turns t1 to t4 of one session, stored while the history file took the writes; then the switch moves. */
  async function inHistory() {
    const h = make();
    h.open(false);
    for (let i = 0; i < 4; i++) await h.send(batch(exchanges(1 + 3 * i), [mark(`t${i + 1}`, 3 + 3 * i)]));
    await h.drain();
    h.open(true);
    // A search counts the turns that ended before its first page.
    h.now = T0 + 1_000_000;
    return h;
  }
  async function move(h: Rig, turnId: string): Promise<void> {
    const t = h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId, agentKey: "agent-a", endSeq: 0 } as never)!;
    await h.store.prepareMoves([t]);
    h.store.deferLangfuse(t, 0);
    expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_turns WHERE turn_id = ?", turnId)).toHaveLength(1);
    expect(h.query(h.old, "SELECT turn_id FROM device_capture_turns WHERE turn_id = ?", turnId)).toHaveLength(1);
  }
  const ids = (out: unknown) => (out as { turns: { turn_id: string }[] }).turns.map((t) => t.turn_id);

  it("an admin finds an owner whose turns are only in the history file, and in both files", async () => {
    const h = await inHistory();
    const db = new DatabaseSync(h.old);
    db.exec("UPDATE device_capture_turns SET team_id = 'team-1'");
    db.close();
    const search_ = () => h.service.sessionsFor("boss", viewer(["team-1"]), { limit: 50 });
    expect((await search_()).sessions).toMatchObject([{ user_id: DEV.userId, session_id: "session-1", turns: 4 }]);
    await h.send(batch(exchanges(13), [mark("t5", 15)]));
    await h.drain();
    h.store.connection().exec("UPDATE main.device_capture_turns SET team_id = 'team-1'");
    expect((await search_()).sessions).toMatchObject([{ turns: 5 }]);
  });

  it("an old copy and a current copy of one turn give the current one, once", async () => {
    const h = await inHistory();
    await move(h, "t2");
    h.store.connection().exec("UPDATE main.device_capture_turns SET task_id = 'current' WHERE turn_id = 't2'");
    const out = await h.service.sessionFor(DEV.userId, viewer(), { sessionId: "session-1", limit: 20 });
    expect(ids(out)).toEqual(["t4", "t3", "t2", "t1"]);
    expect((out as { turns: { task_id: string | null }[] }).turns[2]!.task_id).toBe("current");
    const list = await h.service.sessionsFor(DEV.userId, viewer(), { limit: 50 });
    expect(list.sessions).toMatchObject([{ turns: 4 }]);
    expect(list.sessions[0]!.task_ids).toContain("current");
  });

  it("give the older turns once when the turn of `from` moved to the other file", async () => {
    const h = await inHistory();
    const first = await h.service.sessionFor(DEV.userId, viewer(), { sessionId: "session-1", limit: 2 });
    expect(ids(first)).toEqual(["t4", "t3"]);
    const from = (first as { next: { ended_at: number; stream_id: string; turn_id: string } }).next;
    expect(from.turn_id).toBe("t2");
    await move(h, "t2");
    const more = await h.service.sessionFor(DEV.userId, viewer(), { sessionId: "session-1", limit: 20, from });
    expect(ids(more)).toEqual(["t2", "t1"]);
  });
});

describe("a client that goes away", () => {
  const OWNERS = 40;
  async function many() {
    const h = await setup();
    for (let i = 0; i < OWNERS; i++) await turn(h, `usr-${String(i).padStart(2, "0")}`, `t${i}`, { team: h.teams.a, at: at(i) });
    return h;
  }

  it("stops the search between two owners", async () => {
    const h = await many();
    let request: http.ClientRequest | undefined;
    const original = h.captureStore.sessionsOf.bind(h.captureStore);
    const searched = vi.spyOn(h.captureStore, "sessionsOf").mockImplementation((...args) => {
      request?.destroy();
      return original(...args);
    });
    const body = JSON.stringify({ acting_user_id: h.userA });
    await new Promise<void>((resolve) => {
      request = http.request({
        host: "127.0.0.1", port: h.port, method: "POST", path: "/v1/devices/history-sessions",
        headers: { authorization: BEARER, "x-tdai-service-id": INSTANCE, "x-tdai-user-key": h.keys.admin.key_value, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      });
      request.on("error", () => {});
      request.on("close", () => resolve());
      request.end(body);
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(searched.mock.calls.length).toBeGreaterThan(0);
    expect(searched.mock.calls.length).toBeLessThan(OWNERS);
  });
});

describe("load", () => {
  const OWNERS = 200;
  const BIG_TURNS = 20_000;
  const BIG_SESSIONS = 1_000;
  /** Every turn lies in the history file; every second one also has a current copy in the sessions file. */
  async function filled() {
    const h = make();
    h.open(false);
    h.open(true);
    h.close();
    const columns = "device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, start_seq, end_seq, ended_at, complete, recorded, resolved, timeline_done, l0_done, langfuse_done, task_id, team_id, rev";
    const insert = (where: string, rev: number, owner: string, turns: number, sessionsCount: number) =>
      `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < ${turns})
       INSERT INTO device_capture_turns (${columns})
       SELECT 'd-${owner}', 'st-${owner}', 't' || i, '${owner}', '${owner}-s' || (i % ${sessionsCount}), 'claude', 'ag', i, i + 1, ${T0} + i, 1, 1, 1, 1, 1, 1, 'task-' || (i % 7), 'team-1', ${rev} FROM n ${where}`;
    for (const [file, where, rev] of [[h.old, "", 0], [h.sessions, "WHERE i % 2 = 0", 1]] as const) {
      const db = new DatabaseSync(file);
      db.exec("BEGIN");
      db.exec(insert(where, rev, "owner-000", BIG_TURNS, BIG_SESSIONS));
      for (let o = 1; o < OWNERS; o++) db.exec(insert(where, rev, `owner-${String(o).padStart(3, "0")}`, 100, 10));
      db.exec("COMMIT");
      db.close();
    }
    h.open(true);
    h.now = T0 + BIG_TURNS + 1;
    return h;
  }

  /** The time of each statement that the reads run. */
  function timed(h: Rig): { sql: string; ms: number }[] {
    const db = h.store.connection();
    const prepare = db.prepare.bind(db);
    const out: { sql: string; ms: number }[] = [];
    db.prepare = ((sql: string): StatementSync => {
      const statement = prepare(sql);
      for (const method of ["all", "get"] as const) {
        const run = statement[method].bind(statement) as (...args: unknown[]) => unknown;
        (statement as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
          const start = performance.now();
          const result = run(...args);
          out.push({ sql, ms: performance.now() - start });
          return result;
        };
      }
      return statement;
    }) as typeof db.prepare;
    return out;
  }

  /** The longest wait of a `/health` request that the same event loop answers while `work` runs. */
  async function healthDuring<R>(work: () => Promise<R>): Promise<{ result: R; ms: number; health: number; pings: number }> {
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const ping = () => new Promise<void>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/health" }, (res) => res.resume().on("end", resolve)).on("error", reject);
    });
    let running = true;
    let health = 0;
    let pings = 0;
    const pinging = (async () => {
      while (running) {
        const start = performance.now();
        await ping();
        health = Math.max(health, performance.now() - start);
        pings++;
      }
    })();
    const start = performance.now();
    const result = await work();
    const ms = performance.now() - start;
    running = false;
    await pinging;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    return { result, ms, health, pings };
  }

  it("keeps each statement under 200 ms, the search under 10 s and /health under 1 s", { timeout: 120_000 }, async () => {
    const h = await filled();
    const statements = timed(h);
    const admin = viewer(["team-1"]);
    const report = (name: string, r: { ms: number; health: number; pings: number }) =>
      process.stdout.write(`${name}: ${Math.round(r.ms)} ms, slowest statement ${Math.round(Math.max(...statements.map((s) => s.ms)))} ms, slowest /health ${Math.round(r.health)} ms of ${r.pings}\n`);

    const all = await healthDuring(() => h.service.sessionsFor("boss", admin, { limit: 50 }));
    report("admin search over all owners", all);
    expect(all.result.sessions).toHaveLength(50);
    const slow = await healthDuring(() => h.service.sessionsFor("boss", admin, { limit: 50, sessionContains: "-s7" }));
    report("admin search by a part of the id", slow);
    const member = await healthDuring(() => h.service.sessionsFor("owner-001", { ...admin, teamsOf: async () => ["team-1"], roleOf: async () => "member" }, { limit: 50 }));
    report("member search over shared tasks", member);
    const page = await healthDuring(() => h.service.sessionFor("boss", admin, { sessionId: "owner-000-s1", limit: 20 }));
    report("admin read of one session of the large owner", page);
    expect(page.result).toMatchObject({ status: "ok", user_id: "owner-000" });
    // Both files answer each turn once.
    const big = await h.service.sessionsFor("boss", admin, { limit: 50, user: "owner-000", sessionContains: "owner-000-s999" });
    expect(big.sessions).toMatchObject([{ turns: BIG_TURNS / BIG_SESSIONS }]);

    expect(Math.max(...statements.map((s) => s.ms))).toBeLessThan(200);
    for (const r of [all, slow, member, page]) {
      expect(r.health).toBeLessThan(1_000);
      expect(r.ms).toBeLessThan(10_000);
    }
  });
});
