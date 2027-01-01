/** A capture with skill loads whose sessions the real search splits, so that each test starts from the rows of its uses. */
import type { LangfuseConnection } from "../device-capture/langfuse-client.js";
import { turnSpans } from "../device-capture/langfuse-trace.js";
import type { StoredSkillLoad } from "../device-capture/store.js";
import { fakeLangfuse, sendJson, sessionTurnsOfTeam } from "../device-capture/test-support.js";
import { cleanups, providers, running, scripted, splitByQuestion } from "../skill-suggestions/run-test-support.js";
import { SkillSuggestionStore } from "../skill-suggestions/store.js";
import { T0, batch, claudeCall, mark, userText, type setup, USER } from "../skill-suggestions/test-support.js";
import type { Resolve } from "./group-uses.js";
import { skillJudge } from "./judge.js";
import { SkillJudgeWorker, type JudgeRuntime, type SkillJudgeOptions } from "./worker.js";

const DIR = "/work/skills";
export const skillFile = (name: string) => `${DIR}/${name}/SKILL.md`;
export const bodyText = (name: string) => `Base directory for this skill: ${DIR}/${name}\n\n# ${name}\n- one`;

/** One model call of a turn: the tool it asks for, what comes back, and the body of a skill that the next request carries. */
export interface Step {
  id: string;
  name: string;
  input: Record<string, unknown>;
  body?: string;
}
export const read = (id: string, skill: string, more: Record<string, unknown> = {}): Step => ({ id, name: "Read", input: { file_path: skillFile(skill), ...more } });
export const edit = (id: string, skill: string): Step => ({ id, name: "Edit", input: { file_path: skillFile(skill), old_string: "a", new_string: "b" } });
export const skillCall = (id: string, skill: string): Step => ({ id, name: "Skill", input: { skill }, body: bodyText(skill) });

/** One finished task for the whole session: each new part goes on with the task that is known. */
export const oneTask = (body: string) => {
  const ids = [...body.matchAll(/^\[(t\d+)\]/gm)].map((m) => m[1]);
  const continues = /^\[(k\d+)\] /m.exec(body)?.[1] ?? "";
  return JSON.stringify({ tasks: [{ label: "all", segments: [`${ids[0]}-${ids.at(-1)}`], parent_task: "", status: "done", pattern: "execution", work_kind: "work", continues }] });
};

type Row = Record<string, unknown>;

export function judged(o: { setup?: Parameters<typeof setup>[0] } = {}) {
  /** `out`: the persons who are not on. */
  const team = { on: true, wasOn: (_time: number) => true, ids: new Set(["team-1"]), out: new Set<string>() };
  const split = { answer: (body: string): string | Promise<string> => splitByQuestion(body) };
  const p = providers();
  p.team = async (teamId, userId) => ({ on: team.on && team.ids.has(teamId) && !team.out.has(userId), wasOn: team.wasOn });
  // The sessions file holds the skill loads; a capture without it gets no table of the judge.
  const h = running(scripted({ split: (params) => split.answer(params.prompt) }), p, o.setup ?? { sessionsFile: true });
  h.store.enableSkillLoads(T0 - 1000);

  /** The next row of each device. */
  const seqs = new Map<string, number>();
  /** One turn of one question; gives its id. `slash` is the body that the question carries, as a slash command does; `at` is the time of its rows, `endedAt` the end of the turn. */
  const turn = async (question: string, steps: Step[] = [], more: { slash?: string; at?: number; endedAt?: number; task?: string; stream?: string; who?: typeof USER; deviceTurnId?: boolean } = {}) => {
    const at = more.at ?? T0;
    const device = (more.who ?? USER).deviceId;
    let seq = seqs.get(device) ?? 1;
    const first = more.slash ? { role: "user", content: [{ type: "text", text: question }, { type: "text", text: more.slash }] } : userText(question);
    const messages: unknown[] = [first];
    const rows = [];
    for (let i = 0; i <= steps.length; i++) {
      const step = steps[i];
      const reply = step ? { tool: { id: step.id, name: step.name, input: step.input } } : { text: "Done." };
      rows.push(...claudeCall(seq + i * 3, "ag1", [...messages], reply, {}, at + i * 10));
      if (!step) break;
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: step.id, name: step.name, input: step.input }] });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: step.id, content: "1\t---" }, ...(step.body ? [{ type: "text", text: step.body }] : [])] });
    }
    const end = seq + rows.length - 1;
    const turnId = more.deviceTurnId ? `sess-ag1:${at}:${seq.toString(16).padStart(8, "0")}` : `t-${seq}`;
    await h.ingest(batch(`b-${seq}`, seq, end, rows, [mark(turnId, "ag1", end, { ended_at: more.endedAt ?? T0 + seq * 100, ...(more.task ? { task_id: more.task } : {}) })], more.stream), more.who);
    seqs.set(device, end + 1);
    return turnId;
  };

  const uses = () => h.store.connection().prepare("SELECT * FROM skill_use_judgements ORDER BY id").all() as Row[];
  const live = () => uses().filter((r) => r.replaced_at == null);
  const loadKey = async (callId: string, teamId = "team-1") => h.store.skillLoadsOfSession("user-a", teamId, "sess-ag1", await sessionTurnsOfTeam(h.store, "user-a", teamId, "sess-ag1")).find((l) => l.load.callId === callId)!.load.itemKey;
  const taskOf = (label: string, teamId = "team-1") => h.tasks(teamId).find((t) => t.label === label)!.taskId;
  /** A judged answer in the place of a call. */
  const answer = (id: unknown) => h.store.connection().prepare("UPDATE skill_use_judgements SET status = 'judged', goal = 'yes', follow = 'full' WHERE id = ?").run(id as number);
  /** Rows that lead to a task that no split holds. */
  const astray = () => h.store.connection().prepare("SELECT id FROM skill_use_judgements WHERE task_id IS NOT NULL AND task_id NOT IN (SELECT task_id FROM skill_suggestion_tasks)").all();
  return { ...h, team, split, turn, uses, live, loadKey, taskOf, answer, astray };
}

