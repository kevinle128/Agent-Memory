/**
 * The two readers of the calls of a turn, over a session whose text left Core: the packet of the skill judge and the raw
 * calls page. In every state of a move and of the way back they answer what they answered before it, and the turn and its
 * items, which the session analysis reads, do not change.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeSessionHistoryRouteTable } from "../gateway/session-history-handlers.js";
import { buildUsePacket } from "../skill-judge/use-packet.js";
import { ARCHIVE, DAY, MIN, archived, back, conversations, cut, fakeObjects, pieces, prove, rowSeqs } from "./archive-test-support.js";
import { langfuseStandIn } from "./conversation-test-support.js";
import { turnTraceId } from "./langfuse-trace.js";
import { AGENT, batch, DEV, mark, rig, STREAM, T0 } from "./sessions-test-support.js";
import type { CaptureRow } from "./store.js";
import { httpRequest, httpResponse, sessionTurnsOfTeam } from "./test-support.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** Three calls of one turn, of which one loads a skill. */
const recorded = (JSON.parse(readFileSync(new URL("./__fixtures__/skill-loads-claude.json", import.meta.url), "utf8")) as { exchanges: { messages: unknown[]; reply: unknown[] }[] }).exchanges;
const last = recorded.at(-1)!;
/** The call of a later turn of the same chat. */
const next = { messages: [...last.messages, { role: "assistant", content: last.reply }, { role: "user", content: "go on" }], reply: [{ type: "text", text: "more" }] };
const bodyOf = (messages: unknown[]) => ({ model: "m", max_tokens: 4096, messages });

function exchange(seq: number, x: (typeof recorded)[number]): CaptureRow[] {
  const request = httpRequest("/v1/messages?beta=true", bodyOf(x.messages), { "x-claude-code-session-id": "s-1" });
  const response = httpResponse(200, JSON.stringify({ content: x.reply }), { type: "application/json" });
  const row = { ex: `e${seq}`, tool: "claude" as const, agent: AGENT, pid: null };
  return [
    { ...row, seq, t: T0 + seq * 10, kind: "req", raw: request.toString("base64") },
    { ...row, seq: seq + 1, t: T0 + seq * 10 + 5, kind: "res", status: 200, raw: response.toString("base64") },
  ];
}

const TRACE = turnTraceId({ deviceId: DEV.deviceId, streamId: STREAM, sessionId: "session-1", turnId: "t1" });

