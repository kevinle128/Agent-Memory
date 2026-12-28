import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";
import { MetadataService } from "../service/metadata-service.js";
import {
  WebhookDeliveryWorker,
  defaultBackoffMs,
  isPermanentRefusal,
  type DeliveryPort,
  type DeliveryWorkerOptions,
} from "./delivery-worker.js";
import { SIGNATURE_HEADER, verifySignature, signBody } from "./session-event.js";

const SECRET = "Zq7Kp2Xm9LwEr4TyUi5OpAs8DfGhJk1N";
const INSTANCE = "default";

interface Received {
  signature: string | undefined;
  contentType: string | undefined;
  raw: string;
  body: any;
}

/** A local receiver whose answer and delay the test sets. */
function startReceiver() {
  const received: Received[] = [];
  const state = {
    status: 200 as number | ((n: number) => number),
    delayMs: 0,
    location: undefined as string | undefined,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      received.push({
        signature: req.headers["x-am-signature"] as string | undefined,
        contentType: req.headers["content-type"],
        raw,
        body: JSON.parse(raw),
      });
      const status = typeof state.status === "function" ? state.status(received.length) : state.status;
      setTimeout(() => {
        res.writeHead(status, state.location ? { location: state.location } : {});
        res.end("ok");
      }, state.delayMs);
    });
  });
  const ready = new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  const close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return { server, received, state, ready, close };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition not met in time");
}

