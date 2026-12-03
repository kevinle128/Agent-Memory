import { describe, expect, it } from "vitest";
import { arrayItemTexts, editInputArray, inputItemTexts, isContextualUserMessage, locateInputArray, memberText } from "../codex-input-splice.js";

const ctx = '{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\\n</environment_context>"}]}';
const user = '{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}';
const dev = '{"type":"message","role":"developer","content":[{"type":"input_text","text":"base"}]}';
const added = '{"type":"message","role":"developer","id":"msg_x","content":[]}';
const after = { json: added, after: isContextualUserMessage };

describe("editInputArray", () => {
  it("inserts after the contextual message when additional_tools is input[0] (0.172 shape)", () => {
    const raw = `{"input":[{"type":"additional_tools","tools":[]},${dev},${ctx},${user}]}`;
    const out = editInputArray(raw, { insert: after });
    expect(out.inserted).toBe(true);
    expect(JSON.parse(out.text).input.map((i: { role?: string; type: string }) => i.role ?? i.type))
      .toEqual(["additional_tools", "developer", "user", "developer", "user"]);
    expect(out.text.replace(`,${added}`, "")).toBe(raw);
  });

  it("inserts after the contextual message when base instructions are input[0] (0.169 shape)", () => {
    const raw = `{"input":[${dev},${dev},${ctx},${user}]}`;
    const out = editInputArray(raw, { insert: after });
    expect(JSON.parse(out.text).input[3].id).toBe("msg_x");
    expect(out.text.replace(`,${added}`, "")).toBe(raw);
  });

  it("changes nothing without a contextual message", () => {
    const raw = `{"input":[${dev},${user}]}`;
    expect(editInputArray(raw, { insert: after })).toEqual({ text: raw, removed: 0, inserted: false });
  });

  it("keeps the bytes of the client for odd number formats, escapes and white space", () => {
    const raw = `{ "t":1.0 , "n":1e3,"s":"caf\\u00e9 a\\/b \\" ]","input" :\n[ ${ctx} ,\t${user} ] , "x":[1] }`;
    const out = editInputArray(raw, { insert: after });
    expect(out.text.replace(`,${added}`, "")).toBe(raw);
    expect(JSON.parse(out.text).input).toHaveLength(3);
  });

  it("matches only the top-level input key", () => {
    const raw = `{"metadata":{"input":[${ctx}]},"input":[${dev},${ctx}]}`;
    const out = editInputArray(raw, { insert: after });
    expect(out.text).toBe(`{"metadata":{"input":[${ctx}]},"input":[${dev},${ctx},${added}]}`);
  });

  it("does not match a string that only contains the text input", () => {
    expect(locateInputArray('{"a":"\\"input\\":[1]","input":[1]}')!.items).toHaveLength(1);
    expect(locateInputArray('{"a":"\\"input\\":[1]"}')).toBeNull();
  });

  it("removes items and inserts in one pass, keeping the other items byte for byte", () => {
    const raw = `{"input":[${dev},${ctx},${user},${dev}]}`;
    const out = editInputArray(raw, { remove: new Set([0, 3]), insert: after });
    expect(out.text).toBe(`{"input":[${ctx},${added},${user}]}`);
    expect(out.removed).toBe(2);
  });

  it("skips removed items when matching insert.after", () => {
    const raw = `{"input":[${ctx},${dev},${ctx},${user}]}`;
    const out = editInputArray(raw, { remove: new Set([0]), insert: after });
    expect(out.text).toBe(`{"input":[${dev},${ctx},${added},${user}]}`);
    expect(out.removed).toBe(1);
    expect(out.inserted).toBe(true);
  });

  it("returns malformed text as it is", () => {
    expect(editInputArray('{"input":[1,', { insert: after }).text).toBe('{"input":[1,');
    expect(editInputArray("not json", { insert: after }).inserted).toBe(false);
  });
});

describe("isContextualUserMessage", () => {
  it("requires a user message with the environment context", () => {
    expect(isContextualUserMessage(JSON.parse(ctx))).toBe(true);
    expect(isContextualUserMessage(JSON.parse(user))).toBe(false);
    expect(isContextualUserMessage({ type: "message", role: "developer", content: JSON.parse(ctx).content })).toBe(false);
    expect(isContextualUserMessage(null)).toBe(false);
  });
});

describe("raw member and item texts", () => {
  it("returns the text of a top-level member as written", () => {
    const raw = '{ "type":"response.output_item.done", "item" : {"a":1.0,"s":"\u00e9"} , "n":{"item":1}}';
    expect(memberText(raw, "item")).toBe('{"a":1.0,"s":"\u00e9"}');
    expect(memberText(raw, "missing")).toBeNull();
  });

  it("splits an array and the input array into the item texts", () => {
    expect(arrayItemTexts('[ {"a":1} , "x,]" ,2 ]')).toEqual(['{"a":1}', '"x,]"', "2"]);
    expect(arrayItemTexts("[]")).toEqual([]);
    expect(arrayItemTexts("{")).toBeNull();
    expect(inputItemTexts('{"input":[{"a":1.0},{"b":2}],"x":1}')).toEqual(['{"a":1.0}', '{"b":2}']);
    expect(inputItemTexts('{"x":1}')).toBeNull();
  });
});
