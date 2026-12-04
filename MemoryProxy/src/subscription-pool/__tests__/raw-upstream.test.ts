import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { buildPassThroughHeaders, decodeContentEncoding, sendRawUpstream, type RawHeaders } from "../raw-upstream.js";

const account = { kind: "account" as const, accountId: "a", accessToken: "tok", providerAccountId: "acct" };
const client: RawHeaders = [
  ["Host", "proxy"], ["Authorization", "Bearer user-key"], ["X-Case", "v"], ["Content-Length", "5"],
  ["Connection", "keep-alive"], ["tailscale-user-login", "x"], ["x-api-key", "k"],
];

describe("buildPassThroughHeaders", () => {
  it("replaces the credentials in place and puts the account id after them", () => {
    expect(buildPassThroughHeaders(client, "up:1", 9, account)).toEqual([
      ["Host", "up:1"], ["Authorization", "Bearer tok"], ["chatgpt-account-id", "acct"], ["X-Case", "v"], ["Content-Length", "9"],
    ]);
  });

  it("replaces an account id the client sent where it was", () => {
    const out = buildPassThroughHeaders([["authorization", "Bearer u"], ["ChatGPT-Account-Id", "own"], ["a", "b"]], "h", null, account);
    expect(out).toEqual([["authorization", "Bearer tok"], ["ChatGPT-Account-Id", "acct"], ["a", "b"]]);
  });

  it("adds the credentials when the client sent none", () => {
    expect(buildPassThroughHeaders([["a", "b"]], "h", null, account)).toEqual([
      ["a", "b"], ["authorization", "Bearer tok"], ["chatgpt-account-id", "acct"],
    ]);
  });

  it("drops front-door headers by prefix, whatever their case", () => {
    const out = buildPassThroughHeaders(
      [["Tailscale-User-Profile-Pic", "x"], ["Tailscale-App-Capabilities", "y"], ["X-Forwarded-Prefix", "/a"], ["Proxy-Connection", "keep-alive"], ["Trailer", "x"], ["Keep", "1"]],
      "h", null, { kind: "client" },
    );
    expect(out).toEqual([["Keep", "1"]]);
  });

  it("keeps the client's own login when no pool account is left", () => {
    const out = buildPassThroughHeaders([["Authorization", "Bearer own"], ["chatgpt-account-id", "mine"]], "h", null, { kind: "client" });
    expect(out).toEqual([["Authorization", "Bearer own"], ["chatgpt-account-id", "mine"]]);
  });
});

