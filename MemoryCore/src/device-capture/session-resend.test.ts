/**
 * A session that Langfuse lost while its object waited: when the days of the object are over, the session comes back to
 * Core, the export sends it again, and it moves again. The row in the table stays until the text is back.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { openSession } from "./archive-object.js";
import { ARCHIVE, DAY, MIN, archived, archiving, back, call, cleanUp, conversations, cut, day, moved, pieces, prove, rowSeqs, say, textOf, type standInLangfuse } from "./archive-test-support.js";
import { AGENT, batch, mark, T0, type Rig } from "./sessions-test-support.js";
import type { CaptureRow } from "./store.js";
import { claudeSse, httpResponse } from "./test-support.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUp();
});

type Langfuse = Awaited<ReturnType<typeof standInLangfuse>>;
type All = Awaited<ReturnType<typeof lost>>;

const STAYS = "the object of conversation=1 stays";
const RAW = [1, 2, 3, 4];

/** A moved session of a Core whose objects go after their day, with what Langfuse and the store hold of it. */
async function lost() {
  const all = await moved();
  all.h.archive!.expiry = true;
  all.h.open(true, ARCHIVE);
  const records = structuredClone([...all.lf.records]);
  const object = await openSession([...all.objects.held.values()][0]!, 2);
  return { ...all, records, object };
}

const forget: [string, (lf: Langfuse) => void][] = [
  ["the record of the conversation", (lf) => void lf.records.delete(lf.conversations()[0]!.id)],
  ["a part of the text", (lf) => void (lf.conversations()[0]!.input = lf.conversations()[0]!.input!.replace("invented", "another"))],
  ["the record of one call", (lf) => void lf.records.delete(lf.calls()[1]!.id)],
  ["the answer of one call", (lf) => void (lf.calls()[0]!.output = "another")],
];
const forgetAll = (lf: Langfuse) => lf.conversations().forEach((c) => lf.records.delete(c.id));

const daysLater = async (h: Rig, days: number) => {
  h.now += days * DAY;
  await h.service.runRetention();
  await back(h);
};
/** The objects of the store, and the rows of the second table. */
const left = ({ h, objects }: All) => [objects.held.size, archived(h).length];
/** The session is back in Core, to be sent again. */
const inCore = (all: All) => {
  expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([0, 0, 2, RAW]);
  expect(conversations(all.h)).toMatchObject([{ current_cursor: 2, delete_day: day(all.h.now) }]);
};
/** Proved again, moved again, and Langfuse and the store hold what they held the first time. */
async function movesAsBefore(all: All): Promise<void> {
  const { h, lf, objects, records, object } = all;
  await prove(h);
  expect(conversations(h)).toMatchObject([{ langfuse_cursor: 2 }]);
  expect(lf.records).toEqual(new Map(records));
  h.archive!.expiry = false;
  await daysLater(h, 1);
  expect([...left(all), pieces(h), rowSeqs(h)]).toEqual([1, 1, 0, []]);
  expect(await openSession([...objects.held.values()][0]!, 2)).toEqual(object);
}

const late: CaptureRow = { seq: 5, t: T0 + 5, kind: "res", ex: "e1", tool: "claude", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, claudeSse("late")).toString("base64") };
/** The next turn of the chat, after the late reply took the number 5. */
const nextTurn = (h: Rig) => h.send(batch(call(6, 5), [mark("t3", 7)]));

