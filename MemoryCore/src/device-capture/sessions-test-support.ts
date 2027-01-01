/**
 * A capture service over a folder that can hold both capture files. `open` is a restart with the switch set, so one test can
 * run the same uploads with the switch moving, or with it left off (the one-file run that the others are compared with).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { RedisCaptureBuffer } from "./capture-buffer.js";
import { isConversationRow, openConversationRow, readConversationRow, type Range } from "./conversation.js";
import type { LangfuseConnection } from "./langfuse-client.js";
import type { LangfuseSender } from "./langfuse-export.js";
import { READ_ALL } from "./read-access.js";
import { openRow } from "./row-form.js";
import { isPieced, openPieces, readPieces } from "./row-pieces.js";
import { DeviceCaptureService, type DeviceCaptureDeps, type CaptureBatch, type CaptureResult, type CaptureTurnMark } from "./service.js";
import { DeviceCaptureStore, sessionsDbPath, type CaptureRow, type CaptureStoreOptions } from "./store.js";
import { captureFrame, claudeExchangeRows, FakeRedis, httpRequest, httpResponse, sse, wsFrameRow, wsFrames, wsMsgRow, wsOpenRow, oneTeam } from "./test-support.js";

export const DEV = { deviceId: "dev-a", userId: "user-a" };
export const STREAM = "stream-1";
export const AGENT = "agent-a";
const CALLER = { userKey: "k", serviceId: "default" };
export const T0 = Date.parse("2026-01-01T00:00:00Z");

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** `count` exchanges of three rows each, the first one at `from`, with digests as the recorder sets them. */
export function exchanges(from: number, count = 1, agent = AGENT): CaptureRow[] {
  return Array.from({ length: count }, (_, i) => claudeExchangeRows(from + 3 * i, agent, `question ${from + 3 * i}`, `answer ${from + 3 * i}`, T0 + from + 3 * i))
    .flat()
    .map((r) => ({ ...r, d: sha(JSON.stringify(r)) }));
}

export const mark = (turnId: string, endSeq: number, agent = AGENT): CaptureTurnMark => ({ turn_id: turnId, session_id: "session-1", tool: "claude", key: { agent }, end_seq: endSeq, ended_at: T0 + endSeq * 10 });

export function batch(rows: CaptureRow[], turns: CaptureTurnMark[] = [], o: { id?: string; stream?: string; from?: number; to?: number } = {}): CaptureBatch {
  const from = o.from ?? rows[0]!.seq;
  const to = o.to ?? rows.at(-1)!.seq;
  return { batch_id: o.id ?? `b-${from}-${to}-${turns.map((t) => t.turn_id).join("-")}`, stream_id: o.stream ?? STREAM, from_seq: from, to_seq: to, rows, turns };
}

const codexHttp = (): CaptureRow[] => [
  { seq: 1, t: 1, kind: "req", ex: "c", tool: "codex", host: "chatgpt.com", agent: null, pid: 7, raw: httpRequest("/backend-api/codex/responses", { input: [{ role: "user", content: "xin chào — 你好" }] }).toString("base64") },
  { seq: 2, t: 2, kind: "res", ex: "c", tool: "codex", pid: 7, status: 200, raw: httpResponse(200, sse({ type: "response.completed" }), { encoding: "br", chunk: true }).toString("base64") },
];

const codexSocket = (): CaptureRow[] => [
  wsOpenRow(3, { deflate: true }),
  wsMsgRow(4, "c2s", { type: "response.create", input: "tin nhắn" }),
  wsFrameRow(5, "c2s", wsFrames(['{"type":"response.create"}'], { masked: true, deflate: true })[0]!),
  wsFrameRow(6, "s2c", Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]), { undecoded: true }),
];

const antiGravity = (): CaptureRow[] => {
  const packed = gzipSync(Buffer.from(JSON.stringify({ request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] } })));
  return [{ seq: 7, t: 7, kind: "req", ex: "g", tool: "agy", pid: 9, raw: httpRequest("/v1internal:streamGenerateContent?alt=sse", null, { "content-encoding": "gzip" }, packed).toString("base64") }];
};

