/** A new chat of a moved session: its text comes back, from the object or else from Langfuse, and the chat goes on where it was. */

import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSession } from "./archive-object.js";
import { READ_ALL } from "./read-access.js";
import { s3Call, s3Store } from "./s3-client.js";
import { ARCHIVE, DAY, MIN, SESSION, archived, archiving, back, bodies, call, cleanUp, conversations, count, cut, day, moved, pieceRows, pieces, prove, quiet, rowSeqs, say, textOf, weekLater } from "./archive-test-support.js";
import { AGENT, batch, DEV, mark, sha, STREAM, T0, type Rig } from "./sessions-test-support.js";
import type { CaptureRow } from "./store.js";
import { isPieced, piecesOf } from "./row-pieces.js";
import { claudeSse, httpRequest, httpResponse } from "./test-support.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUp();
});

type Moved = Awaited<ReturnType<typeof moved>>;
type Langfuse = Moved["lf"];

/** A Core whose sessions never left, after `turns` turns of the same chat. */
async function twin(turns = 3) {
  const all = await quiet();
  await say(all.h, turns, 3);
  return all;
}

/** A new chat of the moved session: turn `turn`. */
async function chatAgain(h: Rig, turn = 3): Promise<void> {
  await say(h, turn, turn);
  await back(h);
}

const waiting = (h: Rig) => h.query<{ turn_id: string }>(h.sessions, "SELECT turn_id FROM device_capture_conversation_due ORDER BY turn_id").map((r) => r.turn_id);
const elsewhere = (h: Rig, turnId = "t9") => h.send(batch(call(1, 1, { "x-claude-code-session-id": "s-2" }), [mark(turnId, 2)], { stream: "stream-2" }));
const oldItems = async (h: Rig) => (await h.read()).history.turns.filter((t: { turn_id: string }) => t.turn_id === "t1" || t.turn_id === "t2");
/** The name of the object of a session of the test user. */
const objectOf = (sessionId: string) => `area/${sha(JSON.stringify(["user-a", "team-1", "claude", sessionId, ""]))}`;

