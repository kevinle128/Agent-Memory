/**
 * The places of the analysis: up to 3 sessions are read at once, and the steps after the read run for one session at a time.
 * A session is `sess-<agent>`, and a model call names the session that it is for.
 */

import { describe, expect, it } from "vitest";
import type { LLMRunParams } from "../core/types.js";
import { busyTurn, captured, captureTurn, nameAnswer, providers, rebuildTurn, running, scripted, sentLines, splitByLetter, splitByQuestion, SUMMARY } from "./run-test-support.js";
import { T0 } from "./test-support.js";

const JOB = "fix the failing build";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The first turn of each session ended just after `T0`, so each is due now, and none has rested for 3 hours. */
const DUE = T0 + HOUR + MINUTE;

type Running = ReturnType<typeof running>;
type Model = ReturnType<typeof scripted>;

/** A door that a test opens when it wants the calls behind it to end. */
const door = () => {
  let open!: () => void;
  const shut = new Promise<void>((resolve) => (open = resolve));
  return { open, shut };
};
const summary = () => JSON.stringify({ summary: SUMMARY });
/** A long limit: a busy machine is slow. */
const poll = <T>(read: () => T) => expect.poll(read, { timeout: 20_000, interval: 5 });
const of = (model: Model, step: "split" | "summary", session: string) => model.of(step).filter((c) => c.sessionId === `sess-${session}`).length;
const begin = async (h: Running, agents: string[]) => {
  for (const agent of agents) await h.turns([[JOB, 10]], agent);
  h.clock.now = DUE;
  return h.worker.runDue();
};
/** The turns of the agents, and then the first pass over them, which the test does not wait for. */
const pass = async (h: Running, agents: string[]) => {
  for (const agent of agents) await h.turns([[JOB, 10]], agent);
  h.clock.now = DUE;
  return { done: h.worker.runDue() };
};
const state = (h: Running, agent: string) => h.state(`sess-${agent}`) as unknown as Record<string, unknown>;
const tasksOf = (h: Running, agent: string) => h.tasks("team-1", `sess-${agent}`);

