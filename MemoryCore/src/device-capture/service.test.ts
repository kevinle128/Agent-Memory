import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark, type L0Sink } from "./service.js";
import { DeviceCaptureStore, captureDbPath, type TurnRecord } from "./store.js";
import { YIELD_BYTES } from "./row-pieces.js";
import type { LangfuseSender } from "./langfuse-export.js";
import { RECALL, claudeSse, httpRequest, httpResponse, sse, wsFramesShared, oneTeam } from "./test-support.js";
import { resolveCaptureBodyLimits } from "../utils/env-config.js";
import { buildProjectIdentity } from "./project-identity.js";
import { READ_ALL } from "./read-access.js";
import { DatabaseSync } from "node:sqlite";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-09T04:00:00Z");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(over: { identity?: (userId: string) => Promise<{ teamId: string; agentId: string; taskId: string } | null>; langfuse?: LangfuseSender } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-"));
  dirs.push(dir);
  const file = path.join(dir, "metadata.db");
  const store = new DeviceCaptureStore(file);
  store.init();
  const l0 = new Map<string, Record<string, unknown>>();
  let upserts = 0;
  const sink: L0Sink = {
    upsert: async (records) => {
      for (const r of records) (l0.set(r.id, { ...r }), upserts++);
    },
    deleteIds: async (ids) => {
      for (const id of ids) l0.delete(id);
    },
  };
  const clock = { now: T0 };
  const notified: unknown[] = [];
  const logs: string[] = [];
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async (userId) => {
      const i = await (over.identity ?? (async () => ({ teamId: "team-1", agentId: "agent-1", taskId: "default" })))(userId);
      return i ? { teamId: i.teamId, identity: i, reason: null } : { teamId: null, identity: null, reason: "no_team" };
    },
    afterL0: async (n) => void notified.push(n),
    ...(over.langfuse ? { langfuseTeams: oneTeam(over.langfuse) } : {}),
    now: () => clock.now,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  // The L0 and Langfuse work runs after the reply; most tests read it right after an upload, so their ingest waits for it.
  const replyOnly = service.ingest.bind(service);
  service.ingest = async (...args) => {
    const out = await replyOnly(...args);
    await service.settle();
    return out;
  };
  return { service, store, file, dir, l0, clock, notified, logs, sink, replyOnly, upserts: () => upserts };
}

const A = { deviceId: "dev-a", userId: "user-a" };
const B = { deviceId: "dev-b", userId: "user-b" };

let ex = 0;
/** The rows of one Claude exchange as the recorder writes them. */
function claudeExchange(seq: number, agent: string, question: string, answer: string, t = T0): CaptureRow[] {
  const id = `e${++ex}`;
  const req = httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 100, stream: true, messages: [{ role: "user", content: [{ type: "text", text: question }] }] });
  const res = httpResponse(200, claudeSse(answer), { chunk: true });
  return [
    { seq, t, kind: "open", ex: id, tool: "claude", agent },
    { seq: seq + 1, t, kind: "req", ex: id, tool: "claude", host: "api.anthropic.com", agent, pid: null, raw: req.toString("base64") },
    { seq: seq + 2, t: t + 5, kind: "res", ex: id, tool: "claude", agent, pid: null, status: 200, raw: res.toString("base64") },
  ];
}

const mark = (turn: string, agent: string, endSeq: number, over: Partial<CaptureTurnMark> = {}): CaptureTurnMark => ({
  turn_id: turn, session_id: `sess-${agent}`, tool: "claude", key: { agent, pid: null }, end_seq: endSeq, ended_at: T0 + 1000, injected: null, ...over,
});

const batch = (id: string, from: number, to: number, rows: CaptureRow[], turns: CaptureTurnMark[] = [], stream = "s1"): CaptureBatch => ({ batch_id: id, stream_id: stream, from_seq: from, to_seq: to, rows, turns });

/** The history as JSON with the wire bytes shown as text, to look for words in. */
const text = (v: unknown) => JSON.stringify(v, (k, val) => (k === "raw" && typeof val === "string" ? Buffer.from(val, "base64").toString("latin1") : val));

const l0Texts = (l0: Map<string, Record<string, unknown>>) => [...l0.values()].map((r) => `${r.role}:${r.messageText}`).sort();

describe("one Codex socket over several turns", () => {
  const userItem = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const create = (...items: unknown[]) => JSON.stringify({ type: "response.create", model: "gpt", input: items });
  const answer = (text: string) => [
    { type: "response.created", response: { id: "r" } },
    { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
    { type: "response.completed", response: { id: "r" } },
  ];
  const frameRow = (seq: number, dir: "c2s" | "s2c", raw: Buffer): CaptureRow => ({ seq, t: T0 + seq, kind: "ws-frame", ex: "sock", tool: "codex", agent: "ag1", pid: null, dir, raw: raw.toString("base64") });

  it("the second turn is read with the deflate context of the first, and holds only its own question and answer", async () => {
    const h = setup();
    const first = "what is the plan for the quarterly report of the northern region?";
    const c2s = await wsFramesShared([create(userItem(first)), create(userItem(first), userItem("and the southern region?"))], { masked: true });
    const s2c = await wsFramesShared([...answer("The northern region quarterly report plan is a long document."), ...answer("The southern region quarterly report plan is like the northern region plan.")].map((e) => JSON.stringify(e)), { masked: false });
    const rows: CaptureRow[] = [
      { seq: 1, t: T0, kind: "open", ex: "sock", tool: "codex", agent: "ag1" },
      { seq: 2, t: T0, kind: "ws-open", ex: "sock", tool: "codex", agent: "ag1", pid: null, req: "", res: Buffer.from("HTTP/1.1 101 x\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n").toString("base64") },
      frameRow(3, "c2s", c2s[0]!), ...s2c.slice(0, 3).map((f, i) => frameRow(4 + i, "s2c", f)),
      frameRow(7, "c2s", c2s[1]!), ...s2c.slice(3).map((f, i) => frameRow(8 + i, "s2c", f)),
    ];
    const codexMark = (turn: string, end: number) => mark(turn, "ag1", end, { tool: "codex" });
    // Turn 1 arrives and finishes alone; turn 2 comes in a later batch, so its rows hold neither the upgrade nor the first frames.
    await h.service.ingest(A, batch("b1", 1, 6, rows.slice(0, 6), [codexMark("t1", 6)]));
    await h.service.ingest(A, batch("b2", 7, 10, rows.slice(6), [codexMark("t2", 10)]));
    expect(l0Texts(h.l0)).toEqual([
      `assistant:The northern region quarterly report plan is a long document.`,
      `assistant:The southern region quarterly report plan is like the northern region plan.`,
      `user:${first}`,
      `user:and the southern region?`,
    ].sort());
    // Nothing of turn 1 is written a second time under turn 2.
    expect(h.l0.size).toBe(4);
  });
});

describe("project of a captured turn", () => {
  const REMOTE = "https://user:secret@gitlab.example.com/Team/Demo-Repo.git";
  const ids = (h: ReturnType<typeof setup>) => [...h.l0.values()].map((r) => ({ key: r.projectKey, hash: r.projectHash, name: r.projectName }));

  it("every L0 row of a turn with a git remote has the project key, hash and name the proxy recall filters on", async () => {
    const h = setup();
    const rows = claudeExchange(1, "ag1", "what is a pelican?", "A big bird.");
    await h.service.ingest(A, batch("b1", 1, 3, rows, [mark("t1", "ag1", 3, { git_remote: REMOTE, git_toplevel: "/work/demo" })]));
    const want = buildProjectIdentity({ gitRemote: REMOTE, gitToplevel: "/work/demo", deviceId: A.deviceId });
    expect(want.projectHash).toMatch(/^[0-9a-f]{16}$/);
    expect(ids(h)).toEqual([
      { key: "git:gitlab.example.com/team/demo-repo", hash: want.projectHash, name: "team/demo-repo" },
      { key: "git:gitlab.example.com/team/demo-repo", hash: want.projectHash, name: "team/demo-repo" },
    ]);
  });

  it("a turn with only a toplevel gets the local key of its device; two devices get two projects", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q one", "a one"), [mark("t1", "ag1", 3, { git_toplevel: "/work/demo" })]));
    const a = ids(h)[0]!;
    expect(a).toEqual({ key: "local:dev-a:/work/demo", hash: buildProjectIdentity({ gitToplevel: "/work/demo", deviceId: "dev-a" }).projectHash, name: "demo" });
    const h2 = setup();
    await h2.service.ingest(B, batch("b2", 1, 3, claudeExchange(1, "ag1", "q one", "a one"), [mark("t1", "ag1", 3, { git_toplevel: "/work/demo" })]));
    expect(ids(h2)[0]!.hash).not.toBe(a.hash);
  });

  it("a turn without git identity, or from an old plugin, gets no project fields at all", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q one", "a one"), [mark("t1", "ag1", 3)]));
    for (const r of h.l0.values()) {
      expect(r).not.toHaveProperty("projectKey");
      expect(r).not.toHaveProperty("projectHash");
      expect(r).not.toHaveProperty("projectName");
    }
    expect(h.l0.size).toBe(2);
  });

  it("the history file does not hold the raw remote, and a mark with a bad identity value is refused", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q one", "a one"), [mark("t1", "ag1", 3, { git_remote: REMOTE })]));
    const bytes = readFileSync(h.file).toString("latin1");
    // Only the derived project (lower case, no credentials) is kept, never the remote as the device sent it.
    expect(bytes).not.toContain("user:secret");
    expect(bytes).not.toContain("Demo-Repo");
    await expect(h.service.ingest(A, batch("b2", 4, 6, claudeExchange(4, "ag1", "q two", "a two"), [mark("t2", "ag1", 6, { git_remote: 5 as unknown as string })]))).rejects.toMatchObject({ code: "bad_request" });
    await expect(h.service.ingest(A, batch("b3", 4, 6, claudeExchange(4, "ag1", "q two", "a two"), [mark("t2", "ag1", 6, { git_toplevel: "x".repeat(5000) })]))).rejects.toMatchObject({ code: "bad_request" });
  });

  it("the rows of earlier sockets are found through the exchange index, not by reading the whole stream", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dc-"));
    dirs.push(dir);
    const file = path.join(dir, "metadata.history.db");
    const store = new DeviceCaptureStore(file);
    store.init();
    store.close();
    const check = new DatabaseSync(file);
    const plan = check
      .prepare("EXPLAIN QUERY PLAN SELECT body FROM device_capture_rows INDEXED BY device_capture_rows_ex WHERE device_id = ? AND stream_id = ? AND seq <= ? AND ex IN (?) AND agent_key = ? ORDER BY seq")
      .all("d", "s", 10, "x", "a") as { detail: string }[];
    check.close();
    expect(plan.map((p) => p.detail).join("\n")).toContain("USING INDEX device_capture_rows_ex (device_id=? AND stream_id=? AND ex=? AND seq<?)");
  });
});

