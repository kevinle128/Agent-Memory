/**
 * Codex over WebSocket: `GET /codex/<space>/responses` with an upgrade.
 *
 * The client socket is accepted after the user key check. Each client `response.create` goes through
 * the same Codex runner as an HTTP request: session init (form), hook gate, `mem:` commands, pool
 * service rejection, mode gate, session reset, injection. Where HTTP would answer on its own, the
 * answer is a Responses SSE stream; here the same events go out as WebSocket text frames and the
 * provider is not touched. Where HTTP would call the provider, the finished message goes over one
 * provider socket that the bridge holds for the client socket, so `previous_response_id` keeps
 * pointing at a response that the same account holds. That socket opens at the first turn that
 * really goes to the provider (at once when the session is already usable), so an unfinished init
 * holds no pool socket.
 *
 * A message that is not a `response.create` and every provider message pass unchanged.
 *
 * Two hops, two deflate sessions: `ws` negotiates permessage-deflate with the client and with the
 * provider separately and passes whole messages, so frame boundaries are not kept; message
 * payloads, their text/binary type and their order are.
 */

import { Hono } from "hono";
import type { ClientRequest, IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { ProxyConfig } from "../../types.js";
import { accessKeyMiddleware, createAccessKeyChecker } from "../../accessKeys.js";
import { verifyUserKey } from "../../auth.js";
import { extractBearerToken } from "../../opik.js";
import { extractSpaceIdFromPath } from "../../credit-reporter.js";
import { joinUrl } from "../../guard-adapter.js";
import { openPoolRequest, type PoolAuth, type PoolRequest } from "../../subscription-pool/pool-request.js";
import { checkModelApiUpgrade } from "../../model-api-refusal.js";
import { checkPoolRefusal, type PoolRefusal } from "../../subscription-pool/pool-refusal.js";
import { buildPassThroughHeaders, decodeContentEncoding, type RawHeaders } from "../../subscription-pool/raw-upstream.js";
import { immediateTeamError, resolveRequestTeam, teamIdOf } from "../../subscription-pool/pool-team.js";
import { stageInstanceUpstreamResponses, isInstanceUpstreamBlocked } from "../stages/instance-upstream-responses.js";
import { arrayItemTexts, inputItemTexts, memberText } from "../../common/codex-input-splice.js";
import { ConversationViews, type ViewLimits } from "./codex-ws-view.js";
import {
  CODEX_WS_FORWARDED_HEADER, extractCodexSessionId, runCodexPipeline, type CodexWsForward, type CodexWsTap, type CodexWsTurn,
} from "./codex.js";

const TAG = "[codex-ws]";
const ROUTE = /^\/codex\/([^/]+)(?:\/v1)?\/responses$/;
/** Handshake headers that belong to one hop; the others of the provider go back to the client. */
const HOP_RESPONSE_HEADERS = new Set([
  "connection", "upgrade", "date", "content-length", "transfer-encoding", "keep-alive",
]);
/** Headers that the `ws` library owns for each hop; their values are not the client's. */
const WS_OWN_HEADERS = new Set([
  "connection", "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol",
]);
const TERMINAL_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete", "response.cancelled", "error"]);
const HANDSHAKE_TIMEOUT_MS = 30_000;
const DEFAULT_KEEPALIVE_MS = 30_000;
/** Pause the sending side while the other side holds more than this many unsent bytes. */
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const KNOWN_RESPONSE_IDS = 512;
/**
 * Close code for a socket that should reconnect, for a usage limit and for a shutdown. The repo's tests
 * pin 1013 for the limit close, which Codex answers with a new connection; 1012 (service restart) would
 * fit a shutdown by name, but no Codex behaviour for it is verified here.
 */
const CLOSE_TRY_AGAIN = 1013;

/** The bridges that are open; a shutdown asks each one to close as soon as its turn ends. */
const openBridges = new Set<{ closeWhenIdle(): void }>();
let shuttingDown = false;

/**
 * Start a shutdown of the WebSocket side. A new upgrade is refused and a new turn on an open socket
 * closes it, so Codex reconnects (to the new pod). A socket that is in a turn closes when that turn ends.
 */
export function drainCodexWebSockets(): void {
  shuttingDown = true;
  for (const b of [...openBridges]) b.closeWhenIdle();
}

/** Tests only. */
export function __resetCodexWebSocketDrainForTests(): void {
  shuttingDown = false;
}

function refuse(socket: Duplex, status: number, text: string, headers: Record<string, string> = {}): void {
  if (socket.destroyed) return;
  const body = text ? JSON.stringify({ error: text }) : "";
  const lines = [`HTTP/1.1 ${status} ${text || "Refused"}`.replace(/[\r\n]/g, " "), "connection: close", `content-length: ${Buffer.byteLength(body)}`];
  if (body) lines.push("content-type: application/json");
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  socket.end(`${lines.join("\r\n")}\r\n\r\n${body}`);
}

/** The pool refusal as the answer of the failed upgrade: the client shows the JSON body. */
function refusePool(socket: Duplex, refusal: PoolRefusal): void {
  if (socket.destroyed) return;
  const body = JSON.stringify(refusal.body);
  socket.end(
    `HTTP/1.1 ${refusal.status} Forbidden\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

/** A close code that may be sent in a close frame; null when the frame must carry none. */
export function sendableCloseCode(code: number): number | null {
  if (code === 1005) return null;
  if ((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999)) return code;
  // 1004, 1006 and 1015 are never on the wire, so the peer ended the connection without a code.
  return 1011;
}

function closeWith(ws: WebSocket, code: number, reason: Buffer | string): void {
  if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
  const sendable = sendableCloseCode(code);
  const text = Buffer.from(reason).subarray(0, 123);
  if (sendable === null) ws.close();
  else ws.close(sendable, text);
}

interface ClientRequestInfo {
  headers: RawHeaders;
  lower: Record<string, string>;
}

function readHeaders(req: IncomingMessage): ClientRequestInfo {
  const headers: RawHeaders = [];
  const lower: Record<string, string> = {};
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    headers.push([req.rawHeaders[i]!, req.rawHeaders[i + 1]!]);
    lower[req.rawHeaders[i]!.toLowerCase()] = req.rawHeaders[i + 1]!;
  }
  return { headers, lower };
}

/**
 * Put the request of the `ws` client into the header order of the Codex client, with the
 * credentials of the pool account. Runs before the request is written.
 */
function arrangeHandshakeHeaders(req: ClientRequest, client: RawHeaders, auth: PoolAuth, host: string): void {
  const own = req.getHeaders();
  const passed = new Map(buildPassThroughHeaders(client.filter(([n]) => !WS_OWN_HEADERS.has(n.toLowerCase())), host, null, auth)
    .map(([n, v]) => [n.toLowerCase(), [n, v] as [string, string]]));
  const ordered: RawHeaders = [];
  const used = new Set<string>();
  for (const [name] of client) {
    const key = name.toLowerCase();
    if (used.has(key)) continue;
    const libValue = own[key];
    if (WS_OWN_HEADERS.has(key)) {
      if (libValue !== undefined) { ordered.push([name, String(libValue)]); used.add(key); }
    } else if (passed.has(key)) {
      ordered.push(passed.get(key)!);
      used.add(key);
      // A client without an account id gets the pool's right after the credential.
      const account = passed.get("chatgpt-account-id");
      if (key === "authorization" && account && !client.some(([n]) => n.toLowerCase() === "chatgpt-account-id")) {
        ordered.push(account);
        used.add("chatgpt-account-id");
      }
    }
  }
  for (const [key, entry] of passed) if (!used.has(key)) { ordered.push(entry); used.add(key); }
  for (const [key, value] of Object.entries(own)) if (!used.has(key)) ordered.push([key, String(value)]);
  for (const name of req.getHeaderNames()) req.removeHeader(name);
  for (const [name, value] of ordered) req.setHeader(name, value);
}

interface Upstream {
  ws: WebSocket;
  headers: Headers;
  /** The pool request that opened the socket; a limit error on the socket is reported through it. */
  owner: PoolRequest;
  groupId: string;
  upstreamBase: string;
}

/** One attempt to open the provider socket. A refusal comes back as an HTTP-shaped Response. */
function openUpstream(
  url: string, client: ClientRequestInfo, auth: PoolAuth, deflate: boolean, signal: AbortSignal | undefined,
  hold: { current: Pick<Upstream, "ws" | "headers"> | null },
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const host = new URL(url).host;
    const protocols = (client.lower["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    const ws = new WebSocket(url, protocols, {
      perMessageDeflate: deflate,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      finishRequest: (req) => {
        arrangeHandshakeHeaders(req, client.headers, auth, host);
        req.end();
      },
    });
    const onAbort = (): void => { ws.terminate(); reject(signal?.reason ?? new Error("aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.once("unexpected-response", (_req, res) => {
      signal?.removeEventListener("abort", onAbort);
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.once("end", () => {
        const headers = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
        // The pool reads the body to classify a 429, so a compressed refusal is decoded first.
        let body: Buffer = Buffer.concat(chunks);
        const encoding = headers.get("content-encoding");
        if (encoding) {
          const decoded = decodeContentEncoding(body, encoding);
          if (decoded) {
            body = decoded;
            headers.delete("content-encoding");
            headers.delete("content-length");
          }
        }
        resolve(new Response(NO_BODY.has(res.statusCode ?? 0) ? null : new Uint8Array(body), { status: res.statusCode ?? 502, headers }));
      });
      res.once("error", reject);
    });
    ws.once("upgrade", (res) => {
      signal?.removeEventListener("abort", onAbort);
      const headers = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
      hold.current = { ws, headers };
      // A pool retry must not see a socket as an answer: the caller reads `hold`, the response is a marker.
      resolve(new Response(null, { status: 200, headers }));
    });
    ws.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
  });
}

const NO_BODY = new Set([101, 204, 205, 304]);

/** Open the provider socket through the pool (account choice, binding, refresh, retry on a limit). */
async function openThroughPool(
  pool: PoolRequest, upstreamUrl: string, client: ClientRequestInfo, deflate: boolean,
): Promise<{ upstream: Upstream } | { refusal: Response }> {
  const hold: { current: Pick<Upstream, "ws" | "headers"> | null } = { current: null };
  const answer = await pool.send((auth, signal) => openUpstream(upstreamUrl, client, auth, deflate, signal, hold));
  if (!hold.current || answer.status !== 200) {
    hold.current?.ws.terminate();
    return { refusal: answer };
  }
  return { upstream: { ...hold.current, owner: pool, groupId: pool.groupId, upstreamBase: pool.upstreamBase } };
}

/** The wire error event of Codex: `{"type":"error","status":…,"error":{…}}`. */
function errorEvent(status: number, message: string, code?: string, type = "proxy_error"): string {
  return JSON.stringify({ type: "error", status, error: { type, ...(code ? { code } : {}), message } });
}

function errorEventFromBody(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === "string") return errorEvent(status, parsed.error);
    if (parsed.error && typeof parsed.error === "object") {
      const e = parsed.error as { type?: unknown; code?: unknown; message?: unknown };
      return errorEvent(status, String(e.message ?? "request refused"), typeof e.code === "string" ? e.code : typeof e.type === "string" ? e.type : undefined, typeof e.type === "string" ? e.type : "proxy_error");
    }
    if (typeof parsed.message === "string") return errorEvent(status, parsed.message);
  } catch { /* not JSON */ }
  return errorEvent(status, bodyText.slice(0, 500) || "request refused");
}

interface Peek {
  type: string;
  continues: boolean;
  previousId: string;
  parsed: Record<string, unknown>;
}

function peekRequest(text: string): Peek | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.type !== "string") return null;
  const previous = obj.previous_response_id;
  return {
    type: obj.type,
    continues: typeof previous === "string" && previous.length > 0,
    previousId: typeof previous === "string" ? previous : "",
    parsed: obj,
  };
}

/** The `data:` payloads of an SSE body, in order, as they arrive. */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  const events = (flush: boolean): string[] => {
    const parts = buffer.split("\n\n");
    buffer = flush ? "" : parts.pop() ?? "";
    const out: string[] = [];
    for (const part of parts) {
      const data = part.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (data) out.push(data);
    }
    return out;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (const data of events(false)) yield data;
  }
  buffer += decoder.decode();
  for (const data of events(true)) yield data;
}

export interface CodexWebSocketOptions {
  keepAliveMs?: number;
  /** Memory limits of the conversations that the sockets keep. */
  viewLimits?: ViewLimits;
}

export function attachCodexWebSocket(server: Server, config: ProxyConfig, options: CodexWebSocketOptions = {}): void {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  const views = new ConversationViews(options.viewLimits);
  // One route table for the runner: a message becomes a POST to the HTTP route of the same path.
  const app = new Hono();
  const accessKeysFile = process.env.TDAI_PROXY_ACCESS_KEYS_FILE?.trim();
  const checkAccessKey = accessKeysFile ? createAccessKeyChecker(accessKeysFile) : null;
  if (accessKeysFile) app.use("*", accessKeyMiddleware(accessKeysFile));
  const run = (c: import("hono").Context) => {
    (c as unknown as { set(key: string, value: unknown): void }).set("codexWs", (c.env as { turn: CodexWsTurn }).turn);
    return runCodexPipeline(c, config);
  };
  app.post("/codex/:spaceId/responses", run);
  app.post("/codex/:spaceId/v1/responses", run);

  server.on("upgrade", (req, socket, head) => {
    // Before any await: a reset during the handshake must not become an uncaught socket error.
    const state = { closed: false };
    socket.on("error", () => { state.closed = true; });
    socket.once("close", () => { state.closed = true; });
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (!ROUTE.test(path) || (req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
      // Not a Codex route: do what Node does for an upgrade that nobody listens for.
      socket.destroy();
      return;
    }
    if (shuttingDown) {
      refuse(socket, 503, "Shutting down", { "retry-after": "1" });
      return;
    }
    // Before the access key check, the identity lookup and any upstream call.
    const modelApiRefusal = checkModelApiUpgrade(config, path, req.headers);
    if (modelApiRefusal) return refusePool(socket, modelApiRefusal);
    void handleUpgrade(wss, app, views, config, options, checkAccessKey, req, socket, head, state).catch((err: unknown) => {
      console.error(`${TAG} upgrade failed: ${err instanceof Error ? err.message : "unknown"}`);
      if (!socket.destroyed) refuse(socket, 502, "Upstream request failed");
    });
  });
}

async function handleUpgrade(
  wss: WebSocketServer, app: Hono, views: ConversationViews, config: ProxyConfig, options: CodexWebSocketOptions,
  checkAccessKey: ((headers: Headers) => boolean) | null,
  req: IncomingMessage, socket: Duplex, head: Buffer, state: { closed: boolean },
): Promise<void> {
  const url = new URL(req.url ?? "", "http://proxy.local");
  const path = url.pathname;
  const spaceId = extractSpaceIdFromPath(path) ?? "";
  const client = readHeaders(req);
  const scheme = (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  let origin = "http://proxy.local";
  if (client.lower["host"]) {
    try { origin = new URL(`${scheme}://${client.lower["host"]}`).origin; } catch { /* fall back */ }
  }
  const agent = "codex";
  let eager: Upstream | null = null;
  let bridged = false;
  // Every exit that does not reach the bridge must leave nothing behind.
  const cleanup = (): void => { if (!bridged) eager?.ws.terminate(); };
  try {
    if (checkAccessKey && !checkAccessKey(new Headers(Object.entries(client.lower)))) {
      refuse(socket, 401, "invalid or missing proxy access key");
      return;
    }
    const userKeyHeader = client.lower["x-tdai-user-key"]?.trim();
    const apiKey = userKeyHeader || extractBearerToken(client.lower["authorization"] ?? "") || client.lower["x-api-key"] || "";
    const verify = await verifyUserKey(apiKey, spaceId);
    if (state.closed) return;
    if (verify.rejected) {
      if (verify.unavailable) refuse(socket, 503, "Memory service temporarily unavailable. Please retry.", { "retry-after": "5" });
      else refuse(socket, 401, `Authentication failed: ${verify.rejectReason ?? "unknown"}`);
      return;
    }
    const userId = verify.userId;

    const sessionId = extractCodexSessionId(client.lower, {});
    if (!sessionId) return refuse(socket, 426, "A session id is needed for WebSocket");
    const teamSession = { keyId: `${agent}:${sessionId}`, agentSource: agent, sessionId };
    const requestTeam = await resolveRequestTeam({
      config, spaceId, userId, userKey: apiKey, agentSource: agent, session: teamSession,
      lcHeaders: client.lower, model: undefined, sessionInitMayRun: config.sessionInit?.enabled === true,
    });
    if (state.closed) return;
    if (immediateTeamError(requestTeam)) return refuse(socket, 426, "No team pool for WebSocket");

    const resolved = await stageInstanceUpstreamResponses({
      agent, spaceId, config, pathForOverride: path, poolSupported: true, teamId: teamIdOf(requestTeam),
    });
    if (state.closed) return;
    // Only the subscription pool is reached over WebSocket; HTTP is the way for any other upstream.
    if (isInstanceUpstreamBlocked(resolved) || !resolved.pool) return refuse(socket, 426, "WebSocket is not available for this upstream");

    const deflate = /permessage-deflate/i.test(client.lower["sec-websocket-extensions"] ?? "");
    const abort = new AbortController();
    socket.once("close", () => abort.abort());

    // A session that can go to the provider at once opens the provider socket now, so the handshake
    // answer can carry the provider's headers. Any other session opens it at its first real turn.
    let ready = !config.sessionInit?.enabled;
    if (config.sessionInit?.enabled) {
      const { getSessionStore, parsePresetIdentity } = await import("../../session/index.js");
      const { getMetadataClient } = await import("../../meta/client.js");
      const recovered = await getSessionStore().getOrRecover(
        `${agent}:${sessionId}`,
        { userId: userId || "anonymous", agentSource: agent, sessionId, spaceId },
        {
          metadataClient: getMetadataClient(config.coreSkill, spaceId, apiKey),
          messages: [],
          presetIdentity: parsePresetIdentity(config.sessionInit, client.lower) ?? {},
        },
      );
      ready = recovered?.status === "initialized";
      if (state.closed) return;
    }
    // The pool is refused before any account is picked or any upstream call is made.
    const poolRefusal = checkPoolRefusal(config, { format: "openai", userId, client: agent });
    if (poolRefusal) return refusePool(socket, poolRefusal);
    if (ready) {
      const pool = openPoolRequest({
        config, spaceId, row: resolved.pool.row, clientHeaders: new Headers(Object.entries(client.lower)),
        signal: abort.signal, body: null, userKey: apiKey, bindSession: true, sessionId,
      });
      let opened: Awaited<ReturnType<typeof openThroughPool>>;
      try {
        opened = await openThroughPool(pool, joinUrl(pool.upstreamBase, path), client, deflate);
      } catch (err) {
        console.warn(`${TAG} upstream handshake failed account_id=${pool.accountId ?? "-"}: ${err instanceof Error ? err.name : "error"}`);
        return refuse(socket, 502, "Upstream request failed");
      }
      if ("refusal" in opened) {
        // The pool's own answer (limit reached, no account) or the provider's refusal goes to the client as it is.
        const text = await opened.refusal.text();
        const headers: Record<string, string> = {};
        opened.refusal.headers.forEach((v, k) => { if (!HOP_RESPONSE_HEADERS.has(k) && k !== "content-type" && k !== "content-encoding") headers[k] = v; });
        if (!socket.destroyed) {
          socket.end(
            `HTTP/1.1 ${opened.refusal.status} ${opened.refusal.statusText || "Refused"}\r\nconnection: close\r\ncontent-length: ${Buffer.byteLength(text)}\r\n`
            + `content-type: ${opened.refusal.headers.get("content-type") ?? "application/json"}\r\n`
            + `${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}${Object.keys(headers).length ? "\r\n" : ""}\r\n${text}`,
          );
        }
        return;
      }
      eager = opened.upstream;
      if (state.closed) return;
    }

    // The provider's headers go into this handshake answer only: the listener is for this request
    // and is removed on every path.
    const onHeaders = (lines: string[], r: IncomingMessage): void => {
      if (r !== req || !eager) return;
      eager.headers.forEach((value, name) => {
        const key = name.toLowerCase();
        if (HOP_RESPONSE_HEADERS.has(key) || key.startsWith("sec-websocket-") || /[\r\n]/.test(value)) return;
        lines.push(`${name}: ${value}`);
      });
    };
    wss.on("headers", onHeaders);
    try {
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        if (shuttingDown) {
          // The handshake ended after the shutdown began; `cleanup` closes the provider socket.
          clientWs.close(CLOSE_TRY_AGAIN, "server restarting");
          return;
        }
        bridged = true;
        bridge({
          app, views, clientWs, eager, client, deflate, origin, path,
          keepAliveMs: options.keepAliveMs ?? DEFAULT_KEEPALIVE_MS, abort,
        });
      });
    } finally {
      wss.off("headers", onHeaders);
    }
  } finally {
    cleanup();
  }
}

