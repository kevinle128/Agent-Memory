import { describe, expect, it } from "vitest";
import {
  buildOrderedPoolHeaders,
  canInsertCodexDeveloperMessage,
  clientHeaderPairs,
  codexInjectionId,
  findCodexInsertIndex,
  injectionOf,
  insertCodexDeveloperMessage,
  recordClientBody,
  serializeCodexBody,
  shouldSkipCodexRequestHeader,
  spliceInputItem,
} from "../codex-passthrough.js";

const dev = (text: string) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const tools = { type: "additional_tools", role: "developer", tools: [] };
const env = user("<environment_context>\n<cwd>/w</cwd>\n</environment_context>");
const agents = user("# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>\nx\n</INSTRUCTIONS>");

describe("findCodexInsertIndex", () => {
  it("goes after the contextual user message for Codex 0.172.0 input (additional_tools first)", () => {
    const input = [tools, dev("base"), dev("<skills_instructions>"), dev("a"), dev("b"), env, user("hi"), dev("hook")];
    expect(findCodexInsertIndex(input)).toBe(6);
  });

  it("goes after the contextual user message for Codex 0.169.0 input (no additional_tools)", () => {
    const input = [dev("base"), dev("<skills_instructions>"), dev("a"), agents, user("hi")];
    expect(findCodexInsertIndex(input)).toBe(4);
  });

  it("does not depend on the type of input[0]", () => {
    expect(findCodexInsertIndex([tools, dev("base"), env, user("hi")])).toBe(3);
    expect(findCodexInsertIndex([dev("base"), env, user("hi")])).toBe(2);
  });

  it("goes after the base instructions when there is no contextual user message", () => {
    expect(findCodexInsertIndex([dev("base"), user("summarize")])).toBe(1);
    expect(findCodexInsertIndex([tools, dev("base"), user("summarize")])).toBe(2);
  });

  it("does not count a hook developer message after the user message as context", () => {
    // A hook developer message after the real user message is conversation, not context.
    expect(findCodexInsertIndex([dev("base"), env, user("hi"), dev("hook")])).toBe(2);
  });

  it("reads a contextual user message that has an extra part without a marker", () => {
    const withExtra = {
      type: "message", role: "user",
      content: [
        { type: "input_text", text: "# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>\nx\n</INSTRUCTIONS>" },
        { type: "input_text", text: "<environment_context>\n</environment_context>" },
        { type: "input_text", text: "some other fragment" },
      ],
    };
    expect(findCodexInsertIndex([dev("base"), withExtra, user("hi")])).toBe(2);
  });

  it("does not take a prompt that only starts like a context fragment for context", () => {
    // Turn 1: the context, then a prompt that begins with a marker but has no closing text.
    const agentsPrompt = user("# AGENTS.md instructions are wrong, please fix them");
    const envPrompt = user("<environment_context> is missing the cwd");
    expect(findCodexInsertIndex([dev("base"), env, agentsPrompt])).toBe(2);
    expect(findCodexInsertIndex([dev("base"), env, envPrompt])).toBe(2);
    // Turn 2: the same session with an earlier turn in the history.
    expect(findCodexInsertIndex([tools, dev("base"), env, agentsPrompt, dev("answer"), envPrompt])).toBe(3);
    // No context group at all: the prompt is conversation.
    expect(findCodexInsertIndex([dev("base"), agentsPrompt])).toBe(1);
  });

  it("takes at most one contextual user message", () => {
    expect(findCodexInsertIndex([dev("base"), env, agents, user("hi")])).toBe(2);
  });

  it("does not take a real user message for context", () => {
    expect(findCodexInsertIndex([dev("base"), user("fix <environment_context> parsing"), user("more")])).toBe(1);
  });

  it("is zero when the input has no context at all", () => {
    expect(findCodexInsertIndex([user("hi")])).toBe(0);
  });
});