describe("capture ingest", () => {
  it("a completed turn becomes L0 rows in the existing shape, with the owner's team, agent and session", async () => {
    const h = setup();
    const rows = claudeExchange(1, "ag1", "what is a pelican?", "A big bird.");
    const out = await h.service.ingest(A, batch("b1", 1, 3, rows, [mark("t1", "ag1", 3)]));
    expect(out).toMatchObject({ duplicate: false, stored: 3, turnsCompleted: 1 });
    expect(l0Texts(h.l0)).toEqual(["assistant:A big bird.", "user:what is a pelican?"]);
    const record = [...h.l0.values()][0]!;
    expect(record).toMatchObject({ sessionKey: "sess-ag1", sessionId: "sess-ag1", teamId: "team-1", agentId: "agent-1", taskId: "default", userId: "user-a" });
    expect(h.notified).toEqual([{ sessionId: "sess-ag1", teamId: "team-1", agentId: "agent-1", userId: "user-a", rounds: 1, key: "capture:dev-a:s1:t1:1" }]);
  });

  it("stores a captured row as gzip of its JSON", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "my plain question", "a plain answer"), [mark("t1", "ag1", 3)]));
    const db = new DatabaseSync(h.file);
    const bodies = (db.prepare("SELECT body FROM device_capture_rows ORDER BY seq").all() as { body: Uint8Array }[]).map((r) => gunzipSync(r.body).toString("utf8"));
    const cols = (db.prepare("PRAGMA table_info(device_capture_rows)").all() as { name: string }[]).map((c) => c.name);
    db.close();
    expect(cols).not.toContain("sealed");
    expect(cols).not.toContain("key_id");
    expect(JSON.parse(bodies[1]!)).toMatchObject({ seq: 2, kind: "req" });
    expect(Buffer.from(JSON.parse(bodies[1]!).raw, "base64").toString("latin1")).toContain("my plain question");
  });

  it("stores the injected recall and the project of a turn as plain text", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3, { injected: RECALL, git_remote: "https://gitlab.example.com/Team/Demo.git" })]));
    const db = new DatabaseSync(h.file);
    const turn = db.prepare("SELECT injected, project FROM device_capture_turns").get() as { injected: string; project: string };
    db.close();
    expect(turn.injected).toBe(RECALL);
    expect(JSON.parse(turn.project)).toMatchObject({ key: "git:gitlab.example.com/team/demo" });
  });

  it("a large row is compressed without blocking other requests", async () => {
    const h = setup();
    const big: CaptureRow = { seq: 1, t: T0, kind: "req", ex: "big", tool: "claude", agent: "ag1", pid: null, raw: Buffer.alloc(48 * 1024 * 1024, "abcdefgh").toString("base64") };
    let ticks = 0;
    const timer = setInterval(() => void ticks++, 10);
    await h.service.ingest(A, batch("b1", 1, 1, [big]));
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
    const back = await h.store.rowsOfTurn({ deviceId: "dev-a", streamId: "s1", agentKey: "ag1", pid: null, endSeq: 1 } as never, 0);
    expect(back[0]!.raw).toHaveLength(big.raw!.length);
  }, 60_000);

  it("a repeated batch id is acked again and makes no new rows, turns or L0 writes", async () => {
    const h = setup();
    const b = batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]);
    await h.service.ingest(A, b);
    const writes = h.upserts();
    const again = await h.service.ingest(A, b);
    expect(again).toMatchObject({ duplicate: true, stored: 0, turnsCompleted: 0 });
    expect(h.upserts()).toBe(writes);
    expect(h.store.countRows("dev-a")).toBe(3);
  });

  it("a lost ack: the same rows come again in a batch with another id and nothing is duplicated", async () => {
    const h = setup();
    const rows = claudeExchange(1, "ag1", "q", "a");
    await h.service.ingest(A, batch("b1", 1, 3, rows));
    // The tool of the plugin sent a mark meanwhile, so its second try has another id and a wider range.
    const second = await h.service.ingest(A, batch("b1-with-mark", 1, 3, rows, [mark("t1", "ag1", 3)]));
    expect(second).toMatchObject({ duplicate: false, stored: 0, turnsCompleted: 1 });
    expect(h.store.countRows("dev-a")).toBe(3);
    expect(l0Texts(h.l0)).toHaveLength(2);
  });

  it("one turn across two batches: L0 appears when the batch with the end arrives", async () => {
    const h = setup();
    const rows = claudeExchange(1, "ag1", "split question", "split answer");
    const first = await h.service.ingest(A, batch("b1", 1, 2, rows.slice(0, 2)));
    expect(first.turnsCompleted).toBe(0);
    expect(h.l0.size).toBe(0);
    const second = await h.service.ingest(A, batch("b2", 3, 3, rows.slice(2), [mark("t1", "ag1", 3)]));
    expect(second.turnsCompleted).toBe(1);
    expect(l0Texts(h.l0)).toEqual(["assistant:split answer", "user:split question"]);
  });

  it("a turn end that comes later than its rows (after a reconnect) completes the turn then", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a")));
    expect(h.l0.size).toBe(0);
    await h.service.ingest(A, batch("b2:marks", 4, 3, [], [mark("t1", "ag1", 3)]));
    expect(h.l0.size).toBe(2);
  });

  it("a mark that arrives before all of its rows waits for them", async () => {
    const h = setup();
    const rows = claudeExchange(1, "ag1", "q", "a");
    const early = await h.service.ingest(A, batch("b1", 1, 2, rows.slice(0, 2), [mark("t1", "ag1", 3)]));
    expect(early.turnsCompleted).toBe(0);
    const late = await h.service.ingest(A, batch("b2", 3, 3, rows.slice(2)));
    expect(late.turnsCompleted).toBe(1);
    expect(h.l0.size).toBe(2);
  });

  it("two overlapping turns of two agents: each turn takes only its own rows", async () => {
    const h = setup();
    const r1 = claudeExchange(1, "ag1", "question one", "answer one");
    const r2 = claudeExchange(4, "ag2", "question two", "answer two");
    // Interleaved in the queue: 1,4,2,5,3,6
    const rows = [r1[0]!, r2[0]!, r1[1]!, r2[1]!, r1[2]!, r2[2]!].map((r, i) => ({ ...r, seq: i + 1 }));
    await h.service.ingest(A, batch("b1", 1, 6, rows, [mark("t1", "ag1", 6), mark("t2", "ag2", 6)]));
    const bySession = (s: string) => [...h.l0.values()].filter((r) => r.sessionId === s).map((r) => `${r.role}:${r.messageText}`).sort();
    expect(bySession("sess-ag1")).toEqual(["assistant:answer one", "user:question one"]);
    expect(bySession("sess-ag2")).toEqual(["assistant:answer two", "user:question two"]);
  });

  it("the next turn of the same agent starts after the end of the previous one", async () => {
    const h = setup();
    const t1 = claudeExchange(1, "ag1", "first", "one");
    const t2 = claudeExchange(4, "ag1", "second", "two");
    await h.service.ingest(A, batch("b1", 1, 6, [...t1, ...t2], [mark("t1", "ag1", 3), mark("t2", "ag1", 6, { ended_at: T0 + 2000 })]));
    expect(l0Texts(h.l0)).toEqual(["assistant:one", "assistant:two", "user:first", "user:second"]);
  });

  it("removes the injected recall exactly, and keeps recall-like text that the user typed", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", `ask this\n${RECALL}`, "ok"), [mark("t1", "ag1", 3, { injected: RECALL })]));
    expect(l0Texts(h.l0)).toContain("user:ask this");
    const h2 = setup();
    const typed = "<tdai_recalled_l1_memories>\n- typed by me\n</tdai_recalled_l1_memories>";
    await h2.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", `ask this\n${typed}`, "ok"), [mark("t1", "ag1", 3, { injected: RECALL })]));
    expect([...h2.l0.values()].find((r) => r.role === "user")!.messageText).toContain("typed by me");
  });

  it("a later ingest of the same turn rewrites the same L0 ids, never new ones", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]));
    const ids = [...h.l0.keys()].sort();
    await h.service.ingest(A, batch("b2", 1, 3, [], [mark("t1", "ag1", 3)]));
    await h.service.retryPending();
    expect([...h.l0.keys()].sort()).toEqual(ids);
  });

  it("a gap in the numbers is refused, and the answer tells where the stream stands", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a")));
    await expect(h.service.ingest(A, batch("b2", 10, 12, claudeExchange(10, "ag1", "q", "a")))).rejects.toMatchObject({ code: "gap", through: 3 });
  });

  it("a user whose default agent is unknown keeps the history and gets the L0 later", async () => {
    let known = false;
    const h = setup({ identity: async () => (known ? { teamId: "t", agentId: "a", taskId: "default" } : null) });
    const out = await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]));
    expect(out.turnsCompleted).toBe(1);
    expect(h.l0.size).toBe(0);
    known = true;
    expect(await h.service.retryPending()).toBe(1);
    expect(h.l0.size).toBe(2);
  });

  it("overlapping writers finish each turn once and never re-pick a turn an upload is working on", async () => {
    let known = false;
    const h = setup({ identity: async () => (known ? (await new Promise((r) => setTimeout(r, 5)), { teamId: "t", agentId: "a", taskId: "default" }) : null) });
    const rows = [...claudeExchange(1, "ag1", "q1", "a1"), ...claudeExchange(4, "ag1", "q2", "a2")];
    await h.service.ingest(A, batch("b1", 1, 6, rows, [mark("t1", "ag1", 3), mark("t2", "ag1", 6)]));
    known = true;
    // Two retry passes that both read the same pending turns: each turn is written and announced once.
    const done = await Promise.all([h.service.retryPending(), h.service.retryPending()]);
    expect(done[0] + done[1]).toBe(2);
    expect(h.notified).toHaveLength(2);
    // An upload that completes two turns marks both before its first await: a concurrent upload finds none ready.
    const h2 = setup({ identity: async () => (await new Promise((r) => setTimeout(r, 5)), { teamId: "t", agentId: "a", taskId: "default" }) });
    await h2.service.ingest(A, batch("b0", 1, 6, rows));
    const first = h2.service.ingest(A, batch("b1", 7, 6, [], [mark("t1", "ag1", 3), mark("t2", "ag1", 6)]));
    const second = h2.service.ingest(A, batch("b2", 7, 6, [], [mark("t2", "ag1", 6)]));
    const [o1, o2] = await Promise.all([first, second]);
    expect(o1.turnsCompleted + o2.turnsCompleted).toBe(2);
    expect(h2.notified).toHaveLength(2);
    const t2 = h2.store.turnsOf(A.userId, 10, 0, { turnId: "t2" })[0]!;
    expect(await h2.store.rowsOfTurn(t2, t2.startSeq)).toHaveLength(3);
  });
});

