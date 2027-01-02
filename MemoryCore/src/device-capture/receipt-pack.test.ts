/**
 * A receipt compresses its rows a few at a time: each compression holds its own memory until it ends. The stored bodies are
 * the ones that the pack functions give for each row, whatever the group a row is in.
 */

import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { packSessionRow } from "./row-form.js";
import { AGENT, batch, rig, rowFixtures, sha, STREAM, T0, type Rig } from "./sessions-test-support.js";
import { packRow, type CaptureRow } from "./store.js";
import { claudeExchangeRows, httpRequest, httpResponse } from "./test-support.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

const signed = (rows: CaptureRow[]): CaptureRow[] => rows.map((r) => ({ ...r, d: sha(JSON.stringify(r)) }));
const plain = (seq: number, extra: Partial<CaptureRow> = {}): CaptureRow => ({ seq, t: T0 + seq, kind: "open", ex: `e${seq}`, tool: "claude", agent: AGENT, pid: null, ...extra });

/** Rows of every kind, numbered in order, and for each stored number the row that its body must hold. */
function mixed() {
  const sent: CaptureRow[] = [];
  const stored = new Map<number, CaptureRow>();
  let seq = 1;
  const add = (row: Omit<CaptureRow, "seq">) => {
    const [full] = signed([{ ...row, seq } as CaptureRow]);
    sent.push(full!);
    stored.set(seq++, full!);
  };
  // More than one group of exchanges, so that rows of one exchange fall in two groups.
  for (let i = 0; i < 30; i++) for (const { seq: _, ...row } of claudeExchangeRows(i, AGENT, `question ${i}`, `answer ${i}`, T0, `x${i}`)) add(row);
  for (const [, rows] of rowFixtures) for (const { seq: _, ...row } of rows) add(row);
  const base = { t: T0, ex: "odd", tool: "claude" as const, agent: AGENT, pid: null };
  add({ ...base, kind: "req", raw: randomBytes(384 * 1024).toString("base64") });
  add({ ...base, kind: "req", raw: "YR==" });
  for (const key of ["raw", "req", "res"]) add({ ...base, kind: "ws-open", [key]: 5 } as unknown as CaptureRow);
  add({ ...base, kind: "skipped" });

  sent.push({ seq, t: T0, kind: "gap", gap_to: seq + 2, reason: "damaged_line" });
  seq += 3;

  for (const row of [
    { ...base, ex: "tel", kind: "req", host: "api.anthropic.com", raw: httpRequest("/api/event_logging/v2/batch", { events: [] }).toString("base64") },
    { ...base, ex: "tel", kind: "res", status: 200, raw: httpResponse(200, "{}", { type: "application/json" }).toString("base64") },
  ]) {
    const [full] = signed([{ ...row, seq } as CaptureRow]);
    sent.push(full!);
    const { t, kind, ex, tool, host, agent, pid, d } = full!;
    stored.set(seq, { seq, t, kind: "dropped", ex, tool, host, agent, pid, d, reason: "telemetry", of: kind as "req" | "res" });
    seq++;
  }
  for (let i = 0; i < 70; i++) add(plain(0, { ex: `after${i}` }));
  return { sent, stored, next: seq };
}

describe("the compression of a receipt", () => {
  it.each([false, true])("runs for at most 64 rows of 5,000 at a time (sessions file %s)", async (sessionsFile) => {
    const h = make();
    h.open(sessionsFile);
    const pack = h.store.pack.bind(h.store);
    let now = 0;
    let most = 0;
    vi.spyOn(h.store, "pack").mockImplementation(async (row) => {
      most = Math.max(most, ++now);
      try {
        return await pack(row);
      } finally {
        now--;
      }
    });
    const rows = Array.from({ length: 5000 }, (_, i) => plain(i + 1));
    expect(await h.send(batch(rows))).toMatchObject({ status: 200, data: { through: 5000 } });
    expect(most).toBeLessThanOrEqual(64);
  });

  it.each([
    ["the history file", false, packRow],
    ["the sessions file", true, packSessionRow],
  ])("stores in %s the bytes that the pack function gives for each row", async (_name, sessionsFile, pack) => {
    const h = make();
    h.open(sessionsFile);
    const { sent, stored, next } = mixed();
    // One row too large for the request goes up as a part first; the batch names it.
    const large: CaptureRow = { seq: next, t: T0, kind: "res", ex: "large", tool: "claude", agent: AGENT, pid: null, raw: randomBytes(64 * 1024).toString("base64") };
    const text = JSON.stringify(large);
    const parts = { upload_id: "up-large", sha256: sha(text), size: Buffer.byteLength(text), total: 1 };
    await h.frame(2, { stream_id: STREAM, seq: next, upload_id: parts.upload_id, sha256: parts.sha256, total: 1, index: 0, data: text });
    sent.push({ seq: next, d: sha(text), parts } as unknown as CaptureRow);
    stored.set(next, large);

    expect(await h.send(batch(sent))).toMatchObject({ status: 200, data: { through: next } });
    const expected: [number, string][] = [];
    for (const [seq, row] of stored) expected.push([seq, sha((await pack(row)).toString("base64"))]);
    const bodies = h.query<{ seq: number; body: Uint8Array }>(sessionsFile ? h.sessions : h.old, "SELECT seq, body FROM device_capture_rows ORDER BY seq");
    expect(bodies.map((r) => [Number(r.seq), sha(Buffer.from(r.body).toString("base64"))])).toEqual(expected);
  });
});
