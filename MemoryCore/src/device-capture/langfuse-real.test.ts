/**
 * The export against a real Langfuse: a 2xx of the OTLP route says only that Langfuse took a body, a worker stores it later.
 * Rows go in with `ingest`, the real sender posts them, and the public API of Langfuse is read back. Every expected value is
 * a string that this file made, never a body that the export built.
 *
 * Skipped unless LANGFUSE_TEST_URL, LANGFUSE_TEST_PUBLIC_KEY and LANGFUSE_TEST_SECRET_KEY are set. It writes only to
 * 127.0.0.1 and only when the keys belong to a project named `agent-memory-export-test`.
 *
 * To start a throwaway Langfuse, in an empty folder outside the repository:
 *
 *   curl -fsSLO https://raw.githubusercontent.com/langfuse/langfuse/v4.98.0/docker-compose.yml
 *
 *   # docker-compose.override.yml: loopback ports only, and public test keys (not secrets).
 *   services:
 *     langfuse-worker: { ports: !override ["127.0.0.1:33030:3030"] }
 *     langfuse-web:
 *       ports: !override ["127.0.0.1:33000:3000"]
 *       environment:
 *         LANGFUSE_INIT_ORG_ID: lfexport-org
 *         LANGFUSE_INIT_PROJECT_ID: lfexport-project
 *         LANGFUSE_INIT_PROJECT_NAME: agent-memory-export-test
 *         LANGFUSE_INIT_PROJECT_PUBLIC_KEY: pk-lf-local-test
 *         LANGFUSE_INIT_PROJECT_SECRET_KEY: sk-lf-local-test
 *     clickhouse: { ports: !override ["127.0.0.1:38123:8123", "127.0.0.1:39000:9000"] }
 *     minio: { ports: !override ["127.0.0.1:39090:9000", "127.0.0.1:39091:9001"] }
 *     redis: { ports: !override ["127.0.0.1:36379:6379"] }
 *     postgres: { ports: !override ["127.0.0.1:35432:5432"] }
 *
 *   # Name the services: the AI gateway of the compose file would listen on every address.
 *   LANGFUSE_IMAGE_TAG=4.98.0 TELEMETRY_ENABLED=false docker compose -p lfexport up -d langfuse-web langfuse-worker
 *
 * The write mode of the compose file is `events_only`, as on the live server. Then, in MemoryCore:
 *
 *   LANGFUSE_TEST_URL=http://127.0.0.1:33000 LANGFUSE_TEST_PUBLIC_KEY=pk-lf-local-test \
 *     LANGFUSE_TEST_SECRET_KEY=sk-lf-local-test npx vitest run src/device-capture/langfuse-real.test.ts --silent=false
 *
 * At the end: `docker compose -p lfexport down -v`.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { langfuseProject, listCalls, readCall } from "./langfuse-client.js";
import { createLangfuseSender } from "./langfuse-export.js";
import { turnTraceId } from "./langfuse-trace.js";
import { DeviceCaptureService, type CaptureRow, type CaptureTurnMark } from "./service.js";
import { DeviceCaptureStore } from "./store.js";
import { httpRequest, httpResponse, sse, wsFramesShared } from "./test-support.js";

const HOST = process.env.LANGFUSE_TEST_URL ?? "";
const PUBLIC_KEY = process.env.LANGFUSE_TEST_PUBLIC_KEY ?? "";
const SECRET_KEY = process.env.LANGFUSE_TEST_SECRET_KEY ?? "";
const CONNECTION = { host: HOST, publicKey: PUBLIC_KEY, secretKey: SECRET_KEY };

/** Langfuse stays up between runs and ids come from the device and the session, so old data must not answer for new. */
const RUN = Date.now().toString(36);
const T = Date.now() - 3_600_000;
const FROM = new Date(T - 86_400_000).toISOString();
const MB = 1024 * 1024;
const CASE_MS = 300_000;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const bytes = (s: string) => Buffer.byteLength(s);
const iso = (ms: number) => new Date(ms).toISOString();

/** What the running case compared. */
const tally = { calls: 0, bytes: 0 };
/** The text must be the same byte for byte; a hash keeps a failure message short. */
function same(actual: unknown, expected: string, what: string): void {
  expect(typeof actual, what).toBe("string");
  expect([bytes(actual as string), sha(actual as string)], what).toEqual([bytes(expected), sha(expected)]);
  tally.bytes += bytes(expected);
}

