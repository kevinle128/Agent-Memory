import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { accountUsagePct, windowAppliesToModel } from "./pool-usage.js";

const here = dirname(fileURLToPath(import.meta.url));
const NOW = 1_800_000_000_000;
const win = (used_pct: number, over: Record<string, unknown> = {}) => ({ used_pct, resets_at: NOW + 3_600_000, ...over });

describe("pool usage measure", () => {
  // In the repository the copy must stay the same as shared/pool-usage.ts, which MemoryProxy imports.
  it("is the same file as shared/pool-usage.ts", () => {
    expect(readFileSync(join(here, "pool-usage.ts"), "utf8")).toBe(readFileSync(join(here, "..", "..", "..", "shared", "pool-usage.ts"), "utf8"));
  });

  it("takes the highest used percentage over the shared windows", () => {
    expect(accountUsagePct({ usage: { windows: [win(40), win(65)] } }, NOW, "")).toBe(65);
  });

  it("counts a window past its reset time as empty", () => {
    expect(accountUsagePct({ usage: { windows: [win(90, { resets_at: NOW - 1 }), win(10)] } }, NOW, "")).toBe(10);
  });

  it("ignores a model window when no model is asked for, and is 0 without windows", () => {
    expect(accountUsagePct({ usage: { windows: [win(95, { model_scope: "opus" })] } }, NOW, "")).toBe(0);
    expect(accountUsagePct({ usage: { windows: [] } }, NOW, "")).toBe(0);
    expect(windowAppliesToModel({ model_scope: "opus" }, "opus")).toBe(true);
  });
});
