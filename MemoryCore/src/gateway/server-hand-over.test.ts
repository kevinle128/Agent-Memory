/**
 * Twenty hand-overs between real processes of Core on one data folder, under load, behind a switch that does what the Service of
 * a cluster does: new connections go to the new process once it is ready, open ones stay where they are until they are closed.
 */

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { batch, exchanges, mark } from "../device-capture/sessions-test-support.js";
import { captureFrame } from "../device-capture/test-support.js";
import { API_KEY, deviceUser, startGateway, stubGatewayEnv } from "./server-lifecycle-test-support.js";
import { BLOCK_PRELOAD, freePort, spawnCore, type CoreProcess } from "./server-process-test-support.js";

const HAND_OVERS = 20;
const PRE_STOP_MS = 1_000;
/** The longest that a caller of this test waits for one answer. */
const LIMIT_MS = 5_000;
/** More than 0 blocks the event loop of the old process for this long before each TERM, as it does at times on the server. */
const BLOCK_MS = Number(process.env.CORE_TEST_HAND_OVER_BLOCK_MS ?? 0);

let dir: string;
const processes: CoreProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "core-hand-over-"));
  stubGatewayEnv(dir);
  for (const level of ["debug", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(async () => {
  for (const p of processes.splice(0)) {
    p.kill("SIGKILL");
    await p.ended;
  }
  rmSync(dir, { recursive: true, force: true });
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function serviceSwitch() {
  let target = 0;
  const server = net.createServer((client) => {
    const backend = net.connect(target, "127.0.0.1");
    client.on("error", () => backend.destroy());
    backend.on("error", () => client.destroy());
    client.pipe(backend).pipe(client);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, to: (port: number) => void (target = port), close: () => server.close() };
}

interface Wait {
  what: string;
  at: number;
  ms: number;
}

function post(port: number, route: string, headers: Record<string, string>, body: object, agent: http.Agent | false): Promise<{ status: number; body: string }> {
  const json = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, method: "POST", path: route, agent, timeout: LIMIT_MS,
      headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "content-type": "application/json", "content-length": Buffer.byteLength(json), ...headers },
    });
    req.on("response", (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`no answer in ${LIMIT_MS} ms`)));
    req.on("error", reject);
    req.end(json);
  });
}

/** The recorder's side of the device channel: it sends one batch at a time and connects again when the socket closes. */
function recorder(port: number, device: { userKey: string; install: string }) {
  let ws: WebSocket | null = null;
  const closes: number[] = [];
  const connect = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, {
        headers: { "x-tdai-service-id": "default", "x-tdai-user-key": device.userKey, "x-tdai-install-id": device.install },
      });
      socket.once("open", () => {
        socket.send(JSON.stringify({ type: "heartbeat", tools: ["claude"] }));
        socket.once("close", (code) => {
          closes.push(code);
          if (ws === socket) ws = null;
        });
        resolve(socket);
      });
      socket.on("error", reject);
    });
  let requests = 0;
  /** Sends until a socket answers it: a batch that no answer came for is sent again, as the recorder does. */
  async function send(body: unknown): Promise<number> {
    for (const until = Date.now() + LIMIT_MS; Date.now() < until; await pause(100)) {
      try {
        ws ??= await connect();
      } catch {
        continue;
      }
      const socket = ws;
      const id = String(++requests).padStart(32, "0");
      const status = await new Promise<number>((resolve) => {
        const done = (value: number) => {
          clearTimeout(timer);
          socket.off("message", on);
          socket.off("close", lost);
          resolve(value);
        };
        const on = (data: Buffer) => {
          const m = JSON.parse(data.toString()) as { type: string; request_id: string; status: number };
          if (m.type === "capture-result" && m.request_id === id) done(m.status);
        };
        const lost = () => done(0);
        const timer = setTimeout(() => done(0), Math.max(0, until - Date.now()));
        socket.on("message", on);
        socket.once("close", lost);
        socket.send(captureFrame(1, id, body), (err) => err && done(0));
      });
      if (status !== 0) return status;
    }
    return 0;
  }
  return { send, closes, stop: () => ws?.close() };
}

const stepsOf = (log: CoreProcess["log"], phase: string) =>
  [...log.map((l) => l.text).join("").matchAll(new RegExp(` ${phase} step=(\\S+) ms=(\\d+)`, "g"))].map((m) => `${m[1]}=${m[2]}`).join(" ");

const timeOf = (core: CoreProcess, text: string) => core.log.find((l) => l.text.includes(text))?.at ?? Number.NaN;

