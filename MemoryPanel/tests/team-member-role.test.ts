import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../src/panel/api/meta-actions';
import { canChangeMemberRole, SELECTABLE_MEMBER_ROLES } from '../web/src/lib/team-member-role';

const metaPost = vi.fn(async (_action: string, _body: Record<string, unknown>) => ({}));
vi.mock('../web/src/lib/api/base', () => ({
  metaPost: (action: string, body: Record<string, unknown>) => metaPost(action, body),
  metaListAll: vi.fn(),
  getCurrentUser: vi.fn(),
}));

const { membersApi } = await import('../web/src/lib/api/teams');

const base = {
  viewerCanManage: true,
  targetUserId: 'usr-3',
  viewerUserId: 'usr-2',
  creatorUserId: 'usr-1',
  targetRole: 'member' as const,
};

describe('role control of a member card', () => {
  it('shows the select to a team admin or System Admin for another member or admin', () => {
    expect(canChangeMemberRole(base)).toBe(true);
    expect(canChangeMemberRole({ ...base, targetRole: 'admin' })).toBe(true);
  });

  it('shows plain text to a plain member', () => {
    expect(canChangeMemberRole({ ...base, viewerCanManage: false })).toBe(false);
  });

  it('keeps the team creator locked, also for a System Admin who is not a member', () => {
    expect(canChangeMemberRole({ ...base, targetUserId: 'usr-1', targetRole: 'admin' })).toBe(false);
  });

  it('keeps the own role of the viewer locked', () => {
    expect(canChangeMemberRole({ ...base, targetUserId: 'usr-2', targetRole: 'admin' })).toBe(false);
  });

  it('shows a reviewer as text, because the select offers only member and admin', () => {
    expect(canChangeMemberRole({ ...base, targetRole: 'reviewer' })).toBe(false);
    expect([...SELECTABLE_MEMBER_ROLES]).toEqual(['member', 'admin']);
  });

  it('still lets the viewer change members when the team has no known creator', () => {
    expect(canChangeMemberRole({ ...base, creatorUserId: null })).toBe(true);
  });
});

describe('role change call', () => {
  beforeEach(() => metaPost.mockClear());

  it('allows team-member/update-role through the meta proxy', () => {
    expect(ALLOWED_PANEL_ACTIONS.has('team-member/update-role' as never)).toBe(true);
  });

  it('sends the team, the user and the new role', async () => {
    await membersApi.updateRole('team-a', 'usr-3', 'admin');
    expect(metaPost).toHaveBeenCalledWith('team-member/update-role', {
      team_id: 'team-a',
      user_id: 'usr-3',
      role: 'admin',
    });
  });
});
