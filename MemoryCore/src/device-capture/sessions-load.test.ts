/**
 * /health of the gateway answers while large uploads arrive and while a large stream is taken over: every step of a copy is
 * short. The data is invented and above every former limit. `CAPTURE_LOAD_FILE_MB` adds that much to the history file, far
 * above the page cache.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { deviceIdOf } from "../device-logins/identity.js";
import { TdaiGateway } from "../gateway/server.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { resolveSqliteDbPath } from "../metadata/store/db-name.js";
import type { DeviceCaptureService } from "./service.js";
import type { Job } from "./sessions-crash-child.js";
import { AGENT, batch, DEV, exchanges, mark, rig, sha, STREAM, type Rig } from "./sessions-test-support.js";
import { captureDbPath, sessionsDbPath, type CaptureRow, type DeviceCaptureStore } from "./store.js";
import { captureFrame } from "./test-support.js";

const FILE_MB = Number(process.env.CAPTURE_LOAD_FILE_MB ?? 0);
const THROUGH = 200_000;

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

/** Asks `url` every 100 ms from another thread, so a stop of the event loop that serves it shows in the answer time. */
function probe(url: string) {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     let longest = 0, answered = 0, failed = 0;
     setInterval(() => {
       const at = performance.now();
       const end = (ok) => { ok ? answered++ : failed++; longest = Math.max(longest, performance.now() - at); };
       fetch(workerData).then((r) => r.text().then(() => end(r.ok)), () => end(false));
     }, 100);
     parentPort.on("message", () => { parentPort.postMessage({ longest: Math.round(longest), answered, failed }); longest = 0; answered = 0; failed = 0; });`,
    { eval: true, workerData: url },
  );
  return {
    async take(): Promise<{ longest: number; answered: number; failed: number }> {
      // One more round, so an answer that waited for the work just done is counted.
      await new Promise((r) => setTimeout(r, 250));
      const out = new Promise<{ longest: number; answered: number; failed: number }>((r) => worker.once("message", r));
      worker.postMessage("take");
      return out;
    },
    async close(): Promise<void> {
      await worker.terminate();
    },
  };
}

const API_KEY = "gateway-load-key";

/** The gateway of Core on a folder, with the device channel on. A second start on the same folder is a restart of Core. */
async function startGateway(dir: string, sessionsFile: boolean) {
  vi.stubEnv("CAPTURE_SESSIONS_FILE", sessionsFile ? "on" : "off");
  const gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1", apiKey: API_KEY },
    data: { baseDir: dir },
    llm: { baseUrl: "http://localhost:1", apiKey: "test-key", model: "test-model" },
  });
  await gateway.start();
  const inside = gateway as unknown as { server: Server; deviceCaptureStore: DeviceCaptureStore; deviceCapture: DeviceCaptureService; ensureMetadataService(id: string): Promise<MetadataService> };
  return { gateway, port: (inside.server.address() as AddressInfo).port, store: inside.deviceCaptureStore, capture: inside.deviceCapture, meta: () => inside.ensureMetadataService("default") };
}

/** A user with a device key, made as the gateway makes them. */
async function deviceUser(port: number, meta: MetadataService) {
  const res = await fetch(`http://127.0.0.1:${port}/v3/internal/meta/user/init-admin`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "content-type": "application/json" },
    body: JSON.stringify({ username: "load-user" }),
  });
  const userId = ((await res.json()) as { data: { user_id: string } }).data.user_id;
  // Only the issuing path marks a key as a device key; the caller there is a system admin.
  const issue = meta as unknown as { createUserKey(u: string, i: object, admin: boolean): Promise<{ key_value: string }> };
  const userKey = (await issue.createUserKey(userId, { name: "paseo:load", kind: "device" }, true)).key_value;
  const install = "inst-load";
  return { userId, userKey, install, deviceId: deviceIdOf(userId, install) };
}

/** The device channel of a gateway: capture messages over its WebSocket, each answered before the next one. */
async function channel(port: number, device: { userKey: string; install: string }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, {
    headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "x-tdai-user-key": device.userKey, "x-tdai-install-id": device.install },
  });
  await new Promise<void>((res, rej) => {
    ws.once("open", () => res());
    ws.once("error", rej);
  });
  const heartbeat = () => ws.send(JSON.stringify({ type: "heartbeat", tools: ["claude"] }));
  heartbeat();
  const beat = setInterval(heartbeat, 10_000);
  let requests = 0;
  return {
    capture(kind: 1 | 2, body: unknown): Promise<{ status: number }> {
      const id = String(++requests).padStart(32, "0");
      return new Promise((res) => {
        const on = (d: Buffer) => {
          const m = JSON.parse(d.toString()) as { type: string; request_id: string; status: number };
          if (m.type !== "capture-result" || m.request_id !== id) return;
          ws.off("message", on);
          res(m);
        };
        ws.on("message", on);
        ws.send(captureFrame(kind, id, body));
      });
    },
    close(): void {
      clearInterval(beat);
      ws.close();
    },
  };
}