describe("insertCodexDeveloperMessage", () => {
  const body = () => ({
    model: "gpt-5",
    store: false,
    input: [tools, dev("base"), dev("<skills_instructions>"), env, user("hi")],
  });

  it("adds one developer message and edits no item of the client", () => {
    const b = body();
    const original = JSON.stringify(b);
    const sent = insertCodexDeveloperMessage(b, { raw: "MEM" });
    const input = sent.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(6);
    expect(input[4]).toMatchObject({ type: "message", role: "developer" });
    expect(JSON.stringify(input[4])).toContain("MEM");
    expect(input.filter((_, i) => i !== 4)).toEqual(b.input);
    expect(JSON.stringify(b)).toBe(original);
    expect(injectionOf(sent)?.index).toBe(4);
  });

  it("gives the item an id that depends only on the block text", () => {
    const idOf = (raw: string) => (injectionOf(insertCodexDeveloperMessage(body(), { raw }))!.item as { id: string }).id;
    const uuid5 = /^msg_[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(idOf("MEM")).toMatch(uuid5);
    expect(idOf("MEM")).toBe(idOf("MEM"));
    expect(idOf("MEM")).not.toBe(idOf("MEM2"));
    expect(codexInjectionId("x")).toMatch(uuid5);
  });

  it("passes a request that only carries new input after previous_response_id", () => {
    const b = { model: "gpt-5", previous_response_id: "resp_1", input: [user("next")] };
    expect(canInsertCodexDeveloperMessage(b)).toBe(false);
    expect(insertCodexDeveloperMessage(b, { raw: "MEM" })).toBe(b);
  });

  it("adds the block to the first request after a prewarm: a previous response and the whole context", () => {
    const b = { model: "gpt-5", previous_response_id: "resp_warm", input: [tools, dev("base"), env, user("hi")] };
    const sent = insertCodexDeveloperMessage(b, { raw: "MEM" });
    expect(injectionOf(sent)?.index).toBe(3);
    expect((sent.input as unknown[]).length).toBe(5);
  });

  it("does not add the block to later requests that name a previous response and carry only new items", () => {
    const output = { type: "custom_tool_call_output", call_id: "c1", output: "ok" };
    for (const input of [[output], [dev("hook"), user("next")], [user("next")]]) {
      const b = { model: "gpt-5", previous_response_id: "resp_1", input };
      expect(insertCodexDeveloperMessage(b, { raw: "MEM" })).toBe(b);
    }
  });

  it("decides with one rule whether the block can go in, for the insert and for the caller's check", () => {
    const afterPrewarm = { previous_response_id: "resp_warm", input: [tools, dev("base"), env, user("hi")] };
    const output = { type: "custom_tool_call_output", call_id: "c1", output: "ok" };
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [afterPrewarm, true],
      [{ previous_response_id: "resp_1", input: [output] }, false],
      [{ previous_response_id: "resp_1", input: [dev("hook"), user("next")] }, false],
      [{ previous_response_id: "", input: [dev("base"), user("hi")] }, true],
      [{ input: [] }, false],
    ];
    for (const [b, expected] of cases) {
      expect(canInsertCodexDeveloperMessage(b)).toBe(expected);
      expect(insertCodexDeveloperMessage(b, { raw: "MEM" }) !== b).toBe(expected);
    }
  });

  it("leaves an empty input unchanged", () => {
    const b = { input: [] };
    expect(canInsertCodexDeveloperMessage(b)).toBe(false);
    expect(canInsertCodexDeveloperMessage({})).toBe(false);
    expect(canInsertCodexDeveloperMessage(body())).toBe(true);
    expect(insertCodexDeveloperMessage(b, { raw: "MEM" })).toBe(b);
  });
});

