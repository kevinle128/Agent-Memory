import { describe, expect, it } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../src/panel/api/meta-actions';

describe('decision provider panel actions', () => {
  it.each([
    'instance-upstream/decision/get',
    'instance-upstream/decision/create',
    'instance-upstream/decision/update',
    'instance-upstream/decision/toggle',
    'instance-upstream/decision/delete',
  ])('allows %s through the meta proxy', (action) => {
    expect(ALLOWED_PANEL_ACTIONS.has(action as never)).toBe(true);
  });

  it('keeps the internal upstream list closed', () => {
    expect(ALLOWED_PANEL_ACTIONS.has('instance-upstream/list' as never)).toBe(false);
  });
});
