/**
 * Codex 资产注入 —— `<tdai_injections>` wrapper 生成器。
 *
 * 注入只"加"不"改"：把 wrapper 放进一条新的 developer message，由 codex runner
 * 插到 `<environment_context>` 用户消息之后；client 发来的任何已有 item（包括
 * input[0]）都不动。item 的 `id` 由 wrapper 文本的 SHA-256 派生，同一段文本在
 * 每次完整请求里得到同一个 id，所以 Codex 重放历史时前缀保持稳定。
 *
 * 两种模式：
 *   - **raw**（当前 codex handler 走的路径）：pipeline 已经产出的**完整成品文本**
 *     （含 `<available_skills>` / `<user_memory>` / `<tdai_profile_memory>` /
 *     `<memory-tools-guide>` 等多组内部 XML tag）原样嵌进 wrapper 内层，不再做
 *     escape 或额外 tag 包裹，与 CC / CB 客户端在 system message 里看到的内容
 *     **字节一致**——模型学到的语义完全一样，不需要"codex 专属提示词"。
 *
 *   - **structured**（`{skills, memory, ...}` 5 段拆分）：预留给未来 codex 专属
 *     渲染器。**当前 pipeline 产出是单一 text 串，无法拆回 5 段，所以此模式不能给
 *     主链路用**——错用了会把 pipeline 完整输出塞进 `<available_skills>` 一个 tag、
 *     且内部所有 `<...>` 被 XML escape 成 `&lt;...&gt;`，模型看不懂。
 *
 * 为什么用 wrapper：出问题 `grep '<tdai_injections>'` 一步能定位到本 handler 注入的段。
 */

import { createHash } from "node:crypto";

// ── XML escape ───────────────────────────────────────────────────────────────

/**
 * XML entity encode：转义 < > & " ' 五个 XML 特殊字符。
 * 仅 structured 模式使用；raw 模式（当前主链路）不 escape，因为传入的已经是
 * 合法 XML 结构，escape 会把 tag 全变成实体字符导致模型读不到 tag 语义。
 */
function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// ── Segments ─────────────────────────────────────────────────────────────────

/** structured 模式子段定义：tag 名 + 对应输入字段名。顺序即渲染顺序。 */
const SEGMENTS: Array<{ tag: string; field: keyof CodexInjectionInputStructured }> = [
  { tag: "available_skills", field: "skills" },
  { tag: "user_memory", field: "memory" },
  { tag: "agents", field: "agents" },
  { tag: "tasks", field: "tasks" },
  { tag: "knowledge", field: "knowledge" },
];

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Raw 模式输入：pipeline 已经产出的完整 XML 文本串（不做二次 escape / 包裹）。
 * 当前 codex handler 走这条路径，跟 CC / CB 的 system message 内容字节一致。
 */
export interface CodexInjectionInputRaw {
  raw: string;
}

/**
 * Structured 模式输入：5 段拆分（预留给未来 codex 专属渲染器）。
 * ⚠️ 不要给当前 pipeline 主链路使用——参见 module doc 里的说明。
 */
export interface CodexInjectionInputStructured {
  skills?: string;
  memory?: string;
  agents?: string;
  tasks?: string;
  knowledge?: string;
}

/**
 * `buildCodexInjectionBlock` 入参：raw / structured 二选一。
 * 传 `{raw}` → raw 模式，原样嵌入；否则视为 structured，按 5 段拆分渲染。
 */
export type CodexInjectionInput = CodexInjectionInputRaw | CodexInjectionInputStructured;

/**
 * 构建 `<tdai_injections>` wrapper，返回 codex developer message 的一段
 * input_text 对象。
 *
 * - raw 模式：`{raw: "..."}` → 原样嵌入 wrapper 内层，不 escape 不加子 tag
 * - structured 模式：`{skills, memory, ...}` → 每段用对应 tag 包裹 + XML escape，
 *   空段（空字符串 / undefined）省略
 * - 无内容时仍返回空 wrapper `<tdai_injections>\n</tdai_injections>`
 */
