/**
 * A run that a fault cut off goes on from there: finished work is kept, a fault of a provider costs no session, and a
 * provider that is down is asked with one small call only.
 */

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureTurn, KIND, nameAnswer, providers, running, scripted, splitByQuestion, SUMMARY, type JevBody } from "./run-test-support.js";
import { splitPrompt } from "./split.js";
import { IDLE_MS, T0 } from "./test-support.js";

/** A text that must reach no log, record or state row. */
const MARKER = "MARKER-7f3a";
const JOB = "fix the failing build";
const MINUTE = 60_000;

afterEach(() => void vi.useRealTimers());

type Running = ReturnType<typeof running>;
type Script = ReturnType<typeof scripted>;

const failure = (fields: Record<string, unknown>) => Object.assign(new Error(MARKER), fields);
const timedOut = (): never => {
  throw failure({ name: "TimeoutError" });
};
const refused = (statusCode: number, retryAfter?: string): never => {
  throw failure({ statusCode, responseHeaders: retryAfter ? { "retry-after": retryAfter } : {} });
};

const stopped = (h: Running) => h.rows("providers").filter((r) => r.next_at != null).map((r) => r.provider);
const faults = (h: Running) => h.rows("work").filter((r) => r.fault_at != null).map((r) => r.fault_reason);

/** A history that the split reads in three windows of 500 lines, each with its own question. */
const PARTS = ["alpha job", "bravo work", "charlie task"];
const threeWindows = () => Array.from({ length: 1100 }, (_, i) => (i % 500 === 0 ? PARTS[i / 500]! : "looked"));
/** By the history line: a later window also lists the tasks of the earlier ones. */
const windowsAsked = (model: Script) => model.of("split").map((c) => PARTS.findIndex((part) => c.prompt.includes(`USER: ${part}`)));

describe("unfinished work", () => {
  /** The third window of the first run meets a used-up quota. */
  const quotaAtThird = () => scripted({ split: (p, nth) => (nth === 3 ? refused(429) : splitByQuestion(p.prompt)) });

  async function cutAtThird(model = quotaAtThird()) {
    const h = running(model);
    captureTurn(h, "t1", threeWindows());
    await h.due();
    expect(h.state("sess-long")).toMatchObject({ status: "waiting", tries: 0 });
    return { h, model };
  }

  it("asks all windows again when the kept answer is of a window of 800 lines", async () => {
    const { h, model } = await cutAtThird();
    // The earlier version of Core kept its answers under the version of the prompt alone.
    const promptOnly = createHash("sha256").update(splitPrompt()).digest("hex").slice(0, 12);
    const ids = Array.from({ length: 800 }, (_, i) => `t${i + 1}`);
    const window = { tasks: [{ label: "kept answer", ids, parent: "", status: "done", pattern: "execution", workKind: KIND, continues: "" }], errors: [], covered: 800 };
    h.store.connection().prepare("UPDATE skill_suggestion_work SET answers = ?").run(JSON.stringify({ version: promptOnly, windows: [window] }));

    await h.due();

    expect(windowsAsked(model).slice(3)).toEqual([0, 1, 2]);
    const tasks = h.tasks("team-1", "sess-long");
    expect(tasks.map((t) => t.label)).toEqual(PARTS);
    // The record of a step still names the prompt alone.
    expect(tasks[0]!.steps.get(1)).toMatchObject({ promptVersion: promptOnly });
  });

  it("asks only for the windows that are not finished", async () => {
    const { h, model } = await cutAtThird();
    await h.due();
    expect(windowsAsked(model)).toEqual([0, 1, 2, 2]);
    expect(h.tasks("team-1", "sess-long").map((t) => t.label)).toEqual(PARTS);
    expect(h.state("sess-long")).toMatchObject({ status: "done", tries: 0 });
    expect(h.rows("work")).toMatchObject([{ stored: 1, answers: null }]);
  });

  it("finishes the part that was cut off before it reads a turn that arrived in between", async () => {
    const { h, model } = await cutAtThird();
    captureTurn(h, "t2", ["one more thing"], { endedAt: h.clock.now });
    await h.due();
    expect(windowsAsked(model).slice(3)).toEqual([2]);
    await h.due();
    expect(model.of("split")).toHaveLength(5);
    expect(model.of("split").at(-1)!.prompt).toContain("USER: one more thing");
    expect(model.of("split").at(-1)!.prompt).not.toContain("USER: alpha job");
    expect(h.state("sess-long")).toMatchObject({ status: "done" });
  });

  it("splits again when a turn was built again with other item keys", async () => {
    const { h, model } = await cutAtThird();
    h.store.connection().exec("UPDATE device_capture_items SET item = json_set(item, '$.id', 's2.' || idx)");
    await h.due();
    expect(windowsAsked(model).slice(3)).toEqual([0, 1, 2]);
  });

  it("asks all windows again after the split prompt changed", async () => {
    const { h, model } = await cutAtThird();
    h.store.connection().exec("UPDATE skill_suggestion_work SET answers = json_set(answers, '$.version', 'earlier')");
    await h.due();
    expect(windowsAsked(model).slice(3)).toEqual([0, 1, 2]);
  });

  it("keeps the finished windows of a run that a stop of Core cut off, and counts one try", async () => {
    let cut: (() => void) | undefined;
    const first = scripted({ split: (p, nth) => (nth === 3 ? new Promise<string>((resolve) => (cut = () => resolve("late"))) : splitByQuestion(p.prompt)) });
    const h = running(first);
    captureTurn(h, "t1", threeWindows());
    const run = h.due();
    await expect.poll(() => cut).toBeDefined();
    h.worker.stop();
    cut!();
    await run;

    const second = scripted();
    h.use(second);
    h.entry.worker = h.start();
    expect(h.state("sess-long")).toMatchObject({ status: "waiting", tries: 1, next_at: h.clock.now + 2 * MINUTE });
    await h.due(h.entry.worker);
    expect(windowsAsked(second)).toEqual([2]);
    expect(h.state("sess-long")).toMatchObject({ status: "done", tries: 0 });
  });

  it("does not split again a session that was split before its work was recorded", async () => {
    const h = running();
    await h.turns([[JOB, 10]]);
    await h.due();
    const before = h.tasks().map((t) => t.taskId);
    h.store.connection().exec("DELETE FROM skill_suggestion_work; UPDATE skill_suggestion_sessions SET status = 'waiting'");
    await h.due();
    expect(h.model.of("split")).toHaveLength(1);
    expect(h.tasks().map((t) => t.taskId)).toEqual(before);
  });

  it("splits such a session again once it got a new turn", async () => {
    const h = running();
    await h.turns([[JOB, 10]]);
    await h.due();
    h.store.connection().exec("DELETE FROM skill_suggestion_work");
    await h.turns([["second job", 1]]);
    await h.due();
    expect(h.model.of("split")).toHaveLength(2);
    expect(h.tasks().map((t) => t.label)).toEqual([JOB, "second job"]);
  });

  it("goes on from the step where such a session stopped", async () => {
    const h = running();
    const embedding = h.p.embedding;
    h.p.embedding = async () => null;
    await h.turns([[JOB, 10]]);
    await h.due();
    const before = h.tasks().map((t) => t.taskId);
    h.store.connection().exec("DELETE FROM skill_suggestion_work");
    h.p.embedding = embedding;
    await h.due();
    expect([h.model.of("split").length, h.model.of("summary").length]).toEqual([1, 1]);
    expect(h.tasks().map((t) => t.taskId)).toEqual(before);
    expect(h.task("ag1").steps.get(4)).toMatchObject({ status: "stopped", reason: "no_similar_task" });
    expect(h.state("sess-ag1")).toMatchObject({ status: "done" });
  });
});

