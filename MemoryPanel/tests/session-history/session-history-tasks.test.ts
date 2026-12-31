/** The tasks of a session on the skill tab: the result of each task, why it stopped, and what the page says without one. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Echo the key and its parameters so the markup shows which text each part uses.
const echo = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key;

vi.mock('../../web/node_modules/react-i18next', () => ({ useTranslation: () => ({ t: echo }) }));

import { SessionTabs, type TabId } from '../../web/src/pages/SessionHistoryPage/components/SessionView';
import { SessionList } from '../../web/src/pages/SessionHistoryPage/components/SessionList';
import type { RowContext } from '../../web/src/pages/SessionHistoryPage/components/ResultRow';
import { skillNotes, taskResults } from '../../web/src/pages/SessionHistoryPage/lib/task-results';
import { enUS } from '../../web/src/i18n/en-US';
import { formatSaigon } from '../../web/src/lib/skill-scope';
import { zhCN } from '../../web/src/i18n/zh-CN';
import type { SessionState } from '../../web/src/pages/SessionHistoryPage/lib/stores';
import type { SessionDetail, SessionMemory, SkillStep, SkillSuggestions, SkillTask } from '../../web/src/lib/api/session-history';

const AT = '2026-12-22T03:00:00.000Z';
const step = (n: number, status: SkillStep['status'] = 'passed', reason = '', more: Partial<SkillStep> = {}): SkillStep => ({
  step: n,
  status,
  reason,
  at: AT,
  ...more,
});
const upTo = (last: SkillStep): SkillStep[] => [...Array.from({ length: last.step - 1 }, (_, i) => step(i + 1)), last];
const group = (more: Partial<NonNullable<SkillTask['group']>> = {}): NonNullable<SkillTask['group']> => ({
  sessions: 3,
  title: 'Fix builds',
  reason: 'Same work.',
  skill: null,
  skill_state: null,
  skill_reason: null,
  skill_by_name: false,
  ...more,
});
const task = (last: SkillStep, more: Partial<SkillTask> = {}): SkillTask => ({
  task_id: 'skill-task-1',
  label: 'Fix the build',
  work_kind: 'Fix a build',
  model_calls: 12,
  summary: 'Fix a failing build.',
  items: [[1, 24]],
  steps: upTo(last),
  group: null,
  ...more,
});
const skills = (more: Partial<SkillSuggestions> = {}): SkillSuggestions => ({
  started_at: '2026-12-01T00:00:00.000Z',
  tools: ['claude'],
  run: { status: 'done', reason: '', covered: true },
  tasks: [],
  ...more,
});

const result = (t: SkillTask) => taskResults(skills({ tasks: [t] }), echo)[0];

describe('the result of a task', () => {
  it.each([
    ['a small task', task(step(2, 'stopped', 'too_few_model_calls'), { model_calls: 9 }), 'sessionHistory.task.tag.small', ''],
    [
      'a summary that names something private',
      task(step(3, 'stopped', 'internal_name')),
      'sessionHistory.task.tag.stoppedAt|step=sessionHistory.step.skill.summary',
      '',
    ],
    [
      'a work kind that names something private',
      task(step(4, 'stopped', 'internal_name')),
      'sessionHistory.task.tag.stoppedAt|step=sessionHistory.step.skill.similar',
      '',
    ],
    ['no similar task', task(step(4, 'stopped', 'no_similar_task')), 'sessionHistory.task.tag.notRepeated', ''],
    ['no pair accepted', task(step(5, 'stopped', 'no_same_task')), 'sessionHistory.task.tag.notRepeated', ''],
    ['no group', task(step(6, 'stopped', 'no_group')), 'sessionHistory.task.tag.notRepeated', ''],
    ['two sessions', task(step(6, 'stopped', 'fewer_than_3_sessions')), 'sessionHistory.task.tag.fewSessions', ''],
    ['a group that is too general', task(step(7, 'stopped', 'too_general')), 'sessionHistory.task.tag.tooGeneral', ''],
    ['a task unlike its group', task(step(7, 'stopped', 'not_same_kind')), 'sessionHistory.task.tag.notRepeated', ''],
    [
      'a skill of the team',
      task(step(7), { group: group({ skill: 'fix-build', skill_state: 'checked' }) }),
      'sessionHistory.task.tag.exists|skill=fix-build',
      'ok',
    ],
    [
      'a skill that was not checked',
      task(step(7), { group: group({ skill: 'react-18', skill_state: 'not_checked', skill_reason: 'internal_name' }) }),
      'sessionHistory.task.tag.notChecked|skill=react-18',
      'ok',
    ],
    ['no skill yet', task(step(7), { group: group() }), 'sessionHistory.task.tag.recommend', 'ok'],
    ['a finished task', task(step(7), { group: group(), status: 'done' }), 'sessionHistory.task.tag.recommend', 'ok'],
    ['an ongoing task', task(step(1), { status: 'ongoing' }), 'sessionHistory.task.tag.inProgress', 'wait'],
    ['an ongoing task with all steps passed', task(step(7), { group: group(), status: 'ongoing' }), 'sessionHistory.task.tag.inProgress', 'wait'],
    ['an abandoned task', task(step(1), { status: 'abandoned' }), 'sessionHistory.task.tag.abandoned', ''],
    ['an abandoned task with a failed step', task(step(1, 'failed', 'model_timeout'), { status: 'abandoned' }), 'sessionHistory.tag.failed', 'bad'],
    ['a task from a Core that sends no state', task(step(7), { group: group() }), 'sessionHistory.task.tag.recommend', 'ok'],
    ['a run between two steps', task(step(3)), 'sessionHistory.task.tag.inProgress', 'wait'],
    ['a waiting step', task(step(4, 'waiting', 'provider_quota')), 'sessionHistory.task.tag.inProgress', 'wait'],
    ['a failed step', task(step(4, 'failed', 'embedding_failed')), 'sessionHistory.tag.failed', 'bad'],
  ])('%s', (_name, value, tag, tone) => {
    expect(result(value)).toMatchObject({ tag, tone, rating: { type: 'skill', id: 'skill-task-1' } });
  });

  it('never says that there is no skill when one was found and not checked', () => {
    const found = result(task(step(7), { group: group({ skill: 'react-18', skill_state: 'not_checked' }) }));
    expect(found.steps[6].text).toContain('sessionHistory.task.skillNotChecked|skill=react-18');
    expect(found.steps[6].text).not.toContain('sessionHistory.task.noSkill');
  });

  it('shows each step with what it found', () => {
    const found = result(
      task(step(7, 'passed', '', { guide: 0.9, fit: 0.8, skill: 0.7 }), {
        group: group({ skill: 'fix-build', skill_state: 'checked', skill_by_name: true }),
        steps: [
          step(1, 'passed', 'check_errors:work_kind_words'),
          step(2),
          step(3),
          step(4, 'passed', '', { scores: [0.66, 0.61] }),
          step(5, 'passed', '', { probabilities: [0.9, 0.12] }),
          step(6),
          step(7, 'passed', '', { guide: 0.9, fit: 0.8, skill: 0.7 }),
        ],
      }),
    );
    expect(found.place).toBe('sessionHistory.task.place|ranges=sessionHistory.task.range|from=1;to=24');
    expect(found.steps.map((s) => s.state)).toEqual(Array(7).fill('passed'));
    const texts = found.steps.map((s) => s.text);
    expect(texts[0]).toContain('codes=work_kind_words');
    expect(texts[1]).toBe('sessionHistory.task.large|count=12;min=10');
    expect(texts[2]).toBe('Fix a failing build.');
    expect(texts[3]).toBe('sessionHistory.task.similar|count=2;scores=0.66, 0.61');
    // The "no" answers are shown with their probability too.
    expect(texts[4]).toBe('sessionHistory.task.judge|yes=1;asked=2;values=0.90, 0.12');
    expect(texts[5]).toBe('sessionHistory.task.namedGroup|title=Fix builds;count=3');
    expect(texts[6]).toContain('sessionHistory.task.byName');
    expect(texts[6]).toContain('sessionHistory.task.score.skill|value=0.70');
  });

  it.each([
    ['provider_quota', 'jev', 'sessionHistory.task.quota|provider=sessionHistory.provider.jev'],
    ['provider_missing', 'embedding', 'sessionHistory.task.missing|provider=sessionHistory.provider.embedding'],
    ['provider_quota', 'openai', 'sessionHistory.task.quota|provider=sessionHistory.provider.model|name=openai'],
  ])('names the provider of a step that waits: %s of %s', (reason, provider, text) => {
    const found = result(task(step(4, 'waiting', reason, { provider })));
    expect(found.steps[3]).toMatchObject({ state: 'waiting', text });
  });
});

describe('what the skill tab says above the tasks', () => {
  const notes = (more: Partial<SkillSuggestions>, firstTs = AT) => skillNotes(skills(more), firstTs, echo);

  it.each([
    ['a session from before the start', { run: null, tools: [] }, '2026-11-30T00:00:00.000Z', 'sessionHistory.task.none.before|date='],
    ['a session the run skipped as old', { run: { status: 'skipped', reason: 'before_start', covered: false } }, AT, 'sessionHistory.task.none.before|'],
    ['a session the recorder did not capture', { run: null, tools: [] }, AT, 'sessionHistory.task.none.notCaptured'],
    ['a session that no run has taken', { run: null }, AT, 'sessionHistory.task.none.notProcessed'],
    ['a split that found nothing', {}, AT, 'sessionHistory.task.none.done'],
    [
      'a run that failed',
      { run: { status: 'failed', reason: 'model_call_failed', covered: false } },
      AT,
      'sessionHistory.task.failed|code=model_call_failed',
    ],
    [
      'a run that waits for a quota',
      { run: { status: 'waiting', reason: 'provider_quota', provider: 'openai', covered: false } },
      AT,
      'sessionHistory.task.quota|provider=sessionHistory.provider.model|name=openai',
    ],
  ])('why there is none: %s', (_name, more, firstTs, note) => {
    const found = notes(more as Partial<SkillSuggestions>, firstTs);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(note);
  });

  it('gives the time of the tasks when a newer split failed or waits', () => {
    const tasks = [task(step(7), { group: group() })];
    const failed = notes({ tasks, run: { status: 'failed', reason: 'model_timeout', covered: false } });
    expect(failed[0]).toMatch(/^sessionHistory\.task\.earlier\.failed\|code=model_timeout;time=\d/);
    const waits = notes({ tasks, run: { status: 'waiting', reason: 'provider_quota', provider: 'jev', covered: false } });
    expect(waits[0]).toContain('sessionHistory.task.earlier.waiting|time=');
    expect(waits[0]).toContain('sessionHistory.task.quota|provider=sessionHistory.provider.jev');
    // Tasks from all the turns of the session need no such line.
    expect(notes({ tasks })).toEqual(['sessionHistory.task.helperNote']);
  });

  it('gives the newest split time of all the tasks', () => {
    const at = (iso: string) => task(step(1, 'passed', '', { at: iso }));
    const tasks = [at('2026-12-20T03:00:00.000Z'), at('2026-12-23T03:00:00.000Z'), at('2026-12-21T03:00:00.000Z')];
    for (const status of ['waiting', 'failed'] as const) {
      const [note] = notes({ tasks, run: { status, reason: '', covered: false } });
      expect(note).toContain(`time=${formatSaigon(Date.parse('2026-12-23T03:00:00.000Z'))}`);
    }
  });

  const OLD = '2026-11-30T00:00:00.000Z';
  it.each([
    ['a run that waits', { status: 'waiting', reason: '', covered: false }, 'sessionHistory.task.waiting'],
    ['a run that runs', { status: 'running', reason: '', covered: false }, 'sessionHistory.task.waiting'],
    ['a run before the start', { status: 'skipped', reason: 'before_start', covered: false }, 'sessionHistory.task.none.before|'],
  ] as const)('an older session with no task: %s', (_name, run, note) => {
    expect(notes({ run }, OLD)[0]).toContain(note);
  });

  const off = { status: 'skipped', reason: 'team_off', covered: false } as const;
  const unread = { status: 'waiting', reason: 'team_switch_unread', covered: false } as const;
  const earlier = [task(step(7), { group: group() })];

  it.each([
    ['no task, the team was off', { run: off }, ['sessionHistory.task.none.teamOff']],
    ['no task, the team switch is unread', { run: unread }, ['sessionHistory.task.teamUnread']],
    [
      'earlier tasks, the newer part began with the team off',
      { run: off, tasks: earlier },
      [/^sessionHistory\.task\.earlier\.waiting\|time=[^ ]+.* sessionHistory\.task\.earlier\.teamOff$/],
    ],
    [
      'earlier tasks, the team switch is unread',
      { run: unread, tasks: earlier },
      [/^sessionHistory\.task\.earlier\.waiting\|time=.* sessionHistory\.task\.teamUnread$/],
    ],
  ])('says in words why: %s', (_name, more, first) => {
    const [note] = notes(more);
    if (typeof first[0] === 'string') expect(note).toBe(first[0]);
    else expect(note).toMatch(first[0]);
    expect(note).not.toContain('team_');
  });

  it('keeps the code of a reason that it does not know', () => {
    expect(notes({ run: { ...off, reason: 'new_reason' } })).toEqual(['sessionHistory.task.none.skipped|code=new_reason']);
    expect(notes({ run: { ...unread, reason: 'new_reason' } })).toEqual(['sessionHistory.task.retry|code=new_reason']);
    // With earlier tasks, no second sentence follows.
    expect(notes({ run: { ...off, reason: 'new_reason' }, tasks: earlier })[0]).not.toMatch(/ sessionHistory/);
  });

  it.each([
    ['English', enUS],
    ['Chinese', zhCN],
  ])('has the texts of these reasons in %s', (_name, texts) => {
    for (const key of ['none.teamOff', 'earlier.teamOff', 'teamUnread', 'tag.abandoned']) {
      expect((texts as Record<string, string>)[`sessionHistory.task.${key}`]).toBeTruthy();
    }
  });

  // A model of a source or JEV can answer the pair question, so no sentence names the one of them.
  it.each([
    ['English', enUS, ['Confirm repeated work', '{{yes}} of {{asked}} pairs are the same kind of work. Values: {{values}}.', 'so it was not sent to the checking model.']],
    ['Chinese', zhCN, ['确认重复工作', '{{asked}} 对中有 {{yes}} 对属于同一类工作。值：{{values}}。', '因此未发送给核对模型。']],
  ])('names no model as the one that checks, in %s', (_name, texts, [step, judged, notChecked]) => {
    const all = texts as Record<string, string>;
    expect(all['sessionHistory.step.skill.judge']).toBe(step);
    expect(all['sessionHistory.task.judge']).toBe(judged);
    expect(all['sessionHistory.task.skillNotChecked']!.endsWith(notChecked!)).toBe(true);
  });

  it('says that Antigravity calls are counted too low, for its sessions only', () => {
    expect(notes({ tools: ['agy'] })).toContain('sessionHistory.task.antigravityNote');
    expect(notes({})).not.toContain('sessionHistory.task.antigravityNote');
  });
});

const rows: RowContext = {
  open: new Set<string>(),
  toggle: () => {},
  myRating: () => null,
  ratingBusy: () => false,
  rate: () => {},
  links: () => [],
  body: () => null,
};

const memory = (more: Partial<SessionMemory>): SessionMemory => ({
  l1_records: [],
  l1_runs: [],
  l2_runs: [],
  l3_run: null,
  recording_since: null,
  ...more,
});

function tabs(detail: SessionDetail, tab: TabId) {
  const part = <T>(data: T) => ({ loading: false, data, error: null });
  const state: SessionState = {
    key: { userId: 'u', agentId: 'a', sessionId: 's' },
    head: part(null),
    detail: part(detail),
    messages: part({ messages: [], total: 0 }),
    used: part({ items: [], total: 0, limit: 200, offset: 0 }),
    skillLoads: part({ loads: [], recording_since: null, not_recorded: [] }),
  };
  return renderToStaticMarkup(
    createElement(SessionTabs, {
      state,
      tab,
      onTab: () => {},
      userName: 'Mia',
      messages: { agentName: 'Agent', loadMore: () => {}, openChat: null },
      rows,
    }),
  );
}

describe('the skill tab', () => {
  const found = skills({ tasks: [task(step(7), { group: group() }), task(step(2, 'stopped'), { task_id: 'skill-task-2', label: 'Say hello' })] });

  it('lists the tasks with their seven steps above the change proposals, and counts them', () => {
    const html = tabs({ memory: memory({ skill_suggestions: found }), proposals: [] }, 'skills');
    for (const key of ['split', 'filter', 'summary', 'similar', 'judge', 'group', 'check']) {
      expect(html).toContain(`sessionHistory.step.skill.${key}`);
    }
    expect(html.indexOf('Say hello')).toBeLessThan(html.indexOf('sessionHistory.skills.proposals'));
    expect(html).toContain('sessionHistory.tab.skills (2)');
    expect(html).not.toContain('sessionHistory.skills.noTasks');
    const overview = tabs({ memory: memory({ skill_suggestions: found }), proposals: [] }, 'overview');
    expect(overview).toContain('sessionHistory.overview.of|total=2');
    // A small task is no result of the session.
    expect(overview).toContain('Fix the build');
    expect(overview).not.toContain('Say hello');
  });

  it('is as before while skill suggestions are off', () => {
    const html = tabs({ memory: memory({}), proposals: [] }, 'skills');
    expect(html).toContain('sessionHistory.skills.noTasks');
    expect(html).not.toContain('sessionHistory.step.skill.split');
  });

  it('keeps the proposals when the tasks cannot be read', () => {
    const html = tabs({ memory: memory({ skill_suggestions_error: 'read_failed' }), proposals: [] }, 'skills');
    // A code without a text of its own gives the general text, never the raw code.
    expect(html).toContain('sessionHistory.error.skills|error=history.error.UNKNOWN');
    expect(html).toContain('sessionHistory.skills.proposals');
    expect(html).not.toContain('sessionHistory.skills.noTasks');
    // The failed read is no empty result.
    const overview = tabs({ memory: memory({ skill_suggestions_error: 'read_failed' }), proposals: [] }, 'overview');
    expect(overview).toContain('sessionHistory.error.skills|');
    expect(overview).not.toContain('sessionHistory.none.results');
  });

  it('gives no count of zero while no finished run can say that there is no task', () => {
    const detail = (run: SkillSuggestions['run']) => ({ memory: memory({ skill_suggestions: skills({ run }) }), proposals: [] });
    const waiting = detail({ status: 'waiting', reason: '', covered: false });
    expect(tabs(waiting, 'overview')).not.toContain('sessionHistory.tab.skills (');
    expect(tabs(waiting, 'overview')).toContain('sessionHistory.task.waiting');
    // A run that finished and found no task is a record of zero.
    expect(tabs(detail({ status: 'done', reason: '', covered: true }), 'overview')).toContain('sessionHistory.tab.skills (0)');
  });
});

describe('the chips of the session list', () => {
  const list = (more: Record<string, number>) =>
    renderToStaticMarkup(
      createElement(SessionList, {
        list: {
          rows: [{ session_id: 's', user_id: 'u', agent_id: 'a', first_user_message: 'hi', first_ts: AT, last_ts: AT, message_count: 1, l1_count: 0, has_failed_run: false, ...more }],
          loading: false,
          error: null,
          hasMore: false,
        },
        search: '',
        onSearch: () => {},
        userId: '',
        onUser: () => {},
        users: [],
        selected: null,
        onSelect: () => {},
        onLoadMore: () => {},
        memberName: (id: string) => id,
        agentName: (id: string) => id,
      }),
    );

  it('shows the number of tasks, and no "no suggestion" beside it', () => {
    const html = list({ task_count: 3, proposal_count: 0 });
    expect(html).toContain('sessionHistory.chip.tasks|count=3');
    expect(html).not.toContain('sessionHistory.chip.noSuggestion');
    expect(list({ proposal_count: 0 })).toContain('sessionHistory.chip.noSuggestion');
    expect(list({ task_count: 0, proposal_count: 2 })).not.toContain('sessionHistory.chip.tasks');
  });
});
