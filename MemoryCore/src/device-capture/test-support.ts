/** Builders for the capture tests: what the recorder keeps of an exchange, byte for byte. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { RedisBinary } from "./capture-buffer.js";
import type { LangfuseConnection } from "./langfuse-client.js";
import type { LangfuseSender } from "./langfuse-export.js";
import type { DeviceCaptureStore, StoredSkillLoad, TurnRecord } from "./store.js";
import type { SkillLoadHow } from "./skill-loads.js";
import { brotliCompressSync, constants, createDeflateRaw, deflateRawSync, gzipSync } from "node:zlib";

export async function sessionTurnsOfTeam(store: DeviceCaptureStore, userId: string, teamId: string, sessionId: string): Promise<TurnRecord[]> {
  return (await store.sessionTurns(userId, sessionId, 0, Number.MAX_SAFE_INTEGER)).filter((turn) => turn.teamId === teamId);
}

// ── builders: what the recorder keeps, byte for byte ─────────────────────────────────────────────

export const httpRequest = (path: string, body: unknown, extra: Record<string, string> = {}, raw?: Buffer): Buffer => {
  const payload = raw ?? Buffer.from(JSON.stringify(body));
  const head = [`POST ${path} HTTP/1.1`, "host: example", `content-length: ${payload.length}`, ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`)];
  return Buffer.concat([Buffer.from(`${head.join("\r\n")}\r\n\r\n`), payload]);
};

export const chunked = (body: Buffer, size = 7): Buffer => {
  const parts: Buffer[] = [];
  for (let i = 0; i < body.length; i += size) {
    const piece = body.subarray(i, i + size);
    parts.push(Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from("\r\n"));
  }
  parts.push(Buffer.from("0\r\n\r\n"));
  return Buffer.concat(parts);
};

export const httpResponse = (status: number, body: string, opts: { encoding?: "gzip" | "br"; chunk?: boolean; type?: string } = {}): Buffer => {
  let payload: Buffer = Buffer.from(body);
  if (opts.encoding === "gzip") payload = gzipSync(payload);
  if (opts.encoding === "br") payload = brotliCompressSync(payload);
  const headers = [`HTTP/1.1 ${status} OK`, `content-type: ${opts.type ?? "text/event-stream"}`];
  if (opts.encoding) headers.push(`content-encoding: ${opts.encoding}`);
  if (opts.chunk) headers.push("transfer-encoding: chunked");
  else headers.push(`content-length: ${payload.length}`);
  return Buffer.concat([Buffer.from(`${headers.join("\r\n")}\r\n\r\n`), opts.chunk ? chunked(payload) : payload]);
};

export const sse = (...events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

export const claudeSse = (text: string) =>
  [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", role: "assistant", content: [] } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "secret reasoning" } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n`,
    ...[...text].reduce<string[]>((acc, ch, i) => (i % 5 === 0 ? [...acc, ch] : [...acc.slice(0, -1), acc[acc.length - 1] + ch]), []).map(
      (piece) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: piece } })}\n\n`,
    ),
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");

// WebSocket frames: masked from the tool, deflated with one context per direction, as Codex does.
export function wsFrames(messages: string[], o: { masked: boolean; deflate: boolean }): Buffer[] {
  return messages.map((m) => {
    let payload: Buffer = Buffer.from(m);
    if (o.deflate) {
      // One message after the other, each ending in a sync flush: the four tail bytes are left out on the wire.
      const z = deflateRawSync(payload, { finishFlush: constants.Z_SYNC_FLUSH });
      payload = z.subarray(0, z.length - 4);
    }
    const len = payload.length;
    const first = 0x81 | (o.deflate ? 0x40 : 0);
    const head = len < 126 ? Buffer.from([first, (o.masked ? 0x80 : 0) | len]) : Buffer.from([first, (o.masked ? 0x80 : 0) | 126, len >> 8, len & 255]);
    if (!o.masked) return Buffer.concat([head, payload]);
    const mask = Buffer.from([9, 8, 7, 6]);
    return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))]);
  });
}

/**
 * Frames of one direction that share a single deflate context (context takeover), as a real Codex socket does:
 * a later message can point back into an earlier one, so it cannot be read without the frames before it.
 */