// ── The fault rule ───────────────────────────────────────────────────────────────────────────────

type Kind = "model" | "jev" | "embedding";
type Fault = "not configured" | "401" | "402" | "403" | "404" | "429" | "quota" | "503" | "529" | "timeout" | "500" | "network" | "400" | "unreadable" | "our error" | "no audit";

const spentQuota = () => failure({ statusCode: 403, responseBody: JSON.stringify({ error: { code: "insufficient_quota" } }) });
const thrown: Partial<Record<Fault, () => Error>> = {
  timeout: () => failure({ name: "TimeoutError" }),
  network: () => new TypeError("fetch failed"),
  "our error": () => new TypeError("x is not a function"),
};

function modelFault(fault: Fault): never {
  if (fault === "quota") throw spentQuota();
  throw thrown[fault]?.() ?? failure({ statusCode: Number(fault) });
}

function jevFault(fault: Fault): Response {
  if (fault === "unreadable") return new Response(MARKER, { status: 200 });
  if (thrown[fault]) throw thrown[fault]!();
  return new Response(MARKER, { status: fault === "quota" ? 403 : Number(fault) });
}

function embeddingFault(fault: Fault): never {
  if (fault === "unreadable") throw new Error("unexpected format");
  if (thrown[fault]) throw thrown[fault]!();
  throw failure({ httpStatus: fault === "quota" ? 429 : Number(fault) });
}

/** A session whose first call to one provider meets `own`, while the small test call meets `test`. */
async function faulty(kind: Kind, own: Fault, test?: Fault) {
  const now: { own?: Fault; test?: Fault } = {};
  const embedCalls = { own: 0, test: 0 };
  const split = (p: { prompt: string }) => (kind === "model" && now.own ? modelFault(now.own) : splitByQuestion(p.prompt));
  const model = scripted({ split, test: () => (kind === "model" && now.test ? modelFault(now.test) : "OK") });
  const p = providers();
  p.embedding = async () =>
    kind === "embedding" && now.own === "not configured"
      ? null
      : {
        model: "test-embed:2",
        embed: async (texts) => {
          const of = texts.length === 1 ? "test" : "own";
          embedCalls[of]++;
          if (kind === "embedding" && now[of]) embeddingFault(now[of]!);
          return texts.map(() => Float32Array.from([1, 0]));
        },
      };
  p.fail = () => (kind === "jev" && now.own ? jevFault(now.own) : undefined);
  p.failTest = () => (kind === "jev" && now.test ? jevFault(now.test) : undefined);
  const h = running(model, p);
  // The decision provider is only asked once two sessions did the same kind of work.
  if (kind === "jev") {
    await h.turns([[JOB, 10]], "ag0");
    await h.due();
  }
  const config = p.config;
  const set = (ownFault?: Fault, testFault?: Fault) => {
    now.own = ownFault;
    now.test = testFault;
    if (kind === "jev") p.config = ownFault === "not configured" ? null : config;
    if (kind === "jev") p.record = ownFault === "no audit" ? () => void timedOut() : (r) => void p.audit.push(r);
    if (kind === "model") h.use(ownFault === "not configured" ? ({ ...model, llm: undefined } as unknown as Script) : model);
  };
  set(own, test);
  // A session of one model call is split only; the other providers are reached by a task of ten.
  await h.turns([[JOB, kind === "model" ? 1 : 10]], "ag1");
  const asked = p.judged.length;
  const calls = () =>
    kind === "model"
      ? { own: model.of("split").length, test: model.of("test").length }
      : kind === "jev"
        ? { own: p.judged.length + p.refused - asked, test: p.tests.length }
        : { ...embedCalls };
  return { h, p, set, calls, name: kind === "model" ? "openai" : kind };
}

