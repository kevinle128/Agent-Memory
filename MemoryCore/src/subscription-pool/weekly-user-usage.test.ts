import { describe, expect, it } from "vitest";
import { userLimitReached, weeklyUserResetAt, weeklyUserUsagePct, type WeeklyWindow } from "./weekly-user-usage.js";

const NOW = 1_800_000_000_000;
const win = (name: string, used_pct: number, over: Partial<WeeklyWindow> = {}): WeeklyWindow => ({ name, used_pct, resets_at: NOW + 1000, model_scope: null, ...over });
const usage = (provider: string, ...windows: WeeklyWindow[]) => ({ provider, usage: { windows } });

describe("weeklyUserUsagePct", () => {
  it("reads only the shared seven_day window of Claude", () => {
    const account = usage("claude", win("five_hour", 99), win("seven_day", 40), win("seven_day_opus", 90, { model_scope: "opus" }), win("seven_day_sonnet", 70, { model_scope: "sonnet" }));
    expect(weeklyUserUsagePct(account, NOW)).toBe(40);
  });

  it("reads only the secondary_window of Codex", () => {
    const account = usage("codex", win("primary_window", 95), win("secondary_window", 61), win("additional", 99, { model_scope: "spark" }));
    expect(weeklyUserUsagePct(account, NOW)).toBe(61);
  });

  it("takes the highest Gemini window of Antigravity and ignores third-party and 5-hour windows", () => {
    const account = usage("antigravity",
      win("quota", 30, { model_scope: "gemini-3-pro" }),
      win("quota", 72, { model_scope: "gemini-3-flash" }),
      win("quota", 99, { model_scope: "claude-sonnet-4-5" }),
      win("weekly", 55, { model_scope: "gemini", shared_models: ["gemini-3-pro"] }),
      win("5h", 98, { model_scope: "gemini", shared_models: ["gemini-3-pro"] }),
      win("weekly", 97, { model_scope: "3p", shared_models: ["claude-sonnet-4-5"] }));
    expect(weeklyUserUsagePct(account, NOW)).toBe(72);
  });

  it("counts a window past its reset as 0 and gives null when no weekly window exists", () => {
    expect(weeklyUserUsagePct(usage("claude", win("seven_day", 90, { resets_at: NOW - 1 })), NOW)).toBe(0);
    expect(weeklyUserUsagePct(usage("claude", win("five_hour", 90)), NOW)).toBeNull();
    expect(weeklyUserUsagePct(usage("claude"), NOW)).toBeNull();
    expect(weeklyUserUsagePct(usage("unknown", win("seven_day", 90)), NOW)).toBeNull();
  });
});

describe("weeklyUserResetAt", () => {
  it("is the reset time of the busiest weekly window, and null when it is past or unknown", () => {
    const account = usage("claude", win("seven_day", 50, { resets_at: NOW + 5000 }));
    expect(weeklyUserResetAt(account, NOW)).toBe(NOW + 5000);
    expect(weeklyUserResetAt(usage("claude", win("seven_day", 50, { resets_at: null })), NOW)).toBeNull();
    expect(weeklyUserResetAt(usage("claude", win("seven_day", 50, { resets_at: NOW - 1 })), NOW)).toBeNull();
  });
});

describe("userLimitReached", () => {
  it("is reached at or above the limit and never at a limit of 100", () => {
    expect(userLimitReached(80, 80)).toBe(true);
    expect(userLimitReached(79.9, 80)).toBe(false);
    expect(userLimitReached(null, 80)).toBe(false);
    expect(userLimitReached(100, 100)).toBe(false);
  });
});
