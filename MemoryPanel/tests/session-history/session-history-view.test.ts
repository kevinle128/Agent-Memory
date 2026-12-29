import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Echo the key and its parameters so the markup shows which text each part uses.
vi.mock('../../web/node_modules/react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(';')}` : key,
  }),
}));

import { SessionHead, SessionTabs, type TabId } from '../../web/src/pages/SessionHistoryPage/components/SessionView';
import type { RowContext } from '../../web/src/pages/SessionHistoryPage/components/ResultRow';
import type { SessionState } from '../../web/src/pages/SessionHistoryPage/lib/stores';
import type { SessionDetail, SessionMemory } from '../../web/src/lib/api/session-history';

const memory: SessionMemory = {
  l1_records: [],
  l1_runs: [
    {
      log_id: 'run1',
      generation_id: 'g1',
      layer: 'l1',
      status: 'succeeded',
      prompt: { memory_prompt_id: 'p', version: 1, source: 'builtin', prompt_sha256: 'x' },
      input_refs: [],
      output_refs: [],
      started_at_ms: 1,
      finished_at_ms: 2,
      latency_ms: 1,
      decisions: [
        { text: 'Migrate first', type: 'instruction', action: 'store', old_memories: [], stored_memory_id: 'm1', source_message_ids: [] },
      ],
    },
  ],
  l2_runs: [],
  l3_run: null,
  recording_since: null,
};
const proposal = {
  proposal_id: 'pr1',
  team_id: 'A',
  owner_agent_id: 'a',
  skill_id: 'sk',
  skill_name: 'deploy',
  base_version: 1,
  proposed_content: '',
  change_reason: '',
  change_summary: [],
  created_by: 'a',
  status: 'pending' as const,
  created_at_ms: 1,
};

const rows: RowContext = {
  open: new Set<string>(),
  toggle: () => {},
  myRating: () => null,
  ratingBusy: () => false,
  rate: () => {},
  links: () => null,
  body: () => null,
};