describe("what is kept", () => {
  it("the answer to an internal prompt of the tool is not stored (assistant text alone is for tool-loop steps)", async () => {
    const h = setup();
    const id = "ev1";
    const req = httpRequest("/v1/messages", { model: "m", max_tokens: 100, messages: [{ role: "user", content: "[SUGGESTION MODE: predict]" }] });
    const rows: CaptureRow[] = [
      { seq: 1, t: T0, kind: "req", ex: id, tool: "claude", agent: "ag1", pid: null, raw: req.toString("base64") },
      { seq: 2, t: T0, kind: "res", ex: id, tool: "claude", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, claudeSse("run the tests")).toString("base64") },
    ];
    await h.service.ingest(A, batch("b1", 1, 2, rows, [mark("t1", "ag1", 2)]));
    expect(h.l0.size).toBe(0);
  });

  it("a failed L0 write is tried again at the next upload, not a day later", async () => {
    const h = setup();
    let fail = true;
    const real = h.sink.upsert;
    h.sink.upsert = async (r) => {
      if (fail) throw new Error("store down");
      return real(r);
    };
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]));
    expect(h.l0.size).toBe(0);
    fail = false;
    await h.service.ingest(A, batch("b2:marks", 4, 3, [], []));
    expect(h.l0.size).toBe(2);
  });
});

describe("answers are bounded", () => {
  it("history and export stop at the byte limit and give the offset to go on from; following it gives every turn once", async () => {
    const h = setup();
    for (let i = 0; i < 5; i++) await h.service.ingest(A, batch(`b${i}`, i * 3 + 1, i * 3 + 3, claudeExchange(i * 3 + 1, `ag${i}`, `question ${i}`, "x".repeat(2000), T0 + i), [mark(`t${i}`, `ag${i}`, i * 3 + 3, { ended_at: T0 + 1000 + i, session_id: `s${i}` })]));
    const small = { maxBytes: 5_000 };
    const first = await h.service.history("user-a", READ_ALL, { limit: 200, offset: 0, ...small });
    expect(first.turns.length).toBeGreaterThan(0);
    expect(first.turns.length).toBeLessThan(5);
    expect(first.next_offset).toBe(first.turns.length);
    const seen = new Set(first.turns.map((t) => t.turn_id));
    let offset = first.next_offset;
    while (offset !== null) {
      const page = await h.service.history("user-a", READ_ALL, { limit: 200, offset, ...small });
      for (const t of page.turns) seen.add(t.turn_id);
      offset = page.next_offset;
    }
    expect(seen.size).toBe(5);
    const e1 = await h.service.exportAll("user-a", READ_ALL, { offset: 0, ...small });
    expect(e1.lines.length).toBeGreaterThan(0);
    expect(e1.next_offset).not.toBeNull();
    // A turn bigger than the limit still goes alone, so the walk always moves on.
    const tiny = await h.service.exportAll("user-a", READ_ALL, { offset: 0, maxBytes: 1 });
    expect(tiny.lines).toHaveLength(1);
  });
});

describe("where the history lives", () => {
  it("in a file of its own beside the metadata file, so a large write never holds the file that the login path uses", () => {
    expect(captureDbPath("/data/metadata/default.db")).toBe("/data/metadata/default.history.db");
    expect(captureDbPath("/data/metadata/default.sqlite")).not.toBe("/data/metadata/default.sqlite");
  });
});

describe("who can read", () => {
  it("history and export are the owner's", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "a-question", "a-answer"), [mark("t1", "ag1", 3)]));
    await h.service.ingest(B, batch("b1", 1, 3, claudeExchange(1, "ag9", "b-question", "b-answer"), [mark("t9", "ag9", 3, { session_id: "sess-b" })]));
    const mine = await h.service.history("user-a", READ_ALL, { limit: 10, offset: 0 });
    expect(text(mine)).toContain("a-question");
    expect(text(mine)).not.toContain("b-question");
    const exported = (await h.service.exportAll("user-a", READ_ALL, { offset: 0 })).lines;
    expect(text(exported.map((l) => JSON.parse(l)))).toContain("a-question");
    expect(text(exported.map((l) => JSON.parse(l)))).not.toContain("b-question");
    // A user key of someone else gets nothing of this one.
    expect(text(await h.service.history("user-c", READ_ALL, { limit: 10, offset: 0 }))).not.toContain("question");
  });

  it("the history of one owner never holds another owner's turns", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "secret-q", "secret-a"), [mark("t1", "ag1", 3)]));
    // Asking for the other owner's turn by id or by session gives nothing.
    expect(text(await h.service.history("user-evil", READ_ALL, { limit: 10, offset: 0, turnId: "t1" }))).not.toContain("secret-q");
    expect(text(await h.service.history("user-evil", READ_ALL, { limit: 10, offset: 0, sessionId: "sess-ag1" }))).not.toContain("secret-q");
    expect((await h.service.history("user-evil", READ_ALL, { limit: 10, offset: 0 })).turns).toEqual([]);
  });
});

describe("history is not deleted by age", () => {
  const claudeReq = (seq: number, id: string, question: string): CaptureRow => ({ seq, t: T0 + seq, kind: "req", ex: id, tool: "claude", agent: "ag1", pid: null, raw: httpRequest("/v1/messages", { model: "m", max_tokens: 100, messages: [{ role: "user", content: question }] }).toString("base64") });
  const claudeRes = (seq: number, id: string, answer: string): CaptureRow => ({ seq, t: T0 + seq, kind: "res", ex: id, tool: "claude", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, claudeSse(answer), { chunk: true }).toString("base64") });
  async function fill(h: ReturnType<typeof setup>) {
    // Four turns: two from long ago, two recent.
    const old = T0 - 400 * DAY;
    const recent = T0 - 10 * DAY;
    let seq = 1;
    for (const [i, when] of [old, old + DAY, recent, recent + DAY].entries()) {
      const rows = claudeExchange(seq, `ag${i}`, `question ${i}`, `answer ${i}`, when);
      await h.service.ingest(A, batch(`b${i}`, seq, seq + 2, rows, [mark(`t${i}`, `ag${i}`, seq + 2, { ended_at: when + 1000, session_id: `sess-${i}` })]));
      seq += 3;
    }
  }

  it("keeps every turn, row, item and L0 row however old, and every run is the same", async () => {
    const h = setup();
    await fill(h);
    const before = h.store.counts();
    expect(h.l0.size).toBe(8);
    expect(await h.service.runRetention()).toMatchObject({ ok: true });
    expect(await h.service.runRetention()).toMatchObject({ ok: true });
    expect(h.store.counts()).toEqual(before);
    expect(h.store.counts()).toMatchObject({ rows: 12, turns: 4, turnL0: 8 });
    expect(h.l0.size).toBe(8);
    expect(h.store.oldestTurnAt("user-a")).toBe(T0 - 400 * DAY + 1000);
  });

  it("keeps a background row, an old late reply and a pid-keyed old row", async () => {
    const h = setup();
    const old = T0 - 130 * DAY;
    const rows = [{ ...claudeReq(1, "x1", "old question"), t: old }, claudeReq(2, "x2", "new question"), claudeRes(3, "x2", "new answer"), claudeRes(4, "x1", "old answer"), { ...claudeReq(5, "bg", "background call"), agent: "ag9", t: old }];
    await h.service.ingest(A, batch("b1", 1, 5, rows, [mark("t1", "ag1", 1), mark("t2", "ag1", 4)]));
    await h.service.runRetention();
    expect(h.store.countRows("dev-a")).toBe(5);
    const exported = (await h.service.exportAll("user-a", READ_ALL, { offset: 0 })).lines.map((l) => JSON.parse(l) as { turn_id: string; rows: { seq: number }[] });
    expect(Object.fromEntries(exported.map((t) => [t.turn_id, t.rows.map((r) => r.seq)]))).toEqual({ t1: [1, 4], t2: [2, 3] });
  });

  it("batch ids are kept too", async () => {
    const h = setup();
    const old = T0 - 400 * DAY;
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a", old), [mark("t1", "ag1", 3, { ended_at: old + 1000 })]));
    await h.service.runRetention();
    expect(h.store.counts().batches).toBe(1);
    expect(h.store.batchSeen("dev-a", "b1")).toBe(true);
  });
});

describe("stream rule", () => {
  it("a stream that Core does not know starts at the first batch's from_seq", async () => {
    const h = setup();
    const out = await h.service.ingest(A, batch("b1", 5001, 5003, claudeExchange(5001, "ag1", "q", "a"), [mark("t1", "ag1", 5003)]));
    expect(out).toMatchObject({ through: 5003, turnsCompleted: 1 });
    expect(h.l0.size).toBe(2);
  });

  it("a fresh cursor over a pruned queue does not loop", async () => {
    const h = setup();
    // The device starts a new stream at 1 but its queue holds only 501-503.
    const out = await h.service.ingest(A, batch("b1", 1, 503, claudeExchange(501, "ag1", "q", "a")));
    expect(out.through).toBe(503);
    expect(h.logs.some((l) => l.includes("hole device=dev-a stream=s1 range=1-503 missing=500"))).toBe(true);
    const next = await h.service.ingest(A, batch("b2", 504, 506, claudeExchange(504, "ag1", "q2", "a2"), [mark("t2", "ag1", 506)]));
    expect(next.through).toBe(506);
  });

  it("a hole inside a known stream's batch does not loop", async () => {
    const h = setup();
    const rows = [...claudeExchange(1, "ag1", "q", "a"), ...claudeExchange(21, "ag1", "q2", "a2")];
    const out = await h.service.ingest(A, batch("b1", 1, 23, rows));
    expect(out.through).toBe(23);
    const more = await h.service.ingest(A, batch("b2", 4, 30, claudeExchange(24, "ag1", "q3", "a3")));
    expect(more.through).toBe(30);
  });

  it("a known stream still answers a gap", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a")));
    await expect(h.service.ingest(A, batch("b2", 5, 7, claudeExchange(5, "ag1", "q", "a")))).rejects.toMatchObject({ code: "gap", through: 3 });
  });

  it("refused and gap replies are logged with device, stream and reason", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a")));
    await h.service.ingest(A, batch("b2", 5, 7, claudeExchange(5, "ag1", "q", "a"))).catch(() => undefined);
    await h.service.ingest(A, { ...batch("b3", 4, 6, []), turns: "x" as never }).catch(() => undefined);
    expect(h.logs).toContain("device-capture: gap device=dev-a stream=s1 batch=b2 through=3");
    expect(h.logs).toContain("device-capture: refused device=dev-a stream=s1 batch=b3 reason=turns");
    expect(h.logs.some((l) => /^device-capture: stored batch device=dev-a stream=s1 via=socket range=1-3 rows=3 marks=0 through=3 completed=0 ms=\d+$/.test(l))).toBe(true);
  });

  it("a lost state file and another turn of a captured session keep both turns", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "first", "one"), [mark("s:1", "ag1", 3, { session_id: "sess" })], "stream-a"));
    await h.service.ingest(A, batch("b2", 1, 3, claudeExchange(1, "ag1", "second", "two"), [mark("s:1", "ag1", 3, { session_id: "sess" })], "stream-b"));
    expect(l0Texts(h.l0)).toEqual(["assistant:one", "assistant:two", "user:first", "user:second"]);
    expect(h.store.counts().turns).toBe(2);
    expect(new Set([...h.l0.keys()]).size).toBe(4);
  });

  it("the same batch sent twice at once is stored once and both calls are acked", async () => {
    const h = setup();
    const b = batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]);
    const [one, two] = await Promise.all([h.service.ingest(A, b), h.service.ingest(A, b)]);
    expect([one.duplicate, two.duplicate].sort()).toEqual([false, true]);
    expect(h.store.counts()).toMatchObject({ rows: 3, turns: 1, batches: 1 });
  });

  it("a turn is complete when its batch is stored, also when the reply is lost", async () => {
    const h = setup();
    const b = batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]);
    await h.service.ingest(A, b);
    expect(h.store.turnsOf("user-a", 10, 0)).toHaveLength(1);
    const writes = h.upserts();
    expect(await h.service.ingest(A, b)).toMatchObject({ duplicate: true, turnsCompleted: 0 });
    expect(h.upserts()).toBe(writes);
  });
});

