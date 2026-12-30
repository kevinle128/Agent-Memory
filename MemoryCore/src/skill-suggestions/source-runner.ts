/**
 * The model of a model source as a runner of the search. Its failed calls stand in the call log as all others do; a call that
 * is paid for also writes its token counts to the server log. Neither holds text of the session or of the answer.
 */

import { LlmCallRecordingRunner, type LlmCallRecorderOptions } from "../core/report/llm-call-recorder.js";
import type { LLMRunner, Logger } from "../core/types.js";
import { callSource, SourceCallError, type SourceCall, type SourceTokens } from "../skill-judge/source-call.js";
import type { SubscriptionFetch } from "../subscription-pool/providers/types.js";

/** Thinking is inside the output, and a split of a long window is long. */
const MAX_OUTPUT_TOKENS = 32_768;

export function sourceRunner(
  setting: Pick<SourceCall, "source" | "model" | "level">, logger: Pick<Logger, "info">, callLog: LlmCallRecorderOptions,
  /** For a call that names no time of its own: the configured time of the server's model calls. */
  configuredTimeoutMs: number, fetchImpl?: SubscriptionFetch,
): LLMRunner {
  const runner: LLMRunner = {
    modelName: setting.model,
    async run({ systemPrompt = "", prompt, taskId, timeoutMs = configuredTimeoutMs, llmCall }) {
      const from = Date.now();
      const paid = (tokens: SourceTokens, kind = "") => {
        const counts = Object.entries(tokens).map(([name, count]) => ` tokens_${name}=${count}`).join("");
        logger.info(`[skill-suggestions] call=${taskId} model=${setting.model} ms=${Date.now() - from}${counts}${kind && ` kind=${kind}`}`);
      };
      try {
        const call = { ...setting, system: systemPrompt, user: prompt, timeoutMs, maxOutputTokens: MAX_OUTPUT_TOKENS };
        const { text, tokens } = await callSource(call, fetchImpl);
        paid(tokens);
        llmCall?.sent?.({ maxOutputTokens: MAX_OUTPUT_TOKENS, thinking: setting.level, tokensIn: tokens.in, tokensOut: tokens.out, tokensThinking: tokens.thinking });
        return text;
      } catch (e) {
        if (!(e instanceof SourceCallError)) throw e;
        // Only a cut answer has counts: it is paid for.
        if (e.tokens) paid(e.tokens, e.kind);
        // The call log reads the status under this name.
        throw Object.assign(e, { statusCode: e.status });
      }
    },
  };
  return new LlmCallRecordingRunner(runner, callLog);
}
