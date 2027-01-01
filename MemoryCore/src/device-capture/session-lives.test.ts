/**
 * Invented lives of one session: chats, quiet weeks, sends, deletions by the user and restarts, while the object store and
 * Langfuse fail or a chat comes in the middle of a request, Core stops between two steps, and Langfuse loses records of
 * the session while Core or the object store holds its text. No text may be lost, no record in Langfuse may become
 * shorter, and no object may stay that no later step removes.
 *
 * A few lives run by default. ARCHIVE_LIVES gives the number, ARCHIVE_FIRST_LIFE the first one, so that a long run can be
 * cut into parts; a life is the same each time it runs.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ARCHIVE, DAY, MIN, archived, archiving, back, call, cleanUp, conversations, pieces, prove, say, textOf, weekLater } from "./archive-test-support.js";
import { batch, DEV, mark } from "./sessions-test-support.js";
import { captureFrame } from "./test-support.js";

const LIVES = Number(process.env.ARCHIVE_LIVES ?? 4);
const FIRST = Number(process.env.ARCHIVE_FIRST_LIFE ?? 0);
const STEPS = 25;
const KEY = { userId: "user-a", teamId: "team-1", tool: "claude", sessionId: "s-1", subagentId: "" };

/** The most calls that one life has. */
const MOST = 60;
/** The text of a session that never left, after each of its calls. */
const texts: string[] = [""];

beforeAll(async () => {
  const { h } = await archiving();
  for (let k = 1; k <= MOST; k++) {
    await say(h, k, k);
    texts.push((await h.store.conversationText(KEY, k)).toString());
  }
  await cleanUp();
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUp();
});