const times = async (n: number, run: () => Promise<void>) => {
  for (let i = 0; i < n; i++) await run();
};

const WAIT: Fault[] = ["not configured", "401", "402", "403", "404", "429", "quota"];
const DOWN: Fault[] = ["timeout", "500", "503", "529", "network"];
const TRY: [Kind, Fault][] = [
  ["model", "400"], ["model", "our error"], ["jev", "400"], ["jev", "unreadable"], ["jev", "no audit"], ["embedding", "400"], ["embedding", "unreadable"],
];
const EVERY = <T>(faultsOfRow: T[]) => (["model", "jev", "embedding"] as Kind[]).flatMap((kind) => faultsOfRow.map((fault): [Kind, T] => [kind, fault]));

describe("the fault rule", () => {
  it.each(EVERY(WAIT))("%s %s: waits without a try and without a limit, and one call tests the provider", async (kind, fault) => {
    const { h, set, calls, name } = await faulty(kind, fault, fault);
    await times(5, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: expect.stringContaining(`provider=${name}`) });
    expect(calls()).toEqual(fault === "not configured" ? { own: 0, test: 0 } : { own: 1, test: 4 });
    expect(stopped(h)).toEqual([kind === "jev" ? "pair" : kind]);

    set();
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", tries: 0, reason: "" });
    expect(stopped(h)).toEqual([]);
    expect(h.stored() + h.logs.join("\n")).not.toContain(MARKER);
  });

  it.each(EVERY(DOWN))("%s %s: becomes a try only when the provider answers after it, so a session alone ends after 3 calls", async (kind, fault) => {
    const { h, calls, name } = await faulty(kind, fault);
    await times(6, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason: expect.stringContaining(`provider=${name}`) });
    expect(calls()).toEqual({ own: 3, test: 3 });
    expect(h.stored() + h.logs.join("\n")).not.toContain(MARKER);
  });

  it.each(EVERY(DOWN))("%s %s: costs no try while the test call gets no answer either", async (kind, fault) => {
    const { h, set, calls } = await faulty(kind, fault, fault);
    await times(5, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0 });
    expect(calls()).toEqual({ own: 1, test: 4 });
    set();
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", tries: 0 });
  });

  it.each(TRY)("%s %s: is one try, with a growing wait and no stop, and the third ends the session", async (kind, fault) => {
    const { h, calls } = await faulty(kind, fault);
    for (const [tries, wait] of [[1, 2 * MINUTE], [2, 4 * MINUTE]]) {
      await h.due();
      expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries, next_at: h.clock.now + wait! });
    }
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3 });
    expect(calls()).toEqual({ own: 3, test: 0 });
    expect(stopped(h)).toEqual([]);
    expect(h.stored() + h.logs.join("\n")).not.toContain(MARKER);
  });

  it.each(["split", "summary"] as const)("fails at once when three calls of the %s give no readable answer", async (step) => {
    const h = running(scripted({ [step]: () => "not json" }));
    await h.turns([[JOB, 10]]);
    await h.due();
    expect(h.model.of(step)).toHaveLength(3);
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason: `model_output_invalid provider=openai step=${step}` });
  });
});

// ── A server error whose text says more than its number ──────────────────────────────────────────

it("counts one try for another 4xx, also when its text speaks of capacity", async () => {
  const body = JSON.stringify({ error: { message: "the request is over the capacity of this model", type: "invalid_request_error" } });
  const model = scripted({ split: () => { throw failure({ statusCode: 400, responseBody: body }); } });
  const h = running(model);
  await h.turns([[JOB, 1]]);
  await h.due();
  expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 1, reason: "model_call_failed status=400 provider=openai step=split" });
  expect(stopped(h)).toEqual([]);
});

