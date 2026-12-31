import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../web/node_modules/react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key,
  }),
}));

import { SessionTabs } from '../../web/src/pages/SessionHistoryPage/components/SessionView';
import type { RowContext } from '../../web/src/pages/SessionHistoryPage/components/ResultRow';
import { judgementItem, judgementRatingId } from '../../web/src/pages/SessionHistoryPage/lib/judgement';
import type { SessionState } from '../../web/src/pages/SessionHistoryPage/lib/stores';
import type { SkillJudgement, SkillLoad } from '../../web/src/lib/api/session-history';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';

const t = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key;

const judgement = (over: Partial<SkillJudgement> = {}): SkillJudgement => ({
  status: 'judged',
  reason: null,
  task_label: 'Publish the release notes',
  goal: 'no',
  follow: 'broken',
  note: 'The build step failed.',
  problem: { step: { id: 'S4', line: 'Build the image' }, text: 'The command no longer exists.' },
  evidence: [
    { item_key: 's15.2', message_id: 'msg-15' },
    { item_key: 's16.1', message_id: null },
  ],
  model: 'example-model',
  thinking: 'high',
  judged_at: '2026-12-10T02:00:00.000Z',
  ...over,
});
const waiting = (reason: string | null, over: Partial<SkillJudgement> = {}) =>
  judgement({ status: 'waiting', reason, goal: null, follow: null, note: null, problem: null, evidence: [], model: null, thinking: null, judged_at: null, ...over });

const load = (over: Partial<SkillLoad> = {}): SkillLoad => ({
  skill: { kind: 'core' },
  version: 3,
  name: 'release-notes',
  how: 'skill_call',
  partial: false,
  edited: false,
  device_id: 'd1',
  stream_id: 'main',
  turn_id: 't1',
  item_key: 's9.1',
  message_id: 'msg-9',
  harness: 'claude',
  ts: '2026-12-10T01:00:00.000Z',
  judgement: judgement(),
  ...over,
});

const stepsText = (l: SkillLoad) => judgementItem(l, 0, t)!.steps.map((s) => `${s.name} ${s.text}`).join('\n');