describe("hand-over under load", () => {
  it("fails no request and stores every acknowledged write once", async () => {
    const { gateway } = await startGateway(dir);
    const user = await deviceUser(gateway);
    await gateway.stop();

    const env = {
      TDAI_GATEWAY_API_KEY: API_KEY,
      DEVICE_LOGINS_ENABLED: "true",
      DEVICE_LOGIN_KEYS: process.env.DEVICE_LOGIN_KEYS,
      CORE_TEST_BLOCK_MS: String(BLOCK_MS),
    };
    const spawn = async () => {
      const core = spawnCore(dir, await freePort(), env, [BLOCK_PRELOAD]);
      processes.push(core);
      return core;
    };
    const front = await serviceSwitch();
    let old = await spawn();
    await old.ready();
    front.to(old.port);
    await vi.waitFor(async () => expect(await old.ready()).toBe("open"), { timeout: 60_000, interval: 100 });

    let running = true;
    const waits: Wait[] = [];
    const failures: string[] = [];
    const failedRequests: { message: string; at: number; end: number }[] = [];
    const written: string[] = [];
    const turns: { id: string; seqs: number[] }[] = [];
    const keepAlive = new http.Agent({ keepAlive: true });

    const load = async (what: string, every: number, one: (n: number) => Promise<void>) => {
      for (let n = 0; running; n++) {
        const at = Date.now();
        try {
          await one(n);
        } catch (err) {
          const end = Date.now();
          const message = `${what} #${n} at ${at}: ${(err as Error).message}`;
          failures.push(message);
          failedRequests.push({ message, at, end });
        }
        waits.push({ what, at, ms: Date.now() - at });
        await pause(every);
      }
    };
    const ok = (res: { status: number; body: string }) => {
      if (res.status !== 200 || (JSON.parse(res.body) as { code?: number }).code !== 0) throw new Error(`${res.status} ${res.body.slice(0, 300)}`);
    };
    const read = (agent: http.Agent | false) => async () => ok(await post(front.port, "/v3/meta/team/list", { "x-tdai-user-key": user.userKey }, { user_id: user.userId }, agent));
    const device = recorder(front.port, user);
    const loads = [
      load("read on an open connection", 50, read(keepAlive)),
      load("read on a new connection", 100, read(false)),
      load("memory write", 150, async (n) => {
        const content = `hand-over write ${n}`;
        ok(await post(front.port, "/v2/conversation/add", {}, { session_id: "hand-over", messages: [{ role: "user", content }] }, keepAlive));
        written.push(content);
      }),
      load("device turn", 200, async (n) => {
        const from = 3 * n + 1;
        const rows = exchanges(from);
        const status = await device.send(batch(rows, [mark(`turn-${n}`, from + 2)]));
        if (status !== 200) throw new Error(`capture status ${status}`);
        turns.push({ id: `turn-${n}`, seqs: rows.map((r) => r.seq) });
      }),
    ];

    const handOvers: { term: number; open: number; parts: string }[] = [];
    for (let i = 0; i < HAND_OVERS; i++) {
      await pause(1_000);
      const next = await spawn();
      await next.ready();
      front.to(next.port);
      await pause(PRE_STOP_MS);
      if (BLOCK_MS > 0) {
        old.kill("SIGUSR2");
        await pause(100);
      }
      const term = Date.now();
      old.kill("SIGTERM");
      expect(await old.ended).toBe(0);
      const ended = Date.now();
      await vi.waitFor(() => expect(next.output()).toMatch(/start step=device-logins/), { timeout: 60_000, interval: 50 });
      const open = timeOf(next, "start step=device-logins");
      handOvers.push({
        term,
        open,
        parts:
          `TERM to open ${open - term} ms, TERM to exit ${ended - term} ms, TERM to stop log ${timeOf(old, "Shutting down") - term} ms\n` +
          `  old stop: ${stepsOf(old.log, "stop")}\n  new start: ${stepsOf(next.log, "start")}`,
      });
      old = next;
    }
    await pause(2_000);
    running = false;
    await Promise.all(loads);
    device.stop();
    keepAlive.destroy();
    old.kill("SIGTERM");
    await old.ended;
    front.close();

    const duringOf = (at: number, ms: number) => handOvers.findIndex((h) => at + ms >= h.term - PRE_STOP_MS && at <= h.open);
    const longest = waits.reduce((a, b) => (b.ms > a.ms ? b : a));
    const during = duringOf(longest.at, longest.ms);
    const byTime = handOvers.map((h) => h.open - h.term).sort((a, b) => a - b);
    const failureDetails = failedRequests.map((failure) => {
      const during = duringOf(failure.at, failure.end - failure.at);
      const handOver = handOvers[during];
      return handOver
        ? `${failure.message}\n  hand-over ${during + 1}, request start ${failure.at - handOver.term} ms from TERM, end ${failure.end - handOver.term} ms from TERM\n  ${handOver.parts}`
        : `${failure.message}\n  outside all hand-overs, request start ${failure.at} ms, end ${failure.end} ms`;
    }).join("\n");
    process.stdout.write(
      `hand-overs=${HAND_OVERS} block=${BLOCK_MS} requests=${waits.length} writes=${written.length} turns=${turns.length} failed=${failures.length}\n` +
        `TERM to open: median ${byTime[byTime.length >> 1]} ms, worst ${byTime.at(-1)} ms\n` +
        `longest wait ${longest.ms} ms (${longest.what}), hand-over ${during + 1}: ${handOvers[during]?.parts ?? "outside a hand-over"}\n`,
    );

    expect(failures, failureDetails).toEqual([]);
    expect(device.closes.filter((c) => c === 1001).length).toBeGreaterThanOrEqual(HAND_OVERS);
    expect(written.length).toBeGreaterThan(HAND_OVERS);
    expect(turns.length).toBeGreaterThan(HAND_OVERS);

    const memory = new DatabaseSync(path.join(dir, "vectors.db"), { readOnly: true });
    const stored = memory.prepare("SELECT message_text AS text FROM l0_conversations").all() as { text: string }[];
    memory.close();
    const times = new Map<string, number>();
    for (const { text } of stored) times.set(text, (times.get(text) ?? 0) + 1);
    expect(written.filter((w) => times.get(w) !== 1)).toEqual([]);

    const history = new DatabaseSync(path.join(dir, "metadata", "tdai_metadata_default", "metadata.history.db"), { readOnly: true });
    const seqs = history.prepare("SELECT seq FROM device_capture_rows").all() as { seq: number }[];
    const marks = history.prepare("SELECT turn_id FROM device_capture_turns").all() as { turn_id: string }[];
    history.close();
    const rows = new Set(seqs.map((r) => Number(r.seq)));
    expect(turns.flatMap((t) => t.seqs).filter((s) => !rows.has(s))).toEqual([]);
    expect(turns.filter((t) => marks.filter((m) => m.turn_id === t.id).length !== 1)).toEqual([]);
  }, 600_000);
});
