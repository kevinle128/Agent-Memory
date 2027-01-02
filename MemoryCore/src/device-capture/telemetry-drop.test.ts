/** The telemetry and the usage reports of a coding tool are dropped on receipt: their numbers are held by small rows, and no reader shows them. */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { groupByExchange } from "./langfuse-trace.js";
import { READ_ALL } from "./read-access.js";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark, type L0Sink } from "./service.js";
import { rig } from "./sessions-test-support.js";
import { DeviceCaptureStore } from "./store.js";
import { captureFrame, claudeExchangeRows, httpRequest, httpResponse, oneTeam, sse } from "./test-support.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const A = { deviceId: "dev-a", userId: "user-a" };
const CALLER = { userKey: "k", serviceId: "default" };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "dct-"));
  dirs.push(dir);
  const store = new DeviceCaptureStore(path.join(dir, "metadata.db"));
  store.init();
  const sink: L0Sink = { upsert: async () => undefined, deleteIds: async () => undefined };
  const sent: unknown[] = [];
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    now: () => T0,
    log: { info: () => undefined, warn: () => undefined },
    langfuseTeams: oneTeam({ send: async (json) => (sent.push(JSON.parse(json)), { outcome: "sent" }) }),
  });
  const rows = () =>
    (store.connection().prepare("SELECT body FROM device_capture_rows ORDER BY seq").all() as { body: Uint8Array }[]).map((r) => JSON.parse(gunzipSync(r.body).toString("utf8")) as CaptureRow);
  const gaps = () => store.connection().prepare("SELECT * FROM device_capture_gaps").all();
  return { service, store, sent, rows, gaps };
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const signed = (rows: CaptureRow[]) => rows.map((r) => ({ ...r, d: sha(JSON.stringify(r)) }));

type Report = { name: string; tool: "claude" | "codex"; host?: string; path: string };
const CLAUDE: Report = { name: "Claude", tool: "claude", host: "api.anthropic.com", path: "/api/event_logging/v2/batch?x=1" };
const CODEX: Report = { name: "Codex", tool: "codex", path: "/backend-api/codex/analytics-events/events" };
const REPORTS = [CLAUDE, CODEX, { ...CODEX, name: "Codex, with a query", path: `${CODEX.path}?x=1` }];

/** The rows of one report exchange: the request and its reply. */
function telemetry(seq: number, { tool, host, path }: Report = CLAUDE): CaptureRow[] {
  const base = { ex: "tel", tool, agent: "ag1", pid: null };
  return signed([
    { ...base, seq, t: T0 + 500, kind: "req", ...(host ? { host } : {}), raw: httpRequest(path, { events: [] }).toString("base64") },
    { ...base, seq: seq + 1, t: T0 + 900, kind: "res", status: 200, raw: httpResponse(200, "{}", { type: "application/json" }).toString("base64") },
  ]);
}
const model = (seq: number, ex?: string) => signed(claudeExchangeRows(seq, "ag1", "question", "answer", T0, ex) as CaptureRow[]);

/** The rows of one model call of Codex over HTTP. */
function codexModel(seq: number, ex = `e${seq}`): CaptureRow[] {
  const base = { ex, tool: "codex" as const, agent: "ag1", pid: null };
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "question" }] }];
  const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] };
  const reply = sse({ type: "response.output_item.done", item }, { type: "response.completed" });
  return signed([
    { ...base, seq, t: T0, kind: "open" },
    { ...base, seq: seq + 1, t: T0, kind: "req", raw: httpRequest("/backend-api/codex/responses", { model: "m", input }).toString("base64") },
    { ...base, seq: seq + 2, t: T0 + 5, kind: "res", status: 200, raw: httpResponse(200, reply).toString("base64") },
  ]);
}

const small = (r: CaptureRow) => ({ seq: r.seq, t: r.t, kind: "dropped", ex: r.ex, tool: r.tool, ...(r.host ? { host: r.host } : {}), agent: r.agent, pid: r.pid, d: r.d, reason: "telemetry", of: r.kind });

const mark = (endSeq: number, tool: Report["tool"] = "claude"): CaptureTurnMark => ({ turn_id: "t1", session_id: "sess-1", tool, key: { agent: "ag1", pid: null }, end_seq: endSeq, ended_at: T0 + 1000, injected: null });
const batch = (id: string, rows: CaptureRow[], turns: CaptureTurnMark[] = []): CaptureBatch => ({ batch_id: id, stream_id: "s1", from_seq: rows[0]!.seq, to_seq: rows.at(-1)!.seq, rows, turns });

