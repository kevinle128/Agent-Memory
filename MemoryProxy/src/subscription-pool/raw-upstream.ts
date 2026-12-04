/**
 * Upstream call that keeps the request exactly as the client wrote it.
 *
 * `fetch` cannot do this: it sorts headers, lower-cases names, and adds its own
 * (`connection`, `accept`, `accept-language`, `sec-fetch-mode`, `accept-encoding`).
 * Here the header list goes out in the client's order and case, and nothing is
 * added besides what the caller put in the list.
 */

import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { pipeline, Readable } from "node:stream";
import { shouldSkipRequestHeader } from "../common/constants.js";
import type { PoolAuth } from "./pool-request.js";

export type RawHeaders = Array<[string, string]>;

export interface RawUpstreamInit {
  method: string;
  headers: RawHeaders;
  body: Buffer | null;
  signal?: AbortSignal;
}

export type UpstreamTransport = (url: string, init: RawUpstreamInit) => Promise<Response>;

/** Headers of the client that never go upstream. */
export function isClientOnlyHeader(name: string): boolean {
  return shouldSkipRequestHeader(name) || name.toLowerCase() === "x-api-key";
}

/**
 * Headers of an upstream request: the client's list in its own order, without
 * hop-by-hop and proxy-internal headers, with `host` and `content-length` set for
 * the upstream call and the credentials of `auth` in the place of the client's.
 */
export function buildPassThroughHeaders(
  client: RawHeaders,
  upstreamHost: string,
  contentLength: number | null,
  auth: PoolAuth,
): RawHeaders {
  const out: RawHeaders = [];
  const clientLogin = auth.kind === "client";
  let sawAuthorization = false;
  let sawAccount = false;
  let afterAuthorization = -1;
  for (const [name, value] of client) {
    const lower = name.toLowerCase();
    if (lower === "host") {
      out.push([name, upstreamHost]);
    } else if (lower === "content-length") {
      if (contentLength !== null) out.push([name, String(contentLength)]);
    } else if (lower === "authorization") {
      sawAuthorization = true;
      out.push([name, clientLogin ? value : `Bearer ${(auth as { accessToken: string }).accessToken}`]);
      afterAuthorization = out.length;
    } else if (lower === "chatgpt-account-id") {
      sawAccount = true;
      out.push([name, clientLogin ? value : (auth as { providerAccountId: string }).providerAccountId]);
    } else if (!isClientOnlyHeader(name)) {
      out.push([name, value]);
    }
  }
  if (!clientLogin) {
    // A client that sent no credential of its own still gets the account's, with the account id after it.
    const account = auth as { accessToken: string; providerAccountId: string };
    if (!sawAuthorization) {
      out.push(["authorization", `Bearer ${account.accessToken}`]);
      afterAuthorization = out.length;
    }
    if (!sawAccount) out.splice(afterAuthorization, 0, ["chatgpt-account-id", account.providerAccountId]);
  }
  return out;
}

const NO_BODY_STATUS = new Set([101, 204, 205, 304]);

function decoderFor(encoding: string): NodeJS.ReadWriteStream | null {
  switch (encoding.trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    case "zstd":
      return typeof zlib.createZstdDecompress === "function" ? zlib.createZstdDecompress() : null;
    default:
      return null;
  }
}

/**
 * Decoders for a `content-encoding` list ("gzip, br" was applied left to right, so it is undone
 * right to left). Null when any coding is unknown: the body is then passed on as it came, with its
 * header, so the header never claims less than the bytes carry.
 */
function decodersFor(header: string): NodeJS.ReadWriteStream[] | null {
  const codings = header.split(",").map((c) => c.trim()).filter((c) => c && c.toLowerCase() !== "identity");
  const decoders: NodeJS.ReadWriteStream[] = [];
  for (const coding of codings.reverse()) {
    const decoder = decoderFor(coding);
    if (!decoder) {
      decoders.forEach((d) => (d as unknown as Readable).destroy());
      return null;
    }
    decoders.push(decoder);
  }
  return decoders;
}

const MAX_DECODED_ERROR_BYTES = 4 * 1024 * 1024;

