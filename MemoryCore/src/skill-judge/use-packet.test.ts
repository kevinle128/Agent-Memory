/** The packet of one use, built from what Core captured: from its rows, or from the Langfuse of the team. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LangfuseConnection } from "../device-capture/langfuse-client.js";
import { turnSpans } from "../device-capture/langfuse-trace.js";
import { DeviceCaptureService, type CaptureRow, type CaptureTurnMark } from "../device-capture/service.js";
import { DeviceCaptureStore, captureDbPath, type StoredSkillLoad, type TurnRecord } from "../device-capture/store.js";
import { fakeLangfuse, httpRequest, httpResponse, sendJson, sessionTurnsOfTeam, sse, type FakeRequest } from "../device-capture/test-support.js";
import type { SessionItem } from "../skill-suggestions/worker.js";
import { parseAnswer } from "./parse.js";
import { buildUsePacket, type UsePacket } from "./use-packet.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

// ── capture ──

type Block = Record<string, unknown>;
interface Exchange {
  messages: unknown[];
  reply: Block[];
}
type Tool = "claude" | "codex" | "agy";

/** The rows of the exchanges of a turn, as the recorder keeps them. */
function rowsOf(tool: Tool, exchanges: any[]): CaptureRow[] {
  return exchanges.flatMap((x, i) => {
    let req: Buffer;
    let res: Buffer;
    if (tool === "claude") {
      req = httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 4096, messages: x.messages }, x.headers);
      res = httpResponse(200, JSON.stringify({ content: x.reply }), { type: "application/json" });
    } else if (tool === "codex") {
      req = httpRequest("/backend-api/codex/responses", { model: "gpt", input: x.input });
      res = httpResponse(200, sse(...x.output.map((item: unknown) => ({ type: "response.output_item.done", item })), { type: "response.completed", response: { id: "r" } }));
    } else {
      req = httpRequest("/v1internal:streamGenerateContent?alt=sse", { request: { contents: x.contents } });
      res = httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts: x.reply } }] } }));
    }
    const t = T0 + i * 10;
    return [
      { seq: 0, t, kind: "req", ex: `e${i}`, tool, raw: req.toString("base64") },
      { seq: 0, t: t + 5, kind: "res", ex: `e${i}`, tool, raw: res.toString("base64") },
    ];
  });
}

/** One captured turn in a real store: the turn, its stored loads and its items as the session search has them. */
async function capture(exchanges: any[], tool: Tool = "claude") {
  const dir = mkdtempSync(path.join(tmpdir(), "use-packet-"));
  const store = new DeviceCaptureStore(captureDbPath(path.join(dir, "metadata.db")), { sessionsFile: true });
  store.init();
  store.enableSkillLoads(T0 - 1000);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  const service = new DeviceCaptureService({
    store,
    sink: { upsert: async () => undefined, deleteIds: async () => undefined },
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    afterL0: async () => undefined,
    now: () => T0 + 100_000,
    log: { info: () => undefined, warn: () => undefined },
  });
  const rows = rowsOf(tool, exchanges).map((r, i) => ({ ...r, seq: i + 1, agent: "ag1", pid: null }));
  await service.ingest({ deviceId: "dev-a", userId: "user-a" }, {
    batch_id: "b1", stream_id: "s1", from_seq: 1, to_seq: rows.length, rows,
    turns: [{ turn_id: "t1", session_id: "sess-1", tool: tool as CaptureTurnMark["tool"], key: { agent: "ag1", pid: null }, end_seq: rows.length, ended_at: T0 + 50_000, injected: null }],
  });
  await service.settle();
  const turn = store.turnsOf("user-a", 1, 0, { turnId: "t1" })[0]!;
  const loads = store.skillLoadsOfSession("user-a", "team-1", "sess-1", await sessionTurnsOfTeam(store, "user-a", "team-1", "sess-1"));
  const stream = `${turn.deviceId}/${turn.streamId}`;
  const items: SessionItem[] = store.itemsOf(turn).map((item) => ({ ...item, call: `${stream}/${item.id.split(".")[0]}`, key: `${stream}/${item.id}`, turn: turn.turnId }));
  const stored = await store.rowsOfTurn(turn, turn.startSeq);
  return { turn, loads, items, rows: stored, stream };
}
type Captured = Awaited<ReturnType<typeof capture>>;

