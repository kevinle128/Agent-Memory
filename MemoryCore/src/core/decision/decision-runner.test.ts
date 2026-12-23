import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionRecord } from "../../metadata/types.js";
import { runDecision, type DecisionRuntimeConfig, type RunDecisionDeps } from "./decision-runner.js";
import { registerDecisionProvider, resetDecisionProviders } from "./registry.js";
import type { ChoiceQuestion } from "./types.js";

const logCalls: Array<{ level: string; message: string; data?: unknown }> = [];
vi.mock("../report/log.js", () => {
  const rec = (level: string) => (message: string, data?: unknown) => {
    logCalls.push({ level, message, data });
  };
  return { log: { debug: rec("debug"), info: rec("info"), warn: rec("warn"), error: rec("error") } };
});

const FAKE_KEY = "fake-decision-key-1234567890";
const PLANTED_SECRET = "sk-planted-secret-0001";
const NOW = new Date("2026-12-21T00:00:00.000Z");

const CONFIG: DecisionRuntimeConfig = {
  provider: "jev",
  endpoint: "https://jev.example.test/v1/systemone",
  model: "jev-latest",
  apiKey: FAKE_KEY,
  timeoutMs: 1000,
  version: 1,
};

const Q1: ChoiceQuestion = { id: "q1", instructions: "Pick.", criteria: { yes: null, no: null } };
const Q2: ChoiceQuestion = { id: "q2", instructions: "Pick.", criteria: { yes: null, no: null } };
const ITEMS = [
  { question: Q1, evidence: { task_id: "t1" } },
  { question: Q2, evidence: { task_id: "t2" } },
];

type Responder = (url: string, init: RequestInit) => Response | Promise<Response>;

function makeFetcher(responder: Responder) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return responder(String(url), init ?? {});
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

const okBody = (answers: Record<string, unknown>) =>
  new Response(JSON.stringify({ model: "jev-1.14.0", answers }), { status: 200 });

function setup(opts: {
  config?: DecisionRuntimeConfig | null;
  responder?: Responder;
  recordAudit?: RunDecisionDeps["recordAudit"];
}) {
  const audit: DecisionRecord[] = [];
  const { fetcher, calls } = makeFetcher(opts.responder ?? (() => okBody({})));
  const onAuthRejected = vi.fn();
  const deps: RunDecisionDeps = {
    loadConfig: async () => (opts.config === undefined ? CONFIG : opts.config),
    recordAudit: opts.recordAudit ?? ((r) => void audit.push(r)),
    onAuthRejected,
    fetcher,
    now: () => NOW,
  };
  const run = (items = ITEMS, state = "state text") =>
    runDecision({ feature: "task_split_review", questionVersion: "task-split-review/v1", state, items }, deps);
  return { run, audit, calls, fetcher, onAuthRejected };
}

