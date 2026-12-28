import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { acquireDataLock } from "./data-lock.js";
import type { TdaiGateway } from "./server.js";
import { batch, exchanges, mark } from "../device-capture/sessions-test-support.js";
import { API_KEY, channel, deviceUser, inside, newGateway, portOf, startGateway, stubGatewayEnv } from "./server-lifecycle-test-support.js";

let dir: string;
const running: TdaiGateway[] = [];
let lines: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "core-lifecycle-"));
  stubGatewayEnv(dir);
  lines = [];
  for (const level of ["debug", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((line: unknown) => void lines.push(String(line)));
});

afterEach(async () => {
  for (const g of running.splice(0)) await g.stop();
  rmSync(dir, { recursive: true, force: true });
});

const start = async () => {
  const out = await startGateway(dir);
  running.push(out.gateway);
  return out;
};

const steps = (prefix: string) => lines.flatMap((l) => new RegExp(`${prefix} step=(\\S+) ms=\\d+$`).exec(l)?.[1] ?? []);

describe("start", () => {
  it("opens no store while another holder has the data, and can be stopped while it waits", async () => {
    const holder = (await acquireDataLock(dir))!;
    const gateway = newGateway(dir);
    running.push(gateway);
    const started = gateway.start();
    await new Promise((r) => setTimeout(r, 300));
    expect(readdirSync(dir).sort()).toEqual(["core.lock.db", "gateway.json"]);
    await gateway.stop();
    await started;
    holder.release();
  });

  it("logs the time of each step of the start and of the capture store", async () => {
    await start();
    expect(steps(" start")).toEqual(expect.arrayContaining(["core", "services", "storage", "webhooks", "listen", "device-logins", "capture-store"]));
    expect(steps("capture-store init")).toEqual(expect.arrayContaining(["open", "tables", "blob-chunks", "indexes"]));
  });
});

const HEADERS = { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "content-type": "application/json" };

/** A request whose body is sent in two parts; the second part goes when `finish` is called. */
function slowRequest(port: number, route: string, body: object) {
  const json = JSON.stringify(body);
  const req = http.request({ host: "127.0.0.1", port, method: "POST", path: route, headers: { ...HEADERS, "content-length": Buffer.byteLength(json) } });
  const answer = new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
    req.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection }));
    });
    req.on("error", reject);
  });
  req.write(json.slice(0, 5));
  return { answer, finish: () => req.end(json.slice(5)) };
}

const metadataUsers = () => {
  const db = new DatabaseSync(path.join(dir, "metadata", "tdai_metadata_default", "metadata.db"), { readOnly: true });
  try {
    return db.prepare("SELECT username FROM meta_users").all().map((r) => (r as { username: string }).username);
  } finally {
    db.close();
  }
};

/** Records every statement that reaches a database that is closed. */
function closedStoreUse(): string[] {
  const used: string[] = [];
  const { exec, prepare } = DatabaseSync.prototype;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (!this.isOpen) used.push(sql);
    return exec.call(this, sql);
  });
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
    if (!this.isOpen) used.push(sql);
    return prepare.call(this, sql);
  });
  return used;
}

/** The lock of the folder, or null when it is still held after a moment. */
async function lockIfFree() {
  const until = performance.now() + 300;
  return acquireDataLock(dir, () => performance.now() > until);
}

/** The files of the data folder that this process has open. */
function openDataFiles(): string[] {
  const root = `${realpathSync(dir)}/`;
  let paths: string[];
  if (existsSync("/proc/self/fd")) {
    paths = readdirSync("/proc/self/fd").flatMap((fd) => {
      try {
        return [readlinkSync(`/proc/self/fd/${fd}`)];
      } catch {
        return [];
      }
    });
  } else {
    paths = execFileSync("lsof", ["-p", String(process.pid), "-Fn"], { encoding: "utf-8" }).split("\n").map((l) => l.slice(1));
  }
  // SQLite keeps the descriptor of a refused lock try open while this process holds the lock: one name counts once.
  return [...new Set(paths.filter((p) => p.startsWith(root)).map((p) => p.slice(root.length)))].sort();
}

/** Holds the next call of `name` until `release`; `reached` resolves when the call is there. */
function hold(target: object, name: string) {
  const t = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const real = t[name]!.bind(target);
  let release!: () => void;
  let enter!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (enter = r));
  t[name] = async (...args) => {
    enter();
    await gate;
    return real(...args);
  };
  return { reached, release };
}

