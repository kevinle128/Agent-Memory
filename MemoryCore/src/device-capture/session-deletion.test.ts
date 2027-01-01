/** The end of the object of a session: after its thirty days, and when a user deletes the session. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { IsolationFilter } from "../core/store/types.js";
import { handleConversationDelete } from "../gateway/v2-router.js";
import { ARCHIVE, DAY, MIN, SESSION, archived, archiving, back, call, cleanUp, cut, moved, pieces, prove, quiet, rowSeqs, say, sql, textOf, weekLater, type fakeObjects, type standInLangfuse } from "./archive-test-support.js";
import { batch, mark, type Rig } from "./sessions-test-support.js";

const folders: string[] = [];
const memories: VectorStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const m of memories.splice(0)) m.close();
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
  await cleanUp();
});

type Langfuse = Awaited<ReturnType<typeof standInLangfuse>>;
type Objects = ReturnType<typeof fakeObjects>;

const waiting = (h: Rig) => h.query<{ turn_id: string }>(h.sessions, "SELECT turn_id FROM device_capture_conversation_due ORDER BY turn_id").map((r) => r.turn_id);
/** The objects of the store, and the rows of the second table. */
const left = (h: Rig, objects: Objects) => [objects.held.size, archived(h).length];
const daysLater = async (h: Rig, days: number) => {
  h.now += days * DAY;
  await h.service.runRetention();
};

/** A Core whose sessions never left, after `turns` turns of the same chat. */
async function twin(turns = 3) {
  const all = await quiet();
  await say(all.h, turns, 3);
  return all;
}

/** A moved session of a Core whose objects go after their day. */
async function expiring() {
  const all = await moved();
  all.h.archive!.expiry = true;
  all.h.open(true, ARCHIVE);
  return all;
}

async function chatAgain(h: Rig, turn = 3): Promise<void> {
  await say(h, turn, turn);
  await back(h);
}

describe("the end of the thirty days of an object", () => {
  it("removes the object and then the row, once Langfuse holds the session as it moved", async () => {
    const { h: stayed } = await twin();
    const { h, objects } = await expiring();
    await daysLater(h, 31);
    expect(left(h, objects)).toEqual([0, 0]);

    await chatAgain(h);
    expect(await textOf(h)).toBe(await textOf(stayed));
  });

  it("removes the row in the next run when Core stops between the object and the row", async () => {
    const { h, objects } = await expiring();
    vi.spyOn(h.store, "dropObjectRow").mockImplementationOnce(() => {
      throw new Error("the process stops");
    });
    await daysLater(h, 31);
    expect(left(h, objects)).toEqual([0, 1]);
    await daysLater(h, 1);
    expect(left(h, objects)).toEqual([0, 0]);
  });

  it("keeps the object until its day has passed", async () => {
    const { h, objects } = await expiring();
    await daysLater(h, 29);
    expect(left(h, objects)).toEqual([1, 1]);
  });

  it("keeps the object while the deletion after thirty days is off", async () => {
    const { h, objects } = await moved();
    await daysLater(h, 40);
    expect(left(h, objects)).toEqual([1, 1]);
  });

  // A session that Langfuse lost comes back to be sent again; these keep their object as it is.
  const unequal: [string, (lf: Langfuse) => void][] = [
    ["holds a newer version", (lf) => void (lf.conversations()[0]!.metadata.cursor = "3")],
    ["does not answer", (lf) => void (lf.down = true)],
  ];
  for (const [what, spoil] of unequal) {
    it(`keeps the object and the row while Langfuse ${what}`, async () => {
      const { h, lf, objects } = await expiring();
      spoil(lf);
      await daysLater(h, 31);
      expect([...left(h, objects), pieces(h), rowSeqs(h)]).toEqual([1, 1, 0, []]);
      expect(h.logs.filter((l) => l.includes("the object of conversation=1 stays"))).toHaveLength(1);
    });
  }

  it("removes nothing of a session whose chat came while Langfuse was asked", async () => {
    const { h: stayed } = await twin();
    const { h, lf, objects } = await expiring();
    // The text cannot come back yet, so the object is still there when the question is answered.
    objects.before = (what) => {
      if (what === "get") throw new Error("S3 GET: HTTP 503");
    };
    lf.before = async () => {
      lf.before = undefined;
      // Not `back`: the daily run waits for this answer.
      await say(h, 3, 3);
    };
    await daysLater(h, 31);
    expect(left(h, objects)).toEqual([1, 0]);

    objects.before = undefined;
    h.now += MIN;
    await h.drain();
    await back(h);
    expect(await textOf(h)).toBe(await textOf(stayed));
    expect(left(h, objects)).toEqual([0, 0]);
  });
});