describe("a server error with a text", () => {
  /** A router puts the answer of the provider behind it into the text of its own error. */
  const routed = (statusCode: number, inner: string): never => {
    throw failure({ statusCode, responseBody: JSON.stringify({ error: { message: `[fake-router/model] ${inner} ${MARKER}`, type: "server_error" } }) });
  };
  const QUOTED = /credit balance|insufficient|authentication|api.?key|\[40\d\]|reset after|MARKER/i;

  it.each<[number, string]>([
    [503, "[400]: Your credit balance is too low"],
    [503, "[401]: Unauthorized"],
    [503, "[403]: Forbidden"],
    [503, "Invalid API key provided"],
    [500, "[400]: Your credit balance is too low"],
    [502, "invalid x-api-key"],
    [529, "insufficient_quota"],
    [503, "authentication_error"],
  ])("waits without a try for a %i that says: %s", async (statusCode, inner) => {
    const model = scripted({ split: () => routed(statusCode, inner) });
    const h = running(model);
    await h.turns([[JOB, 1]]);
    await times(5, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: `model_call_failed status=${statusCode} provider=openai step=split` });
    // The small test call is answered each time, so only the text keeps these from being tries.
    expect([model.of("split").length, model.of("test").length]).toEqual([5, 4]);
    expect(h.stored() + h.logs.join("\n")).not.toMatch(QUOTED);
  });

  it("reads the message of an embedding error in the same way", async () => {
    const p = providers();
    const message = `Embedding API error: HTTP 503 [400]: Your credit balance is too low ${MARKER}`;
    p.embedding = async () => ({
      model: "test-embed:2",
      embed: async (texts) => {
        if (texts.length > 1) throw Object.assign(new Error(message), { httpStatus: 503 });
        return texts.map(() => Float32Array.from([1, 0]));
      },
    });
    const h = running(scripted(), p);
    await h.turns([[JOB, 10]]);
    await times(5, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: "embedding_failed status=503 provider=embedding step=embed" });
    expect(h.stored() + h.logs.join("\n")).not.toMatch(QUOTED);
  });

  it("counts tries for a 503 that says when it resets, and waits at most 15 minutes", async () => {
    const model = scripted({ split: () => routed(503, "Unavailable (reset after 2h)") });
    const h = running(model);
    await h.turns([[JOB, 1]]);
    for (const tries of [0, 1, 2]) {
      await h.due();
      expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries, next_at: h.clock.now + 15 * MINUTE });
    }
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3 });
    expect(h.stored() + h.logs.join("\n")).not.toMatch(QUOTED);
  });
});

// ── A stopped provider ───────────────────────────────────────────────────────────────────────────

const AGENTS = Array.from({ length: 20 }, (_, i) => `ag${i}`);

describe("a stopped provider", () => {
  async function twenty(split: (p: { prompt: string }) => string, test: () => string) {
    const model = scripted({ split, test });
    const h = running(model);
    for (const agent of AGENTS) await h.turns([[JOB, 1]], agent);
    await h.due();
    const statuses = () => AGENTS.map((a) => h.state(`sess-${a}`)!.status);
    return { h, model, statuses };
  }

  it("gets one test call in a period, without session text, and no other call from 20 sessions", async () => {
    let down = true;
    const { h, model, statuses } = await twenty((p) => (down ? refused(429) : splitByQuestion(p.prompt)), () => (down ? refused(429) : "OK"));
    for (const agent of AGENTS) expect(h.state(`sess-${agent}`)).toMatchObject({ status: "waiting", next_at: h.clock.now + 10 * MINUTE });
    await times(3, () => h.due());
    expect([model.of("split").length, model.of("test").length]).toEqual([1, 3]);
    for (const call of model.of("test")) {
      expect(call).toMatchObject({ traceName: "skill-suggestion-test", timeoutMs: 45_000, enableTools: false });
      expect(`${call.systemPrompt ?? ""}${call.prompt}`).not.toContain(JOB);
    }

    down = false;
    await h.due();
    expect(statuses()).toEqual(AGENTS.map(() => "done"));
    expect([model.of("split").length, model.of("test").length]).toEqual([21, 4]);
    expect(stopped(h)).toEqual([]);
  });

  it.each<[string, () => never]>([
    ["hangs", timedOut], ["answers 503", () => refused(503)], ["answers 529", () => refused(529)],
  ])("loses no session when the provider %s for 10 hours with 20 sessions", async (_case, fault) => {
    let down = true;
    const { h, model, statuses } = await twenty((p) => (down ? fault() : splitByQuestion(p.prompt)), () => (down ? fault() : "OK"));
    const from = h.clock.now;
    await times(60, () => h.due());
    expect(h.clock.now - from).toBe(600 * MINUTE);
    expect(statuses()).toEqual(AGENTS.map(() => "waiting"));
    expect([model.of("split").length, model.of("test").length]).toEqual([1, 60]);
    expect(AGENTS.map((a) => h.state(`sess-${a}`)!.tries)).toEqual(AGENTS.map(() => 0));

    down = false;
    await h.due();
    expect(statuses()).toEqual(AGENTS.map(() => "done"));
    expect([model.of("split").length, model.of("test").length]).toEqual([21, 61]);
  }, 120_000);

  it("is tested again after 15 minutes when it asks for 20 hours", async () => {
    const h = running(scripted({ split: () => refused(429, "72000") }));
    await h.turns([[JOB, 1]]);
    await h.due();
    expect(h.state("sess-ag1")!.next_at).toBe(h.clock.now + 15 * MINUTE);
    expect(h.rows("providers").find((r) => r.provider === "model")).toMatchObject({ since: h.clock.now, next_at: h.clock.now + 15 * MINUTE });
  });

  it.each<[string, () => never]>([
    ["a server error", () => refused(500)], ["a 503", () => refused(503)], ["a 529", () => refused(529)], ["a timeout", timedOut],
  ])("ends the one session that always gets %s, after 3 calls of its own", async (_case, fault) => {
    const model = scripted({ split: (p) => (p.prompt.includes("bad job") ? fault() : splitByQuestion(p.prompt)) });
    const h = running(model);
    await h.turns([["bad job", 1]], "bad");
    await h.turns([["good job", 1]], "good");
    await times(8, () => h.due());
    expect(h.state("sess-good")).toMatchObject({ status: "done" });
    expect(h.state("sess-bad")).toMatchObject({ status: "failed", tries: 3 });
    expect(model.of("split").filter((c) => c.prompt.includes("bad job"))).toHaveLength(3);
  });

  it("keeps the reason of a refused key after the config turned itself off, and calls no session before its next test", async () => {
    let refuse = false;
    const p = providers();
    const config = p.config;
    p.fail = () => (refuse ? new Response("", { status: 401 }) : undefined);
    const h = running(scripted(), p);
    await h.turns([[JOB, 10]], "ag1");
    await h.due();
    refuse = true;
    await h.turns([[JOB, 10]], "ag2");
    await h.due();
    const reason = "provider_missing status=401 provider=jev step=judge";
    expect(h.state("sess-ag2")).toMatchObject({ status: "waiting", tries: 0, reason });

    p.config = null;
    await times(3, () => h.due());
    expect(h.state("sess-ag2")).toMatchObject({ status: "waiting", reason });
    expect(h.rows("providers").find((r) => r.provider === "pair")).toMatchObject({ reason });
    expect([p.judged.length, p.refused, p.tests.length]).toEqual([0, 1, 0]);

    // An admin saves the same config again. A new session is due before the next test of the provider.
    p.config = config;
    refuse = false;
    const { next_at } = h.state("sess-ag2")!;
    h.clock.now = next_at - 1;
    await h.turns([[JOB, 10]], "ag3");
    h.clock.now = next_at - 1;
    h.store.connection().exec(`UPDATE skill_suggestion_sessions SET next_at = ${next_at - 1} WHERE session_id = 'sess-ag3'`);
    await h.worker.runDue();
    expect([p.judged.length, p.tests.length]).toEqual([0, 0]);

    await h.due();
    expect(p.tests).toHaveLength(1);
    expect(p.audit.filter((r) => r.question_version === "skill-suggestion-test/v1")).toHaveLength(1);
    expect(["ag1", "ag2", "ag3"].map((a) => h.state(`sess-${a}`)!.status)).toEqual(["done", "done", "done"]);
    expect(stopped(h)).toEqual([]);
  });

  it("gives up a test call that does not answer after 45 seconds", async () => {
    const model = scripted({ split: () => refused(429), test: () => new Promise<string>(() => {}) });
    const h = running(model);
    await h.turns([[JOB, 1]]);
    await h.due();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = h.due();
    await expect.poll(() => model.of("test").length).toBe(1);
    await vi.advanceTimersByTimeAsync(45_000);
    await run;
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, next_at: h.clock.now + 10 * MINUTE });
    expect(model.of("split")).toHaveLength(1);
  });
});

