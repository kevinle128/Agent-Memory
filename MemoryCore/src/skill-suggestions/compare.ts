/**
 * Finds the tasks of a team that come close to a task, asks the chosen model of the pair question about each pair, and groups the confirmed
 * ones. The limits and the question were measured on captured sessions. Only `work_kind` and the summary of a task leave the
 * server.
 */

import type { ModelCallSession } from "../core/report/llm-call-types.js";
import { callError, CallError, WaitError } from "./model.js";
import type { Judge } from "./judge.js";
import { internalNames } from "./names.js";
import { rootKey, SAME_KIND, type SkillSuggestionStore, type StepRecord, type Task, type TaskRef, type Vectors } from "./store.js";

/** Owner limits: the average of the two similarities from which a task is a candidate, and how many are kept. */
export const MIN_SCORE = 0.52;
export const NEIGHBOURS = 8;
/** A group holds no pair below this, so that a chain of loosely related tasks does not become one group. */
const MIN_LINK = 0.25;
const PAIRS_PER_CALL = 6;

export const PAIR_QUESTION = (n: number) =>
  `Are the two tasks of pair ${n} the same kind of work, so that one short how-to guide, more specific than general software practice, ` +
  "would help with both? Sharing only a generic process (plan, code, test, review, merge) or only a topic or product is not the same kind of work.";