const build = (c: Captured, use: StoredSkillLoad, over: Partial<Parameters<typeof buildUsePacket>[0]> = {}) =>
  buildUsePacket({ use, items: c.items, loads: c.loads, rowsForTurn: async () => c.rows, langfuse: null, ...over });

function made(p: UsePacket) {
  if (p.state !== "packet") throw new Error(`no packet: ${p.state} ${p.reason}`);
  return p;
}
const skillBlock = (p: UsePacket) => /<skill name="[^"]*">\n([\s\S]*?)\n<\/skill>/.exec(made(p).text)![1];

// ── a fake Langfuse that answers with what the export really sends ──

async function exported(turn: TurnRecord, rows: CaptureRow[]) {
  const groups = new Map<string, CaptureRow[]>();
  for (const r of rows) if (r.ex) (groups.get(r.ex) ?? groups.set(r.ex, []).get(r.ex)!).push(r);
  const out: Record<string, unknown>[] = [];
  for await (const { json, root } of turnSpans(turn, [...groups.values()])) {
    if (root) continue;
    const span = JSON.parse(json);
    const attr = (name: string) => span.attributes.find((a: any) => a.key === name)?.value.stringValue;
    const time = (nano: string) => new Date(Number(BigInt(nano) / 1_000_000n)).toISOString();
    out.push({
      id: span.spanId, traceId: span.traceId, startTime: time(span.startTimeUnixNano), endTime: time(span.endTimeUnixNano),
      input: attr("langfuse.observation.input"), output: attr("langfuse.observation.output"), metadata: {},
    });
  }
  return out;
}

async function langfuse(answer: (req: FakeRequest, res: ServerResponse) => void): Promise<LangfuseConnection & { requests: FakeRequest[] }> {
  const server = await fakeLangfuse(answer);
  cleanup.push(() => server.close());
  return { host: server.url, publicKey: "pk-test", secretKey: "sk-test", requests: server.requests };
}

/** Serves the observations of one trace, by id when the query filters on it, `page` of them at a time. */
const serving = (observations: Record<string, unknown>[], page = 100) =>
  langfuse((req, res) => {
    const id = req.query.has("filter") ? JSON.parse(req.query.get("filter")!)[0].value : undefined;
    const all = observations.filter((o) => o.traceId === req.query.get("traceId") && (!id || o.id === id));
    const at = Number(req.query.get("cursor") ?? 0);
    sendJson(res, { data: all.slice(at, at + page), meta: at + page < all.length ? { cursor: String(at + page) } : {} });
  });

// ── parity with the benchmark ──

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const stored = (name: string, file: string) => readFileSync(`${fixtures}${name}.${file}`, "utf8");

/** The exchanges that give the items of an exported session. */
function exchangesOf(items: any[]): Exchange[] {
  const out: Exchange[] = [];
  let user: Block[] = [];
  let reply: Block[] = [];
  let results: Block[] = [];
  let before: Block[] | undefined;
  const flush = () => {
    out.push({ messages: [...(before ? [{ role: "assistant", content: before }] : []), { role: "user", content: user }], reply });
    before = reply.length ? reply : [{ type: "text", text: "" }];
    user = results;
    results = [];
    reply = [];
  };
  for (const item of items) {
    if (item.type === "user_message") {
      if (reply.length) flush();
      user.push({ type: "text", text: item.text });
    } else {
      // A tool call ends its reply: its result goes up with the next request.
      if (reply.some((b) => b.type === "tool_use")) flush();
      if (item.type === "assistant_message") reply.push({ type: "text", text: item.text });
      else {
        reply.push({ type: "tool_use", id: item.call_id, name: item.name, input: item.args });
        results.push({ type: "tool_result", tool_use_id: item.call_id, content: item.result });
      }
    }
  }
  flush();
  return out;
}

