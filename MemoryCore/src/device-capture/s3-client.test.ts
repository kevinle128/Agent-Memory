/** The S3 client against a server of this process: which answers are "no such object", what a request carries, and what an error says. */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { s3Store } from "./s3-client.js";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}
type Answer = { status: number; body?: string; headers?: Record<string, string> };

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) (s.closeAllConnections(), s.close());
});

async function fake(answer: (seen: Seen) => Answer) {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d));
    req.on("end", () => {
      const seen = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(parts) };
      requests.push(seen);
      const a = answer(seen);
      res.writeHead(a.status, a.headers).end(a.body ?? "");
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { endpoint, requests, store: s3Store({ endpoint, region: "r-1", bucket: "archive", accessKey: "AKIDTEST", secretKey: "a-secret-value" }) };
}

const code = (c: string) => `<?xml version="1.0"?><Error><Code>${c}</Code><Message>m</Message></Error>`;

describe("the S3 client", () => {
  it("signs a PUT with the hash of its body", async () => {
    const { store, requests } = await fake(() => ({ status: 200 }));
    await store.put("area/a b'(1)", Buffer.from("hello"));
    const [r] = requests;
    expect([r!.method, r!.url, r!.body.toString()]).toEqual(["PUT", "/archive/area/a%20b%27%281%29", "hello"]);
    expect(r!.headers["x-amz-content-sha256"]).toBe(createHash("sha256").update("hello").digest("hex"));
    expect(r!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/r-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  it("says that there is no such object only when the store says so", async () => {
    let next: Answer = { status: 404, body: code("NoSuchKey") };
    const { store } = await fake(() => next);
    expect(await store.get("k")).toBeNull();
    await expect(store.delete("k")).resolves.toBeUndefined();
    for (const [status, name] of [[404, "NoSuchBucket"], [404, ""], [403, "AccessDenied"], [500, "InternalError"], [503, "SlowDown"]] as const) {
      next = { status, body: name ? code(name) : "not found" };
      await expect(store.get("k")).rejects.toThrow(`S3 GET: HTTP ${status}${name ? ` ${name}` : ""}`);
      await expect(store.delete("k")).rejects.toThrow("S3 DELETE");
      await expect(store.put("k", Buffer.alloc(1))).rejects.toThrow("S3 PUT");
      await expect(store.list("p/")).rejects.toThrow("S3 GET");
    }
  });

  it("names neither the keys nor the address in an error", async () => {
    const { store, endpoint } = await fake(() => ({ status: 403, body: code("SignatureDoesNotMatch") }));
    const gone = s3Store({ endpoint: "http://127.0.0.1:1", region: "r-1", bucket: "archive", accessKey: "AKIDTEST", secretKey: "a-secret-value" });
    for (const call of [() => store.get("secret-name"), () => gone.get("secret-name"), () => gone.put("secret-name", Buffer.alloc(1))]) {
      const e = (await call().then(() => null, (x: Error) => x))!;
      for (const hidden of ["a-secret-value", "AKIDTEST", "127.0.0.1", endpoint, "secret-name"]) expect(`${e.message} ${e.stack}`).not.toContain(hidden);
    }
  });

  it("follows no redirect", async () => {
    const other = await fake(() => ({ status: 200 }));
    const { store } = await fake(() => ({ status: 307, headers: { location: `${other.endpoint}/archive/k` } }));
    await expect(store.get("k")).rejects.toThrow("S3 GET: HTTP 307");
    expect(other.requests).toEqual([]);
  });

  it("lists every name under a prefix, over more than one page", async () => {
    const page = (keys: string[], next?: string) =>
      `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}<IsTruncated>${!!next}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`;
    const { store, requests } = await fake((r) => ({ status: 200, body: r.url.includes("continuation-token") ? page(["p/c"]) : page(["p/a", "p/b&amp;&lt;&gt;&quot;&apos;"], "to/ken+1=") }));
    expect(await store.list("p/")).toEqual(["p/a", `p/b&<>"'`, "p/c"]);
    expect(requests.map((r) => r.url)).toEqual(["/archive?list-type=2&prefix=p%2F", "/archive?continuation-token=to%2Fken%2B1%3D&list-type=2&prefix=p%2F"]);
  });
});
