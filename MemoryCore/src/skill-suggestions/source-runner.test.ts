/** The search calls the model of a setting of its own: what is sent, what is logged, and what each fault means for a session. */

import { describe, expect, it } from "vitest";
import { DEFAULT_LLM_CALL_LOG_CONFIG } from "../core/report/llm-call-recorder.js";
import type { LlmCallRecord } from "../core/report/llm-call-types.js";
import { ask, CallError, DownError, WaitError, type ModelStep } from "./model.js";
import { nameAnswer, providers, running, scripted, splitByQuestion, SUMMARY } from "./run-test-support.js";
import { sourceRunner } from "./source-runner.js";

const KEY = "invented-key-4821";
const SYSTEM = "system words of the invented split";
const USER = "user words of the invented history";
const ANSWER = "answer words of the invented model";
const BASE = "https://models.example.com/api";
const SECRET = new RegExp([KEY, SYSTEM, USER, ANSWER, "models.example.com"].join("|"));

/** The time of a call as the server config sets it, other than the 120 s of an unset config. */
const CONFIGURED_MS = 300_000;
const SETTING = { source: { base_url: BASE, api_key: KEY, source_provider: "other", source_formats: ["anthropic-messages"] }, model: "model-a", level: "medium" };

/** A reply of the Messages API without a stream; the stream is the matter of the caller of the source. */
const reply = (text: string, stop = "end_turn") => JSON.stringify({ stop_reason: stop, content: [{ type: "text", text }], usage: { input_tokens: 100, output_tokens: 50 } });
type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

/** The runner over a fake source, with the call log it writes. */
function source(answer: (sent: Sent) => Response | Error) {
  const sent: Sent[] = [];
  const rows: LlmCallRecord[] = [];
  const lines: string[] = [];
  const llm = sourceRunner(
    SETTING,
    { info: (line) => void lines.push(line) },
    { config: DEFAULT_LLM_CALL_LOG_CONFIG, getStore: () => ({ insertLlmCall: (row) => void rows.push(row) }), getInstanceId: () => "instance-1" },
    CONFIGURED_MS,
    (async (url: unknown, init?: RequestInit) => {
      const request = { url: String(url), headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) as Record<string, unknown> };
      sent.push(request);
      const out = answer(request);
      if (out instanceof Error) throw out;
      return out;
    }) as typeof fetch,
  );
  const call = (step: ModelStep = "split", timeoutMs?: number) => ask({ llm, provider: "model" }, step, { systemPrompt: SYSTEM, prompt: USER, ...(timeoutMs ? { timeoutMs } : {}) });
  return { llm, call, sent, rows, lines };
}

const status = (code: number, body: unknown = "", headers: Record<string, string> = {}) => () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: code, headers });
const failure = (call: Promise<string>) => call.then(() => expect.unreachable("the call did not fail"), (e: unknown) => e as CallError);
const classOf = (e: CallError) => (e instanceof DownError ? "down" : e instanceof WaitError ? "wait" : "try");

describe("the call to the model of the setting", () => {
  it("goes to the source with its key, model and level and with 32,768 tokens of output", async () => {
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms: number) => (timeouts.push(ms), real(ms));
    try {
      const { llm, call, sent } = source(() => new Response(reply(ANSWER)));
      expect(llm.modelName).toBe("model-a");
      await expect(call("split", 290_000)).resolves.toBe(ANSWER);
      await call("summary");
      await call("name");
      expect(sent[0]).toEqual({
        url: `${BASE}/v1/messages`,
        headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: { model: "model-a", max_tokens: 32_768, system: SYSTEM, messages: [{ role: "user", content: USER }], output_config: { effort: "medium" }, stream: true },
      });
      // A call that names no time of its own gets the configured one.
      expect(timeouts).toEqual([290_000, CONFIGURED_MS, CONFIGURED_MS]);
    } finally {
      AbortSignal.timeout = real;
    }
  });
});

const CREDIT = { error: { message: `Your credit balance is too low ${USER}` } };
const REFUSED = { error: { message: `invalid x-api-key ${KEY}` } };