const CASES: Record<string, string[]> = {
  "short-task": ["release-notes"],
  "body-load": ["deploy-page"],
  "read-load": ["release-notes"],
  "slash-command": ["deploy-page"],
  "two-skills": ["release-notes", "deploy-page"],
  secret: ["deploy-page"],
  "over-limit-before-load": ["release-notes"],
};
const uses = Object.entries(CASES).flatMap(([name, skills]) => skills.map((skill) => [name, skill] as const));

async function parity(name: string, skill: string) {
  const file = `${name}.${skill}`;
  const input = JSON.parse(stored(file, "input.json"));
  // The items of a case with two skills are in the input of each of them.
  const c = await capture(exchangesOf(input.items));
  const use = c.loads.find((l) => l.load.name === skill)!;
  return { c, use, file };
}

/** The same bytes, the same steps, and for each line id the same type of item at the same place in `bodies`. */
function expectParity(p: ReturnType<typeof made>, file: string, pairs: Record<string, string>) {
  const want = JSON.parse(stored(file, "packet.meta.json"));
  expect(p.text).toBe(stored(file, "packet.txt"));
  const paired = (id: string) => pairs[id]!;
  expect(p.meta).toEqual({
    lines: Object.fromEntries(Object.entries<string>(want.lines).map(([line, id]) => [line, paired(id)])),
    items: Object.fromEntries(Object.entries(want.items).map(([id, type]) => [paired(id), type])),
    bodies: want.bodies.map(paired),
    steps: want.steps,
    masked: want.masked,
  });
  expect(new Set(Object.values(p.meta.lines)).size).toBe(Object.keys(p.meta.lines).length);
}

const PAIRS = JSON.parse(readFileSync(`${fixtures}core-ids.json`, "utf8")) as Record<string, Record<string, string>>;

describe("the packet of a use has the bytes of the benchmark", () => {
  it.each(uses)("from the rows: %s, %s", async (name, skill) => {
    const { c, use, file } = await parity(name, skill);
    const p = made(await build(c, use));
    expectParity(p, file, PAIRS[name]!);
    // Each paired item holds what its item in the export holds; a body is not a stored item.
    for (const item of JSON.parse(stored(file, "input.json")).items) {
      const core = c.items.find((i) => i.key === PAIRS[name]![item.id]);
      const { id: _id, turn: _turn, ts: _ts, call: _call, key: _key, ...want } = item;
      if (core) expect(core).toMatchObject(want);
      else if (p.meta.items[PAIRS[name]![item.id]!]) expect(p.meta.bodies).toContain(PAIRS[name]![item.id]);
    }
    // Evidence that cites a body leads back to the key of its load.
    expect(Object.keys(p.loadOfBody)).toEqual(expect.arrayContaining(p.meta.bodies));
    for (const key of Object.values(p.loadOfBody)) expect(c.loads.map((l) => `${c.stream}/${l.load.itemKey}`)).toContain(key);
  });

  it("gives other Core work a turn while building the packet", async () => {
    const calls = [skillCall("c1", "notes")];
    const c = await capture([
      exchange([say("go")], calls),
      exchange([result("c1"), say(bodyText("notes", "- one"))], [say("done")], calls),
    ]);
    const immediate = vi.spyOn(globalThis, "setImmediate");
    const clock = vi.spyOn(performance, "now").mockImplementation(() => 51);
    try {
      expect((await build(c, c.loads[0]!)).state).toBe("packet");
      expect(immediate).toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      immediate.mockRestore();
    }
  });

  it.each(uses)("from Langfuse after the rows are gone: %s, %s", async (name, skill) => {
    const { c, use, file } = await parity(name, skill);
    const cfg = await serving(await exported(c.turn, c.rows), 2);
    expectParity(made(await build(c, use, { rowsForTurn: async () => [], langfuse: cfg })), file, PAIRS[name]!);
  });
});