describe("turns that were not recorded", () => {
  it("a mark with end_seq 0 is stored as not recorded", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 0, [], [mark("t0", "ag1", 0)]));
    const [turn] = h.store.turnsOf("user-a", 10, 0);
    expect(turn).toMatchObject({ turnId: "t0", complete: true, recorded: false, l0Done: true });
    expect(h.l0.size).toBe(0);
  });

  it("a mark whose range holds only other agents' rows is stored as not recorded", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag2", "q", "a"), [mark("t1", "ag1", 3)]));
    expect(h.store.turnsOf("user-a", 10, 0)[0]).toMatchObject({ recorded: false });
  });

  it("a turn with rows is stored as recorded", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]));
    expect(h.store.turnsOf("user-a", 10, 0)[0]).toMatchObject({ recorded: true });
  });

  it("history returns a not recorded turn without rows", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag2", "q", "a"), [mark("t1", "ag1", 3)]));
    const out = await h.service.history("user-a", READ_ALL, { limit: 10, offset: 0 });
    expect(out.turns).toEqual([expect.objectContaining({ turn_id: "t1", stream_id: "s1", recorded: false, items: [] })]);
  });
});

describe("a codex socket of decoded messages", () => {
  const create = (text: string) => JSON.stringify({ type: "response.create", model: "gpt", input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] });
  const events = (text: string) => [
    { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
    { type: "response.completed", response: { id: "r" } },
  ];
  const msg = (seq: number, dir: "c2s" | "s2c", text: string): CaptureRow => ({ seq, t: T0 + seq, kind: "ws-msg", ex: "sock", tool: "codex", agent: "ag1", pid: null, dir, op: 1, raw: Buffer.from(text).toString("base64") });
  const rows = (): CaptureRow[] => [
    { seq: 1, t: T0, kind: "ws-open", ex: "sock", tool: "codex", agent: "ag1", pid: null, req: "", res: Buffer.from("HTTP/1.1 101 x\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n").toString("base64") },
    msg(2, "c2s", create("what is a pelican?")),
    ...events("A big bird.").map((e, i) => msg(3 + i, "s2c", JSON.stringify(e))),
  ];

  it("a codex turn of decoded messages gives its L0 pair", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 4, rows(), [mark("t1", "ag1", 4, { tool: "codex" })]));
    expect(l0Texts(h.l0)).toEqual(["assistant:A big bird.", "user:what is a pelican?"]);
  });

  it("a codex socket of deflated frames that opened before the history began still stores its frames and completes its turns", async () => {
    const h = setup();
    const c2s = await wsFramesShared([create("what is a pelican?")], { masked: true });
    const s2c = await wsFramesShared(events("A big bird.").map((e) => JSON.stringify(e)), { masked: false });
    const frame = (seq: number, dir: "c2s" | "s2c", raw: Buffer): CaptureRow => ({ seq, t: T0 + seq, kind: "ws-frame", ex: "sock", tool: "codex", agent: "ag1", pid: null, dir, raw: raw.toString("base64") });
    const frames = [frame(10, "c2s", c2s[0]!), ...s2c.map((f, i) => frame(11 + i, "s2c", f))];
    const out = await h.service.ingest(A, batch("b1", 10, 10 + s2c.length, frames, [mark("t1", "ag1", 10 + s2c.length, { tool: "codex" })]));
    expect(out.turnsCompleted).toBe(1);
    expect(h.store.countRows("dev-a")).toBe(frames.length);
  });

  it("a codex socket that opened before the history began still stores its messages and completes its turns", async () => {
    const h = setup();
    // The device's queue was pruned to the messages: the socket's open row is gone.
    const out = await h.service.ingest(A, batch("b1", 1, 4, rows().slice(1), [mark("t1", "ag1", 4, { tool: "codex" })]));
    expect(out.turnsCompleted).toBe(1);
    expect(h.store.countRows("dev-a")).toBe(3);
  });
});

