import { describe, expect, it } from 'vitest';
import { canChangeSkill } from '../../web/src/pages/SkillsPage/lib/skill-scope';

const members = [
  { user_id: 'ann', role: 'admin' },
  { user_id: 'mia', role: 'member' },
];

describe('edit and delete of a skill on the page', () => {
  it.each([
    ['a team admin, for the skill of another user', 'ann', false, true],
    ['a member, for an own skill', 'mia', true, true],
    ['a member, for the skill of another user', 'mia', false, false],
    ['a user outside the team, also for an own skill', 'bea', true, false],
  ])('are offered as the server allows them: %s', (_who, userId, mine, offered) => {
    expect(canChangeSkill(members, userId, mine)).toBe(offered);
  });
});