/** Counts the write transactions of the store and keeps the longest one. */
function steps(store: DeviceCaptureStore) {
  const db = store.connection();
  const exec = db.exec.bind(db);
  const seen = { count: 0, longest: 0 };
  let at = 0;
  db.exec = (sql: string) => {
    if (sql === "BEGIN IMMEDIATE") at = performance.now();
    exec(sql);
    if (sql === "COMMIT") {
      seen.count += 1;
      seen.longest = Math.max(seen.longest, Math.round(performance.now() - at));
    }
  };
  return seen;
}

/** A history file with one stream above every former limit of a take-over, and one turn with many children. */
function fill(old: string, owner: { deviceId: string; userId: string }): void {
  const db = new DatabaseSync(old);
  db.exec("BEGIN");
  db.prepare("UPDATE device_capture_streams SET through_seq = ?").run(THROUGH);
  const n = (count: number) => `WITH RECURSIVE n(i) AS (VALUES (0) UNION ALL SELECT i + 1 FROM n WHERE i < ${count - 1})`;
  const who = `'${owner.deviceId}', '${STREAM}'`;
  db.exec(`${n(25_000)} INSERT INTO device_capture_gaps (device_id, stream_id, kind, from_seq, to_seq, turn_id, state, reason, first_seen_at)
    SELECT ${who}, 'row', 10 + 4 * i, 10 + 4 * i, '', 'pending', 'not_received', 1 FROM n`);
  db.exec(`${n(30)} INSERT INTO device_capture_pieces (device_id, stream_id, piece_id, kind, start_seq, end_seq, payload, received_at)
    SELECT ${who}, 'piece-' || i, 'batch', ${THROUGH + 100} + 10 * i, ${THROUGH + 105} + 10 * i, 1, 1 FROM n`);
  const turns = `INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, start_seq, end_seq, ended_at, complete, l0_done, recorded, langfuse_done, timeline_done, resolved, team_id)`;
  // Open marks, the first 50 with items that an earlier build left on them.
  db.exec(`${n(5_000)} ${turns} SELECT ${who}, 'open-' || i, '${owner.userId}', 'session-1', 'claude', '${AGENT}', 0, ${THROUGH + 2} + i, i, 0, 0, 1, 0, 0, 0, NULL FROM n`);
  db.exec(`${n(50)} INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) SELECT ${who}, 'open-' || i, 0, '{"id":"s1.0","type":"user_message","ts":1,"text":"left"}' FROM n`);
  // Turns of another session, so the history holds many.
  db.exec(`${n(30_000)} ${turns} SELECT ${who}, 'past-' || i, '${owner.userId}', 'session-0', 'claude', '${AGENT}', i, i + 1, i, 1, 1, 1, 1, 1, 1, 'team-1' FROM n`);
  db.exec(`${turns} VALUES (${who}, 'big', '${owner.userId}', 'session-1', 'claude', '${AGENT}', ${THROUGH - 100}, ${THROUGH}, ${THROUGH}, 1, 1, 1, 1, 1, 1, 'team-1')`);
  const item = JSON.stringify({ id: "s1.0", type: "user_message", ts: 1, text: "a line of a long turn ".repeat(4) });
  db.exec(`${n(20_000)} INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) SELECT ${who}, 'big', i, '${item}' FROM n`);
  db.prepare("UPDATE device_capture_items SET item = ? WHERE turn_id = 'big' AND idx = 7").run(JSON.stringify({ id: "s1.7", type: "user_message", ts: 1, text: "x".repeat(6 * 1024 * 1024) }));
  db.exec(`${n(5_000)} INSERT INTO device_capture_turn_l0 (device_id, stream_id, turn_id, l0_id) SELECT ${who}, 'big', 'l0-' || i FROM n`);
  db.exec(`${n(10)} INSERT INTO device_capture_l1_outbox (device_id, stream_id, turn_id, round_total, rounds, team_id, agent_id) SELECT ${who}, 'big', i + 1, 1, 'team-1', 'agent-1' FROM n`);
  // The request of the reply that arrives after the switch.
  const body = db.prepare("SELECT body FROM device_capture_rows WHERE seq = 2").get() as { body: Uint8Array };
  db.prepare("INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, t, kind, tool, ex, agent_key, body) VALUES (?, ?, ?, ?, 1, 'req', 'claude', 'big', ?, ?)").run(owner.deviceId, STREAM, THROUGH - 50, owner.userId, AGENT, body.body);
  const filler = db.prepare("INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, t, kind, body) VALUES (?, 'filler', ?, ?, 1, 'open', randomblob(1048576))");
  for (let i = 0; i < FILE_MB; i++) filler.run(owner.deviceId, i + 1, owner.userId);
  db.exec("COMMIT");
  db.close();
}