interface Observation {
  id: string;
  traceId: string;
  type: string;
  name: string;
  parentObservationId: string | null;
  startTime: string;
  endTime: string;
  userId: string | null;
  sessionId: string | null;
  input: string | null;
  output: string | null;
  model: string | null;
  usageDetails: Record<string, number>;
  metadata: Record<string, unknown>;
  traceName: string | null;
  tags: string[];
}

type SentSpan = { spanId: string; attributes: { key: string; value: { stringValue?: string } }[] };

async function observations(sessionId: string): Promise<Observation[]> {
  const out: Observation[] = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ sessionId, fromStartTime: FROM, fields: "core,basic,io,usage,model,metadata,trace_context", limit: "20", ...(cursor ? { cursor } : {}) });
    const res = await fetch(`${HOST}/api/public/v2/observations?${query}`, {
      headers: { authorization: `Basic ${Buffer.from(`${PUBLIC_KEY}:${SECRET_KEY}`).toString("base64")}` },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Observation[]; meta?: { cursor?: string } };
    out.push(...body.data);
    cursor = body.meta?.cursor ?? "";
  } while (cursor);
  return out;
}

/**
 * Waits until `there` holds, then reads once more a few seconds later: the same ids must be there. Each case that sends
 * only once checks the number of rows too.
 */
async function stored(sessionId: string, there: (all: Observation[]) => boolean): Promise<Observation[]> {
  const deadline = Date.now() + 90_000;
  let first = await observations(sessionId);
  while (!there(first) && Date.now() < deadline) {
    await sleep(1000);
    first = await observations(sessionId);
  }
  await sleep(5000);
  const second = await observations(sessionId);
  expect(there(second), `observations of ${sessionId}: ${second.length}`).toBe(true);
  expect(ids(second)).toEqual(ids(first));
  return second;
}

/**
 * One copy of each id, the one that ended later. A span that is sent again is stored two times until Langfuse merges its
 * tables in the background, so after a second send the number of rows cannot be checked.
 */
const byId = (all: Observation[]) => [...new Map(all.toSorted((a, b) => a.endTime.localeCompare(b.endTime)).map((o) => [o.id, o])).values()];
const ids = (all: Observation[]) => byId(all).map((o) => o.id).sort();

const generations = (all: Observation[]) => all.filter((o) => o.type === "GENERATION").sort((a, b) => a.startTime.localeCompare(b.startTime));
const roots = (all: Observation[]) => all.filter((o) => o.type === "SPAN").sort((a, b) => a.startTime.localeCompare(b.startTime));

const open: (() => void)[] = [];

