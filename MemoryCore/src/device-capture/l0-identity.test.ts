import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { createProvisioner } from "./default-agent.js";
import { createIdentityResolver } from "./identity.js";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark, type L0Row } from "./service.js";
import { DeviceCaptureStore } from "./store.js";
import { claudeExchangeRows } from "./test-support.js";

const at = (iso: string) => Date.parse(iso);
const T_BIND = "2026-12-14T08:00:00.000Z";
const T_AFTER_BIND = at("2026-12-14T08:05:00.000Z");
const T_REBIND = "2026-12-14T09:00:00.000Z";

const dirs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T07:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Real metadata stores with one user, a team with two tasks and an agent, a second team with a task, and a second user. */
async function world() {
  const store = new SqliteMetadataStore(":memory:");
  await store.init();
  const meta = new MetadataService(store);
  const mk = (n: string) => store.createUser({ auth_provider: "local", external_id: n, username: n });
  const user = await mk("u1");
  const other = await mk("u2");
  const team = await store.createTeam({ name: "t1", owner_user_id: user.user_id });
  await store.addTeamMember({ team_id: team.team_id, user_id: other.user_id, role: "member" });
  const agent = await store.createAgent({ team_id: team.team_id, owner_user_id: user.user_id, name: "a1" });
  const taskA = await store.createTask({ team_id: team.team_id, creator_user_id: user.user_id, title: "A" });
  const taskB = await store.createTask({ team_id: team.team_id, creator_user_id: user.user_id, title: "B" });
  return { store, meta, user: user.user_id, other: other.user_id, team: team.team_id, agent, taskA: taskA.task_id, taskB: taskB.task_id };
}
type World = Awaited<ReturnType<typeof world>>;

/** A second team for the user, with its own task, and optionally its own agent. */
async function secondTeam(w: World, withAgent: boolean) {
  const team = await w.store.createTeam({ name: "t2", owner_user_id: w.user });
  const task = await w.store.createTask({ team_id: team.team_id, creator_user_id: w.user, title: "C" });
  const agent = withAgent ? await w.store.createAgent({ team_id: team.team_id, owner_user_id: w.user, name: "a2" }) : null;
  return { team: team.team_id, task: task.task_id, agent };
}

const bind = (w: World, sessionId: string, taskId: string, teamId = w.team, userId = w.user) => w.store.bindSession({ session_id: sessionId, task_id: taskId, team_id: teamId, user_id: userId });
const clock = (iso: string) => vi.setSystemTime(new Date(iso));

interface PanelCall { team: string; key: string }

function build(w: World, o: { panel?: (call: PanelCall) => Promise<boolean>; panelUrl?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "l0id-"));
  dirs.push(dir);
  const capture = new DeviceCaptureStore(path.join(dir, "metadata.history.db"));
  capture.init();
  const l0 = new Map<string, L0Row>();
  const logs: string[] = [];
  const notified: { rounds: number; teamId: string; agentId: string }[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
  const identity = createIdentityResolver(async () => w.meta, log);
  const panelCalls: PanelCall[] = [];
  const call = (async (_url: string, init: { body: string; headers: Record<string, string> }) => {
    const team = (JSON.parse(init.body) as { team_id: string }).team_id;
    const entry = { team, key: init.headers["x-tdai-user-key"]! };
    panelCalls.push(entry);
    const ok = (await o.panel?.(entry)) ?? true;
    if (ok) await w.store.createAgent({ team_id: team, owner_user_id: w.user, name: "default" });
    return { ok, status: ok ? 200 : 500, json: async () => ({ code: 0, data: { agent_id: "made" } }) };
  }) as unknown as typeof fetch;
  const service = new DeviceCaptureService({
    store: capture,
    sink: { upsert: async (rs) => void rs.forEach((r) => l0.set(r.id, r)), deleteIds: async (ids) => void ids.forEach((i) => l0.delete(i)) },
    resolveIdentity: (u, t) => identity.resolve(u, t),
    checkTask: (c) => identity.checkTask(c),
    provisioner: createProvisioner({ panelUrl: o.panelUrl ?? "http://panel", identity, log, call }),
    afterL0: async (n) => void notified.push(n),
    now: Date.now,
    log,
  });
  const upload = async (batch: CaptureBatch, caller?: { userKey: string; serviceId: string }, userId = w.user) => {
    await service.ingest({ deviceId: "dev", userId }, batch, undefined, caller);
    await service.settle();
  };
  return { service, capture, l0, logs, notified, panelCalls, upload };
}

