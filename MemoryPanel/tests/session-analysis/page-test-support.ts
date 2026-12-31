/** A state of the Session analysis page from the real store, its markup, and the use of its controls. */
import { createElement, type ReactElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { MemoryRouter } from '../../web/node_modules/react-router-dom';
import { vi } from 'vitest';
import type { SaveBody, TeamSkillAnalysis } from '../../web/src/lib/api/team-skill-analysis';
import type { SkillModelChoice, SkillModelSetting } from '../../web/src/lib/api/skill-models';
import type { TeamMember } from '../../web/src/lib/api/types';
import { MemberList } from '../../web/src/components/team-switch/MemberList';
import { SkillModelRows } from '../../web/src/pages/SessionAnalysisPage/components/SkillModelsCard';
import { createSessionAnalysisStore } from '../../web/src/pages/SessionAnalysisPage/lib/store';
import { SessionAnalysisView } from '../../web/src/pages/SessionAnalysisPage/SessionAnalysisView';
import { setting, sources, unset } from './skill-models-fixture';

export const ready = { state: 'ready' as const, stop: null };
export const missing = { state: 'missing' as const, stop: null };
export const stopped = (problem: string | null) => ({
  state: 'stopped' as const,
  stop: { step: 'judge', model: 'example-model', reason: 'provider_quota', problem, since: '2026-12-30T07:00:00.000Z', next_at: '2026-12-30T07:10:00.000Z' },
});

export const models = { model: ready, pair: ready, embedding: ready, judge: ready, group: ready };
export const sessions = { done: 3, waiting: 1, failed: 1 };
export const off: TeamSkillAnalysis = {
  mode: 'off', user_ids: [], on_since: null, version: null, server_enabled: true, sessions: { done: 0, waiting: 0, failed: 0 }, models,
};
export const some: TeamSkillAnalysis = { ...off, mode: 'some', user_ids: ['u1', 'u2'], on_since: '2026-12-29T09:12:00.000Z', version: 3, sessions };
export const all: TeamSkillAnalysis = { ...some, mode: 'all', user_ids: [] };

const member = (user_id: string, username?: string) => ({ user_id, username }) as TeamMember;
export const members = [member('u1', 'Alice'), member('u2', 'Bob'), member('u3')];

export const steps = (): Record<string, SkillModelSetting> => ({
  'skill-split': setting(),
  'skill-judge': setting({ model: 'claude-sonnet-5-6' }),
  'skill-pair': setting(),
  'skill-group': setting(),
  'skill-author': setting({ model: 'claude-opus-5-6' }),
});

export const refusal = (message: string) => Object.assign(new Error(message), { rawMessage: message });

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((a) => {
    resolve = a;
  });
  return { promise, resolve };
}

/** Core as a fake: it keeps the row and the settings, and `calls` lists what was asked, in order. */
export function setup(row: TeamSkillAnalysis = off, settings: Record<string, SkillModelSetting> = steps()) {
  const core = { row, settings };
  const calls: string[] = [];
  const api = {
    get: vi.fn(async (_teamId: string) => (calls.push('get'), core.row)),
    save: vi.fn(async (body: SaveBody) => {
      calls.push(`save ${body.mode}`);
      core.row = { ...core.row, mode: body.mode, user_ids: body.user_ids, version: (core.row.version ?? 0) + 1 };
      return core.row;
    }),
    members: vi.fn(async (_teamId: string) => members),
    setting: vi.fn(async (step: string) => (calls.push(`setting ${step}`), core.settings[step]!)),
    update: vi.fn(async (step: string, choice: SkillModelChoice) => {
      calls.push(`update ${step}`);
      return (core.settings[step] = setting(choice));
    }),
    sources: vi.fn(async () => (calls.push('sources'), sources)),
  };
  const store = createSessionAnalysisStore(api);
  return { core, calls, api, store };
}

export type Setup = ReturnType<typeof setup>;

export async function loaded(o: { row?: TeamSkillAnalysis; settings?: Record<string, SkillModelSetting>; systemAdmin?: boolean } = {}) {
  const s = setup(o.row, o.settings);
  await s.store.load('A', o.systemAdmin ?? true);
  s.calls.length = 0;
  return s;
}

export { setting, sources, unset };

export const html = ({ store }: Setup) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SessionAnalysisView, { state: store.getState(), actions: store })));

type Node = ReactElement<Record<string, any>>;
/** Every element of the view, through the parts of this page; the components of the library stay closed. */
function walk(node: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(node)) node.forEach((child) => walk(child, out));
  else if (node && typeof node === 'object' && 'props' in node) {
    const element = node as Node;
    out.push(element);
    const type = element.type as unknown;
    if (type === MemberList || type === SkillModelRows) walk((type as (props: unknown) => unknown)(element.props), out);
    else walk(element.props.children, out);
  }
  return out;
}
/** The test calls the view as a function, so it must replace the text hook with one that needs no render. */
export const elements = ({ store }: Setup) => walk(SessionAnalysisView({ state: store.getState(), actions: store }));
