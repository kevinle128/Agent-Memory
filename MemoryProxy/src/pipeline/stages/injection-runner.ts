/**
 * stages/injection-runner.ts — 主对话资产注入 stage。
 *
 * 提取自 openai-chat + anthropic runner 的 pipeline.process 调用块 (~30 行 × 2)。
 * codex/wb 的注入走独立的 synthetic body 合成路径, 不在此 stage 覆盖。
 *
 * 语义: try/catch 内部 silently 降级 (blueprint §5.2 red-line 2), 出错也不阻塞
 * 主 pipeline, fallback 原 body。
 */

import type { ProxyConfig } from "../../types.js";
import type { AssetCapabilityFlags } from "../../injection/types.js";

export interface InjectionRunnerInput {
  /** injection 被跳过的所有 gate 汇总 (injectedSkipped, requestKind, etc.) */
  skip: boolean;
  config: ProxyConfig;
  body: Record<string, unknown>;
  protocol: "openai" | "anthropic";
  messages: unknown[];
  traceId: string;
  keyId: string;
  modelId: string;
  isStream: boolean;
  agentSource: string;
  userId: string;
  spaceId: string;
  sessionKey: string;
  requestPath: string;
  sessionInfo: Record<string, unknown> | null | undefined;
  assetCapabilities?: AssetCapabilityFlags;
  callerUserKey?: string;
  /**
   * Project of the session as the client hook reported it (hash only). Lets the
   * profile injector add project memory and key its cache by project.
   */
  projectHash?: string;
  /** Readable name of the same project; used only as a label in the prompt. */
  projectName?: string;
  /** anthropic 独有: fork 请求 readOnly=true 不触发 self-heal */
  readOnly?: boolean;
}

export interface InjectionRunnerResult {
  /** 若注入成功替换; 未注入或失败 → 原 body */
  body: Record<string, unknown>;
  /** body.messages after (may equal input messages) */
  messages: unknown[];
}

/**
 * 执行 injection pipeline; 失败 silently fallback。
 */
export async function stageInjectionRunner(
  input: InjectionRunnerInput,
): Promise<InjectionRunnerResult> {
  const { skip, config, body, protocol, messages } = input;
  if (skip || !config.injection?.enabled || (config.injection?.injectors?.length ?? 0) === 0) {
    return { body, messages };
  }

  try {
    const { getInjectionPipeline } = await import("../../injection/index.js");
    const pipeline = getInjectionPipeline(config);
    const injectedBody = await pipeline.process(body, {
      protocol,
      traceId: input.traceId,
      keyId: input.keyId,
      modelId: input.modelId,
      stream: input.isStream,
      agentSource: input.agentSource,
      userId: input.userId || "anonymous",
      spaceId: input.spaceId,
      sessionKey: input.sessionKey,
      requestPath: input.requestPath,
      custom: input.sessionInfo
        ? {
            session: input.sessionInfo,
            assetCapabilities: input.assetCapabilities,
            userKey: input.callerUserKey || undefined,
            projectHash: input.projectHash || undefined,
            projectName: input.projectName || undefined,
          }
        : undefined,
      readOnly: input.readOnly,
    });
    const newMessages = Array.isArray(injectedBody.messages)
      ? injectedBody.messages as unknown[]
      : messages;
    return { body: injectedBody, messages: newMessages };
  } catch (err: unknown) {
    console.error(`[injection] ${protocol} pipeline error:`, err instanceof Error ? err.message : String(err));
    return { body, messages };
  }
}
