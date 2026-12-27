import { describe, expect, it } from "vitest";

import { redactRequestPayload } from "../redact-request.js";

const redact = (body: Record<string, unknown>) => redactRequestPayload(body) as Record<string, unknown>;

describe("redactRequestPayload keeps the body shape", () => {
  const messages = [
    { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(500), signature: "sig" }] },
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }] },
  ];
  const tools = [{ name: "Bash", input_schema: { type: "object" } }];

  it("keeps an Anthropic system block array with cache_control as a top-level field", () => {
    const system = [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }];
    const body = { model: "m", system, messages, tools, tool_choice: { type: "auto" }, max_tokens: 10, stream: true };
    const input = redact(body);
    expect(input).toEqual(body);
    expect(input.system).toEqual(system);
    expect(input.messages).toEqual(messages);
    expect(Object.keys(input)).toEqual(Object.keys(body));
  });

  it("keeps a string system as a string and adds no system message", () => {
    const body = { model: "m", system: "Be brief.", messages: [{ role: "user", content: "hi" }] };
    const input = redact(body);
    expect(input.system).toBe("Be brief.");
    expect(input.messages).toEqual(body.messages);
    expect((input.messages as Array<{ role: string }>).some((m) => m.role === "system")).toBe(false);
  });

  it("does not add or drop an empty or missing system", () => {
    const withEmpty = { system: [], messages: [{ role: "user", content: "hi" }] };
    expect(redact(withEmpty)).toEqual(withEmpty);
    const without = { messages: [{ role: "user", content: "hi" }] };
    expect(redact(without)).toEqual(without);
    expect(redact(without)).not.toHaveProperty("system");
  });

  it("keeps a real system message inside messages next to a top-level system", () => {
    const body = { system: "top", messages: [{ role: "system", content: "inner" }, { role: "user", content: "hi" }] };
    expect(redact(body)).toEqual(body);
  });

  it("passes a Responses body through whole", () => {
    const body = { model: "m", instructions: "i", input: [{ type: "message" }], tools: [{ name: "t" }], reasoning: { effort: "low" } };
    expect(redact(body)).toEqual(body);
  });

  it("drops credential-like top-level keys and keeps token limits", () => {
    const input = redact({
      messages: [], api_key: "k1", apiKey: "k2", Authorization: "Bearer k3", client_secret: "k4",
      access_token: "k5", max_tokens: 5, max_completion_tokens: 6,
    });
    expect(Object.keys(input).sort()).toEqual(["max_completion_tokens", "max_tokens", "messages"]);
  });
});

describe("nested credential scrub", () => {
  const conversation = [
    { role: "user", content: [{ type: "text", text: "my token is abc" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { cmd: "ls" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "secret-looking output sk-123" }] },
  ];

  it("redacts Anthropic mcp_servers authorization_token and keeps the shape", () => {
    const input = redact({
      model: "m", messages: conversation,
      mcp_servers: [{ type: "url", url: "https://mcp.example/sse", name: "x", authorization_token: "tok-1" }],
    });
    expect(input.mcp_servers).toEqual([{ type: "url", url: "https://mcp.example/sse", name: "x", authorization_token: "[redacted]" }]);
  });

  it("redacts Responses mcp tool authorization and header values, keeps header names", () => {
    const input = redact({
      model: "m", input: "hi",
      tools: [
        { type: "mcp", server_label: "s", server_url: "https://m.example", authorization: "oauth-1", headers: { "X-Key": "k1", Other: "k2" } },
        { type: "function", name: "f", parameters: { type: "object" } },
      ],
    });
    expect(input.tools).toEqual([
      { type: "mcp", server_label: "s", server_url: "https://m.example", authorization: "[redacted]", headers: { "X-Key": "[redacted]", Other: "[redacted]" } },
      { type: "function", name: "f", parameters: { type: "object" } },
    ]);
  });

  it("redacts headers on any tool definition, also when headers is not an object", () => {
    const input = redact({ messages: [], tools: [{ name: "a", headers: { A: "1" } }, { name: "b", headers: "Bearer z" }] });
    expect(input.tools).toEqual([{ name: "a", headers: { A: "[redacted]" } }, { name: "b", headers: "[redacted]" }]);
  });

  it("does not mutate the upstream body", () => {
    const body = {
      model: "m", messages: conversation,
      mcp_servers: [{ name: "x", authorization_token: "tok-1" }],
      tools: [{ type: "mcp", authorization: "o", headers: { K: "v" } }],
    };
    const before = structuredClone(body);
    const out = redact(body);
    expect(body).toEqual(before);
    expect(out).not.toBe(body);
    expect(out.tools).not.toBe(body.tools);
  });

  it("returns the same body when nothing needs scrubbing", () => {
    const body = { messages: [], tools: [{ name: "t" }] };
    expect(redact(body)).toBe(body);
  });

  it("leaves conversation content untouched", () => {
    const input = redact({ messages: conversation, mcp_servers: [{ authorization_token: "t" }] });
    expect(input.messages).toEqual(conversation);
  });
});

describe("redactRequestPayload", () => {
  it("drops top-level credential keys and redacts nested ones, keeping the shape", () => {
    const out = redactRequestPayload({
      model: "m", system: "s", messages: [], api_key: "k", max_tokens: 3,
      mcp_servers: [{ name: "m", authorization_token: "t" }],
    }) as Record<string, unknown>;
    expect(out).toEqual({ model: "m", system: "s", messages: [], max_tokens: 3, mcp_servers: [{ name: "m", authorization_token: "[redacted]" }] });
  });

  it("replaces a non-object body with a placeholder that carries its byte length", () => {
    expect(redactRequestPayload("not json {\"api_key\":\"sk-1\"}")).toBe("[unparsable request body: 27 bytes]");
    expect(redactRequestPayload("héllo")).toBe("[unparsable request body: 6 bytes]");
  });

  it("does not mutate its argument", () => {
    const body = { api_key: "k", tools: [{ authorization: "a" }] };
    redactRequestPayload(body);
    expect(body).toEqual({ api_key: "k", tools: [{ authorization: "a" }] });
  });
});