describe("spliceInputItem", () => {
  const item = JSON.stringify({ type: "message", role: "developer", content: [{ type: "input_text", text: "MEM" }] });

  it("keeps every other byte, with odd spacing around the key, colon and bracket", () => {
    const raw = '{ "model" : "gpt-5" ,\n  "input" :\t[ {"a":1} ,\n {"b":[1,2]} ] , "store":false }';
    const out = spliceInputItem(raw, 1, item, 2)!;
    expect(out).toBe(raw.replace(' ,\n {"b"', ` ,\n ${item},{"b"`));
    expect(JSON.parse(out).input).toHaveLength(3);
  });

  it("appends after the last element and into an empty array", () => {
    const appended = spliceInputItem('{"input":[{"a":1}]}', 1, item, 1)!;
    expect(appended).toBe(`{"input":[{"a":1},${item}]}`);
    expect(spliceInputItem('{"input":[ ]}', 0, item, 0)).toBe(`{"input":[${item} ]}`);
  });

  it("does not mistake the word input inside other strings or nested objects", () => {
    const raw = '{"instructions":"say \\"input\\": [ ] now","meta":{"input":[1,2,3]},"input":[{"a":"]"},{"b":"[\\""}]}';
    const out = spliceInputItem(raw, 2, item, 2)!;
    expect(JSON.parse(out).input).toHaveLength(3);
    expect(JSON.parse(out).meta.input).toEqual([1, 2, 3]);
    expect(out.startsWith('{"instructions":"say \\"input\\": [ ] now","meta":{"input":[1,2,3]},')).toBe(true);
  });

  it("finds a key written with a unicode escape and keeps unicode escapes elsewhere", () => {
    const raw = '{"\\u0069nput":[{"text":"\\u00e9\\ud83d\\ude00"}]}';
    const out = spliceInputItem(raw, 0, item, 1)!;
    expect(out).toBe(`{"\\u0069nput":[${item},{"text":"\\u00e9\\ud83d\\ude00"}]}`);
  });

  it("refuses when the array is not what the parsed body says", () => {
    expect(spliceInputItem('{"input":[{"a":1}]}', 0, item, 2)).toBeNull();
    expect(spliceInputItem('{"input":[1],"input":[2]}', 0, item, 1)).toBeNull();
    expect(spliceInputItem('{"input":"text"}', 0, item, 1)).toBeNull();
    expect(spliceInputItem('{"a":1}', 0, item, 0)).toBeNull();
    expect(spliceInputItem("[1]", 0, item, 0)).toBeNull();
  });
});

describe("serializeCodexBody", () => {
  // Number formatting and key order that JSON.stringify would change.
  const raw = '{ "model":"gpt-5", "1":1.0, "temperature":1e0, "input":[\n  {"type":"message","role":"developer","content":[{"type":"input_text","text":"base \\u00e9"}]},\n  {"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}\n], "store" : false }';

  it("sends the client's bytes when nothing was added", () => {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const client = recordClientBody(raw, parsed);
    expect(serializeCodexBody(parsed, client)).toBe(raw);
  });

  it("sends the client's bytes plus the one item", () => {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const client = recordClientBody(raw, parsed);
    const sent = insertCodexDeveloperMessage(parsed, { raw: "MEM" });
    const text = serializeCodexBody(sent, client);
    const item = JSON.stringify((sent.input as unknown[])[1]);
    expect(text).toBe(raw.replace('\n  {"type":"message","role":"user"', `\n  ${item},{"type":"message","role":"user"`));
    expect(JSON.parse(text)).toEqual(sent);
  });

  it("serializes again when something else changed the body", () => {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const client = recordClientBody(raw, parsed);
    const changed = { ...parsed, model: "other" };
    expect(serializeCodexBody(changed, client)).toBe(JSON.stringify(changed));
    const sentThenChanged = { ...insertCodexDeveloperMessage(parsed, { raw: "MEM" }), model: "other" };
    expect(serializeCodexBody(sentThenChanged, client)).toBe(JSON.stringify(sentThenChanged));
  });

  it("serializes when there is no record of the client body", () => {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(serializeCodexBody(parsed, null)).toBe(JSON.stringify(parsed));
  });
});

