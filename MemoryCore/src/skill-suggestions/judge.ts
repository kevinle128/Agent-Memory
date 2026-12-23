/**
 * Yes/no questions to the decision provider. A provider that is missing, turned off or out of quota makes the task wait; any
 * other failure is a failed try. Only fixed codes leave this module.
 */

import { runDecision, type RunDecisionDeps } from "../core/decision/decision-runner.js";
import { parseRetryAfterMs } from "../core/report/llm-error-classifier.js";
import { CallError, WaitError } from "./model.js";

export interface Question {
  id: string;
  instructions: string;
  /** Ids stored with the audit record of the answer. */
  evidence: Record<string, string>;
}

/** The probability of "yes" for each question, in order. */
export type Judge = (questionVersion: string, state: Record<string, unknown>, questions: Question[]) => Promise<number[]>;

/** Reasons that say the provider cannot be used until an admin changes its settings. */
const UNUSABLE = new Set(["invalid_config", "unsupported_question", "http_401", "http_403"]);

/** `asked` is told the model of each answer: the one the provider names, else the configured one. */
export function judgeWith(deps: RunDecisionDeps, asked: (model: string) => void): Judge {
  return async (questionVersion, state, questions) => {
    let waitMs = 0;
    const fetcher: typeof fetch = async (url, init) => {
      const response = await (deps.fetcher ?? fetch)(url, init);
      waitMs = parseRetryAfterMs(Object.fromEntries(response.headers));
      return response;
    };
    const recordAudit: RunDecisionDeps["recordAudit"] = (record) => {
      asked(record.model_version || record.model);
      return deps.recordAudit(record);
    };
    const items = questions.map(({ evidence, ...question }) => ({ question, evidence }));
    const run = await runDecision({ feature: "skill_suggestion", questionVersion, state, items }, { ...deps, fetcher, recordAudit });
    if (run.status === "disabled") throw new WaitError("provider_missing", "judge", "jev");
    const failed = run.results.find((r) => r.status !== "ok");
    if (failed) {
      const reason = failed.errorReason ?? "judge_failed";
      if (reason === "http_429" || reason === "http_402") throw new WaitError("provider_quota", "judge", "jev", waitMs, Number(reason.slice(5)));
      if (UNUSABLE.has(reason)) throw new WaitError("provider_missing", "judge", "jev");
      throw new CallError(reason, "judge", "jev");
    }
    return run.results.map((r) => r.probability!);
  };
}
