/**
 * The calls to the server model and what is kept of a failed call of any provider: a fixed code, the HTTP status, the provider
 * and the step.
 * The text of an error is never stored or logged, because a provider can quote the request, and that is a conversation.
 */

import { classifyLlmError, QUOTA_TEXT, REFUSED_KEY_TEXT, type LlmErrorKind } from "../core/report/llm-error-classifier.js";
import { MAX_PROVIDER_PAUSE_MS, providerErrorStatus, providerResetAfterMs } from "../core/report/provider-pause.js";
import type { ModelCallSession } from "../core/report/llm-call-types.js";
import type { LLMRunParams, LLMRunner } from "../core/types.js";
import type { SourceCallError, SourceCallKind } from "../skill-judge/source-call.js";
import type { SkillSuggestionStore } from "./store.js";
import type { DueSession } from "./worker.js";

export type ModelStep = "split" | "work_kind" | "summary" | "judge" | "name" | "test";
/**
 * Where a call can fail: a step of the server model, or a call to another provider. `skill_judge`, `skill_group` and
 * `skill_author` are the calls of the judge, of the grouping and of the suggestions, which no run of the search makes.
 */
export type Step = ModelStep | "embed" | "catalog" | "skill_judge" | "skill_group" | "skill_author";
/** `pair` is what answers the pair question, JEV or a model of a source: it stops apart from the model that splits. */
export type Provider = "model" | "pair" | "embedding";

/** The provider that a step calls, as the stops and the faults of sessions name it. */
export function providerOf(step: string): Provider {
  return step === "judge" ? "pair" : step === "embed" ? "embedding" : "model";
}

/** A session that waits for a provider is looked at again after this long, when the provider names no time. */
export const PROVIDER_WAIT_MS = 10 * 60_000;
const TEST_TIMEOUT_MS = 45_000;

/** The name of each model step in the call log and the traces: fixed, so that its cost and errors can be read apart. */
export const STAGES: Record<ModelStep, string> = {
  split: "skill-suggestion-split", work_kind: "skill-suggestion-work-kind", summary: "skill-suggestion-summary", judge: "skill-suggestion-pair", name: "skill-suggestion-name", test: "skill-suggestion-test",
};

/** Every call of a run goes through this, so that a stopped provider is not called. */
export type Guard = <T>(step: Step, call: () => Promise<T>) => Promise<T>;

export interface Model {
  llm: LLMRunner | undefined;
  /** The provider of the model, as a failed call names it. */
  provider: string;
  /** What a change of the chosen model shows in; the model name when there is none. */
  choice?: string;
  guard?: Guard;
  /** Whose session and team the calls are for: the call log keeps it, so that a record can be chosen and deleted. */
  owner?: Pick<LLMRunParams, "userId" | "sessionId" | "llmCall">;
}

export class CallError extends Error {
  /** True when no further try can help: the session fails at once. */
  final = false;

  constructor(readonly code: string, step: Step, readonly provider: string, status?: number) {
    super(`${code}${status ? ` status=${status}` : ""} provider=${provider} step=${step}`);
    this.name = "CallError";
  }
}

/** A step that has to wait for its provider. It is not a failed try. `waitMs` is the wait the provider asked for. */
export class WaitError extends CallError {
  constructor(readonly code: string, step: Step, provider: string, public waitMs = 0, status?: number) {
    super(code, step, provider, status);
    this.name = "WaitError";
  }
}

/** A wait for a provider that gave no good answer. It becomes a try of the session when the provider answers again. */
export class DownError extends WaitError {}

/** A wait that made no call: the provider is stopped, and the stop gives the reason. */
export class HeldError extends WaitError {
  constructor(reason: string, waitMs: number) {
    super("provider_stopped", "test", "", waitMs);
    this.message = reason;
  }
}

const WAIT_STATUSES = new Set([401, 402, 403, 404, 429]);
const WAIT_KINDS = new Set<LlmErrorKind>(["auth", "rate_limit", "quota_exhausted"]);
const DOWN_KINDS = new Set<LlmErrorKind>(["timeout", "server_error", "network", "overloaded"]);

/** A failed call of a model source: it names its own kind and wait. */
const sourceError = (e: unknown) => ((e as Error)?.name === "SourceCallError" ? (e as SourceCallError) : undefined);
/** A reply of a model source that is cut, refused, empty or garbled: each step treats it as text that it cannot read. */
const UNREADABLE = new Set<SourceCallKind>(["cut", "refusal", "empty_reply", "unparseable"]);