describe("a new chat of a moved session", () => {
  it("gets its text and rows back from the object, and goes on as a session that never left", async () => {
    const { h: stayed } = await twin();
    const { h, objects } = await moved();
    const before = { items: await oldItems(h), l0: [...h.l0], notices: [...h.notices] };

    await chatAgain(h);

    expect(pieceRows(h)).toEqual(pieceRows(stayed));
    expect(await h.rows()).toEqual(await stayed.rows());
    expect([objects.held.size, archived(h), waiting(h)]).toEqual([0, [], []]);
    expect(conversations(h)).toEqual([{ current_cursor: 3, langfuse_cursor: 2, delete_day: day(h.now + 7 * DAY) }]);
    expect(await oldItems(h)).toEqual(before.items);
    // The old turns give no memory again.
    expect([...h.l0].slice(0, before.l0.length)).toEqual(before.l0);
    expect(h.notices.slice(0, before.notices.length)).toEqual(before.notices);
    expect(h.notices).toHaveLength(before.notices.length + 1);

    await prove(h);
    expect(conversations(h)).toMatchObject([{ current_cursor: 3, langfuse_cursor: 3 }]);
    await weekLater(h);
    const object = await openSession([...objects.held.values()][0]!, 3);
    expect(Buffer.concat(object.pieces.map((p) => p.text)).toString()).toBe(await textOf(stayed));
  });

  it("keeps waiting while the store is away, asks again later each time, and never begins from zero", async () => {
    const { h: stayed } = await twin();
    const { h, lf, objects } = await moved();
    let gets = 0;
    let down = true;
    objects.before = (what) => {
      if (what !== "get") return;
      gets++;
      if (down) throw new Error("S3 GET: no answer");
    };
    let asked = 0;
    lf.before = async () => void asked++;

    await chatAgain(h);

    const sevenDays = day(h.now + 7 * DAY);
    expect([gets, asked, pieces(h), archived(h), waiting(h)]).toEqual([1, 0, 0, [], ["t3"]]);
    expect(conversations(h)).toEqual([{ current_cursor: 2, langfuse_cursor: 2, delete_day: sevenDays }]);
    await elsewhere(h);
    expect([count(h, "device_capture_conversations"), pieces(h), waiting(h)]).toEqual([2, 1, ["t3"]]);

    const ask = async (after: number) => {
      h.now += after;
      await h.drain();
      await back(h);
      return gets;
    };
    let expected = 1;
    for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
      expect(await ask(minutes * MIN - 1)).toBe(expected);
      expect(await ask(1)).toBe(++expected);
    }
    await ask(2 * DAY);
    // The day of the session counts from the chat, not from the last try.
    expect(conversations(h)[0]!.delete_day).toBe(sevenDays);
    expect(h.logs.filter((l) => l.includes("did not come back")).length).toBeGreaterThan(1);

    down = false;
    await ask(60 * MIN);
    expect(await textOf(h)).toBe(await textOf(stayed));
    expect(waiting(h)).toEqual([]);
  });

  it("takes the text from Langfuse when the store has no such object, and needs no new sending for the next move", async () => {
    const { h: stayed, lf: stayedLangfuse } = await twin();
    const { h, lf, objects } = await moved();
    objects.held.clear();

    await chatAgain(h);

    expect(await textOf(h)).toBe(await textOf(stayed));
    const calls = (rig: Rig) => pieceRows(rig).map(({ n, ranges, sha256, answer_sha256 }) => ({ n, ranges, sha256, answer_sha256 }));
    expect(calls(h)).toEqual(calls(stayed));
    expect(pieceRows(h)[2]).toEqual(pieceRows(stayed)[2]);
    // The raw rows of the old calls are gone for good.
    expect(rowSeqs(h)).toEqual([5, 6]);

    const sent = lf.bodies.length;
    await prove(h);
    await prove(stayed);
    expect(lf.bodies.slice(sent).flat().flatMap((c) => c.metadata.call ?? [])).toEqual(["3"]);
    // The record says of this session what it says of one that never left.
    expect(lf.conversations()[0]!.metadata.proof).toBe(stayedLangfuse.conversations()[0]!.metadata.proof);
    const after = lf.bodies.length;
    await weekLater(h);
    expect([lf.bodies.length, pieces(h), objects.held.size]).toEqual([after, 0, 1]);
  });

  it("keeps the text of a session that came back from Langfuse when its record is then damaged", async () => {
    const { h, lf, objects } = await moved();
    objects.held.clear();
    await chatAgain(h);
    await prove(h);
    lf.conversations()[0]!.input = "{}]}";
    const sent = lf.bodies.length;
    await weekLater(h);
    await prove(h);
    expect([pieces(h), objects.held.size, lf.bodies.length]).toEqual([3, 0, sent]);
    expect(conversations(h)).toMatchObject([{ current_cursor: 3, langfuse_cursor: 3 }]);
    expect(h.logs.filter((l) => l.includes("Langfuse does not hold"))).toHaveLength(1);
  });

  const unequal: [string, (lf: Langfuse) => void][] = [
    ["a record without a proof", (lf) => delete lf.conversations()[0]!.metadata.proof],
    ["more text than any range reaches", (lf) => void (lf.conversations()[0]!.input = `${lf.conversations()[0]!.input!.slice(0, -2)},{}]}`)],
    ["another answer of a call", (lf) => void (lf.calls()[0]!.output = "something else")],
    ["no record of a call", (lf) => void lf.records.delete(lf.calls()[1]!.id)],
    ["no record of the conversation", (lf) => void lf.records.delete(lf.conversations()[0]!.id)],
    ["another cursor", (lf) => void (lf.conversations()[0]!.metadata.cursor = "3")],
    ["a call record of another number", (lf) => void (lf.calls()[0]!.metadata.call = "9")],
    ["no answer", (lf) => void (lf.down = true)],
  ];
  for (const [what, spoil] of unequal) {
    it(`takes nothing from Langfuse that gives ${what}, and goes on when it is right again`, async () => {
      const { h: stayed } = await twin();
      const { h, lf, objects } = await moved();
      objects.held.clear();
      const right = structuredClone([...lf.records]);
      spoil(lf);

      await chatAgain(h);

      expect([pieces(h), rowSeqs(h), waiting(h)]).toEqual([0, [5, 6], ["t3"]]);
      expect(h.logs.filter((l) => l.includes("did not come back"))).toHaveLength(1);

      lf.down = false;
      lf.records.clear();
      for (const [id, copy] of structuredClone(right)) lf.records.set(id, copy);
      h.now += MIN;
      await h.drain();
      await back(h);
      expect(await textOf(h)).toBe(await textOf(stayed));
    });
  }

  it("uses no damaged object, writes nothing, and goes on when the object is whole", async () => {
    const { h: stayed } = await twin();
    const { h, lf, objects } = await moved();
    const [path, whole] = [...objects.held][0]!;
    const damaged = Buffer.from(whole);
    damaged[10]! ^= 1;
    objects.held.set(path, damaged);
    let asked = 0;
    lf.before = async () => void asked++;

    await chatAgain(h);
    expect([asked, pieces(h), rowSeqs(h), waiting(h), objects.held.size]).toEqual([0, 0, [5, 6], ["t3"], 1]);

    objects.held.set(path, whole);
    h.now += MIN;
    await h.drain();
    await back(h);
    expect(await textOf(h)).toBe(await textOf(stayed));
  });

  it("gets its text back with both settings off", async () => {
    const { h: stayed } = await twin();
    const { h } = await moved();
    h.archive!.move = false;
    h.open(true, { ...ARCHIVE, sessionArchive: false });
    await chatAgain(h);
    expect(await textOf(h)).toBe(await textOf(stayed));
  });

  it("asks the store once when more chats come while it answers, and holds none of another session", async () => {
    const { h: stayed } = await twin(4);
    const { h, objects } = await moved();
    let gets = 0;
    objects.before = async (what) => {
      if (what !== "get") return;
      gets++;
      await say(h, 4, 4);
      await elsewhere(h);
      expect(count(h, "device_capture_conversations")).toBe(2);
    };
    await chatAgain(h);
    expect([gets, waiting(h)]).toEqual([1, []]);
    expect(pieceRows(h).slice(0, 4)).toEqual(pieceRows(stayed));
  });

  it("writes over no row that is there", async () => {
    const { h, objects } = await moved();
    const columns = "device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t";
    h.store.connection().exec(`INSERT INTO device_capture_rows (${columns}, body) VALUES ('${DEV.deviceId}', 'stream-1', 2, 'user-a', 'res', 'claude', 'e1', NULL, NULL, 1, x'00')`);
    await chatAgain(h);
    expect(objects.held.size).toBe(0);
    expect(bodies(h).find((r) => r.seq === 2)!.body).toEqual(new Uint8Array([0]));
  });

  it("says why its turn waits when no object store is configured", async () => {
    const { h } = await moved();
    h.archive = undefined;
    h.open(true, { ...ARCHIVE, sessionArchive: false });
    await say(h, 3, 3);
    expect([pieces(h), waiting(h)]).toEqual([0, ["t3"]]);
    expect(h.logs.filter((l) => l.includes("no object store is configured"))).toHaveLength(1);
  });

  it("brings back a session that was built again, whose numbers begin above 1", async () => {
    const { h: stayed } = await twin();
    const { h, objects } = await quiet();
    expect(await h.store.takeApart(1)).toBe(true);
    await h.drain();
    await prove(h);
    await weekLater(h);
    objects.held.clear();
    await chatAgain(h);
    expect(await textOf(h)).toBe(await textOf(stayed));
    expect(pieceRows(h).map((p) => p.n)).toEqual([3, 4, 5]);
  });

  it("is still in Core when a late reply sets its cursor below its first number, and its next chat goes on", async () => {
    const { h: stayed } = await twin();
    const { h } = await quiet();
    expect(await h.store.takeApart(1)).toBe(true);
    await h.drain();
    await prove(h);
    // A late reply for the first call: what Langfuse is proved to hold now ends before the first number of the session.
    h.store.unproveCall(DEV.deviceId, STREAM, 1);
    expect(conversations(h)).toMatchObject([{ current_cursor: 4, langfuse_cursor: 2 }]);
    expect(h.store.conversationPlace(1)).toBe("core");
    await chatAgain(h);
    expect(await textOf(h)).toBe(await textOf(stayed));
    expect(pieceRows(h).map((p) => p.n)).toEqual([3, 4, 5]);
  });
});

