import { beforeEach, describe, expect, it } from "vitest";
import {
  clearFrozenInjection, FROZEN_LIMITS, freezeInjection, frozenInjectionKey, frozenInjectionPrefix, getFrozenInjection,
  resetFrozenInjectionsForTests,
} from "../codex-injection.js";

const parts = { agentSource: "codex", spaceId: "sp", userId: "u", sessionId: "s1" };
const chars = (n: number): string => "x".repeat(n);

beforeEach(resetFrozenInjectionsForTests);

describe("frozen injection", () => {
  it("keeps the first text and returns it for later texts", () => {
    const key = frozenInjectionKey({ ...parts, binding: "t|a|" });
    expect(freezeInjection(key, "first")).toBe("first");
    expect(freezeInjection(key, "second")).toBe("first");
    expect(getFrozenInjection(key)).toBe("first");
  });

  it("gives a changed agent, team or task binding its own text", () => {
    const a = frozenInjectionKey({ ...parts, binding: "t|a|" });
    const b = frozenInjectionKey({ ...parts, binding: "t|a2|" });
    freezeInjection(a, "old agent");
    expect(getFrozenInjection(b)).toBeUndefined();
  });

  it("forgets every binding of a session when it is cleared, and no other session", () => {
    const a = frozenInjectionKey({ ...parts, binding: "t|a|" });
    const other = frozenInjectionKey({ ...parts, sessionId: "s2", binding: "t|a|" });
    freezeInjection(a, "one");
    freezeInjection(other, "two");
    clearFrozenInjection(frozenInjectionPrefix(parts));
    expect(getFrozenInjection(a)).toBeUndefined();
    expect(getFrozenInjection(other)).toBe("two");
  });

  it("evicts the least recently used session when the total size is over the limit", () => {
    const keys = [0, 1, 2, 3, 4].map((n) => frozenInjectionKey({ ...parts, sessionId: `s${n}`, binding: "" }));
    // Memory is 2 bytes per character: four of these fit in the budget, five do not.
    const each = Math.floor(FROZEN_LIMITS.maxBytes / 2 / 4) - 1000;
    keys.slice(0, 4).forEach((k) => freezeInjection(k, chars(each)));
    expect(getFrozenInjection(keys[0]!)).toBeDefined(); // a read makes it the newest
    freezeInjection(keys[4]!, chars(each));
    expect(getFrozenInjection(keys[1]!)).toBeUndefined(); // the oldest unread entry left
    expect(getFrozenInjection(keys[0]!)).toBeDefined();
    expect(getFrozenInjection(keys[4]!)).toBeDefined();
  });

  it("does not keep one text that is larger than the whole budget", () => {
    const key = frozenInjectionKey({ ...parts, binding: "" });
    // Half the budget in characters is the whole budget in memory.
    const huge = "x".repeat(FROZEN_LIMITS.maxBytes / 2 + 1);
    expect(freezeInjection(key, huge)).toBe(huge);
    expect(getFrozenInjection(key)).toBeUndefined();
  });

  it("drops a text after the session binding lifetime", () => {
    const key = frozenInjectionKey({ ...parts, binding: "" });
    const now = Date.now();
    freezeInjection(key, "text", now);
    expect(getFrozenInjection(key, now + FROZEN_LIMITS.ttlMs - 1)).toBe("text");
    expect(getFrozenInjection(key, now + FROZEN_LIMITS.ttlMs + 1)).toBeUndefined();
  });
});
