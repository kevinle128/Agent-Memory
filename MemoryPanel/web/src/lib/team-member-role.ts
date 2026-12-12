/**
 * Pure rules of the role control on the Team → Members cards.
 *
 * No imports, so the Panel Vitest (node environment) can run it. These rules only decide what the
 * page shows; Core checks the caller again on every call.
 */

export type MemberRole = 'admin' | 'member' | 'reviewer';
export type SelectableMemberRole = 'admin' | 'member';

export const SELECTABLE_MEMBER_ROLES: readonly SelectableMemberRole[] = ['member', 'admin'];

/**
 * Whether the card of one member shows a role select instead of plain text.
 * The viewer must be a team admin or a System Admin. The team creator and the viewer keep plain
 * text, and so does a member whose role is not member or admin (reviewer).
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
  return input.targetRole === 'admin' || input.targetRole === 'member';
}