/** One Core with its own device, user and session, and a connection for `team-a` only. */
function core(name: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "lf-real-"));
  const file = path.join(dir, "metadata.db");
  let store: DeviceCaptureStore;
  const device = { deviceId: `d-${name}-${RUN}`, userId: `u-${name}-${RUN}` };
  const sessionId = `s-${name}-${RUN}`;
  const h = {
    device,
    sessionId,
    now: Date.now(),
    posts: 0,
    /** For each POST the traces of which its body holds a span, with the ids of those spans. */
    sent: [] as Map<string, string[]>[],
    /** The bodies that Langfuse took, as they were posted. */
    accepted: [] as Buffer[],
    /** Runs before each POST; a throw is the connection that breaks, a promise that stays open is a POST that never ends. */
    beforePost: undefined as ((n: number) => unknown) | undefined,
    service: undefined as unknown as DeviceCaptureService,
    restart: undefined as unknown as () => void,
    async ingest(rows: CaptureRow[], turns: CaptureTurnMark[] = []): Promise<void> {
      const from = rows[0]!.seq;
      const to = rows.at(-1)!.seq;
      await h.service.ingest(device, { batch_id: `b-${from}-${to}`, stream_id: "stream-1", from_seq: from, to_seq: to, rows, turns }, { userKey: "k", serviceId: "default" });
      await h.service.settle();
    },
    mark(turnId: string, endSeq: number, over: Partial<CaptureTurnMark> = {}): CaptureTurnMark {
      return { turn_id: turnId, session_id: sessionId, tool: "claude", key: { agent: "ag", pid: null }, end_seq: endSeq, ended_at: T + endSeq * 1000, injected: null, ...over };
    },
    async export(): Promise<void> {
      await h.service.exportPass();
      await h.service.settle();
    },
    turn(turnId: string): { team: string | null; done: number; tries: number } {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const r = db.prepare("SELECT team_id AS team, langfuse_done AS done, langfuse_tries AS tries FROM device_capture_turns WHERE turn_id = ?").get(turnId) as { team: string | null; done: number; tries: number };
        return { team: r.team, done: Number(r.done), tries: Number(r.tries) };
      } finally {
        db.close();
      }
    },
  };
  const sender = createLangfuseSender({ enabled: true, ...CONNECTION }, async (url, init) => {
    const post = init?.method === "POST";
    if (post) {
      h.posts += 1;
      const spans = (JSON.parse(gunzipSync(init.body as Buffer).toString()) as { resourceSpans: { scopeSpans: { spans: { traceId: string; spanId: string }[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans;
      const traces = new Map<string, string[]>();
      for (const span of spans) traces.set(span.traceId, [...(traces.get(span.traceId) ?? []), span.spanId]);
      h.sent.push(traces);
      await h.beforePost?.(h.posts);
    }
    const res = await fetch(url, init);
    if (post && res.ok) h.accepted.push(init.body as Buffer);
    return res;
  })!;
  const start = () => {
    store = new DeviceCaptureStore(file);
    store.init();
    h.service = new DeviceCaptureService({
      store,
      sink: { upsert: async () => undefined, deleteIds: async () => undefined },
      checkTask: async ({ claim }) => ({ taskId: claim ?? null, teamId: claim ?? null, refused: false }),
      resolveIdentity: async (_userId, taskTeamId) => {
        const teamId = taskTeamId ?? "team-a";
        return { teamId, identity: { teamId, agentId: "agent-1", taskId: "default" }, reason: null };
      },
      langfuseTeams: async () => [{ teamId: "team-a", sender }],
      now: () => h.now,
      log: { info: () => {}, warn: () => {} },
    });
  };
  start();
  /** A Core that starts again on the same files; what the one before had in hand is gone. */
  h.restart = () => {
    h.service.stop();
    store.close();
    start();
  };
  open.push(() => {
    h.service.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return h;
}

/** One HTTP exchange as the recorder writes it: a request row at `t` and a response row 5 ms later. */
function exchange(seq: number, t: number, request: string | Buffer, response: string, o: { chunk?: boolean } = {}): [CaptureRow, CaptureRow] {
  const base = { ex: `e${seq}`, tool: "claude" as const, agent: "ag", pid: null };
  return [
    { ...base, seq, t, kind: "req", raw: httpRequest("/v1/messages", null, {}, Buffer.from(request)).toString("base64") },
    { ...base, seq: seq + 1, t: t + 5, kind: "res", status: 200, raw: httpResponse(200, response, o).toString("base64") },
  ];
}

const body = (text: string) => JSON.stringify({ model: "claude-test", max_tokens: 100, stream: true, messages: [{ role: "user", content: [{ type: "text", text }] }] });

function once<R>(make: () => Promise<R>): () => Promise<R> {
  let made: Promise<R> | undefined;
  return () => (made ??= make());
}

/** A turn of one Anthropic stream. The reader case reads it again. */
const streamTurn = once(async () => {
  const h = core("stream");
  const request = body("what is a pelican?");
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const response =
    event("message_start", { message: { id: "m", role: "assistant", content: [], usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } }) +
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "A big bird." } }) +
    event("message_delta", { usage: { output_tokens: 25 } }) +
    event("message_stop", {});
  await h.ingest(exchange(1, T, request, response, { chunk: true }), [h.mark("t1", 2)]);
  await h.export();
  return { h, request, response, all: await stored(h.sessionId, (a) => a.length >= 2) };
});

const CALLS = 44;
/** Calls of different texts, together over 10 MB, so that they go up in several bodies. */
const manyCalls = () =>
  Array.from({ length: CALLS }, (_, i) => ({
    t: T + i * 1000,
    request: body(`call ${i} ${`đường ${i} Việt, `.repeat(15_000)}`),
    response: `data: {"answer":${i},"text":"${"trả lời ".repeat(200)}"}\n\n`,
  }));

/** One turn of `manyCalls`, uploaded in several batches. The mark comes with the last one. */
async function uploadMany(h: ReturnType<typeof core>) {
  const calls = manyCalls();
  expect(calls.reduce((n, c) => n + bytes(c.request) + bytes(c.response), 0)).toBeGreaterThan(10 * MB);
  const rows = calls.flatMap((c, i) => exchange(1 + 2 * i, c.t, c.request, c.response));
  for (let i = 0; i < rows.length; i += 16) {
    const part = rows.slice(i, i + 16);
    await h.ingest(part, part.at(-1)!.seq === rows.length ? [h.mark("t1", rows.length)] : []);
  }
  return calls;
}

/** Every call once, with its own texts and times, in the order of the calls, under the one root of one trace. */
function expectAllCalls(all: Observation[], calls: ReturnType<typeof manyCalls>): void {
  const gens = generations(all);
  expect(roots(all)).toHaveLength(1);
  expect(gens).toHaveLength(calls.length);
  expect(all).toHaveLength(calls.length + 1);
  expect(ids(all)).toHaveLength(all.length);
  expect(new Set(all.map((o) => o.traceId)).size).toBe(1);
  calls.forEach((c, i) => {
    const gen = gens[i]!;
    expect([gen.startTime, gen.endTime], `call ${i}`).toEqual([iso(c.t), iso(c.t + 5)]);
    expect(gen.parentObservationId).toBe(roots(all)[0]!.id);
    same(gen.input, c.request, `input of call ${i}`);
    same(gen.output, c.response, `output of call ${i}`);
    tally.calls += 1;
  });
}

/** A turn of many calls in several bodies. The reader case reads it again. */
const largeTurn = once(async () => {
  const h = core("large");
  const calls = await uploadMany(h);
  await h.export();
  return { h, calls, all: await stored(h.sessionId, (a) => a.length >= CALLS + 1) };
});

describe.skipIf(!HOST || !PUBLIC_KEY || !SECRET_KEY)("the export against a real Langfuse", () => {
  // Both checks before the first write: a live Langfuse must never get test data, not through a port forward either.
  beforeAll(async () => {
    if (new URL(HOST).hostname !== "127.0.0.1") throw new Error("LANGFUSE_TEST_URL must be on 127.0.0.1");
    const project = await langfuseProject(CONNECTION);
    if (project.name !== "agent-memory-export-test") throw new Error("the keys are not those of the project agent-memory-export-test");
  });
  beforeEach(() => Object.assign(tally, { calls: 0, bytes: 0 }));
  afterEach((ctx) => console.log(`${ctx.task.name}: calls=${tally.calls} bytes=${tally.bytes}`));
  afterAll(() => {
    for (const close of open.splice(0)) close();
  });

  it("an Anthropic stream over HTTP is one trace with its texts, model and usage", async () => {
    const { h, request, response, all } = await streamTurn();
    expect(all).toHaveLength(2);
    const [root] = roots(all);
    const [gen] = generations(all);
    expect(new Set(all.map((o) => o.traceId)).size).toBe(1);
    for (const o of all) expect([o.userId, o.sessionId]).toEqual([h.device.userId, h.sessionId]);
    expect([root!.name, root!.parentObservationId, root!.traceName, root!.tags]).toEqual(["device-turn", null, "device-turn", ["claude"]]);
    expect(gen!.parentObservationId).toBe(root!.id);
    expect([gen!.startTime, gen!.endTime]).toEqual([iso(T), iso(T + 5)]);
    same(gen!.input, request, "input of the generation");
    same(gen!.output, response, "output of the generation");
    expect(gen!.model).toBe("claude-test");
    expect(gen!.usageDetails).toEqual({ input: 10, output: 25, total: 125, cache_read_input_tokens: 90 });
    // Langfuse 4.98.0 does not store the trace input and output in its events-only mode, so those of the root are not checked.
    // The turn ended at the time of its mark, after its last row.
    expect([root!.startTime, root!.endTime]).toEqual([iso(T), iso(T + 2000)]);
    tally.calls += 1;
  }, CASE_MS);

  it("two turns of a Codex socket with one deflate context are two traces with their own messages", async () => {
    const h = core("socket");
    const item = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    const create = (...items: unknown[]) => JSON.stringify({ type: "response.create", model: "gpt-test", input: items });
    const answer = (text: string) =>
      [
        { type: "response.created", response: { id: "r" } },
        { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
        { type: "response.completed", response: { id: "r", usage: { input_tokens: 7, output_tokens: 3 } } },
      ].map((e) => JSON.stringify(e));
    const first = "what is the plan for the quarterly report of the northern region?";
    const asked = [create(item(first)), create(item(first), item("and the southern region?"))];
    const answered = [answer("The northern region plan is a long document."), answer("The southern region plan is like the northern plan.")];
    const c2s = await wsFramesShared(asked, { masked: true });
    const s2c = await wsFramesShared(answered.flat(), { masked: false });
    const base = { ex: "sock", tool: "codex" as const, agent: "ag", pid: null };
    const frame = (seq: number, dir: "c2s" | "s2c", raw: Buffer): CaptureRow => ({ ...base, seq, t: T + seq, kind: "ws-frame", dir, raw: raw.toString("base64") });
    const upgrade = Buffer.from("HTTP/1.1 101 x\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n").toString("base64");
    await h.ingest([{ ...base, seq: 1, t: T, kind: "open" }, { ...base, seq: 2, t: T, kind: "ws-open", req: "", res: upgrade }, frame(3, "c2s", c2s[0]!), ...s2c.slice(0, 3).map((f, i) => frame(4 + i, "s2c", f))], [h.mark("t1", 6, { tool: "codex" })]);
    await h.ingest([frame(7, "c2s", c2s[1]!), ...s2c.slice(3).map((f, i) => frame(8 + i, "s2c", f))], [h.mark("t2", 10, { tool: "codex" })]);
    await h.export();

    const all = await stored(h.sessionId, (a) => a.length >= 4);
    expect(all).toHaveLength(4);
    expect(generations(all)).toHaveLength(2);
    expect(new Set(all.map((o) => o.traceId)).size).toBe(2);
    ["t1", "t2"].forEach((turn, i) => {
      // Told apart by the turn of the root: with one deflate context both calls can have the start time of the socket.
      const root = roots(all).find((r) => r.metadata.turnId === turn)!;
      const gen = generations(all).find((g) => g.traceId === root.traceId)!;
      expect(gen.parentObservationId).toBe(root.id);
      // Only the rows of the turn count, not the earlier ones that are read for the deflate context.
      const [from, to] = [[T, T + 6], [T + 7, T + 10]][i]!;
      expect([gen.startTime, gen.endTime], `times of ${turn}`).toEqual([iso(from!), iso(to!)]);
      expect([root.startTime, root.endTime], `times of the root of ${turn}`).toEqual([iso(from!), iso(T + [6, 10][i]! * 1000)]);
      same(gen.input, asked[i]!, `input of turn ${i + 1}`);
      // Several messages of one side go up as a JSON array of the messages as they were received.
      same(gen.output, `[${answered[i]!.join(",")}]`, `output of turn ${i + 1}`);
      expect(gen.model).toBe("gpt-test");
      expect(gen.usageDetails).toEqual({ input: 7, output: 3, total: 10 });
      tally.calls += 1;
    });
  }, CASE_MS);

  it("accented text and emoji stay the same, and a body that is not UTF-8 is base64 with its mark", async () => {
    const h = core("text");
    // Composed and decomposed accents: neither may be normalised.
    const request = body("Tiếng Việt, Tie\u0302\u0301ng Vie\u0323\u0302t, ñ ü 漢字 👋 👨‍👩‍👧 🇻🇳 \u2028 \"quoted\" \\ \t \u0001");
    const response = "data: {\"text\":\"đã nhận 🚀 e\u0301 é\"}\n\n";
    const binary = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 7 + 255) % 256));
    await h.ingest([...exchange(1, T, request, response), ...exchange(3, T + 1000, binary, "ok")], [h.mark("t1", 4)]);
    await h.export();

    const all = await stored(h.sessionId, (a) => a.length >= 3);
    expect(all).toHaveLength(3);
    const [plain, packed] = generations(all);
    same(plain!.input, request, "accented input");
    same(plain!.output, response, "accented output");
    expect(plain!.metadata.encoding).toBeUndefined();
    same(packed!.input, binary.toString("base64"), "base64 input");
    same(packed!.output, "ok", "output of the binary call");
    expect(packed!.metadata.encoding).toBe("base64");
    tally.calls += 2;
  }, CASE_MS);

  it("a turn of many calls over several bodies has every call once, in order", async () => {
    const { h, calls, all } = await largeTurn();
    expect(h.posts).toBeGreaterThanOrEqual(3);
    expect(h.turn("t1")).toEqual({ team: "team-a", done: 1, tries: 0 });
    expectAllCalls(all, calls);
  }, CASE_MS);

  it("a call over the limit of a body is marked as cut and keeps the start and the end of its texts", async () => {
    const h = core("cut");
    const request = body(`start of the request ${"đường dài 🚀 ".repeat(300_000)} end of the request`);
    const response = `data: start of the answer ${"trả lời dài ".repeat(200_000)} end of the answer\n\n`;
    await h.ingest(exchange(1, T, request, response), [h.mark("t1", 2)]);
    await h.export();

    const all = await stored(h.sessionId, (a) => a.length >= 2);
    expect(all).toHaveLength(2);
    const [gen] = generations(all);
    // Langfuse gives the text "true" back as a boolean.
    expect(String(gen!.metadata.cut)).toBe("true");
    for (const [side, original] of [["input", request], ["output", response]] as const) {
      const kept = gen![side]!;
      const note = /\n\[\.\.\. (\d+) bytes left out of (\d+) \.\.\.\]\n/.exec(kept);
      expect(note, side).not.toBeNull();
      const head = kept.slice(0, note!.index);
      const tail = kept.slice(note!.index + note![0].length);
      // Both ends are a real part of the text, not a few characters.
      expect(Math.min(bytes(head), bytes(tail))).toBeGreaterThan(MB / 2);
      same(head, original.slice(0, head.length), `start of the ${side}`);
      same(tail, original.slice(-tail.length), `end of the ${side}`);
      expect([Number(note![1]), Number(note![2])]).toEqual([bytes(original) - bytes(head) - bytes(tail), bytes(original)]);
      expect(String(gen!.metadata[`${side}_bytes`])).toBe(String(bytes(original)));
    }
    tally.calls += 1;
  }, CASE_MS);

  it("a connection that breaks after the first body leaves no call twice and none out after the next send", async () => {
    const h = core("break");
    const done: number[] = [];
    h.beforePost = (n) => {
      if (n === 2) throw new TypeError("the connection broke");
    };
    const calls = await uploadMany(h);
    expect(h.posts).toBe(2);
    expect(h.turn("t1")).toEqual({ team: "team-a", done: 0, tries: 1 });
    // The first body must be in Langfuse before the second send, or the two sends would not meet.
    const part = await stored(h.sessionId, (a) => a.length > 0);
    expect(part.length).toBeLessThan(CALLS);
    expect(roots(part)).toHaveLength(0);

    h.beforePost = () => done.push(h.turn("t1").done);
    h.now += 600_000;
    await h.export();
    expect(done.length).toBeGreaterThanOrEqual(3);
    expect(done.every((d) => d === 0)).toBe(true);
    expect(h.turn("t1")).toEqual({ team: "team-a", done: 1, tries: 1 });
    expectAllCalls(byId(await stored(h.sessionId, (a) => ids(a).length >= CALLS + 1)), calls);
  }, CASE_MS);

  it("a turn that is sent again for a late reply stays one trace and gets the new version", async () => {
    const h = core("late");
    const request = [body("first question"), body("second question")];
    const response = ["data: first answer\n\n", "data: the late answer\n\n"];
    const [req1, res1] = exchange(1, T, request[0]!, response[0]!);
    const [req2, res2] = exchange(3, T + 1000, request[1]!, response[1]!);
    await h.ingest([req1, res1, req2], [h.mark("t1", 3)]);
    await h.export();
    const before = await stored(h.sessionId, (a) => a.length >= 3);
    expect(before).toHaveLength(3);
    expect(generations(before)[1]!.output).toBeNull();
    const taken = h.accepted.length;

    await h.ingest([res2]);
    await h.export();
    // While Langfuse holds both copies it gives the text of one of them, not always the new one, for both rows, in a list
    // and by id. The end time is that of each copy: it shows that the new version is there.
    const [end1, end2] = [iso(T + 5), iso(T + 1005)];
    const all = await stored(h.sessionId, (a) => generations(a).some((g) => g.endTime === end2));
    expect(ids(all)).toEqual(ids(before));
    expect(new Set(all.map((o) => o.traceId)).size).toBe(1);
    const late = generations(before)[1]!.id;
    expect(byId(all).find((o) => o.id === late)!.endTime).toBe(end2);
    for (const gen of generations(all)) {
      const i = gen.id === late ? 1 : 0;
      same(gen.input, request[i]!, `input of call ${i + 1}`);
      if (i === 0 || gen.output !== null) same(gen.output, response[i]!, `output of call ${i + 1}`);
    }
    // The read may show the old text, so the reply is also checked in what the second send gave to Langfuse.
    const spans = h.accepted.slice(taken).flatMap((b) => JSON.parse(gunzipSync(b).toString("utf8")).resourceSpans[0].scopeSpans[0].spans as SentSpan[]);
    const outputs = spans.filter((s) => s.spanId === late).map((s) => s.attributes.find((a) => a.key === "langfuse.observation.output")?.value.stringValue);
    expect(outputs, "output of the late call in the second send").toHaveLength(1);
    same(outputs[0], response[1]!, "output of the late call in the second send");
    tally.calls += 2;
    // The reader of the Panel gives each call once, with the later end time.
    const { calls } = await listCalls(CONNECTION, { sessionId: h.sessionId, userId: h.device.userId, fromStartTime: FROM });
    expect(calls.map((c) => c.id).sort()).toEqual(ids(before).filter((id) => generations(before).some((g) => g.id === id)));
    expect(calls.map((c) => c.ended_at)).toEqual([end2, end1]);
  }, CASE_MS);

  it("all turns of a session arrive, and nothing of a team without a connection", async () => {
    const h = core("teams");
    const turns = ["b1", "a1", "a2", "b2", "a3"];
    // The first turn of the stream is of the other team, so that a turn that waits does not pass for one that is kept back.
    for (const [i, turn] of turns.entries()) {
      const seq = 1 + 2 * i;
      await h.ingest(exchange(seq, T + i * 1000, body(`question of ${turn}`), `data: answer of ${turn}\n\n`), [h.mark(turn, seq + 1, turn.startsWith("b") ? { task_id: "team-b" } : {})]);
    }
    await h.export();

    const all = await stored(h.sessionId, (a) => a.length >= 6);
    expect(all).toHaveLength(6);
    const gens = generations(all);
    expect(new Set(all.map((o) => o.traceId)).size).toBe(3);
    ["a1", "a2", "a3"].forEach((turn, i) => {
      same(gens[i]!.input, body(`question of ${turn}`), `input of ${turn}`);
      same(gens[i]!.output, `data: answer of ${turn}\n\n`, `output of ${turn}`);
      expect(gens[i]!.sessionId).toBe(h.sessionId);
      tally.calls += 1;
    });
    expect(JSON.stringify(all)).not.toMatch(/of b[12]/);
    for (const turn of ["b1", "b2"]) expect(h.turn(turn)).toEqual({ team: "team-b", done: 0, tries: 0 });
  }, CASE_MS);

  /** A turn of `calls` calls of about one MiB each, from row `seq` on, uploaded with its mark. */
  async function uploadTurn(h: ReturnType<typeof core>, turn: string, seq: number, count: number) {
    const calls = Array.from({ length: count }, (_, i) => ({
      t: T + (seq + 2 * i) * 1000,
      request: body(`${turn} call ${i} ${`đường ${i} Việt, `.repeat(50_000)}`),
      response: `data: {"turn":"${turn}","answer":${i}}\n\n`,
    }));
    const rows = calls.flatMap((c, i) => exchange(seq + 2 * i, c.t, c.request, c.response));
    for (let i = 0; i < rows.length; i += 8) {
      const part = rows.slice(i, i + 8);
      await h.ingest(part, part.at(-1)!.seq === rows.at(-1)!.seq ? [h.mark(turn, rows.at(-1)!.seq)] : []);
    }
    return { calls, end: rows.at(-1)!.seq };
  }

  const traceOf = (h: ReturnType<typeof core>, turn: string) => turnTraceId({ deviceId: h.device.deviceId, streamId: "stream-1", sessionId: h.sessionId, turnId: turn });

  /** Uploads with the export off, so that the turns wait and go up together. */
  async function waiting(h: ReturnType<typeof core>, upload: () => Promise<void>): Promise<void> {
    const service = h.service as unknown as { exportPass(): Promise<void> };
    const pass = service.exportPass;
    service.exportPass = async () => {};
    await upload();
    service.exportPass = pass;
  }

  /** The turn as Langfuse holds it: its own trace with one root, and every call once with its texts. */
  function expectTurn(h: ReturnType<typeof core>, all: Observation[], turn: string, calls: { request: string; response: string }[]): void {
    const own = all.filter((o) => o.traceId === traceOf(h, turn));
    expect(roots(own).map((r) => r.metadata.turnId), `root of ${turn}`).toEqual([turn]);
    const gens = generations(own);
    expect(gens).toHaveLength(calls.length);
    calls.forEach((c, i) => {
      expect(gens[i]!.parentObservationId).toBe(roots(own)[0]!.id);
      same(gens[i]!.input, c.request, `input of call ${i} of ${turn}`);
      same(gens[i]!.output, c.response, `output of call ${i} of ${turn}`);
      tally.calls += 1;
    });
  }

  it("several turns of a session go up in one body, each with its own trace", async () => {
    const h = core("batch");
    const turns = ["t1", "t2", "t3"];
    await waiting(h, async () => {
      for (const [i, turn] of turns.entries()) await h.ingest(exchange(1 + 2 * i, T + i * 1000, body(`question of ${turn}`), `data: answer of ${turn}\n\n`), [h.mark(turn, 2 + 2 * i)]);
    });
    await h.export();
    expect(h.posts).toBe(1);
    const all = await stored(h.sessionId, (a) => a.length >= 6);
    expect(all).toHaveLength(6);
    expect(new Set(all.map((o) => o.traceId)).size).toBe(3);
    for (const turn of turns) {
      expectTurn(h, all, turn, [{ request: body(`question of ${turn}`), response: `data: answer of ${turn}\n\n` }]);
      expect(h.turn(turn)).toEqual({ team: "team-a", done: 1, tries: 0 });
    }
  }, CASE_MS);

  it("a turn of 120 MB, divided over batches, has every call once in one trace and is marked after its last body", async () => {
    const h = core("huge");
    let calls: Awaited<ReturnType<typeof uploadTurn>>["calls"] = [];
    await waiting(h, async () => void ({ calls } = await uploadTurn(h, "t1", 1, 120)));
    expect(calls.reduce((n, c) => n + bytes(c.request), 0)).toBeGreaterThan(100 * MB);
    const done: number[] = [];
    h.beforePost = () => void done.push(h.turn("t1").done);
    await h.export();
    expect(h.posts).toBeGreaterThanOrEqual(30);
    expect(done.every((d) => d === 0)).toBe(true);
    expect(h.turn("t1")).toEqual({ team: "team-a", done: 1, tries: 0 });

    const all = await stored(h.sessionId, (a) => a.length >= 121);
    expect(all).toHaveLength(121);
    expect(ids(all)).toHaveLength(121);
    expect(new Set(all.map((o) => o.traceId)).size).toBe(1);
    expectTurn(h, all, "t1", calls);
  }, 3 * CASE_MS);

  it("after a stop between two bodies of a batch, the turns that are not marked go up again under the same ids", async () => {
    const h = core("stop");
    const turns: { turn: string; calls: Awaited<ReturnType<typeof uploadTurn>>["calls"] }[] = [];
    await waiting(h, async () => {
      let seq = 1;
      // A is small enough to share the first body with the start of B.
      for (const [turn, count] of [["A", 1], ["B", 3], ["C", 3]] as const) {
        const { calls, end } = await uploadTurn(h, turn, seq, count);
        turns.push({ turn, calls });
        seq = end + 1;
      }
    });
    let reached!: () => void;
    const atSecond = new Promise<void>((r) => (reached = r));
    // The first Core never gets past its second POST.
    h.beforePost = (n) => (n === 2 ? (reached(), new Promise<void>(() => {})) : undefined);
    void h.service.exportPass();
    await atSecond;
    expect(["A", "B", "C"].map((t) => h.turn(t).done)).toEqual([1, 0, 0]);
    const first = h.sent.slice(0, 1);
    h.beforePost = undefined;
    h.restart();
    await h.export();

    const again = h.sent.slice(2);
    expect(again.some((post) => post.has(traceOf(h, "A")))).toBe(false);
    const spansOf = (posts: typeof again, turn: string) => posts.flatMap((post) => post.get(traceOf(h, turn)) ?? []);
    expect(spansOf(first, "B").length).toBeGreaterThan(0);
    expect(spansOf(again, "B")).toEqual(expect.arrayContaining(spansOf(first, "B")));
    expect(["A", "B", "C"].map((t) => h.turn(t))).toEqual(Array(3).fill({ team: "team-a", done: 1, tries: 0 }));

    // Seven calls and the roots of three turns.
    const all = byId(await stored(h.sessionId, (a) => ids(a).length >= 10));
    expect(all).toHaveLength(10);
    for (const { turn, calls } of turns) expectTurn(h, all, turn, calls);
  }, CASE_MS);

  it("the reader of the Panel gives the same calls and texts", async () => {
    const stream = await streamTurn();
    const large = await largeTurn();
    const cases = [
      { turn: stream, calls: [{ t: T, request: stream.request, response: stream.response }], model: "claude-test", tokens: [100, 25] },
      { turn: large, calls: large.calls, model: "claude-test", tokens: [0, 0] },
    ];
    for (const { turn, calls, model, tokens } of cases) {
      const listed = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof listCalls>> = await listCalls(CONNECTION, { sessionId: turn.h.sessionId, userId: turn.h.device.userId, fromStartTime: FROM, ...(cursor ? { cursor } : {}) });
        listed.push(...page.calls);
        cursor = page.cursor;
      } while (cursor);
      // Newest first.
      expect(listed.map((c) => c.started_at)).toEqual(calls.map((c) => iso(c.t)).reverse());
      expect(listed.map((c) => c.id).sort()).toEqual(generations(turn.all).map((g) => g.id).sort());
      for (const [i, call] of listed.reverse().entries()) {
        expect([call.trace_id, call.ended_at, call.model, call.input_tokens, call.output_tokens]).toEqual([generations(turn.all)[i]!.traceId, iso(calls[i]!.t + 5), model, ...tokens]);
        const read = await readCall(CONNECTION, { traceId: call.trace_id, id: call.id });
        expect([read?.id, read?.traceId, read?.cut]).toEqual([call.id, call.trace_id, false]);
        same(read!.request, calls[i]!.request, `request of call ${i}`);
        same(read!.response, calls[i]!.response, `response of call ${i}`);
        tally.calls += 1;
      }
    }
  }, CASE_MS);
});
