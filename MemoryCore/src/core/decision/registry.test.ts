import { afterEach, describe, expect, it } from "vitest";
import {
  createDecisionProvider,
  hasDecisionProvider,
  listDecisionProviders,
  registerDecisionProvider,
  resetDecisionProviders,
} from "./registry.js";
import type { DecisionProvider } from "./types.js";

const PARAMS = { endpoint: "https://x.example.test", apiKey: "fake-key", model: "m", timeoutMs: 1000 };

function fakeProvider(name: string): DecisionProvider {
  return {
    name,
    model: "m",
    maxChoiceOptions: 4,
    isUsable: () => true,
    askChoices: async () => new Map(),
  };
}

describe("decision provider registry", () => {
  afterEach(() => resetDecisionProviders());

  it("has jev built in", () => {
    expect(hasDecisionProvider("jev")).toBe(true);
    expect(createDecisionProvider("jev", PARAMS).name).toBe("jev");
  });

  it("throws for an unknown provider name", () => {
    expect(() => createDecisionProvider("nope", PARAMS)).toThrow(/unknown provider/);
  });

  it("creates a provider registered at run time and removes it on reset", () => {
    registerDecisionProvider("other", () => fakeProvider("other"));
    expect(listDecisionProviders()).toContain("other");
    expect(createDecisionProvider("other", PARAMS).name).toBe("other");
    resetDecisionProviders();
    expect(hasDecisionProvider("other")).toBe(false);
    expect(hasDecisionProvider("jev")).toBe(true);
  });
});