let seq = 0;
/** A batch of `n` finished claude turns of one pane (`sess-<agent>`), each ended at `endedAt`, with `over` on every mark. */
function turns(n: number, o: { agent?: string; endedAt?: number; mark?: Partial<CaptureTurnMark>; stream?: string } = {}): CaptureBatch {
  const agent = o.agent ?? "ag1";
  const rows: CaptureRow[] = [];
  const marks: CaptureTurnMark[] = [];
  const from = seq + 1;
  for (let i = 0; i < n; i++) {
    rows.push(...(claudeExchangeRows(seq + 1, agent, `question ${seq}`, `answer ${seq}`, at("2026-12-14T08:00:00Z") + seq) as CaptureRow[]));
    seq += 3;
    marks.push({ turn_id: `t${seq}`, session_id: `sess-${agent}`, tool: "claude", key: { agent, pid: null }, end_seq: seq, ended_at: o.endedAt ?? T_AFTER_BIND, injected: null, ...o.mark });
  }
  return { batch_id: `b${seq}`, stream_id: o.stream ?? "s1", from_seq: from, to_seq: seq, rows, turns: marks };
}

const turnsOf = (h: ReturnType<typeof build>, user: string) => h.capture.turnsOf(user, 100, 0);
const rowsOf = (h: ReturnType<typeof build>) => [...h.l0.values()];