describe("a start that does not finish", () => {
  it("keeps the lock after it failed behind the stores, until a stop has closed them", async () => {
    vi.stubEnv("DEVICE_LOGIN_KEYS", "not a key list");
    const gateway = newGateway(dir);
    running.push(gateway);
    await expect(gateway.start()).rejects.toThrow("DEVICE_LOGIN_KEYS");
    expect(await lockIfFree()).toBeNull();
    await gateway.stop();
    expect(openDataFiles()).toEqual([]);
    const lock = await lockIfFree();
    expect(lock).not.toBeNull();
    lock!.release();
  });

  it.each([
    ["the metadata pool", (g: TdaiGateway) => hold(g, "ensureMetadataStorePool")],
    ["the core, after the metadata pool", (g: TdaiGateway) => hold((g as unknown as { core: object }).core, "initialize")],
  ])("opens nothing more once a stop has begun while it waits for %s", async (_name, holdAt) => {
    const gateway = newGateway(dir);
    running.push(gateway);
    const held = holdAt(gateway);
    const services = vi.spyOn(gateway as unknown as { startIntegratedServices(): Promise<void> }, "startIntegratedServices");
    const started = gateway.start();
    await held.reached;
    const stopped = gateway.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(await lockIfFree()).toBeNull();
    held.release();
    await Promise.all([stopped, started]);
    const lock = await lockIfFree();
    expect(lock).not.toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(openDataFiles()).toEqual(["core.lock.db"]);
    expect(services).not.toHaveBeenCalled();
    expect(inside(gateway).server.listening).toBe(false);
    lock!.release();
  });

  it("keeps the lock when the start step does not settle within its limit", async () => {
    const gateway = newGateway(dir);
    running.push(gateway);
    const held = hold((gateway as unknown as { core: object }).core, "initialize");
    void gateway.start();
    await held.reached;
    await gateway.stop();
    expect(await lockIfFree()).toBeNull();
  });
});

describe("the lock at a stop", () => {
  const freeAfterStop = async (gateway: TdaiGateway) => {
    await gateway.stop();
    const lock = await lockIfFree();
    lock?.release();
    return !!lock;
  };

  it("is free after a stop that closed every store", async () => {
    const { gateway } = await start();
    expect(await freeAfterStop(gateway)).toBe(true);
    expect(openDataFiles()).toEqual([]);
  });

  it("stays held when a store could not be closed", async () => {
    const { gateway } = await start();
    vi.spyOn(SqliteMetadataStore.prototype, "close").mockImplementation(() => {
      throw new Error("close failed");
    });
    expect(await freeAfterStop(gateway)).toBe(false);
  });

  it("stays held when a step of the stop throws, and the stores are closed all the same", async () => {
    const { gateway } = await start();
    const logins = (gateway as unknown as { deviceLogins: { closeChannel(): void } }).deviceLogins;
    const real = logins.closeChannel.bind(logins);
    vi.spyOn(logins, "closeChannel").mockImplementationOnce(() => {
      throw new Error("channel");
    }).mockImplementation(real);
    const store = inside(gateway).deviceCaptureStore;
    expect(await freeAfterStop(gateway)).toBe(false);
    expect(() => store.connection().prepare("SELECT 1")).toThrow("the store is stopped");
    expect(openDataFiles()).toEqual(["core.lock.db"]);
  });
});