describe("the reply and the background drain", () => {
  /** n complete turns (one exchange each) in one batch. */
  const turns = (n: number) => {
    const rows: CaptureRow[] = [];
    const marks: CaptureTurnMark[] = [];
    for (let i = 0; i < n; i++) {
      rows.push(...claudeExchange(i * 3 + 1, `ag${i}`, `q${i}`, `a${i}`));
      marks.push(mark(`t${i}`, `ag${i}`, i * 3 + 3));
    }
    return batch("b1", 1, n * 3, rows, marks);
  };

  it("the capture reply does not wait for the L0", async () => {
    const h = setup({ identity: () => new Promise(() => undefined) });
    const out = await h.replyOnly(A, turns(1));
    expect(out.turnsCompleted).toBe(1);
    expect(h.store.turnsOf(A.userId, 10, 0, {})[0]!.complete).toBe(true);
    expect(h.l0.size).toBe(0);
  });

  it("two uploads at once write each turn once", async () => {
    const h = setup();
    await Promise.all([h.service.ingest(A, turns(3)), h.service.ingest(A, { ...turns(3), batch_id: "b2" })]);
    expect(h.notified).toHaveLength(3);
    expect(h.l0.size).toBe(6);
  });

  it("an upload during a drain makes it go round again, never a second drain at once", async () => {
    let running = 0;
    let most = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const h = setup({
      identity: async () => {
        running += 1;
        most = Math.max(most, running);
        if (first) { first = false; await gate; }
        running -= 1;
        return { teamId: "t", agentId: "a", taskId: "default" };
      },
    });
    await h.replyOnly(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q1", "a1"), [mark("t1", "ag1", 3)]));
    await new Promise((r) => setImmediate(r));
    // The drain is parked on turn 1; this upload completes turn 2 and asks for a drain.
    await h.replyOnly(A, batch("b2", 4, 6, claudeExchange(4, "ag1", "q2", "a2"), [mark("t2", "ag1", 6)]));
    release();
    await h.service.settle();
    expect(most).toBe(1);
    expect(h.l0.size).toBe(4);
  });

  it("a drain with 450 pending turns finishes them all in one run", async () => {
    const h = setup();
    await h.replyOnly(A, turns(450));
    await h.service.settle();
    expect(h.store.turnsWithoutL0(1)).toHaveLength(0);
    expect(h.l0.size).toBe(900);
    expect(h.logs.filter((l) => l.startsWith("device-capture: drain finished"))).toHaveLength(1);
  });

  it("a drain whose pending turns all lack an identity looks the user up once and stops", async () => {
    let asked = 0;
    const h = setup({ identity: async () => (asked++, null) });
    await h.service.ingest(A, turns(5));
    expect(asked).toBe(1);
    expect(h.l0.size).toBe(0);
  });

  it("a turn that cannot be finished holds back the later turns of its own stream, however many", async () => {
    const h = setup();
    const write = h.sink.upsert.bind(h.sink);
    h.sink.upsert = async (records) => {
      if (!records.some((r) => r.messageText.includes("q200"))) throw new Error("store down");
      return write(records);
    };
    await h.replyOnly(A, turns(201));
    await h.service.settle();
    expect(h.l0.size).toBe(0);
    expect(h.store.blockCount()).toBe(1);
  });

  it("the daily tick writes the L0 that waited", async () => {
    let known = false;
    const h = setup({ identity: async () => (known ? { teamId: "t", agentId: "a", taskId: "default" } : null) });
    await h.service.ingest(A, turns(1));
    expect(h.l0.size).toBe(0);
    known = true;
    h.service.startRetention(60_000);
    await vi.waitFor(() => expect(h.l0.size).toBe(2));
    h.service.stop();
  });

  it("a drain at start finishes turns that completed before a restart", async () => {
    let known = false;
    const h = setup({ identity: async () => (known ? { teamId: "t", agentId: "a", taskId: "default" } : null) });
    await h.service.ingest(A, turns(2));
    const restarted = new DeviceCaptureService({ ...(h.service["d"] as object), resolveIdentity: async () => ({ teamId: "t", identity: { teamId: "t", agentId: "a", taskId: "default" }, reason: null }) } as never);
    restarted.startRetention(60_000);
    await vi.waitFor(() => expect(h.l0.size).toBe(4));
    restarted.stop();
    expect(known).toBe(false);
  });

  it("a 4 MiB batch with 50 ready turns is answered while a slow sink is still working", async () => {
    const h = setup({ identity: async () => (await new Promise((r) => setTimeout(r, 100)), { teamId: "t", agentId: "a", taskId: "default" }) });
    const big = turns(50);
    big.rows[1]!.raw = Buffer.alloc(4 * 1024 * 1024, 1).toString("base64");
    const t = performance.now();
    await h.replyOnly(A, big);
    expect(performance.now() - t).toBeLessThan(1000);
    await h.service.settle();
  });

  it("an owner whose turns cannot be written does not make another owner's turns wait for the next drain", async () => {
    let known = false;
    const h = setup({ identity: async (userId) => (known && userId === B.userId ? { teamId: "t", agentId: "a", taskId: "default" } : null) });
    await h.service.ingest(A, turns(100));
    await h.service.ingest(B, turns(200));
    expect(h.l0.size).toBe(0);
    known = true;
    expect(await h.service.retryPending()).toBe(200);
    expect(h.l0.size).toBe(400);
  }, 60_000);

  it("a sequence number past the safe integer range is refused", async () => {
    const h = setup();
    const big = 2 ** 53;
    const row = { ...claudeExchange(1, "ag1", "q", "a")[1]!, seq: big };
    await expect(h.service.ingest(A, batch("big", big, big, [row], [mark("t1", "ag1", big)]))).rejects.toMatchObject({ code: "bad_request" });
  });
});

describe("the timeline of a turn", () => {
  const itemsOfTurn = (h: ReturnType<typeof setup>, user: string, turnId: string) => h.store.itemsOf(h.store.turnsOf(user, 10, 0, { turnId })[0]!);
  const kinds = (items: { type: string; text?: string }[]) => items.map((i) => `${i.type}${i.text ? `:${i.text}` : ""}`);
  const claudeReq = (seq: number, id: string, question: string): CaptureRow => ({ seq, t: T0 + seq, kind: "req", ex: id, tool: "claude", agent: "ag1", pid: null, raw: httpRequest("/v1/messages", { model: "m", max_tokens: 100, messages: [{ role: "user", content: question }] }).toString("base64") });
  const claudeRes = (seq: number, id: string, answer: string): CaptureRow => ({ seq, t: T0 + seq, kind: "res", ex: id, tool: "claude", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, claudeSse(answer), { chunk: true }).toString("base64") });

  it("a turn is stored with its items, and the L0 rows are the user and assistant items", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "what is a pelican?", "A big bird."), [mark("t1", "ag1", 3)]));
    expect(kinds(itemsOfTurn(h, "user-a", "t1"))).toEqual(["user_message:what is a pelican?", "reasoning:secret reasoning", "assistant_message:A big bird."]);
    expect(l0Texts(h.l0)).toEqual(["assistant:A big bird.", "user:what is a pelican?"]);
  });

  it("a turn that is not recorded has no items", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 0, [], [mark("t1", "ag1", 0)]));
    expect(h.store.turnsOf("user-a", 10, 0)[0]).toMatchObject({ recorded: false });
    expect(itemsOfTurn(h, "user-a", "t1")).toEqual([]);
  });

  it("a reply that ends after the next turn began stays with its request's turn", async () => {
    const h = setup();
    // Turn 1 ends at its request (seq 1). Turn 2 begins; the reply of request x1 is appended only when its body ends (seq 4).
    const rows = [claudeReq(1, "x1", "question one"), claudeReq(2, "x2", "question two"), claudeRes(3, "x2", "answer two")];
    await h.service.ingest(A, batch("b1", 1, 3, rows, [mark("t1", "ag1", 1, { ended_at: T0 + 1000 }), mark("t2", "ag1", 4, { ended_at: T0 + 2000 })]));
    expect(kinds(itemsOfTurn(h, "user-a", "t1"))).toEqual(["user_message:question one"]);
    await h.service.ingest(A, batch("b2", 4, 4, [claudeRes(4, "x1", "answer one")]));
    expect(kinds(itemsOfTurn(h, "user-a", "t1"))).toEqual(["user_message:question one", "reasoning:secret reasoning", "assistant_message:answer one"]);
    expect(kinds(itemsOfTurn(h, "user-a", "t2"))).toEqual(["user_message:question two", "reasoning:secret reasoning", "assistant_message:answer two"]);
    const exported = (await h.service.exportAll("user-a", READ_ALL, { offset: 0 })).lines.map((l) => JSON.parse(l) as { turn_id: string; rows: { seq: number }[] });
    const seqs = Object.fromEntries(exported.map((t) => [t.turn_id, t.rows.map((r) => r.seq)]));
    expect(seqs).toEqual({ t1: [1, 4], t2: [2, 3] });
    expect(l0Texts(h.l0)).toEqual(["assistant:answer one", "assistant:answer two", "user:question one", "user:question two"]);
  });

  it("an agy call whose result comes with the next turn is filled in its own turn", async () => {
    const h = setup();
    const agyReq = (seq: number, id: string, contents: unknown[]): CaptureRow => ({ seq, t: T0 + seq, kind: "req", ex: id, tool: "agy", agent: "ag1", pid: null, raw: httpRequest("/v1internal:streamGenerateContent", { request: { contents } }).toString("base64") });
    const agyRes = (seq: number, id: string, parts: unknown[]): CaptureRow => ({ seq, t: T0 + seq, kind: "res", ex: id, tool: "agy", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts } }] } })).toString("base64") });
    const q = (text: string) => ({ role: "user", parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] });
    const agyMark = (turn: string, end: number) => mark(turn, "ag1", end, { tool: "agy" });
    await h.service.ingest(A, batch("b1", 1, 2, [agyReq(1, "a1", [q("read it")]), agyRes(2, "a1", [{ functionCall: { name: "read", args: { path: "x" } } }])], [agyMark("t1", 2)]));
    expect(itemsOfTurn(h, "user-a", "t1").find((i) => i.type === "tool_call")).toMatchObject({ status: "pending" });
    const next = [q("read it"), { role: "model", parts: [{ functionCall: { name: "read", args: { path: "x" } } }] }, { role: "user", parts: [{ functionResponse: { name: "read", response: { error: "no such file" } } }] }, { role: "model", parts: [{ text: "It failed." }] }, q("thanks")];
    await h.service.ingest(A, batch("b2", 3, 4, [agyReq(3, "a2", next), agyRes(4, "a2", [{ text: "welcome" }])], [agyMark("t2", 4)]));
    expect(itemsOfTurn(h, "user-a", "t1").find((i) => i.type === "tool_call")).toMatchObject({ status: "failed", error: "no such file" });
    expect(kinds(itemsOfTurn(h, "user-a", "t2"))).toEqual(["user_message:thanks", "assistant_message:welcome"]);
  });

  it("an agy tool loop writes one L0 row per message, timed from the turn end, and a second L0 write adds none", async () => {
    const h = setup();
    const model = (...parts: unknown[]) => ({ role: "model", parts });
    const first = [{ role: "user", parts: [{ text: "<USER_REQUEST>\nlist\n</USER_REQUEST>" }] }];
    const reply = [{ text: "I will list." }, { functionCall: { name: "ls", args: {} } }];
    const second = [...first, model(...reply), { role: "user", parts: [{ functionResponse: { name: "ls", response: { output: "a" } } }] }];
    const agy = (seq: number, id: string, contents: unknown[], parts: unknown[]): CaptureRow[] => [
      { seq, t: T0 + seq, kind: "req", ex: id, tool: "agy", agent: "ag1", pid: null, raw: httpRequest("/v1internal:streamGenerateContent", { request: { contents } }).toString("base64") },
      { seq: seq + 1, t: T0 + seq + 1, kind: "res", ex: id, tool: "agy", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, sse({ response: { candidates: [{ content: model(...parts) }] } })).toString("base64") },
    ];
    await h.service.ingest(A, batch("b1", 1, 4, [...agy(1, "a1", first, reply), ...agy(3, "a2", second, [{ text: "Done." }])], [mark("t1", "ag1", 4, { tool: "agy" })]));
    const rows = () => [...h.l0.values()].map((r) => ({ id: r.id, text: `${r.role}:${r.messageText}`, at: r.timestamp }));
    const written = rows();
    expect(written.map((r) => r.text)).toEqual(["user:list", "assistant:I will list.", "assistant:Done."]);
    expect(written.map((r) => r.at)).toEqual([T0 + 997, T0 + 998, T0 + 999]);
    const db = new DatabaseSync(h.file);
    db.exec("UPDATE device_capture_turns SET l0_done = 0");
    db.close();
    await h.service.ingest(A, batch("b2", 5, 5, [{ seq: 5, t: T0 + 5, kind: "open", ex: "a3", tool: "agy", agent: "ag1" }]));
    expect(h.upserts()).toBe(6);
    expect(rows()).toEqual(written);
  });

  it("a socket that cannot be read is logged once with its device and exchange, however many turns it holds", async () => {
    const h = setup();
    const frames = await wsFramesShared([JSON.stringify({ type: "response.create", input: [] }), JSON.stringify({ type: "response.create", input: [] })], { masked: true });
    const frame = (seq: number, f: Buffer): CaptureRow => ({ seq, t: T0 + seq, kind: "ws-frame", ex: "sock", tool: "codex", agent: "ag1", pid: null, dir: "c2s", raw: f.toString("base64") });
    await h.service.ingest(A, batch("b1", 1, 1, [frame(1, frames[0]!)], [mark("t1", "ag1", 1, { tool: "codex" })]));
    await h.service.ingest(A, batch("b2", 2, 2, [frame(2, frames[1]!)], [mark("t2", "ag1", 2, { tool: "codex" })]));
    expect(itemsOfTurn(h, "user-a", "t2")).toMatchObject([{ type: "error", status: "unreadable", text: "the socket opened before the stored history began" }]);
    expect(h.logs.filter((l) => l.includes("unreadable socket"))).toEqual(["device-capture: unreadable socket device=dev-a stream=s1 ex=sock reason=the socket opened before the stored history began"]);
  });

  it("a history file made before timelines existed gets its timelines from the drain, with the same ids on a rebuild", async () => {
    const h = setup();
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "ag1", "q", "a"), [mark("t1", "ag1", 3)]));
    const before = itemsOfTurn(h, "user-a", "t1");
    h.store.close();
    const db = new DatabaseSync(h.file);
    db.exec("DROP INDEX device_capture_turns_pending_timeline; DROP INDEX device_capture_turns_waiting_timeline; ALTER TABLE device_capture_turns DROP COLUMN timeline_done; DROP TABLE device_capture_items");
    db.close();
    const store = new DeviceCaptureStore(h.file);
    store.init();
    const service = new DeviceCaptureService({ store, sink: h.sink, resolveIdentity: async () => null, now: () => T0, log: { info: () => undefined, warn: () => undefined } });
    expect(await service.buildTimelines()).toBe(1);
    expect(store.itemsOf(store.turnsOf("user-a", 10, 0)[0]!)).toEqual(before);
    store.close();
  });

  it("a late reply that comes while its turn's L0 is being written is not lost", async () => {
    const h = setup();
    const write = h.sink.upsert.bind(h.sink);
    let release!: () => void;
    let parked!: () => void;
    const atGate = new Promise<void>((r) => (parked = r));
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    h.sink.upsert = async (records) => {
      if (first) {
        first = false;
        parked();
        await gate;
      }
      return write(records);
    };
    await h.replyOnly(A, batch("b1", 1, 1, [claudeReq(1, "x1", "question one")], [mark("t1", "ag1", 1)]));
    await atGate;
    // The L0 of turn 1 is being written from its old items when its reply arrives.
    await h.replyOnly(A, batch("b2", 2, 2, [claudeRes(2, "x1", "answer one")]));
    release();
    await h.service.settle();
    expect(kinds(itemsOfTurn(h, "user-a", "t1"))).toContain("assistant_message:answer one");
    expect(l0Texts(h.l0)).toEqual(["assistant:answer one", "user:question one"]);
  });
});