interface BridgeArgs {
  app: Hono;
  views: ConversationViews;
  clientWs: WebSocket;
  eager: Upstream | null;
  client: ClientRequestInfo;
  deflate: boolean;
  origin: string;
  path: string;
  keepAliveMs: number;
  abort: AbortController;
}

interface TurnState {
  frameItems: string[];
  outputs: string[];
  full: boolean;
  warmup: boolean;
  model?: string;
  tap: CodexWsTap | null;
}

/** Normalize `ws`/`wss` forwarded protocol tokens to `http`/`https` for origin derivation. */
function normalizeForwardedProto(value: string): string {
  return value.split(",").map((part) => {
    const t = part.trim().toLowerCase();
    if (t === "wss") return "https";
    if (t === "ws") return "http";
    return part.trim();
  }).join(", ");
}

/** Send `data` to `to`, and stop reading `from` while `to` holds too many unsent bytes. */
export function relay(
  from: WebSocket, to: WebSocket, data: Buffer, binary: boolean, canResume?: () => boolean,
): void {
  if (to.readyState !== WebSocket.OPEN) return;
  to.send(data, { binary }, () => { if (to.bufferedAmount < LOW_WATER && (!canResume || canResume())) from.resume(); });
  if (to.bufferedAmount > HIGH_WATER) from.pause();
}