// ── A user deletes a session, through the route that deletes its messages ───────────────────────

/** The scope of the request: whose messages the route deletes. */
const SCOPE: IsolationFilter = { teamId: "team-1", userId: "user-a", agentId: "agent-1" };

/** A Core whose messages go into a real memory store, so that the route deletes and reads them as in production. */
async function remembering() {
  const all = await archiving();
  const folder = mkdtempSync(path.join(tmpdir(), "memory-"));
  folders.push(folder);
  const memory = new VectorStore(path.join(folder, "memory.db"), 0);
  memory.init();
  memories.push(memory);
  all.h.service["d"].sink = {
    upsert: async (records) => {
      for (const r of records) await memory.upsertL0(r, undefined);
    },
    deleteIds: async (ids) => {
      for (const id of ids) await memory.deleteL0(id);
    },
  };
  const messages = (sessionId = "session-1") => memory.queryL0ForL1(sessionId, undefined, 1000);
  /** `/conversation/delete` of the sessions of the turn marks; the store may still work when it answers. */
  const ask = async (sessionIds = ["session-1"], scope: IsolationFilter = SCOPE) => {
    const answer = await handleConversationDelete({ session_ids: sessionIds }, { serviceId: "default" } as never, "r-1", {
      getStore: () => memory,
      requestIsolation: scope,
      logger: { debug: () => {}, info: () => {}, warn: (m: string) => void all.h.logs.push(m), error: (m: string) => void all.h.logs.push(m) },
      deleteSessionObjects: (...args: Parameters<Rig["service"]["deleteSessionObjects"]>) => all.h.service.deleteSessionObjects(...args),
    } as never);
    expect(answer.code).toBe(0);
  };
  /** Such a request, and what it asked of the store is done. */
  const remove = async (...args: Parameters<typeof ask>) => {
    await ask(...args);
    await all.h.service["archive"]?.idle();
  };
  return { ...all, memory, messages, ask, remove };
}

/** Such a Core with a session of three turns that moved. */
async function rememberedAndMoved() {
  const all = await remembering();
  await say(all.h, 3);
  await prove(all.h);
  await weekLater(all.h);
  expect(pieces(all.h)).toBe(0);
  return all;
}