export async function wsFramesShared(messages: string[], o: { masked: boolean }): Promise<Buffer[]> {
  const z = createDeflateRaw();
  const frames: Buffer[] = [];
  for (const m of messages) {
    const out: Buffer[] = [];
    const on = (d: Buffer) => out.push(d);
    z.on("data", on);
    z.write(Buffer.from(m));
    await new Promise<void>((done) => z.flush(constants.Z_SYNC_FLUSH, () => done()));
    z.off("data", on);
    const all = Buffer.concat(out);
    const payload = all.subarray(0, all.length - 4);
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0xc1, (o.masked ? 0x80 : 0) | len]) : Buffer.from([0xc1, (o.masked ? 0x80 : 0) | 126, len >> 8, len & 255]);
    if (!o.masked) frames.push(Buffer.concat([head, payload]));
    else {
      const mask = Buffer.from([9, 8, 7, 6]);
      frames.push(Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))]));
    }
  }
  return frames;
}

export const RECALL = "<tdai_recalled_l1_memories>\n- the user likes tea\n</tdai_recalled_l1_memories>";

/** The rows of one Claude exchange as the recorder writes them, numbered from `seq`. */
export function claudeExchangeRows(seq: number, agent: string, question: string, answer: string, t: number, exId = `e${seq}`) {
  const req = httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 100, stream: true, messages: [{ role: "user", content: [{ type: "text", text: question }] }] });
  const res = httpResponse(200, claudeSse(answer), { chunk: true });
  return [
    { seq, t, kind: "open", ex: exId, tool: "claude" as const, agent, pid: null },
    { seq: seq + 1, t, kind: "req", ex: exId, tool: "claude" as const, host: "api.anthropic.com", agent, pid: null, raw: req.toString("base64") },
    { seq: seq + 2, t: t + 5, kind: "res", ex: exId, tool: "claude" as const, agent, pid: null, status: 200, raw: res.toString("base64") },
  ];
}

/** A decoded WebSocket message row (`ws-msg`), as the recorder writes it from the plugin that decodes sockets. */
export const wsMsgRow = (seq: number, dir: "c2s" | "s2c", message: unknown, o: { ex?: string; tool?: "codex"; t?: number } = {}) => ({
  seq, t: o.t ?? 1_700_000_000_000 + seq, kind: "ws-msg", ex: o.ex ?? "sock", tool: o.tool ?? ("codex" as const), dir, op: 1,
  raw: Buffer.from(typeof message === "string" ? message : JSON.stringify(message)).toString("base64"),
});

/** The upgrade row of a socket, with or without the compression extension. */
export const wsOpenRow = (seq: number, o: { ex?: string; deflate?: boolean } = {}) => ({
  seq, t: 1_700_000_000_000 + seq, kind: "ws-open", ex: o.ex ?? "sock", tool: "codex" as const,
  req: "", res: Buffer.from(`HTTP/1.1 101 x\r\n${o.deflate ? "sec-websocket-extensions: permessage-deflate\r\n" : ""}\r\n`).toString("base64"),
});

/** A raw WebSocket frame row (`ws-frame`). */
export const wsFrameRow = (seq: number, dir: "c2s" | "s2c", frame: Buffer, o: { ex?: string; undecoded?: boolean } = {}) => ({
  seq, t: 1_700_000_000_000 + seq, kind: "ws-frame", ex: o.ex ?? "sock", tool: "codex" as const, dir, raw: frame.toString("base64"), ...(o.undecoded ? { undecoded: true } : {}),
});

/** One capture message of the device channel: version, kind (1 batch, 2 part), the 32 character request id, then the gzip of the JSON. */
export const captureFrame = (kind: 1 | 2, requestId: string, body: unknown): Buffer =>
  Buffer.concat([Buffer.from([1, kind]), Buffer.from(requestId, "latin1"), gzipSync(Buffer.from(JSON.stringify(body)))]);

