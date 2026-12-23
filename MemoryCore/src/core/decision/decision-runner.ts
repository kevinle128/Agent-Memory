/**
 * Runs one bounded judgment through a decision provider and audits every question.
 *
 * The runner sits on the provider-neutral `DecisionProvider` interface. It makes no call when
 * no config is stored, checks each answer against its question, and writes one audit record per
 * question. Errors leave this module as reason codes only: provider error text can hold request
 * data, so it is never copied into a result, a record or a log line.
 */

import type { DecisionRecord } from "../../metadata/types.js";
import { log } from "../report/log.js";
import { redactSecrets } from "../report/llm-error-classifier.js";
import { randomBase62 } from "../../utils/short-id.js";
import { createDecisionProvider } from "./registry.js";
import {
  DecisionProviderError,
  type ChoiceAnswer,
  type ChoiceQuestion,
  type DecisionProvider,
  type DecisionState,
  type ProbabilityAnswer,
  type ProbabilityQuestion,
} from "./types.js";

const TAG = "[decision-runner]";

/** Stored provider settings. Internal: never sent to the web. */
export interface DecisionRuntimeConfig {
  provider: string;
  endpoint: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  /** Version of the stored row this config was read from. */
  version: number;
}

export interface DecisionItem {
  question: ChoiceQuestion | ProbabilityQuestion;
  /** Evidence ids stored with the audit record. */
  evidence: Record<string, string>;
}

/** The items of one run are all choice questions or all yes/no questions (no `criteria`). */
export interface RunDecisionInput {
  feature: string;
  questionVersion: string;
  state: DecisionState;
  items: DecisionItem[];
}

export interface RunDecisionDeps {
  /** Returns null when the feature is off. Read on every run, so a disable applies to the next call. */
  loadConfig(): Promise<DecisionRuntimeConfig | null>;
  recordAudit(record: DecisionRecord): void | Promise<void>;
  /** Called once when the provider answers 401 or 403, with the config that made the failed call. */
  onAuthRejected?(config: DecisionRuntimeConfig): void | Promise<void>;
  fetcher?: typeof fetch;
  now?: () => Date;
}

export interface DecisionQuestionResult {
  questionId: string;
  status: "ok" | "error";
  choice?: string;
  probability?: number;
  recordId: string;
  errorReason?: string;
}

export type DecisionRunResult =
  | { status: "disabled" }
  | { status: "done"; results: DecisionQuestionResult[] };

/** Maps a thrown value to a reason code. HTTP failures are `http_<status>`; unknown errors are `provider_error`. */
export function decisionFailureReason(err: unknown): string {
  if (err instanceof DecisionProviderError) {
    if (err.reason === "http_error" && err.status !== undefined) return `http_${err.status}`;
    return err.reason;
  }
  return "provider_error";
}

function redactState(state: DecisionState): DecisionState {
  if (typeof state === "string") return redactSecrets(state);
  return JSON.parse(JSON.stringify(state, (_key, value) => (typeof value === "string" ? redactSecrets(value) : value)));
}

function pickProbability(answer: ChoiceAnswer, choice: string): number | null {
  const fromChoice = answer.probabilities?.[choice];
  if (typeof fromChoice === "number") return fromChoice;
  return typeof answer.confidence === "number" ? answer.confidence : null;
}

