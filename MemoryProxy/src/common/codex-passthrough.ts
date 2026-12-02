/**
 * Helpers that keep a Codex Responses request intact on its way upstream.
 *
 * The proxy adds exactly one developer message (the Agent-Memory block) to a full request.
 * Nothing else in the body changes, so the block is spliced into the raw JSON text of the
 * client's body instead of serializing the parsed body again. Header order is kept in the
 * same way.
 */

import { createHash } from "node:crypto";
import { shouldSkipRequestHeader } from "./constants.js";
import { buildCodexInjectionBlock, type CodexInjectionInput } from "./codex-injection.js";

/** Sends the upstream request. The default is `fetch`; the WebSocket bridge supplies its own. */
export type UpstreamTransport = (url: string, init: RequestInit) => Promise<Response>;

// ── Where the block goes ─────────────────────────────────────────────────────

/**
 * Opening and closing text of the fragments that make up the contextual user message Codex
 * builds at the start of a session. Codex renders each fragment from its opening to its closing
 * text, so a prompt that only starts like one (no closing text) is a prompt.
 */
const CONTEXTUAL_USER_FRAGMENTS: ReadonlyArray<readonly [string, string]> = [
  ["<environment_context>", "</environment_context>"],
  ["# AGENTS.md instructions", "</INSTRUCTIONS>"],
  ["<user_instructions>", "</user_instructions>"],
];