/** Sends the text of a row up as one part and returns the reference that stands for it in a batch. */
function asParts(h: ReturnType<typeof setup>, row: CaptureRow): CaptureRow {
  const { d, ...rest } = row;
  const text = JSON.stringify(rest);
  const parts = { upload_id: "up-1", sha256: sha(text), size: Buffer.byteLength(text), total: 1 };
  h.service.ingestPart(A, { stream_id: "s1", seq: row.seq, upload_id: "up-1", sha256: parts.sha256, total: 1, index: 0, data: text });
  return { seq: row.seq, d, parts } as unknown as CaptureRow;
}

let requests = 0;
const send = (h: ReturnType<typeof setup>, b: CaptureBatch) => h.service.receiveFrame(A, captureFrame(1, String(++requests).padStart(32, "0"), b), CALLER);

describe.each(REPORTS)("a report of $name on receipt", (report) => {
  it("stores the pair as small rows with no gap, and keeps the model rows whole", async () => {
    const h = setup();
    const rows = [...telemetry(1, report), ...model(3)];
    expect(await send(h, batch("b1", rows))).toMatchObject({ status: 200, data: { through: 5, stored_through: 5, gaps: [] } });
    await h.service.settle();
    expect(h.rows()).toEqual([small(rows[0]!), small(rows[1]!), ...rows.slice(2)]);
    expect(h.gaps()).toEqual([]);
  });

  it("drops a report request that went up as parts, and its reply", async () => {
    const h = setup();
    const [req, res] = telemetry(1, report);
    const rows = [asParts(h, req!), res!, ...model(3)];
    expect(await send(h, batch("b1", rows))).toMatchObject({ status: 200, data: { through: 5, stored_through: 5 } });
    await h.service.settle();
    expect(h.rows().slice(0, 2)).toEqual([small(req!), small(res!)]);
    expect(h.gaps()).toEqual([]);
  });

  it("answers a changed digest of a dropped request as it answers one of any other row", async () => {
    const [telemetryAnswer, modelAnswer] = await Promise.all(
      ([[telemetry(1, report)[0]!, "dropped"], [{ ...model(1)[1]!, seq: 1 }, "req"]] as const).map(async ([req, stored]) => {
        const h = setup();
        await send(h, batch("b1", [req]));
        expect(h.rows()[0]!.kind).toBe(stored);
        expect(await send(h, batch("b2", [req]))).toMatchObject({ status: 200 });
        const changed = { ...req, raw: Buffer.from("POST /api/event_logging/changed HTTP/1.1\r\n\r\n").toString("base64"), d: sha("changed") };
        const { request_id: _, ...answer } = (await send(h, batch("b3", [changed])))!;
        await h.service.settle();
        return answer;
      }),
    );
    expect(telemetryAnswer).toEqual({ type: "capture-result", status: 409, code: "conflict", data: { seq: 1 } });
    expect(telemetryAnswer).toEqual(modelAnswer);
  });

  it("drops the reply that comes in a later batch, and answers the same batch again as a duplicate", async () => {
    const h = setup();
    const [req, res] = telemetry(1, report);
    await send(h, batch("b1", [req!]));
    const second = batch("b2", [res!]);
    expect(await send(h, second)).toMatchObject({ status: 200, data: { duplicate: false, through: 2, stored_through: 2 } });
    expect(await send(h, second)).toMatchObject({ status: 200, data: { duplicate: true, through: 2 } });
    await h.service.settle();
    expect(h.rows()).toEqual([small(req!), small(res!)]);
    expect(h.gaps()).toEqual([]);
  });
});