describe("a stop in the middle of a way back", () => {
  const stops: [string, (all: Moved) => void][] = [
    ["before the store answers", ({ objects }) => (objects.before = (what) => { if (what === "get") throw new Error("the process stops"); })],
    ["before the text is stored", ({ h }) => void vi.spyOn(h.store, "takeBack").mockRejectedValueOnce(new Error("the process stops"))],
  ];
  for (const [when, stop] of stops) {
    it(`is ended after the next start, ${when}`, async () => {
      const { h: stayed } = await twin();
      const all = await moved();
      const { h, objects } = all;
      stop(all);
      await chatAgain(h);
      expect([pieces(h), archived(h), waiting(h)]).toEqual([0, [], ["t3"]]);
      vi.restoreAllMocks();
      objects.before = undefined;
      h.open(true, ARCHIVE);
      await h.drain();
      await back(h);
      expect(await textOf(h)).toBe(await textOf(stayed));
      expect(rowSeqs(h)).toEqual([1, 2, 3, 4, 5, 6]);
      expect([objects.held.size, waiting(h)]).toEqual([0, []]);
    });
  }

  it("leaves an object that the daily run removes, when the store cannot delete it", async () => {
    const { h, objects } = await moved();
    objects.before = (what) => {
      if (what === "delete") throw new Error("S3 DELETE: HTTP 503");
    };
    await chatAgain(h);
    expect([pieces(h), waiting(h), objects.held.size]).toEqual([3, [], 1]);
    objects.before = undefined;
    await h.service.runRetention();
    expect(objects.held.size).toBe(0);
  });
});


