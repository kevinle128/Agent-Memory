import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// MemoryCore ships its src in the npm package, which cannot hold ../shared, so it keeps a copy of the rule.
// In the repository the copy must stay the same as shared/project-identity.ts, which MemoryProxy imports.
const here = dirname(fileURLToPath(import.meta.url));
const shared = join(here, "..", "..", "..", "shared", "project-identity.ts");

describe.skipIf(!existsSync(shared))("project identity rule", () => {
  it("is the same file as shared/project-identity.ts", () => {
    expect(readFileSync(join(here, "project-identity.ts"), "utf8")).toBe(readFileSync(shared, "utf8"));
  });
});
