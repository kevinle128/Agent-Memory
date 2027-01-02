import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { openSession, type SessionObject } from "./archive-object.js";
import { MIN, pieceRows, archived, openArchived, pieces, rowSeqs } from "./archive-test-support.js";
import { back, cleanUp, DAY, finish, late, laterRow, checkExport, seed, send, standInLangfuse, start, userDeletes, type Chat, type Core, type Remote } from "./archive-stops-chat.js";
import { diskObjects, files, watch, type Pending } from "./archive-stops-disk.js";
import { openRow } from "./row-form.js";
import { isConversationRow } from "./conversation.js";
import { rig, T0, type Rig } from "./sessions-test-support.js";

const root = mkdtempSync(join(tmpdir(), "archive-stops-"));
afterAll(async () => {
  await cleanUp();
  rmSync(root, { recursive: true, force: true });
});

function folder(from?: string) {
  const dir = mkdtempSync(join(root, "copy-"));
  if (from) cpSync(from, dir, { recursive: true });
  return dir;
}

type Stop = { moved?: boolean; source?: "records"; resend?: boolean; deleted?: boolean; dir: string; name: string; pending?: Pending; chat: Chat };
const copy = (c: Core, name: string, pending?: Pending): Stop => ({
  dir: folder(c.h.dir), name, pending, chat: structuredClone({ ...c.chat, now: c.h.now }),
});
const reopen = (stop: Stop, lf: Remote) => start(folder(stop.dir), structuredClone(stop.chat), lf);
const daily = (c: Core) => c.h.service["archive"]!.run();

async function capture(c: Core, operation: (c: Core) => Promise<void>) {
  const stops: Stop[] = [];
  let tracing = operation !== send;
  c.events.point = (name, pending) => {
    if (!tracing && !name.includes("DELETE FROM archived")) return;
    tracing = true;
    c.messages.save();
    stops.push(copy(c, name, pending));
  };
  const restore = watch(c.h, c.events.point);
  try {
    await operation(c);
    await back(c.h);
    assert.deepEqual(c.warnings, []);
    assert.ok(stops.length, "no durable point");
    if (operation === send) {
      const hasObject = stops.some((p) => p.name === "delete");
      const end = stops.findIndex((p) => hasObject ? p.name === "delete" : p.name.includes("INSERT INTO conversation_pieces"));
      assert.ok(end >= 0, "the chat did not return");
      return stops.slice(0, end + 1);
    }
    return stops;
  } finally {
    restore();
    c.events.point = () => {};
  }
}

function state(dir: string) {
  const h = rig(dir);
  const read = (table: string) => h.query(h.sessions, "SELECT * FROM device_capture_" + table + " ORDER BY rowid");
  return {
    rows: read("rows"), pieces: read("conversation_pieces"), archive: archived(h), chat: read("conversations"),
    objects: diskObjects(dir, () => {}).data, records: files(dir, "records", null).data,
  };
}

async function killed(before: Stop, points: Stop[], lf: Remote) {
  const child = fileURLToPath(new URL("./archive-stops-child.ts", import.meta.url));
  const durable = points.filter((p) => !p.pending);
  assert.ok(durable.length >= 5);
  for (const [i, stop] of durable.slice(0, 5).entries()) {
    const dir = folder(before.dir);
    const proc = spawn(process.execPath, ["--import", "tsx", child, dir, lf.connection.host, String(before.chat.now), String(i + 1)], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)), timeout: 15000,
    });
    let error = "";
    proc.stderr.on("data", (data) => (error += data));
    const signal = await new Promise((resolve, reject) => {
      proc.on("error", reject);
      proc.on("close", (_, signal) => resolve(signal));
    });
    assert.equal(signal, "SIGKILL", error);
    assert.deepEqual(state(dir), state(stop.dir), stop.name);
  }
}

