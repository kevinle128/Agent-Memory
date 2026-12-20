import { describe, expect, it } from "vitest";
import { MemoryCaptureBuffer, PIECE_TTL_MS, RedisCaptureBuffer, pieceKey, type CaptureBuffer } from "./capture-buffer.js";
import { FakeRedis } from "./test-support.js";

/** Every byte value, so a text round trip (a string get) would corrupt it. */
const BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

describe.each([
  ["memory", () => ({ buffer: new MemoryCaptureBuffer() as CaptureBuffer })],
  ["redis", () => ({ buffer: new RedisCaptureBuffer(new FakeRedis(), { warn: () => undefined }) as CaptureBuffer })],
])("the %s capture buffer", (_name, make) => {
  it("gives back the bytes it was given, and nothing after a delete", async () => {
    const { buffer } = make();
    expect(await buffer.put("k", BYTES)).toBe(true);
    expect(await buffer.get("k")).toEqual(BYTES);
    await buffer.del("k");
    expect(await buffer.get("k")).toBeNull();
    expect(await buffer.get("never")).toBeNull();
  });
});

describe("the redis capture buffer", () => {
  it("keeps each piece for 72 hours under the capture prefix", async () => {
    const fake = new FakeRedis();
    await new RedisCaptureBuffer(fake, { warn: () => undefined }).put(pieceKey("dev", "s1", "b1"), BYTES);
    expect([...fake.ttl]).toEqual([["am:cap:dev:s1:p:b1", 72 * 3_600_000]]);
    expect(PIECE_TTL_MS).toBe(72 * 3_600_000);
  });

  it("reports a failed write and a failed read instead of throwing", async () => {
    const fake = new FakeRedis();
    const warnings: string[] = [];
    const buffer = new RedisCaptureBuffer(fake, { warn: (m) => warnings.push(m) });
    await buffer.put("k", BYTES);
    fake.down = true;
    expect(await buffer.put("k2", BYTES)).toBe(false);
    expect(await buffer.get("k")).toBeNull();
    expect(warnings).toHaveLength(2);
  });
});
