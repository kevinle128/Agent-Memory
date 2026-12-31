import { describe, expect, it } from 'vitest';
import { isAllowedSkillAction, SKILL_ACTIONS, SKILL_LIST_ACTIONS, SKILL_USER_KEY_ACTIONS } from '../../src/panel/api/skill-actions.js';

describe('skill action allowlist', () => {
  it.each([
    'versions/diff',
    'rollback',
    'proposals/list',
    'proposals/approve',
    'proposals/reject',
    'local-inventory/replace',
    'local-inventory/list',
    'team-skills/list',
    'skill-copy/request',
    'skill-copy/list',
    'skill-copy/send',
    'skill-copy/get',
    'skill-copy/close',
    'team-catalog/upsert',
    'team-catalog/delete',
    'team-catalog/list',
    'team-catalog/get',
    'team-catalog/history/list',
    'team-catalog/history/get',
    'team-catalog/request/submit',
    'team-catalog/request/submit-changes',
    'team-catalog/request/upload-part',
    'team-catalog/request/list',
    'team-catalog/request/get',
    'team-catalog/request/approve',
    'team-catalog/request/reject',
    'team-catalog/request/withdraw',
    'usage/record',
    'usage/list',
    'sync/send',
    'sync/list',
    'sync/stop',
    'sync/allow',
    'sync/merge',
    'improvements/list',
  ])('allows %s', (action) => {
    expect(isAllowedSkillAction(action)).toBe(true);
  });

  it('keeps the existing actions', () => {
    for (const action of ['create', 'get', 'list', 'versions', 'files/read', 'conversation/add']) {
      expect(SKILL_ACTIONS).toContain(action);
    }
    expect(SKILL_LIST_ACTIONS.has('local-inventory/list')).toBe(true);
    expect(SKILL_LIST_ACTIONS.has('team-catalog/list')).toBe(true);
    expect(SKILL_LIST_ACTIONS.has('team-catalog/get')).toBe(true);
    expect(SKILL_LIST_ACTIONS.has('usage/list')).toBe(true);
    expect(SKILL_LIST_ACTIONS.has('local-inventory/replace')).toBe(false);
    expect(SKILL_LIST_ACTIONS.has('team-catalog/upsert')).toBe(false);
    expect(SKILL_LIST_ACTIONS.has('usage/record')).toBe(false);
    expect(SKILL_LIST_ACTIONS.has('team-catalog/request/list')).toBe(true);
    expect(SKILL_LIST_ACTIONS.has('improvements/list')).toBe(true);
    expect(SKILL_USER_KEY_ACTIONS).toContain('improvements/list');
    expect(SKILL_LIST_ACTIONS.has('team-catalog/request/approve')).toBe(false);
    for (const action of SKILL_ACTIONS.filter((name) => name.startsWith('team-catalog/'))) {
      expect(SKILL_USER_KEY_ACTIONS).toContain(action);
    }
    for (const action of SKILL_USER_KEY_ACTIONS) {
      expect(SKILL_ACTIONS).toContain(action);
    }
  });

  it('takes the user key of every skill copy and sync action from the header', () => {
    for (const action of SKILL_ACTIONS.filter((name) => name.startsWith('skill-copy/') || name.startsWith('team-skills/') || name.startsWith('sync/'))) {
      expect(SKILL_USER_KEY_ACTIONS).toContain(action);
    }
  });

  it.each([
    'promote', 'settings', 'export', 'extract', 'delete', 'update', 'files/write', 'files/remove', 'patch', 'search', 'listing',
    '', 'team-catalog/request', 'team-catalog/request/delete', 'proposals', 'proposals/delete', 'rollback/force', 'promote/all', 'settings/set', 'VERSIONS',
  ])(
    'rejects %j',
    (action) => {
      expect(isAllowedSkillAction(action)).toBe(false);
    },
  );
});