describe("headers", () => {
  const pairs: Array<[string, string]> = [
    ["host", "proxy"], ["accept", "text/event-stream"], ["authorization", "Bearer user-key"],
    ["originator", "codex_cli_rs"], ["content-length", "9"], ["x-tdai-user-key", "k"],
    ["x-forwarded-for", "1.2.3.4"], ["tailscale-user-login", "a@b"], ["tailscale-headers-info", "x"],
    ["connection", "keep-alive"], ["session-id", "s1"], ["x-api-key", "k"],
  ];

  it("drops hop-by-hop, proxy and front-door headers", () => {
    for (const name of ["host", "content-length", "connection", "x-tdai-user-key", "x-forwarded-for", "tailscale-user-login", "Tailscale-User-Name"]) {
      expect(shouldSkipCodexRequestHeader(name), name).toBe(true);
    }
    expect(shouldSkipCodexRequestHeader("originator")).toBe(false);
  });

  it("keeps the client's order and replaces the credentials where they were", () => {
    const client = new Headers({ authorization: "Bearer user-key" });
    const out = buildOrderedPoolHeaders(pairs, { "content-type": "application/json" }, client, {
      kind: "account", accessToken: "tok", providerAccountId: "acct",
    });
    expect(Object.entries(out)).toEqual([
      ["accept", "text/event-stream"], ["authorization", "Bearer tok"], ["originator", "codex_cli_rs"],
      ["session-id", "s1"], ["content-type", "application/json"], ["chatgpt-account-id", "acct"],
    ]);
  });

  it("replaces chatgpt-account-id in place when the client sent one", () => {
    const withAccount: Array<[string, string]> = [["authorization", "Bearer u"], ["chatgpt-account-id", "own"], ["originator", "o"]];
    const out = buildOrderedPoolHeaders(withAccount, {}, new Headers(), { kind: "account", accessToken: "tok", providerAccountId: "acct" });
    expect(Object.entries(out)).toEqual([["authorization", "Bearer tok"], ["chatgpt-account-id", "acct"], ["originator", "o"]]);
  });

  it("drops every x-forwarded header, whatever its name or case", () => {
    const names = ["X-Forwarded-Prefix", "x-forwarded-client-cert", "X-FORWARDED-USER", "x-forwarded-for"];
    for (const name of names) expect(shouldSkipCodexRequestHeader(name), name).toBe(true);
    const out = buildOrderedPoolHeaders(
      [...names.map((n): [string, string] => [n, "v"]), ["originator", "o"]], {}, new Headers(), { kind: "client" },
    );
    expect(Object.keys(out)).toEqual(["originator"]);
  });

  it("matches credential headers without regard to case and never repeats them", () => {
    const out = buildOrderedPoolHeaders(
      [["Authorization", "Bearer user-key"], ["X-Api-Key", "user-key"], ["Chatgpt-Account-Id", "own"], ["Originator", "o"]],
      { Authorization: "Bearer other", "X-Api-Key": "k" },
      new Headers(),
      { kind: "account", accessToken: "tok", providerAccountId: "acct" },
    );
    expect(Object.entries(out)).toEqual([["authorization", "Bearer tok"], ["chatgpt-account-id", "acct"], ["originator", "Originator-placeholder"]].map(([k, v]) => k === "originator" ? ["originator", "o"] : [k, v]));
  });

  it("uses the client's own credentials when no account is left", () => {
    const client = new Headers({ authorization: "Bearer own", "chatgpt-account-id": "own-acct" });
    const out = buildOrderedPoolHeaders(
      [["authorization", "Bearer user-key"], ["originator", "o"]], {}, client, { kind: "client" },
    );
    expect(Object.entries(out)).toEqual([["authorization", "Bearer own"], ["originator", "o"], ["chatgpt-account-id", "own-acct"]]);
  });

  it("reads the raw header list of the Node request, in order and lower case", () => {
    expect(clientHeaderPairs(["Host", "h", "B-Header", "1", "A-Header", "2"], new Headers())).toEqual([
      ["host", "h"], ["b-header", "1"], ["a-header", "2"],
    ]);
    expect(clientHeaderPairs(undefined, new Headers({ b: "1", a: "2" }))).toEqual([["a", "2"], ["b", "1"]]);
  });
});
