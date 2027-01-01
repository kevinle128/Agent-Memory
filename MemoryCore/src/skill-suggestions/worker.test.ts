import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../config.js";
import { DeviceCaptureService } from "../device-capture/service.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
import { loadGatewayConfig } from "../gateway/config.js";
import { TdaiGateway } from "../gateway/server.js";
import { IDLE_MS, T0, USER, batch, claudeCall, mark, oneTurn, setup, toolLoop, userText } from "./test-support.js";
import { FIRST_RUN_MS, type SkillSuggestionStore } from "./store.js";
import { modelCalls, startSkillSuggestions, type DueSession, type SkillSuggestionWorker } from "./worker.js";

const open: { worker?: SkillSuggestionWorker | null; cleanup(): void }[] = [];
afterEach(() => {
  for (const o of open.splice(0)) {
    o.worker?.stop();
    o.cleanup();
  }
});

/** A capture setup with the search running on it. */
function running() {
  const h = setup();
  const worker = h.start();
  const entry = { worker, cleanup: h.cleanup };
  open.push(entry);
  return { ...h, worker, entry };
}

/** Moves the clock past the idle time of a turn that ended at `T0 + 1000`, then runs what is due. */
async function idle(h: ReturnType<typeof running>) {
  h.clock.now += IDLE_MS + 1_000;
  await h.worker.runDue();
}

