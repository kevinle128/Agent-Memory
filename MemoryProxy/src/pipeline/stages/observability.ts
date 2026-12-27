/**
 * stages/observability.ts — turn context (monotonic turnSeq and latest user
 * query) and the analyzer trace report.
 *
 * resolveMonotonicTurnSeq needs Redis; without it the local turnSeq is used.
 */

import type { Context } from "hono";
import type { ProxyConfig } from "../../types.js";
import { countHumanTurns, resolveMonotonicTurnSeq } from "../../turnSeq.js";
import { resolveLatestUserQuery, reportAnalyzerTrace, type ForwardTarget } from "../../guard-adapter.js";

export interface TurnContextInput {
  config: ProxyConfig;
  sessionKey: string;
  target: ForwardTarget;
  messages: unknown[];
  /**
   * 协议 — 影响 countHumanTurns 分支。
   * "responses" 走独立的 countHumanTurnsCodex/Workbuddy (codex/wb handler 内部),
   * caller 必须通过 `localTurnSeqOverride` 传入; 不能在此 stage 内自动推导。
   */
  protocol: "openai" | "anthropic" | "responses";
  /** 供 resolveLatestUserQuery 拿最新用户输入 (path + headers + body) */
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  /** codex/wb 从各自的 countHumanTurnsXxx 拿到, 若未提供则 stage 用 countHumanTurns(messages, protocol) */
  localTurnSeqOverride?: number;
  /**
   * turnSeq lane (Redis 单调计数分车道)。
   * - handler.ts:1483 不传 → 默认 "main"
   * - anthropicHandler.ts:1409 传 requestKind → main/fork/sidequery 独立车道
   *   保证 CC fork/sidequery 类别不与主对话争 turnSeq。
   */
  lane?: string;
  /**
   * userQuery 覆写 (58e4c55b opencode fix)。
   * opencode 主请求的最后一条 user content 才是本 turn 用户输入, 且 tool-loop
   * 续接以 tool 消息结尾时不该被算作新 human input; caller 算好传入即可,
   * 不传时 stage 走 resolveLatestUserQuery 默认姿势。
   */
  userQueryOverride?: string | null;
  /**
   * 权威 turnSeq 覆写 — caller 已在入口通过 stageResolveTurnSeq (Redis
   * 单调化) 算出该 turn 的最终 turnSeq, 把它传进来跳过本 stage 内的
   * localTurnSeq 推导与 resolveMonotonicTurnSeq 调用。
   *
   * runner 入口算一次 stageResolveTurnSeq → 传给本 stage, 本 stage 直接
   * 复用, 不再调 Redis Lua
   * (避免 EVAL 两次导致 markField 二次翻, 虽然 Lua 本身幂等, 省一跳 I/O)。
   *
   * 未传时行为完全不变: localTurnSeqOverride > target.turnSeq > protocol
   * fallback 这套老路径一字不改, 现网老 caller 零改动。
   */
  preResolvedTurnSeq?: number;
}

export interface TurnContext {
  turnSeq: number;
  /** 去噪后的最新用户问题 —— 仅在该 turn 首次人类输入请求非空，工具循环延续时为 ""。 */
  userQuery: string;
}

/** Turn context of a Responses wire request (codex, workbuddy). */
export interface ResponsesTurnContext extends TurnContext {
  sessionKey: string;
  /** Trace tags of the request. */
  tags: string[];
}

/**
 * 会话级单调 turnSeq + 本请求的最新用户问题。
 *
 * resolveMonotonicTurnSeq 需依赖 target.turnSeq 或 stateless 计数。
 */
export async function stageResolveTurnContext(
  input: TurnContextInput,
): Promise<TurnContext> {
  // Fast path: caller 已经通过 stageResolveTurnSeq 预算了权威 turnSeq,
  // 跳过本地推导 + Redis Lua。
  let turnSeq: number;
  if (input.preResolvedTurnSeq !== undefined) {
    turnSeq = input.preResolvedTurnSeq;
  } else {
    let localTurnSeq: number;
    if (input.localTurnSeqOverride !== undefined) {
      localTurnSeq = input.localTurnSeqOverride;
    } else if (input.target.turnSeq > 0) {
      localTurnSeq = input.target.turnSeq;
    } else if (input.protocol === "responses") {
      // codex/wb 必须显式传 localTurnSeqOverride (走各自的 countHumanTurnsCodex/Workbuddy);
      // 未传就当 0, 后续 resolveMonotonicTurnSeq 也短路 (localTurnSeq<=0 直返)。
      localTurnSeq = 0;
    } else {
      localTurnSeq = countHumanTurns(input.messages, input.protocol);
    }

    turnSeq = await resolveMonotonicTurnSeq(
      input.config,
      input.sessionKey,
      localTurnSeq,
      input.lane,
    );
  }

  const userQuery = input.userQueryOverride ?? resolveLatestUserQuery(
    input.config,
    input.headers,
    input.path,
    input.body,
    input.messages,
  );

  return { turnSeq, userQuery };
}

/**
 * analyzerTrace 上报 — target.analyzerTrace 非 null 时调 reportAnalyzerTrace。
 * openai-chat + anthropic runner 内联块合并。
 */
export function stageReportAnalyzerTrace(input: {
  config: ProxyConfig;
  target: ForwardTarget;
  traceId: string;
  /** `wecomName || keyId`, the identity the turn trace was created under. */
  projectName: string;
  keyId: string;
  sessionKey: string;
  turnSeq: number;
  startTime: string;
}): void {
  if (!input.target.analyzerTrace) return;
  reportAnalyzerTrace(input.config, input.target.analyzerTrace, {
    traceId: input.traceId,
    // The same project as the turn trace, so the analyzer span joins it.
    projectName: input.projectName,
    keyId: `${input.keyId}:${input.sessionKey}`,
    sessionKey: input.sessionKey,
    turnSeq: input.turnSeq,
    startTime: input.startTime,
  });
}

/**
 * 把 lowercase 请求头装成 plain object — handler 里各处都要
 * "for (const [k,v] of c.req.raw.headers.entries()) hdrs[k.toLowerCase()] = v"。
 * 抽出来一份。
 */
export function collectLowerCaseHeaders(c: Context): Record<string, string> {
  const hdrs: Record<string, string> = {};
  for (const [k, v] of c.req.raw.headers.entries()) {
    hdrs[k.toLowerCase()] = v;
  }
  return hdrs;
}
