/**
 * The S3 client against a real S3 server on this machine, so that its signature and its reads of the answers are proved.
 * Skipped unless TEST_S3_ENDPOINT, TEST_S3_ACCESS_KEY and TEST_S3_SECRET_KEY are set. It makes a bucket of its own.
 *
 *   docker run --rm -p 127.0.0.1:39000:9000 -e MINIO_ROOT_USER=$TEST_S3_ACCESS_KEY -e MINIO_ROOT_PASSWORD=$TEST_S3_SECRET_KEY \
 *     cgr.dev/chainguard/minio:latest server /tmp/data
 *   TEST_S3_ENDPOINT=http://127.0.0.1:39000 npx vitest run src/device-capture/s3-real.test.ts
 */

import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { s3Call, s3Store, type S3Config } from "./s3-client.js";

const config: S3Config = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? "",
  region: "us-east-1",
  bucket: `archive-test-${randomBytes(4).toString("hex")}`,
  accessKey: process.env.TEST_S3_ACCESS_KEY ?? "",
  secretKey: process.env.TEST_S3_SECRET_KEY ?? "",
};

describe.skipIf(!config.endpoint)("the S3 client against a real server", () => {
  const store = s3Store(config);
  beforeAll(async () => {
    expect((await s3Call(config, "PUT", "")).status).toBe(200);
  });

  it("writes, reads, lists and deletes an object", async () => {
    const body = randomBytes(3 * 1024 * 1024);
    await store.put("area/one thing's (1)", body);
    expect((await store.get("area/one thing's (1)"))!.equals(body)).toBe(true);
    expect(await store.list("area/")).toEqual(["area/one thing's (1)"]);
    expect(await store.list("other/")).toEqual([]);
    await store.delete("area/one thing's (1)");
    await store.delete("area/one thing's (1)");
    expect(await store.get("area/one thing's (1)")).toBeNull();
  });

  it("never says that there is no such object for a wrong key or a missing bucket", async () => {
    await expect(s3Store({ ...config, secretKey: "wrong" }).get("k")).rejects.toThrow(/HTTP 403 SignatureDoesNotMatch/);
    await expect(s3Store({ ...config, bucket: "not-there-at-all" }).get("k")).rejects.toThrow(/HTTP 404 NoSuchBucket/);
    await expect(s3Store({ ...config, bucket: "not-there-at-all" }).delete("k")).rejects.toThrow(/NoSuchBucket/);
  });

  it("lists more names than one answer holds", async () => {
    const names = Array.from({ length: 1005 }, (_, i) => `many/${String(i).padStart(4, "0")}`);
    for (let at = 0; at < names.length; at += 50) await Promise.all(names.slice(at, at + 50).map((n) => store.put(n, Buffer.from("x"))));
    expect((await store.list("many/")).sort()).toEqual(names);
  });
});