describe("values that go up as staged parts", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  /** Cuts `text` into parts of at most `bytes` UTF-8 bytes, never inside a surrogate pair, as the plugin does. */
  function cut(text: string, bytes: number): string[] {
    if (text.length === Buffer.byteLength(text)) return Array.from({ length: Math.ceil(text.length / bytes) }, (_, i) => text.slice(i * bytes, (i + 1) * bytes));
    const out: string[] = [];
    let cur = "";
    let n = 0;
    for (const ch of text) {
      const b = Buffer.byteLength(ch);
      if (n + b > bytes) (out.push(cur), (cur = ""), (n = 0));
      cur += ch;
      n += b;
    }
    return cur ? [...out, cur] : out;
  }
  /** Puts the parts of `text` (all but the indexes in `skip`) and returns the reference a batch carries. */
  function stage(h: ReturnType<typeof setup>, seq: number, text: string, o: { upload?: string; bytes?: number; skip?: number[]; twice?: boolean } = {}) {
    const upload_id = o.upload ?? "up-1";
    const parts = cut(text, o.bytes ?? 256 * 1024);
    const ref = { upload_id, sha256: sha(text), size: Buffer.byteLength(text), total: parts.length };
    parts.forEach((data, index) => {
      if (o.skip?.includes(index)) return;
      for (let i = 0; i < (o.twice ? 2 : 1); i++) h.service.ingestPart(A, { stream_id: "s1", seq, upload_id, sha256: ref.sha256, total: parts.length, index, data });
    });
    return ref;
  }
  const bigRow = (seq: number, bytes: number): CaptureRow => ({ seq, t: T0, kind: "req", ex: "big", tool: "claude", host: "api.anthropic.com", agent: "ag1", pid: null, raw: randomBytes(bytes).toString("base64") });
  const rowRef = (seq: number, parts: unknown): CaptureRow => ({ seq, parts } as unknown as CaptureRow);
  const staged = (h: ReturnType<typeof setup>) => {
    const db = new DatabaseSync(h.file, { readOnly: true });
    const n = (db.prepare("SELECT COUNT(*) AS n FROM device_capture_parts").get() as { n: number }).n;
    db.close();
    return n;
  };
  const stagedUploads = (h: ReturnType<typeof setup>) => {
    const db = new DatabaseSync(h.file, { readOnly: true });
    const rows = (db.prepare("SELECT DISTINCT upload_id AS upload FROM device_capture_parts ORDER BY upload_id").all() as { upload: string }[]).map((r) => r.upload);
    db.close();
    return rows;
  };
  const storedBodies = (h: ReturnType<typeof setup>) => {
    const db = new DatabaseSync(h.file, { readOnly: true });
    const rows = (db.prepare("SELECT body FROM device_capture_rows ORDER BY seq").all() as { body: Uint8Array }[]).map((r) => gunzipSync(r.body).toString("utf8"));
    db.close();
    return rows;
  };
  const storedInjected = (h: ReturnType<typeof setup>) => {
    const db = new DatabaseSync(h.file, { readOnly: true });
    const rows = (db.prepare("SELECT injected FROM device_capture_turns ORDER BY turn_id").all() as { injected: string }[]).map((r) => r.injected);
    db.close();
    return rows;
  };
  const code = async (p: Promise<unknown>) => ((await p.then(() => null, (e: unknown) => e)) as CaptureError | null)?.code;

  it("a row of 5 MB is rebuilt from parts into the same stored body that the inline path gives", async () => {
    const h = setup();
    const row = bigRow(1, 5_265_984);
    const text = JSON.stringify(row);
    const ref = stage(h, 1, text);
    expect(ref.total).toBeGreaterThanOrEqual(27);
    await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)]));
    expect(storedBodies(h)).toEqual([text]);
    expect(h.logs.some((l) => l.includes("stored batch") && l.includes("parts=1"))).toBe(true);
    expect(staged(h)).toBe(0);
  }, 60_000);

  it("gives the event loop turns while checking a large staged mark", async () => {
    const h = setup();
    const text = "x".repeat(6 * 1024 * 1024);
    const ref = stage(h, 0, text);
    let ticks = 0;
    let running = true;
    const next = () => {
      ticks++;
      if (running) setImmediate(next);
    };
    setImmediate(next);
    try {
      await h.replyOnly(A, batch("large-mark", 1, 0, [], [mark("large", "ag1", 0, { injected: { parts: ref } })]));
    } finally {
      running = false;
    }
    expect(ticks).toBeGreaterThanOrEqual(Math.floor(Buffer.byteLength(text) / YIELD_BYTES));
  }, 60_000);

  it("keeps a part resent during a rebuild pause unchanged", async () => {
    const h = setup();
    const text = "x".repeat(6 * 1024 * 1024);
    const parts = cut(text, 256 * 1024);
    const ref = stage(h, 0, text);
    let hashing = false;
    let resentDuringHashing = false;
    let resend!: Promise<void>;
    const originalPartsOf = h.store.partsOf.bind(h.store);
    vi.spyOn(h.store, "partsOf").mockImplementation((...args) => {
      const result = originalPartsOf(...args);
      const parts = [...result];
      resend = new Promise<void>((resolve) => setImmediate(() => {
        resentDuringHashing = hashing;
        h.service.ingestPart(A, { stream_id: "s1", seq: 0, upload_id: ref.upload_id, sha256: ref.sha256, total: ref.total, index: 0, data: parts[0]! });
        resolve();
      }));
      return Object.assign(parts, {
        [Symbol.iterator]: function* () {
          hashing = true;
          for (let i = 0; i < parts.length; i++) yield parts[i]!;
          hashing = false;
        },
      });
    });
    await h.replyOnly(A, batch("resent-mark", 1, 0, [], [mark("resent", "ag1", 0, { injected: { parts: ref } })]));
    await resend;
    expect(resentDuringHashing).toBe(true);
    expect(storedInjected(h)).toEqual([text]);
    expect(staged(h)).toBe(0);
  }, 60_000);

  it("a mark text of 200,000 CJK characters is stored exactly, and so is one of 200,001, which has no character limit", async () => {
    const h = setup();
    const cjk = "漢".repeat(200_000);
    const ref = stage(h, 0, cjk);
    // The turn ended before the first row: its number is 0, and the first row follows in the next batch.
    await h.service.ingest(A, batch("b1", 1, 0, [], [mark("t1", "ag1", 0, { injected: { parts: ref } })]));
    await h.service.ingest(A, batch("b2", 1, 1, [bigRow(1, 1000)]));
    const over = "漢".repeat(200_001);
    await h.service.ingest(A, batch("b3", 2, 1, [], [mark("t2", "ag1", 0, { injected: { parts: stage(h, 0, over, { upload: "up-2" }) } })]));
    const db = new DatabaseSync(h.file, { readOnly: true });
    const turns = db.prepare("SELECT turn_id, injected FROM device_capture_turns ORDER BY turn_id").all() as { turn_id: string; injected: string }[];
    db.close();
    expect(turns.map((t) => t.injected)).toEqual([cjk, over]);
    expect(storedBodies(h)).toHaveLength(1);
  });

  it("a part that is put twice is kept once, and the row is stored once", async () => {
    const h = setup();
    const ref = stage(h, 1, JSON.stringify(bigRow(1, 600_000)), { twice: true });
    expect(staged(h)).toBe(ref.total);
    expect((await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)]))).stored).toBe(1);
  });

  it("a missing part stores nothing and keeps the stream where it was, and the batch is stored once the part arrives", async () => {
    const h = setup();
    const text = JSON.stringify(bigRow(1, 600_000));
    const ref = stage(h, 1, text, { skip: [2] });
    const b = batch("b1", 1, 1, [rowRef(1, ref)]);
    expect(await code(h.service.ingest(A, b))).toBe("parts_missing");
    expect(h.store.throughSeq(A.deviceId, "s1")).toBeNull();
    expect(staged(h)).toBe(ref.total - 1);
    const third = cut(text, 256 * 1024)[2]!;
    h.service.ingestPart(A, { stream_id: "s1", seq: 1, upload_id: "up-1", sha256: ref.sha256, total: ref.total, index: 2, data: third });
    expect((await h.service.ingest(A, b)).stored).toBe(1);
  });

  it("parts with the right size but wrong bytes are refused and dropped", async () => {
    const h = setup();
    const text = JSON.stringify(bigRow(1, 600_000));
    const ref = stage(h, 1, text.slice(0, 100) + (text[100] === "A" ? "B" : "A") + text.slice(101));
    ref.sha256 = sha(text);
    const good = stage(h, 1, text, { upload: "good-upload" });
    expect(await code(h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)])))).toBe("parts_missing");
    expect(staged(h)).toBe(good.total);
    expect(stagedUploads(h)).toEqual(["good-upload"]);
    expect(h.store.throughSeq(A.deviceId, "s1")).toBeNull();
  });

  it("a reference that understates its size is refused from the counts alone, without reading a part", async () => {
    const h = setup();
    const text = JSON.stringify(bigRow(1, 3_000_000));
    const ref = stage(h, 1, text);
    const read = vi.spyOn(h.store, "partsOf");
    expect(await code(h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, { ...ref, size: 1000 })])))).toBe("parts_missing");
    expect(read).not.toHaveBeenCalled();
    expect(staged(h)).toBe(0);
  });

  it("a size above the limit is a bad request, and a value of exactly the limit is stored", async () => {
    const h = setup();
    const max = resolveCaptureBodyLimits().decoded;
    const ref = stage(h, 1, "x");
    expect(await code(h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, { ...ref, size: max + 1 })])))).toBe("bad_request");
    const head = JSON.stringify({ seq: 1, t: T0, kind: "req", raw: "" });
    const fill = max - Buffer.byteLength(head);
    const text = JSON.stringify({ seq: 1, t: T0, kind: "req", raw: "A".repeat(fill) });
    expect(Buffer.byteLength(text)).toBe(max);
    expect((await h.service.ingest(A, batch("b2", 1, 1, [rowRef(1, stage(h, 1, text, { upload: "up-max" }))]))).stored).toBe(1);
  }, 120_000);

  it("a batch with two references is refused and nothing is deleted", async () => {
    const h = setup();
    const r1 = stage(h, 1, JSON.stringify(bigRow(1, 1000)), { upload: "up-1" });
    const r2 = stage(h, 2, JSON.stringify(bigRow(2, 1000)), { upload: "up-2" });
    expect(await code(h.service.ingest(A, batch("b1", 1, 2, [rowRef(1, r1), rowRef(2, r2)])))).toBe("bad_request");
    expect(staged(h)).toBe(r1.total + r2.total);
    expect(h.store.throughSeq(A.deviceId, "s1")).toBeNull();
  });

  it("two cuts with the same part count never mix, and parts of another cut stay when a batch used its own", async () => {
    const h = setup();
    const first = JSON.stringify({ ...bigRow(1, 1000), ex: "first" });
    const second = JSON.stringify({ ...bigRow(1, 1000), ex: "second" });
    const old = stage(h, 1, first, { upload: "old-cut" });
    const used = stage(h, 1, second, { upload: "new-cut" });
    expect(old.total).toBe(used.total);
    await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, used)]));
    expect(storedBodies(h)).toEqual([second]);
    expect(staged(h)).toBe(old.total);
  });

  it("a batch with a new id over a stored row waits for its parts and is then acked, and the same id is acked as a duplicate", async () => {
    const h = setup();
    const text = JSON.stringify(bigRow(1, 400_000));
    const ref = stage(h, 1, text);
    await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)]));
    expect((await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)]))).duplicate).toBe(true);
    expect(await code(h.service.ingest(A, batch("b2", 1, 1, [rowRef(1, ref)])))).toBe("parts_missing");
    stage(h, 1, text);
    expect((await h.service.ingest(A, batch("b2", 1, 1, [rowRef(1, ref)]))).stored).toBe(0);
    expect(staged(h)).toBe(0);
  });

  it("an emoji at a part boundary is stored whole, and a lone surrogate in a part is kept as U+FFFD", async () => {
    const h = setup();
    const text = JSON.stringify({ seq: 1, t: T0, kind: "req", raw: "😀".repeat(3000) });
    const ref = stage(h, 1, text, { bytes: 1000 });
    await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)]));
    expect(storedBodies(h)).toEqual([text]);
    // node:sqlite writes UTF-8, so a half pair becomes U+FFFD, which is what the hash and the byte count see too: the plugin never cuts a pair for this reason.
    const lone = "ab\ud83d";
    h.service.ingestPart(A, { stream_id: "s1", seq: 2, upload_id: "lone", sha256: sha(lone), total: 1, index: 0, data: lone });
    expect(h.store.partsOf(A.deviceId, "s1", 2, "lone")).toEqual(["ab\ufffd"]);
  });

  it("staged parts older than a day are removed by the cleanup, newer ones stay", async () => {
    const h = setup();
    stage(h, 1, JSON.stringify(bigRow(1, 1000)), { upload: "old" });
    h.clock.now += 25 * 3_600_000;
    stage(h, 2, JSON.stringify(bigRow(2, 1000)), { upload: "new" });
    await h.service.runRetention();
    const db = new DatabaseSync(h.file, { readOnly: true });
    const left = (db.prepare("SELECT DISTINCT upload_id AS u FROM device_capture_parts").all() as { u: string }[]).map((r) => r.u);
    db.close();
    expect(left).toEqual(["new"]);
  });

  it("a resend with fewer parts under the same upload id drops the stale parts of the earlier cut and is then stored", async () => {
    const h = setup();
    const text = JSON.stringify(bigRow(1, 600_000));
    // The earlier cut used small parts, so it has more of them than the resend.
    stage(h, 1, text, { bytes: 64 * 1024 });
    const ref = stage(h, 1, text);
    expect(await code(h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)])))).toBe("parts_missing");
    expect(staged(h)).toBe(0);
    stage(h, 1, text);
    expect((await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, ref)]))).stored).toBe(1);
    expect(storedBodies(h)).toEqual([text]);
  });

  it("using or dropping the parts of one number keeps the parts of another number under the same upload id", async () => {
    const h = setup();
    const r1 = stage(h, 1, JSON.stringify(bigRow(1, 1000)), { upload: "same" });
    const r2 = stage(h, 2, JSON.stringify(bigRow(2, 1000)), { upload: "same" });
    await h.service.ingest(A, batch("b1", 1, 1, [rowRef(1, r1)]));
    expect(staged(h)).toBe(r2.total);
    expect(await code(h.service.ingest(A, batch("b2", 2, 2, [rowRef(2, { ...r2, size: 10 })])))).toBe("parts_missing");
    expect(staged(h)).toBe(0);
    stage(h, 2, JSON.stringify(bigRow(2, 1000)), { upload: "same" });
    const r3 = stage(h, 3, JSON.stringify(bigRow(3, 1000)), { upload: "same" });
    expect(await code(h.service.ingest(A, batch("b3", 2, 2, [rowRef(2, { ...r2, size: 10 })])))).toBe("parts_missing");
    expect(staged(h)).toBe(r3.total);
  });

  it("the part limit leaves room for parts of 16 KiB that end before a UTF-8 character", async () => {
    const h = setup();
    const max = resolveCaptureBodyLimits().decoded;
    const limit = Math.ceil(max / (16 * 1024 - 3));
    const ok = { stream_id: "s1", seq: 1, upload_id: "u", sha256: sha("d"), total: limit, index: limit - 1, data: "d" };
    // Parts of three-byte characters hold 16,383 bytes, so a value of the full size needs more parts than the size over 16 KiB.
    expect(limit).toBeGreaterThan(Math.ceil(max / (16 * 1024)));
    expect(() => h.service.ingestPart(A, ok)).not.toThrow();
    expect(() => h.service.ingestPart(A, { ...ok, total: limit + 1 })).toThrow();
  });

  it("a bad part is refused", async () => {
    const h = setup();
    const ok = { stream_id: "s1", seq: 1, upload_id: "u", sha256: sha("d"), total: 2, index: 0, data: "d" };
    const bad: Record<string, unknown>[] = [
      { sha256: "ABC" }, { upload_id: "bad id!" }, { index: 2 }, { total: Math.ceil(resolveCaptureBodyLimits().decoded / (16 * 1024 - 3)) + 1 }, { data: "" }, { data: "a".repeat(256 * 1024 + 1) }, { seq: -1 }, { stream_id: "" },
    ];
    for (const o of bad) expect(() => h.service.ingestPart(A, { ...ok, ...o } as never), JSON.stringify(Object.keys(o))).toThrow();
    expect(() => h.service.ingestPart(A, ok)).not.toThrow();
    expect(() => h.service.ingestPart(A, { ...ok, seq: 0, upload_id: "zero" })).not.toThrow();
  });
});

