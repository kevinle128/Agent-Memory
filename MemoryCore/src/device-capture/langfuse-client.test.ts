/**
 * The read side of a team's Langfuse, over a local HTTP server.
 */
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askRecords, langfuseAddress, langfuseProject, listCalls, readCall, readCallRecord, readCallRecords, readConversation, LangfuseError } from "./langfuse-client.js";
import { fakeLangfuse, sendJson, type FakeRequest } from "./test-support.js";

const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.close();
});

async function server(answer: (req: FakeRequest, res: ServerResponse) => void) {
  const s = await fakeLangfuse(answer);
  servers.push(s);
  return { ...s, cfg: { host: s.url, publicKey: "pk-test", secretKey: "sk-very-secret" } };
}

const failure = async (run: () => Promise<unknown>): Promise<LangfuseError> => {
  try {
    await run();
  } catch (e) {
    return e as LangfuseError;
  }
  throw new Error("no failure");
};

describe("the address of a Langfuse", () => {
  it("takes http and https, keeps a path and drops the trailing slash", () => {
    expect(langfuseAddress("http://langfuse-web.langfuse.svc:3000/")).toBe("http://langfuse-web.langfuse.svc:3000");
    expect(langfuseAddress(" https://cloud.example/tools/langfuse// ")).toBe("https://cloud.example/tools/langfuse");
  });

  it.each(["", "langfuse.local", "ftp://x.example", "https://user:pw@x.example", "https://x.example/?a=1", "https://x.example/#f", "https://x.example/?"])("refuses %j", async (address) => {
    const e = await failure(async () => langfuseAddress(address));
    expect(e.code).toBe("LANGFUSE_ADDRESS_INVALID");
    expect(e.message).not.toContain("x.example");
  });
});

describe("the project of the keys", () => {
  it("asks with the two keys and returns the name", async () => {
    const s = await server((_req, res) => sendJson(res, { data: [{ id: "p1", name: "Project A" }] }));
    expect(await langfuseProject({ ...s.cfg, host: `${s.url}/` })).toEqual({ name: "Project A" });
    expect(s.requests).toMatchObject([{ method: "GET", path: "/api/public/projects", authorization: `Basic ${Buffer.from("pk-test:sk-very-secret").toString("base64")}` }]);
  });

  it.each([
    ["401", "LANGFUSE_KEYS_REFUSED", (res: ServerResponse) => sendJson(res, { message: "no sk-very-secret" }, 401)],
    ["403", "LANGFUSE_KEYS_REFUSED", (res: ServerResponse) => sendJson(res, {}, 403)],
    ["a redirect", "LANGFUSE_UNREACHABLE", (res: ServerResponse) => void res.writeHead(302, { location: "/api/public/projects?next=1" }).end()],
    ["500", "LANGFUSE_UNREACHABLE", (res: ServerResponse) => sendJson(res, {}, 500)],
    ["an HTML page", "LANGFUSE_UNREACHABLE", (res: ServerResponse) => void res.writeHead(200, { "content-type": "text/html" }).end("<html>sign in</html>")],
    ["JSON of another shape", "LANGFUSE_UNREACHABLE", (res: ServerResponse) => sendJson(res, { data: [] })],
    ["more than 20 MB", "LANGFUSE_UNREACHABLE", (res: ServerResponse) => sendJson(res, { data: [{ name: "x" }], pad: "a".repeat(20 * 1024 * 1024) })],
  ])("reports %s as %s without its address, key or text", async (_name, code, answer) => {
    const s = await server((req, res) => (req.query.has("next") ? sendJson(res, { data: [{ name: "followed" }] }) : answer(res)));
    const e = await failure(() => langfuseProject(s.cfg));
    expect(e.code).toBe(code);
    expect(`${e.message} ${e.stack} ${String(e.cause ?? "")}`).not.toMatch(/sk-very-secret|127\.0\.0\.1|sign in/);
    expect(s.requests).toHaveLength(1);
  });

  it("gives up on a server that does not answer", async () => {
    const s = await server(() => undefined);
    expect((await failure(() => langfuseProject(s.cfg, 50))).code).toBe("LANGFUSE_UNREACHABLE");
  });

  it("reports a server that is not there", async () => {
    const s = await server(() => undefined);
    await s.close();
    servers.length = 0;
    expect((await failure(() => langfuseProject(s.cfg))).code).toBe("LANGFUSE_UNREACHABLE");
  });
});

