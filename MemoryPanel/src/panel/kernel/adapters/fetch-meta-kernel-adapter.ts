import { META_LIST_ACTIONS } from '../../api/meta-actions.js';
import type { KernelHttpPort } from '../ports/kernel-http-port.js';
import type { MetaKernelPort } from '../ports/meta-kernel-port.js';
import { toKernelCredentials, type MetaCallContext } from '../types.js';

// 只有 auth/verify 走"无 user-key"路径：它的 user_key 放 body，不放 Header。
// user/create(-with-key) 已改回要求 system_admin，建号时传实例 admin user_key。
const OMIT_USER_KEY_ACTIONS = new Set(['auth/verify']);
// Actions whose request or response body carries a user key, an upstream API key, a webhook signing secret,
// a Langfuse secret key or a one-time sign-in code. The transport must not log their bodies, not even a masked prefix.
const SECRET_BODY_ACTIONS = new Set([
  'auth/verify',
  'user/create',
  'user/create-with-key',
  'user-key/create',
  'user-key/reveal',
  'instance-upstream/groups/create',
  'instance-upstream/groups/update',
  'instance-upstream/embedding/create',
  'instance-upstream/embedding/update',
  'instance-upstream/decision/create',
  'instance-upstream/decision/update',
  'webhook/register',
  'team-langfuse/test',
  'team-langfuse/save',
  'subscription-pool/account/oauth-start',
  'subscription-pool/account/oauth-complete',
]);

// Core can make two test calls of up to 45 s each before it stores, so a shorter wait reports a stored setting as failed.
const TEST_CALL_ACTIONS = new Set(['skill-judge/update', 'skill-split/update', 'skill-group/update', 'skill-pair/update', 'skill-author/update']);
const TEST_CALL_TIMEOUT_MS = 100_000;

function sanitizeBody(action: string, body: Record<string, unknown>): Record<string, unknown> {
  if (META_LIST_ACTIONS.has(action)) return body;
  if (body.limit === undefined && body.offset === undefined) return body;
  const { limit: _l, offset: _o, ...rest } = body;
  return rest;
}

export class FetchMetaKernelAdapter implements MetaKernelPort {
  constructor(
    private readonly http: KernelHttpPort,
    private readonly timeoutMs: number,
  ) {}

  invoke(action: string, body: Record<string, unknown>, ctx: MetaCallContext) {
    const payload = sanitizeBody(action, body);
    const omitUserKey = OMIT_USER_KEY_ACTIONS.has(action);
    const timeoutMs = TEST_CALL_ACTIONS.has(action) ? Math.max(this.timeoutMs, TEST_CALL_TIMEOUT_MS) : this.timeoutMs;
    const cred = toKernelCredentials(ctx, { timeoutMs }, { omitUserKey });
    return this.http.postEnvelope(
      `/v3/meta/${action}`,
      payload,
      cred,
      SECRET_BODY_ACTIONS.has(action) ? { logBodies: false } : undefined,
    );
  }
}