async function checkRows(h: Rig, object: SessionObject) {
  const rows = h.query<{ seq: number; ex: string; body: Uint8Array }>(h.sessions, "SELECT seq, ex, body FROM device_capture_rows");
  for (const row of object.rows) {
    const found = rows.find((r) => r.seq === row.seq);
    assert.ok(found, "incomplete return, missing row " + row.seq);
    assert.equal(found.ex, row.ex);
    const raw = await openArchived(object, row);
    assert.deepEqual(Buffer.from(found.body), row.body, "bytes of row " + raw.seq);
  }
}

async function beforeStart(stop: Stop, object: SessionObject, moving: boolean) {
  const h = rig(stop.dir);
  const records = files(stop.dir, "records", new Map<string, { input?: string; output?: string }>()).data;
  const held = [...diskObjects(stop.dir, () => {}).data.values()];
  const inCore = pieces(h) > 0;
  stop.moved = !moving || !inCore;
  const bytes: string[] = [];
  const rows = h.query<{ seq: number; body: Uint8Array }>(h.sessions, "SELECT seq, body FROM device_capture_rows ORDER BY seq");
  for (const row of rows) {
    if (isConversationRow(row.body) && !inCore) continue;
    const raw = isConversationRow(row.body) ? h.conversationRow(h.sessions, row.body) : await openRow(true, Buffer.from(row.body));
    bytes.push(Buffer.from(raw.raw ?? "", "base64").toString());
  }
  if (moving && inCore) {
    for (const row of stop.chat.calls[0]!.rows) assert.ok(rows.some((r) => r.seq === row.seq), "raw rows before the move, missing " + row.seq);
  }
  if (inCore && !moving) {
    if (stop.source === "records") assert.deepEqual(rows.filter((r) => object.rows.some((o) => o.seq === r.seq && o.kind !== "ws-open")), [], "raw rows from Langfuse");
    else await checkRows(h, object);
    assert.equal(pieceRows(h).map((p) => p.text).join(""), Buffer.concat(object.pieces.map((p) => p.text)).toString(), "text after return");
  }
  for (const body of held) {
    const opened = await openSession(body, object.cursor);
    for (const row of opened.rows) bytes.push(Buffer.from((await openArchived(opened, row)).raw ?? "", "base64").toString());
  }
  for (const r of records.values()) bytes.push(r.input ?? "", r.output ?? "");
  for (const call of stop.chat.calls) {
    assert.ok(bytes.some((s) => s.includes(call.text)), "no copy of request " + call.seq);
    if (call.answer) assert.ok(bytes.some((s) => s.includes(call.answer!)), "no copy of answer " + call.seq);
  }
}

async function checkLate(c: Core) {
  const row = c.chat.calls[0]!.rows.at(-1)!;
  const [stored] = c.h.query<{ body: Uint8Array }>(c.h.sessions, "SELECT body FROM device_capture_rows WHERE seq = ?", row.seq);
  assert.ok(stored, "late reply gone from Core, row " + row.seq);
  assert.equal((await openRow(true, Buffer.from(stored.body))).raw, row.raw);
}