/** The rows of one exchange or socket of each tool, as the recorder writes them. */
export const rowFixtures: [string, CaptureRow[]][] = [
  ["Claude", claudeExchangeRows(10, AGENT, "question", "answer", 100)],
  ["Codex over HTTP", codexHttp()],
  ["Codex over WebSocket", codexSocket()],
  ["AntiGravity with a gzip body", antiGravity()],
];

/** `folder` opens the files of an earlier rig again, as a restart of Core does. */
export function rig(folder?: string) {
  const dir = folder ?? mkdtempSync(path.join(tmpdir(), "sessions-"));
  const old = path.join(dir, "metadata.history.db");
  const sessions = sessionsDbPath(old);
  const redis = new FakeRedis();
  let requests = 0;

  const h = {
    dir,
    old,
    sessions,
    store: undefined as unknown as DeviceCaptureStore,
    service: undefined as unknown as DeviceCaptureService,
    logs: [] as string[],
    /** The L0 rows as the history holds them, and the keys of the notices the pipeline took, in order. */
    l0: new Map<string, string>(),
    notices: [] as string[],
    /** What a test can make fail or move. `sender` is read when the service is made. */
    identityDown: false,
    /** The team that the turns of a user resolve to. */
    team: "team-1",
    noticesDown: false,
    sender: undefined as LangfuseSender | undefined,
    /** Where the team of `sender` answers questions; `teams` replaces both for a test with more than one team. */
    connection: undefined as LangfuseConnection | undefined,
    teams: undefined as DeviceCaptureDeps["langfuseTeams"],
    /** The object store of quiet sessions; read when the service is made. */
    archive: undefined as DeviceCaptureDeps["archive"],
    now: T0,

    open(sessionsFile: boolean, options: Omit<CaptureStoreOptions, "sessionsFile" | "log"> = {}): void {
      h.close();
      h.store = new DeviceCaptureStore(old, { ...options, sessionsFile });
      h.store.init();
      h.service = new DeviceCaptureService({
        store: h.store,
        sink: {
          upsert: async (rows) => rows.forEach((r) => h.l0.set(r.id, `${r.role}: ${r.messageText}`)),
          deleteIds: async (ids) => ids.forEach((id) => h.l0.delete(id)),
        },
        resolveIdentity: async () => ({ teamId: h.team, identity: h.identityDown ? null : { teamId: h.team, agentId: "agent-1", taskId: "default" }, reason: h.identityDown ? "not_ready" : null }),
        afterL0: async (n) => {
          if (h.noticesDown) throw new Error("the pipeline is down");
          h.notices.push(n.key);
        },
        ...(h.teams ? { langfuseTeams: h.teams } : h.sender ? { langfuseTeams: oneTeam(h.sender, h.connection) } : {}),
        ...(h.archive ? { archive: h.archive } : {}),
        now: () => h.now,
        log: { info: (m) => h.logs.push(m), warn: (m) => h.logs.push(m) },
        buffer: new RedisCaptureBuffer(redis, { warn: () => {} }),
      });
    },

    close(): void {
      if (!h.store) return;
      h.service.stop();
      h.store.close();
      h.store = undefined as unknown as DeviceCaptureStore;
    },

    async frame(kind: 1 | 2, body: unknown, device = DEV): Promise<CaptureResult> {
      const out = await h.service.receiveFrame(device, captureFrame(kind, String(++requests).padStart(32, "0"), body), CALLER);
      await h.service.settle();
      return out!;
    },

    /** One batch over the device channel; the answer without its request id. */
    async send(b: CaptureBatch, device = DEV): Promise<{ status: number; code?: string; data?: Record<string, unknown> }> {
      const { status, code, data } = await h.frame(1, b, device);
      return { status, ...(code ? { code } : {}), data: data as Record<string, unknown> };
    },

    /** Read-only query of one file, with its own connection. */
    query<T = Record<string, unknown>>(file: string, sql: string, ...args: (string | number)[]): T[] {
      if (!existsSync(file)) return [];
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(sql).all(...args) as T[];
      } finally {
        db.close();
      }
    },

    /** Runs the steps that wait, then waits for the drain. */
    async drain(): Promise<void> {
      await h.service.retryPending();
      await h.service.settle();
    },

    /** What the owner reads: every turn with its items, and every turn with its raw rows. */
    async read() {
      const scope = { limit: 200, offset: 0 };
      return { history: await h.service.history(DEV.userId, READ_ALL, scope), export: await h.service.exportAll(DEV.userId, READ_ALL, { offset: 0 }) };
    },

    /** Every stored row of both files, each with its file, ordered by stream and number. */
    async rows(): Promise<{ file: string; stream: string; seq: number; hash: string }[]> {
      const out: { file: string; stream: string; seq: number; hash: string }[] = [];
      for (const [file, sessionsForm] of [[old, false], [sessions, true]] as const) {
        for (const r of h.query<{ stream_id: string; seq: number; body: Uint8Array }>(file, "SELECT stream_id, seq, body FROM device_capture_rows")) {
          const pieceOf = (s: Buffer) => h.query<{ data: Uint8Array }>(file, "SELECT data FROM device_capture_row_pieces WHERE hex(sha) = ?", s.toString("hex").toUpperCase())[0]?.data;
          const row = isConversationRow(r.body) ? await h.conversationRow(file, r.body) : isPieced(r.body) ? await openPieces(readPieces(r.body, () => pieceOf)) : await openRow(sessionsForm, Buffer.from(r.body));
          out.push({ file: path.basename(file), stream: r.stream_id, seq: Number(r.seq), hash: sha(JSON.stringify(row)) });
        }
      }
      return out.sort((a, b) => a.stream.localeCompare(b.stream) || a.seq - b.seq);
    },

    /** A row whose request is ranges, read with every piece of its conversation and not with the ones the ranges touch. */
    conversationRow(file: string, body: Uint8Array): CaptureRow {
      const stored = readConversationRow(body);
      const table = "device_capture_conversation_pieces";
      const call = h.query<{ ranges: Uint8Array; sha256: string }>(file, `SELECT ranges, sha256 FROM ${table} WHERE conversation = ? AND n = ?`, stored.conversation, stored.n)[0]!;
      const pieces = h.query<{ text: Uint8Array }>(file, `SELECT text FROM ${table} WHERE conversation = ? AND length > 0 ORDER BY n`, stored.conversation);
      return openConversationRow(stored, { ranges: JSON.parse(gunzipSync(call.ranges).toString("utf8")) as Range[], sha256: call.sha256, text: Buffer.concat(pieces.map((p) => gunzipSync(p.text))) });
    },

    /** The newest copy of every turn of both files, without the revision, which a move raises. */
    turns(): Record<string, unknown>[] {
      const newest = new Map<string, Record<string, unknown> & { rev: number; file: string }>();
      for (const file of [old, sessions]) {
        for (const t of h.query<Record<string, unknown> & { rev: number }>(file, "SELECT * FROM device_capture_turns")) {
          const key = `${t.stream_id}/${t.turn_id}`;
          if (!newest.has(key) || newest.get(key)!.rev < t.rev) newest.set(key, { ...t, file: path.basename(file) });
        }
      }
      return [...newest.values()]
        .sort((a, b) => String(a.turn_id).localeCompare(String(b.turn_id)))
        .map((t) => ({ turn: t.turn_id, start: Number(t.start_seq), end: Number(t.end_seq), complete: Number(t.complete), recorded: Number(t.recorded) }));
    },

    remove(): void {
      h.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return h;
}

export type Rig = ReturnType<typeof rig>;