export interface Embedder {
  /** The model and its dimensions. */
  model: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** What a task tells the judge. */
export const sides = (t: Pick<TaskRef, "workKind" | "summary">) => ({ short: t.workKind, detail: t.summary });

/** Whose text the tasks of a call hold: a task of a helper session counts under its root, so a deletion of either one reaches it. */
export const sessionsOf = (tasks: readonly TaskRef[]): ModelCallSession[] =>
  tasks.flatMap((t) => [t.sessionId, t.root].map((sessionId) => ({ userId: t.userId, sessionId })));

/** True when a text of the task points at a machine, a person or a ticket: such a task is not sent anywhere. */
export const namesSomething = (task: Pick<Task, "workKind" | "summary">): boolean =>
  internalNames(task.workKind).length + internalNames(task.summary ?? "").length > 0;

/** A failed embedding call by the fault rule. The text of the error is dropped. */
function embeddingError(e: unknown): CallError {
  const { name, httpStatus: status, retryAfterMs } = e as { name?: string; httpStatus?: number; retryAfterMs?: number };
  if (status === 429 || status === 402) return new WaitError("provider_quota", "embed", "embedding", retryAfterMs, status);
  // The embedding service has turned its own config off by now.
  if (status === 401 || status === 403) return new WaitError("provider_missing", "embed", "embedding", retryAfterMs, status);
  return callError(e, name === "AbortError" || name === "TimeoutError" ? "embedding_timeout" : "embedding_failed", "embed", "embedding", status);
}

export interface Embedded {
  model: string;
  vectors: Float32Array[];
}

/** One call to the embedding provider that is configured now. */
export async function embed(embedding: () => Promise<Embedder | null>, texts: string[]): Promise<Embedded> {
  const embedder = await embedding();
  if (!embedder) throw new WaitError("provider_missing", "embed", "embedding");
  try {
    return { model: embedder.model, vectors: await embedder.embed(texts) };
  } catch (e) {
    throw embeddingError(e);
  }
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

/** Embeds a task, scores it against the tasks of its team from other roots, and records the closest ones. */
export async function findSimilar(
  store: SkillSuggestionStore, call: (texts: string[]) => Promise<Embedded>, task: TaskRef,
  record: (status: "passed" | "stopped", reason: string, model: string) => StepRecord, current: () => boolean,
): Promise<void> {
  const { model, vectors: out } = await call([task.workKind, task.summary]);
  if (!current()) return;
  const vectors: Vectors = { workKind: out[0]!, summary: out[1]! };
  const scored: { taskId: string; score: number }[] = [];
  const peers = store.peers(task, model);
  for (let i = 0; i < peers.length; i++) {
    // The scoring runs on the gateway thread: a large team must not hold the requests of the agents.
    if (i % 500 === 499) await new Promise((resolve) => setImmediate(resolve));
    const peer = peers[i]!;
    const score = (cosine(vectors.workKind, peer.vectors.workKind) + cosine(vectors.summary, peer.vectors.summary)) / 2;
    if (score >= MIN_SCORE) scored.push({ taskId: peer.taskId, score });
  }
  const candidates = scored.sort((a, b) => b.score - a.score).slice(0, NEIGHBOURS);
  if (!current()) return;
  // A task that a later split replaced while this run scored is no candidate any more.
  const found = candidates.filter((c) => store.ref(c.taskId));
  store.recordSimilar(task.taskId, vectors, record(found.length ? "passed" : "stopped", found.length ? "" : "no_similar_task", model), found);
}

type Pair = readonly [TaskRef, TaskRef];

/** The record of the step for answers of this model. */
type PairRecord = (model: string) => StepRecord;

/** Asks about pairs, a few per call, and stores the answers of each call before the next one. */
async function askPairs(
  store: SkillSuggestionStore, judge: Judge, pairs: readonly Pair[], record: PairRecord, current: () => boolean, kept: () => void,
): Promise<void> {
  for (let i = 0; i < pairs.length && current(); i += PAIRS_PER_CALL) {
    const batch = pairs.slice(i, i + PAIRS_PER_CALL);
    const { probabilities, model } = await judge(
      "skill-suggestion-pair/v1",
      { pairs: batch.map(([a, b], index) => ({ index, task_a: sides(a), task_b: sides(b) })) },
      batch.map(([a, b], n) => ({ id: `pair_${n}`, instructions: PAIR_QUESTION(n), evidence: { task_id: a.taskId, other_task_id: b.taskId } })),
      sessionsOf(batch.flat()),
    );
    if (!current()) return;
    store.recordAnswers(batch.map(([a, b], n) => ({ a: a.taskId, b: b.taskId, probability: probabilities[n]! })), record(model));
    kept();
  }
}

const answerOf = (store: SkillSuggestionStore, [a, b]: Pair): number | undefined =>
  store.step(a.taskId, 5)?.data.answers?.find((x) => x.taskId === b.taskId)?.probability;

/** Asks about each candidate of the task that has no answer yet. */
export async function judgeCandidates(
  store: SkillSuggestionStore, judge: Judge, task: TaskRef, record: PairRecord, current: () => boolean, kept: () => void,
): Promise<void> {
  const pairs = (store.step(task.taskId, 4)?.data.candidates ?? [])
    .flatMap((c) => store.ref(c.taskId) ?? [])
    .map((other): Pair => [task, other])
    .filter((pair) => answerOf(store, pair) === undefined);
  await askPairs(store, judge, pairs, record, current, kept);
}

/**
 * The merge rule: the confirmed pairs, the surest first, each join the groups of their two tasks when every pair
 * across the two groups is the same kind of work on average and none is far from it.
 */
export async function groupTask(
  store: SkillSuggestionStore, judge: Judge, task: TaskRef, record: PairRecord, current: () => boolean, at: () => number, kept: () => void,
): Promise<void> {
  const scores = new Map(store.step(task.taskId, 4)?.data.candidates?.map((c) => [c.taskId, c.score]));
  const yes = (store.step(task.taskId, 5)?.data.answers ?? [])
    .filter((a) => a.probability >= SAME_KIND)
    .sort((x, y) => y.probability - x.probability || (scores.get(y.taskId) ?? 0) - (scores.get(x.taskId) ?? 0));
  const groupOf = (t: TaskRef) => {
    const group = store.groupOf(t.taskId);
    return group ? store.members(group) : [t];
  };
  for (const { taskId } of yes) {
    const other = store.ref(taskId);
    if (!other || other.teamId !== task.teamId) continue;
    const group = store.groupOf(task.taskId);
    if (group && group === store.groupOf(taskId)) continue;
    const theirs = groupOf(other);
    const cross = groupOf(task).flatMap((a) => theirs.filter((b) => rootKey(a) !== rootKey(b)).map((b): Pair => [a, b]));
    await askPairs(store, judge, cross.filter((pair) => answerOf(store, pair) === undefined), record, current, kept);
    if (!current()) return;
    const known = cross.map((pair) => answerOf(store, pair) ?? 0);
    if (known.length && known.reduce((sum, p) => sum + p, 0) / known.length >= SAME_KIND && Math.min(...known) >= MIN_LINK) {
      store.join(task.teamId, task.taskId, taskId, at());
    }
  }
  store.settleGrouping(task.taskId, at());
}