describe("a stop of the time without a config", () => {
  const stop = (h: Running, provider: string) => h.rows("providers").find((r) => r.provider === provider)!;

  /** One session that meets a model which is not there, and a second run of it with `answer` as the model. */
  async function configured(answer: () => never) {
    const model = scripted({ split: answer, test: answer });
    const h = running(model);
    h.use({ ...model, llm: undefined } as unknown as Script);
    await h.turns([[JOB, 1]]);
    await h.due();
    const first = stop(h, "model");
    expect(first).toMatchObject({ reason: "model_not_configured provider=openai step=split", step: "split" });
    h.use(model);
    await h.due();
    return { h, first };
  }

  it("takes the fault of the first call that is made, and keeps its start and its step", async () => {
    const { h, first } = await configured(() => refused(429));
    const reason = "provider_quota kind=rate_limit status=429 provider=openai step=split";
    expect(stop(h, "model")).toMatchObject({ reason, step: "split", since: first.since, next_at: h.clock.now + 10 * MINUTE });
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason });
  });

  it("does the same for the embedding provider", async () => {
    const h = running();
    let there = false;
    h.p.embedding = async () =>
      there
        ? {
          model: "test-embed:2",
          embed: async () => {
            throw failure({ httpStatus: 429 });
          },
        }
        : null;
    await h.turns([[JOB, 10]]);
    await h.due();
    expect(stop(h, "embedding").reason).toBe("provider_missing provider=embedding step=embed");
    there = true;
    await h.due();
    expect(stop(h, "embedding").reason).toBe("provider_quota status=429 provider=embedding step=embed");
  });

  it("keeps the first reason of a stop that a failed call made", async () => {
    let status = 429;
    const model = scripted({ split: () => refused(status), test: () => refused(status) });
    const h = running(model);
    await h.turns([[JOB, 1]]);
    await h.due();
    status = 500;
    await h.due();
    expect(stop(h, "model").reason).toBe("provider_quota kind=rate_limit status=429 provider=openai step=split");
  });

  it("keeps the reason of the decision provider, which can mean more than no config", async () => {
    const p = providers();
    const config = p.config;
    p.config = null;
    const h = running(scripted(), p);
    await h.turns([[JOB, 10]], "ag0");
    await h.due();
    await h.turns([[JOB, 10]], "ag1");
    await h.due();
    p.config = config;
    p.fail = () => new Response("", { status: 429 });
    await h.due();
    expect(stop(h, "pair").reason).toBe("provider_missing provider=jev step=judge");
  });
});

// ── Which fault is a try ─────────────────────────────────────────────────────────────────────────

