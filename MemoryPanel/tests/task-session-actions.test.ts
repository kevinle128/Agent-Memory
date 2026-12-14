import { describe, expect, it } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../src/panel/api/meta-actions';

const TASK_SESSION_ACTIONS = [
  'task/upsert',
  'session/bind',
  'session/update',
  'webhook/register',
  'webhook/delete',
];

describe('task and session panel actions', () => {
  it.each(TASK_SESSION_ACTIONS)('allows %s through the meta proxy', (action) => {
    expect(ALLOWED_PANEL_ACTIONS.has(action as never)).toBe(true);
  });
});