const texts = (s: DueSession) => s.teams.map((t) => [t.teamId, t.items.filter((i) => i.type === "user_message").map((i) => (i as { text: string }).text)]);
const tables = (store: DeviceCaptureStore) => (store.connection().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'skill_suggestion%'").all() as { name: string }[]).map((r) => r.name);

describe("the switch", () => {
  it("is off unless the config turns it on, and changes no other setting", () => {
    const present = { pipeline: { everyNConversations: 3, l1IdleTimeoutSeconds: 120 }, capture: { enabled: false } };
    const off = parseConfig(present);
    const on = parseConfig({ ...present, skillSuggestions: { enabled: true } });
    expect(off.skillSuggestions).toEqual({ enabled: false });
    expect(parseConfig({}).skillSuggestions).toEqual({ enabled: false });
    expect(parseConfig({ skillSuggestions: { enabled: "true" } }).skillSuggestions).toEqual({ enabled: false });
    expect(on.skillSuggestions).toEqual({ enabled: true });
    expect({ ...on, skillSuggestions: undefined }).toEqual({ ...off, skillSuggestions: undefined });
  });

  it("arrives from the gateway's config file", () => {
    const h = setup();
    open.push({ cleanup: h.cleanup });
    vi.stubEnv("TDAI_GATEWAY_CONFIG", `${h.dir}/gateway.yaml`);
    writeFileSync(`${h.dir}/gateway.yaml`, "memory:\n  skillSuggestions:\n    enabled: true\n");
    expect(loadGatewayConfig().memory.skillSuggestions).toEqual({ enabled: true });
    writeFileSync(`${h.dir}/gateway.yaml`, "memory:\n  capture:\n    enabled: true\n");
    expect(loadGatewayConfig().memory.skillSuggestions).toEqual({ enabled: false });
  });

  /** Calls the gateway's own start of the capture history with only what it reads. */
  function startGatewayCapture(file: string, config: Record<string, unknown>) {
    const gateway = {
      config: { memory: parseConfig(config), observability: {} },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      core: { getVectorStore: () => undefined },
    } as unknown as { deviceCaptureStore: DeviceCaptureStore; skillSuggestions: SkillSuggestionWorker | null };
    const start = (TdaiGateway.prototype as unknown as { startDeviceCapture(this: unknown, dbPath: string, instanceId: string): DeviceCaptureService }).startDeviceCapture;
    const capture = start.call(gateway, file, "instance-1");
    return {
      gateway,
      stop: () => {
        gateway.skillSuggestions?.stop();
        capture.stop();
        gateway.deviceCaptureStore.close();
      },
    };
  }

  it("off: the gateway starts no worker, makes no table and follows no turn", () => {
    const h = setup();
    open.push({ cleanup: h.cleanup });
    const started = startGatewayCapture(`${h.dir}/off.db`, {});
    expect(started.gateway.skillSuggestions).toBeNull();
    expect(started.gateway.deviceCaptureStore.onTurnsChanged).toBeUndefined();
    expect(tables(started.gateway.deviceCaptureStore)).toEqual([]);
    started.stop();
  });

  afterEach(() => void vi.unstubAllEnvs());

  it("on: the gateway starts the worker on the capture database", () => {
    const h = setup();
    open.push({ cleanup: h.cleanup });
    // The gateway reads the switch of the second capture file from the environment; only there may a new file get the tables.
    vi.stubEnv("CAPTURE_SESSIONS_FILE", "on");
    const started = startGatewayCapture(`${h.dir}/on.db`, { skillSuggestions: { enabled: true } });
    expect(started.gateway.skillSuggestions).not.toBeNull();
    expect(tables(started.gateway.deviceCaptureStore).sort()).toEqual(
      ["group_members", "groups", "owed", "parent_links", "providers", "read_turns", "sessions", "start", "steps", "tasks", "work"].map((t) => `skill_suggestion_${t}`),
    );
    started.stop();
  });

  it("off: captured turns are stored and written to L0 with no state row", async () => {
    const h = setup();
    open.push({ cleanup: h.cleanup });
    expect(startSkillSuggestions(false, { capture: h.store, run: async () => {}, team: async () => ({ on: true, wasOn: () => true }), analysisModels: async () => ({}), now: () => h.clock.now, log: { warn: () => {} } })).toBeNull();
    await h.ingest(oneTurn("t1", "ag1", 1));
    expect(h.l0).toEqual(["what changed?", "Nothing."]);
    expect(tables(h.store)).toEqual([]);
  });
});

describe("finding work", () => {
  it("goes on with its part when a turn arrives during its turn read, and keeps that turn for the next run", async () => {
    const h = running();
    await h.ingest(oneTurn("t1", "ag1", 1));
    const read = h.store.sessionTurns.bind(h.store);
    vi.spyOn(h.store, "sessionTurns").mockImplementation(async (...args) => {
      const turns = await read(...args);
      h.store.onTurnsChanged?.([{ userId: USER.userId, sessionId: "sess-ag1", agentKey: "ag1", endedAt: T0 + 2_000 }]);
      return turns;
    });
    await idle(h);
    expect(h.runs.map((s) => texts(s))).toEqual([[["team-1", ["what changed?"]]]]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", last_turn_end: T0 + 2_000, unread_from: T0 + 2_000, covered_turn_end: null });
  });

  it("leaves a run running without a write when Core stops during its turn read", async () => {
    const h = running();
    await h.ingest(oneTurn("t1", "ag1", 1));
    const sessionRead = vi.spyOn(h.store, "sessionTurns").mockImplementation(async () => {
      queueMicrotask(() => h.worker.stop());
      return [];
    });
    await idle(h);
    expect(sessionRead).toHaveBeenCalledOnce();
    expect(h.state("sess-ag1")).toMatchObject({ status: "running", first_turn_end: T0 + 1_000, last_turn_end: T0 + 1_000, covered_turn_end: null });
    expect(h.runs).toHaveLength(0);
  });

  it("runs a session first 1 hour after its first turn, and little work once it has rested", async () => {
    const h = running();
    await h.ingest(oneTurn("t1", "ag1", 1));
    expect(h.state("sess-ag1")).toMatchObject({ user_id: USER.userId, status: "waiting", tries: 0, next_at: T0 + 1000 + FIRST_RUN_MS, last_turn_end: T0 + 1000 });
    h.clock.now = T0 + 1000 + FIRST_RUN_MS - 1;
    await h.worker.runDue();
    expect(h.runs).toHaveLength(0);
    h.clock.now = T0 + 1000 + IDLE_MS;
    await h.worker.runDue();
    await h.worker.runDue();
    expect(h.runs.map((s) => [s.sessionId, s.agentKey, texts(s)])).toEqual([["sess-ag1", "ag1", [["team-1", ["what changed?"]]]]]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", covered_turn_end: T0 + 1000 });
  });

  it("starts the idle time again for a turn that arrives within it", async () => {
    const h = running();
    await h.ingest(oneTurn("t1", "ag1", 1));
    h.clock.now = T0 + 1000 + IDLE_MS - 1;
    await h.ingest(oneTurn("t2", "ag1", 4, { ended_at: h.clock.now }, "one more thing"));
    h.clock.now += 1;
    await h.worker.runDue();
    expect(h.runs).toHaveLength(0);
    h.clock.now += IDLE_MS - 1;
    await h.worker.runDue();
    expect(h.runs).toHaveLength(1);
  });

  it("runs a session again the same idle time after a turn that follows its run", async () => {
    const h = running();
    await h.ingest(oneTurn("t1", "ag1", 1));
    await idle(h);
    const turn = h.clock.now;
    await h.ingest(oneTurn("t2", "ag1", 4, { ended_at: turn }, "one more thing"));
    h.clock.now = turn + IDLE_MS - 1;
    await h.worker.runDue();
    expect(h.runs).toHaveLength(1);
    h.clock.now += 1;
    await h.worker.runDue();
    expect(h.runs).toHaveLength(2);
  });

  it("makes a turn that ended long ago due at once", async () => {
    const h = running();
    h.clock.now = T0 + 3_600_000;
    await h.ingest(oneTurn("t1", "ag1", 1));
    expect(h.state("sess-ag1")!.next_at).toBe(T0 + 1000 + FIRST_RUN_MS);
  });

  it("runs a session again for a turn that arrives late, with an end time before turns already processed", async () => {
    const h = running();
    await h.ingest(oneTurn("t2", "ag1", 1, { ended_at: T0 + 5000 }, "second question"));
    await h.ingest(oneTurn("other", "ag2", 4, { ended_at: T0 + 9000 }));
    h.clock.now = T0 + 9000 + IDLE_MS;
    await h.worker.runDue();
    expect(h.runs).toHaveLength(2);
    // The device was offline: an older turn of the first session arrives now, on another stream.
    await h.ingest(batch("late", 1, 3, claudeCall(1, "ag1", [userText("first question")], { text: "Nothing." }), [mark("t1", "ag1", 3, { ended_at: T0 + 2000 })], "s0"));
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", first_turn_end: T0 + 2000, last_turn_end: T0 + 5000, covered_turn_end: null });
    await idle(h);
    expect(h.runs).toHaveLength(3);
    expect(texts(h.runs[2]!)).toEqual([["team-1", ["first question", "second question"]]]);
  });

  /** Writes to the capture store alone, then sets every state row to done, so the next write shows which sessions it opens. */
  function write(h: ReturnType<typeof running>, o: { id: string; from: number; to: number; rows?: number[]; marks?: ReturnType<typeof mark>[]; agent?: string; exRows?: { seq: number; kind: string; ex: string; agent: string }[] }) {
    const rows = o.exRows?.map((r) => ({ ...r, t: T0, tool: "claude" as const })) ?? (o.rows ?? []).map((seq) => ({ seq, t: T0, kind: "frame", ex: `e${seq}`, agent: o.agent ?? "ag1", tool: "claude" as const }));
    return h.store.insertBatch({ ...USER, streamId: "s1", batchId: o.id, fromSeq: o.from, toSeq: o.to, rows, bodies: rows.map(() => Buffer.from("x")), marks: o.marks ?? [], now: h.clock.now });
  }
  const done = (h: ReturnType<typeof running>) => h.store.connection().exec("UPDATE skill_suggestion_sessions SET status = 'done'");
  const statuses = (h: ReturnType<typeof running>) => Object.fromEntries((h.store.connection().prepare("SELECT session_id, status FROM skill_suggestion_sessions").all() as { session_id: string; status: string }[]).map((r) => [r.session_id, r.status]));

  it("opens the session of a turn that late rows make build again (a filled gap)", () => {
    const h = running();
    write(h, { id: "b1", from: 1, to: 4, rows: [1, 3, 4], marks: [mark("t1", "ag1", 4)] });
    done(h);
    write(h, { id: "b2", from: 2, to: 2, rows: [2] });
    expect(statuses(h)).toEqual({ "sess-ag1": "waiting" });
  });

  it("opens the session of the turn that follows one whose end arrives late", () => {
    const h = running();
    write(h, { id: "b1", from: 1, to: 6, rows: [1, 2, 3, 4, 5, 6], marks: [mark("t2", "ag1", 6, { session_id: "sess-b", ended_at: T0 + 6000 })] });
    done(h);
    // The end of the earlier turn of the same pane arrives now: the later turn starts after it and is built again.
    write(h, { id: "b2", from: 7, to: 7, marks: [mark("t1", "ag1", 3, { session_id: "sess-a", ended_at: T0 + 3000 })] });
    expect(statuses(h)).toEqual({ "sess-a": "waiting", "sess-b": "waiting" });
    expect(h.state("sess-b")).toMatchObject({ first_turn_end: T0 + 6000 });
  });

  it("opens the session of a turn whose reply ends after the next turn began", () => {
    const h = running();
    write(h, { id: "b1", from: 1, to: 2, exRows: [{ seq: 1, kind: "open", ex: "slow", agent: "ag1" }, { seq: 2, kind: "req", ex: "slow", agent: "ag1" }], marks: [mark("t1", "ag1", 2)] });
    done(h);
    write(h, { id: "b2", from: 3, to: 3, exRows: [{ seq: 3, kind: "res", ex: "slow", agent: "ag1" }] });
    expect(statuses(h)).toEqual({ "sess-ag1": "waiting" });
  });

  it("makes no row for a turn whose rows never arrived", () => {
    const h = running();
    write(h, { id: "b1", from: 1, to: 1, rows: [1], agent: "other", marks: [mark("t1", "ag1", 1)] });
    expect(statuses(h)).toEqual({});
  });

  it("stores the capture batch when the state row cannot be written", async () => {
    const h = running();
    h.store.connection().exec("CREATE TRIGGER refuse BEFORE INSERT ON skill_suggestion_sessions BEGIN SELECT RAISE(ABORT, 'disk refused'); END");
    const out = await h.ingest(oneTurn("t1", "ag1", 1));
    expect(out).toMatchObject({ through: 3, stored: 3 });
    expect(h.store.turnsOf(USER.userId, 10, 0)).toHaveLength(1);
    expect(h.l0).toEqual(["what changed?", "Nothing."]);
    expect(h.state("sess-ag1")).toBeUndefined();
    expect(h.logs.join("\n")).toContain("disk refused");
  });
});

describe("running", () => {
  it("keeps every waiting session over a restart and runs a cut-off run again", async () => {
    const h = running();
    const cuts: (() => void)[] = [];
    h.h.handler = () => new Promise<void>((resolve) => void cuts.push(resolve));
    const agents = ["ag1", "ag2", "ag3", "ag4"];
    for (const [i, agent] of agents.entries()) await h.ingest(oneTurn(`t${i + 1}`, agent, 1 + i * 3, { ended_at: T0 + (i + 1) * 1000 }));
    h.clock.now = T0 + 4000 + IDLE_MS;
    const pass = h.worker.runDue();
    // Three sessions are read at once; the fourth waits for a place.
    await expect.poll(() => cuts.length).toBe(3);
    h.worker.stop();
    for (const cut of cuts) cut();
    await pass;
    const statuses = () => agents.map((agent) => h.state(`sess-${agent}`)!.status);
    expect(statuses()).toEqual(["running", "running", "running", "waiting"]);

    h.h.handler = async (s) => void h.runs.push(s);
    const next = h.start();
    h.entry.worker = next;
    // A cut-off run counts one try, so it waits as after a failed one.
    h.clock.now += 120_000;
    const workerStore = (next as unknown as { store: SkillSuggestionStore }).store;
    const taken: string[] = [];
    const realTakeDue = workerStore.takeDue.bind(workerStore);
    const takeDue = vi.spyOn(workerStore, "takeDue").mockImplementation((...args) => {
      const row = realTakeDue(...args);
      if (row) taken.push(row.sessionId);
      return row;
    });
    try {
      await next.runDue();
      expect(taken).toEqual(["sess-ag4", "sess-ag1", "sess-ag2", "sess-ag3"]);
      expect(h.runs.map((s) => s.sessionId).sort()).toEqual(agents.map((agent) => `sess-${agent}`));
      expect(statuses()).toEqual(["done", "done", "done", "done"]);
    } finally {
      takeDue.mockRestore();
    }
  });

  it("retries a provider error with a growing wait, fails after three tries, and leaves capture and L1 running", async () => {
    const h = running();
    let calls = 0;
    h.h.handler = async () => {
      calls++;
      throw new Error("provider HTTP 500 authorization: Bearer abcdef0123456789");
    };
    await h.ingest(oneTurn("t1", "ag1", 1));
    h.clock.now = T0 + 1000 + IDLE_MS;
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      await h.worker.runDue();
      const row = h.state("sess-ag1")!;
      if (row.status !== "waiting") break;
      waits.push(row.next_at - h.clock.now);
      h.clock.now = row.next_at;
    }
    expect(waits).toEqual([120_000, 240_000]);
    expect(calls).toBe(3);
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3 });
    // The text of an error is not kept: only its name and where it was thrown.
    expect(h.state("sess-ag1")!.reason).toMatch(/^internal_error Error at worker\.test\.ts:\d+$/);
    expect(h.logs.join("\n")).not.toContain("abcdef0123456789");
    h.notified.length = 0;
    await h.ingest(oneTurn("t2", "ag2", 4));
    expect(h.l0.filter((t) => t === "Nothing.")).toHaveLength(2);
    expect(h.notified).toHaveLength(1);
    // A new turn gives the failed session a new run.
    await h.ingest(oneTurn("t3", "ag1", 7));
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: "" });
  });

  it("defers a session whose turn waits for L0 and goes on with the next", async () => {
    const h = running();
    h.failL0.add("sess-ag1");
    await h.ingest(oneTurn("t1", "ag1", 1));
    // Another stream: within one stream the capture writes the history of the turns in order.
    await h.ingest(batch("b2", 1, 3, claudeCall(1, "ag2", [userText("what changed?")], { text: "Nothing." }), [mark("t2", "ag2", 3, { ended_at: T0 + 2000 })], "s2"));
    h.clock.now = T0 + 2000 + IDLE_MS;
    await h.worker.runDue();
    expect(h.runs.map((s) => s.sessionId)).toEqual(["sess-ag2"]);
    // The wait is for our own write, so it is short: 10 minutes.
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, next_at: h.clock.now + 600_000 });
  });

  it("never holds the capture drain, and a turn that arrives during a run gives a new run", async () => {
    const h = running();
    let release: (() => void) | undefined;
    h.h.handler = (s) => new Promise<void>((resolve) => ((release = resolve), h.runs.push(s)));
    await h.ingest(oneTurn("t1", "ag1", 1));
    h.clock.now = T0 + 1000 + IDLE_MS;
    const pass = h.worker.runDue();
    await expect.poll(() => release).toBeDefined();
    await h.ingest(oneTurn("t2", "ag1", 4, { ended_at: h.clock.now }, "one more thing"));
    expect(h.l0).toContain("one more thing");
    release!();
    await pass;
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", covered_turn_end: null });
    h.h.handler = async (s) => void h.runs.push(s);
    await idle(h);
    expect(h.runs.map((s) => texts(s)[0]![1])).toEqual([["what changed?"], ["one more thing"]]);
    expect(h.state("sess-ag1")!.status).toBe("done");
  });
});