describe("a fault of the source", () => {
  it.each<[string, () => Response | Error, "wait" | "down" | "try", string]>([
    ["a refused key", status(401), "wait", "model_call_failed status=401"],
    ["no payment", status(402), "wait", "provider_quota status=402"],
    ["no permission", status(403), "wait", "model_call_failed status=403"],
    ["an unknown model", status(404), "wait", "model_call_failed status=404"],
    ["a rate limit", status(429), "wait", "provider_quota kind=rate_limit status=429"],
    ["a used-up quota with a 429", status(429, CREDIT), "wait", "provider_quota status=429"],
    ["a used-up credit", status(400, CREDIT), "wait", "provider_quota status=400"],
    ["a 503 about credit", status(503, CREDIT), "wait", "provider_quota status=503"],
    ["a 529 about a refused key", status(529, REFUSED), "wait", "model_call_failed status=529"],
    ["a server error", status(500), "down", "model_call_failed status=500"],
    ["a 503", status(503), "down", "model_call_failed status=503"],
    ["an overload", status(529), "down", "model_call_failed status=529"],
    ["no answer in time", () => Object.assign(new Error(USER), { name: "TimeoutError" }), "down", "model_timeout"],
    ["no network", () => new TypeError("fetch failed"), "down", "model_call_failed"],
    ["a stream that ends too early", () => new Response(`data: ${JSON.stringify({ type: "message_start", message: {} })}\n\n`), "down", "model_call_failed status=200"],
    ["a refused level", status(400, { error: { message: "output_config.effort: not allowed" } }), "try", "model_call_failed status=400"],
    ["another 4xx", status(400, { error: { message: `bad field ${USER}` } }), "try", "model_call_failed status=400"],
    ["a reply with a wrong shape", () => new Response(JSON.stringify({ content: ANSWER })), "try", "model_call_failed status=200"],
  ])("classes %s", async (_name, answer, kind, reason) => {
    const { call, rows } = source(answer);
    const error = await failure(call());
    expect([classOf(error), error.message]).toEqual([kind, `${reason} provider=model step=split`]);
    expect(JSON.stringify([error.message, rows])).not.toMatch(SECRET);
  });

  it.each<[string, () => Response, number]>([
    ["a rate limit that names it in a header", status(429, "", { "retry-after": "7" }), 7_000],
    ["a 503 that names when it resets", status(503, "Unavailable (reset after 30s)"), 30_000],
  ])("keeps the wait of %s", async (_name, answer, waitMs) => {
    await expect(failure(source(answer).call())).resolves.toMatchObject({ waitMs });
  });

  it.each<[string, () => Response]>([
    ["cut", () => new Response(reply(ANSWER, "max_tokens"))],
    ["refused", () => new Response(reply(ANSWER, "refusal"))],
    ["empty", () => new Response(reply(" "))],
    ["no reply at all", () => new Response(`<html>${ANSWER}</html>`)],
  ])("gives an answer that is %s to the step as one that cannot be read", async (_name, answer) => {
    await expect(source(answer).call()).resolves.toBe("");
  });

  it("names the small call of the work_kind sentences apart in the row and in the server log", async () => {
    const good = source(() => new Response(reply(ANSWER)));
    await good.call("work_kind");
    expect(good.lines).toEqual([expect.stringMatching(/^\[skill-suggestions\] call=skill-suggestion-work-kind model=model-a /)]);
    const bad = source(status(429, CREDIT));
    await failure(bad.call("work_kind"));
    expect(bad.rows).toEqual([expect.objectContaining({ stage: "skill-suggestion-work-kind" })]);
  });

  it("writes one row for a failed call, with its owner, the status and the kind, and no text", async () => {
    const { llm, rows } = source(status(429, CREDIT));
    const owner = { userId: "user-a", sessionId: "sess-1", llmCall: { teamId: "team-1" } };
    await failure(ask({ llm, provider: "model", owner }, "summary", { systemPrompt: SYSTEM, prompt: USER }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: "skill-suggestion-summary", model: "model-a", outcome: "error", http_status: 429, instance_id: "instance-1" });
    expect(rows[0]).toMatchObject({ team_id: "team-1", user_id: "user-a", session_id: "sess-1" });
    expect(rows[0]!.error_message).toContain("quota_exhausted");
    expect(JSON.stringify(rows)).not.toMatch(SECRET);
  });
});

describe("the line in the server log", () => {
  const usage = { input_tokens: 100, output_tokens: 50, output_tokens_details: { thinking_tokens: 40 } };
  const answered = (stop: string, counts: unknown = usage) => () => new Response(JSON.stringify({ stop_reason: stop, content: [{ type: "text", text: ANSWER }], usage: counts }));
  const LINE = /^\[skill-suggestions\] call=skill-suggestion-summary model=model-a ms=\d+/;

  it("is the one thing that is written of a good call, with its name, model, time and tokens", async () => {
    const { call, lines, rows } = source(answered("end_turn"));
    await call("summary");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`${LINE.source} tokens_in=100 tokens_out=50 tokens_thinking=40$`));
    expect(rows).toEqual([]);
    expect(lines.join("\n")).not.toMatch(SECRET);
  });

  it("has the kind too for a cut answer, which is paid for", async () => {
    const { call, lines, rows } = source(answered("max_tokens"));
    await call("summary");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`${LINE.source} tokens_in=100 tokens_out=50 tokens_thinking=40 kind=cut$`));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify([lines, rows])).not.toMatch(SECRET);
  });

  it("leaves out a count that the source does not report", async () => {
    const { call, lines } = source(answered("end_turn", { output_tokens: 5 }));
    await call("summary");
    expect(lines[0]).toMatch(new RegExp(`${LINE.source} tokens_out=5$`));
  });

  it("is not written for a failed call without a count", async () => {
    const { call, lines } = source(status(429));
    await failure(call("summary"));
    expect(lines).toEqual([]);
  });
});

