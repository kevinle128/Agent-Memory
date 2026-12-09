import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { codexAdapter } from "../../agent-adapters/codex.js";
import { extractUserQueryText } from "../../common/user-query-extractor.js";
import { extractUserMessage } from "../../pipeline/runners/antigravity.js";
import { extractCurrentTurnUserMessage, stripAgentMessages } from "../recorder.js";

// MemoryCore's device capture copies these rules (MemoryCore/src/device-capture/l0-extract.ts). Both sides test
// against this one golden file, so a change on one side shows on the other.
const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "MemoryCore", "src", "device-capture", "__fixtures__", "l0-parity.json");
const golden = JSON.parse(readFileSync(file, "utf8")) as {
  userQuery: { input: string; expected: string }[];
  stripAgent: { input: string; expected: string }[];
  currentTurn: { messages: unknown[]; expected: unknown }[];
  codexUser: { input: unknown; expected: unknown }[];
  agyUser: { body: Record<string, unknown>; expected: unknown }[];
};

describe("L0 text rules agree with MemoryCore's device capture", () => {
  it("the user query", () => {
    for (const c of golden.userQuery) expect(extractUserQueryText(c.input), c.input).toBe(c.expected);
  });
  it("agent messages", () => {
    for (const c of golden.stripAgent) expect(stripAgentMessages(c.input), c.input).toBe(c.expected);
  });
  it("the human message of the current turn", () => {
    for (const c of golden.currentTurn) expect(extractCurrentTurnUserMessage(c.messages), JSON.stringify(c.messages)).toEqual(c.expected);
  });
  it("the user message of a Codex request", () => {
    for (const c of golden.codexUser) {
      const trimmed = stripAgentMessages(codexAdapter.extractUserText(c.input) ?? "").trim();
      expect(trimmed ? { role: "user", content: trimmed } : null, JSON.stringify(c.input)).toEqual(c.expected);
    }
  });
  it("the user message of an agy request", () => {
    for (const c of golden.agyUser) expect(extractUserMessage(c.body), JSON.stringify(c.body)).toEqual(c.expected);
  });
});