type Event = "quiet" | "open" | "marked" | "fresh" | "late" | "store down" | "export down" | "user" | "pending";
async function replay(stop: Stop, lf: Remote, event: Event, object: SessionObject) {
  const c = reopen(stop, lf);
  const { h, disk, chat } = c;
  const waiting = archived(h)[0];
  const fromObject = disk.data.size > 0 && !pieces(h);
  const before = rowSeqs(h);
  const marked = event === "fresh" || event === "marked";
  try {
    if (event === "pending") {
      let completed = false;
      const restore = watch(h, () => {
        if (!completed) disk.complete(stop.pending!);
        completed = true;
      });
      try {
        await send(c);
        assert.ok(completed);
      } finally {
        restore();
      }
    }
    if (event === "store down") disk.fail.push(new Error("503"), new Error("body ended early"));
    let failedOnce = false;
    if (event === "export down") lf.before = async () => {
      failedOnce = true;
      lf.down = true;
      lf.before = async () => { lf.down = false; };
    };
    if (event === "user") {
      await userDeletes(c);
      if (!stop.moved) assert.deepEqual(rowSeqs(h), before);
      else if (waiting?.moved_at === null) assert.equal(archived(h)[0]?.delete_day, 0);
      else if (fromObject) assert.equal(disk.data.size, 0, "user deletion left the object");
    }
    if (event === "late") await late(c, !!stop.moved && chat.calls.length === 1);
    if (marked || event === "open") await send(c, event === "fresh", marked);
    if (marked && fromObject && stop.deleted && waiting?.delete_day === 0) {
      assert.deepEqual(archived(h), [], "the chat did not cancel the deletion");
    }
    await h.drain();
    await back(h);
    if (marked && fromObject && pieces(h)) await checkRows(h, object);

    for (let i = 0; i < (event === "store down" ? 3 : 2); i++) {
      await h.service.runRetention();
      await back(h);
      h.now += DAY;
      await h.drain();
      await back(h);
    }
    if (event === "user" && !stop.moved) assert.equal(h.store.conversationPlace(1), "s3", "a deletion before the move stopped it");
    if ((event === "user" && stop.moved && waiting) || (stop.deleted && event === "quiet")) {
      assert.equal(disk.data.size, 0, "object still present after user deletion");
      assert.deepEqual(archived(h), []);
    }
    if (event === "late" && chat.calls[0]!.lateAfterMove) await checkLate(c);
    if (event === "open") {
      for (const row of chat.calls.at(-1)!.rows) {
        const [stored] = h.query<{ body: Uint8Array }>(h.sessions, "SELECT body FROM device_capture_rows WHERE seq = ?", row.seq);
        assert.ok(stored, "new request in no place, row " + row.seq);
        assert.equal((await openRow(true, Buffer.from(stored.body))).raw, row.raw, "unmarked row " + row.seq);
      }
      const body = [...disk.data.values()][0];
      const fromDisk = !pieces(h) && body ? await openSession(body, object.cursor) : undefined;
      await send(c, false, true, true);
      if (fromDisk && pieces(h)) await checkRows(h, fromDisk);
    }
    const body = [...disk.data.values()][0];
    const returnsObject = !pieces(h) && body ? await openSession(body, object.cursor) : undefined;
    const rawBefore = rowSeqs(h);
    await send(c);
    await finish(c);
    if (returnsObject) await checkRows(h, returnsObject);
    else if (!rawBefore.includes(chat.calls[0]!.seq)) {
      const old = rowSeqs(h).filter((n) => object.rows.some((r) => r.seq === n));
      assert.deepEqual(old, rawBefore.filter((n) => object.rows.some((r) => r.seq === n)), "raw rows returned without an object");
    }
    if (event === "late" && chat.calls[0]!.lateAfterMove) await checkLate(c);
    if (event === "store down") assert.equal(disk.fail.length, 0);
    if (event === "export down") assert.ok(failedOnce);
    if (event !== "store down" && event !== "export down") assert.deepEqual(c.warnings, []);
    assert.equal(disk.data.size, 0, "orphan object");
    assert.deepEqual(archived(h), []);
  } finally {
    await back(h);
    h.remove();
  }
}

async function matrix(stops: Stop[], lf: Remote, object: SessionObject, moving = false) {
  const failures: string[] = [];
  let pairs = 0;
  for (const [i, stop] of stops.entries()) {
    await beforeStart(stop, object, moving);
    const events: Event[] = ["quiet", "open", "marked"];
    if (stop.chat.socket) events.push("fresh");
    if (stop.pending) events.push("pending");
    if (["put", "before delete", "delete"].includes(stop.name) || /INSERT INTO archived|DELETE FROM rows|INSERT INTO conversation_pieces/.test(stop.name) || stops[i + 1]?.name.includes("INSERT INTO conversation_pieces")) {
      if (!stop.deleted || stop.chat.calls.length === 1) events.push("late");
      events.push("store down", "export down");
      if (!stop.resend || pieces(rig(stop.dir))) events.push("user");
    }
    for (const event of events) {
      pairs++;
      try {
        await replay(stop, lf, event, object);
      } catch (error) {
        failures.push([i, stop.name, event, (error as Error).message.slice(0, 180)].join(" / "));
      }
    }
  }
  assert.ok(pairs > 0, "no stops to replay");
  assert.equal(failures.length, 0, stops.length + " stops, " + pairs + " pairs\n" + failures.join("\n"));
}