// ── the text of a skill ──

const DIR = "/work/skills";
const bodyText = (name: string, text: string, args = "") => `Base directory for this skill: ${DIR}/${name}\n\n${text}${args ? `\n\nARGUMENTS: ${args}` : ""}`;
const say = (text: string): Block => ({ type: "text", text });
const skillCall = (id: string, skill: string): Block => ({ type: "tool_use", id, name: "Skill", input: { skill } });
const result = (id: string, content = "ok"): Block => ({ type: "tool_result", tool_use_id: id, content });
const exchange = (user: Block[], reply: Block[], before?: Block[]): Exchange => ({
  messages: [...(before ? [{ role: "assistant", content: before }] : []), { role: "user", content: user }],
  reply,
});

const byCall = (c: Captured, callId: string) => c.loads.find((l) => l.load.callId === callId)!;

/** Two calls in one reply: the next request holds both results, then both bodies. */
const oneReply = (a: [string, string, string], b: [string, string, string]) => {
  const calls = [skillCall("c1", a[0]), skillCall("c2", b[0])];
  return [
    exchange([say("go")], calls),
    exchange([result("c1"), result("c2"), say(bodyText(...a)), say(bodyText(...b))], [say("done")], calls),
  ];
};

describe("the request that carried a body", () => {
  it("gives neither of two calls of one reply when the bodies differ in their arguments", async () => {
    const c = await capture(oneReply(["notes", "- one", "v1"], ["notes", "- one", "v2"]));
    expect(c.loads).toHaveLength(2);
    for (const id of ["c1", "c2"]) expect(await build(c, byCall(c, id))).toEqual({ state: "unjudgeable", reason: "no_skill_text" });
  });

  it("gives the text of two calls of one reply when the bodies are equal", async () => {
    const c = await capture(oneReply(["notes", "- one", "v1"], ["notes", "- one", "v1"]));
    for (const l of c.loads) expect(skillBlock(await build(c, l))).toBe("[S1] - one");
  });

  it("gives each of two skills of one reply its own text", async () => {
    const c = await capture(oneReply(["notes", "- one", ""], ["pages", "- two", ""]));
    expect(skillBlock(await build(c, byCall(c, "c1")))).toBe("[S1] - one");
    expect(skillBlock(await build(c, byCall(c, "c2")))).toBe("[S1] - two");
  });

  it("gives each call of a later reply its own text", async () => {
    const first = [skillCall("c1", "notes")];
    const second = [skillCall("c2", "notes")];
    const c = await capture([
      exchange([say("go")], first),
      exchange([result("c1"), say(bodyText("notes", "- one", "v1"))], second, first),
      exchange([result("c2"), say(bodyText("notes", "- one", "v2"))], [say("done")], second),
    ]);
    const p = made(await build(c, byCall(c, "c2")));
    expect(p.text).toContain("ARGUMENTS: v1");
    expect(p.text).toContain("ARGUMENTS: v2");
    expect(Object.values(p.loadOfBody)).toEqual([`${c.stream}/${byCall(c, "c1").load.itemKey}`, `${c.stream}/${byCall(c, "c2").load.itemKey}`]);
  });

  it("keeps the bodies of two slash commands of one request in their order, for the use of either", async () => {
    const c = await capture([exchange([say(bodyText("notes", "- one")), say(bodyText("pages", "- two"))], [say("done")])]);
    for (const l of c.loads) {
      const p = made(await build(c, l));
      expect(p.text.indexOf("skills/notes")).toBeLessThan(p.text.indexOf("skills/pages"));
    }
  });

  it("gives neither of two slash commands of one request when the bodies differ", async () => {
    const c = await capture([exchange([say(bodyText("notes", "- one", "v1")), say(bodyText("notes", "- one", "v2"))], [say("done")])]);
    expect(c.loads).toHaveLength(2);
    expect(await build(c, c.loads[0]!)).toEqual({ state: "unjudgeable", reason: "no_skill_text" });
  });

  it("gives a slash command, a Read and a shell read of one turn three keys, each with its text at its place", async () => {
    const file = (name: string) => `---\nname: ${name}\n---\n# ${name}\n`;
    const reply = [
      { type: "tool_use", id: "c1", name: "Read", input: { file_path: `/work/tools/pages/SKILL.md` } },
      { type: "tool_use", id: "c2", name: "Bash", input: { command: "cat /work/tools/mail/SKILL.md" } },
    ];
    const c = await capture([
      exchange([say("please start"), say(bodyText("notes", "- one"))], reply),
      exchange([result("c1", file("pages").split("\n").map((l, i) => `${i + 1}\t${l}`).join("\n")), result("c2", file("mail"))], [say("done")], reply),
    ]);
    expect(c.loads.map((l) => l.load.how).sort()).toEqual(["body", "read", "read"]);
    expect(new Set(c.loads.map((l) => l.load.itemKey)).size).toBe(3);

    const slash = c.loads.find((l) => l.load.how === "body")!;
    // The typed message and the body of the same request have the same key.
    expect(c.items.map((i) => i.id)).toContain(slash.load.itemKey);
    const p = made(await build(c, slash));
    const ids = Object.values(p.meta.lines);
    expect(ids.slice(0, 2)).toEqual([`${c.stream}/${slash.load.itemKey}`, `${c.stream}/body.${slash.load.itemKey}`]);
    expect(p.meta.bodies).toEqual([ids[1]]);
    expect(p.text).toContain("[t1] USER: please start");
    expect(p.text).toContain("[t2] USER: Base directory for this skill:");
    expect(skillBlock(p)).toBe("[S1] - one");
    const read = (name: string) => build(c, c.loads.find((l) => l.load.name === name)!);
    expect(skillBlock(await read("pages"))).toBe("---\nname: pages\n---\n[S1] # pages");
    expect(skillBlock(await read("mail"))).toBe("---\nname: mail\n---\n[S1] # mail");
  });

  /** One command that prints two skills, and the packet of each of its loads. */
  const printed = async (output: string) => {
    const reply = [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "cat /work/tools/a/SKILL.md /work/tools/b/SKILL.md" } }];
    const c = await capture([exchange([say("go")], reply), exchange([result("c1", output)], [say("done")], reply)]);
    return { c, packets: await Promise.all(c.loads.map((l) => build(c, l))) };
  };
  const stored = (name: string, steps: string[]) => `---\nname: ${name}\n---\n${steps.map((s) => `- ${s}`).join("\n")}\n`;

  it("uses the call of a shell read for the second skill that it printed", async () => {
    const { c, packets } = await printed(stored("a", ["one"]) + stored("b", ["two"]));
    const second = c.loads.findIndex((l) => l.load.itemKey.endsWith("#2"));
    expect(skillBlock(packets[second]!)).toBe("---\nname: b\n---\n[S1] - two");
  });

  it("gives each skill of one command its own text and its own steps", async () => {
    const { packets } = await printed(stored("a", ["one", "two", "three"]) + stored("b", ["four"]));
    expect(packets.map(skillBlock)).toEqual(["---\nname: a\n---\n[S1] - one\n[S2] - two\n[S3] - three", "---\nname: b\n---\n[S1] - four"]);
    expect(packets.map((p) => made(p).meta.steps)).toEqual([["S1", "S2", "S3"], ["S1"]]);
    const broken = JSON.stringify({ goal: "no", follow: "broken", note: "A step was left out.", problem: { step: "S3", text: "left out" }, evidence: ["t1"] });
    expect(parseAnswer(broken, { id: "a", ...made(packets[0]!).meta })).not.toHaveProperty("error");
    expect(parseAnswer(broken, { id: "b", ...made(packets[1]!).meta })).toEqual({ error: "bad_field" });
  });

  it("has only the steps of the own skill when the command printed a second one through a variable", async () => {
    const file = (name: string, step: string) => `---\nname: ${name}\ndescription: Invented.\n---\n- ${step}\n`;
    const reply = [{ type: "tool_use", id: "c1", name: "Bash", input: { command: 'cat /work/tools/a/SKILL.md; f=$(ls /work/tools/b/*.md); cat "$f"' } }];
    const c = await capture([exchange([say("go")], reply), exchange([result("c1", file("a", "one") + file("b", "two"))], [say("done")], reply)]);
    expect(c.loads.map((l) => l.load.name)).toEqual(["a"]);
    const p = await build(c, c.loads[0]!);
    expect(skillBlock(p)).toBe("---\nname: a\ndescription: Invented.\n---\n[S1] - one");
    expect(made(p).meta.steps).toEqual(["S1"]);
  });

  it("has no text for a read that failed", async () => {
    const reply = [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "cat /work/tools/a/SKILL.md" } }];
    const c = await capture([exchange([say("go")], reply), exchange([result("c1", "zsh: command not found: cat\n")], [say("done")], reply)]);
    expect(c.loads).toHaveLength(1);
    expect(await build(c, c.loads[0]!)).toEqual({ state: "unjudgeable", reason: "no_skill_text" });
  });
});