describe("the task of a turn", () => {
  it("a turn whose mark names the task its session was bound to at that time gets that task", async () => {
    const w = await world();
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    const h = build(w);
    await h.upload(turns(1, { mark: { task_id: w.taskA } }));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ taskId: w.taskA, teamId: w.team, resolved: true });
    expect(rowsOf(h).every((r) => r.taskId === w.taskA && r.teamId === w.team && r.agentId === w.agent.agent_id)).toBe(true);
  });

  it("a turn whose mark names a task its session was not bound to gets no task", async () => {
    const w = await world();
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    const h = build(w);
    await h.upload(turns(1, { mark: { task_id: w.taskB } }));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ taskId: null, resolved: true });
    expect(rowsOf(h).every((r) => r.taskId === "default")).toBe(true);
    expect(h.logs).toContain(`device-capture: task claim not accepted user=${w.user} reason=task_not_bound turns=1`);
  });

  it("a turn whose mark names a task of a session bound by another user gets no task", async () => {
    const w = await world();
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA, w.team, w.other);
    const h = build(w);
    await h.upload(turns(1, { mark: { task_id: w.taskA } }));
    expect(turnsOf(h, w.user)[0]!.taskId).toBeNull();
  });

  it("a turn that ended before its session was bound gets no task", async () => {
    const w = await world();
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    const h = build(w);
    await h.upload(turns(1, { endedAt: at(T_BIND) - 1, mark: { task_id: w.taskA } }));
    expect(turnsOf(h, w.user)[0]!.taskId).toBeNull();
  });

  it("a turn that ended before a rebind keeps the earlier task", async () => {
    const w = await world();
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    clock(T_REBIND);
    await bind(w, "sess-ag1", w.taskB);
    const h = build(w);
    await h.upload(turns(1, { endedAt: T_AFTER_BIND, mark: { task_id: w.taskA } }));
    await h.upload(turns(1, { endedAt: at(T_REBIND) + 1000, mark: { task_id: w.taskB } }));
    expect(turnsOf(h, w.user).map((t) => t.taskId).sort()).toEqual([w.taskA, w.taskB].sort());
  });

  it("a mark with an explicit null task gets no task even while the session is bound", async () => {
    const w = await world();
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    const h = build(w);
    await h.upload(turns(1, { mark: { task_id: null } }));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ taskClaimKind: "none", taskId: null });
  });

  it("a mark without the task field takes the binding open at its end time", async () => {
    const w = await world();
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    const h = build(w);
    await h.upload(turns(1));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ taskClaimKind: "absent", taskId: w.taskA });
  });

  it("a mark with a task id that is too long or not a string is refused", async () => {
    const w = await world();
    const h = build(w);
    await expect(h.upload(turns(1, { mark: { task_id: "x".repeat(101) } }))).rejects.toMatchObject({ code: "bad_request" });
    await expect(h.upload(turns(1, { mark: { task_id: 5 as unknown as string } }))).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("the team and identity of a turn", () => {
  it("a turn of a user with one team gets that team, also without an agent", async () => {
    const w = await world();
    await w.store.deleteAgents([w.agent.agent_id]);
    const h = build(w, { panelUrl: "" });
    await h.upload(turns(1));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ teamId: w.team, resolved: true });
    expect(h.l0.size).toBe(0);
    expect(h.logs).toContain(`device-capture: no L0 identity user=${w.user} reason=no_agent turns=1`);
  });

  it("a turn that is not recorded still gets its task and team", async () => {
    const w = await world();
    const h = build(w);
    // The mark's key has no row in the stream, so the turn is complete and empty.
    const rows = turns(1, { agent: "ag1" });
    await h.upload({ ...rows, turns: [{ ...rows.turns[0]!, key: { agent: "ghost", pid: null } }] });
    expect(turnsOf(h, w.user)[0]).toMatchObject({ recorded: false, teamId: w.team, resolved: true });
  });

  it("a turn of a user with two teams and no task gets no team, and is resolved once and not tried again", async () => {
    const w = await world();
    await secondTeam(w, true);
    const h = build(w);
    await h.upload(turns(1));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ teamId: null, taskId: null, resolved: true });
    expect(h.capture.turnsWithoutResolve(10)).toHaveLength(0);
  });

  it("a user with two teams gets no identity and the reason several_teams, logged once per user and reason", async () => {
    const w = await world();
    await secondTeam(w, true);
    const h = build(w);
    await h.upload(turns(3));
    expect(h.l0.size).toBe(0);
    expect(h.logs.filter((l) => l.startsWith("device-capture: no L0 identity"))).toEqual([`device-capture: no L0 identity user=${w.user} reason=several_teams turns=3`]);
  });

  it("a turn with a checked task gets the task's team, and one user with tasks in two teams gets each team's own agent in the same drain", async () => {
    const w = await world();
    const second = await secondTeam(w, true);
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    await bind(w, "sess-ag2", second.task, second.team);
    const h = build(w);
    await h.upload({ ...turns(1, { agent: "ag1", mark: { task_id: w.taskA } }) });
    await h.upload(turns(1, { agent: "ag2", mark: { task_id: second.task } }));
    const byTask = new Map(rowsOf(h).map((r) => [r.taskId, r]));
    expect(byTask.get(w.taskA)).toMatchObject({ teamId: w.team, agentId: w.agent.agent_id });
    expect(byTask.get(second.task)).toMatchObject({ teamId: second.team, agentId: second.agent!.agent_id });
  });

  it("a user with a valid session default keeps it", async () => {
    const w = await world();
    await secondTeam(w, true);
    await w.meta.userSessionDefault.set(w.user, { user_id: w.user, session_id: w.user, team_id: w.team, agent_id: w.agent.agent_id, task_id: "default" });
    const h = build(w);
    await h.upload(turns(1));
    expect(rowsOf(h).every((r) => r.teamId === w.team && r.agentId === w.agent.agent_id)).toBe(true);
    expect(rowsOf(h).length).toBeGreaterThan(0);
  });

  it("a user with one team and one own agent gets that team and agent and no task", async () => {
    const w = await world();
    const h = build(w);
    await h.upload(turns(1));
    expect(rowsOf(h).every((r) => r.teamId === w.team && r.agentId === w.agent.agent_id && r.taskId === "default")).toBe(true);
  });

  it("a user who owns two agents gets the one created most recently", async () => {
    const w = await world();
    clock("2026-12-14T07:30:00.000Z");
    const newer = await w.store.createAgent({ team_id: w.team, owner_user_id: w.user, name: "newer" });
    const h = build(w);
    await h.upload(turns(1));
    expect(rowsOf(h).every((r) => r.agentId === newer.agent_id)).toBe(true);
  });

  it("two agents created at the same time give the smaller agent id", async () => {
    const w = await world();
    await w.store.deleteAgents([w.agent.agent_id]);
    clock("2026-12-14T07:30:00.000Z");
    await w.store.createAgent({ team_id: w.team, owner_user_id: w.user, name: "x", agent_id: "agent-b" });
    await w.store.createAgent({ team_id: w.team, owner_user_id: w.user, name: "y", agent_id: "agent-a" });
    const h = build(w);
    await h.upload(turns(1));
    expect(rowsOf(h).every((r) => r.agentId === "agent-a")).toBe(true);
  });
});

