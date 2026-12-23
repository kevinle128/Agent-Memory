/** Team admin gate of the history routes: the rows hold user prompts and memory text. */
import type { Context } from 'hono';
import type { PanelDeps } from '../../panel-deps.js';
import type { MetaCallContext } from '../../kernel/types.js';
import { respondControlError } from '../envelope.js';
import { resolveTeamRole } from '../../authz/team-role.js';

type AdminCheck = { userId: string } | { error: Response };

/**
 * Team admin gate. One auth/verify call gives the user and the user type;
 * then the membership role, then the team owner.
 */
export async function requireTeamAdmin(
  deps: PanelDeps,
  c: Context,
  ctx: MetaCallContext,
  teamId: string,
): Promise<AdminCheck> {
  if (!ctx.userKey) return { error: respondControlError(c, 401, 'INVALID_USER_KEY') };
  const verify = await deps.metaKernel.invoke('auth/verify', { user_key: ctx.userKey }, ctx);
  const data = verify.data as { valid?: boolean; user?: { user_id?: string; user_type?: string } } | null;
  const userId = verify.code === 0 && data?.valid ? data.user?.user_id : undefined;
  if (!userId) return { error: respondControlError(c, 401, 'INVALID_USER_KEY') };
  if (data?.user?.user_type === 'system_admin') return { userId };

  const role = await resolveTeamRole(deps, ctx, userId, teamId, { ownerFallback: true });
  if (role === 'admin') return { userId };

  return { error: respondControlError(c, 403, 'NOT_TEAM_ADMIN') };
}