function bridge(args: BridgeArgs): void {
  const { clientWs } = args;
  let upstream: Upstream | null = args.eager;
  const upstreamTurns: TurnState[] = [];
  let localTurn: TurnState | null = null;
  // True after a `generate: false` warmup starts a chain without injection, so the first real
  // continuation still gets `<tdai_injections>`.
  let needsInjection = false;
  // Responses that the provider produced on this socket: only these can be continued by the client.
  const knownResponseIds = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  let closing = false;
  // Messages that are queued or running; a turn is over when none is left and the provider has answered all.
  let pendingMessages = 0;

  const endAllTaps = (): void => {
    for (const t of upstreamTurns) t.tap?.end();
    upstreamTurns.length = 0;
  };
  const sendToClient = (text: string): void => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(text, { binary: false });
  };
  const closeAll = (code: number, reason: string): void => {
    closing = true;
    endAllTaps();
    closeWith(clientWs, code, reason);
    if (upstream) closeWith(upstream.ws, code, reason);
  };

  const closeWhenIdle = (): void => {
    if (shuttingDown && !closing && pendingMessages === 0 && upstreamTurns.length === 0 && localTurn === null) {
      closeAll(CLOSE_TRY_AGAIN, "server restarting");
    }
  };
  const self = { closeWhenIdle };
  openBridges.add(self);
  clientWs.once("close", () => openBridges.delete(self));

  // Keepalive: a socket that did not answer the last ping is half open; end both sides of the pair.
  const alive = { client: true, upstream: true };
  clientWs.on("pong", () => { alive.client = true; });
  const watch = (): void => {
    if (!upstream) return;
    const watched = upstream;
    watched.ws.on("pong", () => { if (upstream === watched) alive.upstream = true; });
  };
  const timer = setInterval(() => {
    if (!alive.client || (upstream && !alive.upstream)) {
      clearInterval(timer);
      clientWs.terminate();
      upstream?.ws.terminate();
      return;
    }
    alive.client = false;
    clientWs.ping();
    if (upstream) { alive.upstream = false; upstream.ws.ping(); }
  }, args.keepAliveMs);
  timer.unref();
  clientWs.once("close", () => clearInterval(timer));

  const attachUpstream = (next: Upstream): void => {
    upstream = next;
    alive.upstream = true;
    watch();
    let checkingLimit = false;
    let pendingClose: { code: number; reason: Buffer | string } | null = null;
    const deferred: Array<{ data: RawData; isBinary: boolean }> = [];
    const relayUpstream = (data: Buffer, binary: boolean): void => {
      relay(next.ws, clientWs, data, binary, () => !checkingLimit);
    };
    const drainDeferred = (): void => {
      while (!checkingLimit && deferred.length > 0) {
        if (upstream !== next || closing) { deferred.length = 0; return; }
        const item = deferred.shift()!;
        handleUpstreamMessage(item.data, item.isBinary);
      }
    };
    const handleUpstreamMessage = (data: RawData, isBinary: boolean): void => {
      if (upstream !== next || closing) return;
      if (isBinary) { relayUpstream(data as Buffer, true); return; }
      const buf = data as Buffer;
      const text = buf.toString("utf8");
      const peek = peekRequest(text);
      // A limit error in the message stream stands for the HTTP 429: report it to the pool.
      // Only swallow and close with 1013 when Core confirms full quota (so reconnect picks another
      // account); otherwise relay the error to the client so it does not loop on the same account.
      if (peek?.type === "error" && isLimitError(peek.parsed)) {
        const failedTurn = upstreamTurns.shift() ?? null;
        checkingLimit = true;
        next.ws.pause();
        void next.owner.reportLimit(text, new Headers(), failedTurn?.model).then((confirmed) => {
          checkingLimit = false;
          if (upstream !== next || closing) {
            failedTurn?.tap?.end();
            deferred.length = 0;
            pendingClose = null;
            return;
          }
          if (confirmed) {
            failedTurn?.tap?.end();
            deferred.length = 0;
            pendingClose = null;
            closeAll(CLOSE_TRY_AGAIN, "usage limit reached");
            return;
          }
          relayUpstream(buf, false);
          observe(failedTurn, peek, text, true);
          failedTurn?.tap?.write(text);
          failedTurn?.tap?.end();
          drainDeferred();
          closeWhenIdle();
          if (!checkingLimit && pendingClose) {
            const closeInfo = pendingClose;
            pendingClose = null;
            endAllTaps();
            if (!closing) closeWith(clientWs, closeInfo.code, closeInfo.reason);
            return;
          }
          if (!checkingLimit && clientWs.bufferedAmount <= HIGH_WATER) next.ws.resume();
        });
        return;
      }
      const response = peek?.parsed.response as { id?: unknown } | undefined;
      if (typeof response?.id === "string") {
        knownResponseIds.add(response.id);
        if (knownResponseIds.size > KNOWN_RESPONSE_IDS) knownResponseIds.delete(knownResponseIds.values().next().value as string);
      }
      relayUpstream(buf, false);
      const head = upstreamTurns[0] ?? null;
      observe(head, peek, text, true);
      head?.tap?.write(text);
      if (peek && TERMINAL_EVENTS.has(peek.type)) {
        const done = upstreamTurns.shift();
        done?.tap?.end();
        closeWhenIdle();
      }
    };
    next.ws.on("message", (data: RawData, isBinary: boolean) => {
      if (upstream !== next || closing) return;
      if (checkingLimit) {
        deferred.push({ data, isBinary });
        return;
      }
      handleUpstreamMessage(data, isBinary);
    });
    next.ws.on("close", (code, reason) => {
      if (upstream !== next) return;
      if (checkingLimit) {
        if (!pendingClose) pendingClose = { code, reason };
        return;
      }
      endAllTaps();
      if (!closing) closeWith(clientWs, code, reason);
    });
    next.ws.on("error", () => {
      if (upstream !== next) return;
      if (checkingLimit) {
        if (!pendingClose) pendingClose = { code: 1011, reason: "upstream error" };
        return;
      }
      endAllTaps();
      if (!closing) closeWith(clientWs, 1011, "upstream error");
    });
  };
  if (args.eager) attachUpstream(args.eager);

  /** Send what the runner answered on its own as frames; nothing of it reaches the provider. */
  const deliverLocal = async (res: Response): Promise<void> => {
    try {
      if (res.headers.get(CODEX_WS_FORWARDED_HEADER)) return;
      if ((res.headers.get("content-type") ?? "").includes("text/event-stream") && res.body) {
        for await (const data of sseData(res.body)) {
          sendToClient(data);
          observe(localTurn, peekRequest(data), data);
        }
        return;
      }
      const bodyText = await res.text();
      if (res.status < 400) {
        try {
          const parsed = JSON.parse(bodyText) as { object?: unknown; output?: unknown };
          if (parsed && typeof parsed === "object" && parsed.object === "response") {
            const emit = (payload: Record<string, unknown>): void => {
              const raw = JSON.stringify(payload);
              sendToClient(raw);
              observe(localTurn, peekRequest(raw), raw);
            };
            emit({ type: "response.created", response: parsed });
            if (Array.isArray(parsed.output)) {
              for (const item of parsed.output) emit({ type: "response.output_item.done", item });
            }
            emit({ type: "response.completed", response: parsed });
            return;
          }
        } catch { /* fall through to errorEventFromBody */ }
      }
      sendToClient(errorEventFromBody(res.status >= 400 ? res.status : 500, bodyText));
    } finally {
      localTurn = null;
    }
  };

  const forward = async (peek: Peek, turn: TurnState, f: CodexWsForward): Promise<void> => {
    if (!f.poolRequest) {
      sendToClient(errorEvent(400, "The upstream of this session does not accept WebSocket", "websocket_not_supported"));
      closeAll(CLOSE_TRY_AGAIN, "websocket not supported");
      return;
    }
    // Check whether the open provider socket still belongs to the session's current pool and bound account.
    if (upstream && upstream.ws.readyState === WebSocket.OPEN) {
      const groupChanged = upstream.groupId !== f.poolRequest.groupId || upstream.upstreamBase !== f.poolRequest.upstreamBase;
      const boundAccount = groupChanged ? null : await f.poolRequest.boundAccountId();
      const accountChanged = Boolean(boundAccount && upstream.owner.accountId && boundAccount !== upstream.owner.accountId);
      if (groupChanged || accountChanged) {
        const old = upstream;
        upstream = null;
        endAllTaps();
        knownResponseIds.clear();
        closeWith(old.ws, 1000, "pool switch");
        if (peek.continues) {
          sendToClient(errorEvent(400, "Previous response was not found. Retrying the full request.", "previous_response_not_found", "invalid_request_error"));
          return;
        }
      }
    }
    // A continuation needs a response of the provider on this socket. After a local answer or a reconnect
    // there is none. Codex treats this error as retryable and sends the whole request again: the retry
    // has no previous response, because Codex takes it when it builds the request (core/src/client.rs
    // `get_last_response`; codex-api `responses_websocket.rs` maps `previous_response_not_found` to Retryable).
    if (peek.continues && !knownResponseIds.has(peek.previousId)) {
      sendToClient(errorEvent(400, "Previous response was not found. Retrying the full request.", "previous_response_not_found", "invalid_request_error"));
      return;
    }
    if (!upstream || upstream.ws.readyState !== WebSocket.OPEN) {
      let opened: Awaited<ReturnType<typeof openThroughPool>>;
      try {
        opened = await openThroughPool(f.poolRequest, joinUrl(f.poolRequest.upstreamBase, args.path), args.client, args.deflate);
      } catch (err) {
        console.warn(`${TAG} upstream handshake failed: ${err instanceof Error ? err.name : "error"}`);
        sendToClient(errorEvent(502, "Upstream request failed"));
        return;
      }
      // The client may have left while the pool was choosing an account and the handshake ran.
      if (closing || clientWs.readyState !== WebSocket.OPEN) {
        if ("upstream" in opened) opened.upstream.ws.terminate();
        return;
      }
      if ("refusal" in opened) {
        sendToClient(errorEventFromBody(opened.refusal.status, await opened.refusal.text()));
        return;
      }
      attachUpstream(opened.upstream);
    }
    turn.tap = turn.warmup ? null : f.openTap(upstream!.owner.accountId ?? undefined);
    upstreamTurns.push(turn);
    localTurn = null;
    upstream!.ws.send(f.bodyText, { binary: false });
  };

  // The conversation as the client holds it (see codex-ws-view.ts); the memory of all sockets is bounded.
  const view = args.views.create();

  /** Follow the events of a reply (the proxy's own or the provider's) to learn the items it added. */
  const observe = (target: TurnState | null, peek: Peek | null, raw: string, fromUpstream = false): void => {
    if (!target || !peek) return;
    if (peek.type === "response.output_item.done") {
      const item = memberText(raw, "item");
      if (item !== null) target.outputs.push(item);
    } else if (peek.type === "response.completed") {
      const response = peek.parsed.response as { id?: unknown } | undefined;
      let outputs = target.outputs;
      if (outputs.length === 0) {
        // A reply that sent its items only in the final event.
        const responseText = memberText(raw, "response");
        const output = responseText === null ? null : memberText(responseText, "output");
        outputs = (output === null ? null : arrayItemTexts(output)) ?? [];
      }
      const id = typeof response?.id === "string" ? response.id : null;
      if (target.full) view.replace([...target.frameItems, ...outputs], id);
      else { view.add([...target.frameItems, ...outputs]); view.lastResponseId = id; }
      if (fromUpstream) {
        if (target.full) needsInjection = target.warmup;
        else if (!target.warmup) needsInjection = false;
      }
    }
  };

  const handleText = async (text: string): Promise<void> => {
    const peek = peekRequest(text);
    if (!peek || peek.type !== "response.create") {
      if (upstream) relay(clientWs, upstream.ws, Buffer.from(text, "utf8"), false);
      return;
    }
    const frameItems = inputItemTexts(text) ?? [];
    let whole: unknown[] | undefined;
    if (peek.continues) {
      // The stages must not decide on a part of the conversation. Without the whole of it (never seen,
      // dropped, over the cap, or another response than the last one), Codex sends the full request.
      const held = view.read();
      if (held === null || view.lastResponseId !== peek.previousId) {
        sendToClient(errorEvent(400, "Previous response was not found. Retrying the full request.", "previous_response_not_found", "invalid_request_error"));
        return;
      }
      whole = JSON.parse(`[${[...held, ...frameItems].join(",")}]`) as unknown[];
    }
    const isWarmup = peek.parsed.generate === false;
    const turn: TurnState = {
      frameItems,
      outputs: [],
      full: !peek.continues,
      warmup: isWarmup,
      model: typeof peek.parsed.model === "string" ? peek.parsed.model : undefined,
      tap: null,
    };
    localTurn = turn;
    const wsTurn: CodexWsTurn = {
      continues: peek.continues,
      warmup: isWarmup,
      needsInjection: peek.continues && needsInjection && !isWarmup,
      view: whole,
      forward: (f) => forward(peek, turn, f),
    };
    const headers = new Headers();
    for (const [name, value] of args.client.headers) {
      const key = name.toLowerCase();
      if (WS_OWN_HEADERS.has(key) || key === "content-length") continue;
      headers.append(name, key === "x-forwarded-proto" ? normalizeForwardedProto(value) : value);
    }
    headers.set("content-type", "application/json");
    const res = await args.app.request(
      new Request(`${args.origin}${args.path}`, { method: "POST", headers, body: text, signal: args.abort.signal }),
      undefined,
      { turn: wsTurn },
    );
    await deliverLocal(res);
  };

  clientWs.on("message", (data: RawData, isBinary: boolean) => {
    pendingMessages++;
    // Messages are handled one after the other: a turn may wait on a lookup or on the provider handshake.
    queue = queue.then(async () => {
      if (closing) return;
      if (isBinary) { if (upstream) relay(clientWs, upstream.ws, data as Buffer, true); return; }
      const text = (data as Buffer).toString("utf8");
      if (shuttingDown && peekRequest(text)?.type === "response.create") {
        // Not forwarded, and no reply: an error event for it could be shown to the user, while a close
        // before any event of the request is what Codex retries on a new connection (the 1013 close of a
        // usage limit does the same). A turn in progress is left alone; the socket closes when it ends.
        return;
      }
      await handleText(text);
    }).catch((err: unknown) => {
      console.error(`${TAG} client message failed: ${err instanceof Error ? err.message : "unknown"}`);
      sendToClient(errorEvent(500, "proxy error"));
    }).finally(() => {
      pendingMessages--;
      closeWhenIdle();
    });
  });
  clientWs.on("close", (code, reason) => {
    closing = true;
    view.close();
    endAllTaps();
    args.abort.abort();
    if (upstream) closeWith(upstream.ws, code, reason);
  });
  clientWs.on("error", () => upstream?.ws.terminate());
}

/**
 * An error message that stands for the usage limit of the account, the code that the pool answers
 * itself when it is out of accounts. A transient rate limit (also a 429 on HTTP) is not this: it goes
 * to the client unchanged, and the socket stays open.
 */
function isLimitError(event: Record<string, unknown>): boolean {
  const error = event.error as { type?: unknown; code?: unknown } | undefined;
  return error?.type === "usage_limit_reached" || error?.code === "usage_limit_reached";
}