describe("the rows of a turn are read in steps", () => {
  /** Text that the gzip of a stored row can not make much smaller. */
  const noise = (bytes: number) => randomBytes(bytes).toString("base64");
  const MB = 1024 * 1024;

  function rowStore() {
    const store = new DeviceCaptureStore(":memory:");
    store.init();
    const db = (store as unknown as { db: DatabaseSync }).db;
    const add = (row: CaptureRow, agent: string | null, pid: number | null = null) => {
      db.prepare("INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body) VALUES ('d', 's', ?, 'u', ?, ?, ?, ?, 0, ?)")
        .run(row.seq, row.kind, row.ex ?? null, agent, pid, gzipSync(JSON.stringify(row)));
      return row;
    };
    return { store, db, add };
  }
  const row = (seq: number, kind: CaptureRow["kind"], ex: string, raw = `row ${seq}`): CaptureRow => ({ seq, t: 0, kind, ex, raw });
  const turn = (agentKey: string | null, pid: number | null, startSeq: number, endSeq: number) =>
    ({ deviceId: "d", streamId: "s", turnId: "t1", userId: "u", agentKey, pid, startSeq, endSeq }) as TurnRecord;

  /** An earlier turn with a socket, then a turn of six rows in several steps with a row over one step and two replies that do not go by their place. */
  function turnOfSeveralSteps(agent: string | null, pid: number | null) {
    const h = rowStore();
    const put = (r: CaptureRow) => h.add(r, agent, pid);
    const earlier = [put(row(1, "ws-open", "sock")), put(row(2, "req", "old")), put(row(3, "ws-frame", "sock", noise(2 * MB)))];
    const own = [
      put(row(5, "ws-frame", "sock", noise(2 * MB))),
      // seq 6 answers the request of the earlier turn: it is that turn's.
      put(row(7, "req", "a", noise(2 * MB))),
      put(row(8, "res", "a", noise(6 * MB))),
      put(row(9, "ws-frame", "sock", noise(2 * MB))),
      put(row(10, "req", "b")),
    ];
    const oldReply = put(row(6, "res", "old"));
    put(row(12, "req", "next"));
    // A reply that came after the end of the turn, to a request inside it.
    const late = put(row(14, "res", "b", noise(2 * MB)));
    return { ...h, t: turn(agent, pid, 4, 10), earlier, oldReply, rows: [...own, late] };
  }

  it.each([["an agent key", "a", null], ["no agent key", null, 7]])("gives the same rows in the same order for a turn with %s", async (_what, agent, pid) => {
    const h = turnOfSeveralSteps(agent, pid);
    expect(await h.store.rowsOfTurn(h.t, h.t.startSeq)).toEqual(h.rows);
    expect(await h.store.rowsOfExchanges(h.t, ["sock"], h.t.startSeq)).toEqual([h.earlier[0], h.earlier[2]]);
    h.store.close();
  });

  it("lets other work run between two steps, and gives no rows of a turn that is deleted meanwhile", async () => {
    const h = turnOfSeveralSteps("a", null);
    const read = h.store.rowsOfTurn(h.t, h.t.startSeq);
    let removed = 0;
    setImmediate(() => (removed = h.store.deleteTurn(h.t)));
    expect(await read).toEqual([]);
    expect(removed).toBe(h.rows.length);
    h.store.close();
  });

  it("gives the turn as it was when the read began: a row that arrives between two steps is in the next read", async () => {
    const h = turnOfSeveralSteps("a", null);
    const read = h.store.rowsOfTurn(h.t, h.t.startSeq);
    let added: CaptureRow | undefined;
    setImmediate(() => (added = h.add(row(15, "res", "b"), "a")));
    expect(await read).toEqual(h.rows);
    expect(await h.store.rowsOfTurn(h.t, h.t.startSeq)).toEqual([...h.rows, added]);
    h.store.close();
  });

  it("lists the rows of a socket through the index of the exchanges", async () => {
    const h = turnOfSeveralSteps("a", null);
    const prepare = h.db.prepare.bind(h.db);
    const seen: string[] = [];
    h.db.prepare = (sql: string) => (seen.push(sql), prepare(sql));
    await h.store.rowsOfExchanges(h.t, ["sock"], h.t.startSeq);
    h.db.prepare = prepare;
    const plan = (prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...Array(seen[0]!.match(/\?/g)!.length).fill(1)) as { detail: string }[]).map((r) => r.detail);
    expect(plan).toEqual([expect.stringMatching(/USING INDEX device_capture_rows_ex/)]);
    h.store.close();
  });

  /** A service whose one turn has two large exchanges, so its read takes several steps. Langfuse is down while it is stored. */
  async function serviceWithLargeTurn() {
    let up = false;
    const bodies: string[] = [];
    const h = setup({ langfuse: { send: async (json) => (up ? (bodies.push(json), { outcome: "sent" }) : { outcome: "down" }) } });
    const answer = (seq: number, question: string) => claudeExchange(seq, "ag1", question, "an answer");
    const rows = [...answer(1, `first ${noise(3 * MB)}`), ...answer(4, `second ${noise(3 * MB)}`)];
    await h.service.ingest(A, batch("b1", 1, 5, rows.slice(0, 5), [mark("t1", "ag1", 5)]));
    up = true;
    h.clock.now += 3 * 60_000;
    const count = (table: string, where = "1 = 1") => Number((h.store.connection().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n);
    return { ...h, bodies, lastRow: rows[5]!, count, t: () => h.store.turnsOf("user-a", 1, 0)[0]! };
  }

  it("sends nothing of a turn that is deleted while its rows are read for Langfuse", async () => {
    const h = await serviceWithLargeTurn();
    const t = h.t();
    const pass = h.service.exportPass();
    setImmediate(() => h.store.deleteTurn(t));
    await pass;
    // Not even the root span goes out: no trace of the turn is left.
    expect(h.bodies).toEqual([]);
    expect(h.count("device_capture_turns")).toBe(0);
    expect(h.logs.filter((l) => l.includes("unreadable:") || l.includes("are unreadable") || l.includes("export failed"))).toEqual([]);
  });

  it("stores no item of a turn that is deleted while its rows are read for the timeline", async () => {
    const h = await serviceWithLargeTurn();
    const t = h.t();
    h.store.connection().exec("UPDATE device_capture_turns SET timeline_done = 0; DELETE FROM device_capture_items");
    const build = h.service.buildTimelines();
    setImmediate(() => h.store.deleteTurn(t));
    await build;
    expect(h.count("device_capture_items")).toBe(0);
  });

  type Service = ReturnType<typeof setup>;

  /** Runs `action` at the first turn of the event loop after the store gives the result of `method` for the first time. */
  function afterRead(h: Service, method: "rowsOfExchanges" | "itemsOf", action: () => void): void {
    const store = h.store as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = store[method]!.bind(store);
    store[method] = (...args) => {
      store[method] = real;
      const out = real(...args);
      // Queued before the caller goes on, so it runs at the first pause of the caller.
      if (out instanceof Promise) void out.then(() => setImmediate(action));
      else setImmediate(action);
      return out;
    };
  }
  const unbuild = (h: Service) => h.store.connection().exec("UPDATE device_capture_turns SET timeline_done = 0; DELETE FROM device_capture_items");

  it("stores no item of a turn that is deleted between two exchanges of its timeline", async () => {
    const h = await serviceWithLargeTurn();
    const t = h.t();
    unbuild(h);
    let removed = 0;
    afterRead(h, "rowsOfExchanges", () => (removed = h.store.deleteTurn(t)));
    await h.service.buildTimelines();
    expect(removed).toBeGreaterThan(0);
    expect(h.count("device_capture_items")).toBe(0);
    expect(h.logs.filter((l) => l.includes("unreadable:") || l.includes("are unreadable"))).toEqual([]);
  });

  it("builds a turn again when a late reply arrives between two exchanges of its timeline", async () => {
    const h = setup();
    const rows = [...claudeExchange(1, "ag1", "first question", "first answer"), ...claudeExchange(4, "ag1", "second question", "second answer")];
    // The reply of the second exchange is not there yet when the build of the turn starts.
    const revAtWrite: number[] = [];
    const write = h.store.setTimeline.bind(h.store);
    h.store.setTimeline = (...args) => (revAtWrite.push(h.store.turnsOf("user-a", 1, 0)[0]!.rev), write(...args));
    // Stored by one direct call, so it is in the store before the build reaches its second exchange.
    afterRead(h, "rowsOfExchanges", () => h.store.insertBatch({ deviceId: A.deviceId, userId: A.userId, streamId: "s1", batchId: "b2", fromSeq: 6, toSeq: 6, rows: [rows[5]!], bodies: [gzipSync(JSON.stringify(rows[5]))], marks: [], now: T0 }));
    await h.replyOnly(A, batch("b1", 1, 5, rows.slice(0, 5), [mark("t1", "ag1", 5)]));
    await h.service.settle();
    const [turn] = h.store.turnsOf("user-a", 1, 0);
    expect(h.store.itemsOf(turn!).filter((i) => i.type === "assistant_message")).toHaveLength(2);
    // The reply was stored before the first build wrote its items, so the turn was built a second time.
    expect(revAtWrite).toEqual([1, 1]);
    expect(turn!.rev).toBe(1);
  });

  /** Two agy turns: the reply of the first calls a tool, and the two requests of the second carry its result. */
  async function agyTurnsWithACallBetween() {
    const h = setup();
    const req = (seq: number, id: string, contents: unknown[]): CaptureRow => ({ seq, t: T0 + seq, kind: "req", ex: id, tool: "agy", agent: "ag1", pid: null, raw: httpRequest("/v1internal:streamGenerateContent", { request: { contents } }).toString("base64") });
    const res = (seq: number, id: string, parts: unknown[]): CaptureRow => ({ seq, t: T0 + seq, kind: "res", ex: id, tool: "agy", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts } }] } })).toString("base64") });
    const q = (text: string) => ({ role: "user", parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] });
    const call = { functionCall: { name: "read", args: { path: "x" } } };
    const next = [q("read it"), { role: "model", parts: [call] }, { role: "user", parts: [{ functionResponse: { name: "read", response: { output: "content" } } }] }, q("thanks")];
    await h.service.ingest(A, batch("b1", 1, 2, [req(1, "a1", [q("read it")]), res(2, "a1", [call])], [mark("t1", "ag1", 2, { tool: "agy" })]));
    await h.service.ingest(A, batch("b2", 3, 6, [req(3, "a2", next), res(4, "a2", [{ text: "welcome" }]), req(5, "a3", next), res(6, "a3", [{ text: "welcome" }])], [mark("t2", "ag1", 6, { tool: "agy" })]));
    const turn = (id: string) => h.store.turnsOf("user-a", 1, 0, { turnId: id })[0]!;
    return { ...h, t1: turn("t1"), t2: turn("t2") };
  }

  it("stores no item of the turn before when it is deleted between two requests that fill its calls", async () => {
    const h = await agyTurnsWithACallBetween();
    unbuild(h);
    let removed = 0;
    afterRead(h, "itemsOf", () => (removed = h.store.deleteTurn(h.t1)));
    await h.service.buildTimelines();
    expect(removed).toBeGreaterThan(0);
    expect(h.store.itemsOf(h.t1)).toEqual([]);
    expect(h.store.itemsOf(h.t2).length).toBeGreaterThan(0);
  });

  it("writes nothing for a turn that is gone, and still writes the turn whose turn before is gone", async () => {
    const h = await agyTurnsWithACallBetween();
    const [before, own] = [h.store.itemsOf(h.t1), h.store.itemsOf(h.t2)];
    h.store.deleteTurn(h.t1);
    h.store.setTimeline(h.t1, before);
    expect(h.store.itemsOf(h.t1)).toEqual([]);
    h.store.setTimeline(h.t2, own, { turn: h.t1, items: before });
    expect(h.store.itemsOf(h.t1)).toEqual([]);
    expect(h.store.itemsOf(h.t2)).toEqual(own);
    h.store.deleteTurn(h.t2);
    h.store.setTimeline(h.t2, own);
    expect(h.store.itemsOf(h.t2)).toEqual([]);
  });

  it("does not mark a turn as sent when a late reply arrives while its rows are read; the next pass has the reply", async () => {
    const h = await serviceWithLargeTurn();
    const pass = h.service.exportPass();
    setImmediate(() => void h.replyOnly(A, batch("b2", 6, 6, [h.lastRow])));
    await pass;
    await h.service.settle();
    await h.service.exportPass();
    // The root closes each build of the turn: the first build has one reply, the last one both.
    const builds = [""];
    for (const body of h.bodies) {
      builds[builds.length - 1] += body;
      if (body.includes('"name":"device-turn"')) builds.push("");
    }
    const outputs = (json: string) => (json.match(/langfuse\.observation\.output/g) ?? []).length;
    // The last element is the empty start of a build that did not come.
    expect([outputs(builds[0]!), outputs(builds.at(-2)!)]).toEqual([1, 2]);
    expect(h.count("device_capture_turns", "langfuse_done = 1")).toBe(1);
  });
});