export function moves(socket: boolean) {
  it("waits for a later stream row before moving " + (socket ? "a socket" : "an HTTP") + " chat with a late reply", async () => {
    const c = start(folder(), { socket, calls: [], now: T0 }, await standInLangfuse());
    try {
      await seed(c, false);
      await daily(c);
      assert.equal(c.h.store.conversationPlace(1), "core", "moved without a later row");
      await late(c, false);
      await daily(c);
      await finish(c);
      assert.equal(c.h.store.conversationPlace(1), "core");
      await laterRow(c);
      await daily(c);
      const object = await openSession([...c.disk.data.values()][0]!, 1);
      const reply = c.chat.calls[0]!.rows.at(-1)!;
      const row = object.rows.find((r) => r.seq === reply.seq);
      assert.ok(row);
      assert.equal((await openArchived(object, row)).raw, reply.raw);
    } finally {
      c.h.remove();
    }
  });
  it("keeps the chat at each step of the " + (socket ? "socket" : "HTTP") + " move", async () => {
    const lf = await standInLangfuse();
    const c = start(folder(), { socket, calls: [], now: T0 }, lf);
    try {
      await seed(c);
      const before = copy(c, "before");
      const stops = await capture(c, daily);
      const put = stops.find((p) => p.name === "put")!;
      const object = await openSession([...diskObjects(put.dir, () => {}).data.values()][0]!, 1);
      if (socket) await killed(before, stops, lf);
      await matrix(stops, lf, object, true);
    } finally {
      c.h.remove();
    }
  });
}

export function secondMove() {
  it("keeps a reply that arrived after the move in Core and in the next object", async () => {
    const c = start(folder(), { socket: true, calls: [], now: T0 }, await standInLangfuse());
    try {
      await seed(c);
      await daily(c);
      await late(c, true);
      await send(c);
      await finish(c);
      await checkLate(c);
      await laterRow(c);
      c.h.now += 9 * DAY;
      await daily(c);
      const object = await openSession([...c.disk.data.values()][0]!, 2);
      const lateRow = c.chat.calls[0]!.rows.at(-1)!;
      const stored = object.rows.find((row) => row.seq === lateRow.seq);
      assert.ok(stored, "no late reply in the second object");
      assert.equal((await openArchived(object, stored)).raw, lateRow.raw);
    } finally {
      c.h.remove();
    }
  });
}

type Operation = "resume" | "return" | "records" | "expire" | "resend" | "delete" | "delete before the move transaction" | "delete during move" | "delete during return" | "clean";

export function operation(name: Operation) {
  it("keeps all text across stops in the archive operation " + name, async () => {
    const lf = await standInLangfuse();
    let c = start(folder(), { socket: true, calls: [], now: T0 }, lf);
    const restart = (stop: Stop) => {
      c.h.remove();
      c = reopen(stop, lf);
    };
    try {
      await seed(c);
      const move = await capture(c, daily);
      const object = await openSession([...c.disk.data.values()][0]!, 1);
      const removal = move.filter((p) => p.name.includes("INSERT INTO archived") || p.name.includes("DELETE FROM rows"));
      let stops: Stop[] = [];
      switch (name) {
        case "resume":
          for (const [i, start] of removal.entries()) {
            restart(start);
            for (const point of await capture(c, daily)) stops.push({ ...point, name: "restart " + i + " " + point.name });
          }
          break;
        case "records":
          c.h.now += 31 * DAY;
          await daily(c);
          assert.equal(c.disk.data.size, 0);
          stops = (await capture(c, send)).map((p) => ({ ...p, source: "records" }));
          break;
        case "return":
          stops = await capture(c, send);
          break;
        case "expire":
        case "resend":
          c.h.now += 31 * DAY;
          if (name === "resend") {
            lf.records.clear();
            c.records.save();
          }
          stops = await capture(c, daily);
          break;
        case "delete":
          stops = await capture(c, userDeletes);
          break;
        case "delete before the move transaction":
          restart(move.find((p) => p.name === "put")!);
          await userDeletes(c);
          assert.equal(c.h.store.conversationPlace(1), "core");
          await matrix(await capture(c, daily), lf, object, true);
          return;
        case "delete during move":
          restart(removal[1]!);
          stops = await capture(c, async (run) => {
            await userDeletes(run);
            assert.equal(archived(run.h)[0]?.delete_day, 0);
            await daily(run);
          });
          break;
        case "delete during return":
        case "clean": {
          const returns = await capture(c, send);
          if (name === "clean") {
            restart(returns.find((p) => p.name === "before delete")!);
            stops = await capture(c, daily);
          } else {
            restart(returns.filter((p) => p.name.includes("INTO rows"))[1]!);
            stops = await capture(c, userDeletes);
          }
          break;
        }
      }
      if (name === "resend") for (const stop of stops) stop.resend = true;
      if (name.startsWith("delete")) {
        assert.equal(c.disk.data.size, 0, "the object still exists after deletion");
        assert.deepEqual(archived(c.h), []);
        for (const stop of stops) stop.deleted = true;
      }
      await matrix(stops, lf, object);
    } finally {
      c.h.remove();
    }
  });
}