/** One turn that loaded a skill, sent to Langfuse, with its readers. */
async function session() {
  const lf = await langfuseStandIn();
  const objects = fakeObjects();
  const h = rig();
  cleanup.push(() => lf.server.close(), () => h.remove());
  h.sender = lf.sender;
  h.connection = lf.connection;
  h.archive = { objects, prefix: "area", move: true, expiry: false };
  h.open(true, ARCHIVE);
  h.store.enableSkillLoads(T0 - 1000);
  const rows = recorded.flatMap((x, i) => exchange(2 * i + 1, x));
  h.now = T0 + 1000;
  await h.send(batch(rows, [mark("t1", rows.length)]));
  await prove(h);
  expect(conversations(h)).toMatchObject([{ current_cursor: recorded.length, langfuse_cursor: recorded.length }]);

  const deps = {
    getCaptureStore: () => h.store,
    getTeamLangfuse: async (_instance: string, teamId: string) => ({
      team_id: teamId, enabled: true, host: lf.connection.host, public_key: "pk", secret_key: "sk", project_name: "A", version: 1, updated_at: "2026-01-01T00:00:00.000Z",
    }),
  };
  const ask = async (route: "raw-calls" | "raw-call", over: Record<string, unknown> = {}) => {
    const body = { team_id: "team-1", user_id: DEV.userId, session_id: "session-1", ...over };
    const reply = (await makeSessionHistoryRouteTable()[`/v3/session-history/${route}`]!(body, { serviceId: "default", apiKey: "key" }, "req-1", deps)) as { code: number; data: any };
    expect(reply.code).toBe(0);
    return reply.data;
  };

  /** What the judge and the page answer for the first turn now, and the turn as the analysis reads it. */
  const read = async () => {
    const turn = h.store.turnsOf(DEV.userId, 1, 0, { turnId: "t1" })[0]!;
    const stored = h.store.itemsOf(turn);
    const items = stored.map((item) => ({ ...item, call: `${turn.deviceId}/${turn.streamId}/${item.id.split(".")[0]}`, key: `${turn.deviceId}/${turn.streamId}/${item.id}`, turn: turn.turnId }));
    const loads = h.store.skillLoadsOfSession(DEV.userId, "team-1", "session-1", await sessionTurnsOfTeam(h.store, DEV.userId, "team-1", "session-1"));
    const packets = [];
    for (const use of loads) packets.push(await buildUsePacket({ use, items, loads, rowsForTurn: (t) => h.service.rowsForTurn(t), turnCalls: (t) => h.store.turnCalls(t), langfuse: lf.connection }));
    const listed = ((await ask("raw-calls")).calls as { id: string; trace_id: string }[]).filter((c) => c.trace_id === TRACE);
    const calls = [];
    for (const c of listed) calls.push({ id: c.id, request: (await ask("raw-call", { trace_id: c.trace_id, id: c.id })).request as string });
    return { turn, stored, loads, packets, calls: calls.sort((a, b) => a.request.length - b.request.length) };
  };

  const before = await read();
  expect(before.loads.length).toBeGreaterThan(0);
  // The skill whose text stands only in a request: its packet needs the requests of the calls.
  expect(before.loads.flatMap((l, i) => (l.load.how === "body" ? [before.packets[i]!.state] : []))).toEqual(["packet", "packet"]);
  expect(before.calls.map((c) => c.request)).toEqual(recorded.map((x) => JSON.stringify(bodyOf(x.messages))));
  expect(new Set(before.calls.map((c) => c.id)).size).toBe(recorded.length);

  const move = async () => {
    h.now += 9 * DAY;
    await h.service.runRetention();
    await back(h);
    expect([pieces(h), archived(h).length, objects.held.size]).toEqual([0, 1, 1]);
  };
  /** The same chat goes on. */
  const chat = async () => {
    const rows = exchange(7, next);
    await h.send(batch(rows, [mark("t2", 8)]));
    await back(h);
  };
  /** A later try of a text that did not come back. */
  const again = async () => {
    vi.restoreAllMocks();
    objects.before = undefined;
    h.now += 61 * MIN;
    await h.drain();
    await back(h);
    expect(pieces(h)).toBe(recorded.length + 1);
  };
  /** The request rows of the turn that the judge can read. */
  const requestRows = async () => (await h.service.rowsForTurn(before.turn)).filter((r) => r.kind === "req").length;
  /** Langfuse lost all it held, or the record of one call, and the days of the object are over. */
  const lose = async (what: "every record" | "the record of one call") => {
    await move();
    if (what === "every record") lf.records.clear();
    else lf.records.delete([...lf.records].find(([, r]) => JSON.stringify(r).includes(before.calls[1]!.id))![0]);
    h.archive!.expiry = true;
    h.open(true, ARCHIVE);
    h.now += 31 * DAY;
  };
  /** The daily run. */
  const daily = async () => {
    await h.service.runRetention();
    await back(h);
  };
  /** The export finds the session that has no proof, and after its quiet time it sends it and proves it. */
  const sendAgain = async () => {
    await prove(h);
    await prove(h);
  };
  /**
   * Now, while the export has not sent the session again: the judge has the packet it had, or it waits, and it never ends
   * with no text. The page shows calls of the turn that it showed before, each one time and byte for byte.
   */
  const partial = async () => {
    const now = await read();
    expect(now.turn).toEqual(before.turn);
    expect(now.stored).toEqual(before.stored);
    now.packets.forEach((p, i) => expect(p.state === "wait" ? before.packets[i] : p).toEqual(before.packets[i]));
    expect(new Set(now.calls.map((c) => c.id)).size).toBe(now.calls.length);
    for (const c of now.calls) expect(before.calls).toContainEqual(c);
    return now;
  };
  return { h, lf, objects, read, before, move, chat, again, requestRows, lose, daily, partial, sendAgain };
}

