/**
 * A Core whose quiet sessions move: an object store in memory that can fail, and a Langfuse that keeps what the export
 * sends and answers the three questions that Core asks.
 */

import { gunzipSync } from "node:zlib";
import { expect, vi } from "vitest";
import type { ArchivedRow, SessionObject } from "./archive-object.js";
import { openConversationRow, readConversationRow, isConversationRow, type Range } from "./conversation.js";
import type { LangfuseSender, SendOutcome } from "./langfuse-export.js";
import { openRow } from "./row-form.js";
import type { ObjectStore } from "./s3-client.js";
import { AGENT, batch, mark, rig, T0, type Rig } from "./sessions-test-support.js";
import type { CaptureRow, CaptureStoreOptions } from "./store.js";
import { claudeSse, fakeLangfuse, httpRequest, httpResponse, sendJson, type FakeRequest } from "./test-support.js";

export const MIN = 60_000;
export const DAY = 86_400_000;
export const ARCHIVE = { conversations: true, conversationExport: true, sessionArchive: true };

const servers: { close(): Promise<void> }[] = [];
const rigs: Rig[] = [];
export async function cleanUp(): Promise<void> {
  for (const r of rigs.splice(0)) r.remove();
  await Promise.all(servers.splice(0).map((s) => s.close()));
}

export function fakeObjects() {
  const objects = {
    held: new Map<string, Buffer>(),
    /** Runs before each request; what it throws is the answer of the store. */
    before: undefined as ((what: "put" | "get" | "delete" | "list", key: string) => unknown) | undefined,
    async put(key: string, body: Buffer) {
      await objects.before?.("put", key);
      objects.held.set(key, Buffer.from(body));
    },
    async get(key: string) {
      await objects.before?.("get", key);
      const body = objects.held.get(key);
      return body ? Buffer.from(body) : null;
    },
    async delete(key: string) {
      await objects.before?.("delete", key);
      objects.held.delete(key);
    },
    async list(prefix: string) {
      await objects.before?.("list", prefix);
      return [...objects.held.keys()].filter((k) => k.startsWith(prefix));
    },
  };
  return objects satisfies ObjectStore;
}

export interface Copy {
  /** Set on a copy that Langfuse has not merged yet, to say that it ended later. */
  endTime?: string;
  id: string;
  traceId: string;
  name: string;
  /** When the record starts: a question with a time range gives it only from inside the range. */
  start: number;
  input?: string;
  output?: string;
  metadata: Record<string, string>;
}

const META = "langfuse.observation.metadata.";