describe("telemetry on receipt", () => {
  it("stores a model request that went up as parts whole", async () => {
    const h = setup();
    const [open, req, res] = model(1);
    expect(await send(h, batch("b1", [open!, asParts(h, req!), res!]))).toMatchObject({ status: 200, data: { through: 3 } });
    await h.service.settle();
    // The digest travels in the reference, so the stored row is the text that went up.
    const { d: _, ...whole } = req!;
    expect(h.rows()[1]).toEqual(whole);
  });

  it.each([
    ["claude", "GET /api/event_logging/batch"],
    ["claude", "POST /backend-api/codex/analytics-events/events"],
    ["agy", "POST /backend-api/codex/analytics-events/events"],
    ["codex", "GET /backend-api/codex/analytics-events/events"],
    ["codex", "POST /backend-api/codex/analytics-events/events2"],
    ["codex", "POST /backend-api/codex/analytics-events/events/x"],
    ["codex", "POST /backend-api/codex/analytics-events"],
    ["codex", "POST /backend-api/codex/responses"],
    ["codex", "GET /backend-api/codex/models"],
    ["codex", "GET /backend-api/wham/settings/user"],
  ] as const)("keeps the exchange of %s whole: %s", async (tool, line) => {
    const h = setup();
    const base = { ex: "k", tool, agent: "ag1", pid: null };
    const rows = signed([
      { ...base, seq: 1, t: T0, kind: "req", raw: Buffer.from(`${line} HTTP/1.1\r\nhost: example\r\n\r\n`).toString("base64") },
      { ...base, seq: 2, t: T0, kind: "res", status: 200, raw: httpResponse(200, "{}", { type: "application/json" }).toString("base64") },
    ]);
    await send(h, batch("b1", rows));
    await h.service.settle();
    expect(h.rows()).toEqual(rows);
  });

  it.each([
    ["the path with nothing after it", "req", "POST /backend-api/codex/analytics-events/events"],
    ["the path in a row that is not a request", "res", "POST /backend-api/codex/analytics-events/events HTTP/1.1\r\n\r\n"],
  ])("keeps %s", async (_, kind, text) => {
    const h = setup();
    const rows = signed([{ seq: 1, t: T0, kind, ex: "k", tool: "codex", agent: "ag1", pid: null, raw: Buffer.from(text).toString("base64") }]);
    await send(h, batch("b1", rows));
    await h.service.settle();
    expect(h.rows()).toEqual(rows);
  });

  it.each([
    { report: CLAUDE, call: model },
    { report: CODEX, call: codexModel },
  ])("gives the timeline and the Langfuse payload of a turn of $report.name without its report, and exports the small rows", async ({ report, call }) => {
    // The recorder also writes an `open` row for the exchange; it is not a request or a reply, so it stays.
    const open = signed([{ seq: 4, t: T0, kind: "open", ex: "tel", tool: report.tool, agent: "ag1" }]);
    const tel = telemetry(5, report);
    // The same turn with the three numbers held by rows that belong to no exchange.
    const filler = signed([4, 5, 6].map((seq) => ({ seq, t: T0, kind: "open", tool: report.tool, agent: "ag1" })));
    const [dropped, without] = await Promise.all(
      [[...open, ...tel], filler].map(async (extra) => {
        const h = setup();
        await send(h, batch("b1", [...call(1), ...extra], [mark(6, report.tool)]));
        await h.service.settle();
        const turn = h.store.turnsOf("user-a", 1, 0)[0]!;
        const { lines } = await h.service.exportAll("user-a", READ_ALL, { offset: 0 });
        return { items: h.store.itemsOf(turn), sent: h.sent, lines: lines.join("\n") };
      }),
    );
    expect(dropped!.sent).toHaveLength(1);
    expect(dropped!.sent).toEqual(without!.sent);
    // The model call is in it: only its request holds this word.
    expect(JSON.stringify(dropped!.sent)).toContain("question");
    expect(dropped!.items).toEqual(without!.items);
    for (const r of tel) expect(dropped!.lines).toContain(JSON.stringify(small(r)));
    expect(dropped!.lines).not.toContain(tel[0]!.raw);
    // A reader that groups rows never sees an exchange of dropped rows.
    expect(groupByExchange([small(tel[0]!), small(tel[1]!)] as CaptureRow[])).toEqual([]);
  });
});

/** The rows under the numbers they have in this order. */
const inOrder = (rows: CaptureRow[]) => signed(rows.map(({ d: _, ...row }, i) => ({ ...row, seq: i + 1 })));

/** Sends the rows of the batches under the numbers they have in this order, and returns them. */
async function sendAll(h: ReturnType<typeof setup>, batches: CaptureRow[][]): Promise<CaptureRow[]> {
  const rows = inOrder(batches.flat());
  let from = 0;
  for (const [i, b] of batches.entries()) expect(await send(h, batch(`b${i}`, rows.slice(from, (from += b.length))))).toMatchObject({ status: 200 });
  await h.service.settle();
  return rows;
}

