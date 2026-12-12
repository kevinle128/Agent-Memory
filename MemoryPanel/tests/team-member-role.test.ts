import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../src/panel/api/meta-actions';
import { canChangeMemberRole, isServiceRole, roleChangeKind, SELECTABLE_MEMBER_ROLES } from '../web/src/lib/team-member-role';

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

  it('shows the select for a service member, so the role can be changed back', () => {
    expect(canChangeMemberRole({ ...base, targetRole: 'service' })).toBe(true);
    expect(canChangeMemberRole({ ...base, targetRole: 'service', viewerCanManage: false })).toBe(false);
  });

  it('shows a reviewer as text, because the select offers only member, admin and service', () => {
    expect(canChangeMemberRole({ ...base, targetRole: 'reviewer' })).toBe(false);
    expect([...SELECTABLE_MEMBER_ROLES]).toEqual(['member', 'admin', 'service']);
  });

  it('still lets the viewer change members when the team has no known creator', () => {
    expect(canChangeMemberRole({ ...base, creatorUserId: null })).toBe(true);
  });
});

describe('role helpers', () => {
  it('knows the service role', () => {
    expect(isServiceRole('service')).toBe(true);
    expect(isServiceRole('member')).toBe(false);
    expect(isServiceRole(null)).toBe(false);
  });

  it('picks the confirm text of a role change', () => {
    expect(roleChangeKind('member', 'admin')).toBe('promote');
    expect(roleChangeKind('service', 'admin')).toBe('promote');
    expect(roleChangeKind('admin', 'member')).toBe('demote');
    expect(roleChangeKind('member', 'service')).toBe('makeService');
    expect(roleChangeKind('admin', 'service')).toBe('makeService');
    expect(roleChangeKind('service', 'member')).toBe('fromService');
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

  it('sends the service role on change and on add', async () => {
    await membersApi.updateRole('team-a', 'usr-3', 'service');
    expect(metaPost).toHaveBeenCalledWith('team-member/update-role', { team_id: 'team-a', user_id: 'usr-3', role: 'service' });
    await membersApi.add('team-a', { user_id: 'usr-4', role: 'service' });
    expect(metaPost).toHaveBeenCalledWith('team-member/add', { team_id: 'team-a', user_id: 'usr-4', role: 'service' });
  });
});
