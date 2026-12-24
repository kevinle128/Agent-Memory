/** A row of the new capture file is stored without base64 and reads back as the same JSON, byte for byte. */

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { openRow, packSessionRow } from "./row-form.js";
import { packRow, type CaptureRow } from "./store.js";
import { rowFixtures as fixtures } from "./sessions-test-support.js";
import { claudeExchangeRows } from "./test-support.js";

const sha = (row: CaptureRow) => createHash("sha256").update(JSON.stringify(row)).digest("hex");

/** The head of a stored body: 4 bytes of its length, the head, then the decoded bytes. */
function parts(body: Buffer): { head: Record<string, unknown>; data: Buffer } {
  const all = gunzipSync(body);
  const n = all.readUInt32BE(0);
  return { head: JSON.parse(all.subarray(4, 4 + n).toString("utf8")) as Record<string, unknown>, data: all.subarray(4 + n) };
}

describe("the row form of the sessions file", () => {
  it.each(fixtures)("the rows of %s read back with the same hash, and no base64 is stored", async (_name, rows) => {
    for (const row of rows) {
      const body = await packSessionRow(row);
      expect(sha(await openRow(true, body))).toBe(sha(row));
      const { head, data } = parts(body);
      let at = 0;
      for (const key of Object.keys(head)) {
        if (key !== "raw" && key !== "req" && key !== "res") continue;
        const bytes = Buffer.from(row[key]!, "base64");
        expect(head[key]).toBe(bytes.length);
        expect(data.subarray(at, at + bytes.length).equals(bytes)).toBe(true);
        at += bytes.length;
      }
      expect(data.length).toBe(at);
    }
  });

  it.each([
    ["has no padding", "YWI"],
    ["holds a line break", "YWJj\nZGVm"],
    ["is not base64 at all", "not base64 !!"],
    ["has unused bits set", "YR=="],
  ])("a text that %s stays in the head as it is", async (_name, raw) => {
    const row: CaptureRow = { seq: 1, t: 1, kind: "req", raw };
    const body = await packSessionRow(row);
    expect(sha(await openRow(true, body))).toBe(sha(row));
    expect(parts(body).head.raw).toBe(raw);
  });

  it("an empty value and fields in any order read back equal", async () => {
    const row = { res: "", seq: 2, req: Buffer.from("abc").toString("base64"), t: 1, raw: "", kind: "ws-open" } as CaptureRow;
    expect(sha(await openRow(true, await packSessionRow(row)))).toBe(sha(row));
  });

  it.each(["raw", "req", "res"])("a number in %s stores the whole row as JSON and reads back equal", async (key) => {
    const row = { seq: 1, t: 1, kind: "req", raw: "YWJj", [key]: 5 } as unknown as CaptureRow;
    const body = await packSessionRow(row);
    expect(gunzipSync(body).toString("utf8")).toBe(JSON.stringify(row));
    expect(sha(await openRow(true, body))).toBe(sha(row));
  });

  it("a body of the old file reads as before", async () => {
    const row = claudeExchangeRows(1, "a", "q", "r", 1)[1]!;
    expect(sha(await openRow(false, await packRow(row)))).toBe(sha(row));
  });
});
