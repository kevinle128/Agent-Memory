import { describe, expect, it } from "vitest";
import { Conversation, provenRanges, rebuild, type Range } from "./conversation.js";

const request = (messages: unknown[], fields: Record<string, unknown> = {}, key = "messages") => Buffer.from(JSON.stringify({ model: "m", system: "You help with the invented garden of an invented town.", ...fields, [key]: messages }));
const user = (text: string, settings: Record<string, unknown> = {}) => ({ role: "user", content: [{ type: "text", text, ...settings }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const MARK = { cache_control: { type: "ephemeral" } };
const long = (word: string) => `${word} `.repeat(60);

/** Adds the requests one after the other, each time to the conversation as its stored text gives it, as Core does. */
async function run(requests: Buffer[], keep = false) {
  let c = new Conversation();
  const calls: Range[][] = [];
  for (const [i, body] of requests.entries()) {
    if (!keep) c = await Conversation.open(Buffer.from(c.text));
    const ranges = (await c.add(body, i + 1))!;
    calls.push(JSON.parse(provenRanges(c.text, ranges, body)!) as Range[]);
  }
  const text = Buffer.from(c.text);
  return { text, calls, value: JSON.parse(`${text.toString()}]}`) as Record<string, unknown> & { messages: Record<string, unknown>[] } };
}

const readBack = (text: Buffer, ranges: Range[]) => rebuild(ranges, (at, length) => text.subarray(at, at + length));
const whole = (ranges: Range[], body: Buffer) => ranges.length === 1 && ranges[0] === body.toString();
const count = (text: Buffer, part: string) => text.toString().split(part).length - 1;

describe("one conversation of a session", () => {
  const first = [user(long("one"))];
  const second = [...first, assistant(long("two")), user(long("three"))];
  const third = [...second, assistant("done"), user("ok"), assistant("fine"), user("ok")];

  for (const keep of [false, true]) {
    it(`adds only what is new and reads every request back byte for byte${keep ? "" : ", opened from its text each time"}`, async () => {
      const requests = [first, second, third].map((m) => request(m));
      const { text, calls, value } = await run(requests, keep);
      requests.forEach((body, i) => expect(readBack(text, calls[i]!).equals(body)).toBe(true));
      // Short and equal messages stand as often as in the chat.
      expect(value.messages).toEqual(third);
      expect(count(text, long("one"))).toBe(1);
      calls.forEach((ranges, i) => expect(whole(ranges, requests[i]!)).toBe(false));
    });
  }

  it("adds nothing for a request that comes twice or late", async () => {
    const requests = [first, second, third].map((m) => request(m));
    const once = await run(requests);
    const again = await run([...requests, ...requests]);
    expect(again.text.equals(once.text)).toBe(true);
    const all = [...requests, ...requests];
    all.forEach((body, i) => expect(readBack(again.text, again.calls[i]!).equals(body)).toBe(true));
  });

  it("does not add a message again when only a small setting of it came or went", async () => {
    const requests = [
      request([user(long("one"), MARK)]),
      request([user(long("one")), assistant(long("two")), user(long("three"), MARK)]),
      request([user(long("one")), assistant(long("two")), user(long("three")), assistant(long("four")), user(long("five"), MARK)]),
    ];
    const { text, calls, value } = await run(requests);
    expect(value.messages).toHaveLength(5);
    expect(count(text, long("three"))).toBe(1);
    requests.forEach((body, i) => expect(readBack(text, calls[i]!).equals(body)).toBe(true));
  });

  it("keeps a message whose small object member changed, and one whose member took the place of another", async () => {
    const call = (input: unknown) => ({ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "look", input }] });
    const parts = (part: unknown) => ({ role: "model", parts: [{ text: long("thought") }, part] });
    const changed = await run([request([call({ a: 1 })]), request([call({ a: 2 })])]);
    expect(count(changed.text, '"input":{"a":1}')).toBe(1);
    expect(count(changed.text, '"input":{"a":2}')).toBe(1);
    const other = await run([request([parts({ text: "x", functionCall: { a: 1 } })]), request([parts({ text: "x", functionResponse: { a: 1 } })])]);
    expect(count(other.text, "functionCall")).toBe(1);
    expect(count(other.text, "functionResponse")).toBe(1);
    // What a part holds alone is content.
    const alone = await run([request([parts({ functionCall: { a: 1 } })]), request([parts({ functionResponse: { a: 1 } })])]);
    expect(count(alone.text, "functionResponse")).toBe(1);
  });

  it("adds a message again, and loses nothing, when more than a small setting of it came or went", async () => {
    const large = { cache_control: { type: "ephemeral", note: "x".repeat(80) } };
    const nested = (settings: Record<string, unknown>) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: long("found"), ...settings }] }] });
    for (const [before, after, words] of [[user(long("one"), large), user(long("one")), long("one")], [nested(MARK), nested({}), long("found")]] as const) {
      const requests = [request([before]), request([after, assistant(long("two"))])];
      const { text, calls } = await run(requests);
      requests.forEach((body, i) => expect(readBack(text, calls[i]!).equals(body)).toBe(true));
      expect(count(text, words)).toBe(2);
    }
  });

  it("adds a changed system prompt, tool list and old message at the end with the number of the call, and keeps the old text", async () => {
    const tools = [{ name: "look", description: long("looks at a plant"), input_schema: { type: "object" } }];
    const more = [...tools, { name: "water", description: long("waters a plant"), input_schema: { type: "object" } }];
    const requests = [
      request(second, { tools }),
      request([user(long("changed one")), ...second.slice(1)], { tools: more, system: long("A new rule.") }),
      request([user(long("changed one")), ...second.slice(1)], { tools: more, system: long("A new rule.") }),
    ];
    const { text, calls, value } = await run(requests);
    requests.forEach((body, i) => expect(readBack(text, calls[i]!).equals(body)).toBe(true));
    expect(value.messages.slice(0, 3)).toEqual(second);
    expect(value.messages.slice(3).map((m) => String(m.name).replace(/ \S+$/, ""))).toEqual(["changed at call 2: system", "changed at call 2: tools", "changed at call 2: message"]);
    // Only the new tool is added, once.
    expect(count(text, long("looks at a plant"))).toBe(1);
    expect(count(text, long("waters a plant"))).toBe(1);
  });

  it("keeps the old text of a compacted history and adds the summary", async () => {
    const compacted = [user(long("summary")), third.at(-1)!];
    const requests = [request(third), request(compacted), request([...compacted, assistant(long("after"))])];
    const { text, calls, value } = await run(requests);
    requests.forEach((body, i) => expect(readBack(text, calls[i]!).equals(body)).toBe(true));
    expect(value.messages.slice(0, third.length)).toEqual(third);
    expect(count(text, long("summary"))).toBe(1);
    expect(count(text, long("after"))).toBe(1);
  });

  it("keeps key order, spaces and escapes, also where a copy ends inside a character", async () => {
    // é and è share their first byte: a copy that grows byte by byte would end between the two bytes.
    const escaped = String.raw`caf\u00e9 \n \" `.repeat(20);
    const body = (end: string) => Buffer.from(`{ "messages" : [ { "content" : "${escaped}é${"x".repeat(80)}${end}", "role" : "user" } ] ,\n "model":"m" }`);
    const requests = [body("é"), body("è")];
    const { text, calls } = await run(requests);
    requests.forEach((b, i) => {
      expect(readBack(text, calls[i]!).equals(b)).toBe(true);
      expect(whole(calls[i]!, b)).toBe(false);
    });
  });

  it("returns null for a request without a list of messages", async () => {
    for (const body of ['{"model":"m","prompt":"x"}', '{"messages":"x"}', "not json", '{"messages":[', '["messages"]']) {
      const c = new Conversation();
      expect(await c.add(Buffer.from(body), 1)).toBeNull();
      expect(c.text.length).toBe(0);
    }
  });

  it("stores the whole request when the ranges do not give it back, and nothing for bytes that are not text", () => {
    const body = request(first);
    expect(provenRanges(Buffer.from("other text"), [[0, 5]], body)).toBe(JSON.stringify([body.toString()]));
    expect(provenRanges(Buffer.alloc(0), [], Buffer.from([0x7b, 0xff, 0x7d]))).toBeNull();
  });

  it("adds a request of new messages only after the answer it goes on from, or says that the earlier part is missing", async () => {
    const item = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    const answer = Buffer.from(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "output_text", text: long("answer") }] }));
    const bodies = [request([item("ok")], {}, "input"), request([item("ok")], { previous_response_id: "r1" }, "input"), request([item("ok")], { previous_response_id: "r9" }, "input")];
    const c = new Conversation();
    const calls = [(await c.add(bodies[0]!, 1))!, (await c.add(bodies[1]!, 2, [answer]))!, (await c.add(bodies[2]!, 3, null))!];
    const value = JSON.parse(`${c.text.toString()}]}`) as { input: Record<string, unknown>[] };
    expect(value.input).toEqual([item("ok"), JSON.parse(answer.toString()), item("ok"), { role: "system", name: "earlier part not received at call 3", content: [] }, item("ok")]);
    bodies.forEach((body, i) => expect(readBack(c.text, calls[i]!).equals(body)).toBe(true));
    // The answer comes again with a later whole request: it is there.
    const length = c.text.length;
    const later = await Conversation.open(Buffer.from(c.text));
    await later.add(request([item("ok"), JSON.parse(answer.toString()) as unknown, item("ok")], {}, "input"), 4);
    expect(later.text.length).toBe(length);
  });

  it("lets other work run while it takes a large request", async () => {
    const large = request(Array.from({ length: 4000 }, (_, i) => user(long(`message ${i}`))));
    let turns = 0;
    let busy = true;
    const tick = () => busy && (turns++, setImmediate(tick));
    setImmediate(tick);
    const c = new Conversation();
    await c.add(large, 1);
    const added = turns;
    await Conversation.open(Buffer.from(c.text));
    busy = false;
    expect(added).toBeGreaterThan(1);
    expect(turns).toBeGreaterThan(added + 1);
  });
});