describe("stop", () => {
  it("lets a request in flight finish, keeps what it stored and closes its connection", async () => {
    const { gateway, port } = await start();
    const request = slowRequest(port, "/v3/internal/meta/user/init-admin", { username: "kept-user" });
    await new Promise((r) => setTimeout(r, 100));
    const stopped = gateway.stop();
    await new Promise((r) => setTimeout(r, 100));
    request.finish();
    expect(await request.answer).toEqual({ status: 200, connection: "close" });
    await stopped;
    expect(metadataUsers()).toContain("kept-user");
    expect(steps(" stop")).toEqual(["requests", "device-channel", "workers", "stores", "lock"]);
  });

  it("closes the device socket with 1001", async () => {
    const { gateway, port } = await start();
    const device = await channel(port, await deviceUser(gateway));
    await gateway.stop();
    expect((await device.closed).code).toBe(1001);
  });

  it("is not held over its limit by a worker that never settles", async () => {
    const { gateway } = await start();
    const workers = gateway as unknown as Record<string, { stop(): Promise<void> }>;
    for (const name of ["pipelineWorker", "webhookDeliveryWorker"]) {
      expect(workers[name]).toBeTruthy();
      vi.spyOn(workers[name]!, "stop").mockReturnValue(new Promise(() => {}));
    }
    const from = performance.now();
    await gateway.stop();
    expect(performance.now() - from).toBeLessThan(3_000);
    expect(lines.filter((l) => / stop cut=(pipeline-worker|webhooks) ms=\d+$/.test(l))).toHaveLength(2);
    // What was cut can still wake up, so only the end of the process gives the lock away.
    expect(await lockIfFree()).toBeNull();
  });

  it("runs no statement on a closed store after a cut write, which the next start takes up once", async () => {
    const { gateway, port } = await start();
    const user = await deviceUser(gateway);
    const identity = { teamId: "team-1", agentId: "agent-1", taskId: "default" };
    type Deps = { sink: { upsert(rows: { id: string }[]): Promise<void> }; resolveIdentity: () => Promise<object> };
    const deps = () => (inside(running.at(-1)!).deviceCapture as unknown as { d: Deps }).d;
    deps().resolveIdentity = async () => ({ teamId: identity.teamId, identity, reason: null });
    const written: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const upsert = deps().sink.upsert;
    let asked!: () => void;
    const askedFor = new Promise<void>((r) => (asked = r));
    deps().sink.upsert = async (rows) => {
      asked();
      await gate;
      await upsert(rows);
    };
    const used = closedStoreUse();
    const device = await channel(port, user);
    expect((await device.capture(1, batch(exchanges(1), [mark("t0", 3)]))).status).toBe(200);
    await askedFor;
    await gateway.stop();
    release();
    await new Promise((r) => setTimeout(r, 200));
    expect(used).toEqual([]);
    running.splice(0);
    // The write that was cut kept the lock; the process that ran it ends here.
    (gateway as unknown as { dataLock: { release(): void } }).dataLock.release();

    const again = await start();
    deps().resolveIdentity = async () => ({ teamId: identity.teamId, identity, reason: null });
    const real = deps().sink.upsert;
    deps().sink.upsert = async (rows) => {
      written.push(...rows.map((r) => r.id));
      await real(rows);
    };
    const capture = inside(again.gateway).deviceCapture;
    await capture.retryPending();
    await capture.settle();
    expect(written).toHaveLength(2);
    expect(new Set(written).size).toBe(2);
    expect(l0Rows()).toBe(2);
  });
});

const l0Rows = () => {
  const db = new DatabaseSync(path.join(dir, "vectors.db"), { readOnly: true });
  try {
    return Number((db.prepare("SELECT COUNT(*) AS n FROM l0_conversations").get() as { n: number }).n);
  } finally {
    db.close();
  }
};

describe("readiness", () => {
  const ready = async (gateway: TdaiGateway) => (await fetch(`http://127.0.0.1:${portOf(gateway)}/ready`)).status;

  it("answers without a key: 200 while it opens the data and when it is open, and 503 from the start of a stop", async () => {
    const gateway = newGateway(dir);
    running.push(gateway);
    const slow = gateway as unknown as { startDeviceLoginsIfEnabled(): Promise<void> };
    const real = slow.startDeviceLoginsIfEnabled.bind(gateway);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const reached = new Promise<void>((r) => (entered = r));
    slow.startDeviceLoginsIfEnabled = async () => {
      entered();
      await held;
      await real();
    };
    const started = gateway.start();
    await reached;
    expect(await ready(gateway)).toBe(200);
    release();
    await started;
    expect(await ready(gateway)).toBe(200);
    // The server stays open here, so that the answer can be read after the stop began.
    const server = inside(gateway).server;
    const close = vi.spyOn(server, "close").mockImplementation((done) => (done?.(), server));
    vi.spyOn(server, "closeIdleConnections").mockImplementation(() => {});
    vi.spyOn(server, "closeAllConnections").mockImplementation(() => {});
    const stopped = gateway.stop();
    expect(await ready(gateway)).toBe(503);
    await stopped;
    close.mockRestore();
    server.close();
  });
});
