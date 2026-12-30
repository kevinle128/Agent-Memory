/**
 * Yes/no questions about tasks, to JEV or to a model of a model source that answers in four words. A provider that is missing,
 * refused, out of quota or gives no good answer makes the task wait; any other failure is a failed try. Only fixed codes leave
 * this module.
 */

import { runDecision, type RunDecisionDeps } from "../core/decision/decision-runner.js";
import type { ModelCallSession } from "../core/report/llm-call-types.js";
import { parseRetryAfterMs, redactSecrets } from "../core/report/llm-error-classifier.js";
import { ask, CallError, DownError, jsonObject, WaitError, type Model } from "./model.js";
import { PAIR_PROMPT } from "./prompts.js";

/** A group holds from this answer to its guide question on. Each kind of answer has its own limit, measured with it. */
const JEV_GUIDE_MIN = 0.7;
/** Measured with Haiku 5.5 only. */
const WORD_GUIDE_MIN = 0.6;
const WORD_VALUES = new Map<unknown, number>([["clearly yes", 0.8], ["rather yes", 0.6], ["rather no", 0.4], ["clearly no", 0.1]]);
const WORD_TRIES = 3;

export interface Question {
  id: string;
  instructions: string;
  /** Ids stored with the audit record of the answer. */
  evidence: Record<string, string>;
}

/** The answers of one call, with what belongs to the model that gave them. */
export interface Judged {
  /** The probability of "yes" for each question, in order. */
  probabilities: number[];
  model: string;
  guideMin: number;
}

/** `sessions`: those whose text `state` holds, for the kept record of a text model. */
export type Judge = (questionVersion: string, state: Record<string, unknown>, questions: Question[], sessions?: ModelCallSession[]) => Promise<Judged>;

/** Reasons that say the provider cannot be used until an admin changes its settings. */
const UNUSABLE = new Set(["invalid_config", "unsupported_question", "http_401", "http_403"]);

/** `asked` is told the model of each answer: the one the provider names, else the configured one. */
export function judgeWith(deps: RunDecisionDeps, asked: (model: string) => void): Judge {
  return async (questionVersion, state, questions) => {
    let waitMs = 0;
    let answered = "";
    const fetcher: typeof fetch = async (url, init) => {
      const response = await (deps.fetcher ?? fetch)(url, init);
      waitMs = parseRetryAfterMs(Object.fromEntries(response.headers));
      return response;
    };
    const recordAudit: RunDecisionDeps["recordAudit"] = (record) => {
      answered = record.model_version || record.model;
      asked(answered);
      return deps.recordAudit(record);
    };
    const items = questions.map(({ evidence, ...question }) => ({ question, evidence }));
    const run = await runDecision({ feature: "skill_suggestion", questionVersion, state, items }, { ...deps, fetcher, recordAudit });
    if (run.status === "disabled") throw new WaitError("provider_missing", "judge", "jev");
    const failed = run.results.find((r) => r.status !== "ok");
    if (failed) {
      const reason = failed.errorReason ?? "judge_failed";
      const status = Number(/^http_(\d+)$/.exec(reason)?.[1]) || undefined;
      if (status === 429 || status === 402) throw new WaitError("provider_quota", "judge", "jev", waitMs, status);
      if (UNUSABLE.has(reason)) throw new WaitError("provider_missing", "judge", "jev", waitMs, status);
      if (status === 404) throw new WaitError(reason, "judge", "jev", waitMs);
      // The client gives one reason for a timeout and for no network.
      if (reason === "fetch_failed" || (status ?? 0) >= 500) throw new DownError(reason, "judge", "jev", waitMs);
      throw new CallError(reason, "judge", "jev");
    }
    return { probabilities: run.results.map((r) => r.probability!), model: answered, guideMin: JEV_GUIDE_MIN };
  };
}

/** The questions as a text model gets them: no evidence ids, and no secret in a text. */
export function wordsInput(state: Record<string, unknown>, questions: readonly Pick<Question, "id" | "instructions">[]): string {
  const body = { state, questions: questions.map(({ id, instructions }) => ({ id, instructions })) };
  return JSON.stringify(body, (_key, value) => (typeof value === "string" ? redactSecrets(value) : value));
}

/** The value of the word of each question, or undefined when the answer lacks one. */
export function readWords(answer: string, ids: readonly string[]): number[] | undefined {
  let reply: Record<string, unknown>;
  try {
    reply = jsonObject(answer);
  } catch {
    return undefined;
  }
  const values = ids.map((id) => WORD_VALUES.get(reply[id]));
  return values.every((v) => v !== undefined) ? (values as number[]) : undefined;
}

/** `model` has no guard of its own: the caller guards the whole call, all its tries. */
export function textJudge(model: Model, asked: (model: string) => void): Judge {
  return async (_questionVersion, state, questions, sessions) => {
    const name = model.llm?.modelName ?? "";
    if (name) asked(name);
    const prompt = wordsInput(state, questions);
    const ids = questions.map((q) => q.id);
    for (let i = 0; i < WORD_TRIES; i++) {
      const probabilities = readWords(await ask(model, "judge", { systemPrompt: PAIR_PROMPT, prompt, sessions }), ids);
      if (probabilities) return { probabilities, model: name, guideMin: WORD_GUIDE_MIN };
    }
    throw Object.assign(new CallError("model_output_invalid", "judge", model.provider), { final: true });
  };
}
