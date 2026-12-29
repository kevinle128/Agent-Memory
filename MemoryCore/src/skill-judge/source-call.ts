/** One text answer of a model of a model source. The request and the answer hold a conversation: no error or log quotes them. */

import { classifyLlmError, type LlmErrorKind } from "../core/report/llm-error-classifier.js";
import { quotaWaitMs } from "../skill-suggestions/model.js";
import { parseFetchableBaseUrl, type ApiSourceInput } from "../subscription-pool/model-catalog.js";
import type { SubscriptionFetch } from "../subscription-pool/providers/types.js";

const MAX_OUTPUT_TOKENS = 16_000;
const TIMEOUT_MS = 300_000;
/** A source that serves several of these is called with the first one, whatever the order in the source. */
const FORMATS = ["anthropic-messages", "openai-chat", "openai-responses"] as const;
type Format = (typeof FORMATS)[number];

export type SourceCallKind = LlmErrorKind | "cut" | "refusal";

/** All that is kept of a failed call. */
export class SourceCallError extends Error {
  constructor(readonly kind: SourceCallKind, readonly status: number, readonly waitMs = 0) {
    super(`model source call failed: ${kind}${status ? ` status=${status}` : ""}`);
    this.name = "SourceCallError";
  }
}

export interface SourceCall {
  source: ApiSourceInput & { source_formats: string[] };
  model: string;
  /** A reasoning level of the model, or "default" for a request without a level. */
  level: string;
  system: string;
  user: string;
}

const ENDPOINTS: Record<Format, string> = { "anthropic-messages": "/messages", "openai-chat": "/chat/completions", "openai-responses": "/responses" };

/** An Anthropic base without a version segment gets `/v1`; an OpenAI base is used as written, as the Proxy does. */
function address(baseUrl: string, format: Format): string {
  const url = parseFetchableBaseUrl(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  const version = format === "anthropic-messages" && !/\/v\d+$/.test(path) ? "/v1" : "";
  url.pathname = `${path}${version}${ENDPOINTS[format]}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** Signed by the format, not by the provider of the source: the Proxy does the same. */
function headers(format: Format, key: string): Record<string, string> {
  const signature: Record<string, string> = format === "anthropic-messages" ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${key}` };
  return { ...signature, "content-type": "application/json", accept: "application/json" };
}

function requestBody(format: Format, { model, level, system, user }: SourceCall): object {
  const effort = level === "default" ? undefined : level;
  const asked = { role: "user", content: user };
  if (format === "anthropic-messages") return { model, max_tokens: MAX_OUTPUT_TOKENS, system, messages: [asked], ...(effort && { output_config: { effort } }) };
  if (format === "openai-chat") return { model, max_tokens: MAX_OUTPUT_TOKENS, messages: [{ role: "system", content: system }, asked], ...(effort && { reasoning_effort: effort }) };
  // `store: false`: the text of a session must not stay at the provider.
  return { model, max_output_tokens: MAX_OUTPUT_TOKENS, instructions: system, input: user, store: false, ...(effort && { reasoning: { effort } }) };
}

/** The joined text of the parts, or undefined when one of them is not a string: a join would turn it into words. */
const joined = (parts: any[]): string | undefined => (parts.every((p) => typeof p.text === "string") ? parts.map((p) => p.text).join("") : undefined);

/** The text of a reply, and why it is not a whole answer, when it says so. */
function readReply(format: Format, reply: Record<string, any>): { text: unknown; failed?: SourceCallKind } {
  if (format === "anthropic-messages") {
    const stop = reply.stop_reason;
    const text = joined((reply.content ?? []).filter((b: any) => b.type === "text"));
    if (stop === "max_tokens" || stop === "model_context_window_exceeded") return { text, failed: "cut" };
    if (stop === "refusal") return { text, failed: "refusal" };
    return { text, failed: text === undefined ? "unknown" : undefined };
  }
  if (format === "openai-chat") {
    const choice = reply.choices?.[0];
    const text = choice?.message?.content;
    if (choice?.finish_reason === "length") return { text, failed: "cut" };
    return { text, failed: choice?.finish_reason === "content_filter" || choice?.message?.refusal ? "refusal" : undefined };
  }
  const parts: any[] = (reply.output ?? []).flatMap((o: any) => (o.type === "message" ? o.content : []));
  const text = joined(parts.filter((p) => p.type === "output_text"));
  const reason = reply.incomplete_details?.reason;
  if (reason === "max_output_tokens") return { text, failed: "cut" };
  if (reason === "content_filter" || parts.some((p) => p.type === "refusal")) return { text, failed: "refusal" };
  // A gateway can leave the status out.
  return { text, failed: (reply.status ?? "completed") === "completed" && text !== undefined ? undefined : "unknown" };
}

function parseReply(format: Format, raw: string, status: number): string {
  // A gateway can add the end line of a stream after the one JSON object of its reply.
  const json = format === "openai-chat" ? raw.replace(/\s*data: \[DONE\]\s*$/, "") : raw;
  let reply: unknown;
  try {
    reply = JSON.parse(json);
  } catch {
    // The message of a parse error quotes the text.
  }
  if (!reply || typeof reply !== "object") throw new SourceCallError("unparseable", status);
  const { text, failed } = readReply(format, reply as Record<string, any>);
  if (failed) throw new SourceCallError(failed, status);
  if (typeof text !== "string" || !text.trim()) throw new SourceCallError("empty_reply", status);
  return text;
}

/** The answer of the model, or a `SourceCallError`. Whether a failed call is tried again is up to the caller. */
export async function callSource(call: SourceCall, fetchImpl: SubscriptionFetch = fetch): Promise<string> {
  const format = FORMATS.find((f) => call.source.source_formats.includes(f));
  if (!format) throw new SourceCallError("unknown", 0);
  let status = 0;
  try {
    const response = await fetchImpl(address(call.source.base_url, format), {
      method: "POST",
      headers: headers(format, call.source.api_key),
      body: JSON.stringify(requestBody(format, call)),
      // A redirect could lead to an internal address, and it would carry the key.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    const raw = await response.text();
    if (!response.ok) throw { statusCode: status, responseHeaders: Object.fromEntries(response.headers), responseBody: raw };
    return parseReply(format, raw, status);
  } catch (e) {
    if (e instanceof SourceCallError) throw e;
    // The text of the cause is read for its kind only, and is not kept.
    throw new SourceCallError(classifyLlmError(e, 0, 0).kind, status, quotaWaitMs(e) ?? 0);
  }
}
