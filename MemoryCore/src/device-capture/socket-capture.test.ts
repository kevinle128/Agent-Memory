/** Capture over the device channel: binary frames on the same WebSocket as the account messages, through the real gateway. */

import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCleanup, setup, sleep, type Client } from "../device-logins/test-gateway.js";
import { captureFrame, claudeExchangeRows } from "./test-support.js";

afterEach(runCleanup);

const T = Date.parse("2026-12-09T04:00:00Z");
const batch = (id: string, from = 1) => ({
  batch_id: id, stream_id: "s1", from_seq: from, to_seq: from + 2,
  rows: claudeExchangeRows(from, "ag1", `question ${id}`, `answer ${id}`, T),
  turns: [{ turn_id: `t-${id}`, session_id: "sess-1", tool: "claude", key: { agent: "ag1" }, end_seq: from + 2, ended_at: T + 1000, injected: null }],
});

/** A capture frame that holds bytes the test chose, answered by the reply with its id. */
function raw(c: Client, frame: Buffer, id: string): Promise<{ status: number; code?: string; request_id: string }> {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("no capture-result")), 5000);
    const on = (d: Buffer) => {
      const m = JSON.parse(d.toString()) as { type: string; request_id: string; status: number; code?: string };
      if (m.type !== "capture-result" || m.request_id !== id) return;
      clearTimeout(t);
      c.ws.off("message", on);
      res(m);
    };
    c.ws.on("message", on);
    c.ws.send(frame);
  });
}

describe("capture over the device channel", () => {
  it("a batch is acked with its id, and a repeat is acked as a duplicate", async () => {
    const h = await setup();
    const c = await h.connect(h.keys.a1.key_value);
    const first = await c.capture(1, batch("b1"));
    expect(first).toMatchObject({ type: "capture-result", status: 200, data: { ack: true, batch_id: "b1", duplicate: false, through: 3, stored_through: 3, gaps: [], buffered: 0, resend: [] } });
    await h.capture.settle();
    expect([...h.l0.values()].map((r) => r.messageText).sort()).toEqual(["answer b1", "question b1"]);
    const again = await c.capture(1, batch("b1"));
    expect(again).toMatchObject({ status: 200, data: { duplicate: true, through: 3 } });
  });

  it("a part is acked", async () => {
    const h = await setup();
    const c = await h.connect(h.keys.a1.key_value);
    const r = await c.capture(2, { stream_id: "s1", seq: 1, upload_id: "up-1", sha256: createHash("sha256").update("ab").digest("hex"), total: 2, index: 0, data: "a" });
    expect(r).toMatchObject({ status: 200, data: { ack: true } });
  });

  it("an account frame is answered while a capture frame is still being processed", async () => {
    const h = await setup();
    const c = await h.connect(h.keys.a1.key_value);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(h.capture, "receiveFrame").mockImplementation(async (_d, frame) => {
      await gate;
      return { type: "capture-result", request_id: frame.toString("latin1", 2, 34), status: 200, data: { ack: true } };
    });
    const pending = c.capture(1, batch("b1"));
    await sleep(50);
    c.send({ type: "current", request_id: "r1" });
    expect(await c.waitFor("current-result")).toMatchObject({ type: "current-result", request_id: "r1" });
    release();
    expect(await pending).toMatchObject({ status: 200 });
    expect(spy).toHaveBeenCalledOnce();
  });

  it("control characters that inflate above 1 MiB get a correlated 413 and the socket stays open", async () => {
    const h = await setup();
    const c = await h.connect(h.keys.a1.key_value);
    const id = randomBytes(16).toString("hex");
    const r = await raw(c, captureFrame(1, id, { x: "\u0001".repeat(200_000) }), id);
    expect(r).toMatchObject({ request_id: id, status: 413, code: "too_large" });
    c.send({ type: "current", request_id: "r1" });
    expect(await c.waitFor("current-result")).toMatchObject({ request_id: "r1" });
  });

  it("a frame that is not gzip gets a correlated 400 invalid_batch", async () => {
    const h = await setup();
    const c = await h.connect(h.keys.a1.key_value);
    const id = randomBytes(16).toString("hex");
    const r = await raw(c, Buffer.concat([Buffer.from([1, 1]), Buffer.from(id), Buffer.from("this is not gzip")]), id);
    expect(r).toMatchObject({ request_id: id, status: 400, code: "invalid_batch" });
    const notJson = randomBytes(16).toString("hex");
    const r2 = await raw(c, captureFrame(1, notJson, "just a string"), notJson);
    expect(r2).toMatchObject({ request_id: notJson, status: 400 });
  });

  it("a frame from a socket that another connection replaced is dropped", async () => {
    const h = await setup();
    const old = await h.connect(h.keys.a1.key_value);
    const spy = vi.spyOn(h.capture, "receiveFrame");
    const current = await h.connect(h.keys.a1.key_value);
    expect((await old.closed).code).toBe(4000);
    try {
      old.ws.send(captureFrame(1, randomBytes(16).toString("hex"), batch("b1")));
    } catch {
      // The socket is already closed: the frame never leaves the client, which is the same outcome.
    }
    await sleep(100);
    expect(spy).not.toHaveBeenCalled();
    expect(current.frames.some((f) => f.type === "capture-result")).toBe(false);
  });

  it("the provisioner gets the user key of the connection that uploaded", async () => {
    const run = vi.fn(async () => undefined);
    const h = await setup({ provisioner: { run } });
    const c = await h.connect(h.keys.a1.key_value);
    await c.capture(1, batch("b1"));
    await h.capture.settle();
    expect(run).toHaveBeenCalledWith({ userId: h.userA, taskTeamIds: [], userKey: h.keys.a1.key_value, serviceId: "default" });
    expect(h.logs.join("\n")).not.toContain(h.keys.a1.key_value);
  });

  it("a device key of one user cannot write into the history of another", async () => {
    const h = await setup();
    const a = await h.connect(h.keys.a1.key_value);
    const b = await h.connect(h.keys.b1.key_value);
    await a.capture(1, batch("b1"));
    await b.capture(1, batch("b1"));
    await h.capture.settle();
    expect(h.captureStore.countRows(a.deviceId)).toBe(3);
    expect(h.captureStore.countRows(b.deviceId)).toBe(3);
  });
});
