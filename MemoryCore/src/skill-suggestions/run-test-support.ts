/**
 * A capture setup whose search runs the real steps: the server model answers from a script, the embedder reads a topic from the
 * text, the decision provider is the real JEV client with a scripted server, and the catalog is a list. The pair question goes to
 * JEV unless a test chooses a text model.
 */

import { afterEach } from "vitest";
import type { DecisionRuntimeConfig } from "../core/decision/decision-runner.js";
import type { LLMRunParams, LLMRunner } from "../core/types.js";
import type { DecisionRecord } from "../metadata/types.js";
import type { CatalogEntry } from "./catalog.js";
import type { Embedder } from "./compare.js";
import { STAGES, type Model, type ModelStep } from "./model.js";
import { currentModels, skillSuggestionSteps, type StepDeps } from "./steps.js";
import { RUN_EVERY_MS, SkillSuggestionStore, type Task } from "./store.js";
import { T0, USER, batch, mark, setup, toolLoop, type ToolBlocks } from "./test-support.js";
import { MIN_MODEL_CALLS, type SkillSuggestionWorker } from "./worker.js";

export const KIND = "Diagnose a failing build: read the logs, find the root cause, patch the code and verify; most effort: tracing the cause across two modules";
export const SUMMARY = "Fix a failing build of a service by reading its logs and patching the cause.";
/** A kind of work that the fake embedder keeps apart: its summary names a database. */
export const OTHER_SUMMARY = "Tune a slow database query by reading its plan and changing the index.";

export const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

export interface SplitTaskReply {
  label: string;
  segments: string[];
  parent_task: string;
  status: string;
  pattern: string;
  work_kind: string;
  continues?: string;
}

