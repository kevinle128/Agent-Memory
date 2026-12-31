/** The decision controls of a skill suggestion: one that is decided in the Skill Hub offers no decision here. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import type { ProposalStatus, SkillProposal } from '../../web/src/lib/api/skill-api';
import { ProposalDecision } from '../../web/src/pages/ProcessingHistoryPage/components/ProposalDecision';

let strings: Record<string, string> = enUS;
vi.mock('../../web/node_modules/react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => strings[key] ?? key }) }));

function render(status: ProposalStatus, more: Partial<SkillProposal> = {}) {
  const proposal = { proposal_id: 'p1', status, ...more } as SkillProposal;
  const html = renderToStaticMarkup(
    createElement(ProposalDecision, { proposal, reason: '', busy: false, onReason: () => {}, onDecide: () => {} }),
  );
  const buttons = html
    .split('</button>')
    .slice(0, -1)
    .map((part) => part.slice(part.lastIndexOf('<button')).replace(/<[^>]*>/g, ''));
  return { html, buttons, reasonBox: html.includes('<textarea') };
}

const IN_HUB = { decide_in_skill_hub: true };

describe('a waiting suggestion that is decided in the Skill Hub', () => {
  it.each([
    ['en-US', enUS, 'Decide in the Skill Hub', 'Only the owner decides, on the machine that has the skill.'],
    ['zh-CN', zhCN, '请在 Skill Hub 中决定', '只有所有者可以决定，并且需在装有该技能的电脑上操作。'],
  ])('shows the text and no decision in %s', (_language, dictionary, text, note) => {
    strings = dictionary;

    const { html, buttons, reasonBox } = render('pending', IN_HUB);

    expect(html).toContain(text);
    expect(html).toContain(`<small>${note}</small>`);
    expect(buttons).toEqual([]);
    expect(reasonBox).toBe(false);
  });
});

// Nobody has to decide a stale suggestion, and a team admin is refused when they try.
describe('a stale suggestion that was decided in the Skill Hub', () => {
  it('offers no decision and no text', () => {
    strings = enUS;

    expect(render('stale', IN_HUB).html).toBe('');
  });
});

describe('every other suggestion', () => {
  const approve = enUS['skillScope.proposals.approve'];
  const reject = enUS['history.skills.rejectWithReason'];

  it.each<[string, ProposalStatus, Partial<SkillProposal>, string[]]>([
    ['a waiting one without the field', 'pending', {}, [approve, reject]],
    ['a stale one without the field', 'stale', {}, [reject]],
    ['an approved one with the field', 'approved', IN_HUB, []],
    ['a rejected one', 'rejected', {}, []],
  ])('keeps the decision of today for %s', (_case, status, more, expected) => {
    strings = enUS;

    const { html, buttons, reasonBox } = render(status, more);

    expect(buttons).toEqual(expected);
    expect(reasonBox).toBe(expected.length > 0);
    expect(html).not.toContain(enUS['history.skills.decideInHub']);
  });
});