/** Redis as the capture buffer sees it: the same bytes out as in, a switch to go down, and the TTL of each key kept for a test to read. */
export class FakeRedis implements RedisBinary {
  readonly map = new Map<string, Buffer>();
  readonly ttl = new Map<string, number>();
  down = false;
  async set(key: string, value: Buffer, _mode: "PX", ttl: number): Promise<unknown> {
    if (this.down) throw new Error("down");
    this.map.set(key, Buffer.from(value));
    this.ttl.set(key, ttl);
    return "OK";
  }
  async getBuffer(key: string): Promise<Buffer | null> {
    if (this.down) throw new Error("down");
    const v = this.map.get(key);
    return v ? Buffer.from(v) : null;
  }
  async del(key: string): Promise<unknown> {
    this.map.delete(key);
    return 1;
  }
  async quit(): Promise<unknown> {
    return "OK";
  }
  disconnect(): void {}
}

// ── a Langfuse server on this machine ────────────────────────────────────────────────────────────

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  authorization: string;
}

/** `answer` writes the reply; a request that it does not end stays open. `requests` holds every request in order. */
export async function fakeLangfuse(answer: (req: FakeRequest, res: ServerResponse) => void) {
  const requests: FakeRequest[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const seen = { method: req.method ?? "", path: url.pathname, query: url.searchParams, authorization: req.headers.authorization ?? "" };
    requests.push(seen);
    req.resume();
    req.on("end", () => answer(seen, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

export function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** The export of a harness with one team, `team-1`, on one sender. */
export const oneTeam = (sender: LangfuseSender, connection?: LangfuseConnection) => async () => [{ teamId: "team-1", sender, ...(connection ? { connection } : {}) }];

/** The session load read from before known-turn ranges, kept as a reference for equality tests. */
export function oldSkillLoadsOfSession(
  store: Pick<DeviceCaptureStore, "connection" | "turnOfKey">,
  userId: string,
  teamId: string,
  sessionId: string,
): StoredSkillLoad[] {
  const db = store.connection() as DatabaseSync;
  const files = (db.prepare("SELECT name FROM pragma_database_list").all() as { name: string }[]).map((row) => row.name);
  const turnFiles = files.filter((file) => db.prepare(`SELECT 1 FROM ${file}.sqlite_master WHERE type = 'table' AND name = 'device_capture_turns'`).get());
  const loadFile = files.find((file) => db.prepare(`SELECT 1 FROM ${file}.sqlite_master WHERE type = 'table' AND name = 'device_capture_skill_loads'`).get());
  if (!loadFile) return [];
  const sql = turnFiles.map((file) => {
    const other = turnFiles.find((candidate) => candidate !== file);
    const current = other === undefined
      ? "1"
      : `NOT EXISTS (SELECT 1 FROM ${other}.device_capture_turns c WHERE c.device_id = t.device_id AND c.stream_id = t.stream_id AND c.turn_id = t.turn_id AND c.rev ${file === "main" ? ">" : ">="} t.rev)`;
    return `SELECT t.device_id, t.stream_id, t.turn_id, l.item_key, l.call_id, l.how, l.skill_name, l.skill_path, l.partial, l.edited, l.sha256, l.loaded_at
      FROM ${file}.device_capture_turns t INDEXED BY device_capture_turns_user_team
      CROSS JOIN ${loadFile}.device_capture_skill_loads l ON l.device_id = t.device_id AND l.stream_id = t.stream_id AND l.turn_id = t.turn_id
      WHERE t.user_id = ? AND t.team_id = ? AND t.session_id = ? AND ${current}`;
  }).join(" UNION ALL ");
  const rows = db.prepare(`SELECT * FROM (${sql}) ORDER BY loaded_at, stream_id, item_key`).all(...turnFiles.flatMap(() => [userId, teamId, sessionId])) as Record<string, unknown>[];
  return rows.map((row) => {
    const turn = store.turnOfKey({ deviceId: String(row.device_id), streamId: String(row.stream_id), turnId: String(row.turn_id) } as TurnRecord);
    if (!turn) throw new Error("reference load has no turn");
    return {
      turn,
      load: {
        itemKey: String(row.item_key), callId: (row.call_id as string | null) ?? null, how: row.how as SkillLoadHow, name: String(row.skill_name),
        path: (row.skill_path as string | null) ?? null, partial: !!row.partial, edited: !!row.edited, sha256: (row.sha256 as string | null) ?? null, ts: Number(row.loaded_at),
      },
    };
  });
}