/** A move that was cut, then a new chat of the session while the store says nothing. */
async function cutThenChat() {
  const all = await quiet();
  const before = await all.h.rows();
  await cut(all);
  const left = rowSeqs(all.h);
  all.objects.before = () => {
    throw new Error("S3: no answer");
  };
  await chatAgain(all.h);
  expect([archived(all.h), pieces(all.h), rowSeqs(all.h)]).toEqual([[], 0, [...left, 5, 6]]);
  return { ...all, before };
}

/** The numbers of the raw rows that the export gives, each as often as it gives it. */
const exported = async (h: Rig) => (await h.service.exportAll(DEV.userId, READ_ALL, { offset: 0 })).lines.flatMap((l) => (JSON.parse(l) as { rows: { seq: number }[] }).rows.map((r) => r.seq)).sort((a, b) => a - b);

describe("a new chat of a session whose move was cut", () => {
  it("leaves the requests without their text out of every read, and removes no more rows", async () => {
    const { h } = await cutThenChat();
    expect(rowSeqs(h)).toEqual([1, 2, 3, 5, 6]);
    expect(await exported(h)).toEqual([2, 5, 6]);
    expect((await oldItems(h)).length).toBe(2);
    await h.service.runRetention();
    expect(rowSeqs(h)).toEqual([1, 2, 3, 5, 6]);
  });

  it("is not taken apart by a late mark while its text is away", async () => {
    const { h } = await cutThenChat();
    const stored = bodies(h);
    expect(await h.store.takeApart(1)).toBe(false);
    expect(bodies(h)).toEqual(stored);
  });

  it("is not taken apart either when its requests are not ranges and a reply is gone", async () => {
    const all = await archiving({ ...ARCHIVE, rowPieces: true });
    const { h } = all;
    const body = gzipSync(JSON.stringify({ model: "m", max_tokens: 100, messages: [{ role: "user", content: randomBytes(60_000).toString("base64") }] }));
    const request: CaptureRow = { ...call(1, 1)[0]!, raw: httpRequest("/v1/messages", null, { ...SESSION, "content-encoding": "gzip" }, body).toString("base64") };
    await h.send(batch([request, call(1, 1)[1]!], [mark("t1", 2)]));
    await prove(h);
    await cut(all);
    expect(rowSeqs(h)).toEqual([1]);
    all.objects.before = () => {
      throw new Error("S3: no answer");
    };
    await chatAgain(h, 2);
    expect(archived(h)).toEqual([]);
    expect(await h.store.takeApart(1)).toBe(false);
  });

  it("has every raw row once again when the object comes, and moves and returns again whole", async () => {
    const { h: stayed } = await twin(4);
    const { h, objects } = await cutThenChat();
    objects.before = undefined;
    h.now += MIN;
    await h.drain();
    await back(h);
    expect((await h.rows()).slice(0, 6)).toEqual((await stayed.rows()).slice(0, 6));
    expect(await exported(h)).toEqual([1, 2, 3, 4, 5, 6]);

    await prove(h);
    await weekLater(h);
    expect([pieces(h), rowSeqs(h), objects.held.size]).toEqual([0, [], 1]);
    await chatAgain(h, 4);
    expect(await h.rows()).toEqual(await stayed.rows());
    // Without the answers: only one of the two was proved after its third turn.
    const calls = (rig: Rig) => pieceRows(rig).map(({ answer_sha256: _, ...p }) => p);
    expect(calls(h)).toEqual(calls(stayed));
  });

  it("opens the rows that stayed, byte for byte, when the text comes from Langfuse, and moves and returns again", async () => {
    const { h: stayed } = await twin(4);
    const { h: three } = await twin();
    const { h, objects, before } = await cutThenChat();
    objects.before = undefined;
    objects.held.clear();
    h.now += MIN;
    await h.drain();
    await back(h);
    const old = (rows: { seq: number }[]) => rows.filter((r) => r.seq <= 4);
    expect(old(await h.rows())).toEqual(before.filter((r) => r.seq <= 3));
    expect(await textOf(h)).toBe(await textOf(three));

    await prove(h);
    await weekLater(h);
    expect([pieces(h), rowSeqs(h), objects.held.size]).toEqual([0, [], 1]);
    await chatAgain(h, 4);
    expect(await textOf(h)).toBe(await textOf(stayed));
    expect(old(await h.rows())).toEqual(before.filter((r) => r.seq <= 3));
  });
});

