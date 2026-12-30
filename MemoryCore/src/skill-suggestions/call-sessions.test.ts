/** A kept call of the search names each session whose text its input holds, so that a deletion of any of them reaches it. */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_LLM_CALL_LOG_CONFIG, LlmCallRecordingRunner, modelCallsWritten } from "../core/report/llm-call-recorder.js";
import { storedCalls } from "../core/report/model-call-test-support.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { LLMRunner } from "../core/types.js";
import { checkGroup } from "./check.js";
import { judgeCandidates } from "./compare.js";
import { textJudge } from "./judge.js";
import { STAGES, type Model } from "./model.js";
import { KIND, nameAnswer, providers, running, scripted, splitByQuestion, words } from "./run-test-support.js";
import { SkillSuggestionStore } from "./store.js";
import { USER } from "./test-support.js";

// Whether a record is written depends on the free space, so no test may depend on the disk of its machine.
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), statfsSync: () => ({ bsize: 4096, bavail: 1e9 }) }));

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const KEPT = [STAGES.split, STAGES.work_kind, STAGES.summary, STAGES.judge, STAGES.name];

let dir: string;
let file: VectorStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "call-sessions-"));
  file = new VectorStore(join(dir, "vectors.db"), 0);
  file.init();
});
afterEach(() => {
  file.close();
  rmSync(dir, { recursive: true, force: true });
});

const keeping = (llm: LLMRunner) => new LlmCallRecordingRunner(llm, {
  config: { ...DEFAULT_LLM_CALL_LOG_CONFIG, keepTextStages: KEPT }, getStore: () => file, getInstanceId: () => "inst-1",
});
const recorded = async () => (await modelCallsWritten(), storedCalls(dir));

/** The model of the run of task `a`, which answers the name of a group and, with `answers`, each question. */
const model = (answers = words("rather yes")): Model => ({
  llm: keeping({ modelName: "model-x", run: async (p) => (p.taskId === STAGES.name ? nameAnswer("fix-build") : answers(p, 1)) }),
  provider: "p",
  owner: { userId: "u-a", sessionId: "sess-a", llmCall: { teamId: "team-1" } },
});

const passed = (model: string) => ({ status: "passed" as const, reason: "", at: 1, model, promptVersion: "v" });

/** One task for each letter, each of an own user and session; task `c` is of a helper session under another root. */
function tasksOf(letters: string) {
  const db = new DatabaseSync(":memory:");
  const store = new SkillSuggestionStore(db);
  store.init();
  const insert = db.prepare(`INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, parent_task_id, status, work_kind, summary)
    VALUES (?, 'team-1', ?, ?, ?, 'l', '[]', NULL, 'done', 'work', ?)`);
  for (const l of letters) insert.run(`task-${l}`, `u-${l}`, l === "c" ? "helper-c" : `sess-${l}`, l === "c" ? "root-c" : `sess-${l}`, `Summary of ${l}`);
  return store;
}

const sessionsOf = (letters: string) =>
  [...letters].flatMap((l) => (l === "c" ? ["u-c/helper-c", "u-c/root-c"] : [`u-${l}/sess-${l}`])).sort();

/** Asks about task `a` and six candidates. */
async function askSixPairs(asked: Model) {
  const store = tasksOf("abcdefg");
  store.recordStep("task-a", 4, { ...passed(""), data: { candidates: [..."bcdefg"].map((l) => ({ taskId: `task-${l}`, score: 0.9 })) } });
  await judgeCandidates(store, textJudge(asked, () => {}), store.ref("task-a")!, passed, () => true, () => {});
}

describe("the pair question", () => {
  it("names the sessions of all tasks of its batch, for a helper session its own and its root", async () => {
    await askSixPairs(model());

    const calls = await recorded();
    expect(calls.map((c) => [c.stage, c.team_id, c.user_id])).toEqual([[STAGES.judge, "team-1", "u-a"]]);
    expect(calls[0]!.sessions.sort()).toEqual(sessionsOf("abcdefg"));
  });

  it("keeps one record for each try that got a text, also one that cannot be read", async () => {
    await expect(askSixPairs(model(() => "no JSON"))).rejects.toMatchObject({ final: true });

    expect((await recorded()).map((c) => [c.stage, c.answer])).toEqual(Array(3).fill([STAGES.judge, "no JSON"]));
  });
});

describe("the check of a group", () => {
  it("names the five members whose summaries name it, and then every member that it asks about", async () => {
    const store = tasksOf("abcdefgh");
    for (const [at, l] of [..."bcdefgh"].entries()) store.join("team-1", "task-a", `task-${l}`, at);
    const asked = model();

    await checkGroup({
      store, model: asked, judge: textJudge(asked, () => {}), catalog: async () => [], record: (status) => ({ ...passed(""), status }),
      taskId: "task-a", kept: () => {},
    }, store.groupOf("task-a")!, "team-1", () => true);

    const calls = await recorded();
    expect(calls.map((c) => [c.stage, c.team_id])).toEqual([[STAGES.name, "team-1"], [STAGES.judge, "team-1"]]);
    expect(calls[0]!.sessions.sort()).toEqual(sessionsOf("abcde"));
    expect(calls[1]!.sessions.sort()).toEqual(sessionsOf("abcdefgh"));
  });
});

describe("the calls of a search", () => {
  /** Three sessions do the same work, so the third run forms a group, names it and checks it. */
  async function search({ textPair = false, answers = {} as Parameters<typeof scripted>[0] } = {}) {
    const inner = scripted(answers);
    const llm = keeping(inner.llm);
    const p = providers();
    if (textPair) p.pair = () => ({ llm, provider: "openai" });
    const h = running({ ...inner, llm }, p);
    for (const agent of ["ag1", "ag2", "ag3"]) {
      await h.turns([["Fix the build", 10]], agent);
      await h.due();
    }
  }

  it("name the team in each record; with JEV the pair question gives none", async () => {
    // A sentence of too many words is asked for again, by the call for work kinds.
    const long = `${KIND} and then write down for the next person what was found in the logs today`;
    await search({ answers: { split: (p) => splitByQuestion(p.prompt, { work_kind: long }) } });

    const calls = await recorded();
    expect([...new Set(calls.map((c) => `${c.stage} ${c.team_id}`))].sort())
      .toEqual(KEPT.filter((s) => s !== STAGES.judge).map((s) => `${s} team-1`).sort());
  });

  it("are removed with the session of another member whose text they hold", async () => {
    await search({ textPair: true });
    const pairs = async () => (await recorded()).filter((c) => c.stage === STAGES.judge);
    expect((await pairs()).map((c) => [c.team_id, c.user_id])).toContainEqual(["team-1", USER.userId]);

    await file.deleteModelCalls("session", ["sess-ag1"], { userId: USER.userId, create: false });

    // The second run asked about the first task, and each later call holds it too.
    expect(await pairs()).toEqual([]);
    expect((await recorded()).filter((c) => c.stage === STAGES.split).map((c) => c.sessions)).toHaveLength(2);
  });
});
