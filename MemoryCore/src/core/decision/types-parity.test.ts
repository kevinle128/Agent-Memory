import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Core and Proxy keep one contract each and do not import each other.
function exportedNames(path: string): string[] {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  return [...source.matchAll(/^export (?:interface|type|class|function|const) (\w+)/gm)].map((m) => m[1]!).sort();
}

describe("the decision contract of Core and Proxy", () => {
  it("exports the same names", () => {
    const core = exportedNames("./types.ts");
    expect(core).toContain("ProbabilityAnswer");
    expect(exportedNames("../../../../MemoryProxy/src/decision/types.ts")).toEqual(core);
  });
});