/** A way back that takes one raw row in each step, and stops the process after `steps` of them. */
function stopAfter(h: Rig, steps: number): void {
  const put = h.store.putBackRows.bind(h.store);
  let done = 0;
  vi.spyOn(h.store, "putBackRows").mockImplementation((id, cursor, rows) => {
    if (done++ >= steps) throw new Error("the process stops");
    return put(id, cursor, rows.slice(0, 1));
  });
}

/** Each shared piece has the number of its uses in the rows that are there, and no piece is without a use. */
function sharedPiecesAreRight(h: Rig): void {
  const uses: Record<string, number> = {};
  for (const { body } of bodies(h)) if (isPieced(body)) for (const sha of piecesOf(body)) uses[sha.toString("hex")] = (uses[sha.toString("hex")] ?? 0) + 1;
  const held = h.query<{ sha: Uint8Array; refs: number }>(h.sessions, "SELECT sha, refs FROM device_capture_row_pieces");
  expect(Object.fromEntries(held.map((p) => [Buffer.from(p.sha).toString("hex"), p.refs]))).toEqual(uses);
}

/** Two turns whose requests are stored in shared pieces; the second request repeats the first message. */
async function twoInPieces() {
  const all = await archiving({ ...ARCHIVE, rowPieces: true });
  const said = [randomBytes(60_000).toString("base64"), randomBytes(20_000).toString("base64")];
  for (const turn of [1, 2]) {
    const [request, reply] = call(2 * turn - 1, turn);
    const body = gzipSync(JSON.stringify({ model: "m", max_tokens: 100, messages: said.slice(0, turn).map((content) => ({ role: "user", content })) }));
    await all.h.send(batch([{ ...request!, raw: httpRequest("/v1/messages", null, { ...SESSION, "content-encoding": "gzip" }, body).toString("base64") }, reply!], [mark(`t${turn}`, 2 * turn)]));
  }
  await prove(all.h);
  return all;
}