describe("a session default with a task, an archived team and a changed team", () => {
  const withTaskDefault = (w: World) => w.meta.userSessionDefault.set(w.user, { user_id: w.user, session_id: w.user, team_id: w.team, agent_id: w.agent.agent_id, task_id: w.taskA });

  it("a turn whose task claim is refused does not take the session default's task", async () => {
    const w = await world();
    await withTaskDefault(w);
    clock(T_BIND);
    await bind(w, "sess-ag1", w.taskA);
    const h = build(w);
    await h.upload(turns(1, { mark: { task_id: w.taskB } }));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ taskId: null, resolved: true });
    expect(rowsOf(h).length).toBeGreaterThan(0);
    expect(rowsOf(h).every((r) => r.taskId === "default" && r.agentId === w.agent.agent_id)).toBe(true);
  });

  it("a mark with an explicit null task does not take the session default's task", async () => {
    const w = await world();
    await withTaskDefault(w);
    const h = build(w);
    await h.upload(turns(1, { mark: { task_id: null } }));
    expect(rowsOf(h).length).toBeGreaterThan(0);
    expect(rowsOf(h).every((r) => r.taskId === "default")).toBe(true);
  });

  it("a session default in an archived team is not used", async () => {
    const w = await world();
    const second = await secondTeam(w, true);
    await w.meta.userSessionDefault.set(w.user, { user_id: w.user, session_id: w.user, team_id: second.team, agent_id: second.agent!.agent_id, task_id: "default" });
    await w.store.updateTeam(second.team, { status: "archived" });
    const h = build(w);
    await h.upload(turns(1));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ teamId: w.team });
    expect(rowsOf(h).length).toBeGreaterThan(0);
    expect(rowsOf(h).every((r) => r.teamId === w.team && r.agentId === w.agent.agent_id)).toBe(true);
  });

  it("a turn stored under one team keeps waiting when the user's default moves to another team", async () => {
    const w = await world();
    await w.store.deleteAgents([w.agent.agent_id]);
    const h = build(w, { panelUrl: "" });
    await h.upload(turns(1));
    expect(turnsOf(h, w.user)[0]).toMatchObject({ teamId: w.team });
    expect(h.l0.size).toBe(0);
    const second = await secondTeam(w, true);
    await w.meta.userSessionDefault.set(w.user, { user_id: w.user, session_id: w.user, team_id: second.team, agent_id: second.agent!.agent_id, task_id: "default" });
    await h.service.retryPending();
    expect(h.l0.size).toBe(0);
  });
});

describe("the default agent", () => {
  const caller = { userKey: "key-of-u1", serviceId: "svc" };

  it("one upload from a user without an agent asks the Panel once and writes the L0 with no further traffic", async () => {
    const w = await world();
    await w.store.deleteAgents([w.agent.agent_id]);
    const h = build(w);
    await h.upload(turns(2), caller);
    expect(h.panelCalls).toEqual([{ team: w.team, key: "key-of-u1" }]);
    expect(h.l0.size).toBe(4);
  });

  it("one upload behind more than 200 pending turns still asks the Panel before the backlog, and writes the L0 with no further traffic", async () => {
    const w = await world();
    await w.store.deleteAgents([w.agent.agent_id]);
    const h = build(w);
    // Without the uploader's key the backlog waits: nobody can make the agent.
    await h.upload(turns(250));
    expect(h.l0.size).toBe(0);
    await h.upload(turns(1), caller);
    expect(h.panelCalls).toHaveLength(1);
    expect(h.l0.size).toBe(502);
  }, 60_000);

  it("the daily tick without a key logs no_agent and does not call the Panel", async () => {
    const w = await world();
    await w.store.deleteAgents([w.agent.agent_id]);
    const h = build(w);
    await h.upload(turns(1));
    h.service.startRetention(60_000);
    await vi.waitFor(() => expect(h.logs.filter((l) => l.includes("reason=no_agent")).length).toBeGreaterThan(1));
    h.service.stop();
    expect(h.panelCalls).toHaveLength(0);
  });

  it("the user key is not kept after the drain that the upload started", async () => {
    const w = await world();
    await w.store.deleteAgents([w.agent.agent_id]);
    const h = build(w, { panel: async () => false });
    await h.upload(turns(1), caller);
    expect(h.panelCalls).toHaveLength(1);
    // A later drain has no key left, so the Panel is not asked again.
    await h.upload({ batch_id: "later", stream_id: "s1", from_seq: seq + 1, to_seq: seq, rows: [], turns: [] });
    await h.service.settle();
    expect(h.panelCalls).toHaveLength(1);
    expect(h.l0.size).toBe(0);
  });
});

describe("the L1 notice of a rewritten turn", () => {
  it("a late reply rewrites the L0 of its turn and the pipeline is told its round once", async () => {
    const w = await world();
    const h = build(w);
    const all = claudeExchangeRows(1, "ag1", "late question", "late answer", at("2026-12-14T08:00:00Z")) as CaptureRow[];
    const mark: CaptureTurnMark = { turn_id: "t1", session_id: "sess-ag1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: 2, ended_at: T_AFTER_BIND, injected: null };
    await h.upload({ batch_id: "b1", stream_id: "late", from_seq: 1, to_seq: 2, rows: all.slice(0, 2), turns: [mark] });
    expect(h.l0.size).toBe(1);
    await h.upload({ batch_id: "b2", stream_id: "late", from_seq: 3, to_seq: 3, rows: all.slice(2), turns: [] });
    expect(h.l0.size).toBe(2);
    expect(h.notified.map((n) => n.rounds)).toEqual([1]);
  });
});