// ── a fake source and a judge that calls it ──

export interface SourceRequest {
  url: string;
  body: any;
  /** The fixed question without session text. */
  test: boolean;
  /** The text that the model reads: the packet of a use. */
  user: string;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A reply in the format that the address asks for. */
export function reply(request: SourceRequest, text: string, o: { stop?: "cut" | "refusal"; tokens?: [number, number] | null } = {}): Response {
  const tokens = o.tokens === undefined ? [100, 10] : o.tokens;
  if (request.url.endsWith("/messages")) {
    const usage = tokens && { input_tokens: tokens[0], output_tokens: tokens[1] };
    return json({ content: [{ type: "text", text }], stop_reason: o.stop === "cut" ? "max_tokens" : o.stop === "refusal" ? "refusal" : "end_turn", usage });
  }
  const usage = tokens && { prompt_tokens: tokens[0], completion_tokens: tokens[1] };
  return json({ choices: [{ message: { content: text }, finish_reason: o.stop === "cut" ? "length" : o.stop === "refusal" ? "content_filter" : "stop" }], usage });
}

export const judgement = (more: Record<string, unknown> = {}) => JSON.stringify({ goal: "yes", follow: "full", note: "Every step was done.", evidence: ["t1"], ...more });
export const failed = (status: number, message = "no") => json({ error: { message } }, status);
export const timedOut = () => new DOMException("aborted", "TimeoutError");
export const noNetwork = () => new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });

/** What the source answers. An error is thrown by the call, as a network fault is. */
export type Answering = (request: SourceRequest) => Response | Error | Promise<Response | Error>;

interface FakeSource {
  requests: SourceRequest[];
  answering: Answering;
  /** The calls of uses; the test calls are apart. */
  asked: () => SourceRequest[];
  fetch: typeof fetch;
}

export function fakeSource(): FakeSource {
  const source: FakeSource = {
    requests: [],
    answering: (r) => reply(r, r.test ? "OK" : judgement()),
    asked: () => source.requests.filter((r) => !r.test),
    fetch: (async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const user = String(body.messages.at(-1).content);
      const request = { url: String(url), body, user, test: user === "answer OK" };
      source.requests.push(request);
      const out = await source.answering(request);
      if (out instanceof Error) throw out;
      return out;
    }) as typeof fetch,
  };
  return source;
}

/** A finder of stored skills whose skills have one folder name, that of the load. */
export const oneName = (find: (stored: StoredSkillLoad) => ReturnType<Resolve>): Resolve =>
  Object.assign((stored: StoredSkillLoad) => find(stored), { namesOf: async (_skill: object, name: string) => [name] });

