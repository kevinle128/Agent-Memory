import type { Hono } from 'hono';
import { isAllowedSkillAction, SKILL_USER_KEY_ACTIONS } from '../../../api/skill-actions.js';
import type { PanelDeps } from '../../../panel-deps.js';
import { validatePanelMetaHeaders } from '../../middleware/validate-panel-headers.js';
import { respondControlError, respondEnvelope } from '../../envelope.js';
import { verifyUserKey } from '../team-admin.js';
import { checkSkillAccess, type SkillAccess } from './access.js';
import type { MetaCallContext } from '../../../kernel/types.js';

/**
 * 从请求路径中解析 skill action。
 * skill action 可能带二级路径（files/write、files/remove、files/read），
 * 故取 `/skill/` 之后的全部片段。
 */
function readAction(path: string): string {
  const marker = '/skill/';
  const idx = path.indexOf(marker);
  if (idx < 0) return '';
  return path.slice(idx + marker.length);
}

/**
 * Read the JSON body, but stop and return null once more than `maxBytes` have arrived, so a large
 * upload is never buffered whole. An empty or invalid body is `{}`, as before.
 */
async function readJsonBody(req: Request, maxBytes: number): Promise<Record<string, unknown> | null> {
  const declared = Number.parseInt(req.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const chunks: Uint8Array[] = [];
  let received = 0;
  if (req.body) {
    const reader = req.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > maxBytes) {
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * 注册 skill 数据面透明代理：POST /api/v1/skill/{action} → 内核 POST /v3/skill/{action}。
 *
 * 复用 validatePanelMetaHeaders：对 /skill/* 路径 readAction 返回 ''（非 auth/verify），
 * 因此强制要求 X-Tdai-User-Key，与 skill 需要 owner 身份的语义一致。
 *
 * Every action needs a key that Core accepts: 401 otherwise, and 502 when Core
 * gives no answer. The proposal actions act as the user of that key. What that
 * user may do with a skill is decided in `access.ts`.
 */
export function registerSkillProxyRoutes(api: Hono, deps: PanelDeps): void {
  api.post('/skill/*', validatePanelMetaHeaders(deps), async (c) => {
    const action = readAction(c.req.path);
    if (!action || !isAllowedSkillAction(action)) {
      return respondControlError(c, 404, 'UNKNOWN_SKILL_ACTION');
    }

    const panelMeta = c.get('panelMeta');
    const ctx: MetaCallContext = {
      instanceId: panelMeta.instanceId,
      gatewayEndpoint: panelMeta.gatewayEndpoint,
      gatewayApiKey: panelMeta.gatewayApiKey,
      userKey: panelMeta.userKey,
      reqId: c.get('reqId'),
    };

    // Only a key that Core accepts gets further. The body of any other request is not read.
    const user = await verifyUserKey(deps, ctx).catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      deps.logger.warn('skill proxy: key check failed', { reqId: ctx.reqId, err: detail });
      return 'no_answer' as const;
    });
    if (typeof user === 'string') {
      c.header('Connection', 'close');
      return user === 'unknown_key'
        ? respondControlError(c, 401, 'INVALID_USER_KEY')
        : respondControlError(c, 502, 'AUTH_VERIFY_FAILED');
    }

    const parsedBody = await readJsonBody(c.req.raw, deps.config.skillMaxBodyBytes);
    if (parsedBody === null) {
      c.header('Connection', 'close');
      return respondControlError(c, 413, `BODY_TOO_LARGE (max ${deps.config.skillMaxBodyBytes} bytes)`);
    }
    let body = parsedBody;

    // The authenticated header is the only user key Core may see. A JSON
    // user_key cannot name a different user, and the web client may omit it.
    if ((SKILL_USER_KEY_ACTIONS as readonly string[]).includes(action)) {
      body = { ...body, user_key: panelMeta.userKey };
    }
    // The proposal actions act as the user of the signed-in key.
    if (action.startsWith('proposals/')) body = { ...body, user_id: user.userId };

    let access: SkillAccess;
    try {
      access = await checkSkillAccess(deps, ctx, user, action, body);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      deps.logger.warn('skill proxy: permission check failed', { reqId: ctx.reqId, action, err: detail });
      return respondControlError(c, 502, 'PERMISSION_CHECK_FAILED');
    }
    if ('refused' in access) {
      return access.refused === 'skill'
        ? respondControlError(c, 404, 'SKILL_NOT_FOUND')
        : respondControlError(c, 403, 'permission_denied');
    }
    if ('answer' in access) return respondEnvelope(c, access.answer);

    const envelope = await deps.skillKernel.invoke(action, access.send, ctx);
    return respondEnvelope(c, envelope);
  });
}