describe("the calls of a session", () => {
  const observation = {
    id: "obs1", traceId: "trace1", startTime: "2026-12-26T01:00:00.000Z", endTime: "2026-12-26T01:00:02.000Z", model: "claude-x",
    usageDetails: { input: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output: 7, total: 112 },
  };

  it("lists the generations of one session and user, with the next cursor", async () => {
    const s = await server((_req, res) => sendJson(res, { data: [observation, { id: "obs2", traceId: "trace2", startTime: "2026-12-26T00:00:00.000Z" }], meta: { cursor: "next-1" } }));
    const page = await listCalls(s.cfg, { sessionId: "sess 1", userId: "user-1", fromStartTime: "2026-12-20T00:00:00.000Z", cursor: "c0" });
    expect(page).toEqual({
      calls: [
        { id: "obs1", trace_id: "trace1", started_at: "2026-12-26T01:00:00.000Z", ended_at: "2026-12-26T01:00:02.000Z", model: "claude-x", input_tokens: 105, output_tokens: 7 },
        { id: "obs2", trace_id: "trace2", started_at: "2026-12-26T00:00:00.000Z", ended_at: "2026-12-26T00:00:00.000Z", model: "", input_tokens: 0, output_tokens: 0 },
      ],
      cursor: "next-1",
    });
    expect(s.requests[0]!.path).toBe("/api/public/v2/observations");
    expect(Object.fromEntries(s.requests[0]!.query)).toEqual({
      type: "GENERATION", fields: "core,basic,usage,model,metadata", sessionId: "sess 1", userId: "user-1",
      fromStartTime: "2026-12-20T00:00:00.000Z", limit: "100", cursor: "c0",
    });
  });

  // Langfuse keeps both copies of an observation that was sent again until it merges its tables.
  it("gives a call that was sent again once, at its first place, as the copy that ended later", async () => {
    const early = { ...observation, endTime: "2026-12-26T01:00:01.000Z", usageDetails: {} };
    const other = { id: "obs2", traceId: "trace1", startTime: "2026-12-26T00:00:00.000Z" };
    for (const copies of [[early, other, observation], [observation, other, early]]) {
      const s = await server((_req, res) => sendJson(res, { data: copies, meta: {} }));
      const { calls } = await listCalls(s.cfg, { sessionId: "s", userId: "u", fromStartTime: "2026-12-20T00:00:00.000Z" });
      expect(calls.map((c) => [c.id, c.ended_at, c.output_tokens])).toEqual([["obs1", observation.endTime, 7], ["obs2", other.startTime, 0]]);
    }
  });

  it("has no next cursor on the last page", async () => {
    const s = await server((_req, res) => sendJson(res, { data: [], meta: {} }));
    expect(await listCalls(s.cfg, { sessionId: "s", userId: "u", fromStartTime: "2026-12-20T00:00:00.000Z" })).toEqual({ calls: [], cursor: null });
    expect(s.requests[0]!.query.has("cursor")).toBe(false);
  });

  it("reads the input and output of one call, and says when the export cut it", async () => {
    let metadata: unknown = { cut: "true" };
    const s = await server((_req, res) => sendJson(res, { data: [{ id: "obs1", traceId: "trace1", input: '{"a":1}', output: "data: x", metadata }], meta: {} }));
    expect(await readCall(s.cfg, { traceId: "trace1", id: "obs1" })).toEqual({ id: "obs1", traceId: "trace1", request: '{"a":1}', response: "data: x", cut: true });
    expect(Object.fromEntries(s.requests[0]!.query)).toEqual({
      type: "GENERATION", fields: "core,io,metadata", traceId: "trace1",
      filter: JSON.stringify([{ type: "string", column: "id", operator: "=", value: "obs1" }]),
    });
    metadata = {};
    expect(await readCall(s.cfg, { traceId: "trace1", id: "obs1" })).toMatchObject({ cut: false });
  });

  it("gives null for a call that Langfuse does not have", async () => {
    const s = await server((_req, res) => sendJson(res, { data: [], meta: {} }));
    expect(await readCall(s.cfg, { traceId: "t", id: "o" })).toBeNull();
  });
});

