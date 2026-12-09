import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agyUserMessage, codexUserMessage, extractCurrentTurnUserMessage, stripAgentMessages } from "./l0-extract.js";
import { extractUserQueryText } from "./user-query-extractor.js";

// The golden file holds what the proxy's own functions answer. MemoryProxy tests against the same file.
const golden = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "l0-parity.json"), "utf8")) as {
  userQuery: { input: string; expected: string }[];
  stripAgent: { input: string; expected: string }[];
  currentTurn: { messages: unknown[]; expected: unknown }[];
  codexUser: { input: unknown; expected: unknown }[];
  agyUser: { body: { contents: unknown[] }; expected: unknown }[];
};

describe("L0 text rules agree with the proxy path", () => {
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
    for (const c of golden.codexUser) expect(codexUserMessage(c.input), JSON.stringify(c.input)).toEqual(c.expected);
  });
  it("the user message of an agy request", () => {
    for (const c of golden.agyUser) expect(agyUserMessage(c.body.contents), JSON.stringify(c.body)).toEqual(c.expected);
  });
});