describe('a judged use', () => {
  it('holds both answers, the steps, the evidence and the model', () => {
    const item = judgementItem(load(), 0, t)!;
    expect(item.title).toBe('release-notes v3');
    expect(item.answers!.map((a) => [a.question, a.answer, a.tone])).toEqual([
      ['sessionHistory.judgement.goal', 'sessionHistory.judgement.goal.no', 'bad'],
      ['sessionHistory.judgement.follow', 'sessionHistory.judgement.follow.broken', 'bad'],
    ]);
    expect(item.steps).toHaveLength(4);
    expect(stepsText(load())).toContain('label=Publish the release notes');
    expect(stepsText(load())).toContain('The build step failed.');
    expect(stepsText(load())).toContain('S4 · Build the image. The command no longer exists.');
    expect(item.evidence).toEqual([
      { key: 's15.2', messageId: 'msg-15' },
      { key: 's16.1', messageId: null },
    ]);
    expect(item.judgedBy).toEqual({
      label: 'sessionHistory.judgement.model',
      text: 'example-model · sessionHistory.judgement.level|level=skillJudge.level.high',
    });
    expect(item.sourceMessageId).toBe('msg-9');
    expect(item.rating).toEqual({ type: 'skill_use', id: judgementRatingId(load()) });
  });

  it('still says that the skill was edited or read in part', () => {
    const place = (over: Partial<SkillLoad>) => judgementItem(load(over), 0, t)!.place;
    expect(place({ edited: true })).toContain('sessionHistory.loads.edited');
    expect(place({ partial: true })).toContain('sessionHistory.loads.partial');
    expect(place({})).not.toMatch(/sessionHistory\.loads\.(edited|partial)/);
  });

  it('says why an answer is unknown', () => {
    const l = load({ judgement: judgement({ goal: 'unknown', follow: 'unknown', reason: 'no_skill_text', problem: null }) });
    expect(judgementItem(l, 0, t)!.steps.filter((s) => s.text.includes('sessionHistory.judgement.reason.no_skill_text'))).toHaveLength(2);
  });

  it('says that a use waits because the server could not read if the team is on, and goes on by itself', () => {
    const text = judgementItem(load({ judgement: waiting('team_switch_unread') }), 0, t)!.steps.at(-1)!.text;
    expect(text).toContain('sessionHistory.judgement.reason.team_switch_unread');
    expect(text).toContain('sessionHistory.judgement.act.self');
  });

  it.each(['waiting', 'stopped'])('shows a %s use with its reason and no answer', (status) => {
    const item = judgementItem(load({ judgement: waiting('timeout', { status }) }), 0, t)!;
    expect(item.answers).toBeUndefined();
    expect(item.rating).toBeNull();
    expect(item.tag).toBe(`sessionHistory.judgement.tag.${status}`);
    expect(item.steps.at(-1)!.text).toContain('sessionHistory.judgement.reason.timeout');
  });

  it('says who must act only while the use waits', () => {
    const says = (reason: string, status = 'waiting') => judgementItem(load({ judgement: waiting(reason, { status }) }), 0, t)!.steps.at(-1)!.text;
    for (const reason of ['quota_exhausted', 'auth', 'level_refused', 'langfuse_keys_refused', 'langfuse_not_connected']) {
      expect(says(reason)).toContain('sessionHistory.judgement.act.admin');
    }
    for (const reason of ['rate_limit', 'timeout', 'task_changed', 'server_error', 'core_stopped', 'conversation_not_ready']) {
      expect(says(reason)).toContain('sessionHistory.judgement.act.self');
    }
    for (const reason of ['bad_request', 'langfuse_unreachable']) expect(says(reason)).not.toContain('sessionHistory.judgement.act.');
    expect(says('quota_exhausted', 'stopped')).not.toContain('sessionHistory.judgement.act.');
  });

  it('does not call the model of a stopped use the model that judged', () => {
    const l = load({ judgement: waiting('timeout', { status: 'stopped', model: 'example-model', thinking: 'low' }) });
    expect(judgementItem(l, 0, t)!.judgedBy!.label).toBe('sessionHistory.judgement.lastModel');
    expect(judgementItem(load({ judgement: waiting(null) }), 0, t)!.judgedBy).toBeUndefined();
  });

  describe('the name of the source', () => {
    const line = (j: SkillJudgement) => judgementItem(load({ judgement: j }), 0, t)!.judgedBy!.text;
    const source = 'sessionHistory.judgement.source|source=example-source';
    const level = 'sessionHistory.judgement.level|level=skillJudge.level.high';

    it('stands between the model and the thinking level', () => {
      expect(line(judgement({ source_name: 'example-source' }))).toBe(`example-model · ${source} · ${level}`);
    });

    it.each([null, undefined, ''])('is left out when it is %j', (source_name) => {
      expect(line(judgement({ source_name }))).toBe(`example-model · ${level}`);
    });

    it('is also on the last try of a stopped use', () => {
      const j = waiting('timeout', { status: 'stopped', source_name: 'example-source', model: 'example-model', thinking: 'high' });
      expect(line(j)).toBe(`example-model · ${source} · ${level}`);
    });
  });

  it('shows a general text for a word it does not know, and never the word', () => {
    const general = (name: string) => `sessionHistory.judgement.${name}`;
    const odd: Array<[SkillJudgement, string[]]> = [
      [judgement({ goal: 'zz_goal', follow: 'zz_follow', reason: 'zz_reason', thinking: 'zz_level', model: null }), [general('otherAnswer')]],
      [waiting('zz_reason'), [general('reason.other')]],
      [judgement({ status: 'zz_status', reason: 'zz_reason', goal: null, follow: null }), [general('tag.other'), general('reason.other')]],
      [waiting('__proto__'), [general('reason.other')]],
    ];
    for (const [j, texts] of odd) {
      const item = judgementItem(load({ judgement: j }), 0, t)!;
      const shown = JSON.stringify([item.tag, item.answers, item.steps]);
      expect(shown).not.toMatch(/zz_(goal|follow|reason|status)/);
      for (const text of texts) expect(shown).toContain(text);
    }
  });

  it('takes fields that are null', () => {
    const l = load({
      message_id: null,
      judgement: judgement({ task_label: null, note: null, problem: null, evidence: [], model: null, thinking: null }),
    });
    const item = judgementItem(l, 0, t)!;
    expect(item.judgedBy!.text).toBe('—');
    expect(item.sourceMessageId).toBeUndefined();
    expect(JSON.stringify(item)).not.toContain('null');
  });
});

describe('the rating of a judgement', () => {
  it('is another one for another stream and for a later judgement, and fits the limit', () => {
    const id = judgementRatingId(load())!;
    expect(judgementRatingId(load({ stream_id: 'side' }))).not.toBe(id);
    expect(judgementRatingId(load({ judgement: judgement({ judged_at: '2026-12-11T02:00:00.000Z' }) }))).not.toBe(id);
    expect(judgementRatingId(load())).toBe(id);
    const long = 'x'.repeat(1000);
    expect(judgementRatingId(load({ device_id: long, stream_id: long, turn_id: long, item_key: long }))!.length).toBeLessThan(256);
  });

  it('is not there without the place of the load or before an answer', () => {
    for (const over of [{ device_id: undefined }, { stream_id: undefined }, { turn_id: undefined }, { item_key: undefined }, { judgement: waiting(null) }]) {
      expect(judgementRatingId(load(over))).toBeNull();
    }
  });
});

