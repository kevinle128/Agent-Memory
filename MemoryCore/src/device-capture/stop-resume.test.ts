/**
 * A stop of Core in the middle of each piece of capture work: the store closes while the work waits for another system, and the
 * service of the next start finishes it one time.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LangfuseSender } from "./langfuse-export.js";
import { DeviceCaptureService, type DeviceCaptureDeps, type L0Row } from "./service.js";
import { batch, exchanges, mark } from "./sessions-test-support.js";
import { DeviceCaptureStore } from "./store.js";
import { oneTeam } from "./test-support.js";

const DEVICE = { deviceId: "dev-a", userId: "user-a" };
const identity = { teamId: "team-1", agentId: "agent-1", taskId: "default" };

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A step that does not come back until `release`; `reached` resolves when the work is in it. */
function hang() {
  let release!: () => void;
  let enter!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (enter = r));
  return { reached, release, wait: () => (enter(), gate) };
}

/** Starts the capture of a folder; each call is a start of Core on the same files. */
function startCore(file: string, over: Partial<DeviceCaptureDeps> = {}) {
  const store = new DeviceCaptureStore(file);
  store.init();
  const l0: L0Row[] = [];
  const service = new DeviceCaptureService({
    store,
    sink: { upsert: async (rows) => void l0.push(...rows), deleteIds: async () => undefined },
    resolveIdentity: async () => ({ teamId: identity.teamId, identity, reason: null }),
    now: Date.now,
    log: { info: () => {}, warn: () => {} },
    ...over,
  });
  /** The stop of Core when the work does not end in its limit. */
  const cut = () => {
    void service.stop();
    store.close();
  };
  return { store, service, l0, cut };
}

const file = () => {
  dirs.push(mkdtempSync(path.join(tmpdir(), "capture-stop-")));
  return path.join(dirs.at(-1)!, "capture.history.db");
};
const upload = (s: DeviceCaptureService) => s.ingest(DEVICE, batch(exchanges(1), [mark("t0", 3)]));

/** The next start: the cleanup of the start runs the first drain, as in Core. */
async function drainAtStart(service: DeviceCaptureService): Promise<void> {
  service.startRetention();
  await new Promise((r) => setTimeout(r, 100));
  await service.settle();
}

describe("a stop in the middle of capture work", () => {
  it.each([
    ["the task of the turn", (h: ReturnType<typeof hang>): Partial<DeviceCaptureDeps> => ({ resolveIdentity: async () => (await h.wait(), { teamId: identity.teamId, identity, reason: null }) })],
    ["its L0 rows", (h: ReturnType<typeof hang>): Partial<DeviceCaptureDeps> => ({ sink: { upsert: () => h.wait(), deleteIds: async () => undefined } })],
  ])("finishes timeline, task and L0 one time after a stop while it wrote %s", async (_name, blocked) => {
    const path = file();
    const h = hang();
    const first = startCore(path, blocked(h));
    await upload(first.service);
    await h.reached;
    first.cut();
    h.release();

    const next = startCore(path);
    await drainAtStart(next.service);
    expect(next.l0.map((r) => r.role)).toEqual(["user", "assistant"]);
    expect(new Set(next.l0.map((r) => r.id)).size).toBe(2);
    await drainAtStart(next.service);
    expect(next.l0).toHaveLength(2);
    await next.service.stop();
    next.store.close();
  });

  it("sends a turn to Langfuse again under the same ids, and not a third time", async () => {
    const path = file();
    const h = hang();
    const calls: string[] = [];
    const sender = (answer: () => Promise<unknown>): LangfuseSender => ({
      send: async (json) => {
        calls.push(...(JSON.parse(json) as { resourceSpans: { scopeSpans: { spans: { spanId: string }[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans.map((s) => s.spanId));
        await answer();
        return { outcome: "sent" };
      },
    });
    const first = startCore(path, { langfuseTeams: oneTeam(sender(() => h.wait())) });
    await upload(first.service);
    await h.reached;
    first.cut();
    h.release();
    const sent = [...calls];
    expect(sent.length).toBeGreaterThan(0);

    const next = startCore(path, { langfuseTeams: oneTeam(sender(async () => undefined)) });
    await drainAtStart(next.service);
    expect(calls).toEqual([...sent, ...sent]);
    await drainAtStart(next.service);
    expect(calls).toHaveLength(2 * sent.length);
    await next.service.stop();
    next.store.close();
  });

  it("tells L1 about the turn again under the same key, and not a third time", async () => {
    const path = file();
    const h = hang();
    const keys: string[] = [];
    const first = startCore(path, { afterL0: async (n) => (keys.push(n.key), h.wait()) });
    await upload(first.service);
    await h.reached;
    first.cut();
    h.release();

    const next = startCore(path, { afterL0: async (n) => void keys.push(n.key) });
    await drainAtStart(next.service);
    await drainAtStart(next.service);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    await next.service.stop();
    next.store.close();
  });
});