describe("a session that Langfuse lost when the days of its object are over", () => {
  it.each(forget)("comes back, goes up and moves again when %s is lost", async (_what, spoil) => {
    const all = await lost();
    spoil(all.lf);
    all.h.archive!.expiry = true;
    await daysLater(all.h, 31);
    inCore(all);
    await movesAsBefore(all);
  });

  const stops: [string, (all: All) => void][] = [
    ["the row is marked", ({ h }) => once(h.store, "beginReturn")],
    ["the first rows are back", ({ h }) => once(h.store, "putBackRows")],
    ["the text is back", ({ h }) => once(h.store, "takeBack")],
    ["the object is deleted", ({ objects }) => {
      objects.before = (what) => {
        if (what === "delete") throw new Error("S3 DELETE: HTTP 503");
      };
    }],
  ];
  /** The next call runs to its end, and then the process stops. */
  function once(store: Rig["store"], name: "beginReturn" | "putBackRows" | "takeBack"): void {
    const real = (store[name] as (...args: unknown[]) => unknown).bind(store);
    vi.spyOn(store, name).mockImplementationOnce((async (...args: unknown[]) => {
      await real(...args);
      throw new Error("the process stops");
    }) as never);
  }

  it.each(stops)("ends the return after a stop when %s", async (_what, stop) => {
    const all = await lost();
    forgetAll(all.lf);
    stop(all);
    await daysLater(all.h, 31);
    vi.restoreAllMocks();
    all.objects.before = undefined;
    all.h.open(true, ARCHIVE);
    await daysLater(all.h, 1);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([0, 0, 2, RAW]);
    await movesAsBefore(all);
  });

  it("ends the next move as a move, without the object, when the process stops in it", async () => {
    const all = await lost();
    forgetAll(all.lf);
    await daysLater(all.h, 31);
    inCore(all);
    await prove(all.h);
    all.h.archive!.expiry = false;
    vi.spyOn(all.h.store, "deleteArchivedRows").mockImplementationOnce(() => {
      throw new Error("the process stops");
    });
    await daysLater(all.h, 1);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([1, 1, 0, RAW]);
    expect(archived(all.h)[0]!.moved_at).toBeNull();
    vi.restoreAllMocks();
    all.objects.before = (what) => {
      if (what === "get") throw new Error("S3 GET: HTTP 503");
    };
    all.h.open(true, ARCHIVE);
    await daysLater(all.h, 1);
    expect([...left(all), rowSeqs(all.h)]).toEqual([1, 1, []]);
    expect(archived(all.h)[0]!.moved_at).not.toBeNull();
  });

  const cannot: [string, (all: All) => unknown, RegExp][] = [
    ["Langfuse does not answer", ({ lf }) => void (lf.down = true), /HTTP 503/],
    ["Langfuse holds a newer version", ({ lf }) => void (lf.conversations()[0]!.metadata.cursor = "3"), /newer version/],
    [
      "the export is off",
      (all) => {
        forgetAll(all.lf);
        all.h.open(true, { conversations: true, sessionArchive: true });
      },
      /is off/,
    ],
    [
      "the move is off",
      (all) => {
        forgetAll(all.lf);
        all.h.archive!.move = false;
        all.h.open(true, ARCHIVE);
      },
      /is off/,
    ],
    [
      "the object is damaged",
      (all) => {
        forgetAll(all.lf);
        for (const body of all.objects.held.values()) body[body.length - 1]! ^= 1;
      },
      /./,
    ],
    [
      "the object holds another text",
      (all) => {
        forgetAll(all.lf);
        all.h.store.connection().exec("UPDATE device_capture_archived SET hash = 'x'");
      },
      /another text|as it moved/,
    ],
  ];
  it.each(cannot)("keeps the object and the row, and sends nothing, while %s", async (_what, make, said) => {
    const all = await lost();
    await make(all);
    const sent = all.lf.bodies.length;
    for (const run of [1, 2]) {
      all.h.logs.length = 0;
      await daysLater(all.h, run === 1 ? 31 : 1);
      expect(all.h.logs.filter((l) => l.includes(STAYS))).toEqual([expect.stringMatching(said)]);
    }
    expect([...left(all), pieces(all.h), rowSeqs(all.h), all.lf.bodies.length]).toEqual([1, 1, 0, [], sent]);
  });

  it("keeps it while a request of it is gone for good, as after a way back from Langfuse", async () => {
    const all = await lost();
    all.objects.held.clear();
    await say(all.h, 3, 3);
    await back(all.h);
    await prove(all.h);
    all.h.archive!.expiry = false;
    await daysLater(all.h, 9);
    all.h.archive!.expiry = true;
    expect([...left(all), pieces(all.h)]).toEqual([1, 1, 0]);
    forgetAll(all.lf);
    all.h.logs.length = 0;
    const sent = all.lf.bodies.length;

    await daysLater(all.h, 31);

    expect(all.h.logs.filter((l) => l.includes(STAYS))).toEqual([expect.stringMatching(/gone for good/)]);
    expect([...left(all), pieces(all.h), all.lf.bodies.length]).toEqual([1, 1, 0, sent]);
  });
});