function tabs(detail: SessionDetail, tab: TabId, head: SessionState['head']['data'] = null) {
  const part = <T>(data: T) => ({ loading: false, data, error: null });
  const state: SessionState = {
    key: { userId: 'u', agentId: 'a', sessionId: 's' },
    head: part(head),
    detail: part(detail),
    messages: part({ messages: [{ id: 'msg', role: 'user', content: 'hello from L0' }], total: 1 }),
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

describe('one part of the session fails', () => {
  const noMemory: SessionDetail = { memory: null, memory_error: 'SESSION_HISTORY_FETCH_ERROR', proposals: [proposal] };
  const noProposals: SessionDetail = { memory, proposals: null, proposals_error: 'SESSION_HISTORY_FETCH_ERROR' };
  const memoryError = 'sessionHistory.error.memory|error=history.error.UNKNOWN';
  const proposalError = 'sessionHistory.error.proposals|error=history.error.UNKNOWN';

  it('keeps the proposals and the messages when the memory records fail', () => {
    expect(tabs(noMemory, 'memory')).toContain(memoryError);
    expect(tabs(noMemory, 'memory')).toContain('hello from L0');
    const skills = tabs(noMemory, 'skills');
    expect(skills).toContain('sessionHistory.proposal.title|name=deploy');
    expect(skills).not.toContain(memoryError);
    const overview = tabs(noMemory, 'overview');
    expect(overview).toContain(memoryError);
    expect(overview).toContain('sessionHistory.proposal.title|name=deploy');
  });

  it('keeps the memories when the proposals fail', () => {
    expect(tabs(noProposals, 'skills')).toContain(proposalError);
    const memories = tabs(noProposals, 'memory');
    expect(memories).toContain('Migrate first');
    expect(memories).not.toContain(proposalError);
    const overview = tabs(noProposals, 'overview');
    expect(overview).toContain(proposalError);
    expect(overview).toContain('Migrate first');
  });
});

describe('a topic that no longer exists', () => {
  const run = {
    ...memory.l1_runs[0],
    log_id: 'run2',
    layer: 'l2',
    decisions: undefined,
    input_refs: [{ layer: 'l1', record_id: 'm1' }],
    output_refs: [{ layer: 'l2', record_id: 't' }],
    documents: [{ record_id: 't' }],
    added_lines: { t: [] },
    session_count: 1,
  } as unknown as SessionMemory['l2_runs'][number];

  it('says so on the topic level, and counts no topic', () => {
    const html = tabs({ memory: { ...memory, l2_runs: [run] }, proposals: [] }, 'memory');
    expect(html).toContain('sessionHistory.doc.gone');
    expect(html).toContain('sessionHistory.count.topics|count=0');
    expect(html).not.toContain('sessionHistory.doc.marked');
    expect(html).not.toContain('sessionHistory.doc.sessions');
  });
});

describe('a session that the records do not cover', () => {
  const DAY = 86_400_000;
  const session = (ageDays: number) => {
    const at = new Date(Date.now() - ageDays * DAY).toISOString();
    return {
      session_id: 's',
      user_id: 'u',
      agent_id: 'a',
      first_user_message: 'first',
      first_ts: at,
      last_ts: at,
      message_count: 2,
      l1_count: 0,
      has_failed_run: false,
    };
  };
  const empty: SessionDetail = {
    memory: { ...memory, l1_runs: [], recording_since: new Date(Date.now() - 10 * DAY).toISOString() },
    proposals: [],
  };

  it('gives the reason on the overview, and does not say that nothing was produced', () => {
    const html = tabs(empty, 'overview', session(45));
    expect(html.match(/sessionHistory\.missing\.before/g)).toHaveLength(2);
    expect(html).not.toContain('sessionHistory.none.results');
  });

  it('leaves out each count that stands where the reason is', () => {
    const html = tabs(empty, 'memory', session(45));
    expect(html.match(/sessionHistory\.missing\.before/g)).toHaveLength(3);
    expect(html).not.toContain('sessionHistory.count.written');
    expect(html).not.toContain('sessionHistory.count.topics');
    expect(html).not.toContain('sessionHistory.profile.notUpdated');
    expect(html).not.toContain('sessionHistory.tab.memory (');
    expect(html).not.toContain('sessionHistory.tab.used (');
    // The change proposals were read, so their zero is a real one.
    expect(html).toContain('sessionHistory.tab.skills (0)');
  });

  it('keeps a real zero for a session that the records cover', () => {
    const html = tabs(empty, 'memory', session(2));
    expect(html).toContain('sessionHistory.count.written|count=0');
    expect(html).toContain('sessionHistory.count.topics|count=0');
    expect(html).toContain('sessionHistory.profile.notUpdated');
    expect(html).toContain('sessionHistory.tab.memory (0)');
    expect(html).toContain('sessionHistory.tab.used (0)');
  });

  it('keeps the counts of an old session that has stored memories', () => {
    const stored = { ...empty, memory: { ...empty.memory!, l1_records: [{ id: 'm', content: 'kept text' }] } };
    const html = tabs(stored, 'overview', session(45));
    expect(html).toContain('kept text');
    expect(html).toContain('sessionHistory.overview.of|total=1');
    expect(html).not.toContain('sessionHistory.missing.before');
  });

  it('says that the recall log no longer holds a session older than 30 days', () => {
    const used = tabs(empty, 'used', session(45));
    expect(used).toContain('sessionHistory.used.expired');
    expect(used).not.toContain('sessionHistory.none.use');
    expect(used).not.toContain('sessionHistory.step.use.query');
    expect(tabs(empty, 'overview', session(45))).toContain('sessionHistory.used.expired');
  });

  it('says that no memory was found for a session that the log still covers', () => {
    const used = tabs(empty, 'used', session(29));
    expect(used).toContain('sessionHistory.none.use');
    expect(used).toContain('sessionHistory.used.stepHint');
    expect(used).not.toContain('sessionHistory.used.expired');
    expect(tabs(empty, 'overview', session(2))).toContain('sessionHistory.none.results');
  });
});

describe('the skill card of the overview', () => {
  const overview = (statuses: Array<'pending' | 'approved' | 'rejected'>) => {
    const proposals = statuses.map((status, i) => ({ ...proposal, proposal_id: `pr${i}`, status }));
    const html = tabs({ memory: { ...memory, l1_runs: [] }, proposals }, 'overview');
    return {
      card: html.match(/_sh-kind--skill">[^<]*<\/span><span class="_sh-number">(\d+)<span[^>]*> ([^<]*)</)?.slice(1),
      rows: html.match(/class="_sh-ih"/g)?.length ?? 0,
    };
  };

  it('counts the rows that the results show, of all proposals', () => {
    expect(overview(['pending', 'approved', 'rejected', 'pending'])).toEqual({
      card: ['3', 'sessionHistory.overview.of|total=4'],
      rows: 3,
    });
  });

  it('reads all of all when each proposal has a row', () => {
    expect(overview(['pending', 'approved'])).toEqual({ card: ['2', 'sessionHistory.overview.of|total=2'], rows: 2 });
  });
});

describe('link to the original chat', () => {
  const head = (openChat: (() => void) | null, chatNote: string | null) =>
    renderToStaticMarkup(
      createElement(SessionHead, {
        sessionId: 's',
        session: null,
        userName: 'Mia',
        agentName: 'Agent',
        date: '',
        openChat,
        chatNote,
      }),
    );

  it('is there for an agent that Chat_Memory can open', () => {
    expect(head(() => {}, null)).toContain('sessionHistory.link.session');
  });

  it('gives the reason when Chat_Memory cannot open the agent', () => {
    const html = head(null, 'agent of another user');
    expect(html).not.toContain('sessionHistory.link.session');
    expect(html).toContain('agent of another user');
  });
});
