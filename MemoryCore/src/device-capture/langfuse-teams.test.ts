/**
 * The export goes to the Langfuse of the team of each turn, and only for the teams that have one. A turn carries its team
 * here through the task that its mark claims; without a claim the team of the turn is that of its user.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createLangfuseSender, type LangfuseSender, type SendOutcome } from "./langfuse-export.js";
import { DeviceCaptureService, type CaptureRow, type CaptureTurnMark } from "./service.js";
import { DeviceCaptureStore } from "./store.js";
import { claudeExchangeRows, fakeLangfuse } from "./test-support.js";

const T0 = Date.parse("2026-12-26T04:00:00Z");
const DEV = { deviceId: "dev-a", userId: "user-a" };
const CALLER = { userKey: "k", serviceId: "default" };
const TEAM_INDEX = "device_capture_turns_waiting_langfuse_team";

const dirs: string[] = [];
const services: { stop(): void }[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lf-teams-"));
  dirs.push(dir);
  return dir;
};

/** The turns whose last span a body holds, in order: a body can hold the turns of a batch. */
const turnsOfBody = (json: string): string[] => {
  const spans = JSON.parse(json).resourceSpans[0].scopeSpans[0].spans as { attributes: { key: string; value: { stringValue: string } }[] }[];
  return spans.flatMap((s) => s.attributes.filter((a) => a.key === "langfuse.trace.metadata.turnId").map((a) => a.value.stringValue));
};

function harness() {
  const file = path.join(tmp(), "metadata.db");
  const store = new DeviceCaptureStore(file);
  store.init();
  const h = {
    file,
    store,
    service: undefined as unknown as DeviceCaptureService,
    clock: { now: T0 + 3_600_000 },
    logs: [] as string[],
    /** The team of a user without a task claim. */
    userTeam: "team-a" as string | null,
    /** The teams that have a connection, and what their Langfuse answers. */
    connected: new Map<string, (turn: string) => SendOutcome | Promise<SendOutcome>>(),
    /** `<team>:<turn>` of every body that a Langfuse took. */
    sent: [] as string[],
    /** `<team>:<turn>` of every body that was tried. */
    tried: [] as string[],
    connect(team: string, answer: (turn: string) => SendOutcome | Promise<SendOutcome> = () => ({ outcome: "sent" })) {
      h.connected.set(team, answer);
    },
    /** One turn of one exchange. `team` is claimed by the task of the mark. */
    async add(stream: string, turn: string, seq: number, team?: string, session = "sess-1") {
      const rows = claudeExchangeRows(seq, "ag1", `question ${turn}`, "answer", T0 + seq * 1000) as CaptureRow[];
      const mark: CaptureTurnMark = { turn_id: turn, session_id: session, tool: "claude", key: { agent: "ag1", pid: null }, end_seq: seq + 2, ended_at: T0 + seq * 1000, injected: null, ...(team ? { task_id: team } : {}) };
      await h.service.ingest(DEV, { batch_id: `${stream}-${turn}`, stream_id: stream, from_seq: seq, to_seq: seq + 2, rows, turns: [mark] }, CALLER);
      await h.service.settle();
    },
    state: (turn: string) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const r = db.prepare("SELECT team_id AS team, langfuse_done AS done, langfuse_tries AS tries FROM device_capture_turns WHERE turn_id = ?").get(turn) as { team: string | null; done: number; tries: number };
        return { team: r.team, done: Number(r.done), tries: Number(r.tries) };
      } finally {
        db.close();
      }
    },
  };
  const senderOf = (team: string): LangfuseSender => ({
    send: async (json) => {
      const turns = turnsOfBody(json);
      h.tried.push(...turns.map((turn) => `${team}:${turn}`));
      const out = await h.connected.get(team)!(turns[0]!);
      if (out.outcome === "sent") h.sent.push(...turns.map((turn) => `${team}:${turn}`));
      return out;
    },
  });
  h.service = new DeviceCaptureService({
    store,
    sink: { upsert: async () => undefined, deleteIds: async () => undefined },
    checkTask: async ({ claim }) => ({ taskId: claim ?? null, teamId: claim ?? null, refused: false }),
    resolveIdentity: async (_userId, taskTeamId) => {
      const teamId = taskTeamId ?? h.userTeam;
      return teamId ? { teamId, identity: { teamId, agentId: "agent-1", taskId: "default" }, reason: null } : { teamId: null, identity: null, reason: "no_team" };
    },
    now: () => h.clock.now,
    log: { info: (m) => h.logs.push(m), warn: (m) => h.logs.push(m) },
    langfuseTeams: async () => [...h.connected.keys()].sort().map((teamId) => ({ teamId, sender: senderOf(teamId) })),
  });
  services.push({ stop: () => (h.service.stop(), store.close()) });
  return h;
}