describe("the tries of a session", () => {
  /** A session of two tasks: the second never gets a summary. */
  const secondTimesOut = () =>
    scripted({
      summary: (p) => (p.prompt.includes("second job") ? timedOut() : JSON.stringify({ summary: SUMMARY })),
      test: () => "OK",
    });
  const twoTasks: [string, number][] = [[JOB, 10], ["second job", 10]];

  it("counts none for a timeout of the server model when only another provider answers after it", async () => {
    let quota = false;
    let down = false;
    const p = providers();
    p.fail = () => (quota ? new Response("", { status: 429 }) : undefined);
    p.failTest = () => undefined;
    const model = scripted({
      summary: (params) => (params.prompt.includes("second job") ? ((down = true), timedOut()) : JSON.stringify({ summary: SUMMARY })),
      test: () => (down ? timedOut() : "OK"),
    });
    const h = running(model, p);
    await h.turns([[JOB, 10]], "ag0");
    await h.due();
    quota = true;
    await h.turns(twoTasks, "ag1");
    await h.due();
    expect(faults(h)).toEqual(["model_timeout provider=openai step=summary"]);
    await times(3, () => h.due());
    expect(p.tests.length).toBeGreaterThan(0);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0 });
  });

  it("fails with the reason of the last timeout, also when the session waited for another provider", async () => {
    const p = providers();
    p.embedding = async () => ({ model: "test-embed:2", embed: async () => { throw failure({ httpStatus: 429, retryAfterMs: 900_000 }); } });
    const h = running(secondTimesOut(), p);
    await h.turns(twoTasks);
    await h.due();
    expect(h.state("sess-ag1")!.reason).toContain("provider=embedding");
    await times(5, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason: "model_timeout provider=openai step=summary" });
  });

  it("starts again at none once a result is stored", async () => {
    const model = scripted({ summary: (_p, nth) => (nth < 3 ? refused(400) : JSON.stringify({ summary: SUMMARY })) });
    const p = providers();
    p.embedding = async () => ({ model: "test-embed:2", embed: async () => { throw failure({ httpStatus: 400 }); } });
    const h = running(model, p);
    await h.turns([[JOB, 10]]);
    await times(2, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ tries: 2 });
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 1, reason: expect.stringContaining("provider=embedding") });
  });

  it("clears them and the old fault when a failed session gets a new turn", async () => {
    const h = running(scripted({ split: (p, nth) => (nth <= 3 ? refused(400) : splitByQuestion(p.prompt)) }));
    await h.turns([[JOB, 1]]);
    await times(3, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3 });
    await h.turns([["second job", 1]]);
    expect(faults(h)).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: "" });
  });

  it("keeps them for a new turn of a session that still waits", async () => {
    const h = running(scripted({ split: (p, nth) => (nth === 1 ? timedOut() : splitByQuestion(p.prompt)) }));
    await h.turns([[JOB, 1]]);
    await h.due();
    expect(faults(h)).toHaveLength(1);
    const before = h.state("sess-ag1")!;
    await h.turns([["second job", 1]]);
    expect(faults(h)).toHaveLength(1);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: before.tries, reason: before.reason, next_at: before.next_at });
  });

  it("writes the fault of a run that a new turn did not stop", async () => {
    let h!: Running;
    const model = scripted({
      split: async (p, nth) => {
        if (nth > 1) return splitByQuestion(p.prompt);
        await h.turns([["second job", 1]]);
        return timedOut();
      },
    });
    h = running(model);
    await h.turns([[JOB, 1]]);
    await h.due();
    expect(faults(h)).toHaveLength(1);
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: expect.stringContaining("step=split") });
  });

  it("keeps the fault of one team when another team of the session stores a result", async () => {
    let down = true;
    const p = providers();
    // The own call embeds two texts, the test call one.
    p.embedding = async () => ({ model: "test-embed:2", embed: async (texts) => (down && texts.length > 1 ? timedOut() : texts.map(() => Float32Array.from([1, 0]))) });
    const h = running(scripted(), p);
    await h.turns([["work of the first team", 10, "team-1/a"], ["work of the second team", 10, "team-2/b"]]);
    const teamsWithFault = () => h.rows("work").filter((r) => r.fault_at != null).map((r) => r.team_id);

    await h.due();
    expect(h.model.of("summary")).toHaveLength(2);
    expect(teamsWithFault()).toEqual(["team-1"]);

    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 1 });

    // A turn of the other team clears nothing: the row still waits.
    await h.turns([["second job", 1, "team-2/b"]]);
    expect(teamsWithFault()).toEqual(["team-1"]);
    down = false;
    await h.due();
    expect(teamsWithFault()).toEqual([]);
  });

  it("counts one for each stop of Core during a call, and fails the session at the third", async () => {
    let cut: (() => void) | undefined;
    const hanging = () => scripted({ split: () => new Promise<string>((resolve) => (cut = () => resolve("late"))) });
    const h = running(hanging());
    await h.turns([[JOB, 1]]);
    for (const expected of [{ status: "waiting", tries: 1 }, { status: "waiting", tries: 2 }, { status: "failed", tries: 3 }]) {
      cut = undefined;
      const run = h.due(h.entry.worker);
      await expect.poll(() => cut).toBeDefined();
      h.entry.worker.stop();
      (cut as unknown as () => void)();
      await run;
      h.entry.worker = h.start();
      expect(h.state("sess-ag1")).toMatchObject(expected);
    }
  });
});

