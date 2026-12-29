/** One text answer of a model of a model source. The request and the answer hold a conversation: no error or log quotes them. */

import { classifyLlmError, QUOTA_TEXT, type LlmErrorKind } from "../core/report/llm-error-classifier.js";
import { quotaWaitMs } from "../skill-suggestions/model.js";
import { parseFetchableBaseUrl, type ApiSourceInput } from "../subscription-pool/model-catalog.js";
import type { SubscriptionFetch } from "../subscription-pool/providers/types.js";

const MAX_OUTPUT_TOKENS = 16_000;
const TIMEOUT_MS = 300_000;
/** A source that serves several of these is called with the first one, whatever the order in the source. */
const FORMATS = ["anthropic-messages", "openai-chat", "openai-responses"] as const;
type Format = (typeof FORMATS)[number];

const OPENAI_LEVELS = ["default", "low", "medium", "high", "xhigh"];
const LEVELS: Record<Format, string[]> = { "anthropic-messages": [...OPENAI_LEVELS, "max"], "openai-chat": OPENAI_LEVELS, "openai-responses": OPENAI_LEVELS };

function callFormat(sourceFormats: string[]): Format | undefined {
  return FORMATS.find((f) => sourceFormats.includes(f));
}

/** The reasoning levels of the format that a source with these formats is called with. */
export function sourceLevels(sourceFormats: string[]): string[] {
  const format = callFormat(sourceFormats);
  return format ? [...LEVELS[format]] : [];
}

export type SourceCallKind = LlmErrorKind | "cut" | "refusal" | "level_refused";

const KEY_REFUSED_TEXT = /authentication_error|invalid x-api-key|invalid api key/i;
/** The request field of the level in one of the three formats. */
const LEVEL_FIELD_TEXT = /output_config\.effort|reasoning_effort|reasoning\.effort/;

/** What the source reported; a count that it did not report is not there. */
export interface SourceTokens { in?: number; out?: number; thinking?: number }
export interface SourceAnswer { text: string; tokens: SourceTokens }

/** All that is kept of a failed call. */
export class SourceCallError extends Error {
  constructor(readonly kind: SourceCallKind, readonly status: number, readonly waitMs = 0, readonly tokens?: SourceTokens) {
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
  timeoutMs?: number;
  /** Limit of the output, thinking included. Without it 16,000. */
  maxOutputTokens?: number;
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

function requestBody(format: Format, { model, level, system, user, maxOutputTokens = MAX_OUTPUT_TOKENS }: SourceCall): object {
  const effort = level === "default" ? undefined : level;
  const asked = { role: "user", content: user };
  if (format === "anthropic-messages") return { model, max_tokens: maxOutputTokens, system, messages: [asked], ...(effort && { output_config: { effort } }) };
  if (format === "openai-chat") return { model, max_tokens: maxOutputTokens, messages: [{ role: "system", content: system }, asked], ...(effort && { reasoning_effort: effort }) };
  // `store: false`: the text of a session must not stay at the provider.
  return { model, max_output_tokens: maxOutputTokens, instructions: system, input: user, store: false, ...(effort && { reasoning: { effort } }) };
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

const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Anthropic counts the cached input apart from `input_tokens`; OpenAI counts it inside. Thinking is inside the output in all three. */
function readTokens(format: Format, usage: any): SourceTokens {
  let read: SourceTokens;
  if (format === "openai-chat") {
    read = { in: count(usage?.prompt_tokens), out: count(usage?.completion_tokens), thinking: count(usage?.completion_tokens_details?.reasoning_tokens) };
  } else {
    let input = count(usage?.input_tokens);
    if (format === "anthropic-messages") {
      for (const cached of [usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens]) {
        // A part that cannot be read makes the sum unknown, not smaller.
        if (input !== undefined && cached != null) input = count(cached) === undefined ? undefined : input + cached;
      }
    }
    const details = usage?.output_tokens_details;
    read = { in: input, out: count(usage?.output_tokens), thinking: count(format === "anthropic-messages" ? details?.thinking_tokens : details?.reasoning_tokens) };
  }
  return Object.fromEntries(Object.entries(read).filter(([, v]) => v !== undefined));
}

function parseReply(format: Format, raw: string, status: number): SourceAnswer {
  // A gateway can add the end line of a stream after the one JSON object of its reply.
  const json = raw.replace(/\s*data: \[DONE\]\s*$/, "");
  let reply: unknown;
  try {
    reply = JSON.parse(json);
  } catch {
    // The message of a parse error quotes the text.
  }
  if (!reply || typeof reply !== "object") throw new SourceCallError("unparseable", status);
  const { text, failed } = readReply(format, reply as Record<string, any>);
  const tokens = readTokens(format, (reply as Record<string, any>).usage);
  // A cut answer is paid for, so its counts go with the error.
  if (failed) throw new SourceCallError(failed, status, 0, failed === "cut" ? tokens : undefined);
  if (typeof text !== "string" || !text.trim()) throw new SourceCallError("empty_reply", status);
  return { text, tokens };
}

/** The kind that only the text of the reply tells; a router answers a 5xx for a spent credit and a refused key too. */
function namedByBody(status: number, body: string, level: string): SourceCallKind | undefined {
  if (status >= 500 && QUOTA_TEXT.test(body)) return "quota_exhausted";
  if (status >= 500 && KEY_REFUSED_TEXT.test(body)) return "auth";
  if (status === 400 && level !== "default" && LEVEL_FIELD_TEXT.test(body)) return "level_refused";
}

/** The answer of the model, or a `SourceCallError`. Whether a failed call is tried again is up to the caller. */
export async function callSource(call: SourceCall, fetchImpl: SubscriptionFetch = fetch): Promise<SourceAnswer> {
  const format = callFormat(call.source.source_formats);
  if (!format) throw new SourceCallError("unknown", 0);
  let status = 0;
  try {
    const response = await fetchImpl(address(call.source.base_url, format), {
      method: "POST",
      headers: headers(format, call.source.api_key),
      body: JSON.stringify(requestBody(format, call)),
      // A redirect could lead to an internal address, and it would carry the key.
      redirect: "error",
      signal: AbortSignal.timeout(call.timeoutMs ?? TIMEOUT_MS),
    });
    status = response.status;
    const raw = await response.text();
    if (!response.ok) throw { statusCode: status, responseHeaders: Object.fromEntries(response.headers), responseBody: raw };
    return parseReply(format, raw, status);
  } catch (e) {
    if (e instanceof SourceCallError) throw e;
    // The text of the cause is read for its kind only, and is not kept.
    const body = String((e as { responseBody?: unknown }).responseBody);
    throw new SourceCallError(namedByBody(status, body, call.level) ?? classifyLlmError(e, 0, 0).kind, status, quotaWaitMs(e) ?? 0);
  }
}