describe("the export by team", () => {
  it("sends nothing while no team has a connection, and leaves the turns waiting", async () => {
    const h = harness();
    await h.add("s1", "t1", 1);
    await h.service.exportPass();
    expect(h.tried).toEqual([]);
    expect(h.state("t1")).toEqual({ team: "team-a", done: 0, tries: 0 });
  });

  it("sends only the turns of a team with a connection, also when a turn of another team waits first in the stream", async () => {
    const h = harness();
    h.connect("team-a");
    h.connected.delete("team-a");
    await h.add("s1", "b1", 1, "team-b");
    await h.add("s1", "a1", 4, "team-a");
    await h.add("s1", "b2", 7, "team-b");
    await h.add("s1", "a2", 10, "team-a");
    h.connect("team-a");
    await h.service.exportPass();
    expect(h.sent).toEqual(["team-a:a1", "team-a:a2"]);
    expect([h.state("b1").done, h.state("b2").done]).toEqual([0, 0]);
    // A team that connects later gets the turns that wait, in their order.
    h.connect("team-b");
    await h.service.exportPass();
    expect(h.sent).toEqual(["team-a:a1", "team-a:a2", "team-b:b1", "team-b:b2"]);
  });

  it("never sends a turn without a team", async () => {
    const h = harness();
    h.userTeam = null;
    h.connect("team-a");
    await h.add("s1", "none", 1);
    await h.add("s1", "a1", 4, "team-a");
    await h.service.exportPass();
    expect(h.sent).toEqual(["team-a:a1"]);
    expect(h.state("none")).toEqual({ team: null, done: 0, tries: 0 });
  });

  it.each([
    ["does not answer the health ask", { outcome: "down" } as SendOutcome, 0],
    ["answers 503", { outcome: "transient", status: 503 } as SendOutcome, 0],
    ["breaks the connection", { outcome: "broken", error: "TypeError" } as SendOutcome, 1],
  ])("sends the turns of another team while the Langfuse of one %s", async (_name, answer, tries) => {
    const h = harness();
    await h.add("s1", "a1", 1, "team-a");
    await h.add("s1", "c1", 4, "team-c");
    // Sessions of their own, so that no two of these turns share a body.
    await h.add("s1", "a2", 7, "team-a", "sess-2");
    await h.add("s1", "c2", 10, "team-c", "sess-2");
    h.connect("team-a", () => answer);
    h.connect("team-c");
    await h.service.exportPass();
    expect(h.sent).toEqual(["team-c:c1", "team-c:c2"]);
    expect(h.tried.filter((t) => t.startsWith("team-a:"))).toEqual(["team-a:a1"]);
    expect(h.state("a1")).toEqual({ team: "team-a", done: 0, tries });
    // The wait is that team's: the next pass asks it nothing and still serves the other one.
    await h.add("s1", "c3", 13, "team-c", "sess-3");
    await h.service.exportPass();
    expect(h.tried.filter((t) => t.startsWith("team-a:"))).toEqual(["team-a:a1"]);
    expect(h.sent).toEqual(["team-c:c1", "team-c:c2", "team-c:c3"]);
    // After the wait it goes on where it stopped.
    h.connect("team-a");
    h.clock.now += 10 * 60_000;
    await h.service.exportPass();
    await h.service.exportPass();
    expect(h.sent.filter((t) => t.startsWith("team-a:"))).toEqual(["team-a:a1", "team-a:a2"]);
  });

  it("stops before the next turn of a team that is turned off during a pass", async () => {
    const h = harness();
    await h.add("s1", "a1", 1, "team-a");
    await h.add("s1", "a2", 4, "team-a", "sess-2");
    h.connect("team-a", () => (h.connected.delete("team-a"), { outcome: "sent" }));
    await h.service.exportPass();
    expect(h.sent).toEqual(["team-a:a1"]);
    expect(h.state("a2")).toMatchObject({ done: 0, tries: 0 });
  });

  it("gives each team the limit of a pass for itself", async () => {
    const h = harness();
    // Each in a session of its own: one batch for each turn.
    for (let i = 0; i < 52; i++) await h.add("s-a", `a${i}`, 1 + 3 * i, "team-a", `sess-${i}`);
    await h.add("s-c", "c1", 1, "team-c");
    h.connect("team-a");
    h.connect("team-c");
    await h.service.exportPass();
    expect(h.sent.filter((t) => t.startsWith("team-a:"))).toHaveLength(50);
    expect(h.sent).toContain("team-c:c1");
  });
});

