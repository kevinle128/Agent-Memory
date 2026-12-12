/**
 * Pure rules of the role control on the Team → Members cards.
 *
 * No imports, so the Panel Vitest (node environment) can run it. These rules only decide what the
 * page shows; Core checks the caller again on every call.
 */

export type MemberRole = 'admin' | 'member' | 'reviewer' | 'service';
export type SelectableMemberRole = 'admin' | 'member' | 'service';

export const SELECTABLE_MEMBER_ROLES: readonly SelectableMemberRole[] = ['member', 'admin', 'service'];

/** Whether the role is the background-job role: API key only, never refreshes, no account adding. */
export function isServiceRole(role: string | null | undefined): boolean {
  return role === 'service';
}

/**
 * Whether the card of one member shows a role select instead of plain text.
 * The viewer must be a team admin or a System Admin. The team creator and the viewer keep plain
 * text, and so does a member whose role is not member, admin or service (reviewer).
 */
export function canChangeMemberRole(input: {
  viewerCanManage: boolean;
  targetUserId: string;
  viewerUserId: string;
  creatorUserId: string | null | undefined;
  targetRole: MemberRole;
}): boolean {
  if (!input.viewerCanManage) return false;
  if (input.targetUserId === input.viewerUserId) return false;
  if (input.creatorUserId && input.targetUserId === input.creatorUserId) return false;
  return input.targetRole === 'admin' || input.targetRole === 'member' || input.targetRole === 'service';
}

export type RoleChangeKind = 'promote' | 'demote' | 'makeService' | 'fromService';

/**
 * Which confirm text a role change needs. Changing to service and changing a service member back to
 * member each have their own text; any other change to admin is a promotion, and the rest a demotion.
 */
export function roleChangeKind(from: MemberRole, to: SelectableMemberRole): RoleChangeKind {
  if (to === 'service') return 'makeService';
  if (from === 'service' && to === 'member') return 'fromService';
  return to === 'admin' ? 'promote' : 'demote';
}