async function life(number: number, seen: Record<string, number>): Promise<void> {
  let seed = number * 7919 + 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const count = (what: string) => void (seen[what] = (seen[what] ?? 0) + 1);

  const { h, lf, objects } = await archiving();
  h.archive!.expiry = true;
  h.open(true, ARCHIVE);

  let turns = 0;
  // Some calls are kept for the chats of the end.
  const chat = async () => {
    if (turns < MOST - 5) await say(h, (turns += 1), turns);
  };
  /** Chats that Core did not acknowledge, since it stopped while it took them: a device sends such a batch again. */
  const unsent: number[] = [];
  const turn = (k: number) => batch(call(2 * k - 1, 2 * k - 1), [mark(`t${k}`, 2 * k)]);
  const sendAgain = async () => {
    while (unsent.length > 0) {
      count("chat sent again");
      await h.send(turn(unsent.shift()!));
    }
  };
  /** A chat in the middle of a request: received, and not waited for to its end, since the drain may wait for that request. */
  const chatMeanwhile = async () => {
    if (turns >= MOST - 5) return;
    const k = (turns += 1);
    const frame = captureFrame(1, `meanwhile-${k}`.padStart(32, "0"), turn(k));
    const reply = await h.service.receiveFrame(DEV, frame, { userKey: "k", serviceId: "default" });
    if (reply!.status >= 300) unsent.push(k);
    await Promise.race([h.service.settle(), new Promise((r) => setTimeout(r, 50))]);
  };
  /** Set from the first time that Langfuse loses a record: until then it holds all of every session that left Core. */
  let lostOnce = false;
  /** Langfuse holds the whole conversation and each of its calls. */
  const whole = () => {
    const [c] = conversations(h);
    const held = lf.conversations()[0];
    return !!c && !!held && Number(held.metadata.cursor) === c.current_cursor && held.input!.length === longest[1] && lf.calls().length === c.current_cursor;
  };
  /** Only while the text is in Core, or in an object that no user asked to delete: else no copy of it would be left. */
  const lose = () => {
    if (!(pieces(h) > 0 || (objects.held.size > 0 && archived(h)[0]?.delete_day !== 0))) return;
    const which = rnd(3);
    const gone = which === 0 ? lf.conversations() : which === 1 ? lf.calls().slice(rnd(lf.calls().length || 1)).slice(0, 1) : [...lf.records.values()];
    if (gone.length === 0) return;
    for (const record of gone) lf.records.delete(record.id);
    lostOnce = true;
    count("Langfuse loses records");
  };

  /** Lets the waits pass: a read that fails once, as after a stall of the machine, is tried again only after a wait. */
  const waitOut = async () => {
    for (let pass = 0; pass < 3; pass++) {
      h.now += 61 * MIN;
      await h.drain();
      await back(h);
    }
  };

  const stops = ["moveToArchive", "deleteArchivedRows", "putBackRows", "takeBack", "dropObjectRow", "beginReturn"] as const;
  const faults = () => {
    const bad = new Map<string, "away" | "chat">();
    for (const what of ["put", "get", "delete", "list", "read", "send"]) {
      const f = rnd(14);
      if (f < 2) bad.set(what, f === 0 ? "away" : "chat");
    }
    /** What the fault does to the next request of this kind; a chat comes only once. */
    const meet = async (what: string): Promise<void> => {
      const fault = bad.get(what);
      if (fault === "chat") {
        bad.delete(what);
        count(`chat during ${what}`);
        await chatMeanwhile();
      } else if (fault === "away") throw new Error(`${what}: no answer`);
    };
    objects.before = meet;
    lf.down = bad.get("read") === "away";
    lf.before = () => (bad.get("read") === "chat" ? meet("read") : Promise.resolve());
    const send = lf.sender.send;
    vi.spyOn(lf.sender, "send").mockImplementation(async (body) => {
      if (bad.get("send") === "away") return { outcome: "down", error: "no answer" } as never;
      await meet("send");
      return send(body);
    });
    if (rnd(6) === 0) {
      const where = stops[rnd(stops.length)]!;
      vi.spyOn(h.store, where).mockImplementationOnce((() => {
        count(`stop at ${where}`);
        throw new Error("the process stops");
      }) as never);
    }
    if (rnd(8) === 0) lose();
  };
  const clear = () => {
    vi.restoreAllMocks();
    objects.before = undefined;
    lf.down = false;
    lf.before = undefined;
  };

  /** A user deletes the session, with the messages that the history holds. */
  const userDeletes = () =>
    h.service.deleteSessionObjects(["session-1"], { userId: "user-a", teamId: "team-1", agentId: "agent-1" }, () =>
      [...h.l0.keys()].map((id) => ({ record_id: id, user_id: "user-a", team_id: "team-1", agent_id: "agent-1", task_id: "default" }) as never));

  let checked = 0;
  let longest = [0, 0];
  const check = async (step: number) => {
    const at = `life ${number}, step ${step}`;
    for (const body of lf.bodies.slice(checked)) {
      for (const record of body.filter((r) => r.name === "conversation")) {
        const now = [Number(record.metadata.cursor), record.input!.length];
        expect(now[0]! >= longest[0]! && now[1]! >= longest[1]!, `${at}: a shorter record was sent`).toBe(true);
        longest = now;
      }
    }
    checked = lf.bodies.length;

    const [c] = conversations(h);
    if (!c) return;
    expect(objects.held.size, at).toBeLessThanOrEqual(1);
    if (pieces(h) > 0) {
      expect(await textOf(h), `${at}: the text in Core`).toBe(texts[c.current_cursor]);
    } else {
      // The text left Core: Langfuse holds all of it, or, once it has lost records, else the object does.
      if (lostOnce) expect(objects.held.size === 1 || whole(), `${at}: a text that nothing holds`).toBe(true);
      else expect(whole(), `${at}: Langfuse does not hold the text that left`).toBe(true);
      // An object without a row is reached again only by a chat that waits for it.
      if (objects.held.size > 0 && archived(h).length === 0) expect(c.delete_day, `${at}: an object that no step reaches`).not.toBeNull();
    }
  };

  await chat();
  for (let step = 0; step < STEPS; step++) {
    faults();
    const action = rnd(9);
    const before = [pieces(h), archived(h).length, objects.held.size];
    if (action === 0) await chat();
    else if (action === 1) {
      h.now += 61 * MIN;
      await h.drain();
    } else if (action === 2 || action === 3) await prove(h);
    else if (action === 4 && (pieces(h) > 0 || whole())) {
      // After a deletion of a session that Langfuse does not hold, no copy would be left to compare with.
      count("deletion by the user");
      await userDeletes();
    } else {
      h.now += rnd(20) * DAY;
      await h.service.runRetention();
      await h.drain();
    }
    await back(h);
    if (before[0]! > 0 && pieces(h) === 0) count("move");
    if (before[1]! > 0 && before[2]! > 0 && archived(h).length === 0 && objects.held.size === 0 && pieces(h) === 0) count("object ended");
    if (rnd(10) === 0) {
      count("restart");
      clear();
      h.open(true, ARCHIVE);
      await h.drain();
      await back(h);
    }
    clear();
    await sendAgain();
    await check(step);
  }
  for (const line of h.logs) {
    const way = /is back from (its object|Langfuse)/.exec(line)?.[1];
    if (way) count(`return from ${way}`);
    if (line.includes("to be sent again")) count("sent again after a loss");
  }

  // All is well again: the chat that comes now, and every one that waited, goes on where the session was.
  await sendAgain();
  await chat();
  await waitOut();
  expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_conversation_due"), `life ${number}: a chat still waits`).toEqual([]);
  expect(await textOf(h), `life ${number}: the text at the end`).toBe(texts[turns]);
  await prove(h);
  await prove(h);
  await weekLater(h);
  if (lostOnce && pieces(h) > 0) {
    // The comparison of the move found what Langfuse lost: all goes up once more, unless a request is gone for good. The
    // same version goes again only after a wait, which is at most a day.
    h.now += DAY;
    await prove(h);
    await prove(h);
    await weekLater(h);
    if (pieces(h) > 0) {
      count("stays in Core after a loss");
      expect(h.logs.some((l) => l.includes("cannot be sent again")), `life ${number}: the text stays without a reason`).toBe(true);
      expect(await textOf(h), `life ${number}: the text that stays`).toBe(texts[turns]);
      return;
    }
  }
  expect([pieces(h), objects.held.size, archived(h).length], `life ${number}: the move at the end`).toEqual([0, 1, 1]);
  h.now += 31 * DAY;
  await h.service.runRetention();
  expect([objects.held.size, archived(h).length], `life ${number}: the end of the object`).toEqual([0, 0]);
  await chat();
  await waitOut();
  expect(await textOf(h), `life ${number}: back from Langfuse`).toBe(texts[turns]);
}

describe("invented lives of a session", () => {
  const seen: Record<string, number> = {};
  for (let number = FIRST; number < FIRST + LIVES; number++) {
    it(`keeps every text and leaves no object in life ${number}`, () => life(number, seen), 60_000);
  }
  afterAll(() => void process.stdout.write(`lives ${FIRST}..${FIRST + LIVES - 1}: ${JSON.stringify(seen)}\n`));
});