describe("what a run reads", () => {
  it("gives each team its own items, from its own turns only", async () => {
    const h = running();
    await h.ingest(oneTurn("t1", "ag1", 1, { task_id: "team-1/a" }, "work of the first team"));
    await h.ingest(oneTurn("t2", "ag1", 4, { task_id: "team-2/b", ended_at: T0 + 2000 }, "work of the second team"));
    h.clock.now = T0 + 2000 + IDLE_MS;
    await h.worker.runDue();
    expect(texts(h.runs[0]!)).toEqual([["team-1", ["work of the first team"]], ["team-2", ["work of the second team"]]]);
  });

  it("skips a session with no team", async () => {
    const h = running();
    h.noTeam.add(USER.userId);
    await h.ingest(oneTurn("t1", "ag1", 1));
    await idle(h);
    expect(h.runs).toHaveLength(0);
    expect(h.state("sess-ag1")).toMatchObject({ status: "skipped", reason: "no_team" });
  });

  it("reads no turn that ended before the feature was first turned on", async () => {
    const h = setup();
    open.push({ cleanup: h.cleanup });
    await h.ingest(oneTurn("t1", "ag1", 1, { ended_at: T0 - 5000 }, "asked before the start"));
    h.clock.now = T0;
    const first = h.start();
    await h.ingest(oneTurn("t2", "ag1", 4, {}, "asked after the start"));
    await h.ingest(oneTurn("late", "ag2", 7, { ended_at: T0 - 1 }));
    await h.ingest(oneTurn("new", "ag3", 10));
    h.clock.now = T0 + 1000 + IDLE_MS;
    await first.runDue();
    expect(h.runs.map((s) => [s.sessionId, texts(s)[0]![1]])).toEqual([["sess-ag1", ["asked after the start"]], ["sess-ag3", ["what changed?"]]]);
    expect(h.state("sess-ag2")).toMatchObject({ status: "skipped", reason: "before_start" });

    // A restart, and off then on again, keep the first start time.
    first.stop();
    const started = () => (h.store.connection().prepare("SELECT started_at FROM skill_suggestion_start").all() as { started_at: number }[]).map((r) => r.started_at);
    h.clock.now = T0 + 86_400_000;
    const second = h.start();
    second.stop();
    expect(startSkillSuggestions(false, { capture: h.store, run: async () => {}, team: async () => ({ on: true, wasOn: () => true }), analysisModels: async () => ({}), now: () => h.clock.now, log: { warn: () => {} } })).toBeNull();
    h.clock.now += 86_400_000;
    h.start().stop();
    expect(started()).toEqual([T0]);
  });

  it("starts a part at the first turn that Core was told of once the feature is on again", async () => {
    const h = running();
    h.worker.stop();
    await h.ingest(oneTurn("t1", "ag1", 1, {}, "asked while off"));
    const again = h.start();
    h.entry.worker = again;
    await h.ingest(oneTurn("t2", "ag1", 4, { ended_at: T0 + 2000 }, "asked while on"));
    h.clock.now = T0 + 2000 + IDLE_MS;
    await again.runDue();
    expect(texts(h.runs[0]!)).toEqual([["team-1", ["asked while on"]]]);
  });

  it.each([9, 10])("counts %i model calls in a turn of that many", async (calls) => {
    const h = running();
    const rows = toolLoop(1, "ag1", calls);
    await h.ingest(batch("b1", 1, rows.length, rows, [mark("t1", "ag1", rows.length)]));
    await idle(h);
    const [team] = h.runs[0]!.teams;
    expect(modelCalls(team!.items)).toBe(calls);
  });
});