// ── A stop of Core during a call ─────────────────────────────────────────────────────────────────

describe("an answer that arrives after a stop of Core", () => {
  /** A call of the server model that answers only when the test lets it. */
  function late() {
    let answer: (() => void) | undefined;
    const call = (value: () => string) => new Promise<string>((resolve, reject) => {
      answer = () => {
        try {
          resolve(value());
        } catch (e) {
          reject(e as Error);
        }
      };
    });
    return { call, asked: () => expect.poll(() => answer).toBeDefined(), answer: () => answer!() };
  }

  /** Runs the session, stops Core while the call waits, then lets the call end. The tables must not change. */
  async function cutOff(h: Running, held: ReturnType<typeof late>) {
    const run = h.due();
    await held.asked();
    const before = h.stored();
    // A later time, so that a write of the time of a good answer shows.
    h.clock.now += 1000;
    h.entry.worker.stop();
    held.answer();
    await run;
    expect(h.stored()).toBe(before);
    h.entry.worker = h.start();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 1, reason: "core_stopped" });
  }

  it.each<[string, "split" | "summary", (prompt: string) => string]>([
    ["a valid window", "split", (prompt) => splitByQuestion(prompt)],
    ["a valid summary", "summary", () => JSON.stringify({ summary: SUMMARY })],
    ["a timeout", "split", timedOut],
  ])("writes nothing for %s", async (_case, step, value) => {
    const held = late();
    const h = running(scripted({ [step]: (p: { prompt: string }) => held.call(() => value(p.prompt)) }));
    await h.turns([[JOB, 10]]);
    await cutOff(h, held);
  });

  it("writes nothing for a good answer of the test call", async () => {
    const held = late();
    const h = running(scripted({ split: () => refused(429), test: () => held.call(() => "OK") }));
    await h.turns([[JOB, 1]]);
    await h.due();
    await cutOff(h, held);
    expect(stopped(h)).toEqual(["model"]);
  });
});

// ── A changed model ──────────────────────────────────────────────────────────────────────────────

describe("a changed model", () => {
  /** A session that is failed at its summary. */
  async function failed() {
    const p = providers();
    const h = running(scripted({ summary: () => refused(400) }), p);
    await h.turns([[JOB, 10]]);
    await times(3, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3 });
    const repaired = scripted();
    return { h, p, repaired };
  }

  it("runs no failed session while each name stays as it was, also over a restart", async () => {
    const { h, repaired } = await failed();
    h.use(repaired);
    h.worker.stop();
    h.entry.worker = h.start();
    await h.due(h.entry.worker);
    expect(repaired.calls).toEqual([]);
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed" });
  });

  it.each<[string, (h: Running, p: ReturnType<typeof providers>) => void]>([
    ["server model", (h) => h.use(scripted({}, "other-model"))],
    ["decision model", (_h, p) => void (p.config = { ...p.config!, model: "jev-next" })],
    ["embedding model", (_h, p) => {
      const embedding = p.embedding;
      p.embedding = async () => ({ ...(await embedding())!, model: "other-embed:2" });
    }],
  ])("gives a failed session new tries from its step after another %s", async (name, change) => {
    const { h, p, repaired } = await failed();
    h.use(repaired);
    change(h, p);
    const later = name === "server model" ? undefined : repaired;
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "done", tries: 0, reason: "" });
    expect(h.task("ag1").steps.get(3)).toMatchObject({ status: "passed" });
    expect(later?.of("split") ?? []).toEqual([]);
  });

  it("does not count a model that cannot be read, or that turned itself off, and goes on with the pass", async () => {
    const { h, p, repaired } = await failed();
    h.use(repaired);
    p.config = null;
    await h.turns([["another job", 1]], "ag2");
    await h.due();
    expect(h.state("sess-ag2")).toMatchObject({ status: "done" });
    p.embedding = async () => {
      throw new Error("the metadata store does not answer");
    };
    await h.turns([["a third job", 1]], "ag3");
    await h.due();
    expect(h.state("sess-ag3")).toMatchObject({ status: "done" });
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed" });
  });
});

// ── The name of a group ──────────────────────────────────────────────────────────────────────────

describe("the name of a group", () => {
  /** The decision provider refuses the check of a group while `down` is true. */
  function grouped() {
    const state = { down: true };
    const p = providers();
    p.fail = (body?: JevBody) => (state.down && body?.state.tasks ? new Response("", { status: 429 }) : undefined);
    p.failTest = () => undefined;
    const model = scripted({ name: () => nameAnswer("fix-build") });
    const h = running(model, p);
    const add = async (agents: string[]) => {
      for (const agent of agents) await h.turns([[JOB, 10]], agent);
      await h.due();
    };
    return { h, model, state, add };
  }

  it("is asked once when the check of the group fails after it", async () => {
    const { h, model, state, add } = grouped();
    await add(["ag1", "ag2", "ag3"]);
    await h.due();
    state.down = false;
    await h.due();
    expect(model.of("name")).toHaveLength(1);
    expect(h.rows("groups")).toMatchObject([{ sessions: 3, title: "Sửa build lỗi", skill: "fix-build" }]);
  });

  it("is asked again when a task joined the group meanwhile", async () => {
    const { h, model, state, add } = grouped();
    await add(["ag1", "ag2", "ag3"]);
    await add(["ag4"]);
    state.down = false;
    await h.due();
    expect(model.of("name")).toHaveLength(2);
    expect(h.rows("groups")).toMatchObject([{ sessions: 4, skill: "fix-build" }]);
  });
});