describe("the marks that a write completes", () => {
  const row = (seq: number): CaptureRow => ({ seq, t: T0 + seq, kind: "open", ex: `e${seq}`, tool: "claude", agent: "ag1" });
  const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
  const marks = (...ends: number[]) => ends.map((end) => mark(`t${end}`, "ag1", end));

  function stream() {
    const h = setup();
    let n = 0;
    /** A batch with no rows says that it holds nothing: `to` is below `from`. */
    const put = (from: number, to: number, o: { rows?: CaptureRow[]; marks?: CaptureTurnMark[]; ordered?: boolean } = {}) => {
      const list = o.rows ?? [];
      h.store.insertBatch({ deviceId: A.deviceId, userId: A.userId, streamId: "s1", batchId: `b${++n}`, fromSeq: from, toSeq: to, rows: list, bodies: list.map((r) => gzipSync(JSON.stringify(r))), marks: o.marks ?? [], now: T0, ordered: o.ordered ?? true });
    };
    const ends = (complete: 0 | 1) => (h.store.connection().prepare("SELECT end_seq FROM device_capture_turns WHERE complete = ? ORDER BY end_seq").all(complete) as { end_seq: number }[]).map((r) => r.end_seq);
    const hold = (pieceEnd: number) => {
      put(1, 3, { rows: rows(1, 3) });
      put(4, 3, { marks: marks(pieceEnd) });
      expect(ends(0)).toEqual([pieceEnd]);
    };
    return { ...h, put, ends, hold };
  }

  it("reads only the marks above the old end of the stream, through the index of the end numbers", () => {
    const h = stream();
    h.put(1, 3, { rows: rows(1, 3) });
    const db = h.store.connection();
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => (seen.push(sql), prepare(sql));
    h.put(4, 6, { rows: rows(4, 6) });
    db.prepare = prepare;
    const sql = seen.find((s) => s.includes("complete = 0"))!;
    const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.match(/\?/g)!.length).fill(1)) as { detail: string }[]).map((r) => r.detail);
    expect(plan).toContainEqual(expect.stringMatching(/USING INDEX device_capture_turns_stream_end \(device_id=\? AND stream_id=\? AND end_seq>\? AND end_seq<\?\)/));
  });

  it("completes a mark that comes with its rows, and several marks of one batch", () => {
    const h = stream();
    h.put(1, 3, { rows: rows(1, 3), marks: marks(3) });
    h.put(4, 9, { rows: rows(4, 9), marks: marks(9, 5, 7) });
    expect([h.ends(1), h.ends(0)]).toEqual([[3, 5, 7, 9], []]);
  });

  it("completes a mark of a batch without rows", () => {
    const h = stream();
    h.put(1, 3, { rows: rows(1, 3) });
    h.put(4, 3, { marks: marks(3) });
    expect([h.ends(1), h.ends(0)]).toEqual([[3], []]);
  });

  it("completes a mark that comes late, far below the end of the stream", () => {
    const h = stream();
    h.put(1, 50, { rows: rows(1, 50), marks: marks(50) });
    h.put(51, 52, { rows: rows(51, 52), marks: marks(52, 5) });
    h.put(53, 52, { marks: marks(2) });
    expect([h.ends(1), h.ends(0)]).toEqual([[2, 5, 50, 52], []]);
  });

  it("completes a mark that came before its rows when the rows arrive", () => {
    const h = stream();
    h.put(1, 0, { marks: marks(8) });
    h.put(1, 4, { rows: rows(1, 4) });
    expect(h.ends(0)).toEqual([8]);
    h.put(5, 8, { rows: rows(5, 8) });
    expect([h.ends(1), h.ends(0)]).toEqual([[8], []]);
  });

  it("completes a mark with the number 0", () => {
    const h = stream();
    h.put(1, 0, { marks: marks(0) });
    expect([h.ends(1), h.ends(0)]).toEqual([[0], []]);
  });

  it.each([["ordered", true], ["not ordered", false]])("completes the marks of the first batch of a new stream, %s", (_what, ordered) => {
    const h = stream();
    // A stream that is not ordered starts at its first batch, so the mark at 5 is below its start.
    const from = ordered ? 1 : 10;
    h.put(from, 12, { rows: rows(from, 12), marks: marks(5, 12), ordered });
    expect([h.ends(1), h.ends(0)]).toEqual([[5, 12], []]);
  });

  it("completes the marks that a forced hole reaches", () => {
    const h = stream();
    h.hold(6);
    h.store.forceHole({ deviceId: A.deviceId, userId: A.userId, streamId: "s1", now: T0 });
    expect([h.ends(1), h.ends(0)]).toEqual([[6], []]);
  });

  it("completes the marks that a skipped piece reaches", () => {
    const h = stream();
    h.hold(5);
    h.store.skipPiece({ deviceId: A.deviceId, streamId: "s1", pieceId: "mark:t5", reason: "conflict", now: T0 });
    expect([h.ends(1), h.ends(0)]).toEqual([[5], []]);
  });
});