export function deletedLastCopy() {
  describe("a user deleted the last copy during a return after Langfuse lost the chat", () => {
    let waiting: string[];
    let blocked: string[];
    let c: Core;
    let other: Core;
    beforeAll(async () => {
      const lf = await standInLangfuse();
      c = start(folder(), { socket: true, calls: [], now: T0 }, lf);
      try {
        await seed(c);
        await daily(c);
        c.h.now += 31 * DAY;
        lf.records.clear();
        c.records.save();
        const stops = await capture(c, daily);
        const index = stops.findIndex((p) => p.name.includes("INSERT INTO conversation_pieces"));
        assert.ok(index > 0);
        c.h.remove();
        c = reopen(stops[index - 1]!, lf);
        await userDeletes(c);
        await daily(c);
        await daily(c);
        assert.equal(c.disk.data.size, 0);
        assert.equal(pieces(c.h), 0);
        await send(c);
        const { h } = c;
        other = { ...c, chat: { socket: false, session: "other", calls: [], now: h.now } };
        await send(other);
        await send(other);
        await send(c);
        await laterRow(c);
        for (let pass = 0; pass < 10; pass++) {
          h.now += 61 * MIN;
          await h.drain();
          await back(h);
          await h.service.exportPass();
        }
        h.now += 9 * DAY;
        await daily(c);
        waiting = h.query<{ turn_id: string }>(h.sessions, "SELECT turn_id FROM device_capture_conversation_due ORDER BY turn_id").map((r) => r.turn_id);
        blocked = c.chat.calls.slice(1).map((call) => "turn" + call.seq).sort();
      } catch (error) {
        c.h.remove();
        throw error;
      }
    });
    afterAll(() => c?.h.close());
    it("exports and moves both turns of another chat on the same stream while the first chat waits", async () => {
      const { h } = c;
      for (const row of c.chat.calls.slice(1).flatMap((call) => call.rows)) {
        const [stored] = h.query<{ body: Uint8Array }>(h.sessions, "SELECT body FROM device_capture_rows WHERE seq = ?", row.seq);
        assert.ok(stored, "missing row of the waiting chat " + row.seq);
        const raw = await openRow(true, Buffer.from(stored.body));
        assert.equal(raw.raw, row.raw);
        assert.equal(raw.req, row.req);
      }
      assert.equal(c.lf.conversations().length, 1, "the other chat has no conversation in Langfuse, waiting: " + waiting.join(", "));
      checkExport(other);
      assert.deepEqual(waiting, blocked);
      const [archive] = archived(h);
      assert.ok(archive);
      const object = await openSession(c.disk.data.get(archive.path)!, 2);
      for (const call of other.chat.calls) assert.ok(object.rows.some((r) => r.seq === call.seq));
    });
    it.fails("a new chat can finish when the old text no longer exists", () => {
      assert.deepEqual(waiting.filter((turn) => blocked.includes(turn)), []);
    });
  });
}
