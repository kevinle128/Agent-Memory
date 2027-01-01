/**
 * The four S3 calls that the archive of sessions needs, with AWS Signature V4 and the bucket in the path. The hash of the
 * body is signed, so the store refuses a body that changed on the way. An error says the method, the status and the code of
 * the store, never the address, the name of an object or a key.
 */

import { createHmac, hash } from "node:crypto";

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

export interface ObjectStore {
  put(key: string, body: Buffer): Promise<void>;
  /** Null only when the store says that it has no such object. */
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

const TIMEOUT_MS = 120_000;

// encodeURIComponent leaves these five as they are, and the signature needs them encoded.
const encode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();

/** One signed request. `key` is the name of an object, or empty for the bucket. */
export async function s3Call(
  { endpoint, region, bucket, accessKey, secretKey }: S3Config,
  method: "GET" | "PUT" | "DELETE",
  key: string,
  { query = {}, body }: { query?: Record<string, string>; body?: Buffer } = {},
): Promise<{ status: number; code: string; body: Buffer }> {
  const url = new URL(`${endpoint.replace(/\/+$/, "")}/${[bucket, ...(key ? key.split("/") : [])].map(encode).join("/")}`);
  const search = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(query[k]!)}`).join("&");
  url.search = search;
  const time = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
  const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`;
  const headers = { host: url.host, "x-amz-content-sha256": hash("sha256", body ?? "", "hex"), "x-amz-date": time };
  const names = Object.keys(headers).join(";");
  const canonical = [method, url.pathname, search, ...Object.entries(headers).map(([k, v]) => `${k}:${v}`), "", names, headers["x-amz-content-sha256"]].join("\n");
  const signingKey = scope.split("/").reduce<string | Buffer>(hmac, `AWS4${secretKey}`);
  const signature = hmac(signingKey, ["AWS4-HMAC-SHA256", time, scope, hash("sha256", canonical, "hex")].join("\n")).toString("hex");
  const { host: _host, ...sent } = headers;
  try {
    const res = await fetch(url, {
      method,
      // A Node buffer is bytes for fetch; only its type says that its memory could be shared.
      body: body as Uint8Array<ArrayBuffer> | undefined,
      // A redirect would send the signed request to an address that nobody configured.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names}, Signature=${signature}` },
    });
    const answer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, code: res.ok ? "" : (/<Code>(\w+)</.exec(answer.toString("utf8"))?.[1] ?? ""), body: answer };
  } catch {
    // The cause of a failed request names the address.
    throw new Error(`S3 ${method}: no answer`);
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const text = (xml: string): string =>
  xml.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) => (e[0] === "#" ? String.fromCodePoint(Number(`0${e.slice(1)}`)) : ENTITIES[e]!));

export function s3Store(config: S3Config): ObjectStore {
  const call = async (method: "GET" | "PUT" | "DELETE", key: string, options: Parameters<typeof s3Call>[3], alsoOk?: (status: number, code: string) => boolean) => {
    const r = await s3Call(config, method, key, options);
    if (r.status >= 200 && r.status < 300) return { found: true, body: r.body };
    if (alsoOk?.(r.status, r.code)) return { found: false, body: r.body };
    throw new Error(`S3 ${method}: HTTP ${r.status}${r.code ? ` ${r.code}` : ""}`);
  };
  // A missing bucket is 404 too: only this code says that the object is not there.
  const noSuchKey = (status: number, code: string) => status === 404 && code === "NoSuchKey";
  return {
    put: async (key, body) => void (await call("PUT", key, { body })),
    get: async (key) => {
      const r = await call("GET", key, {}, noSuchKey);
      return r.found ? r.body : null;
    },
    delete: async (key) => void (await call("DELETE", key, {}, noSuchKey)),
    list: async (prefix) => {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const query: Record<string, string> = { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) };
        const xml = (await call("GET", "", { query })).body.toString("utf8");
        for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(text(m[1]!));
        const next = /<NextContinuationToken>([^<]*)</.exec(xml)?.[1];
        token = next === undefined ? undefined : text(next);
        if (!token && /<IsTruncated>true</.test(xml)) throw new Error("S3 GET: a list without its next page");
      } while (token);
      return keys;
    },
  };
}