describe("the readers of a session whose text left Core", () => {
  it("answer as before while the text is in the object store", async () => {
    const s = await session();
    await s.move();
    expect(await s.requestRows()).toBe(0);
    expect(await s.read()).toEqual(s.before);
  });

  it.each([2, recorded.length * 2])("answer as before during the way back, with %i raw rows back and no text", async (there) => {
    const s = await session();
    await s.move();
    const put = s.h.store.putBackRows.bind(s.h.store);
    if (there < recorded.length * 2) {
      vi.spyOn(s.h.store, "putBackRows").mockImplementationOnce((id, cursor, rows) => {
        put(id, cursor, rows.slice(0, there));
        throw new Error("the process stops");
      });
    } else vi.spyOn(s.h.store, "takeBack").mockRejectedValueOnce(new Error("the process stops"));
    await s.chat();
    expect([pieces(s.h), archived(s.h).length]).toEqual([0, 0]);
    expect(await s.read()).toEqual(s.before);
    await s.again();
    expect(await s.read()).toEqual(s.before);
  });

  it("answer as before after a move that a new chat cut off", async () => {
    const s = await session();
    await cut(s as unknown as Parameters<typeof cut>[0]);
    s.objects.before = (what) => {
      if (what === "get") throw new Error("no answer");
    };
    await s.chat();
    expect([pieces(s.h), archived(s.h).length]).toEqual([0, 0]);
    expect(await s.read()).toEqual(s.before);
    await s.again();
    expect(await s.read()).toEqual(s.before);
  });

  it("answer as before after a way back from Langfuse, which brings no raw row", async () => {
    const s = await session();
    await s.move();
    s.objects.held.clear();
    await s.chat();
    expect(pieces(s.h)).toBe(recorded.length + 1);
    // Only the rows of the new call are in Core; the way back from Langfuse brings no old one.
    expect(await s.requestRows()).toBe(0);
    expect(await s.read()).toEqual(s.before);
  });

  it("answer as before with the sessions file off, from the list of calls in the other file", async () => {
    const s = await session();
    await s.move();
    s.h.open(false, {});
    expect(await s.requestRows()).toBe(0);
    expect(await s.read()).toEqual(s.before);
  });

  it.each(["every record", "the record of one call"] as const)("answer as before when a session that lost %s is back and sent again", async (what) => {
    const s = await session();
    await s.lose(what);
    const takeBack = s.h.store.takeBack.bind(s.h.store);
    vi.spyOn(s.h.store, "takeBack").mockImplementationOnce(async (...args) => {
      await takeBack(...args);
      throw new Error("the process stops");
    });
    await s.daily();
    // The text and the raw rows are in Core, and nothing is sent yet.
    expect([pieces(s.h), archived(s.h).length]).toEqual([recorded.length, 0]);
    expect(conversations(s.h)).toMatchObject([{ langfuse_cursor: 0 }]);
    const unsent = await s.partial();
    expect(unsent.packets).toEqual(s.before.packets);
    await s.sendAgain();
    expect(await s.read()).toEqual(s.before);
  });

  it.each(["every record", "the record of one call"] as const)("end with no wrong answer while a session that lost %s comes back, and after the daily run ended a cut return", async (what) => {
    const s = await session();
    await s.lose(what);
    const put = s.h.store.putBackRows.bind(s.h.store);
    vi.spyOn(s.h.store, "putBackRows").mockImplementationOnce((id, cursor, rows, day) => {
      put(id, cursor, rows.slice(0, 2), day);
      throw new Error("the process stops");
    });
    await s.daily();
    // Two raw rows are back; the text that their request is stored against is not.
    expect([pieces(s.h), archived(s.h)[0]!.moved_at, rowSeqs(s.h)]).toEqual([0, null, [1, 2]]);
    await s.partial();

    // The daily run of a Core whose objects do not go: it only ends what was cut.
    s.h.archive!.expiry = false;
    s.h.open(true, ARCHIVE);
    await s.daily();
    expect([pieces(s.h), rowSeqs(s.h)]).toEqual([0, []]);
    expect(archived(s.h)[0]!.moved_at).not.toBeNull();
    await s.partial();

    s.h.archive!.expiry = true;
    s.h.open(true, ARCHIVE);
    await s.daily();
    await s.sendAgain();
    expect(await s.read()).toEqual(s.before);
  });
});