/** Runs a job in a process of its own and stops it after `ms` from its first upload. True when the upload was answered. */
function stoppedRun(h: Rig, job: Job, ms: number): Promise<boolean> {
  const file = path.join(h.dir, "job.json");
  writeFileSync(file, JSON.stringify(job));
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./sessions-crash-child.ts", import.meta.url)), file], { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    child.stdout.on("data", (d) => {
      out += d;
      if (!timer && out.includes("ready")) timer = setTimeout(() => child.kill("SIGKILL"), ms);
    });
    child.on("close", () => {
      clearTimeout(timer);
      done(out.includes("answered 200"));
    });
  });
}

/** Sends one row as the parts of a large value, then the batch that names it. */
async function sendInParts(device: Awaited<ReturnType<typeof channel>>, stream: string, row: CaptureRow) {
  const text = JSON.stringify(row);
  const size = Buffer.byteLength(text);
  const ref = { upload_id: "large", sha256: sha(text), size, total: Math.ceil(size / (256 * 1024)) };
  for (let index = 0; index < ref.total; index++) {
    const data = text.slice(index * 256 * 1024, (index + 1) * 256 * 1024);
    expect((await device.capture(2, { stream_id: stream, seq: row.seq, upload_id: ref.upload_id, sha256: ref.sha256, total: ref.total, index, data })).status).toBe(200);
  }
  return device.capture(1, batch([{ seq: row.seq, parts: ref } as never], [], { id: "large-row", stream, from: 1, to: 1 }));
}

const count = (h: Rig, table: string, where: string) => Number(h.query<{ n: number }>(h.sessions, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0]!.n);

const phases = (h: Rig) => h.query<{ device_id: string; batch_id: string; phase: number; type: string }>(h.sessions, "SELECT device_id, batch_id, to_seq AS phase, typeof(to_seq) AS type FROM device_capture_batches WHERE device_id LIKE 'copy-%' ORDER BY device_id, batch_id");

describe("a take-over above the former limits with repeated stops", { timeout: 300_000 }, () => {
  it("ends after any number of stops, and keeps where each copy stands over a restart", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [mark("t0", 3)]));
    fill(h.old, DEV);
    h.close();
    const reply = batch([{ ...exchanges(1)[2]!, ex: "big", seq: THROUGH + 1 }]);
    let stops = 0;
    // A spread of stop times between 0.5 and 3 seconds, the same on every run.
    while (!(await stoppedRun(h, { dir: h.dir, sessionsFile: true, batches: [reply] }, 500 + ((stops * 911) % 2_500)))) {
      stops += 1;
      expect(stops).toBeLessThan(40);
    }
    process.stdout.write(`the batch was answered after ${stops} stops\n`);
    expect(count(h, "device_capture_gaps", "state = 'pending' AND reason = 'not_received' AND from_seq < 150000")).toBe(25_000);
    expect(count(h, "device_capture_pieces", "1 = 1")).toBe(30);
    expect(count(h, "device_capture_items", "turn_id = 'big'")).toBeGreaterThan(0);
    expect(count(h, "device_capture_rows", `seq = ${THROUGH + 1}`)).toBe(1);
    expect(count(h, "device_capture_batches", `device_id = 'handover:${DEV.deviceId}'`)).toBe(1);
    // Only the open marks that have not completed keep their ready copy.
    const left = phases(h);
    expect(left.filter((p) => !p.batch_id.includes('"open-'))).toEqual([]);
    expect(left.every((p) => p.phase === 100 && p.type === "integer")).toBe(true);
    h.open(true);
    expect(phases(h)).toEqual(left);
  });
});