export async function runDecision(input: RunDecisionInput, deps: RunDecisionDeps): Promise<DecisionRunResult> {
  const { feature, questionVersion, items } = input;
  const now = deps.now ?? (() => new Date());

  let config: DecisionRuntimeConfig | null;
  try {
    config = await deps.loadConfig();
  } catch {
    log.warn(`${TAG} config unavailable`, { feature, reason: "config_unavailable" });
    return { status: "disabled" };
  }
  if (!config) return { status: "disabled" };

  const base = {
    feature,
    provider: config.provider,
    model: config.model,
    question_version: questionVersion,
  };

  /** One record per question, in order. The record is stored before the result may count as a success. */
  const settle = async (
    item: DecisionItem,
    outcome: { choice: string; probability: number | null; modelVersion: string } | { reason: string },
  ): Promise<DecisionQuestionResult> => {
    const recordId = `dec-${randomBase62(12)}`;
    const ok = "choice" in outcome;
    const record: DecisionRecord = {
      ...base,
      record_id: recordId,
      model_version: ok ? outcome.modelVersion : "",
      status: ok ? "ok" : "error",
      error_reason: ok ? "" : outcome.reason,
      choice: ok ? outcome.choice : "",
      probability: ok ? outcome.probability : null,
      evidence: item.evidence,
      created_at: now().toISOString(),
    };
    const questionId = item.question.id;
    try {
      await deps.recordAudit(record);
    } catch {
      log.error(`${TAG} audit write failed`, { feature, provider: config.provider, reason: "audit_failed" });
      return { questionId, status: "error", recordId, errorReason: "audit_failed" };
    }
    if (!ok) return { questionId, status: "error", recordId, errorReason: outcome.reason };
    return {
      questionId,
      status: "ok",
      choice: outcome.choice,
      ...(outcome.probability !== null ? { probability: outcome.probability } : {}),
      recordId,
    };
  };

  const failAll = async (reason: string): Promise<DecisionRunResult> => {
    const results: DecisionQuestionResult[] = [];
    for (const item of items) results.push(await settle(item, { reason }));
    return { status: "done", results };
  };

  let provider: DecisionProvider;
  try {
    provider = createDecisionProvider(
      config.provider,
      { endpoint: config.endpoint, apiKey: config.apiKey, model: config.model, timeoutMs: config.timeoutMs },
      { fetcher: deps.fetcher },
    );
  } catch {
    provider = undefined as unknown as DecisionProvider;
  }
  if (!provider || !provider.isUsable()) {
    log.warn(`${TAG} provider unusable`, { feature, provider: config.provider, reason: "invalid_config" });
    return failAll("invalid_config");
  }

  const yesNo = items.every((i) => !("criteria" in i.question));
  if (yesNo && !provider.askProbabilities) {
    log.warn(`${TAG} question kind not supported`, { feature, provider: config.provider, reason: "unsupported_question" });
    return failAll("unsupported_question");
  }

  let answers: Map<string, ChoiceAnswer & ProbabilityAnswer>;
  try {
    const questions = items.map((i) => i.question);
    const state = redactState(input.state);
    const opts = { timeoutMs: config.timeoutMs };
    answers = yesNo
      ? await provider.askProbabilities!(state, questions, opts)
      : await provider.askChoices(state, questions as ChoiceQuestion[], opts);
  } catch (err) {
    const code = decisionFailureReason(err);
    log.warn(`${TAG} call failed`, {
      feature, provider: config.provider, model: config.model, questionCount: items.length, reason: code,
    });
    if (err instanceof DecisionProviderError && (err.status === 401 || err.status === 403)) {
      try {
        await deps.onAuthRejected?.(config);
      } catch {
        log.error(`${TAG} auth rejection handler failed`, { feature, provider: config.provider, reason: "handler_failed" });
      }
    }
    return failAll(code);
  }

  const results: DecisionQuestionResult[] = [];
  for (const item of items) {
    const answer = answers.get(item.question.id);
    if (!answer) {
      results.push(await settle(item, { reason: "missing_answer" }));
      continue;
    }
    if (!("criteria" in item.question)) {
      // The record keeps the probability and no choice: the line between yes and no belongs to the caller.
      const probability = answer.probability;
      results.push(await settle(item, typeof probability === "number" && probability >= 0 && probability <= 1
        ? { choice: "", probability, modelVersion: answer.model ?? "" }
        : { reason: "invalid_answer" }));
      continue;
    }
    const choice = answer.choice;
    if (choice === undefined || !Object.prototype.hasOwnProperty.call(item.question.criteria, choice)) {
      results.push(await settle(item, { reason: "invalid_answer" }));
      continue;
    }
    results.push(
      await settle(item, { choice, probability: pickProbability(answer, choice), modelVersion: answer.model ?? "" }),
    );
  }
  log.info(`${TAG} done`, {
    feature, provider: config.provider, model: config.model, questionCount: items.length,
    okCount: results.filter((r) => r.status === "ok").length,
  });
  return { status: "done", results };
}
