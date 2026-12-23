/**
 * The calls to the server model and what is kept of a failed call of any provider: a fixed code, the HTTP status, the provider
 * and the step.
 * The text of an error is never stored or logged, because a provider can quote the request, and that is a conversation.
 */

import { classifyLlmError } from "../core/report/llm-error-classifier.js";
import { providerErrorStatus, providerResetAfterMs } from "../core/report/provider-pause.js";
import type { LLMRunParams, LLMRunner } from "../core/types.js";

export type ModelStep = "split" | "summary" | "name";
/** Where a call can fail: a step of the server model, or a call to another provider. */
export type Step = ModelStep | "embed" | "judge" | "catalog";

/** The name of each model step in the call log and the traces: fixed, so that its cost and errors can be read apart. */
export const STAGES: Record<ModelStep, string> = { split: "skill-suggestion-split", summary: "skill-suggestion-summary", name: "skill-suggestion-name" };

export interface Model {
  llm: LLMRunner | undefined;
  /** The configured provider of the server model. */
  provider: string;
}

export class CallError extends Error {
  constructor(readonly code: string, step: Step, readonly provider: string, status?: number) {
    super(`${code}${status ? ` status=${status}` : ""} provider=${provider} step=${step}`);
    this.name = "CallError";
  }
}

/** A step that has to wait for its provider. It is not a failed try. `waitMs` is the wait the provider asked for. */
export class WaitError extends CallError {
  constructor(code: "provider_quota" | "provider_missing", step: Step, provider: string, readonly waitMs = 0, status?: number) {
    super(code, step, provider, status);
    this.name = "WaitError";
  }
}

/**
 * For an error that says the quota or the rate limit of a provider is used up: the wait it asked for, 0 when it gave none.
 * Undefined for every other error.
 */
export function quotaWaitMs(e: unknown): number | undefined {
  const { kind, retryAfterMs } = classifyLlmError(e, 0, 0);
  // A router that has used up a quota answers 503 and says when it resets; the runner then refuses calls until that time.
  const reset = providerResetAfterMs(e);
  const paused = (e as Error)?.name === "ProviderPausedError";
  return paused || reset > 0 || kind === "rate_limit" || kind === "quota_exhausted" ? Math.max(retryAfterMs, reset) : undefined;
}

/** One text answer of the server model. No tool is offered: the history it reads is data, not an instruction. */
export async function ask(model: Model, step: ModelStep, params: Pick<LLMRunParams, "systemPrompt" | "prompt" | "timeoutMs">): Promise<string> {
  if (!model.llm) throw new CallError("model_not_configured", step, model.provider);
  try {
    return await model.llm.run({ ...params, taskId: STAGES[step], traceName: STAGES[step], enableTools: false });
  } catch (e) {
    const wait = quotaWaitMs(e);
    if (wait !== undefined) throw new WaitError("provider_quota", step, model.provider, wait, providerErrorStatus(e));
    const name = (e as Error)?.name;
    const code = name === "TimeoutError" || name === "AbortError" ? "model_timeout" : "model_call_failed";
    throw new CallError(code, step, model.provider, providerErrorStatus(e));
  }
}

/** The JSON object of an answer, with or without a code fence around it. */
export function jsonObject(answer: string): Record<string, unknown> {
  const text = answer.trim();
  const value: unknown = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text)?.[1] ?? text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("result must be an object");
  return value as Record<string, unknown>;
}

/** What is stored and logged for a failure. For an error of our own code: its name and the place it was thrown. */
export function failureReason(e: unknown): string {
  if (e instanceof CallError) return e.message;
  const error = e as Error;
  // The stack starts with the message, which can quote data: only the frames after it are read.
  const frames = error?.stack?.slice(error.message ? error.stack.indexOf(error.message) + error.message.length : 0) ?? "";
  const place = /^\s+at .*?([\w.-]+\.[cm]?[jt]s:\d+)/m.exec(frames)?.[1];
  return `internal_error ${error?.name ?? "unknown"}${place ? ` at ${place}` : ""}`;
}
