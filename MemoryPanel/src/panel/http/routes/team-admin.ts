/**
 * Who sent a request: the user of the signed-in key, and the team admin gate of
 * the history routes, whose rows hold user prompts and memory text.
 */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { PanelDeps } from '../../panel-deps.js';
import type { MetaCallContext } from '../../kernel/types.js';
import { controlEnvelope, respondControlError } from '../envelope.js';
import { resolveTeamRole } from '../../authz/team-role.js';

type AdminCheck = { userId: string } | { error: Response };

export interface SignedInUser {
  userId: string;
  userType?: string;
}

/**
 * The user of the signed-in key, from one auth/verify call. `unknown_key` when
 * Core does not accept the key, `no_answer` when the call gives no usable
 * answer. A failed connection throws.
 */
export async function verifyUserKey(
  deps: Pick<PanelDeps, 'metaKernel'>,
  ctx: MetaCallContext,
): Promise<SignedInUser | 'unknown_key' | 'no_answer'> {
  if (!ctx.userKey) return 'unknown_key';
  const verify = await deps.metaKernel.invoke('auth/verify', { user_key: ctx.userKey }, ctx);
  if (verify.code !== 0) return 'no_answer';
  const data = verify.data as { valid?: boolean; user?: { user_id?: string; user_type?: string } | null } | null;
  if (data?.valid === false) return 'unknown_key';
  const userId = data?.valid ? data.user?.user_id : undefined;
  return userId ? { userId, userType: data?.user?.user_type } : 'no_answer';
}

/**
 * `verifyUserKey` for a caller that answers 401 to a wrong key: `null` means Core does not accept the key.
 * The web app signs the person out on a 401, so no answer from Core is thrown as a 503 instead.
 */
export async function signedInUser(
  deps: Pick<PanelDeps, 'metaKernel'>,
  ctx: MetaCallContext,
): Promise<SignedInUser | null> {
  const user = await verifyUserKey(deps, ctx);
  if (user === 'no_answer') {
    const body = controlEnvelope(503, 'CORE_UNAVAILABLE', ctx.reqId ?? '');
    throw new HTTPException(503, { message: 'CORE_UNAVAILABLE', res: Response.json(body, { status: 503 }) });
  }
  return user === 'unknown_key' ? null : user;
}

/**
 * Team admin gate. The user and the user type of the key, then the membership
 * role, then the team owner.
 */
export async function requireTeamAdmin(
  deps: PanelDeps,
  c: Context,
  ctx: MetaCallContext,
  teamId: string,
): Promise<AdminCheck> {
  const user = await signedInUser(deps, ctx);
  if (!user) return { error: respondControlError(c, 401, 'INVALID_USER_KEY') };
  const { userId } = user;
  if (user.userType === 'system_admin') return { userId };

  const role = await resolveTeamRole(deps, ctx, userId, teamId, { ownerFallback: true });
  if (role === 'admin') return { userId };

  return { error: respondControlError(c, 403, 'NOT_TEAM_ADMIN') };
}