describe("a session and the source", () => {
  it.each([
    ["a 503 about credit", CREDIT],
    ["a 503 about a refused key", REFUSED],
  ])("waits without a try for %s, also while the small test call is answered", async (_name, body) => {
    const { llm, sent } = source((request) =>
      JSON.stringify(request.body.messages).includes("answer OK") ? new Response(reply("OK")) : new Response(JSON.stringify(body), { status: 503 }),
    );
    const h = running({ llm, calls: [], of: () => [] }, providers());
    await h.turns([["fix the failing build", 1]]);
    for (let i = 0; i < 6; i++) await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0 });
    expect(sent.length).toBeGreaterThan(8);
  });

  it("asks three times for a cut answer and then fails, as for an answer that cannot be read", async () => {
    const { llm, sent } = source(() => new Response(reply(splitByQuestion("[t1] USER: x"), "max_tokens")));
    const h = running({ llm, calls: [], of: () => [] }, providers());
    await h.turns([["fix the failing build", 1]]);
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason: "model_output_invalid provider=openai step=split" });
    expect(sent).toHaveLength(3);
    expect(sent.map((request) => request.body.max_tokens)).toEqual([32_768, 32_768, 32_768]);
  });
});

describe("the time of each call of a run", () => {
  it("is its own for the split and the configured one for a summary and a name", async () => {
    const made = new WeakMap<AbortSignal, number>();
    const real = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms: number) => {
      const signal = real(ms);
      made.set(signal, ms);
      return signal;
    };
    try {
      const times: [step: string, ms: number | undefined][] = [];
      const llm = sourceRunner(
        SETTING,
        { info: () => {} },
        { config: DEFAULT_LLM_CALL_LOG_CONFIG, getStore: () => undefined, getInstanceId: () => "instance-1" },
        CONFIGURED_MS,
        (async (_url: unknown, init?: RequestInit) => {
          const { system, messages } = JSON.parse(String(init!.body)) as { system: string; messages: { content: string }[] };
          const step = system.startsWith("You split") ? "split" : system.startsWith("You summarize") ? "summary" : "name";
          times.push([step, made.get(init!.signal!)]);
          const text = step === "split" ? splitByQuestion(messages[0]!.content) : step === "summary" ? JSON.stringify({ summary: SUMMARY }) : nameAnswer("fix-build");
          return new Response(reply(text));
        }) as typeof fetch,
      );
      // Three sessions with the same kind of work make a group, which is then named.
      const h = running({ llm, calls: [], of: () => [] }, providers());
      for (const agent of ["ag1", "ag2", "ag3"]) await h.turns([["fix the failing build", 10]], agent);
      await h.due();
      expect([...new Map(times)]).toEqual([["split", 290_000], ["summary", CONFIGURED_MS], ["name", CONFIGURED_MS]]);
    } finally {
      AbortSignal.timeout = real;
    }
  });
});

describe("the owner of a call", () => {
  it("is the user and the session of the run and the team of the task or group, for split, summary and name", async () => {
    const h = running();
    // Three sessions of two teams each, so that each team gets a group of its own.
    for (const agent of ["ag1", "ag2", "ag3"]) await h.turns([["alpha build", 10], ["bravo build", 10, "team-2/1"]], agent);
    await h.due();

    const owned = (step: "split" | "summary" | "name") => h.model.of(step).map((c) => [c.userId, c.sessionId, c.llmCall?.teamId]);
    const each = ["ag1", "ag2", "ag3"].flatMap((agent) => ["team-1", "team-2"].map((team) => ["user-a", `sess-${agent}`, team]));
    // The sessions are read at once, so their calls are in no fixed order.
    expect(owned("split").sort()).toEqual(each);
    expect(owned("summary").sort()).toEqual(each);
    expect(h.model.of("summary").map((c) => c.llmCall?.teamId)).toEqual(h.model.of("summary").map((c) => (c.prompt.includes("bravo") ? "team-2" : "team-1")));
    const names = owned("name");
    expect(names).toHaveLength(2);
    expect(new Set(names.map(([user]) => user))).toEqual(new Set(["user-a"]));
    expect(new Set(names.map(([, , team]) => team))).toEqual(new Set(["team-1", "team-2"]));
    for (const [, session] of names) expect(["sess-ag1", "sess-ag2", "sess-ag3"]).toContain(session);
  });

  it("is not given to the test call, which holds no text of a session", async () => {
    let down = true;
    const model = scripted({
      split: (p) => {
        if (down) throw Object.assign(new Error("refused"), { statusCode: 429 });
        return splitByQuestion(p.prompt);
      },
    });
    const h = running(model);
    await h.turns([["alpha build", 1]]);
    await h.due();
    down = false;
    await h.due();
    expect(model.of("test")).toHaveLength(1);
    const [test] = model.of("test");
    expect([test!.userId, test!.sessionId, test!.llmCall]).toEqual([undefined, undefined, undefined]);
  });
});