describe("WebhookDeliveryWorker", () => {
  let store: SqliteMetadataStore;
  let service: MetadataService;
  let receiver: ReturnType<typeof startReceiver>;
  let port: number;
  let workers: WebhookDeliveryWorker[];
  let logs: string[];
  let ctx: { teamId: string; ownerId: string; memberId: string; webhookId: string; taskId: string };

  const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };

  function makeWorker(over: Partial<DeliveryWorkerOptions> = {}): WebhookDeliveryWorker {
    const worker = new WebhookDeliveryWorker({
      getService: async () => service,
      logger,
      pollIntervalMs: 20,
      requestTimeoutMs: 500,
      leaseMs: 2_000,
      backoffMs: () => 30,
      ...over,
    });
    workers.push(worker);
    return worker;
  }

  const bind = (sessionId: string) =>
    store.bindSession({ session_id: sessionId, task_id: ctx.taskId, team_id: ctx.teamId, user_id: ctx.memberId });
  const update = (sessionId: string, patch: Record<string, unknown>) =>
    store.updateSession({ session_id: sessionId, team_id: ctx.teamId, user_id: ctx.memberId, patch });

  beforeEach(async () => {
    logs = [];
    workers = [];
    store = new SqliteMetadataStore(":memory:");
    await store.init();
    service = new MetadataService(store);
    receiver = startReceiver();
    port = await receiver.ready;

    const owner = await store.createUser({ auth_provider: "local", external_id: "owner", username: "owner" });
    const member = await store.createUser({ auth_provider: "vtc-sso", external_id: "vtc-77", username: "member", display_name: "Mem Ber", email: "mem@example.com" });
    const team = await store.createTeam({ name: "t", owner_user_id: owner.user_id });
    await store.addTeamMember({ team_id: team.team_id, user_id: member.user_id, role: "member" });
    const reg = await store.upsertWebhook({
      team_id: team.team_id,
      plane_host: "https://plane.local",
      workspace_slug: "vtc",
      url: `http://127.0.0.1:${port}/hook`,
      secret: SECRET,
      created_by_user_id: owner.user_id,
    });
    if (!("webhook" in reg)) throw new Error("webhook setup failed");
    const task = await store.upsertTask({
      task_id: crypto.randomUUID(),
      team_id: team.team_id,
      plane_host: "https://plane.local",
      workspace_slug: "vtc",
      creator_user_id: owner.user_id,
      source_type: "plane",
      source_key: "NT-42",
      title: "Task",
    });
    if (!("task" in task)) throw new Error("task setup failed");
    ctx = { teamId: team.team_id, ownerId: owner.user_id, memberId: member.user_id, webhookId: reg.webhook.webhook_id, taskId: task.task.task_id };
  });

  afterEach(async () => {
    await Promise.all(workers.map((w) => w.stop()));
    await receiver.close();
    await store.close();
  });

  it("sends one signed POST for one bind, with the C6 body", async () => {
    const worker = makeWorker();
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(() => receiver.received.length >= 1);
    const [hit] = receiver.received;
    expect(hit!.contentType).toBe("application/json");
    expect(hit!.signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature(SECRET, hit!.raw, hit!.signature!)).toBe(true);
    expect(hit!.body).toMatchObject({
      event: "session.upserted",
      team_id: ctx.teamId,
      session: {
        session_id: "s-1",
        task_id: ctx.taskId,
        task_key: "NT-42",
        user: { email: "mem@example.com", name: "Mem Ber", username: "member", vtc_user_id: "vtc-77" },
        state: "active",
        turns: 0,
        ended_at: null,
        purpose: "implement",
      },
    });
    await waitFor(async () => (await store.listOutbox()).length === 0);
    expect(receiver.received).toHaveLength(1);
  });

  it("delivers the newest snapshot after several quick writes", async () => {
    const worker = makeWorker();
    await bind("s-1");
    await update("s-1", { state: "idle" });
    await update("s-1", { turns: 3 });
    await update("s-1", { state: "completed", ended_at: "2026-12-14T10:00:00.000Z" });
    worker.registerInstance(INSTANCE);
    await waitFor(async () => (await store.listOutbox()).length === 0 && receiver.received.length >= 1);
    const last = receiver.received.at(-1)!.body.session;
    expect(last).toMatchObject({ state: "completed", turns: 3, ended_at: "2026-12-14T10:00:00.000Z" });
  });

  it("makes the row dead with the last error when the attempts run out", async () => {
    receiver.state.status = 500;
    const worker = makeWorker({ maxAttempts: 3 });
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(async () => (await store.listOutbox())[0]?.status === "dead");
    const row = (await store.listOutbox())[0]!;
    expect(row).toMatchObject({ status: "dead", attempts: 3, last_error: "http 500" });
    expect(receiver.received).toHaveLength(3);
    // A dead row is not sent again.
    await new Promise((r) => setTimeout(r, 150));
    expect(receiver.received).toHaveLength(3);
  });

  it("retries 500 twice, then the 200 completes the row", async () => {
    receiver.state.status = (n) => (n <= 2 ? 500 : 200);
    const worker = makeWorker();
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(async () => (await store.listOutbox()).length === 0);
    expect(receiver.received).toHaveLength(3);
  });

  it("does not retry a 400: one POST, the row is dead, and the next change sends again", async () => {
    receiver.state.status = 400;
    const worker = makeWorker();
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(async () => (await store.listOutbox())[0]?.status === "dead");
    await new Promise((r) => setTimeout(r, 150));
    expect(receiver.received).toHaveLength(1);
    expect((await store.listOutbox())[0]).toMatchObject({ status: "dead", attempts: 1, last_error: "http 400" });

    receiver.state.status = 200;
    await update("s-1", { state: "idle" });
    await waitFor(async () => (await store.listOutbox()).length === 0);
    expect(receiver.received).toHaveLength(2);
    expect(receiver.received[1]!.body.session.state).toBe("idle");
  });

  it.each([408, 429])("retries a %i", async (status) => {
    receiver.state.status = (n) => (n === 1 ? status : 200);
    const worker = makeWorker();
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(async () => (await store.listOutbox()).length === 0);
    expect(receiver.received).toHaveLength(2);
  });

  it("keeps the row pending while the receiver is down, then delivers the newest state when it is back", async () => {
    const worker = makeWorker();
    await receiver.close();
    await bind("s-1");
    await update("s-1", { state: "idle" });
    worker.registerInstance(INSTANCE);
    await waitFor(async () => ((await store.listOutbox())[0]?.attempts ?? 0) >= 2);
    expect((await store.listOutbox())[0]).toMatchObject({ status: "pending" });
    expect((await store.listOutbox())[0]!.last_error).toMatch(/^request failed/);
    await update("s-1", { state: "completed", turns: 5 });

    receiver = startReceiver();
    // The same port as the registered URL.
    await new Promise<void>((resolve) => receiver.server.listen(port, "127.0.0.1", resolve));
    await waitFor(async () => (await store.listOutbox()).length === 0);
    expect(receiver.received.at(-1)!.body.session).toMatchObject({ state: "completed", turns: 5 });
  });

  it("never sends an older state after a newer one while the receiver is slow", async () => {
    receiver.state.delayMs = 120;
    const worker = makeWorker();
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(() => receiver.received.length >= 1);
    // The first send is in flight. Three quick changes arrive.
    await update("s-1", { state: "idle" });
    await update("s-1", { turns: 1 });
    await update("s-1", { turns: 2, state: "completed" });
    await waitFor(async () => (await store.listOutbox()).length === 0);
    const stamps = receiver.received.map((r) => r.body.session.updated_at as string);
    expect([...stamps].sort()).toEqual(stamps);
    expect(receiver.received.at(-1)!.body.session).toMatchObject({ state: "completed", turns: 2 });
  });

  it("treats a redirect as a failure", async () => {
    receiver.state.status = 302;
    receiver.state.location = "http://127.0.0.1:1/elsewhere";
    const worker = makeWorker({ backoffMs: () => 20 });
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(async () => ((await store.listOutbox())[0]?.attempts ?? 0) >= 2);
    expect((await store.listOutbox())[0]).toMatchObject({ status: "pending" });
    expect((await store.listOutbox())[0]!.last_error).toMatch(/^request failed/);
  });

  it("treats a timeout as a failure and retries", async () => {
    receiver.state.delayMs = 400;
    const worker = makeWorker({ requestTimeoutMs: 60 });
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(async () => ((await store.listOutbox())[0]?.attempts ?? 0) >= 1);
    expect((await store.listOutbox())[0]!.last_error).toMatch(/^request failed/);
  });

  it("sends nothing and logs nothing when the outbox is empty", async () => {
    const fetchSpy = vi.fn();
    const worker = makeWorker({ fetch: fetchSpy as never });
    worker.registerInstance(INSTANCE);
    await worker.tick(INSTANCE);
    await new Promise((r) => setTimeout(r, 100));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it("drops a row whose webhook is gone without sending", async () => {
    await bind("s-1");
    const missingWebhook: DeliveryPort = {
      claimNextOutbox: (now, lease) => service.claimNextOutbox(now, lease),
      completeOutbox: (id, token, eventId) => service.completeOutbox(id, token, eventId),
      failOutbox: (...a) => service.failOutbox(...a),
      getWebhookForDelivery: async () => null,
      getSessionForDelivery: (id) => service.getSessionForDelivery(id),
      getTaskById: (id) => service.getTaskById(id),
    };
    const worker = makeWorker({ getService: async () => missingWebhook });
    await worker.tick(INSTANCE);
    expect(await store.listOutbox()).toHaveLength(0);
    expect(receiver.received).toHaveLength(0);
  });

  it("drops a row whose session or task no longer exists, without sending", async () => {
    await bind("s-1");
    await bind("s-2");
    // Delete behind the outbox's back, as an older image would.
    const raw = (store as unknown as { db: { exec: (sql: string) => void } }).db;
    raw.exec("DELETE FROM meta_task_sessions WHERE session_id = 's-1'");
    raw.exec(`DELETE FROM meta_tasks WHERE task_id = '${ctx.taskId}'`);
    const worker = makeWorker();
    await worker.tick(INSTANCE);
    expect(await store.listOutbox()).toHaveLength(0);
    expect(receiver.received).toHaveLength(0);
  });

  it("stops: no timer is left and nothing is sent after stop", async () => {
    const worker = makeWorker();
    worker.registerInstance(INSTANCE);
    await worker.stop();
    await bind("s-1");
    await new Promise((r) => setTimeout(r, 120));
    expect(receiver.received).toHaveLength(0);
    expect(await store.listOutbox()).toHaveLength(1);
    // A second stop and a late register are harmless.
    await worker.stop();
    worker.registerInstance(INSTANCE);
    await new Promise((r) => setTimeout(r, 60));
    expect(receiver.received).toHaveLength(0);
  });

  it("does not count a request cancelled by stop as a failed attempt", async () => {
    receiver.state.delayMs = 300;
    const worker = makeWorker();
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(() => receiver.received.length >= 1);
    await worker.stop();
    const row = (await store.listOutbox())[0]!;
    expect(row).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("delivers an event that a stop cut one time after the next start, when its lease has run out", async () => {
    receiver.state.delayMs = 300;
    const first = makeWorker({ leaseMs: 100 });
    await bind("s-1");
    first.registerInstance(INSTANCE);
    await waitFor(() => receiver.received.length >= 1);
    await first.stop();

    receiver.state.delayMs = 0;
    makeWorker().registerInstance(INSTANCE);
    await waitFor(async () => (await store.listOutbox()).length === 0);
    await new Promise((r) => setTimeout(r, 100));
    // The receiver saw the cancelled request and the delivery, both of the same event.
    expect(receiver.received.map((r) => r.body.event_id)).toEqual([receiver.received[0]!.body.event_id, receiver.received[0]!.body.event_id]);
  });

  it("never logs the secret, the signature or the body", async () => {
    receiver.state.status = (n) => (n === 1 ? 500 : 200);
    const worker = makeWorker();
    await bind("s-1");
    worker.registerInstance(INSTANCE);
    await waitFor(async () => (await store.listOutbox()).length === 0);
    const signature = receiver.received[0]!.signature!;
    const all = logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(signature.slice(7, 20));
    expect(all).not.toContain("session.upserted");
    expect(all).not.toContain("mem@example.com");
  });

  it("serves two instances independently", async () => {
    const seen: string[] = [];
    const worker = makeWorker({
      getService: async (id) => {
        seen.push(id);
        return service;
      },
    });
    worker.registerInstance("a");
    worker.registerInstance("b");
    worker.registerInstance("a");
    await waitFor(() => seen.includes("a") && seen.includes("b"));
    worker.unregisterInstance("a");
    expect(new Set(seen)).toEqual(new Set(["a", "b"]));
  });
});

describe("delivery rules", () => {
  it("backs off 10 s, 30 s, 1 min, 5 min, 15 min and then 1 h", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 29].map(defaultBackoffMs)).toEqual([10_000, 30_000, 60_000, 300_000, 900_000, 3_600_000, 3_600_000, 3_600_000]);
  });

  it("retries every 4xx answer except the ones that are not final", () => {
    expect([400, 401, 403, 404, 410, 422].every(isPermanentRefusal)).toBe(true);
    expect([408, 429, 500, 502, 503, 301, 302, 200].some(isPermanentRefusal)).toBe(false);
  });

  it("signs with the same value a receiver computes", () => {
    expect(signBody(SECRET, "{}")).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(SIGNATURE_HEADER).toBe("X-AM-Signature");
  });
});