describe("a return of a lost session that is cut off", () => {
  /** A late reply for a call of the moved session, and a return that stops before the text is back. */
  async function cutReturn() {
    const all = await lost();
    await all.h.send(batch([late]));
    expect(rowSeqs(all.h)).toEqual([5]);
    forgetAll(all.lf);
    vi.spyOn(all.h.store, "takeBack").mockRejectedValueOnce(new Error("the process stops"));
    await daysLater(all.h, 31);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([1, 1, 0, [1, 2, 3, 4, 5]]);
    vi.restoreAllMocks();
    all.h.open(true, ARCHIVE);
    return all;
  }

  it("removes only the rows of its object, so a reply that came after the move stays", async () => {
    const all = await cutReturn();
    all.lf.down = true;
    await daysLater(all.h, 1);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([1, 1, 0, [5]]);
    expect(archived(all.h)[0]!.moved_at).not.toBeNull();
    expect(conversations(all.h)).toMatchObject([{ delete_day: null }]);

    all.lf.down = false;
    await daysLater(all.h, 1);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([0, 0, 2, [1, 2, 3, 4, 5]]);
  });

  it("keeps every raw row while the object of the return cannot be read", async () => {
    const all = await cutReturn();
    all.objects.before = (what) => {
      if (what === "get") throw new Error("S3 GET: HTTP 503");
    };
    await daysLater(all.h, 1);
    expect([...left(all), rowSeqs(all.h)]).toEqual([1, 1, [1, 2, 3, 4, 5]]);
    all.objects.before = undefined;
    await daysLater(all.h, 1);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([0, 0, 2, [1, 2, 3, 4, 5]]);
  });

  it("removes only the rows of its object when a user deletes the session, also while the store is silent", async () => {
    const all = await cutReturn();
    all.h.service["archive"]!.userDeletes(1, { userId: "user-a", teamId: "team-1", tool: "claude", sessionId: "s-1", subagentId: "" });
    all.objects.before = () => {
      throw new Error("S3: HTTP 503");
    };
    await daysLater(all.h, 1);
    expect([...left(all), rowSeqs(all.h)]).toEqual([1, 1, [1, 2, 3, 4, 5]]);
    all.objects.before = undefined;
    const sent = all.lf.bodies.length;
    await daysLater(all.h, 1);
    expect([...left(all), pieces(all.h), rowSeqs(all.h), all.lf.bodies.length]).toEqual([0, 0, 0, [5], sent]);
  });

  it("gives the text to a chat that comes, which takes the row and sets its own day", async () => {
    const all = await cutReturn();
    const { h: stayed } = await twinOf(all);
    all.h.now += 2 * DAY;
    // The text does not come back yet, so only the chat has set the day.
    all.objects.before = () => {
      throw new Error("S3: HTTP 503");
    };
    await nextTurn(all.h);
    await back(all.h);
    expect(conversations(all.h)).toMatchObject([{ delete_day: day(all.h.now + 7 * DAY) }]);
    all.objects.before = undefined;
    all.h.now += 2 * MIN;
    await all.h.drain();
    await back(all.h);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([0, 0, 3, [1, 2, 3, 4, 5, 6, 7]]);
    expect(await textOf(all.h)).toBe(await textOf(stayed));
  });
});

/** A Core whose session never left, after the late reply and the next turn. */
async function twinOf(_all: All) {
  const twin = await archiving();
  await say(twin.h, 2);
  await twin.h.send(batch([late]));
  await nextTurn(twin.h);
  return twin;
}

describe("a chat while a lost session comes back", () => {
  const moments: [string, (all: All, chat: () => Promise<void>) => void][] = [
    ["Langfuse is asked", ({ lf }, chat) => void (lf.before = async () => {
      lf.before = undefined;
      await chat();
    })],
    ["the object is read", ({ objects }, chat) => void (objects.before = async (what) => {
      if (what !== "get") return;
      objects.before = undefined;
      await chat();
    })],
    ["the text is about to be stored", ({ h }, chat) => {
      const real = h.store.takeBack.bind(h.store);
      vi.spyOn(h.store, "takeBack").mockImplementationOnce(async (...args) => {
        // The step of the chat waits for the lock that is held here, so its end is not waited for.
        await Promise.race([chat(), new Promise((r) => setTimeout(r, 50))]);
        return real(...args);
      });
    }],
  ];
  it.each(moments)("keeps every text and every raw row once when it comes while %s", async (_when, at) => {
    const all = await lost();
    const { h: stayed } = await twinOf(all);
    forgetAll(all.lf);
    // A late reply and the next turn. Not `back`: the daily run can wait for this moment.
    at(all, async () => {
      await all.h.send(batch([late]));
      await nextTurn(all.h);
    });
    await daysLater(all.h, 31);
    all.h.now += 61 * MIN;
    await all.h.drain();
    await back(all.h);
    expect([...left(all), pieces(all.h), rowSeqs(all.h)]).toEqual([0, 0, 3, [1, 2, 3, 4, 5, 6, 7]]);
    expect(await textOf(all.h)).toBe(await textOf(stayed));
  });
});

