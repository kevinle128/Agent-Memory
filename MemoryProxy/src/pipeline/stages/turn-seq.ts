/**
 * stages/turn-seq.ts — 会话级权威 turnSeq 的唯一来源。
 *
 * 背景:
 *   一个 turn = 一次用户输入。runner 入口把权威 turnSeq 一次算清楚(含 Redis
 *   Lua), 之后的 stage 复用它。开 Redis + 客户端历史截断场景下, stateless
 *   `countHumanTurns` 会回退, 与单调值分家。
 *
 * 行为:
 *   = `resolveMonotonicTurnSeq(countHumanTurns(messages, protocol))`
 *   Redis 未开/未命中/Lua 失败/localTurnSeq ≤ 0 时, 原样返回 localTurnSeq
 *   (与现网 fallback 一致, 不新增失败路径)。
 *
 *   lane 参数透传给 Redis Lua, 用途与 `resolveMonotonicTurnSeq` 一致:
 *   把共用 sessionKey、历史长度悬殊的请求流分开计数 (CC main/fork/sidequery
 *   各自独立车道)。openai-chat 默认走 "main"。
 *
 * 为什么单起一个 stage 文件:
 *   `stageResolveTurnContext` 内部有同款逻辑, 但它需要已解析的 `target`。
 *   runner 入口还没有 target, **turnSeq 本身**可以提前算。
 */

import type { ProxyConfig } from "../../types.js";
import { countHumanTurns, resolveMonotonicTurnSeq } from "../../turnSeq.js";

export interface ResolveTurnSeqInput {
  config: ProxyConfig;
  sessionKey: string;
  /** 用于 countHumanTurns 的消息数组 (anthropic 和 openai 两种 schema)。 */
  messages: unknown[];
  /** countHumanTurns 的协议分支 — anthropic/openai, 不含 responses。
   *  codex/workbuddy 走 countHumanTurnsResponses, 在 runner 里自己算, 本
   *  stage 不覆盖它们那条路径。 */
  protocol: "openai" | "anthropic";
  /** Redis Lua 的分车道标签, 默认 "main"。CC 独有 fork/sidequery 分流时
   *  传 `requestKind`, 其余 runner 保持默认即可。 */
  lane?: string;
  /** 覆写 localTurnSeq (走 responses API 时 caller 用自己的
   *  countHumanTurnsResponses 算; 其他情况留空走内部 countHumanTurns)。 */
  localTurnSeqOverride?: number;
}

/**
 * 返回该 turn 的权威 turnSeq。
 *
 * 调用保证:
 *   - 同一 (sessionKey, lane) 下同一 turn 的多次调用返回相同值 (Redis Lua
 *     markField 复用, 本地也只数一次 countHumanTurns)
 *   - Redis 不可用时 fallback 到纯 countHumanTurns, 不抛错不阻塞请求
 */
export async function stageResolveTurnSeq(
  input: ResolveTurnSeqInput,
): Promise<number> {
  const localTurnSeq = input.localTurnSeqOverride !== undefined
    ? input.localTurnSeqOverride
    : countHumanTurns(input.messages, input.protocol);

  return resolveMonotonicTurnSeq(
    input.config,
    input.sessionKey,
    localTurnSeq,
    input.lane ?? "main",
  );
}
