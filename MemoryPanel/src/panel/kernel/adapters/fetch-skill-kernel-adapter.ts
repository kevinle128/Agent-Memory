import type { KernelHttpPort } from '../ports/kernel-http-port.js';
import type { SkillKernelPort } from '../ports/skill-kernel-port.js';
import { toKernelCredentials, type MetaCallContext } from '../types.js';

/**
 * 基于 fetch 的 skill 数据面适配器：POST /v3/skill/{action}。
 *
 * skill body 使用嵌套 pagination（不是顶层 limit/offset），故不做 meta 的
 * sanitizeBody 裁剪，原样透传。凭证与 meta 共用同一套（instance + api_key +
 * user_key），user_key 始终透传（skill 无 auth/verify 这类免鉴权动作）。
 */
/**
 * Team catalog and skill copy upload and download carry a whole package (a plugin can be several MB),
 * so they get more time than the metadata timeout that every other skill action uses.
 */
export const CATALOG_TRANSFER_TIMEOUT_MS = 60_000;
const CATALOG_TRANSFER_ACTIONS = new Set([
  'team-catalog/upsert',
  'team-catalog/get',
  'team-catalog/history/get',
  'team-catalog/request/submit',
  'team-catalog/request/submit-changes',
  'team-catalog/request/upload-part',
  'team-catalog/request/get',
  'team-catalog/request/approve',
  'skill-copy/send',
  'skill-copy/get',
  'sync/send',
  'sync/merge',
]);

export class FetchSkillKernelAdapter implements SkillKernelPort {
  constructor(
    private readonly http: KernelHttpPort,
    private readonly timeoutMs: number,
  ) {}

  invoke(action: string, body: Record<string, unknown>, ctx: MetaCallContext) {
    const timeoutMs = CATALOG_TRANSFER_ACTIONS.has(action)
      ? Math.max(this.timeoutMs, CATALOG_TRANSFER_TIMEOUT_MS)
      : this.timeoutMs;
    const cred = toKernelCredentials(ctx, { timeoutMs });
    return this.http.postEnvelope(`/v3/skill/${action}`, body, cred);
  }
}