const fixtureExchanges = (name: string) => JSON.parse(readFileSync(new URL(`../device-capture/__fixtures__/skill-loads-${name}.json`, import.meta.url), "utf8")).exchanges;

describe("the text of each kind of load", () => {
  const texts = async (name: Tool) => {
    const c = await capture(fixtureExchanges(name), name);
    const out: [string, string, string | undefined][] = [];
    for (const l of c.loads) {
      const p = await build(c, l);
      out.push([l.load.name, l.load.how, p.state === "packet" ? skillBlock(p) : p.reason]);
    }
    return out;
  };

  it("claude: a slash command, a Skill call, a call without a body, a full and a partial read", async () => {
    expect(await texts("claude")).toEqual([
      ["log-check", "body", "[S1] # Log check\n\nRead the log."],
      ["tools:lint-notes", "skill_call", "no_skill_text"],
      ["release-steps", "body", "[S1] # Release steps\n\n[S2] 1. Tag the build."],
      ["db-notes", "read", "---\nname: db-notes\ndescription: Notes.\n---\n[S1] # Db notes"],
      // Its read was of a part only, and the packet says so.
      ["api-notes", "read", expect.stringMatching(/\[S1\][^]*\n\(The agent read only a part of this skill file\. The rest is not shown\.\)$/)],
    ]);
  });

  it("codex: the output of the print command", async () => {
    const out = await texts("codex");
    expect(out.map(([name, how]) => [name, how])).toEqual([["release-steps", "read"], ["db-notes", "read"], ["api-notes", "read"]]);
    expect(out[0]![2]).toContain("[S1] # Release steps");
  });

  it("agy: the view of the file without its header and line numbers", async () => {
    const out = await texts("agy");
    expect(out.map(([name]) => name)).toEqual(["release-steps", "db-notes"]);
    expect(out[0]![2]).toBe("[S1] ---\nname: release-steps\n---");
  });
});