describe("a user deletes a session whose text is in the object store", () => {
  it("removes the object and the row at once, then the messages, also with a turn that has no message", async () => {
    const { h, objects, memory, messages, remove } = await rememberedAndMoved();
    const t3 = h.query<{ device_id: string; stream_id: string }>(h.sessions, "SELECT device_id, stream_id FROM device_capture_turns WHERE turn_id = 't3'")[0]!;
    const ofThird = h.store.l0IdsOfTurn({ deviceId: t3.device_id, streamId: t3.stream_id, turnId: "t3" });
    expect(ofThird.length).toBeGreaterThan(0);
    for (const id of ofThird) await memory.deleteL0(id);
    expect(messages().filter((r) => ofThird.includes(r.record_id))).toEqual([]);
    expect(messages().length).toBeGreaterThan(0);

    await remove();

    expect([...left(h, objects), messages().length]).toEqual([0, 0, 0]);
    // Core keeps what it keeps of a deleted session in Core: the turns and their items.
    expect((await h.read()).history.turns).toHaveLength(3);
  });

  it("leaves the object when no turn has a message that says whose it is", async () => {
    const { h, objects, memory, messages, remove } = await rememberedAndMoved();
    for (const r of messages()) await memory.deleteL0(r.record_id);
    h.logs.length = 0;
    await remove();
    expect(left(h, objects)).toEqual([1, 1]);
    expect(h.logs.filter((l) => l.includes("leaves the object of conversation=1"))).toHaveLength(1);
    expect(h.logs.join()).not.toContain("invented message");
  });

  it("leaves the object and says so when the sessions file is off, which is then only read", async () => {
    const { h, objects, messages, remove } = await rememberedAndMoved();
    h.open(false, {});
    h.logs.length = 0;

    await remove();

    // The route still deletes the messages, and nothing is noted for a later run.
    expect([...left(h, objects), messages().length]).toEqual([1, 1, 0]);
    expect(h.logs.filter((l) => l.includes("the sessions file is off"))).toHaveLength(1);
    expect(h.logs.join()).not.toMatch(/invented message|session-1|user-a|team-1/);
  });

  const others: [string, string[], IsolationFilter][] = [
    ["another session", ["session-2"], SCOPE],
    ["another user", ["session-1"], { ...SCOPE, userId: "user-b" }],
    ["another team", ["session-1"], { ...SCOPE, teamId: "team-2" }],
    ["another agent", ["session-1"], { ...SCOPE, agentId: "agent-2" }],
    ["another task", ["session-1"], { ...SCOPE, taskId: "another-task" }],
    // As the route fills in a request that names no user.
    ["no user", ["session-1"], { ...SCOPE, userId: "default" }],
    ["no agent", ["session-1"], { ...SCOPE, agentId: "default" }],
  ];
  for (const [whose, sessions, scope] of others) {
    it(`leaves the object when the request is for ${whose}`, async () => {
      const { h, objects, remove } = await rememberedAndMoved();
      await remove(sessions, scope);
      expect(left(h, objects)).toEqual([1, 1]);
    });
  }

  it("takes the object for a request that names no team, as it takes the messages", async () => {
    const { h, objects, messages, remove } = await rememberedAndMoved();
    await remove(["session-1"], { userId: "user-a", agentId: "agent-1" });
    expect([...left(h, objects), messages().length]).toEqual([0, 0, 0]);
  });

  it("leaves a conversation of another user, also when its turns fit the request", async () => {
    const { h, objects, remove } = await rememberedAndMoved();
    sql(h, "UPDATE device_capture_conversations SET user_id = 'user-b'");
    await remove();
    expect(left(h, objects)).toEqual([1, 1]);
  });

  it("lets a move that is under way go on, and keeps its object", async () => {
    const { h, objects, messages, ask } = await remembering();
    await say(h, 2);
    await prove(h);
    // The object is written and the session is still in Core.
    objects.before = async (what) => {
      if (what !== "get") return;
      objects.before = undefined;
      await ask();
    };
    await weekLater(h);
    expect([...left(h, objects), pieces(h), messages().length, archived(h)[0]!.delete_day > 0]).toEqual([1, 1, 0, 0, true]);
  });

  it("leaves a conversation with a call whose turn is not found, since it could be of another session", async () => {
    const { h, objects, remove } = await rememberedAndMoved();
    sql(h, "UPDATE device_capture_turn_calls SET trace_id = 'no-turn' WHERE n = 1");
    await remove();
    expect(left(h, objects)).toEqual([1, 1]);
  });

  it("removes the row in the next run when Core stops between the object and the row", async () => {
    const { h, objects, remove } = await rememberedAndMoved();
    const stop = () => vi.spyOn(h.store, "dropObjectRow").mockImplementationOnce(() => {
      throw new Error("the process stops");
    });
    stop();
    await remove();
    expect([...left(h, objects), archived(h)[0]!.delete_day]).toEqual([0, 1, 0]);
    stop();
    await h.service.runRetention();
    expect(left(h, objects)).toEqual([0, 1]);
    await h.service.runRetention();
    expect(left(h, objects)).toEqual([0, 0]);
  });

  it("leaves a conversation that also has turns of another session, and takes it when both are deleted", async () => {
    const { h, objects, remove } = await remembering();
    await say(h, 1);
    await h.send(batch(call(3, 3, SESSION), [{ ...mark("t2", 4), session_id: "session-2" }]));
    await prove(h);
    await weekLater(h);

    await remove(["session-1"]);
    expect(left(h, objects)).toEqual([1, 1]);
  });

  it("takes a conversation of two sessions when the request names both", async () => {
    const { h, objects, remove } = await remembering();
    await say(h, 1);
    await h.send(batch(call(3, 3, SESSION), [{ ...mark("t2", 4), session_id: "session-2" }]));
    await prove(h);
    await weekLater(h);

    await remove(["session-1", "session-2"]);
    expect(left(h, objects)).toEqual([0, 0]);
  });

  it("leaves a session that is still in Core to the rule of its seven days", async () => {
    const { h, objects, remove } = await remembering();
    await say(h, 2);
    await prove(h);
    await remove();
    expect([pieces(h), left(h, objects)]).toEqual([2, [0, 0]]);
    await weekLater(h);
    expect(left(h, objects)).toEqual([1, 1]);
  });

  it("answers while the store says nothing, and the daily run deletes without asking Langfuse", async () => {
    const { h, lf, objects, ask } = await rememberedAndMoved();
    let fail!: () => void;
    objects.before = () => new Promise<never>((_, reject) => (fail = () => reject(new Error("S3: no answer"))));
    await ask();
    expect(left(h, objects)).toEqual([1, 1]);
    expect(archived(h)).toMatchObject([{ delete_day: 0 }]);
    fail();
    await h.service["archive"]?.idle();

    objects.before = undefined;
    lf.down = true;
    // The deletion after thirty days is off.
    await h.service.runRetention();
    expect(left(h, objects)).toEqual([0, 0]);
  });

  it("is not done any more when a new chat comes before the daily run: the text comes back", async () => {
    const { h: stayed } = await twin(4);
    const { h, objects, remove } = await rememberedAndMoved();
    objects.before = (what) => {
      if (what === "delete") throw new Error("S3 DELETE: HTTP 503");
    };
    await remove();
    expect(archived(h)).toMatchObject([{ delete_day: 0 }]);
    await chatAgain(h, 4);
    expect([await textOf(h), archived(h), waiting(h)]).toEqual([await textOf(stayed), [], []]);
  });

  it("removes the raw rows first, then the object, then the row, of a move that was cut", async () => {
    const all = await remembering();
    const { h, objects, remove } = all;
    await say(h, 2);
    await prove(h);
    await cut(all);

    await remove();
    expect([...left(h, objects), archived(h)[0]]).toMatchObject([1, 1, { moved_at: null, delete_day: 0 }]);

    // The raw rows cannot be removed in this run: the object stays with them.
    vi.spyOn(h.store, "deleteArchivedRows").mockImplementationOnce(() => {
      throw new Error("the database is busy");
    });
    await h.service.runRetention();
    expect(left(h, objects)).toEqual([1, 1]);

    const seen: number[][] = [];
    objects.before = (what) => {
      if (what === "delete") seen.push(rowSeqs(h));
    };
    await h.service.runRetention();
    expect([seen, ...left(h, objects)]).toEqual([[[]], 0, 0]);
  });

  it("deletes the object by its name while its text is on the way back, which then comes from Langfuse", async () => {
    const { h: stayed } = await twin(4);
    const { h, objects, remove } = await rememberedAndMoved();
    objects.before = (what) => {
      if (what === "get") throw new Error("S3 GET: HTTP 503");
    };
    await chatAgain(h, 4);
    expect([objects.held.size, archived(h)]).toEqual([1, []]);

    await remove();
    expect(left(h, objects)).toEqual([0, 0]);

    objects.before = undefined;
    h.now += MIN;
    await h.drain();
    await back(h);
    expect([await textOf(h), waiting(h)]).toEqual([await textOf(stayed), []]);
  });
});