describe("the reads", () => {
  it("split three sessions at once while a fourth waits, and send the windows of each session in order", async () => {
    const waiting: { session: string; window: number; open: () => void }[] = [];
    const model = scripted({
      split: async (p) => {
        const d = door();
        waiting.push({ session: p.sessionId!, window: p.prompt.includes("looked at step 0 of") ? 1 : 2, open: d.open });
        await d.shut;
        return splitByQuestion(p.prompt);
      },
    });
    const h = running(model);
    const agents = ["a", "b", "c", "d"];
    for (const [i, agent] of agents.entries()) {
      const lines = ["ask for A", ...Array.from({ length: 600 }, (_, n) => `looked at step ${n} of ${agent}`)];
      captureTurn(h, `turn-${agent}`, lines, { session: `sess-${agent}`, endedAt: T0 + i, calls: true });
    }
    h.clock.now = DUE;
    let ended = false;
    const done = h.worker.runDue().then(() => (ended = true));

    await poll(() => waiting.length).toBe(3);
    expect(waiting.map((w) => w.session).sort()).toEqual(["sess-a", "sess-b", "sess-c"]);
    const order: string[] = [];
    while (!ended) {
      const next = waiting.shift();
      if (next) {
        order.push(`${next.session}/${next.window}`);
        next.open();
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await done;

    for (const agent of agents) expect(order.filter((o) => o.startsWith(`sess-${agent}/`))).toEqual([`sess-${agent}/1`, `sess-${agent}/2`]);
  });

  it("split a session that becomes due after the pass began, while the steps of another one run", async () => {
    const steps = door();
    const model = scripted({ summary: async (p) => (p.sessionId === "sess-a" && (await steps.shut), summary()) });
    const h = running(model);
    const first = await pass(h, ["a"]);
    await poll(() => of(model, "summary", "a")).toBe(1);

    await h.turns([[JOB, 10]], "b");
    h.clock.now = DUE + HOUR;
    // The next tick of the timer.
    await h.worker.runDue();

    await poll(() => of(model, "split", "b")).toBe(1);
    expect(state(h, "a")).toMatchObject({ status: "running" });
    steps.open();
    await first.done;
    expect(state(h, "b")).toMatchObject({ status: "done" });
  });

  it("take a failed session whose model changes after the pass began", async () => {
    const steps = door();
    const model = scripted({ summary: async (p) => (p.sessionId === "sess-a" && (await steps.shut), summary()) });
    const h = running(model);
    await h.turns([[JOB, 10]], "f");
    h.store.connection().exec("UPDATE skill_suggestion_sessions SET status = 'failed' WHERE session_id = 'sess-f'");
    const first = await pass(h, ["a"]);
    await poll(() => of(model, "summary", "a")).toBe(1);

    h.h.models = async () => ({ model: "another-model" });
    await h.worker.runDue();

    await poll(() => of(model, "split", "f")).toBe(1);
    expect(state(h, "a")).toMatchObject({ status: "running" });
    steps.open();
    await first.done;
    expect(state(h, "f")).toMatchObject({ status: "done" });
  });

  it("stores the judge rows of a session while the steps of another one wait for a pair answer", async () => {
    const answer = door();
    let hold = false;
    const p = providers();
    const real = p.fetcher;
    p.fetcher = (async (url: unknown, init?: RequestInit) => (hold && (await answer.shut), real(url as string, init))) as typeof fetch;
    const h = running(scripted(), p, { sessionsFile: true });
    h.store.enableSkillLoads(T0 - 1000);
    await begin(h, ["p"]);
    hold = true;
    const first = await pass(h, ["a"]);
    await poll(() => tasksOf(h, "a")[0]?.steps.get(4)?.status).toBe("passed");

    const load = { tool_use: { id: "r1", name: "Read", input: { file_path: "/work/skills/build/SKILL.md" } }, tool_result: { type: "tool_result", tool_use_id: "r1", content: "1\t---" } };
    await h.turns([[JOB, 10, undefined, [load]]], "b");
    h.clock.now = DUE + HOUR;
    await h.worker.runDue();

    const rows = () => h.store.connection().prepare("SELECT 1 FROM skill_use_judgements WHERE session_id = 'sess-b'").all();
    await poll(() => rows().length).toBe(1);
    expect(state(h, "a")).toMatchObject({ status: "running" });
    answer.open();
    await first.done;
  });

  it("have 3 split calls open at once at most, and the step calls of two sessions never overlap", async () => {
    let splits = 0;
    let most = 0;
    const open = new Map<string, number>();
    let overlaps = 0;
    /** A few passes of the event loop, so that every call that can start beside this one does. */
    const later = async () => {
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    const inStep = async <T>(session: string, answer: T) => {
      open.set(session, (open.get(session) ?? 0) + 1);
      if ([...open.values()].filter(Boolean).length > 1) overlaps++;
      await later();
      open.set(session, open.get(session)! - 1);
      return answer;
    };
    const model = scripted({
      split: async (p) => {
        most = Math.max(most, ++splits);
        await later();
        splits--;
        return splitByQuestion(p.prompt);
      },
      summary: (p) => inStep(p.sessionId!, summary()),
    });
    const h = running(model);
    await begin(h, ["a", "b", "c", "d"]);

    expect(most).toBe(3);
    expect(overlaps).toBe(0);
    for (const agent of ["a", "b", "c", "d"]) expect(state(h, agent)).toMatchObject({ status: "done" });
  });
});

describe("a restart during the reads and the steps", () => {
  it("asks nothing again that was stored, and each session loses one try at most", async () => {
    const held = door();
    let holding = false;
    const windows = (p: LLMRunParams) => (p.prompt.includes("looked at step 0\n") ? 1 : 2);
    const model = scripted({
      split: async (p) => {
        if (holding && p.sessionId !== "sess-a" && (p.sessionId !== "sess-b" || windows(p) === 2)) await held.shut;
        return splitByQuestion(p.prompt);
      },
      name: async () => {
        if (holding) await held.shut;
        return JSON.stringify({ groups: [{ id: 0, title: "t", why: "w", skill: "" }] });
      },
    });
    const h = running(model);
    await begin(h, ["p", "q"]);
    const before = { summaries: model.of("summary").length, judged: h.p.judged.length };
    holding = true;
    await h.turns([[JOB, 10]], "a");
    captureTurn(h, "turn-b", ["ask for A", ...Array.from({ length: 600 }, (_, n) => `looked at step ${n}`)], { session: "sess-b", endedAt: T0 + 2000, calls: true });
    for (const agent of ["c", "d"]) await h.turns([[JOB, 10]], agent);
    h.clock.now = DUE;
    const first = h.worker.runDue();
    // Three reads wait for their split, and the steps of `a` wait for the name of its group.
    await poll(() => [of(model, "split", "b"), of(model, "split", "c"), of(model, "split", "d"), model.of("name").length]).toEqual([2, 1, 1, 1]);
    const paid = { summaries: model.of("summary").length, judged: h.p.judged.length };
    expect(paid.summaries).toBe(before.summaries + 1);
    h.worker.stop();
    held.open();
    await first;

    holding = false;
    h.entry.worker = h.start();
    for (const agent of ["a", "b", "c", "d"]) expect(state(h, agent).tries).toBeLessThanOrEqual(1);
    await h.due();
    await h.due();

    for (const agent of ["a", "b", "c", "d"]) expect(state(h, agent)).toMatchObject({ status: "done" });
    // The first window of `b` was kept, and the split of `a` was stored.
    expect([of(model, "split", "a"), of(model, "split", "b")]).toEqual([1, 3]);
    expect(of(model, "summary", "a")).toBe(1);
    // Every pair was asked once.
    const pairs = h.p.judged.flatMap((b) => (b.state.pairs ?? []).map((x) => x.task_a.detail + x.task_b.detail));
    const asked = h.p.audit.filter((r) => r.question_version === "skill-suggestion-pair/v1").map((r) => [r.evidence.task_id, r.evidence.other_task_id].sort().join());
    expect(new Set(asked).size).toBe(asked.length);
    expect(pairs.length).toBe(asked.length);
  });
});

describe("a provider that one read finds down", () => {
  it.each<[string, object]>([
    ["refuses the call", { statusCode: 429 }],
    ["does not answer in time", { name: "TimeoutError" }],
  ])("stays stopped when other reads end well later, and no session loses a try, when it %s", async (_case, failure) => {
    const called = door();
    const failed = door();
    let others = 0;
    const model = scripted({
      split: async (p) => {
        if (p.sessionId === "sess-a") {
          await called.shut;
          failed.open();
          throw Object.assign(new Error("down"), failure);
        }
        if (++others === 2) called.open();
        await failed.shut;
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
        return splitByQuestion(p.prompt);
      },
    });
    const h = running(model);
    await begin(h, ["a", "b", "c"]);

    const stop = h.rows("providers").find((p) => p.provider === "model")!;
    expect(stop).toMatchObject({ step: "split", since: DUE, next_at: DUE + 10 * MINUTE });
    expect([tasksOf(h, "b").length, tasksOf(h, "c").length]).toEqual([1, 1]);
    for (const agent of ["a", "b", "c"]) expect(state(h, agent)).toMatchObject({ status: "waiting", tries: 0 });
  });
});

describe("what a pass looks at once in a tick", () => {
  it("runs a session of an owed team once when the switch reads on for the look and off for the run", async () => {
    const h = running();
    h.p.team = async () => ({ on: false, wasOn: () => true });
    await begin(h, ["a"]);
    expect(state(h, "a")).toMatchObject({ status: "skipped", reason: "team_off" });
    let reads = 0;
    h.p.team = async () => {
      // The end of the test, also when the pass goes round without a pause.
      if (++reads === 20) h.worker.stop();
      return { on: reads % 2 === 1, wasOn: () => true };
    };

    await h.worker.runDue();
    // One read of the look for owed teams, and one of the run.
    expect(reads).toBe(2);
    expect(state(h, "a")).toMatchObject({ status: "skipped", reason: "team_off" });

    // The next tick tries again.
    await h.worker.runDue();
    expect(reads).toBe(4);
  });

  it("goes on with the active runs when a fill fails, and takes due sessions again at the next tick", async () => {
    const held = door();
    const model = scripted({ split: async (p) => ((p.sessionId === "sess-a" || p.sessionId === "sess-b") && (await held.shut), splitByQuestion(p.prompt)) });
    const h = running(model);
    const models = h.h.models!;
    let broken = false;
    h.h.models = async () => {
      if (broken) throw new Error("no models");
      return models();
    };
    const first = await pass(h, ["a", "b"]);
    await poll(() => model.of("split").length).toBe(2);

    broken = true;
    await h.turns([[JOB, 10]], "c");
    h.clock.now = DUE + HOUR;
    await h.worker.runDue();
    await poll(() => h.logs.filter((l) => l.includes("the worker stopped a pass")).length).toBe(1);
    expect(of(model, "split", "c")).toBe(0);

    broken = false;
    await h.worker.runDue();
    await poll(() => of(model, "split", "c")).toBe(1);
    expect([state(h, "a").status, state(h, "b").status]).toEqual(["running", "running"]);
    held.open();
    await first.done;
    for (const agent of ["a", "b", "c"]) expect(state(h, agent)).toMatchObject({ status: "done" });

    // Every place is free again.
    await h.turns([[JOB, 10]], "d");
    await h.due();
    expect(state(h, "d")).toMatchObject({ status: "done" });
  });
});

describe("a read of one session beside the steps of another", () => {
  /**
   * `p`, `q` and `b` are done and are one group. While a call of the steps of `a` is open, the person corrects the finished
   * task of `b`, and the read of `b` gives that task a new id.
   */
  it.each<["pair" | "name" | "check"]>([["pair"], ["name"], ["check"]])("decides on the group of now when the %s call is open", async (call) => {
    const answer = door();
    let hold = false;
    let open = 0;
    const wait = async (of: string) => {
      if (!hold || of !== call) return;
      hold = false;
      open++;
      await answer.shut;
    };
    const p = providers();
    const real = p.fetcher;
    p.fetcher = (async (url: unknown, init?: RequestInit) => {
      const { state: sent } = JSON.parse(String(init?.body)) as { state: { pairs?: unknown; tasks?: unknown } };
      await wait(sent.pairs ? "pair" : sent.tasks ? "check" : "test");
      return real(url as string, init);
    }) as typeof fetch;
    const model = scripted({
      split: (params) => splitByLetter(params.prompt),
      name: async () => (await wait("name"), nameAnswer("fix-build")),
    });
    const h = running(model, p);
    for (const agent of ["p", "q", "b"]) busyTurn(h, `${agent}-first`, ["A start"], { session: `sess-${agent}`, endedAt: T0 });
    h.clock.now = DUE;
    await h.worker.runDue();
    const old = tasksOf(h, "b")[0]!.taskId;
    expect(h.rows("group_members")).toHaveLength(3);

    hold = true;
    busyTurn(h, "a-first", ["A start"], { session: "sess-a", endedAt: T0 });
    const done = h.worker.runDue();
    await poll(() => open).toBe(1);
    h.clock.now = DUE + 2 * HOUR;
    busyTurn(h, "b-second", ["A that was wrong, fix it again"], { session: "sess-b", endedAt: DUE + 2 * HOUR });
    // The next step of `b`, 3 hours after its read. The tick wakes the pass.
    h.clock.now = DUE + 3 * HOUR;
    await h.worker.runDue();
    await poll(() => tasksOf(h, "b")[0]!.taskId !== old).toBe(true);
    expect(state(h, "a")).toMatchObject({ status: "running" });
    answer.open();
    await done;

    const rows = ["tasks", "steps", "group_members"].flatMap((table) => h.rows(table).filter((r) => r.task_id === old));
    expect(rows).toEqual([]);
    const members = h.rows("group_members").map((m) => m.task_id);
    expect(members.sort()).toEqual(["p", "q", "a", "b"].map((agent) => tasksOf(h, agent)[0]!.taskId).sort());
    for (const agent of ["p", "q", "a", "b"]) expect(state(h, agent)).toMatchObject({ status: "done" });
    // The check that counts is of the four members of now.
    expect(h.p.judged.filter((b) => b.state.tasks).at(-1)!.state.tasks).toHaveLength(4);
  });
});

describe("the calls of a fixed set of sessions", () => {
  it("are as many as with one session at a time", async () => {
    const h = running();
    await begin(h, ["a", "b", "c", "d"]);

    expect({
      split: h.model.of("split").length,
      summary: h.model.of("summary").length,
      name: h.model.of("name").length,
      embed: h.p.embedded.length,
      pairs: h.p.judged.filter((b) => b.state.pairs).length,
      groups: h.p.judged.filter((b) => b.state.tasks).length,
      test: h.model.of("test").length + h.p.tests.length,
    }).toEqual({ split: 4, summary: 4, name: 2, embed: 4, pairs: 3, groups: 2, test: 0 });
  });
});

/**
 * Session `x` is read while session `z` holds the step place, so that the split of `x` is stored and its steps are open.
 * The clock has then moved on, so that the read of `x` and a later take of it have different times.
 */
async function parked() {
  const z = door();
  const x = { summary: (): string | Promise<string> => summary() };
  const model = scripted({
    summary: async (p) => {
      if (p.sessionId === "sess-x") return x.summary();
      if (p.sessionId === "sess-z") await z.shut;
      return summary();
    },
  });
  const h = running(model);
  const first = await pass(h, ["z", "x"]);
  await poll(() => tasksOf(h, "x").length === 1 && of(model, "summary", "z") === 1).toBe(true);
  expect(state(h, "x")).toMatchObject({ status: "waiting", part_end: expect.any(Number) });
  h.clock.now = DUE + 20 * MINUTE;
  const release = async () => {
    z.open();
    await first.done;
  };
  const at = async (time: number) => {
    h.clock.now = time;
    await h.worker.runDue();
  };
  const turnOfX = () => h.store.connection().prepare("SELECT turn_id, ended_at FROM device_capture_turns WHERE session_id = 'sess-x'").get() as { turn_id: string; ended_at: number };
  return { h, x, model, z, first, release, at, turnOfX };
}

/** The next read of a session whose split was stored comes 3 hours after that read, and not after its later steps. */
const NEXT_READ = DUE + 3 * HOUR;
/** The split and summary calls for `x`, and all pair calls: only `x` has another task to compare with. */
const calls = (h: Running, model: Model) => [of(model, "split", "x"), of(model, "summary", "x"), h.p.judged.filter((b) => b.state.pairs).length];
const noPart = { part_from: null, part_end: null };
/** A part that the row keeps, and no turn that no run has taken. */
const kept = { part_from: expect.any(Number), part_end: expect.any(Number), unread_from: null };
const unread = { ...noPart, unread_from: expect.any(Number) };
const read = { ...noPart, unread_from: null };
/** The row of `x`, with the place that takes it next. */
const rowOfX = (h: Running) => {
  const { split } = h.entry.worker as unknown as { split: Map<string, unknown> };
  return { ...state(h, "x"), place: split.has(JSON.stringify(["user-a", "sess-x"])) ? "steps" : "read" };
};

describe("a session whose split is stored", () => {
  it("runs its steps when the step place is free, and reads next 3 hours after the read", async () => {
    const { h, model, release } = await parked();
    await release();

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: NEXT_READ, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([1, 1, 1]);
  });

  it("stays for the step place while its steps wait for a provider", async () => {
    const { h, x, model, release, at } = await parked();
    let refused = false;
    x.summary = () => {
      if (refused) return summary();
      refused = true;
      throw Object.assign(new Error("down"), { statusCode: 429 });
    };
    await release();
    expect(rowOfX(h)).toMatchObject({ status: "waiting", ...kept, next_at: h.clock.now + 10 * MINUTE, tries: 0, place: "steps" });
    expect(calls(h, model)).toEqual([1, 1, 0]);

    await at(h.clock.now + 10 * MINUTE);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: NEXT_READ, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([1, 2, 1]);
  });

  it("stays for the step place while a late turn of the part has no history", async () => {
    const { h, model, release, at } = await parked();
    const history = (done: number) => h.store.connection().prepare("UPDATE device_capture_turns SET l0_done = ? WHERE session_id = 'sess-x'").run(done);
    history(0);
    await release();
    expect(rowOfX(h)).toMatchObject({ status: "waiting", ...kept, next_at: h.clock.now + 10 * MINUTE, tries: 0, place: "steps" });
    expect(calls(h, model)).toEqual([1, 0, 0]);

    history(1);
    await at(h.clock.now + 10 * MINUTE);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: NEXT_READ, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([1, 1, 1]);
  });

  it("stays for the step place while the switch of its team cannot be read", async () => {
    const { h, model, release, at } = await parked();
    const team = h.p.team;
    h.p.team = async () => {
      throw new Error("no switch");
    };
    await release();
    expect(rowOfX(h)).toMatchObject({ status: "waiting", reason: "team_switch_unread", ...kept, next_at: h.clock.now + 10 * MINUTE, tries: 0, place: "steps" });
    expect(calls(h, model)).toEqual([1, 0, 0]);

    h.p.team = team;
    await at(h.clock.now + 10 * MINUTE);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: NEXT_READ, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([1, 1, 1]);
  });

  it("ends as off when its team goes off between the read and the steps", async () => {
    const { h, model, release } = await parked();
    h.p.team = async () => ({ on: false, wasOn: () => true });
    await release();

    expect(rowOfX(h)).toMatchObject({ status: "skipped", reason: "team_off", ...unread, tries: 0, place: "read" });
    expect(h.rows("owed").map((o) => o.session_id)).toContain("sess-x");
    expect(calls(h, model)).toEqual([1, 0, 0]);
  });

  it("runs the steps of the old part first when a new turn arrives before them", async () => {
    const { h, model, release, at } = await parked();
    await h.turns([[JOB, 10]], "x");
    await release();
    expect(rowOfX(h)).toMatchObject({ status: "waiting", ...unread, next_at: NEXT_READ, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([1, 1, 1]);

    await at(NEXT_READ);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: NEXT_READ + 3 * HOUR, tries: 0, place: "read" });
    expect(calls(h, model).slice(0, 2)).toEqual([2, 2]);
  });

  it("goes to a read place for its next part when a new turn arrives during the steps", async () => {
    const { h, x, model, release, at } = await parked();
    const steps = door();
    x.summary = async () => (await steps.shut, summary());
    const released = release();
    await poll(() => of(model, "summary", "x")).toBe(1);
    await h.turns([[JOB, 10]], "x");
    steps.open();
    await released;
    expect(rowOfX(h)).toMatchObject({ status: "waiting", ...unread, next_at: NEXT_READ, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([1, 1, 1]);

    await at(NEXT_READ);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: NEXT_READ + 3 * HOUR, tries: 0, place: "read" });
    expect(calls(h, model).slice(0, 2)).toEqual([2, 2]);
  });

  it("splits the new items of a turn that is opened again, and sends each item once", async () => {
    const { h, model, release, at, turnOfX } = await parked();
    const { turn_id, ended_at } = turnOfX();
    const more = Array.from({ length: 10 }, (_, i) => captured(`s${90 + i}.0`, `looked again ${i}`));
    rebuildTurn(h, turn_id, (items) => [...items, ...more], ended_at);
    await release();

    // The opened turn is noted as unread, so the row waits for a next read, which finds nothing more to send.
    expect(rowOfX(h)).toMatchObject({ status: "waiting", ...unread, next_at: NEXT_READ, tries: 0, place: "read" });
    // The new lines are a second task, with its own summary and pair call.
    expect(calls(h, model)).toEqual([2, 2, 2]);
    await at(NEXT_READ);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([2, 2, 2]);
    const again = sentLines(model).filter((t) => t.startsWith("looked again"));
    expect(again).toEqual(more.map((m) => m.text));
  });

  it("gives the part back when the new items are too few, and the next read takes them and the open steps", async () => {
    const { h, model, release, at, turnOfX } = await parked();
    const { turn_id, ended_at } = turnOfX();
    rebuildTurn(h, turn_id, (items) => [...items, captured("s90.0", "looked again")], ended_at);
    await release();
    // The part went back, and the next read comes at the next 3 hour step of the row.
    expect(rowOfX(h)).toMatchObject({ status: "waiting", ...unread, tries: 0, place: "read" });
    expect(Number(state(h, "x").next_at)).toBeGreaterThan(h.clock.now);
    expect(calls(h, model)).toEqual([1, 0, 0]);

    await at(Number(state(h, "x").next_at));

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([2, 1, 1]);
  });

  it("fails after the third try without a new turn, and a read place takes it when a model changes", async () => {
    const { h, x, model, release, at } = await parked();
    h.store.connection().exec("UPDATE skill_suggestion_sessions SET tries = 2 WHERE session_id = 'sess-x'");
    x.summary = () => {
      throw new Error("broken");
    };
    await release();
    expect(rowOfX(h)).toMatchObject({ status: "failed", ...kept, tries: 3, place: "read" });
    expect(calls(h, model)).toEqual([1, 1, 0]);

    const next = scripted({}, "another-model");
    h.use(next);
    const later = DUE + HOUR;
    await at(later);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: later + 3 * HOUR, tries: 0, place: "read" });
    expect(calls(h, next)).toEqual([0, 1, 1]);
  });

  it("gets its part back with new tries after the third try when a new turn is there", async () => {
    const { h, x, model, release, at } = await parked();
    h.store.connection().exec("UPDATE skill_suggestion_sessions SET tries = 2 WHERE session_id = 'sess-x'");
    x.summary = () => {
      throw new Error("broken");
    };
    await h.turns([[JOB, 10]], "x");
    await release();
    expect(rowOfX(h)).toMatchObject({ status: "waiting", ...unread, next_at: NEXT_READ, tries: 0, place: "read" });
    expect(calls(h, model)).toEqual([1, 1, 0]);

    x.summary = () => summary();
    await at(NEXT_READ);

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: NEXT_READ + 3 * HOUR, tries: 0, place: "read" });
    expect(of(model, "split", "x")).toBe(2);
  });

  it("goes through a read place after a restart, asks nothing, and then runs its steps", async () => {
    const { h, model, z, first } = await parked();
    h.worker.stop();
    z.open();
    await first.done;
    h.entry.worker = h.start();
    const later = h.clock.now + MINUTE;
    h.clock.now = later;
    await h.entry.worker.runDue();

    expect(rowOfX(h)).toMatchObject({ status: "done", ...read, next_at: later + 3 * HOUR, tries: 0, place: "read" });
    // `z` still waits after its cut run, so `x` has no task to compare with yet.
    expect(calls(h, model)).toEqual([1, 1, 0]);
  });
});