describe("the wait that a 5xx names", () => {
  const STATUSES = [500, 502, 503, 504, 529];
  const WAITS: [named: number, waits: number][] = [[5 * MINUTE, 5 * MINUTE], [60 * MINUTE, 15 * MINUTE], [0, 10 * MINUTE]];
  const CASES = (["model", "embedding"] as const).flatMap((kind) => STATUSES.flatMap((status) => WAITS.map(([named, waits]) => [kind, status, named, waits] as const)));

  it.each(CASES)("%s %i that names %i ms: tested again after %i ms", async (kind, status, named, waits) => {
    const down = { own: true, test: true };
    const model = scripted({
      split: (p) => (kind === "model" && down.own ? fail() : splitByQuestion(p.prompt)),
      test: () => (kind === "model" && down.test ? fail() : "OK"),
    });
    const p = providers();
    p.embedding = async () => ({
      model: "test-embed:2",
      embed: async (texts) => {
        if (kind === "embedding" && down[texts.length === 1 ? "test" : "own"]) fail();
        return texts.map(() => Float32Array.from([1, 0]));
      },
    });
    function fail(): never {
      // The server model names the wait in a header, the embedding client on its error.
      throw failure(kind === "model" ? { statusCode: status, responseHeaders: named ? { "retry-after": String(named / 1000) } : {} } : { httpStatus: status, retryAfterMs: named });
    }
    const h = running(model, p);
    await h.turns([[JOB, kind === "model" ? 1 : 10]]);

    for (const tries of [0, 0]) {
      await h.due();
      expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries, next_at: h.clock.now + waits });
    }
    down.test = false;
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 1, next_at: h.clock.now + waits });
  });
});

describe("a named wait never sets the class", () => {
  const HEADER = { "retry-after": "2" };
  const body = (inner: string) => JSON.stringify({ error: { message: `[fake-router/model] ${inner} ${MARKER}` } });
  const CREDIT = "[400]: Your credit balance is too low";

  /** One session whose every call meets this error, while the small test call is answered. */
  async function always(fields: Record<string, unknown>) {
    const model = scripted({ split: () => { throw failure(fields); } });
    const h = running(model);
    await h.turns([[JOB, 1]]);
    await h.due();
    return { h, calls: () => [model.of("split").length, model.of("test").length] };
  }

  it.each<[string, Record<string, unknown>]>([
    ["a header", { responseHeaders: HEADER }],
    ["its body", { responseBody: body("Unavailable (reset after 2s)") }],
  ])("ends a session after 3 calls of its own for a 503 that names its wait in %s", async (_where, named) => {
    const { h, calls } = await always({ statusCode: 503, ...named });
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, next_at: h.clock.now + 2_000 });
    await times(5, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "failed", tries: 3, reason: expect.stringContaining("status=503 provider=openai") });
    expect(calls()).toEqual([3, 3]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a 503 about credit with a header", { statusCode: 503, responseHeaders: HEADER, responseBody: body(CREDIT) }, "model_call_failed status=503"],
    ["a 503 about credit with a reset in its body", { statusCode: 503, responseBody: body(`${CREDIT} (reset after 2s)`) }, "model_call_failed status=503"],
    ["a 429 with a header", { statusCode: 429, responseHeaders: HEADER }, "provider_quota kind=rate_limit status=429"],
    ["a 429 with a reset in its body", { statusCode: 429, responseBody: body("Slow down (reset after 2s)") }, "provider_quota kind=rate_limit status=429"],
    ["a refused key with a header", { statusCode: 401, responseHeaders: HEADER }, "model_call_failed status=401"],
    ["a paused provider", { name: "ProviderPausedError", retryAfterMs: 2_000 }, "provider_quota kind=paused"],
  ])("never costs a try for %s, and is tested when it says", async (_name, fields, reason) => {
    const { h, calls } = await always(fields);
    await times(9, () => h.due());
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: `${reason} provider=openai step=split`, next_at: h.clock.now + 2_000 });
    expect(calls()).toEqual([10, 9]);
  });

  it("keeps the wait that a refused embedding key names", async () => {
    const p = providers();
    p.embedding = async () => ({
      model: "test-embed:2",
      embed: async () => {
        throw failure({ httpStatus: 401, retryAfterMs: 5 * MINUTE });
      },
    });
    const h = running(scripted(), p);
    await h.turns([[JOB, 10]]);
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, next_at: h.clock.now + 5 * MINUTE });
  });

  it("keeps the wait that a refused JEV key names", async () => {
    const p = providers();
    p.fail = () => new Response("no", { status: 401, headers: { "retry-after": "300" } });
    const h = running(scripted(), p);
    // The decision provider is only asked once two sessions did the same kind of work.
    await h.turns([[JOB, 10]], "ag0");
    await h.due();
    await h.turns([[JOB, 10]], "ag1");
    await h.due();
    expect(h.state("sess-ag1")).toMatchObject({ status: "waiting", tries: 0, reason: expect.stringContaining("provider=jev"), next_at: h.clock.now + 5 * MINUTE });
  });
});
