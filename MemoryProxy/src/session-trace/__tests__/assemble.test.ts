import { describe, expect, it } from "vitest";

import { AnthropicMessageAssembler, OpenAIChatAssembler, ResponsesAssembler } from "../assemble.js";

const feed = <T extends { push(e: Record<string, unknown>): void }>(assembler: T, events: Array<Record<string, unknown>>): T => {
  for (const e of events) assembler.push(e);
  return assembler;
};

describe("stream assemblers", () => {
  it("rebuild an Anthropic message with its thinking, text and tool input", () => {
    const reply = feed(new AnthropicMessageAssembler(), [
      { type: "message_start", message: { id: "m", role: "assistant", content: [] } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t", name: "Bash", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"a\":1}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
    ]).result();

    expect(reply).toEqual({
      output: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", signature: "sig" },
          { type: "text", text: "ok" },
          { type: "tool_use", id: "t", name: "Bash", input: { a: 1 } },
        ],
      },
      stopReason: "tool_use",
      toolCallCount: 1,
    });
  });

  it("rebuild an OpenAI chat message with reasoning and tool calls", () => {
    const reply = feed(new OpenAIChatAssembler(), [
      { id: "c", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "think" } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "{\"a\":" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, finish_reason: "tool_calls" }] },
    ]).result();

    expect(reply).toEqual({
      output: {
        role: "assistant",
        content: null,
        reasoning_content: "think",
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{\"a\":1}" } }],
      },
      stopReason: "tool_calls",
      toolCallCount: 1,
    });
  });

  it("take the output and status of a final Responses event", () => {
    const call = { type: "function_call", call_id: "fc", name: "shell", arguments: "{}" };
    const reply = feed(new ResponsesAssembler(), [
      { type: "response.completed", response: { id: "r", status: "completed", output: [call] } },
    ]).result();

    expect(reply).toEqual({ output: { output: [call] }, stopReason: "completed", toolCallCount: 1 });
  });

  it("collect Responses items when the final event has none", () => {
    const item = { type: "message" };
    const reply = feed(new ResponsesAssembler(), [
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.failed", response: { status: "failed", output: [] } },
    ]).result();

    expect(reply).toEqual({ output: { output: [item] }, stopReason: "failed", toolCallCount: 0 });
  });
});
