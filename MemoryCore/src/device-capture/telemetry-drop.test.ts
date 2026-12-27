/** The telemetry of a coding tool is dropped on receipt: its numbers are held by small rows, and no reader shows them. */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { groupByExchange } from "./langfuse-trace.js";
import { READ_ALL } from "./read-access.js";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark, type L0Sink } from "./service.js";
import { DeviceCaptureStore } from "./store.js";
import { captureFrame, claudeExchangeRows, httpRequest, httpResponse, oneTeam } from "./test-support.js";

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

/** The rows of one telemetry exchange: the request and its reply. */
function telemetry(seq: number, ex = "tel"): CaptureRow[] {
  const base = { ex, tool: "claude" as const, agent: "ag1", pid: null };
  return signed([
    { ...base, seq, t: T0 + 500, kind: "req", host: "api.anthropic.com", raw: httpRequest("/api/event_logging/v2/batch?x=1", { events: [] }).toString("base64") },
    { ...base, seq: seq + 1, t: T0 + 900, kind: "res", status: 200, raw: httpResponse(200, "{}", { type: "application/json" }).toString("base64") },
  ]);
}
const model = (seq: number) => signed(claudeExchangeRows(seq, "ag1", "question", "answer", T0) as CaptureRow[]);

const small = (r: CaptureRow) => ({ seq: r.seq, t: r.t, kind: "dropped", ex: r.ex, tool: r.tool, ...(r.host ? { host: r.host } : {}), agent: r.agent, pid: r.pid, d: r.d, reason: "telemetry" });

const mark = (endSeq: number): CaptureTurnMark => ({ turn_id: "t1", session_id: "sess-1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: endSeq, ended_at: T0 + 1000, injected: null });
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

describe("telemetry on receipt", () => {
  it("stores the pair as small rows with no gap, and keeps the model rows whole", async () => {
    const h = setup();
    const rows = [...telemetry(1), ...model(3)];
    expect(await send(h, batch("b1", rows))).toMatchObject({ status: 200, data: { through: 5, stored_through: 5, gaps: [] } });
    await h.service.settle();
    expect(h.rows()).toEqual([small(rows[0]!), small(rows[1]!), ...rows.slice(2)]);
    expect(h.gaps()).toEqual([]);
  });

  it("drops a telemetry request that went up as parts, and its reply", async () => {
    const h = setup();
    const [req, res] = telemetry(1);
    const rows = [asParts(h, req!), res!, ...model(3)];
    expect(await send(h, batch("b1", rows))).toMatchObject({ status: 200, data: { through: 5, stored_through: 5 } });
    await h.service.settle();
    expect(h.rows().slice(0, 2)).toEqual([small(req!), small(res!)]);
    expect(h.gaps()).toEqual([]);
  });

  it("stores a model request that went up as parts whole", async () => {
    const h = setup();
    const [open, req, res] = model(1);
    expect(await send(h, batch("b1", [open!, asParts(h, req!), res!]))).toMatchObject({ status: 200, data: { through: 3 } });
    await h.service.settle();
    // The digest travels in the reference, so the stored row is the text that went up.
    const { d: _, ...whole } = req!;
    expect(h.rows()[1]).toEqual(whole);
  });

  it("answers a changed digest of a dropped request as it answers one of any other row", async () => {
    const [telemetryAnswer, modelAnswer] = await Promise.all(
      [telemetry(1)[0]!, { ...model(1)[1]!, seq: 1 }].map(async (req) => {
        const h = setup();
        await send(h, batch("b1", [req]));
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

  it("keeps a request to the same path that is not a POST", async () => {
    const h = setup();
    const get = Buffer.from("GET /api/event_logging/batch HTTP/1.1\r\nhost: example\r\n\r\n").toString("base64");
    const rows = signed([{ seq: 1, t: T0, kind: "req", ex: "g", tool: "claude", agent: "ag1", pid: null, raw: get }]);
    await send(h, batch("b1", rows));
    await h.service.settle();
    expect(h.rows()).toEqual(rows);
  });

  it("drops the reply that comes in a later batch, and answers the same batch again as a duplicate", async () => {
    const h = setup();
    const [req, res] = telemetry(1);
    await send(h, batch("b1", [req!]));
    const second = batch("b2", [res!]);
    expect(await send(h, second)).toMatchObject({ status: 200, data: { duplicate: false, through: 2, stored_through: 2 } });
    expect(await send(h, second)).toMatchObject({ status: 200, data: { duplicate: true, through: 2 } });
    await h.service.settle();
    expect(h.rows()).toEqual([small(req!), small(res!)]);
    expect(h.gaps()).toEqual([]);
  });

  it("gives the timeline and the Langfuse payload of the turn without the telemetry, and exports the small rows", async () => {
    // The recorder also writes an `open` row for the exchange; it is not a request or a reply, so it stays.
    const open = signed([{ seq: 4, t: T0, kind: "open", ex: "tel", tool: "claude", agent: "ag1" }]);
    const tel = telemetry(5);
    // The same turn with the three numbers held by rows that belong to no exchange.
    const filler = signed([4, 5, 6].map((seq) => ({ seq, t: T0, kind: "open", tool: "claude" as const, agent: "ag1" })));
    const [dropped, without] = await Promise.all(
      [[...open, ...tel], filler].map(async (extra) => {
        const h = setup();
        await send(h, batch("b1", [...model(1), ...extra], [mark(6)]));
        await h.service.settle();
        const turn = h.store.turnsOf("user-a", 1, 0)[0]!;
        const { lines } = await h.service.exportAll("user-a", READ_ALL, { offset: 0 });
        return { items: h.store.itemsOf(turn), sent: h.sent, lines: lines.join("\n") };
      }),
    );
    expect(dropped!.sent).toHaveLength(1);
    expect(dropped!.sent).toEqual(without!.sent);
    expect(dropped!.items).toEqual(without!.items);
    for (const r of tel) expect(dropped!.lines).toContain(JSON.stringify(small(r)));
    expect(dropped!.lines).not.toContain(tel[0]!.raw);
    // A reader that groups rows never sees an exchange of dropped rows.
    expect(groupByExchange([small(tel[0]!), small(tel[1]!)] as CaptureRow[])).toEqual([]);
  });
});