/** A split with one task for each question of the history. */
export function splitByQuestion(body: string, over: Partial<SplitTaskReply> = {}): string {
  const groups: { label: string; ids: string[] }[] = [];
  for (const [, id, role, text] of body.matchAll(/^\[(t\d+)\] ([A-Z ]+): ([^\n]*)$/gm)) {
    if (role === "USER" || !groups.length) groups.push({ label: text!, ids: [] });
    groups.at(-1)!.ids.push(id!);
  }
  const tasks: SplitTaskReply[] = groups.map((g) => ({
    label: g.label, segments: [`${g.ids[0]}-${g.ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: KIND, ...over,
  }));
  return JSON.stringify({ tasks });
}

/**
 * A split that puts each line into the task of the first capital letter that stands alone in it, and goes on with the known task
 * of that letter. A task stays open after a line with "(open)" until a line with "(done)".
 */
export function splitByLetter(prompt: string, over: (letter: string) => Partial<SplitTaskReply> = () => ({})): string {
  const known = new Map([...prompt.matchAll(/^\[(k\d+)\] (?:done|open): task (\w)/gm)].map((m) => [m[2]!, m[1]!]));
  const groups = new Map<string, { ids: string[]; open: boolean }>();
  for (const [, id, text] of prompt.matchAll(/^\[(t\d+)\] [A-Z ]+: (.*)$/gm)) {
    const letter = /\b[A-Z]\b/.exec(text!)?.[0] ?? "Z";
    const group = groups.get(letter) ?? { ids: [], open: false };
    group.ids.push(id!);
    if (text!.includes("(open)")) group.open = true;
    if (text!.includes("(done)")) group.open = false;
    groups.set(letter, group);
  }
  const tasks: SplitTaskReply[] = [...groups].map(([letter, g]) => ({
    label: `task ${letter} of the service`, segments: g.ids.map((id) => `${id}-${id}`), parent_task: "", status: g.open ? "ongoing" : "done",
    pattern: "execution", work_kind: KIND, continues: known.get(letter) ?? "", ...over(letter),
  }));
  return JSON.stringify({ tasks });
}

/** The text of each history line that a split call was asked about, call after call. */
export const sentLines = (model: ReturnType<typeof scripted>) =>
  model.of("split").flatMap((c) => [...c.prompt.matchAll(/^\[t\d+\] [A-Z ]+: (.*)$/gm)].map((m) => m[1]!));

export const nameAnswer = (skill: string) => JSON.stringify({ groups: [{ id: 0, title: "Sửa build lỗi", why: "Đều đọc log và vá nguyên nhân.", skill }] });

type Answer = (params: LLMRunParams, nth: number) => string | Promise<string>;

/** The answer of a text model that gives this word, or the word of each id, to every question of a call. */
export const words = (word: string | ((id: string) => string)): Answer => (p) =>
  JSON.stringify(Object.fromEntries(
    (JSON.parse(p.prompt) as { questions: { id: string }[] }).questions.map(({ id }) => [id, typeof word === "string" ? word : word(id)]),
  ));

export function scripted(answers: Partial<Record<ModelStep, Answer>> = {}, modelName = "scripted-model") {
  const calls: LLMRunParams[] = [];
  const of = (step: ModelStep) => calls.filter((c) => c.taskId === STAGES[step]);
  const standard: Record<ModelStep, Answer> = {
    split: (p) => splitByQuestion(p.prompt),
    summary: (p) => {
      const summary = p.prompt.includes("database") ? OTHER_SUMMARY : SUMMARY;
      return JSON.stringify({ summary: p.prompt.includes("leaky") ? `${summary} See ZZ-42.` : summary });
    },
    work_kind: (p) => JSON.stringify({ sentences: (JSON.parse(p.prompt) as { sentences: { n: number }[] }).sentences.map(({ n }) => ({ n, work_kind: KIND })) }),
    name: () => nameAnswer("fix-build"),
    judge: words("rather yes"),
    test: () => "OK",
  };
  const llm: LLMRunner = {
    modelName,
    run: async (params) => {
      calls.push(params);
      const step = (Object.keys(STAGES) as ModelStep[]).find((s) => STAGES[s] === params.taskId)!;
      return (answers[step] ?? standard[step])(params, of(step).length);
    },
  };
  return { llm, calls, of };
}

export interface JevBody {
  state: {
    pairs?: { index: number; task_a: { short: string; detail: string }; task_b: { short: string; detail: string } }[];
    tasks?: { index: number; short: string; detail: string }[];
  };
  questions: Record<string, { type: string; instructions: string }>;
}

export interface Providers {
  embedded: string[][];
  judged: JevBody[];
  audit: DecisionRecord[];
  embedding: () => Promise<Embedder | null>;
  config: DecisionRuntimeConfig | null;
  /** The probability for one question. */
  answer: (id: string, body: JevBody) => number;
  /** A failed reply in place of the answers, while it returns one. */
  fail: (body?: JevBody) => Response | undefined;
  /** The same for the small test call of a stopped provider; as `fail` unless a test sets it. */
  failTest: () => Response | undefined;
  /** Every test call, and the number of calls of sessions that got no answer. */
  tests: JevBody[];
  refused: number;
  record: (record: DecisionRecord) => void;
  fetcher: typeof fetch;
  catalog: (teamId: string) => Promise<CatalogEntry[] | null>;
  team: StepDeps["team"];
  /** The chosen model of the pair question, read for each call: JEV, or a model of a source. */
  pair: () => Model | "jev";
}

/** The embedding provider, the decision provider and the skill catalog, each replaceable by a test. */
export function providers(): Providers {
  const embedded: string[][] = [];
  const judged: JevBody[] = [];
  const audit: DecisionRecord[] = [];
  const p: Providers = {
    embedded,
    judged,
    audit,
    embedding: async () => ({
      model: "test-embed:2",
      embed: async (texts) => {
        embedded.push(texts);
        return texts.map((t) => Float32Array.from(t.includes("database") ? [0, 1] : [1, 0]));
      },
    }),
    config: { provider: "jev", endpoint: "https://jev.example.test/v1/systemone", model: "jev-latest", apiKey: "test-key", timeoutMs: 1000, version: 1 },
    answer: () => 0.9,
    fail: () => undefined,
    failTest: () => p.fail(),
    tests: [],
    refused: 0,
    record: (r) => void audit.push(r),
    fetcher: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as JevBody;
      const test = "test" in body.questions;
      // A call that is refused or gets no answer is counted before the fake throws or answers.
      if (!test) p.refused++;
      if (test) p.tests.push(body);
      const failed = test ? p.failTest() : p.fail(body);
      if (failed) return failed;
      if (!test) {
        p.refused--;
        judged.push(body);
      }
      const answers = Object.fromEntries(Object.keys(body.questions).map((id) => [id, { type: "noul", noul: p.answer(id, body) }]));
      return new Response(JSON.stringify({ model: "jev-test", answers }), { status: 200 });
    }) as typeof fetch,
    catalog: async () => [{ name: "fix-build", description: "Fix a failing build from its logs.", byName: false }],
    team: async () => ({ on: true, wasOn: () => true }),
    pair: () => "jev",
  };
  return p;
}

export function running(model = scripted(), p = providers(), install?: Parameters<typeof setup>[0]) {
  const h = setup(install);
  const db = () => new SkillSuggestionStore(h.store.connection());
  const use = (next: ReturnType<typeof scripted>) => {
    const deps = (): StepDeps => ({
      store: db(),
      model: () => ({ llm: next.llm, provider: "openai" }),
      pairModel: () => p.pair(),
      embedding: () => p.embedding(),
      decision: { loadConfig: async () => p.config, recordAudit: (r) => p.record(r), fetcher: p.fetcher },
      catalog: (teamId) => p.catalog(teamId),
      team: (teamId, userId) => p.team(teamId, userId),
      loads: (userId, teamId, sessionId, turns) => h.store.skillLoadsOfSession(userId, teamId, sessionId, turns),
      now: () => h.clock.now,
    });
    h.h.handler = (s) => skillSuggestionSteps(deps())(s);
    h.h.models = () => currentModels(deps());
    h.h.team = (teamId, userId) => p.team(teamId, userId);
  };
  use(model);
  const worker = h.start();
  const entry = { worker };
  cleanups.push(h.cleanup, () => entry.worker.stop());

  /** The next row of each device. */
  const seqs = new Map<string, number>();
  /** One turn for each question, of that many model calls, in the session of `agent`. */
  const turns = async (list: [question: string, calls: number, task?: string, made?: ToolBlocks[]][], agent = "ag1", who = USER) => {
    for (const [question, calls, task, made] of list) {
      const seq = seqs.get(who.deviceId) ?? 1;
      const rows = toolLoop(seq, agent, calls, question, made);
      const end = seq + rows.length - 1;
      await h.ingest(batch(`b-${seq}`, seq, end, rows, [mark(`t-${seq}`, agent, end, { ended_at: T0 + seq * 100, ...(task ? { task_id: task } : {}) })]), who);
      seqs.set(who.deviceId, end + 1);
    }
  };
  /** Runs every session that waits, however long it still has to, and after it has rested: then a part with little work runs too. */
  const due = async (w: SkillSuggestionWorker = entry.worker) => {
    const next = h.store.connection()
      .prepare("SELECT MAX(MAX(next_at, last_turn_end + ?)) AS at FROM skill_suggestion_sessions WHERE status = 'waiting'").get(RUN_EVERY_MS) as { at: number | null };
    h.clock.now = Math.max(h.clock.now, next.at ?? 0);
    await w.runDue();
  };
  const tasks = (team = "team-1", session = "sess-ag1") => db().tasks(team, USER.userId, session);
  /** The one task of a session. */
  const task = (agent: string, team = "team-1") => tasks(team, `sess-${agent}`)[0]!;
  const rows = (table: string) => h.store.connection().prepare(`SELECT * FROM skill_suggestion_${table}`).all() as Record<string, unknown>[];
  // Vectors are numbers and hold no text.
  const stored = () =>
    JSON.stringify(["sessions", "tasks", "steps", "parent_links", "groups", "group_members", "work", "providers"].map((t) =>
      rows(t).map(({ vector_work_kind: _a, vector_summary: _b, ...row }) => row),
    ));
  return { ...h, worker, entry, use, turns, due, tasks, task, rows, stored, model, p };
}

/** One captured turn of one team, written as the capture history leaves it. */
export function captureTurn(
  h: ReturnType<typeof running>, turn: string, texts: string[],
  /** `calls`: each line that the model made is a model call of its own. */
  o: { session?: string; endedAt?: number; team?: string; calls?: boolean } = {},
) {
  const session = o.session ?? "sess-long";
  const endedAt = o.endedAt ?? T0 + 1000;
  const db = h.store.connection();
  db.prepare(
    "INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, l0_done, timeline_done, resolved, team_id) VALUES ('dev-a', ?, ?, 'user-a', ?, 'claude', 1, ?, 1, 1, 1, 1, ?)",
  ).run(turn, turn, session, endedAt, o.team ?? "team-1");
  const add = db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES ('dev-a', ?, ?, ?, ?)");
  db.exec("BEGIN");
  texts.forEach((text, i) => add.run(turn, turn, i, JSON.stringify(captured(o.calls ? `s${i + 1}.0` : `s1.${i}`, text, endedAt))));
  db.exec("COMMIT");
  h.store.onTurnsChanged!([{ userId: "user-a", sessionId: session, agentKey: null, endedAt }]);
}

/** A captured turn with enough model calls that a part of it alone runs at once. Its lines name the turn, so each is unique. */
export function busyTurn(h: ReturnType<typeof running>, turn: string, texts: string[], o: Parameters<typeof captureTurn>[3] = {}) {
  const letter = /\b[A-Z]\b/.exec(texts[0]!)![0];
  const calls = Array.from({ length: MIN_MODEL_CALLS }, (_, i) => `looked at step ${i} of ${turn} for ${letter}`);
  captureTurn(h, turn, [...texts, ...calls], { ...o, calls: true });
}

/** The lines of the person that the split calls were asked about. */
export const asked = (model: ReturnType<typeof scripted>) => sentLines(model).filter((t) => !t.startsWith("looked"));

/** An item as the capture keeps it: what starts with "looked" is the model's. */
export const captured = (id: string, text: string, ts = T0) => ({ id, ts, type: text.startsWith("looked") ? "assistant_message" : "user_message", text });
export type Captured = ReturnType<typeof captured>;

/** The capture builds a turn again: it has these items then, and ends at `endedAt`. */
export function rebuildTurn(h: ReturnType<typeof running>, turn: string, edit: (items: Captured[]) => Captured[], endedAt: number) {
  const db = h.store.connection();
  const row = db.prepare("SELECT device_id, stream_id, user_id, session_id, agent_key FROM device_capture_turns WHERE turn_id = ?").get(turn) as Record<string, string | null>;
  const where = "device_id = ? AND stream_id = ? AND turn_id = ?";
  const key = [row.device_id!, row.stream_id!, turn];
  const items = (db.prepare(`SELECT item FROM device_capture_items WHERE ${where} ORDER BY idx`).all(...key) as { item: string }[]).map((r) => JSON.parse(r.item) as Captured);
  db.prepare(`DELETE FROM device_capture_items WHERE ${where}`).run(...key);
  const add = db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES (?, ?, ?, ?, ?)");
  edit(items).forEach((item, i) => add.run(...key, i, JSON.stringify(item)));
  db.prepare(`UPDATE device_capture_turns SET ended_at = ?, rev = rev + 1 WHERE ${where}`).run(endedAt, ...key);
  h.store.onTurnsChanged!([{ userId: row.user_id!, sessionId: row.session_id!, agentKey: row.agent_key ?? null, endedAt }]);
}

export const records = (task: Task) => [...task.steps].sort(([a], [b]) => a - b).map(([step, r]) => [step, r.status, r.reason]);