/** Undo a `content-encoding` list on a whole body. Null when a coding is unknown or the bytes do not decode. */
export function decodeContentEncoding(body: Buffer, header: string): Buffer | null {
  const codings = header.split(",").map((c) => c.trim().toLowerCase()).filter((c) => c && c !== "identity").reverse();
  let out = body;
  const opts = { maxOutputLength: MAX_DECODED_ERROR_BYTES };
  try {
    for (const coding of codings) {
      if (coding === "gzip" || coding === "x-gzip") out = zlib.gunzipSync(out, opts);
      else if (coding === "deflate") out = zlib.inflateSync(out, opts);
      else if (coding === "br") out = zlib.brotliDecompressSync(out, opts);
      else if (coding === "zstd" && typeof zlib.zstdDecompressSync === "function") out = zlib.zstdDecompressSync(out, opts);
      else return null;
    }
  } catch {
    return null;
  }
  return out;
}

/** Send the request over node:http(s). The response body is decoded, like `fetch` does. */
const nodeTransport: UpstreamTransport = (url, init) => new Promise<Response>((resolve, reject) => {
  const target = new URL(url);
  const client = target.protocol === "https:" ? https : http;
  if (init.signal?.aborted) {
    reject(init.signal.reason ?? new DOMException("aborted", "AbortError"));
    return;
  }
  const req = client.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    path: `${target.pathname}${target.search}`,
    method: init.method,
    // Node would store its own Host first and a later setHeader would only update that slot.
    setHost: false,
  });
  // setHeader keeps the case of each name and the order of the calls.
  const grouped = new Map<string, { name: string; values: string[] }>();
  for (const [name, value] of init.headers) {
    const entry = grouped.get(name.toLowerCase());
    if (entry) entry.values.push(value);
    else grouped.set(name.toLowerCase(), { name, values: [value] });
  }
  // Without a Host in the list, the upstream host goes first, as Node writes it by default.
  if (!grouped.has("host")) req.setHeader("Host", target.host);
  for (const { name, values } of grouped.values()) req.setHeader(name, values.length === 1 ? values[0]! : values);
  // The client's list decides whether a `connection` header exists; Node must not add one.
  if (!grouped.has("connection")) req.removeHeader("connection");

  const onAbort = (): void => {
    req.destroy();
    reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
  };
  init.signal?.addEventListener("abort", onAbort, { once: true });
  req.once("error", (err) => {
    init.signal?.removeEventListener("abort", onAbort);
    reject(init.signal?.aborted ? (init.signal.reason ?? err) : err);
  });
  req.once("response", (res) => {
    const headers = new Headers();
    for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
    const status = res.statusCode ?? 502;
    const noBody = NO_BODY_STATUS.has(status);
    let stream: Readable = res;
    if (noBody) {
      res.resume();
    } else {
      const decoders = decodersFor(headers.get("content-encoding") ?? "");
      if (decoders && decoders.length > 0) {
        stream = pipeline([res, ...decoders], () => {}) as unknown as Readable;
        headers.delete("content-encoding");
        headers.delete("content-length");
      }
    }
    // The signal now ends the body stream, not the (already answered) request.
    init.signal?.removeEventListener("abort", onAbort);
    const onBodyAbort = (): void => {
      res.destroy(init.signal?.reason instanceof Error ? init.signal.reason : new DOMException("aborted", "AbortError"));
    };
    init.signal?.addEventListener("abort", onBodyAbort, { once: true });
    res.once("close", () => init.signal?.removeEventListener("abort", onBodyAbort));
    resolve(new Response(
      noBody ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>),
      { status, statusText: res.statusMessage ?? "", headers },
    ));
  });
  req.end(init.body ?? undefined);
});

let transport: UpstreamTransport = nodeTransport;

export function sendRawUpstream(url: string, init: RawUpstreamInit): Promise<Response> {
  return transport(url, init);
}

/** Test seam: replace the transport (null restores node:http(s)). */
export function __setUpstreamTransportForTests(next: UpstreamTransport | null): void {
  transport = next ?? nodeTransport;
}