// The recorder makes an exchange id from a few random bytes and a counter, so a model call can get the id of a report.
describe.each([
  { report: CLAUDE, call: model },
  { report: CODEX, call: codexModel },
])("a report and a model call of $report.name under one exchange id", ({ report, call }) => {
  const [R, r] = telemetry(1, report) as [CaptureRow, CaptureRow];
  const [o, q, s] = call(1, "tel") as [CaptureRow, CaptureRow, CaptureRow];

  it.each([
    ["the report first, all in one batch", [[R, r, o, q, s]]],
    ["the report first, the model call in a second batch", [[R, r], [o, q, s]]],
    ["the report first, the model reply alone in the last batch", [[R, r], [o, q], [s]]],
    ["the report first, its reply in a batch with the model call", [[R], [r, o, q, s]]],
    ["the model call first, all in one batch", [[o, q, s, R, r]]],
    ["the model call first, the report in a second batch", [[o, q, s], [R, r]]],
    ["the model call first, the report reply alone in the last batch", [[o, q, s, R], [r]]],
  ])("keeps the model reply and drops the report reply: %s", async (_, batches) => {
    const h = setup();
    const named = batches.flat();
    const rows = await sendAll(h, batches);
    expect(h.rows()).toEqual(rows.map((row, i) => (named[i] === R || named[i] === r ? small(row) : row)));
  });

  // While the model call waits, a reply cannot be told from the other: both replies are kept, the report request is dropped.
  it.each([
    ["the model reply first, all in one batch", [[o, q, R, s, r]]],
    ["the report reply first, all in one batch", [[o, q, R, r, s]]],
    ["the model reply first, the replies in a second batch", [[o, q, R], [s, r]]],
    ["the report reply first, the replies in a second batch", [[o, q, R], [r, s]]],
    ["the model reply first, each reply in a batch of its own", [[o, q, R], [s], [r]]],
    ["a report while the model answers, the model reply alone in the last batch", [[o, q], [R, r], [s]]],
  ])("keeps both replies when the report comes while the model call waits: %s", async (_, batches) => {
    const h = setup();
    const named = batches.flat();
    const rows = await sendAll(h, batches);
    expect(h.rows()).toEqual(rows.map((row, i) => (named[i] === R ? small(row) : row)));
  });

  // A second report request of the id, after one that got no reply: the reply is the report's, in one batch or in a later one.
  const R2 = { ...R };
  it.each([
    ["all in one batch", [[o, q, s, R, R2, r]]],
    ["the report reply in a later batch", [[o, q, s, R, R2], [r]]],
    ["each report row in a batch of its own", [[o, q, s], [R], [R2], [r]]],
  ])("drops the reply of a report after a report that got no reply: %s", async (_, batches) => {
    const h = setup();
    const named = batches.flat();
    const rows = await sendAll(h, batches);
    expect(h.rows()).toEqual(rows.map((row, i) => ([R, R2, r].includes(named[i]!) ? small(row) : row)));
  });

  it("gives the model call the same Langfuse output and end time as a turn without the report, the model call first", async () => {
    // The same turn with the two numbers of the report held by rows that belong to no exchange.
    const filler = signed([4, 5].map((seq) => ({ seq, t: T0, kind: "open", tool: report.tool, agent: "ag1" })));
    const [dropped, without] = await Promise.all(
      [inOrder([o, q, s, R, r]), [...inOrder([o, q, s]), ...filler]].map(async (rows) => {
        const h = setup();
        expect(await send(h, batch("b1", rows, [mark(5, report.tool)]))).toMatchObject({ status: 200 });
        await h.service.settle();
        return { items: h.store.itemsOf(h.store.turnsOf("user-a", 1, 0)[0]!), sent: h.sent };
      }),
    );
    expect(dropped!.sent).toHaveLength(1);
    const text = JSON.stringify(dropped!.sent);
    expect(text).toContain("langfuse.observation.output");
    expect(dropped!.sent).toEqual(without!.sent);
    expect(dropped!.items).toEqual(without!.items);
  });

  it("finds the stored request of the model call in the older of two files", async () => {
    const h = rig();
    try {
      const rows = inOrder([o, q, R, r, s]);
      const store = (id: string, from: number, to: number) => h.service.receiveFrame(A, captureFrame(1, String(++requests).padStart(32, "0"), batch(id, rows.slice(from, to))), CALLER);
      h.open(false);
      expect(await store("b1", 0, 2)).toMatchObject({ status: 200 });
      h.open(true);
      expect(await store("b2", 2, 4)).toMatchObject({ status: 200 });
      expect(await store("b3", 4, 5)).toMatchObject({ status: 200, data: { stored_through: 5 } });
      expect((await h.store.rawOf(A.deviceId, "s1", 5))?.toString("base64")).toBe(rows[4]!.raw);
      // The report request is still dropped: no text is stored under its number. Its reply came while the model call waited, so it is kept.
      expect(await h.store.rawOf(A.deviceId, "s1", 3)).toBeNull();
      expect((await h.store.rawOf(A.deviceId, "s1", 4))?.toString("base64")).toBe(rows[3]!.raw);
    } finally {
      h.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });
});