describe("the health check under load", { timeout: 300_000 }, () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    vi.unstubAllEnvs();
  });

  it("is answered during a take-over and a move above the former limits, the first mark after a restart, and large uploads", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sessions-load-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    vi.stubEnv("TDAI_METADATA_SQLITE_BASE_DIR", path.join(dir, "metadata"));
    vi.stubEnv("TDAI_METADATA_BACKEND", "sqlite");
    vi.stubEnv("DEVICE_LOGINS_ENABLED", "true");
    vi.stubEnv("DEVICE_LOGIN_KEYS", `k1:${randomBytes(32).toString("base64")}`);
    vi.stubEnv("DEVICE_LOGIN_REDIS_URL", undefined);
    // No config file and no Langfuse, so nothing of this test leaves the machine; the model below is on a port that refuses.
    writeFileSync(path.join(dir, "gateway.json"), "{}");
    vi.stubEnv("TDAI_GATEWAY_CONFIG", path.join(dir, "gateway.json"));
    vi.stubEnv("LANGFUSE_ENABLED", "false");
    const old = captureDbPath(resolveSqliteDbPath(path.join(dir, "metadata"), "default"));
    const sessions = sessionsDbPath(old);
    const count = (table: string, where: string) => {
      const db = new DatabaseSync(sessions, { readOnly: true });
      try {
        return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n);
      } finally {
        db.close();
      }
    };

    let core = await startGateway(dir, false);
    cleanup.push(() => core.gateway.stop());
    const user = await deviceUser(core.port, await core.meta());
    let device = await channel(core.port, user);
    cleanup.push(() => device.close());
    expect((await device.capture(1, batch(exchanges(1), [mark("t0", 3)]))).status).toBe(200);
    const restart = async (sessionsFile: boolean, between: () => void = () => {}) => {
      device.close();
      await core.capture.settle();
      await core.gateway.stop();
      // A stop that cut a worker keeps the data lock for the end of the process. Here that process lives on, so its end is done by hand.
      (core.gateway as unknown as { dataLock: { release(): void } | null }).dataLock?.release();
      between();
      core = await startGateway(dir, sessionsFile);
      device = await channel(core.port, user);
    };
    // The switch was on once, and is off again while the history grows.
    await restart(true);
    await restart(false);
    await restart(true, () => {
      fill(old, user);
      // Closed gaps of an earlier period, above every pending one: they must not move the place of the copy.
      const earlier = new DatabaseSync(sessions);
      earlier.exec(`INSERT INTO device_capture_gaps (device_id, stream_id, kind, from_seq, to_seq, turn_id, state, reason, first_seen_at, closed_at)
        VALUES ('${user.deviceId}', '${STREAM}', 'row', 150000, 150000, '', 'missing', 'not_received', 1, 1)`);
      earlier.close();
    });

    const report: string[] = [];
    const measure = async (name: string, fn: () => Promise<unknown>) => {
      const health = probe(`http://127.0.0.1:${core.port}/health`);
      try {
        // The probe is asking before the work starts.
        await health.take();
        const seen = steps(core.store);
        const at = performance.now();
        await fn();
        await core.capture.settle();
        const ms = Math.round(performance.now() - at);
        const answer = await health.take();
        report.push(`${name}: ${ms} ms, ${seen.count} write transactions, longest ${seen.longest} ms, longest /health answer ${answer.longest} ms`);
        expect(answer.longest).toBeLessThan(5_000);
        expect(answer.answered).toBeGreaterThan(0);
        expect(answer.failed).toBe(0);
      } finally {
        await health.close();
      }
    };
    core.store.connection().exec("PRAGMA cache_size = -2000");

    await measure("take-over and move", async () => {
      expect((await device.capture(1, batch([{ ...exchanges(1)[2]!, ex: "big", seq: THROUGH + 1 }]))).status).toBe(200);
    });
    expect(count("device_capture_gaps", "state = 'pending' AND reason = 'not_received' AND from_seq < 150000")).toBe(25_000);
    expect(count("device_capture_items", "turn_id = 'big'")).toBeGreaterThan(0);
    expect(count("device_capture_turns", "turn_id = 'big' AND rev > 0")).toBe(1);
    expect(count("device_capture_batches", `device_id = 'copy-stream:${user.deviceId}'`)).toBe(0);
    expect(count("device_capture_batches", `batch_id = '["${STREAM}","big"]'`)).toBe(0);

    await restart(true);
    const end = core.store.throughSeq(user.deviceId, STREAM)!;
    await measure("first mark of the stream after a restart", async () => {
      expect((await device.capture(1, batch([], [mark("after-restart", end)], { id: "first-mark", from: end + 1, to: end }))).status).toBe(200);
    });

    const bytes = Buffer.alloc(48 * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4) bytes.writeUInt32LE(Math.imul(i, 2654435761) >>> 0, i);
    await measure("a 64 MiB row as parts", async () => {
      expect((await sendInParts(device, "large", { seq: 1, t: 1, kind: "req", agent: "large", raw: bytes.toString("base64") })).status).toBe(200);
    });
    await measure("5,000 rows", async () => {
      const rows = Array.from({ length: 5_000 }, (_, i): CaptureRow => ({ seq: 2 + i, t: 1, kind: "open", agent: "large" }));
      expect((await device.capture(1, batch(rows, [mark("many", 5001, "large")], { id: "many", stream: "large" }))).status).toBe(200);
    });
    expect(count("device_capture_rows", "stream_id = 'large'")).toBe(5_001);
    process.stdout.write(`${FILE_MB} MiB added to the history file\n${report.join("\n")}\n`);
  });
});