/** Takes bodies as Langfuse does and keeps the latest copy of each record. */
export async function standInLangfuse() {
  const lf = {
    records: new Map<string, Copy>(),
    /** Older copies that Langfuse still answers beside `records`, until it merges its tables. */
    unmerged: [] as Copy[],
    /** The records of each body that was taken, in the order they came. */
    bodies: [] as Copy[][],
    /** It answers no question. */
    down: false,
    /** Runs before an answer. */
    before: undefined as (() => Promise<void>) | undefined,
    /** Every question, in the order they came. */
    requests: [] as FakeRequest[],
    sender: undefined as unknown as LangfuseSender,
    connection: { host: "", publicKey: "pk", secretKey: "sk" },
    conversations: () => [...lf.records.values()].filter((c) => c.name === "conversation"),
    calls: () => [...lf.records.values()].filter((c) => c.metadata.call !== undefined),
  };
  lf.sender = {
    send: async (json): Promise<SendOutcome> => {
      type Span = { traceId: string; spanId: string; name: string; startTimeUnixNano: string; attributes: { key: string; value: { stringValue?: string } }[] };
      const spans = (JSON.parse(json) as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans;
      const body = spans.map((s): Copy => {
        const attr = (key: string) => s.attributes.find((a) => a.key === key)?.value.stringValue;
        return {
          id: s.spanId, traceId: s.traceId, name: s.name, start: Number(BigInt(s.startTimeUnixNano) / 1_000_000n),
          input: attr("langfuse.observation.input") ?? attr("langfuse.trace.input"), output: attr("langfuse.observation.output") ?? attr("langfuse.trace.output"),
          metadata: Object.fromEntries(s.attributes.filter((a) => a.key.startsWith(META)).map((a) => [a.key.slice(META.length), a.value.stringValue!])),
        };
      });
      lf.bodies.push(body);
      for (const c of body) lf.records.set(c.id, c);
      return { outcome: "sent" };
    },
  };
  const server = await fakeLangfuse(async (req, res) => {
    await lf.before?.();
    if (lf.down) return void res.writeHead(503).end();
    const [filter] = JSON.parse(req.query.get("filter")!) as { value: string[] | string }[];
    const from = Date.parse(req.query.get("fromStartTime") ?? ""), to = Date.parse(req.query.get("toStartTime") ?? "");
    const found = [filter!.value].flat()
      .flatMap((id) => [...(lf.records.has(id) ? [lf.records.get(id)!] : []), ...lf.unmerged.filter((c) => c.id === id)])
      // Without a bound the comparison with NaN is false.
      .filter((c) => !(c.start < from || c.start >= to));
    const texts = req.query.get("fields")!.includes("io");
    sendJson(res, { data: found.map((c) => ({ id: c.id, traceId: c.traceId, metadata: c.metadata, endTime: c.endTime, ...(texts ? { input: c.input, output: c.output ?? null } : {}) })), meta: {} });
  });
  servers.push(server);
  lf.connection.host = server.url;
  lf.requests = server.requests;
  return lf;
}

export async function archiving(options: Omit<CaptureStoreOptions, "sessionsFile" | "log"> = ARCHIVE) {
  const h = rig();
  rigs.push(h);
  const lf = await standInLangfuse();
  const objects = fakeObjects();
  h.sender = lf.sender;
  h.connection = lf.connection;
  h.archive = { objects, prefix: "area", move: true, expiry: false };
  h.open(true, options);
  return { h, lf, objects };
}

export const SESSION = { "x-claude-code-session-id": "s-1" };
const chat = (messages: number) => Array.from({ length: messages }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `invented message ${i} `.repeat(30) }));

/** One exchange of Claude Code whose request holds the first `messages` messages of one chat. */
export function call(seq: number, messages: number, headers: Record<string, string> = SESSION): CaptureRow[] {
  const request = httpRequest("/v1/messages", { model: "m", max_tokens: 100, messages: chat(messages) }, headers);
  return [
    { seq, t: T0 + seq, kind: "req", ex: `e${seq}`, tool: "claude", agent: AGENT, pid: null, raw: request.toString("base64") },
    { seq: seq + 1, t: T0 + seq + 1, kind: "res", ex: `e${seq}`, tool: "claude", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, claudeSse(`answer ${seq}`)).toString("base64") },
  ];
}

/** Turns `from` to `to` of the session, one call each: turn k holds the rows 2k-1 and 2k. */
export async function say(h: Rig, to: number, from = 1): Promise<void> {
  for (let k = from; k <= to; k++) await h.send(batch(call(2 * k - 1, 2 * k - 1), [mark(`t${k}`, 2 * k)]));
}

/** Lets the quiet time pass and sends, then asks. */
export async function prove(h: Rig): Promise<void> {
  h.now += 31 * MIN;
  await h.service.exportPass();
  h.now += MIN;
  await h.service.exportPass();
}

export async function weekLater(h: Rig): Promise<void> {
  h.now += 9 * DAY;
  await h.service.runRetention();
}

