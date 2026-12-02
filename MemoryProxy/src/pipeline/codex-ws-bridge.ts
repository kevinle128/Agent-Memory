/**
 * Codex Responses over WebSocket, bridged onto the HTTP pipeline.
 *
 * A Codex client with `supports_websockets = true` opens one WebSocket on
 * `/codex/<space>/responses` and sends one `response.create` text message per request. Each of
 * those messages runs through the same `app.fetch` route as an HTTP POST, so authentication,
 * session init, the hook gate, the Agent-Memory block, pool choice, L0 writes, usage and
 * tracing all behave as on HTTP. Only the last hop differs: the pipeline asks its upstream
 * transport (not `fetch`) to send the message, and the transport answers with a `Response`
 * built from the upstream events. The reply goes back to the client as one text message per
 * event.
 *
 * What stays the same is the message payload (the text of each event, and the text of the
 * request apart from the added item), not the WebSocket frames: compression, masking and
 * fragmentation are made again on each hop.
 */

import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { Hono } from "hono";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { verifyUserKey } from "../auth.js";
import { log } from "../report/log.js";
import type { ProxyConfig } from "../types.js";
import type { UpstreamTransport } from "../common/codex-passthrough.js";

/** The upstream side of one client socket. */
export interface CodexWsUpstreamSession {
  /** Headers of the upstream 101 response; the client gets them in its own 101 response. */
  readonly handshakeHeaders: Readonly<Record<string, string>>;
  /**
   * Sends one `response.create` and returns the text of the events that answer it, up to and
   * including the terminal one. The first event may be `{"type":"error","status":...}`.
   */
  request(text: string, signal: AbortSignal): Promise<AsyncIterable<string>>;
  /** Passes a message that is not `response.create` (for example `response.interrupt`). */
  forward(text: string): void;
  close(): void;
}

export interface CodexWsHandshake {
  path: string;
  spaceId: string;
  /** Handshake headers in the order the client sent them, WebSocket-only headers left out. */
  headers: Array<[string, string]>;
}

export type CodexWsUpstreamFactory = (handshake: CodexWsHandshake) => Promise<CodexWsUpstreamSession>;

const UPGRADE_PATH = /^\/codex\/([^/?#]+)(?:\/v1)?\/responses(?:\?.*)?$/;
const WS_ONLY_HEADERS = new Set(["host", "connection", "upgrade", "content-length", "transfer-encoding"]);

function isWsOnlyHeader(name: string): boolean {
  return WS_ONLY_HEADERS.has(name) || name.startsWith("sec-websocket-");
}

function userKeyOf(headers: IncomingMessage["headers"]): string {
  const userKey = String(headers["x-tdai-user-key"] ?? "").trim();
  if (userKey) return userKey;
  const bearer = /^Bearer\s+(.+)$/i.exec(String(headers["authorization"] ?? ""))?.[1]?.trim();
  if (bearer) return bearer;
  return String(headers["x-api-key"] ?? "");
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  const body = JSON.stringify({ error: reason });
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

// ── Events <-> Response ──────────────────────────────────────────────────────

function sseBlock(text: string): string {
  let type = "";
  try { type = String((JSON.parse(text) as { type?: unknown }).type ?? ""); } catch { /* keep the data only */ }
  const data = text.split("\n").map((line) => `data: ${line}`).join("\n");
  return `${type ? `event: ${type}\n` : ""}${data}\n\n`;
}

/**
 * The `Response` that the pipeline gets from its upstream transport. An error event with an HTTP
 * status as first event becomes a response with that status, so the pool's 429/401 handling sees
 * what it sees on HTTP. Any other first event starts an SSE body with one block per event.
 */
export async function eventsToResponse(events: AsyncIterable<string>): Promise<Response> {
  const iterator = events[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
  try {
    const parsed = JSON.parse(first.value) as { type?: string; status?: number; error?: unknown };
    if (parsed.type === "error" && typeof parsed.status === "number" && parsed.status >= 400) {
      await iterator.return?.();
      return new Response(JSON.stringify({ error: parsed.error ?? parsed }), {
        status: parsed.status, headers: { "content-type": "application/json" },
      });
    }
  } catch { /* not JSON: pass it on as an event */ }
  const encoder = new TextEncoder();
  let pendingFirst: string | null = first.value;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pendingFirst !== null) {
        const text = pendingFirst;
        pendingFirst = null;
        controller.enqueue(encoder.encode(sseBlock(text)));
        return;
      }
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(sseBlock(next.value)));
    },
    async cancel() { await iterator.return?.(); },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** The `data:` payload of each SSE block of a stream, in order. */
async function* ssePayloads(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const emit = function* (block: string): Generator<string> {
    const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(l.startsWith("data: ") ? 6 : 5));
    if (data.length > 0) yield data.join("\n");
  };
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
    let at: number;
    while ((at = buffer.indexOf("\n\n")) >= 0) {
      yield* emit(buffer.slice(0, at));
      buffer = buffer.slice(at + 2);
    }
    if (done) break;
  }
  if (buffer.trim()) yield* emit(buffer);
}

/** An HTTP error reply as the error event that Codex reads from a WebSocket. */
async function errorEventOf(res: Response): Promise<string> {
  const text = await res.text();
  let error: unknown = { message: text || res.statusText };
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    error = parsed.error ?? parsed;
  } catch { /* keep the text */ }
  return JSON.stringify({ type: "error", status: res.status || 502, error });
}