describe('the section of the skill tab', () => {
  const rows = (openMessage?: (id: string) => void): RowContext => ({
    open: { has: () => true },
    toggle: () => {},
    myRating: () => null,
    ratingBusy: () => false,
    rate: () => {},
    links: (item) => (openMessage && item.sourceMessageId ? [{ label: 'chat-link', onClick: () => {} }] : []),
    openMessage,
    body: () => null,
  });
  const markup = (loads: SkillLoad[], context: RowContext) => {
    const part = <T>(data: T) => ({ loading: false, data, error: null });
    const state: SessionState = {
      key: { userId: 'u', agentId: 'a', sessionId: 's' },
      head: part(null),
      detail: part({ memory: null, proposals: [] }),
      messages: part({ messages: [], total: 0 }),
      used: part({ items: [], total: 0, limit: 200, offset: 0 }),
      skillLoads: part({ loads, recording_since: '2026-12-01T00:00:00.000Z', not_recorded: [] }),
    };
    return renderToStaticMarkup(
      createElement(SessionTabs, {
        state,
        tab: 'skills',
        onTab: () => {},
        userName: 'Mia',
        messages: { agentName: 'Agent', loadMore: () => {}, openChat: null },
        rows: context,
      }),
    );
  };

  it('shows a source name with special characters as text', () => {
    const html = markup([load({ judgement: judgement({ source_name: '<b>a</b> & "b"' }) })], rows());
    expect(html).toContain('source=&lt;b&gt;a&lt;/b&gt; &amp; &quot;b&quot;');
    expect(html).not.toContain('<b>a</b>');
  });

  it('links the load and each evidence item for the owner of the agent', () => {
    const html = markup([load()], rows(() => {}));
    expect(html).toContain('chat-link');
    expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*key=s15\.2/);
    // An item without a message id stays text.
    expect(html).not.toMatch(/<button[^>]*>(?:(?!<\/button>).)*key=s16\.1/);
    expect(html).toContain('key=s16.1');
  });

  it('gives another admin the item keys and no link', () => {
    const html = markup([load()], rows());
    expect(html).not.toContain('chat-link');
    expect(html).not.toMatch(/<button[^>]*>(?:(?!<\/button>).)*key=s1[56]/);
    expect(html).toContain('key=s15.2');
  });

  it.each([['judged', judgement()], ['waiting', waiting('timeout')], ['stopped', waiting('timeout', { status: 'stopped' })]])(
    'keeps the Skill Hub line of a stored skill on a %s use',
    (_, j) => {
      expect(markup([load({ judgement: j })], rows())).toContain('sessionHistory.loads.hub');
      expect(markup([load({ judgement: j, skill: { kind: 'unknown' } })], rows())).not.toContain('sessionHistory.loads.hub');
    },
  );

  it('keeps a load without a judgement as it is, beside a judged one', () => {
    const html = markup([load(), load({ name: 'other-skill', judgement: undefined })], rows());
    expect(html).toContain('_sh-load-head');
    expect(html.split('_sh-load-head')).toHaveLength(2);
  });
});

describe('the texts', () => {
  const keys = [
    ...['goal', 'follow'].flatMap((q) => [`sessionHistory.judgement.${q}`, `sessionHistory.judgement.${q}.unknown`]),
    ...['yes', 'no'].map((a) => `sessionHistory.judgement.goal.${a}`),
    ...['full', 'broken', 'not_used'].map((a) => `sessionHistory.judgement.follow.${a}`),
    ...['waiting', 'stopped', 'other'].map((s) => `sessionHistory.judgement.tag.${s}`),
    ...['no_skill_text', 'other_load_no_text', 'no_load_line', 'no_evidence', 'task_changed', 'langfuse_unreachable', 'langfuse_keys_refused',
      'langfuse_not_connected', 'auth', 'quota_exhausted', 'rate_limit', 'level_refused', 'bad_request', 'timeout', 'server_error', 'overloaded',
      'network', 'aborted', 'context_too_long', 'unknown', 'empty_reply', 'unparseable', 'bad_field', 'cut', 'refusal', 'core_stopped',
      'internal_error', 'team_switch_unread', 'conversation_not_ready', 'other'].map((r) => `sessionHistory.judgement.reason.${r}`),
    ...['admin', 'self'].map((a) => `sessionHistory.judgement.act.${a}`),
    ...['name', 'notYet', 'stoppedText', 'otherState', 'otherAnswer', 'opened', 'openedName', 'taskName', 'task', 'noTask', 'evidence', 'item', 'model', 'lastModel', 'source', 'level']
      .map((k) => `sessionHistory.judgement.${k}`),
  ];

  it.each([['en-US', enUS], ['zh-CN', zhCN]])('are all in %s', (_, texts) => {
    expect(keys.filter((key) => !(texts as Record<string, string>)[key])).toEqual([]);
  });
});