describe("runDecision", () => {
  beforeEach(() => {
    logCalls.length = 0;
  });
  afterEach(() => resetDecisionProviders());

  it("returns disabled with no fetch and no audit when there is no config", async () => {
    const t = setup({ config: null });
    expect(await t.run()).toEqual({ status: "disabled" });
    expect(t.calls).toHaveLength(0);
    expect(t.audit).toHaveLength(0);
  });

  it("returns disabled when loading the config throws", async () => {
    const audit: DecisionRecord[] = [];
    const res = await runDecision(
      { feature: "f", questionVersion: "v1", state: "s", items: ITEMS },
      {
        loadConfig: async () => {
          throw new Error(`store down ${FAKE_KEY}`);
        },
        recordAudit: (r) => void audit.push(r),
      },
    );
    expect(res).toEqual({ status: "disabled" });
    expect(audit).toHaveLength(0);
    expect(JSON.stringify(logCalls)).not.toContain(FAKE_KEY);
  });

  it("records invalid_config per question for an unknown provider, without a fetch", async () => {
    const t = setup({ config: { ...CONFIG, provider: "nope" } });
    const res = await t.run();
    expect(t.calls).toHaveLength(0);
    expect(res.status).toBe("done");
    expect(t.audit.map((r) => [r.status, r.error_reason])).toEqual([
      ["error", "invalid_config"],
      ["error", "invalid_config"],
    ]);
  });

  it("records invalid_config when the provider is not usable, without a fetch", async () => {
    const t = setup({ config: { ...CONFIG, apiKey: "" } });
    await t.run();
    expect(t.calls).toHaveLength(0);
    expect(t.audit.map((r) => r.error_reason)).toEqual(["invalid_config", "invalid_config"]);
  });

  it("makes one call and records one ok record per answered question", async () => {
    const t = setup({
      responder: () =>
        okBody({
          q1: { choice: "yes", probabilities: { yes: 0.8, no: 0.2 } },
          q2: { choice: "no", confidence: 0.6 },
        }),
    });
    const res = await t.run();
    expect(t.calls).toHaveLength(1);
    expect(res.status).toBe("done");
    if (res.status !== "done") return;
    expect(res.results.map((r) => [r.questionId, r.status, r.choice, r.probability])).toEqual([
      ["q1", "ok", "yes", 0.8],
      ["q2", "ok", "no", 0.6],
    ]);
    expect(t.audit).toHaveLength(2);
    expect(t.audit[0]).toMatchObject({
      record_id: res.results[0].recordId,
      feature: "task_split_review",
      provider: "jev",
      model: "jev-latest",
      model_version: "jev-1.14.0",
      question_version: "task-split-review/v1",
      status: "ok",
      error_reason: "",
      choice: "yes",
      probability: 0.8,
      evidence: { task_id: "t1" },
      created_at: NOW.toISOString(),
    });
    expect(t.audit[0].record_id).toMatch(/^dec-[0-9A-Za-z]{12}$/);
    expect(t.audit[1].probability).toBe(0.6);
  });

  it("stores null probability when the provider gives neither probabilities nor confidence", async () => {
    const t = setup({ responder: () => okBody({ q1: { choice: "yes" }, q2: { choice: "no" } }) });
    await t.run();
    expect(t.audit.map((r) => r.probability)).toEqual([null, null]);
  });

  it("flags a missing answer and a choice outside the criteria", async () => {
    const t = setup({ responder: () => okBody({ q2: { choice: "maybe" } }) });
    const res = await t.run();
    expect(t.audit.map((r) => [r.question_version, r.status, r.error_reason, r.choice])).toEqual([
      ["task-split-review/v1", "error", "missing_answer", ""],
      ["task-split-review/v1", "error", "invalid_answer", ""],
    ]);
    if (res.status !== "done") throw new Error("expected done");
    expect(res.results.map((r) => r.choice)).toEqual([undefined, undefined]);
  });

  it.each([401, 403])("calls onAuthRejected once and records http_%i for every question", async (status) => {
    const t = setup({ responder: () => new Response(`denied ${FAKE_KEY}`, { status }) });
    const res = await t.run();
    expect(t.onAuthRejected).toHaveBeenCalledTimes(1);
    expect(t.audit.map((r) => r.error_reason)).toEqual([`http_${status}`, `http_${status}`]);
    expect(JSON.stringify({ res, audit: t.audit })).not.toContain(FAKE_KEY);
  });

  it("does not call onAuthRejected for other HTTP failures", async () => {
    const t = setup({ responder: () => new Response("boom", { status: 500 }) });
    await t.run();
    expect(t.onAuthRejected).not.toHaveBeenCalled();
    expect(t.audit.map((r) => r.error_reason)).toEqual(["http_500", "http_500"]);
  });

  it("runs a second provider through the same runner", async () => {
    const seen: string[] = [];
    registerDecisionProvider("other", () => ({
      name: "other",
      model: "other-1",
      maxChoiceOptions: 4,
      isUsable: () => true,
      askChoices: async (_state, questions) => {
        seen.push(...questions.map((q) => q.id));
        return new Map(questions.map((q) => [q.id, { id: q.id, choice: "yes", model: "other-9" }]));
      },
    }));
    const t = setup({ config: { ...CONFIG, provider: "other", model: "other-1" } });
    await t.run();
    expect(seen).toEqual(["q1", "q2"]);
    expect(t.calls).toHaveLength(0);
    expect(t.audit.map((r) => [r.provider, r.model_version, r.status])).toEqual([
      ["other", "other-9", "ok"],
      ["other", "other-9", "ok"],
    ]);
  });

  it("returns audit_failed for a question whose audit write fails", async () => {
    const audit: DecisionRecord[] = [];
    let n = 0;
    const t = setup({
      responder: () => okBody({ q1: { choice: "yes", confidence: 0.9 }, q2: { choice: "no", confidence: 0.9 } }),
      recordAudit: (r) => {
        n += 1;
        if (n === 2) throw new Error(`disk full ${FAKE_KEY}`);
        audit.push(r);
      },
    });
    const res = await t.run();
    if (res.status !== "done") throw new Error("expected done");
    expect(res.results.map((r) => [r.status, r.errorReason, r.probability])).toEqual([
      ["ok", undefined, 0.9],
      ["error", "audit_failed", undefined],
    ]);
    expect(res.results[1].choice).toBeUndefined();
    expect(JSON.stringify(logCalls)).not.toContain(FAKE_KEY);
  });

  it("never reports ok when every audit write fails", async () => {
    const t = setup({
      responder: () => okBody({ q1: { choice: "yes" }, q2: { choice: "no" } }),
      recordAudit: async () => {
        throw new Error("down");
      },
    });
    const res = await t.run();
    if (res.status !== "done") throw new Error("expected done");
    expect(res.results.some((r) => r.status === "ok")).toBe(false);
    expect(res.results.map((r) => r.errorReason)).toEqual(["audit_failed", "audit_failed"]);
  });

  it("keeps provider error text out of results, audit records and logs", async () => {
    const bodyLeak = setup({ responder: () => new Response(`internal ${FAKE_KEY} trace`, { status: 500 }) });
    const resA = await bodyLeak.run();
    const throwLeak = setup({
      responder: () => {
        throw new Error(`connect failed for ${FAKE_KEY}`);
      },
    });
    const resB = await throwLeak.run();
    for (const [res, audit] of [
      [resA, bodyLeak.audit],
      [resB, throwLeak.audit],
    ] as const) {
      expect(res.status).toBe("done");
      const dump = JSON.stringify({ res, audit });
      expect(dump).not.toContain(FAKE_KEY);
      expect(dump).not.toContain("internal");
      expect(dump).not.toContain("connect failed");
    }
    expect(throwLeak.audit.map((r) => r.error_reason)).toEqual(["fetch_failed", "fetch_failed"]);
    expect(JSON.stringify(logCalls)).not.toContain(FAKE_KEY);
  });

  it("maps an unknown thrown error to provider_error", async () => {
    registerDecisionProvider("odd", () => ({
      name: "odd",
      model: "odd-1",
      maxChoiceOptions: 4,
      isUsable: () => true,
      askChoices: async () => {
        throw new TypeError(`secret ${FAKE_KEY}`);
      },
    }));
    const t = setup({ config: { ...CONFIG, provider: "odd" } });
    await t.run();
    expect(t.audit.map((r) => r.error_reason)).toEqual(["provider_error", "provider_error"]);
    expect(JSON.stringify({ audit: t.audit, logCalls })).not.toContain(FAKE_KEY);
  });

  it("keeps the key and a planted state secret out of results, audit and logs, and the secret out of the request", async () => {
    const t = setup({
      responder: () => okBody({ q1: { choice: "yes" }, q2: { choice: "no" } }),
    });
    const res = await t.run(ITEMS, `task text with ${PLANTED_SECRET} inside`);
    const dump = JSON.stringify({ res, audit: t.audit, logCalls });
    expect(dump).not.toContain(FAKE_KEY);
    expect(dump).not.toContain(PLANTED_SECRET);
    expect(String(t.calls[0].init.body)).not.toContain(PLANTED_SECRET);
    expect((t.calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_KEY}`);
  });
});

describe("runDecision with yes/no questions", () => {
  beforeEach(() => {
    logCalls.length = 0;
  });
  afterEach(() => resetDecisionProviders());

  const YES_NO = [
    { question: { id: "p1", instructions: "Same kind of work?" }, evidence: { task_id: "t1" } },
    { question: { id: "p2", instructions: "Same kind of work?" }, evidence: { task_id: "t2" } },
  ];

  it("asks for probabilities and records each one with an empty choice", async () => {
    const t = setup({ responder: () => okBody({ p1: { type: "noul", noul: 0.91 }, p2: { type: "noul", noul: 0 } }) });
    const res = await t.run(YES_NO as never);
    if (res.status !== "done") throw new Error("expected done");
    expect(res.results.map((r) => [r.status, r.probability])).toEqual([["ok", 0.91], ["ok", 0]]);
    expect(t.audit.map((r) => [r.choice, r.probability, r.status, r.model_version])).toEqual([
      ["", 0.91, "ok", "jev-1.14.0"],
      ["", 0, "ok", "jev-1.14.0"],
    ]);
    expect(JSON.parse(String(t.calls[0].init.body)).questions.p1).toEqual({ type: "noul", instructions: "Same kind of work?" });
  });

  it("gives invalid_answer for a value outside 0 to 1 and missing_answer for no answer", async () => {
    const t = setup({ responder: () => okBody({ p1: { type: "noul", noul: 1.4 } }) });
    await t.run(YES_NO as never);
    expect(t.audit.map((r) => [r.error_reason, r.probability])).toEqual([["invalid_answer", null], ["missing_answer", null]]);
  });

  it("checks the range itself for a provider that does not", async () => {
    registerDecisionProvider("loose", () => ({
      name: "loose",
      model: "loose-1",
      maxChoiceOptions: 2,
      isUsable: () => true,
      askChoices: async () => new Map(),
      askProbabilities: async (_state, questions) => new Map(questions.map((q) => [q.id, { id: q.id, probability: -0.2 }])),
    }));
    const t = setup({ config: { ...CONFIG, provider: "loose" } });
    await t.run(YES_NO as never);
    expect(t.audit.map((r) => r.error_reason)).toEqual(["invalid_answer", "invalid_answer"]);
  });

  it("gives unsupported_question without a call for a provider that has choice questions only", async () => {
    const asked: unknown[] = [];
    registerDecisionProvider("choice-only", () => ({
      name: "choice-only",
      model: "c-1",
      maxChoiceOptions: 2,
      isUsable: () => true,
      askChoices: async (state) => {
        asked.push(state);
        return new Map();
      },
    }));
    const t = setup({ config: { ...CONFIG, provider: "choice-only" } });
    await t.run(YES_NO as never);
    expect(asked).toEqual([]);
    expect(t.calls).toHaveLength(0);
    expect(t.audit.map((r) => r.error_reason)).toEqual(["unsupported_question", "unsupported_question"]);
  });

  it("removes a secret from every string of an object state before it leaves", async () => {
    const t = setup({ responder: () => okBody({ p1: { noul: 0.5 }, p2: { noul: 0.5 } }) });
    await runDecision(
      {
        feature: "f",
        questionVersion: "f/v1",
        state: { pairs: [{ index: 0, task_a: { short: `key ${PLANTED_SECRET}`, detail: PLANTED_SECRET } }] },
        items: YES_NO,
      },
      { loadConfig: async () => CONFIG, recordAudit: () => undefined, fetcher: t.fetcher },
    );
    const body = String(t.calls[0].init.body);
    expect(body).not.toContain(PLANTED_SECRET);
    expect(JSON.parse(body).state.pairs[0].index).toBe(0);
  });
});