function textOfPart(part: unknown): string | null {
  if (typeof part === "string") return part;
  if (part && typeof part === "object") {
    const text = (part as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return null;
}

/**
 * Codex starts this message with a marked fragment (`AGENTS.md` first, then the environment);
 * a later fragment that has no marker must not turn it into conversation, so only the first
 * part is read.
 */
function isContextualUserMessage(item: Record<string, unknown>): boolean {
  const content = item.content;
  const first = Array.isArray(content) ? content[0] : content;
  const text = textOfPart(first);
  if (text === null) return false;
  const trimmed = text.trim();
  return CONTEXTUAL_USER_FRAGMENTS.some(([open, close]) => trimmed.startsWith(open) && trimmed.endsWith(close));
}

type ContextKind = "context" | "contextual-user" | "conversation";

function classifyItem(item: unknown): ContextKind {
  if (!item || typeof item !== "object") return "conversation";
  const rec = item as Record<string, unknown>;
  if (rec.type === "additional_tools") return "context";
  if (rec.type !== undefined && rec.type !== "message") return "conversation";
  if (rec.role === "developer" || rec.role === "system") return "context";
  if (rec.role === "user" && isContextualUserMessage(rec)) return "contextual-user";
  return "conversation";
}

/**
 * Index in `input` where the Agent-Memory developer message goes: after the context that
 * Codex puts at the start of a session, before the first conversation item.
 *
 * The context is the leading run of items that are tool lists, developer messages (base
 * instructions and session context) and the contextual user message (`AGENTS.md`,
 * `<environment_context>`). The block goes after the contextual user message when there is
 * one, else after the run (a compaction or sub-agent request has no contextual user message,
 * so the block follows the base instructions). The index does not depend on the type of
 * `input[0]` or on a fixed position.
 */
export function findCodexInsertIndex(input: readonly unknown[]): number {
  return locateCodexContext(input).index;
}

/** The insert index, and whether the context group has its contextual user message. */
function locateCodexContext(input: readonly unknown[]): { index: number; hasContextualUser: boolean } {
  let runEnd = 0;
  let afterContextualUser = -1;
  for (const item of input) {
    const kind = classifyItem(item);
    if (kind === "conversation") break;
    // The session start has at most one contextual user message; a second one is conversation.
    if (kind === "contextual-user" && afterContextualUser >= 0) break;
    runEnd += 1;
    if (kind === "contextual-user") afterContextualUser = runEnd;
  }
  return afterContextualUser >= 0
    ? { index: afterContextualUser, hasContextualUser: true }
    : { index: runEnd, hasContextualUser: false };
}

/** Namespace of the ids of added items (a fixed UUID, so the same text always gives the same id). */
const INJECTION_ID_NAMESPACE = "6f1d3c52-8a47-4b0e-9d21-5c7e0b8a4f13";

/**
 * `msg_<uuid>` in the form of the ids Codex gives its own messages: a version 5 UUID of the
 * block text. The same block gives the same id on every full request of a session, and a
 * different block gives a different one.
 */
export function codexInjectionId(text: string): string {
  const hash = createHash("sha1")
    .update(Buffer.from(INJECTION_ID_NAMESPACE.replace(/-/g, ""), "hex"))
    .update(text, "utf8")
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `msg_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface CodexInjection {
  /** Position of the added item in the sent `input`. */
  index: number;
  item: Record<string, unknown>;
}

/** Injections made by `insertCodexDeveloperMessage`, keyed by the body object that carries them. */
const injections = new WeakMap<object, CodexInjection>();

export function injectionOf(body: object): CodexInjection | undefined {
  return injections.get(body);
}

/**
 * Where the Agent-Memory block goes in `body`, or null when it goes nowhere. This is the one
 * rule that both `insertCodexDeveloperMessage` and the caller's check use.
 *
 * - No block for a missing or empty `input` (a WebSocket prewarm has an empty one).
 * - A request that continues a response (`previous_response_id`) usually carries only new
 *   items, and the block is already in the server's copy of the conversation. But the first
 *   request after a WebSocket prewarm also names a previous response and carries the whole
 *   context. Only that one has the contextual user message of the session start, so a
 *   continuation gets the block only when it has that message.
 */
function planCodexInsertion(body: Record<string, unknown>): { index: number } | null {
  const input = body.input;
  if (!Array.isArray(input) || input.length === 0) return null;
  const located = locateCodexContext(input);
  const continues = typeof body.previous_response_id === "string" && body.previous_response_id !== "";
  if (continues && !located.hasContextualUser) return null;
  return { index: located.index };
}

/**
 * Whether `insertCodexDeveloperMessage` adds the Agent-Memory block to `body`, so that callers
 * can skip running the injection pipeline for a request that passes unchanged.
 */
export function canInsertCodexDeveloperMessage(body: Record<string, unknown>): boolean {
  return planCodexInsertion(body) !== null;
}

/**
 * A copy of `body` with the Agent-Memory block added as one developer message. No item of
 * the client is edited. See `planCodexInsertion` for the requests that pass unchanged.
 */
export function insertCodexDeveloperMessage(
  body: Record<string, unknown>,
  assets: CodexInjectionInput,
): Record<string, unknown> {
  const plan = planCodexInsertion(body);
  if (!plan) return body;
  const input = body.input as unknown[];
  const index = plan.index;
  const block = buildCodexInjectionBlock(assets);
  const item: Record<string, unknown> = {
    type: "message",
    id: codexInjectionId(block.text),
    role: "developer",
    content: [block],
  };
  const sent = { ...body, input: [...input.slice(0, index), item, ...input.slice(index)] };
  injections.set(sent, { index, item });
  return sent;
}

// ── Raw JSON splice ──────────────────────────────────────────────────────────

const WS = new Set([" ", "\t", "\n", "\r"]);

function skipWs(raw: string, i: number): number {
  while (i < raw.length && WS.has(raw[i]!)) i += 1;
  return i;
}

/** End (exclusive) of the string that starts at `i`, or -1. */
function skipString(raw: string, i: number): number {
  for (let j = i + 1; j < raw.length; j += 1) {
    const ch = raw[j];
    if (ch === "\\") j += 1;
    else if (ch === '"') return j + 1;
  }
  return -1;
}

/** End (exclusive) of the JSON value that starts at `i`, or -1. */
function skipValue(raw: string, i: number): number {
  const ch = raw[i];
  if (ch === '"') return skipString(raw, i);
  if (ch === "{" || ch === "[") {
    let depth = 0;
    for (let j = i; j < raw.length; j += 1) {
      const c = raw[j]!;
      if (c === '"') {
        j = skipString(raw, j) - 1;
        if (j < 0) return -1;
      } else if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
    }
    return -1;
  }
  let j = i;
  while (j < raw.length && !WS.has(raw[j]!) && raw[j] !== "," && raw[j] !== "}" && raw[j] !== "]") j += 1;
  return j > i ? j : -1;
}

interface ArrayLayout {
  open: number;
  elements: Array<{ start: number; end: number }>;
}

/** Layout of the top-level `input` array of a JSON object text, or null when it is not exact. */
function locateInputArray(raw: string): ArrayLayout | null {
  let i = skipWs(raw, 0);
  if (raw[i] !== "{") return null;
  i = skipWs(raw, i + 1);
  let layout: ArrayLayout | null = null;
  while (i < raw.length && raw[i] !== "}") {
    if (raw[i] !== '"') return null;
    const keyEnd = skipString(raw, i);
    if (keyEnd < 0) return null;
    let key: unknown;
    try { key = JSON.parse(raw.slice(i, keyEnd)); } catch { return null; }
    i = skipWs(raw, keyEnd);
    if (raw[i] !== ":") return null;
    i = skipWs(raw, i + 1);
    const valueEnd = skipValue(raw, i);
    if (valueEnd < 0) return null;
    if (key === "input") {
      // A repeated key leaves it unclear which value the parser used.
      if (layout || raw[i] !== "[") return null;
      const elements: ArrayLayout["elements"] = [];
      let j = skipWs(raw, i + 1);
      while (j < valueEnd && raw[j] !== "]") {
        const end = skipValue(raw, j);
        if (end < 0) return null;
        elements.push({ start: j, end });
        j = skipWs(raw, end);
        if (raw[j] === ",") j = skipWs(raw, j + 1);
        else if (raw[j] !== "]") return null;
      }
      layout = { open: i, elements };
    }
    i = skipWs(raw, valueEnd);
    if (raw[i] === ",") i = skipWs(raw, i + 1);
    else if (raw[i] !== "}") return null;
  }
  return layout;
}

/**
 * `raw` with `itemJson` added as element `index` of the top-level `input` array. Every other
 * byte stays as it was. Returns null when the text is not what the parsed body says it is
 * (wrong element count, repeated key, unparsable result); the caller then serializes instead.
 */
export function spliceInputItem(raw: string, index: number, itemJson: string, expectedCount: number): string | null {
  const layout = locateInputArray(raw);
  if (!layout || layout.elements.length !== expectedCount || index < 0 || index > expectedCount) return null;
  const { elements, open } = layout;
  let out: string;
  if (index < elements.length) {
    const at = elements[index]!.start;
    out = `${raw.slice(0, at)}${itemJson},${raw.slice(at)}`;
  } else if (elements.length === 0) {
    out = `${raw.slice(0, open + 1)}${itemJson}${raw.slice(open + 1)}`;
  } else {
    const at = elements[elements.length - 1]!.end;
    out = `${raw.slice(0, at)},${itemJson}${raw.slice(at)}`;
  }
  try {
    const check = JSON.parse(out) as { input?: unknown[] };
    if (!Array.isArray(check.input) || check.input.length !== expectedCount + 1) return null;
    if (JSON.stringify(check.input[index]) !== itemJson) return null;
  } catch {
    return null;
  }
  return out;
}

/** What the client sent, kept to send the body upstream without a second serialization. */
export interface ClientBodyRecord {
  text: string;
  /** `JSON.stringify` of the parsed body at the time it was read. */
  canonical: string;
  /** The `model` the client sent, when it is a string. */
  model?: string;
}

export function recordClientBody(text: string, parsed: unknown): ClientBodyRecord {
  const model = (parsed as { model?: unknown } | null)?.model;
  return { text, canonical: JSON.stringify(parsed), ...(typeof model === "string" ? { model } : {}) };
}

/**
 * The text to send upstream. The client's own bytes when the body is what it sent, plus the
 * one added item when there is one. A body that anything else changed is serialized again.
 */
export function serializeCodexBody(body: Record<string, unknown>, client: ClientBodyRecord | null): string {
  if (client) {
    const injection = injectionOf(body);
    if (!injection) {
      if (JSON.stringify(body) === client.canonical) return client.text;
    } else if (Array.isArray(body.input) && body.input[injection.index] === injection.item) {
      const base = { ...body, input: body.input.filter((_, i) => i !== injection.index) };
      if (JSON.stringify(base) === client.canonical) {
        const spliced = spliceInputItem(client.text, injection.index, JSON.stringify(injection.item), base.input.length);
        if (spliced !== null) return spliced;
      }
    }
  }
  return JSON.stringify(body);
}

// ── Headers ──────────────────────────────────────────────────────────────────

/** Headers that the front door (Tailscale serve, reverse proxies) adds and that do not belong upstream. */
function isFrontDoorHeader(lower: string): boolean {
  return lower.startsWith("tailscale-") || lower.startsWith("x-forwarded-");
}

export function shouldSkipCodexRequestHeader(name: string): boolean {
  return shouldSkipRequestHeader(name) || isFrontDoorHeader(name.toLowerCase());
}

/**
 * Client headers in the order the client sent them. `rawHeaders` is the flat name/value list of
 * the Node request; a `Headers` object sorts by name, so it is only the fallback.
 */
export function clientHeaderPairs(rawHeaders: readonly string[] | undefined, fallback: Headers): Array<[string, string]> {
  if (rawHeaders && rawHeaders.length >= 2) {
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) pairs.push([rawHeaders[i]!.toLowerCase(), rawHeaders[i + 1]!]);
    return pairs;
  }
  return [...fallback.entries()];
}

export type CodexPoolAuth =
  | { kind: "account"; accessToken: string; providerAccountId: string }
  | { kind: "client" };

/**
 * Headers for one upstream attempt: the client's headers in the client's order, minus the ones
 * that must not go on, with the credentials replaced where they were. `chatgpt-account-id` is
 * added at the end only when the client sent none. `extra` holds headers that the proxy itself
 * sets (for example a default `content-type`); they follow the client's headers.
 */
export function buildOrderedPoolHeaders(
  pairs: ReadonlyArray<[string, string]>,
  extra: Readonly<Record<string, string>>,
  clientHeaders: Headers,
  auth: CodexPoolAuth,
): Record<string, string> {
  const out: Record<string, string> = {};
  const set = (name: string, value: string | null | undefined): void => {
    if (value) out[name] = value;
  };
  const authorization = auth.kind === "account" ? `Bearer ${auth.accessToken}` : clientHeaders.get("authorization");
  const accountId = auth.kind === "account" ? auth.providerAccountId : clientHeaders.get("chatgpt-account-id");
  let sawAuthorization = false;
  let sawAccountId = false;
  for (const [rawName, value] of pairs) {
    const name = rawName.toLowerCase();
    if (name === "authorization") {
      sawAuthorization = true;
      set(name, authorization);
    } else if (name === "chatgpt-account-id") {
      sawAccountId = true;
      set(name, accountId);
    } else if (name === "x-api-key" || shouldSkipCodexRequestHeader(name)) {
      // The pool account's credentials replace the client's; the rest stays at home.
      // `x-api-key` is the proxy user key, so it never goes upstream.
      continue;
    } else if (name in out) {
      out[name] = `${out[name]}, ${value}`;
    } else {
      out[name] = value;
    }
  }
  for (const [rawName, value] of Object.entries(extra)) {
    const name = rawName.toLowerCase();
    if (name === "authorization" || name === "x-api-key" || name === "chatgpt-account-id") continue;
    if (!(name in out)) out[name] = value;
  }
  if (!sawAuthorization) set("authorization", authorization);
  if (!sawAccountId) set("chatgpt-account-id", accountId);
  return out;
}
