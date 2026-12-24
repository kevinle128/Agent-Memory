/**
 * A stop of the process at any point loses no row, stores none twice, and leaves every turn and its history as a run without a
 * stop does, also when the switch of the second file is different after the restart.
 */

import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { CaptureBatch } from "./service.js";
import type { Job } from "./sessions-crash-child.js";
import { batch, exchanges, mark, rig, type Rig } from "./sessions-test-support.js";

const CHILD = fileURLToPath(new URL("./sessions-crash-child.ts", import.meta.url));
const PACKAGE = fileURLToPath(new URL("../..", import.meta.url));
const folders: string[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});
const folder = (from?: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "crash-"));
  folders.push(dir);
  if (from) cpSync(from, dir, { recursive: true });
  return dir;
};

/** Runs a job in its own process; `killed` says how it ended. `killAfterMs` counts from the first upload. */
function run(job: Job, killAfterMs?: number): Promise<{ killed: boolean; points: number; errors: string; ms: number }> {
  const file = path.join(folder(), "job.json");
  writeFileSync(file, JSON.stringify(job));
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD, file], { cwd: PACKAGE, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let errors = "";
    let ready = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    child.stdout.on("data", (d) => {
      out += d;
      if (ready || !out.includes("ready")) return;
      ready = performance.now();
      if (killAfterMs !== undefined) timer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
    });
    child.stderr.on("data", (d) => (errors += d));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done({ killed: signal === "SIGKILL", points: Number(/points=(\d+)/.exec(out)?.[1] ?? NaN), errors: code ? errors.slice(-2000) : "", ms: performance.now() - ready });
    });
  });
}

/** A few at a time: each one is a process of its own. */
async function each<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

interface Period {
  sessionsFile: boolean;
  batches: CaptureBatch[];
  identityDown?: boolean;
  noticesDown?: boolean;
  /** Puts something into the history file before the period, as an earlier build would have left it. */
  before?: (h: Rig) => void;
}

async function inProcess(dir: string, period: Period): Promise<Rig> {
  const h = rig(dir);
  h.identityDown = !!period.identityDown;
  h.noticesDown = !!period.noticesDown;
  h.sender = { send: async () => ({ outcome: "sent" }) };
  period.before?.(h);
  h.open(period.sessionsFile);
  for (const b of period.batches) await h.send(b);
  await h.drain();
  h.close();
  return h;
}

/** What must be the same however often the process stopped. */
async function outcome(dir: string) {
  const h = rig(dir);
  h.open(true);
  // Two passes: the first one finishes what a stop left, without any new upload.
  await h.drain();
  await h.drain();
  const read = await h.read();
  h.close();
  const rows = await h.rows();
  expect(new Set(rows.map((r) => `${r.stream}/${r.seq}`)).size).toBe(rows.length);
  return { rows: rows.map(({ stream, seq, hash }) => [stream, seq, hash]), turns: h.turns(), history: read.history };
}

/**
 * Runs the periods before the last one, then the last one in a child that dies after each durable point in turn. After each stop
 * the uploads of that period come again, with the switch as `restart` says, and the result is that of a run without a stop.
 */
async function killEverywhere(periods: Period[], o: { restart?: boolean; stepRows?: number; everyNth?: number } = {}) {
  const start = folder();
  for (const period of periods.slice(0, -1)) await inProcess(start, period);
  const last = periods.at(-1)!;
  const restart = { ...last, before: undefined, sessionsFile: o.restart ?? last.sessionsFile };
  if (last.before) last.before(rig(start));
  const job = (dir: string): Job => ({ dir, sessionsFile: last.sessionsFile, batches: last.batches, identityDown: last.identityDown, noticesDown: last.noticesDown, stepRows: o.stepRows });

  const whole = folder(start);
  const { points, errors } = await run(job(whole));
  expect(errors).toBe("");
  await inProcess(whole, restart);
  const expected = await outcome(whole);
  // Some period of the case really writes the sessions file.
  const h = rig(whole);
  if (periods.some((p) => p.sessionsFile)) expect(h.query(h.sessions, "SELECT 1 FROM device_capture_streams").length).toBeGreaterThan(0);

  const at = Array.from({ length: points }, (_, i) => i).filter((i) => i % (o.everyNth ?? 1) === 0);
  await each(at, async (killAfter) => {
    const dir = folder(start);
    expect((await run({ ...job(dir), killAfter })).killed, `stop after point ${killAfter}`).toBe(true);
    await inProcess(dir, restart);
    expect(await outcome(dir), `stop after point ${killAfter}`).toEqual(expected);
    rmSync(dir, { recursive: true, force: true });
  });
  return points;
}

const asked = (from: number) => exchanges(from).slice(0, 2);
const reply = (open: number, seq: number) => ({ ...exchanges(open)[2]!, seq });

