import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { normalizeUsageDetails } from "./langfuse-trace.js";

// The golden file holds what normalizeUsageDetails of MemoryProxy/src/langfuse.ts answers for each input.
const golden = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "usage-parity.json"), "utf8")) as {
  cases: { input: Record<string, unknown>; expected: Record<string, number> }[];
};

describe("usage details agree with the proxy path", () => {
  it("gives the same details as the proxy for every golden input", () => {
    expect(golden.cases.length).toBeGreaterThan(5);
    for (const c of golden.cases) expect(normalizeUsageDetails(c.input), JSON.stringify(c.input)).toEqual(c.expected);
  });
});
