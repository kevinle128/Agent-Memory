import { describe, expect, it } from "vitest";
import { shouldSkipRequestHeader } from "../constants.js";

describe("shouldSkipRequestHeader", () => {
  it.each([
    "Tailscale-User-Profile-Pic", "Tailscale-App-Capabilities", "tailscale-user-login", "X-Forwarded-Prefix", "x-forwarded-for",
    "Proxy-Connection", "Trailer", "TE", "Upgrade", "Connection", "x-tdai-user-key", "X-Envoy-Peer",
  ])("drops %s", (name) => {
    expect(shouldSkipRequestHeader(name)).toBe(true);
  });

  it.each(["authorization", "originator", "session-id", "x-codex-turn-state", "tailscaleish", "x-forward"])("keeps %s", (name) => {
    expect(shouldSkipRequestHeader(name)).toBe(false);
  });
});