describe("a user deletes a lost session while it comes back", () => {
  const userDeletes = (h: Rig) => h.service["archive"]!.userDeletes(1, { userId: "user-a", teamId: "team-1", tool: "claude", sessionId: "s-1", subagentId: "" });
  const moments: [string, (all: All, remove: () => void) => void][] = [
    ["Langfuse is asked", ({ lf }, remove) => void (lf.before = async () => {
      lf.before = undefined;
      remove();
    })],
    ["the object is read", ({ h, objects }, remove) => void (objects.before = async (what) => {
      if (what !== "get") return;
      objects.before = undefined;
      remove();
      // The object is gone before the store answers the read.
      await h.service["archive"]!["deleting"];
    })],
    ["only the first raw rows are back", ({ h }, remove) => {
      const real = h.store.putBackRows.bind(h.store);
      vi.spyOn(h.store, "putBackRows").mockImplementationOnce((id, cursor, rows, on) => {
        const done = real(id, cursor, rows.slice(0, 1), on);
        remove();
        return done;
      });
    }],
    ["the text is about to be stored", ({ h }, remove) => {
      const real = h.store.takeBack.bind(h.store);
      vi.spyOn(h.store, "takeBack").mockImplementationOnce(async (...args) => {
        remove();
        return real(...args);
      });
    }],
  ];
  it.each(moments)("removes the object, the row and the raw rows, and sends nothing, when %s", async (_when, at) => {
    const all = await lost();
    forgetAll(all.lf);
    const sent = all.lf.bodies.length;
    at(all, () => userDeletes(all.h));

    await daysLater(all.h, 31);

    expect([...left(all), pieces(all.h), rowSeqs(all.h), all.lf.bodies.length]).toEqual([0, 0, 0, [], sent]);
    expect(all.h.logs.filter((l) => l.includes(STAYS))).toEqual([]);
  });

  it("puts no more raw rows back once the deletion is noted", async () => {
    const all = await lost();
    forgetAll(all.lf);
    const real = all.h.store.putBackRows.bind(all.h.store);
    /** How many rows each step put back. */
    const done: (number | null)[] = [];
    vi.spyOn(all.h.store, "putBackRows").mockImplementation((id, cursor, rows, on) => {
      done.push(real(id, cursor, done.length ? rows : rows.slice(0, 1), on));
      if (done.length === 1) userDeletes(all.h);
      return done.at(-1)!;
    });
    await daysLater(all.h, 31);
    expect(done).toEqual([1, null]);
  });

  it("removes them in a later run when the store is silent and Core stops after the note", async () => {
    const all = await lost();
    forgetAll(all.lf);
    const sent = all.lf.bodies.length;
    vi.spyOn(all.h.store, "takeBack").mockImplementationOnce(async () => {
      userDeletes(all.h);
      throw new Error("the process stops");
    });
    await daysLater(all.h, 31);
    vi.restoreAllMocks();
    all.h.open(true, ARCHIVE);
    all.objects.before = (what) => {
      if (what === "delete") throw new Error("S3 DELETE: HTTP 503");
    };
    await daysLater(all.h, 1);
    expect([...left(all), rowSeqs(all.h)]).toEqual([1, 1, []]);
    all.objects.before = undefined;
    await daysLater(all.h, 1);
    expect([...left(all), pieces(all.h), rowSeqs(all.h), all.lf.bodies.length]).toEqual([0, 0, 0, [], sent]);
  });
});

describe("a session that Langfuse loses again and again", () => {
  const returns = (h: Rig) => h.logs.filter((l) => l.includes("to be sent again")).length;

  it("comes back at most one time in thirty days", async () => {
    const all = await lost();
    let came = 0;
    for (let d = 0; d < 100; d++) {
      forgetAll(all.lf);
      await daysLater(all.h, 1);
      came += returns(all.h);
      all.h.logs.length = 0;
      await prove(all.h);
    }
    expect(came).toBeLessThanOrEqual(Math.ceil(100 / 30));
    expect(came).toBeGreaterThan(0);
  });

  it("goes up at most one time each day while Langfuse gives another text at each move", async () => {
    const all = await lost();
    forgetAll(all.lf);
    await daysLater(all.h, 31);
    await prove(all.h);
    const sent = all.lf.bodies.length;
    // Right before each question of the daily run the text in Langfuse changes.
    all.lf.before = async () => void (all.lf.conversations()[0]!.input += "x");
    for (let d = 0; d < 20; d++) {
      await daysLater(all.h, 1);
      await prove(all.h);
    }
    const bodies = all.lf.bodies.slice(sent).filter((b) => b.some((r) => r.name === "conversation"));
    expect(bodies.length).toBeLessThanOrEqual(20);
    expect(pieces(all.h)).toBe(2);
  });

  it("still moves one time when Langfuse answers only after the second sending", async () => {
    const all = await lost();
    forgetAll(all.lf);
    await daysLater(all.h, 31);
    all.lf.down = true;
    await prove(all.h);
    all.h.now += DAY;
    await prove(all.h);
    all.lf.down = false;
    all.h.now += DAY;
    await prove(all.h);
    await movesAsBefore(all);
  });
});