// Langfuse ends a page after a time limit: the answer is then short or empty, and its cursor says that it is not finished.
describe("a record behind an unfinished answer", () => {
  const record = { id: "obs1", traceId: "trace1", input: "the request", output: "the response", metadata: { call: 3, conversation: "conv", sha256: "h", cursor: 3 } };
  const paged = (pages: Record<string, unknown>[][]) => server((req, res) => {
    const at = Number(req.query.get("cursor") ?? 0);
    sendJson(res, { data: pages[at] ?? [], meta: at + 1 < pages.length ? { cursor: String(at + 1) } : {} });
  });

  it.each([
    ["the request and response of a call", readCall, { request: "the request", response: "the response" }],
    ["the record of a call", readCallRecord, { n: 3, ranges: "the request", answer: "the response" }],
    ["the record of a conversation", readConversation, { cursor: 3 }],
  ])("is found: %s", async (_name, read, expected) => {
    const s = await paged([[], [], [record]]);
    expect(await read(s.cfg, { traceId: "trace1", id: "obs1" })).toMatchObject(expected);
    expect(s.requests.map((r) => r.query.get("cursor"))).toEqual([null, "1", "2"]);
  });

  it("is waited for as long as Langfuse works on a page, in the question about records", async () => {
    // No real time passes: when the stand-in has worked for 45 s, each time limit below that is over.
    const limits: [number, AbortController][] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const limit = new AbortController();
      limits.push([ms, limit]);
      return limit.signal;
    });
    const s = await server((_req, res) => {
      for (const [ms, limit] of limits) if (ms <= 45_000) limit.abort();
      sendJson(res, { data: [record], meta: {} });
    });
    expect(await askRecords(s.cfg, ["obs1"], "2026-12-20T00:00:00.000Z", "2026-12-28T00:00:00.000Z")).toEqual([{ id: "obs1", traceId: "trace1", metadata: record.metadata }]);
  });

  it("is read as the copy that ended later", async () => {
    const s = await paged([[{ ...record, endTime: "2026-12-26T01:00:01.000Z", output: "the early response" }], [{ ...record, endTime: "2026-12-26T01:00:02.000Z" }]]);
    expect(await readCall(s.cfg, { traceId: "trace1", id: "obs1" })).toMatchObject({ response: "the response" });
  });

  it("comes with its group in the order of the calls, from every page, and only of its own trace", async () => {
    const early = { ...record, endTime: "2026-12-26T01:00:01.000Z", output: "the early response" };
    const late = { ...record, endTime: "2026-12-26T01:00:02.000Z" };
    const second = { ...record, id: "obs2", traceId: "trace2", metadata: { call: 4 } };
    const stranger = { ...record, id: "obs3", traceId: "another-trace" };
    const s = await paged([[early, stranger], [], [second, late]]);
    const calls = [{ traceId: "trace2", id: "obs2" }, { traceId: "trace1", id: "obs1" }, { traceId: "trace3", id: "obs3" }];
    const found = await readCallRecords(s.cfg, calls, "2026-12-20T00:00:00.000Z", "2026-12-28T00:00:00.000Z");
    expect(found.map((r) => r && [r.id, r.n, r.answer])).toEqual([["obs2", 4, "the response"], ["obs1", 3, "the response"], null]);
    expect(s.requests).toHaveLength(3);
    expect(Object.fromEntries(s.requests[0]!.query)).toEqual({
      type: "GENERATION", fields: "core,io,metadata", limit: "1000", fromStartTime: "2026-12-20T00:00:00.000Z", toStartTime: "2026-12-28T00:00:00.000Z",
      filter: JSON.stringify([{ type: "stringOptions", column: "id", operator: "any of", value: ["obs2", "obs1", "obs3"] }]),
    });
  });
});