/** Stored turns, batches behind a hole (processed past), one of them in a turn, batches behind a second hole, and an open mark. */
const history: CaptureBatch[] = [
  batch(asked(1), [mark("t1", 2)]),
  batch(exchanges(3), [mark("t2", 5)]),
  ...Array.from({ length: 10 }, (_, i) => batch(exchanges(9 + 3 * i), i === 0 ? [mark("t5", 11)] : [])),
  batch(exchanges(42)),
  batch(exchanges(45).slice(0, 2), [mark("t3", 47)]),
];
/**
 * The rows of the gap, what the device still holds (the waiting batches of the process before are gone with it), a late reply,
 * the rest of the open mark and a new turn.
 */
const after: CaptureBatch[] = [batch(exchanges(6)), batch(exchanges(39)), history.at(-2)!, history.at(-1)!, batch([exchanges(45)[2]!]), batch([reply(1, 48)]), batch(exchanges(49), [mark("t4", 51)])];

describe("a stop during the take-over of a stream and the moves of its turns", { timeout: 180_000 }, () => {
  it("loses nothing at any durable point", async () => {
    const points = await killEverywhere([{ sessionsFile: false, batches: history }, { sessionsFile: true, batches: after }], { stepRows: 1 });
    process.stdout.write(`take-over and moves: stopped after each of ${points} points\n`);
    expect(points).toBeGreaterThan(20);
  });

  it("loses nothing when the switch is off again after the restart", async () => {
    await killEverywhere([{ sessionsFile: false, batches: history }, { sessionsFile: true, batches: after }], { stepRows: 1, restart: false, everyNth: 3 });
  });
});

/** Three exchanges without their replies in one turn, then one reply in each of the later periods. */
const cycles: Period[] = [
  { sessionsFile: false, noticesDown: true, batches: [batch([...asked(1), ...asked(3).map((r, i) => ({ ...r, seq: 3 + i })), ...asked(5).map((r, i) => ({ ...r, seq: 5 + i }))], [mark("t1", 6)]), batch(exchanges(7), [mark("t2", 9)])] },
  { sessionsFile: true, noticesDown: true, batches: [batch([reply(1, 10)])] },
  { sessionsFile: false, noticesDown: true, batches: [batch([reply(3, 11)])] },
  { sessionsFile: true, noticesDown: true, batches: [batch([reply(5, 12)])] },
];

describe("a stop during a move over the copy of an earlier period", { timeout: 180_000 }, () => {
  it.each([3, 4])("loses nothing in period %i", async (periods) => {
    await killEverywhere(cycles.slice(0, periods), { stepRows: 1 });
  });

  it("loses nothing when the switch is turned on again after the restart", async () => {
    await killEverywhere(cycles.slice(0, 3), { stepRows: 1, restart: true });
  });
});

describe("a stop while open marks of the history file complete", { timeout: 180_000 }, () => {
  it("completes each mark once, with what an earlier build had left on it", async () => {
    const items = (h: Rig) => {
      const db = new DatabaseSync(h.old);
      const insert = db.prepare("INSERT OR IGNORE INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES ('dev-a', 'stream-1', 'm1', ?, ?)");
      for (let i = 0; i < 3; i++) insert.run(i, JSON.stringify({ id: `s1.${i}`, type: "user_message", ts: 1, text: "left by an earlier build" }));
      db.close();
    };
    await killEverywhere(
      [
        { sessionsFile: false, batches: [batch(exchanges(1).slice(0, 2), [mark("m1", 3), mark("m2", 6)])] },
        { sessionsFile: true, before: items, batches: [batch([exchanges(1)[2]!, ...exchanges(4)])] },
      ],
      { stepRows: 1 },
    );
  });
});

describe("a stop at a random moment", { timeout: 180_000 }, () => {
  it("loses nothing over thirty runs, and nothing inside the write of a receipt", async () => {
    const start = folder();
    await inProcess(start, { sessionsFile: false, batches: history });
    const last: Period = { sessionsFile: true, batches: after };
    const job = (dir: string): Job => ({ dir, sessionsFile: true, batches: after, stepRows: 1 });
    const whole = folder(start);
    const { ms: length } = await run(job(whole));
    await inProcess(whole, last);
    const expected = await outcome(whole);
    const h = rig(whole);
    expect(h.query(h.sessions, "SELECT 1 FROM device_capture_streams").length).toBeGreaterThan(0);

    const inside = folder(start);
    expect((await run({ ...job(inside), killInTurnsChanged: true })).killed).toBe(true);
    await inProcess(inside, last);
    expect(await outcome(inside)).toEqual(expected);

    let stopped = 0;
    await each(Array.from({ length: 30 }, (_, i) => i), async (i) => {
      const dir = folder(start);
      // Spread over the whole time the uploads and the steps take.
      if ((await run(job(dir), (length * ((i * 7) % 30)) / 30)).killed) stopped += 1;
      await inProcess(dir, last);
      expect(await outcome(dir), `run ${i}`).toEqual(expected);
    });
    process.stdout.write(`random stops: ${stopped} of 30 runs were stopped before their end, uploads of ${Math.round(length)} ms\n`);
  });
});