async function relayResponse(res: Response, ws: WebSocket): Promise<void> {
  const send = (text: string): void => { if (ws.readyState === ws.OPEN) ws.send(text); };
  if (res.status < 400 && res.headers.get("content-type")?.includes("text/event-stream") && res.body) {
    for await (const payload of ssePayloads(res.body)) send(payload);
    return;
  }
  send(await errorEventOf(res));
}

// ── The socket ───────────────────────────────────────────────────────────────

function parseMessage(text: string): { type?: unknown; generate?: unknown; input?: unknown } | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as { type?: unknown }) : null;
  } catch {
    return null; // forwarded as it is
  }
}

function isPrewarm(message: { generate?: unknown; input?: unknown }): boolean {
  return message.generate === false || (Array.isArray(message.input) && message.input.length === 0);
}

async function serveSocket(
  ws: WebSocket,
  req: IncomingMessage,
  upstream: CodexWsUpstreamSession,
  app: Hono,
  handshake: CodexWsHandshake,
): Promise<void> {
  const abort = new AbortController();
  ws.on("close", () => { abort.abort(); upstream.close(); });
  ws.on("error", () => { abort.abort(); upstream.close(); });

  const requestHeaders = new Headers();
  const rawHeaders: string[] = [];
  for (const [name, value] of handshake.headers) {
    requestHeaders.append(name, value);
    rawHeaders.push(name, value);
  }
  requestHeaders.set("content-type", "application/json");
  rawHeaders.push("content-type", "application/json");
  const url = `http://codex-ws.internal${req.url ?? handshake.path}`;

  const transport: UpstreamTransport = async (_url, init) =>
    eventsToResponse(await upstream.request(String(init.body ?? ""), abort.signal));

  const runCreate = async (text: string): Promise<void> => {
    const res = await app.fetch(
      new Request(url, { method: "POST", headers: requestHeaders, body: text }),
      { incoming: { rawHeaders }, codexUpstreamTransport: transport },
    );
    await relayResponse(res, ws);
  };

  // One response at a time per socket; anything else (an interrupt) goes through at once.
  let chain: Promise<void> = Promise.resolve();
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) { ws.close(1003, "binary messages are not supported"); return; }
    const text = (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)).toString("utf8");
    const message = parseMessage(text);
    if (!message || message.type !== "response.create") {
      upstream.forward(text);
      return;
    }
    chain = chain.then(async () => {
      try {
        if (isPrewarm(message)) {
          for await (const event of await upstream.request(text, abort.signal)) {
            if (ws.readyState === ws.OPEN) ws.send(event);
          }
        } else {
          await runCreate(text);
        }
      } catch (err) {
        if (abort.signal.aborted) return;
        log.warn("codex.ws.request_failed", { error: err instanceof Error ? err.message : String(err) });
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "error", status: 502, error: { type: "upstream_error", message: "upstream WebSocket failed" } }));
        }
      }
    });
  });
}

/**
 * Takes the WebSocket upgrades of the Codex responses path from `server`. Any other upgrade is
 * refused. The caller attaches this only when it has an upstream factory.
 */
export function attachCodexWebSocket(
  server: Server,
  app: Hono,
  _config: ProxyConfig,
  factory: CodexWsUpstreamFactory,
): { close(): void } {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  const upstreamHeaders = new WeakMap<IncomingMessage, Readonly<Record<string, string>>>();
  wss.on("headers", (headers, req) => {
    for (const [name, value] of Object.entries(upstreamHeaders.get(req) ?? {})) headers.push(`${name}: ${value}`);
  });

  const onUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const match = UPGRADE_PATH.exec(req.url ?? "");
    if (!match) return rejectUpgrade(socket, 404, "Not Found");
    const spaceId = decodeURIComponent(match[1]!);
    const verify = await verifyUserKey(userKeyOf(req.headers), spaceId);
    if (verify.rejected) {
      return rejectUpgrade(socket, verify.unavailable ? 503 : 401, verify.unavailable ? "Service Unavailable" : "Unauthorized");
    }
    const headers: Array<[string, string]> = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!.toLowerCase();
      if (!isWsOnlyHeader(name)) headers.push([name, req.rawHeaders[i + 1]!]);
    }
    const handshake: CodexWsHandshake = { path: (req.url ?? "").split("?")[0]!, spaceId, headers };
    let upstream: CodexWsUpstreamSession;
    try {
      upstream = await factory(handshake);
    } catch (err) {
      log.warn("codex.ws.upstream_unavailable", { error: err instanceof Error ? err.message : String(err) });
      return rejectUpgrade(socket, 502, "Bad Gateway");
    }
    upstreamHeaders.set(req, upstream.handshakeHeaders);
    wss.handleUpgrade(req, socket, head, (ws) => {
      void serveSocket(ws, req, upstream, app, handshake);
    });
  };

  const listener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    onUpgrade(req, socket, head).catch((err: unknown) => {
      log.warn("codex.ws.upgrade_failed", { error: err instanceof Error ? err.message : String(err) });
      socket.destroy();
    });
  };
  server.on("upgrade", listener);
  return {
    close() {
      server.off("upgrade", listener);
      for (const client of wss.clients) client.close(1001, "going away");
      wss.close();
    },
  };
}