describe("a use that cannot be judged now", () => {
  const session = async () => {
    const calls = [skillCall("c1", "notes")];
    const c = await capture([exchange([say("go")], calls), exchange([result("c1"), say(bodyText("notes", "- one"))], [say("done")], calls)]);
    return { c, use: c.loads[0]!, gone: { rowsForTurn: async () => [] as CaptureRow[] } };
  };

  it("has no line for its load", async () => {
    const { c, use } = await session();
    expect(await build(c, use, { items: c.items.filter((i) => i.type !== "tool_call") })).toEqual({ state: "unjudgeable", reason: "no_load_line" });
  });

  it("waits when the rows are gone and the team has no Langfuse", async () => {
    const { c, use, gone } = await session();
    expect(await build(c, use, gone)).toEqual({ state: "wait", reason: "langfuse_not_connected" });
  });

  it.each([
    ["is down", (res: ServerResponse) => sendJson(res, {}, 503), "langfuse_unreachable"],
    ["refuses the keys", (res: ServerResponse) => sendJson(res, {}, 401), "langfuse_keys_refused"],
  ])("waits when Langfuse %s", async (_name, answer, reason) => {
    const { c, use, gone } = await session();
    expect(await build(c, use, { ...gone, langfuse: await langfuse((_req, res) => answer(res)) })).toEqual({ state: "wait", reason });
  });

  it("has no text when Langfuse does not have the call, or cut it", async () => {
    const { c, use, gone } = await session();
    const none = { state: "unjudgeable", reason: "no_skill_text" };
    expect(await build(c, use, { ...gone, langfuse: await serving([]) })).toEqual(none);
    const cut = (await exported(c.turn, c.rows)).map((o) => ({ ...o, metadata: { cut: "true" } }));
    expect(await build(c, use, { ...gone, langfuse: await serving(cut) })).toEqual(none);
    const garbled = (await exported(c.turn, c.rows)).map((o) => ({ ...o, input: "not JSON" }));
    expect(await build(c, use, { ...gone, langfuse: await serving(garbled) })).toEqual(none);
  });

  it("asks Langfuse when the body of a request row cannot be read, and waits without one", async () => {
    const { c, use } = await session();
    // The envelope of the row is whole; its JSON ends too soon.
    const rows = c.rows.map((r) =>
      r.kind === "req" && r.t === use.load.ts ? { ...r, raw: httpRequest("/v1/messages", null, {}, Buffer.from('{"messages":[{"role":"us')).toString("base64") } : r,
    );
    const good = made(await build(c, use));
    const repaired = made(await build(c, use, { rowsForTurn: async () => rows, langfuse: await serving(await exported(c.turn, c.rows)) }));
    expect(repaired.text).toBe(good.text);
    expect(repaired.meta).toEqual(good.meta);
    expect(await build(c, use, { rowsForTurn: async () => rows })).toEqual({ state: "wait", reason: "langfuse_not_connected" });
  });

  it("stops reading the calls of a Langfuse that always names a next page", async () => {
    const { c, use, gone } = await session();
    const cfg = await langfuse((_req, res) => sendJson(res, { data: [], meta: { cursor: "again" } }));
    expect(await build(c, use, { ...gone, langfuse: cfg })).toEqual({ state: "wait", reason: "langfuse_unreachable" });
    expect(cfg.requests).toHaveLength(20);
  });

  it("needs the text of each body load of the task", async () => {
    const first = [skillCall("c1", "notes")];
    const second = [skillCall("c2", "pages")];
    const c = await capture([
      exchange([say("go")], first),
      exchange([result("c1"), say(bodyText("notes", "- one"))], second, first),
      exchange([result("c2"), say(bodyText("pages", "- two"))], [say("done")], second),
    ]);
    const without = c.rows.filter((r) => !(r.kind === "req" && r.t === byCall(c, "c2").load.ts));
    expect(await build(c, byCall(c, "c1"), { rowsForTurn: async () => without })).toEqual({ state: "wait", reason: "langfuse_not_connected" });
  });

  it("asks Langfuse for the trace of the turn only", async () => {
    const { c, use, gone } = await session();
    const cfg = await serving(await exported(c.turn, c.rows));
    made(await build(c, use, { ...gone, langfuse: cfg }));
    expect(cfg.requests.length).toBeGreaterThan(0);
    for (const r of cfg.requests) expect(r.query.get("traceId")).toMatch(/^[0-9a-f]{32}$/);
  });
});
