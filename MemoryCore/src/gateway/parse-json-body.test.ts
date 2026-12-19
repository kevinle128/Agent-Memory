import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { PayloadTooLargeError, parseJsonBody } from "./server.js";
import { resolveCaptureBodyLimits } from "../utils/env-config.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** A real HTTP server whose handler runs parseJsonBody with the given limits and answers with what it read. */
async function serve(limits: { wire: number; decoded?: number }) {
  const stats = { wireBytes: 0, decodedBytes: 0 };
  const server = http.createServer((req, res) => {
    parseJsonBody<{ raw: string }>(req, limits.wire, limits.decoded, stats).then(
      (body) => res.writeHead(200).end(JSON.stringify({ length: body.raw.length })),
      (e: Error) => res.writeHead(e instanceof PayloadTooLargeError ? 413 : 400).end(),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const port = (server.address() as AddressInfo).port;
  const post = (body: Buffer, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", agent: false, headers: { "content-length": body.length, ...headers } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  return { post, stats };
}

const MiB = 1024 * 1024;
const json = (raw: string) => Buffer.from(JSON.stringify({ raw }));

describe("the capture body limits", () => {
  it("a gzip capture body with a 64 MiB text row is accepted", async () => {
    const lim = resolveCaptureBodyLimits();
    const { post, stats } = await serve(lim);
    const r = await post(gzipSync(json(Buffer.alloc(64 * MiB, "a").toString("base64"))), { "content-encoding": "gzip" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text).length).toBe(Math.ceil((64 * MiB) / 3) * 4);
    expect(stats.decodedBytes).toBeGreaterThan(stats.wireBytes);
  }, 120_000);

  it("a gzip capture body with a 64 MiB random row is accepted", async () => {
    const { post } = await serve(resolveCaptureBodyLimits());
    const r = await post(gzipSync(json(randomBytes(64 * MiB).toString("base64"))), { "content-encoding": "gzip" });
    expect(r.status).toBe(200);
  }, 120_000);

  it("a capture body above the wire limit gets 413 without being read", async () => {
    const { post, stats } = await serve({ wire: 1000 });
    const r = await post(Buffer.alloc(5000, 1), { "content-encoding": "gzip" }).catch(() => ({ status: 413, text: "" }));
    expect(r.status).toBe(413);
    expect(stats.decodedBytes).toBe(0);
  });

  it("a gzip capture body that inflates above the decoded limit gets 413", async () => {
    const { post } = await serve({ wire: 100_000, decoded: 10_000 });
    const body = gzipSync(json("a".repeat(50_000)));
    expect(body.length).toBeLessThan(100_000);
    expect((await post(body, { "content-encoding": "gzip" })).status).toBe(413);
  });

  it("a plain capture body between the decoded and the wire limit gets 413", async () => {
    const { post } = await serve({ wire: 100_000, decoded: 10_000 });
    const body = json("a".repeat(50_000));
    expect((await post(body)).status).toBe(413);
    expect((await post(gzipSync(body), { "content-encoding": "gzip" })).status).toBe(413);
  });

  it("a non-capture route keeps its single limit", async () => {
    const { post } = await serve({ wire: 10_000 });
    // Without a decoded limit the wire limit also holds after inflation.
    expect((await post(gzipSync(json("a".repeat(20_000))), { "content-encoding": "gzip" })).status).toBe(413);
    expect((await post(json("a".repeat(100)))).status).toBe(200);
  });
});

describe("a client that closes in the middle of a body", () => {
  /** Posts `head` of a body that declares `total` bytes, then destroys the socket; resolves with how the parser settled and how long it took. */
  async function abortAfter(head: Buffer, total: number, headers: Record<string, string>) {
    let settled!: (v: string) => void;
    const outcome = new Promise<string>((r) => (settled = r));
    const server = http.createServer((req) => {
      parseJsonBody(req).then(() => settled("resolved"), (e: Error) => settled(e.message));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }));
    const started = performance.now();
    const req = http.request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", agent: false, headers: { "content-length": total, ...headers } });
    req.on("error", () => undefined);
    req.write(head, () => setTimeout(() => req.destroy(), 50));
    const message = await Promise.race([outcome, new Promise<string>((r) => setTimeout(() => r("still pending"), 3000))]);
    return { message, ms: performance.now() - started };
  }

  it("a gzip body cut halfway is rejected at once", async () => {
    const body = gzipSync(json(randomBytes(200_000).toString("base64")));
    const r = await abortAfter(body.subarray(0, body.length / 2), body.length, { "content-encoding": "gzip" });
    expect(r.message).toBe("Invalid JSON body");
    expect(r.ms).toBeLessThan(1000);
  });

  it("a plain body cut halfway is rejected at once", async () => {
    const body = json("a".repeat(10_000));
    const r = await abortAfter(body.subarray(0, body.length / 2), body.length, {});
    expect(r.message).toBe("Invalid JSON body");
    expect(r.ms).toBeLessThan(1000);
  });

  it("a complete gzip body that arrives in slow chunks is still read", async () => {
    let status = 0;
    const server = http.createServer((req, res) => {
      parseJsonBody<{ raw: string }>(req).then(
        (b) => { status = 200; res.writeHead(200).end(String(b.raw.length)); },
        () => { status = 400; res.writeHead(400).end(); },
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }));
    const body = gzipSync(json(randomBytes(30_000).toString("base64")));
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", agent: false, headers: { "content-encoding": "gzip", "content-length": body.length } }, (res) => (res.resume(), res.on("end", resolve)));
      req.on("error", reject);
      let at = 0;
      const next = () => {
        if (at >= body.length) return void req.end();
        req.write(body.subarray(at, at + 8000));
        at += 8000;
        setTimeout(next, 30);
      };
      next();
    });
    expect(status).toBe(200);
  });
});