describe("the read of the waiting turns of one team", () => {
  /** The plan of each statement that `headTurns` of the export runs. */
  function plans(store: DeviceCaptureStore, o: Parameters<DeviceCaptureStore["headTurns"]>[2]): string[] {
    const db = store.connection();
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => (seen.push(sql), prepare(sql));
    try {
      store.headTurns("langfuse", 10, o as { teamId: string });
    } finally {
      db.prepare = prepare;
    }
    return (prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...Array(seen[0]!.match(/\?/g)!.length).fill("x")) as { detail: string }[]).map((r) => r.detail);
  }

  it.each([
    ["new turns", { teamId: "team-a", now: T0, tried: false }],
    ["turns with a try", { teamId: "team-a", now: T0, tried: true }],
  ])("uses the index of the team for the %s and for the turns that hold them back", (_name, o) => {
    const h = harness();
    const used = plans(h.store, o).filter((d) => d.includes("device_capture_turns") || /^(SEARCH|SCAN)/.test(d));
    expect(used.length).toBe(2);
    for (const d of used) expect(d).toContain(TEAM_INDEX);
  });

  it("answers and throws nothing on an attached file that lacks the index", async () => {
    const h = harness();
    await h.add("s1", "a1", 1, "team-a");
    await h.add("s1", "a2", 4, "team-a");
    const db = new DatabaseSync(h.file);
    db.exec(`DROP INDEX ${TEAM_INDEX}`);
    db.close();
    const store = new DeviceCaptureStore(h.file, { sessionsFile: true });
    store.init();
    try {
      expect(store.headTurns("langfuse", 10, { teamId: "team-a", now: h.clock.now }).map((t) => t.turnId)).toEqual(["a1"]);
      expect(store.headTurns("langfuse", 10, { teamId: "team-a", now: h.clock.now, tried: true })).toEqual([]);
      expect(store.headTurns("langfuse", 10, { teamId: "team-b", now: h.clock.now })).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("the sender of a team", () => {
  it("follows no redirect, neither for the health ask nor for the turn", async () => {
    let healthy = false;
    const server = await fakeLangfuse((req, res) => {
      if (req.path === "/elsewhere") return void res.writeHead(200).end();
      if (req.path === "/api/public/health" && healthy) return void res.writeHead(200).end();
      res.writeHead(307, { location: "/elsewhere" }).end();
    });
    const sender = createLangfuseSender({ enabled: true, host: server.url, publicKey: "pk", secretKey: "sk" })!;
    expect(await sender.send("{}")).toEqual({ outcome: "down", status: 307 });
    healthy = true;
    expect(await sender.send("{}")).toEqual({ outcome: "transient", status: 307 });
    expect(server.requests.map((r) => r.path)).not.toContain("/elsewhere");
    await server.close();
  });
});