export function buildCodexInjectionBlock(
  input: CodexInjectionInput,
): { type: "input_text"; text: string } {
  // Raw 模式：直接嵌入，不做任何处理
  if (isRawInput(input)) {
    const raw = input.raw ?? "";
    const inner = raw.length > 0 ? "\n" + raw + "\n" : "\n";
    return { type: "input_text", text: `<tdai_injections>${inner}</tdai_injections>` };
  }

  // Structured 模式：5 段拆分 + XML escape 内容
  const parts: string[] = [];
  for (const seg of SEGMENTS) {
    const raw = input[seg.field];
    if (!raw) continue;
    parts.push(`<${seg.tag}>\n${xmlEscape(raw)}\n</${seg.tag}>`);
  }
  const inner = parts.length > 0 ? "\n" + parts.join("\n\n") + "\n" : "\n";
  return { type: "input_text", text: `<tdai_injections>${inner}</tdai_injections>` };
}

function isRawInput(input: CodexInjectionInput): input is CodexInjectionInputRaw {
  return typeof (input as CodexInjectionInputRaw).raw === "string";
}

/**
 * Id of the added developer message: `msg_` plus a UUID-shaped digest of the
 * text, the shape of the ids Codex gives its own messages. The same text always
 * gives the same id.
 */
export function codexInjectionItemId(text: string): string {
  const h = createHash("sha256").update(text).digest("hex");
  return `msg_${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The developer message that carries the injection, as JSON text ready to splice into `input`. */
export function buildCodexInjectionItem(input: CodexInjectionInput): string {
  const block = buildCodexInjectionBlock(input);
  return JSON.stringify({
    type: "message",
    role: "developer",
    id: codexInjectionItemId(block.text),
    content: [block],
  });
}

// ── Per-session freeze ───────────────────────────────────────────────────────

/** Total memory of the kept texts (JS strings use 2 bytes per character). The least recently used session leaves first. */
const MAX_FROZEN_BYTES = 64 * 1024 * 1024;
/** A session binding lives 2 days (subscription-pool binding TTL); a kept text does not outlive it. */
const FROZEN_TTL_MS = 2 * 24 * 60 * 60 * 1000;

interface Frozen {
  text: string;
  bytes: number;
  expiresAt: number;
}

// A Map keeps insertion order: a read re-inserts the entry, so the first key is the least recently used.
const frozenBySession = new Map<string, Frozen>();
let frozenBytes = 0;

function dropFrozen(key: string): void {
  const entry = frozenBySession.get(key);
  if (!entry) return;
  frozenBytes -= entry.bytes;
  frozenBySession.delete(key);
}

export function getFrozenInjection(key: string, now = Date.now()): string | undefined {
  const entry = frozenBySession.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    dropFrozen(key);
    return undefined;
  }
  frozenBySession.delete(key);
  frozenBySession.set(key, entry);
  return entry.text;
}

/**
 * Keep `text` as the injection of the session unless one is already kept (a parallel first request
 * may have won), and return the kept text.
 */
export function freezeInjection(key: string, text: string, now = Date.now()): string {
  const existing = getFrozenInjection(key, now);
  if (existing !== undefined) return existing;
  // Memory, not wire size: 2 bytes per character for the text and for the key.
  const bytes = (text.length + key.length) * 2;
  // One text above the whole budget is used for its request but not kept.
  if (bytes > MAX_FROZEN_BYTES) return text;
  while (frozenBytes + bytes > MAX_FROZEN_BYTES) {
    const oldest = frozenBySession.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    dropFrozen(oldest);
  }
  frozenBySession.set(key, { text, bytes, expiresAt: now + FROZEN_TTL_MS });
  frozenBytes += bytes;
  return text;
}

/** Forget the kept text of every binding of one session (session reset, a new agent/team/task choice, a refresh). */
export function clearFrozenInjection(sessionPrefix: string): void {
  for (const key of [...frozenBySession.keys()]) if (key.startsWith(sessionPrefix)) dropFrozen(key);
}

export function frozenInjectionKey(parts: { agentSource: string; spaceId: string; userId: string; sessionId: string; binding: string }): string {
  return `${frozenInjectionPrefix(parts)}${parts.binding}`;
}

export function frozenInjectionPrefix(parts: { agentSource: string; spaceId: string; userId: string; sessionId: string }): string {
  return `${parts.agentSource}\0${parts.spaceId}\0${parts.userId}\0${parts.sessionId}\0`;
}

export function resetFrozenInjectionsForTests(): void {
  frozenBySession.clear();
  frozenBytes = 0;
}

/** Size limits, for tests. */
export const FROZEN_LIMITS = { maxBytes: MAX_FROZEN_BYTES, ttlMs: FROZEN_TTL_MS } as const;