/** A row of an object, read with the pieces of that object. */
export async function openArchived(object: SessionObject, row: ArchivedRow): Promise<CaptureRow> {
  if (!isConversationRow(row.body)) return openRow(true, row.body);
  const stored = readConversationRow(row.body);
  const piece = object.pieces.find((p) => p.n === stored.n)!;
  return openConversationRow(stored, { ranges: JSON.parse(piece.ranges) as Range[], sha256: piece.sha256, text: Buffer.concat(object.pieces.map((p) => p.text)) });
}

/** A session of two turns that Langfuse is proved to hold. */
export async function quiet(...args: Parameters<typeof archiving>) {
  const all = await archiving(...args);
  await say(all.h, 2);
  await prove(all.h);
  expect(conversations(all.h)).toMatchObject([{ current_cursor: 2, langfuse_cursor: 2 }]);
  return all;
}

/** Such a session after its move. */
export async function moved(...args: Parameters<typeof archiving>) {
  const all = await quiet(...args);
  await weekLater(all.h);
  expect(pieces(all.h)).toBe(0);
  return all;
}

/** A move that stops after its transaction and after the first raw rows. */
export async function cut(all: Awaited<ReturnType<typeof quiet>>, groups = 1): Promise<void> {
  const { h } = all;
  const remove = h.store.deleteArchivedRows.bind(h.store);
  vi.spyOn(h.store, "deleteArchivedRows").mockImplementationOnce((id, rows) => {
    remove(id, rows.slice(0, groups));
    throw new Error("the process stops");
  });
  await weekLater(h);
  expect([pieces(h), archived(h)]).toMatchObject([0, [{ moved_at: null }]]);
  vi.restoreAllMocks();
}

/** Waits for the way back of a text, and for the step that it wakes. */
export async function back(h: Rig): Promise<void> {
  await h.service["archive"]?.idle();
  await h.service.settle();
}

export const count = (h: Rig, table: string) => h.query<{ n: number }>(h.sessions, `SELECT COUNT(*) AS n FROM ${table}`)[0]!.n;
export const pieces = (h: Rig) => count(h, "device_capture_conversation_pieces");
export const rowSeqs = (h: Rig) => h.query<{ seq: number }>(h.sessions, "SELECT seq FROM device_capture_rows ORDER BY seq").map((r) => r.seq);
export const bodies = (h: Rig) => h.query<{ seq: number; body: Uint8Array }>(h.sessions, "SELECT seq, body FROM device_capture_rows ORDER BY seq");
export const archived = (h: Rig) => h.query<{ conversation: number; path: string; hash: string; moved_at: number | null; delete_day: number }>(h.sessions, "SELECT * FROM device_capture_archived ORDER BY conversation");
export const conversations = (h: Rig) => h.query<{ current_cursor: number; langfuse_cursor: number; delete_day: number | null }>(h.sessions, "SELECT current_cursor, langfuse_cursor, delete_day FROM device_capture_conversations ORDER BY id");
export const sql = (h: Rig, statement: string) => h.store.connection().exec(statement);
/** The day, as YYYYMMDD in Saigon. */
export const day = (t: number) => Number(new Date(t + 7 * 3_600_000).toISOString().slice(0, 10).replaceAll("-", ""));
export const textOf = async (h: Rig, teamId = "team-1", tool = "claude", sessionId = "s-1") => {
  const key = { userId: "user-a", teamId, tool, sessionId, subagentId: "" };
  return (await h.store.conversationText(key, h.store.conversationCursor(key))).toString();
};
/** The pieces as they are stored, with their texts and ranges unzipped. */
export const pieceRows = (h: Rig) =>
  h
    .query<{ n: number; at: number; length: number; text: Uint8Array; ranges: Uint8Array; sha256: string; answer_sha256: string | null }>(h.sessions, "SELECT n, at, length, text, ranges, sha256, answer_sha256 FROM device_capture_conversation_pieces ORDER BY conversation, n")
    .map((r) => ({ ...r, text: r.text.length > 0 ? gunzipSync(r.text).toString() : "", ranges: gunzipSync(r.ranges).toString() }));