describe("the raw rows of a way back, which come in short steps before the text", () => {
  // A stop after the last raw row, before the text, is one of the stops above.
  for (const steps of [1, 2, 3]) {
    it(`are each there once after the next start, when Core stops after ${steps} of them`, async () => {
      const { h: stayed } = await twin();
      const { h, objects } = await moved();
      stopAfter(h, steps);
      await chatAgain(h);
      // The text is still away: the object stays, and the chat waits.
      expect([pieces(h), rowSeqs(h).length, objects.held.size, waiting(h)]).toEqual([0, steps + 2, 1, ["t3"]]);
      vi.restoreAllMocks();
      h.open(true, ARCHIVE);
      await h.drain();
      await back(h);
      expect(rowSeqs(h)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(await h.rows()).toEqual(await stayed.rows());
      expect([objects.held.size, waiting(h)]).toEqual([0, []]);
    });
  }

  it("leave the text away between the steps: the reads go on, nothing is taken apart, and each chat waits", async () => {
    const { h } = await moved();
    stopAfter(h, 2);
    await chatAgain(h);
    expect(rowSeqs(h)).toEqual([1, 2, 5, 6]);
    // The request that came back holds only ranges of the text that is away.
    expect(await exported(h)).toEqual([2, 5, 6]);
    expect((await oldItems(h)).length).toBe(2);
    expect(await h.store.takeApart(1)).toBe(false);
    await say(h, 4, 4);
    await back(h);
    expect([pieces(h), waiting(h)]).toEqual([0, ["t3", "t4"]]);
  });

  it("leave a row that is there alone, so that no shared piece is left over or missing", async () => {
    const all = await twoInPieces();
    const { h, objects } = all;
    const before = await h.rows();
    // One exchange is gone, the other is whole and still in pieces.
    await cut(all, 2);
    expect(rowSeqs(h)).toEqual([1, 2]);
    sharedPiecesAreRight(h);
    stopAfter(h, 1);
    await chatAgain(h);
    vi.restoreAllMocks();
    h.open(true, ARCHIVE);
    await h.drain();
    await back(h);
    expect([waiting(h), objects.held.size]).toEqual([[], 0]);
    expect((await h.rows()).slice(0, 4)).toEqual(before);
    sharedPiecesAreRight(h);

    await prove(h);
    await weekLater(h);
    expect([pieces(h), rowSeqs(h), count(h, "device_capture_row_pieces")]).toEqual([0, [], 0]);
  });
});

describe("the daily look at the names in the store", () => {
  it("removes each object that no session needs, and no other", async () => {
    const { h, objects } = await moved();
    await elsewhere(h);
    for (const name of [objectOf("s-2"), "area/another-name"]) objects.held.set(name, Buffer.from("x"));
    await h.service.runRetention();
    expect([...objects.held.keys()].sort()).toEqual([objectOf("s-1"), "area/another-name"].sort());

    // Its row is gone and its text is not back yet: the object is its only copy of the rows.
    h.store.connection().exec("DELETE FROM device_capture_archived");
    await h.service.runRetention();
    expect(objects.held.has(objectOf("s-1"))).toBe(true);
  });
});

// As s3-real.test.ts: skipped unless TEST_S3_ENDPOINT, TEST_S3_ACCESS_KEY and TEST_S3_SECRET_KEY name a server.
const real = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? "",
  region: "us-east-1",
  bucket: `archive-return-${randomBytes(4).toString("hex")}`,
  accessKey: process.env.TEST_S3_ACCESS_KEY ?? "",
  secretKey: process.env.TEST_S3_SECRET_KEY ?? "",
};

describe.skipIf(!real.endpoint)("the way back against a real S3 server", () => {
  it("reads the object and deletes it, and takes a missing one from Langfuse", async () => {
    const { h: stayed } = await twin(4);
    const { h } = await quiet();
    expect((await s3Call(real, "PUT", "")).status).toBe(200);
    const store = s3Store(real);
    h.archive!.objects = store;
    h.open(true, ARCHIVE);
    await weekLater(h);
    await chatAgain(h);
    expect(await store.list("area/")).toEqual([]);
    expect(await h.rows()).toEqual((await stayed.rows()).slice(0, 6));

    await prove(h);
    await weekLater(h);
    for (const name of await store.list("area/")) await store.delete(name);
    await chatAgain(h, 4);
    expect(await textOf(h)).toBe(await textOf(stayed));
  });
});