/** A failed call as a wait, a wait that may become a try, or a try. */
export function callError(e: unknown, code: string, step: Step, provider: string, status?: number): CallError {
  const source = sourceError(e);
  const { kind, message, responseExcerpt, retryAfterMs } = source
    ? { kind: source.kind as LlmErrorKind, message: "", responseExcerpt: "", retryAfterMs: source.waitMs }
    : classifyLlmError(e, 0, 0);
  const serverError = (status ?? 0) >= 500;
  // A named wait only sets when the next test comes, never the class. The embedding client puts it on its error.
  const waitMs = (e as { retryAfterMs?: number }).retryAfterMs || Math.max(retryAfterMs, providerResetAfterMs(e));
  // The text decides before the number: a server error that names the quota, the credit or the key costs no try. Only read here.
  const text = source ? "" : `${(e as Error)?.message} ${message} ${responseExcerpt}`;
  const refused = serverError && (QUOTA_TEXT.test(text) || REFUSED_KEY_TEXT.test(text));
  if (WAIT_STATUSES.has(status ?? 0) || WAIT_KINDS.has(kind) || refused) return new WaitError(code, step, provider, waitMs, status);
  const name = (e as Error)?.name;
  // A status below 500 whose text speaks of load or capacity is still another 4xx.
  const loadedByText = kind === "overloaded" && !!status;
  const down = serverError || (DOWN_KINDS.has(kind) && !loadedByText) || name === "TimeoutError" || name === "AbortError";
  return down ? new DownError(code, step, provider, waitMs, status) : new CallError(code, step, provider, status);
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

/** The mark stands after the code: `providerGuard` replaces the step, which stays last. */
function marked(error: CallError, mark: string): CallError {
  error.message = error.message.replace(error.code, `${error.code} kind=${mark}`);
  return error;
}

/** One text answer of the model. No tool is offered: the history it reads is data, not an instruction. */
export async function ask(
  model: Model, step: ModelStep,
  /** `sessions`: those whose text the call holds besides the owner's. */
  { sessions, ...params }: Pick<LLMRunParams, "systemPrompt" | "prompt" | "timeoutMs"> & { sessions?: ModelCallSession[] },
): Promise<string> {
  const call = async () => {
    if (!model.llm) throw new WaitError("model_not_configured", step, model.provider);
    try {
      const llmCall = sessions ? { ...model.owner?.llmCall, sessions } : model.owner?.llmCall;
      return await model.llm.run({ ...params, ...model.owner, ...(llmCall && { llmCall }), taskId: STAGES[step], traceName: STAGES[step], enableTools: false });
    } catch (e) {
      const source = sourceError(e);
      if (source && UNREADABLE.has(source.kind)) return "";
      const status = source ? source.status || undefined : providerErrorStatus(e);
      const name = (e as Error)?.name;
      // No call was made, so this can never be a try.
      // A pause does not keep its cause, so it is not named a rate limit or a quota.
      if (name === "ProviderPausedError") throw marked(new WaitError("provider_quota", step, model.provider, providerResetAfterMs(e), status), "paused");
      const kind = source?.kind ?? classifyLlmError(e, 0, 0).kind;
      const late = source?.kind === "timeout" || name === "TimeoutError" || name === "AbortError";
      const code = kind === "rate_limit" || kind === "quota_exhausted" ? "provider_quota" : late ? "model_timeout" : "model_call_failed";
      const error = callError(e, code, step, model.provider, status);
      // A rate limit and a used quota have one code, and a 429 can be either.
      throw kind === "rate_limit" ? marked(error, "rate_limit") : error;
    }
  };
  return model.guard ? model.guard(step, call) : call();
}

export interface GuardDeps {
  store: Pick<SkillSuggestionStore, "stopOf" | "stopProvider" | "answered" | "countFaults" | "noteFault">;
  session: Pick<DueSession, "userId" | "sessionId" | "current">;
  /** The team whose work the run does now: a fault is kept on its row. */
  teamId: () => string;
  /** One small call to each provider, without session text. */
  test: Record<Provider, () => Promise<unknown>>;
  now: () => number;
}

/** Gives up a test call that takes too long, as a provider that gave no answer. */
function inTime(call: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new DownError("test_timeout", "test", "")), TEST_TIMEOUT_MS)));
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}

/** A stored reason that says only that nothing is configured, so no call was made. That of the decision provider can mean more. */
export const sawNoCall = (reason: string): boolean => /^(model_not_configured provider=|provider_missing provider=embedding )/.test(reason);

export const pause = (asked: number) => Math.min(asked || PROVIDER_WAIT_MS, MAX_PROVIDER_PAUSE_MS);

export function providerGuard({ store, session, teamId, test, now }: GuardDeps): Guard {
  return async (step, call) => {
    const provider = providerOf(step);
    const stop = store.stopOf(provider);
    if (stop) {
      if (stop.nextAt > now()) throw new HeldError(stop.reason, stop.nextAt - now());
      let down: WaitError | undefined;
      try {
        await inTime(test[provider]());
      } catch (e) {
        // Any other answer, also an unreadable one, shows that the provider works.
        if (e instanceof WaitError) down = e;
      }
      // A run that is over writes nothing: the next one can own the row, and an aborted call must not stop the provider.
      if (!session.current()) throw new HeldError(stop.reason, 0);
      if (down) {
        const wait = pause(down.waitMs);
        // A stop of the time without a config takes the fault of the first call that is made, so that it shows.
        const made = sawNoCall(stop.reason) && !sawNoCall(down.message);
        const reason = made ? down.message.replace(/step=\S+$/, `step=${stop.step}`) : stop.reason;
        store.stopProvider(provider, stop.step, reason, now(), now() + wait, made);
        throw new HeldError(reason, wait);
      }
      store.answered(provider, now());
    }
    const spent = store.countFaults(session);
    if (spent) {
      const error = new CallError("provider_failed", step, provider);
      error.message = spent;
      error.final = true;
      throw error;
    }
    try {
      const out = await call();
      // A stop that stood before this call was ended or obeyed above, so one that is here now was set by another call during
      // this one, and it stays.
      if (session.current() && !store.stopOf(provider)) store.answered(provider, now());
      return out;
    } catch (e) {
      if (e instanceof WaitError && session.current()) {
        e.waitMs = pause(e.waitMs);
        store.stopProvider(provider, step, e.message, now(), now() + e.waitMs);
        if (e instanceof DownError) store.noteFault(session, teamId(), e.message, now());
      }
      throw e;
    }
  };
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