describe("sendRawUpstream", () => {
  let server: net.Server | null = null;
  afterEach(() => { server?.close(); server = null; });

  function listen(reply: (head: string) => Buffer): Promise<{ port: number; heads: string[] }> {
    const heads: string[] = [];
    server = net.createServer((socket) => {
      socket.once("data", (chunk) => {
        const head = chunk.toString("latin1");
        heads.push(head);
        socket.end(reply(head));
      });
    });
    return new Promise((resolve) => server!.listen(0, "127.0.0.1", () => resolve({ port: (server!.address() as net.AddressInfo).port, heads })));
  }

  it("keeps Host where the client list has it, and puts the upstream host first when the list has none", async () => {
    const seen: string[][] = [];
    const web = http.createServer((req, res) => { seen.push(req.rawHeaders); res.end("ok"); });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = web.address() as net.AddressInfo;
      const host = `127.0.0.1:${port}`;
      await (await sendRawUpstream(`http://${host}/x`, { method: "GET", headers: [["A", "1"], ["Host", host], ["B", "2"]], body: null })).text();
      await (await sendRawUpstream(`http://${host}/x`, { method: "GET", headers: [["A", "1"], ["B", "2"]], body: null })).text();
      expect(seen[0]).toEqual(["A", "1", "Host", host, "B", "2"]);
      expect(seen[1]![0]!.toLowerCase()).toBe("host");
      expect(seen[1]!.slice(2)).toEqual(["A", "1", "B", "2"]);
    } finally {
      web.closeAllConnections();
      await new Promise<void>((resolve) => web.close(() => resolve()));
    }
  });

  it("writes exactly the given header list: no connection, accept or user-agent header is added", async () => {
    const { port, heads } = await listen(() => Buffer.from("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
    const res = await sendRawUpstream(`http://127.0.0.1:${port}/p?q=1`, {
      method: "POST", headers: [["Host", `127.0.0.1:${port}`], ["X-A", "1"], ["content-length", "3"]], body: Buffer.from("abc"),
    });
    expect(await res.text()).toBe("ok");
    expect(heads[0]!.split("\r\n").slice(0, 4)).toEqual(["POST /p?q=1 HTTP/1.1", `Host: 127.0.0.1:${port}`, "X-A: 1", "content-length: 3"]);
    expect(heads[0]!.toLowerCase()).not.toMatch(/connection:|accept|user-agent/);
  });

  it("decodes a compressed answer like fetch does", async () => {
    const body = zlib.gzipSync("hello");
    const { port } = await listen(() => Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: ${body.length}\r\n\r\n`), body]));
    const res = await sendRawUpstream(`http://127.0.0.1:${port}/`, { method: "POST", headers: [], body: Buffer.from("x") });
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("content-encoding")).toBeNull();
  });

  it("decodes a list of codings in reverse order", async () => {
    const body = zlib.brotliCompressSync(zlib.gzipSync("both"));
    const { port } = await listen(() => Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-encoding: gzip, br\r\ncontent-length: ${body.length}\r\n\r\n`), body]));
    const res = await sendRawUpstream(`http://127.0.0.1:${port}/`, { method: "POST", headers: [], body: Buffer.from("x") });
    expect(await res.text()).toBe("both");
    expect(res.headers.get("content-encoding")).toBeNull();
  });

  it("passes a body with an unknown coding on untouched, with its header", async () => {
    const body = Buffer.from([1, 2, 3, 4]);
    const { port } = await listen(() => Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-encoding: gzip, rot13\r\ncontent-length: ${body.length}\r\n\r\n`), body]));
    const res = await sendRawUpstream(`http://127.0.0.1:${port}/`, { method: "POST", headers: [], body: Buffer.from("x") });
    expect(res.headers.get("content-encoding")).toBe("gzip, rot13");
    expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true);
  });

  it("rejects with the reason of an aborted signal", async () => {
    const { port } = await listen(() => Buffer.alloc(0));
    const controller = new AbortController();
    const pending = sendRawUpstream(`http://127.0.0.1:${port}/`, { method: "POST", headers: [], body: null, signal: controller.signal });
    controller.abort(new DOMException("slow", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("handles bodyless 204 responses with content-encoding without crashing", async () => {
    const { port } = await listen(() => Buffer.from("HTTP/1.1 204 No Content\r\ncontent-encoding: gzip\r\n\r\n"));
    const res = await sendRawUpstream(`http://127.0.0.1:${port}/`, { method: "POST", headers: [], body: null });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
  });

  it("ends a compressed response stream when aborted mid-body", async () => {
    const chunks = zlib.gzipSync("hello world");
    server = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write(`HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: ${chunks.length + 100}\r\n\r\n`);
        socket.write(chunks.subarray(0, 4));
      });
    });
    const port = await new Promise<number>((resolve) => server!.listen(0, "127.0.0.1", () => resolve((server!.address() as net.AddressInfo).port)));
    const controller = new AbortController();
    const res = await sendRawUpstream(`http://127.0.0.1:${port}/`, { method: "POST", headers: [], body: null, signal: controller.signal });
    const reading = res.text();
    controller.abort(new DOMException("stop", "AbortError"));
    await expect(reading).rejects.toBeDefined();
  });
});

describe("decodeContentEncoding", () => {
  it("decodes gzip, br, and chained codings, and rejects unknown or oversized payloads", () => {
    expect(decodeContentEncoding(zlib.gzipSync("ok"), "gzip")?.toString()).toBe("ok");
    expect(decodeContentEncoding(zlib.brotliCompressSync(zlib.gzipSync("chain")), "gzip, br")?.toString()).toBe("chain");
    expect(decodeContentEncoding(Buffer.from("x"), "rot13")).toBeNull();
    const bomb = zlib.gzipSync(Buffer.alloc(5 * 1024 * 1024, 65));
    expect(decodeContentEncoding(bomb, "gzip")).toBeNull();
  });
});