export const RUNTIME = {
  source: { source_name: "Test source", source_formats: ["openai-chat"], base_url: "https://source.example.test/v1", api_key: "sk-test-key", source_provider: "other" },
  model: "model-a",
  level: "medium",
};

/** The judge on a capture whose uses are split, with a fake source. */
export function judging() {
  const h = judged();
  const source = fakeSource();
  /** `rowsGone`: teams or turns whose capture rows are deleted. `broken`: teams for which a read of Core throws. */
  const config = { runtime: RUNTIME as JudgeRuntime | null, missing: false, rowsGone: new Set<string>(), broken: new Set<string>(), langfuse: new Map<string, LangfuseConnection>() };
  const logs: string[] = [];
  const team = async (teamId: string, userId: string) => ({ on: h.team.on && h.team.ids.has(teamId) && !h.team.out.has(userId), wasOn: h.team.wasOn });
  const search = new SkillSuggestionStore(h.store.connection());
  const options = (): SkillJudgeOptions => {
    const deps = {
      capture: h.store,
      team,
      langfuse: async (teamId: string) => {
        if (config.broken.has(teamId)) throw new TypeError("a read that fails");
        return config.langfuse.get(teamId) ?? null;
      },
      rowsForTurn: async (turn: Parameters<typeof h.service.rowsForTurn>[0]) => (config.rowsGone.has(turn.teamId!) || config.rowsGone.has(turn.turnId) ? [] : h.service.rowsForTurn(turn)),
      fetch: source.fetch,
      now: () => h.clock.now,
      log: { warn: (m: string) => logs.push(m) },
    };
    return { ...deps, models: async () => ({ judge: { state: config.missing ? "missing" : "ready" } }), runtime: async () => config.runtime, judge: skillJudge(deps) };
  };
  const worker = new SkillJudgeWorker(options());
  worker.recover();
  /** Waits out every wait, however long, and takes the uses that are due. */
  const pass = async (later = 60 * 60_000) => {
    h.clock.now += later;
    await worker.runDue();
  };
  const stop = () => search.stopOf("judge");
  const rows = () => h.uses();
  return { ...h, source, config, logs, options, judge: worker, pass, stop, rows, search };
}

/** A Langfuse of a team: down until it is told to serve the calls of some turns, as the export sends them. */
export async function teamLangfuse(h: ReturnType<typeof judging>) {
  let observations: Record<string, unknown>[] | null = null;
  const server = await fakeLangfuse((req, res) => {
    if (!observations) return sendJson(res, {}, 503);
    const id = req.query.has("filter") ? JSON.parse(req.query.get("filter")!)[0].value : undefined;
    sendJson(res, { data: observations.filter((o) => o.traceId === req.query.get("traceId") && (!id || o.id === id)), meta: {} });
  });
  cleanups.push(() => void server.close());
  const serve = async (turnIds: string[]) => {
    const out: Record<string, unknown>[] = [];
    for (const turnId of turnIds) {
      const turn = h.store.turnsOf("user-a", 1, 0, { turnId })[0]!;
      const calls = new Map<string, Awaited<ReturnType<typeof h.service.rowsForTurn>>>();
      for (const r of await h.service.rowsForTurn(turn)) if (r.ex) (calls.get(r.ex) ?? calls.set(r.ex, []).get(r.ex)!).push(r);
      for await (const { json, root } of turnSpans(turn, [...calls.values()])) {
        if (root) continue;
        const span = JSON.parse(json);
        const attr = (name: string) => span.attributes.find((a: any) => a.key === name)?.value.stringValue;
        const time = (nano: string) => new Date(Number(BigInt(nano) / 1_000_000n)).toISOString();
        out.push({ id: span.spanId, traceId: span.traceId, startTime: time(span.startTimeUnixNano), endTime: time(span.endTimeUnixNano), input: attr("langfuse.observation.input"), output: attr("langfuse.observation.output"), metadata: {} });
      }
    }
    observations = out;
  };
  return { connection: { host: server.url, publicKey: "pk-test", secretKey: "sk-test" }, requests: server.requests, serve };
}

/** One use of the skill `notes` in the task of one turn, split and waiting. */
export async function oneUse(h: ReturnType<typeof judging>, question = "write the notes", skill = "notes", id = "c1") {
  await h.turn(question, [skillCall(id, skill)]);
  await h.due();
}
