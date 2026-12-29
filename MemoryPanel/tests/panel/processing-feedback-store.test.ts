import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileFeedbackStore } from '../../src/panel/state/processing-feedback-store.js';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'feedback-'));
  path = join(dir, 'feedback.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const scope = { instanceId: 'default', teamId: 'team' };
const targets = ['first', 'second'].map((id) => ({ target_type: 'skill' as const, target_id: id }));
const rate = (store: FileFeedbackStore, id: string) =>
  store.set({ instance_id: 'default', team_id: 'team', target_type: 'skill', target_id: id, user_id: 'usr' }, 'up', '');
const rated = (store: FileFeedbackStore) => store.list(scope, targets).map((e) => e.target_id);

describe('two feedback stores on one file', () => {
  it('keeps the ratings of both writers and shows each the ratings of the other', () => {
    // Each store stands for one Panel process; both have read the file before either writes.
    const first = new FileFeedbackStore(path);
    const second = new FileFeedbackStore(path);
    expect(rated(first)).toEqual([]);
    expect(rated(second)).toEqual([]);

    rate(first, 'first');
    expect(rated(second)).toEqual(['first']);
    rate(second, 'second');

    expect(rated(first)).toEqual(['first', 'second']);
    expect(rated(new FileFeedbackStore(path))).toEqual(['first', 'second']);
  });

  it('never overwrites a file that became unreadable after the first read', () => {
    const store = new FileFeedbackStore(path);
    rate(store, 'first');
    writeFileSync(path, '{ not json');
    expect(() => rate(store, 'second')).toThrow('invalid feedback store');
    expect(readFileSync(path, 'utf8')).toBe('{ not json');
  });
});

describe('an entry of a type that this Panel does not know', () => {
  const unknown = {
    instance_id: 'default',
    team_id: 'team',
    target_type: 'a_later_type',
    target_id: 'x',
    rating: 'down',
    note: 'kept as it is',
    user_id: 'usr',
    updated_at: '2026-01-01T00:00:00.000Z',
    a_later_field: { nested: 1 },
  };
  const kept = () =>
    (JSON.parse(readFileSync(path, 'utf8')) as { entries: Array<{ target_type: string }> }).entries.filter(
      (e) => e.target_type === unknown.target_type,
    );

  it('stays through a new rating, a changed one and a removed one', () => {
    writeFileSync(path, JSON.stringify({ version: 1, entries: [unknown] }));
    const store = new FileFeedbackStore(path);
    const key = { instance_id: 'default', team_id: 'team', target_type: 'skill' as const, target_id: 'first', user_id: 'usr' };
    for (const rating of ['up', 'down', null] as const) {
      store.set(key, rating, '');
      expect(kept()).toEqual([unknown]);
    }
  });

  it('keeps a rating of a judgement', () => {
    const store = new FileFeedbackStore(path);
    store.set({ instance_id: 'default', team_id: 'team', target_type: 'skill_use', target_id: 'j', user_id: 'usr' }, 'up', '');
    const read = new FileFeedbackStore(path).list(scope, [{ target_type: 'skill_use', target_id: 'j' }]);
    expect(read.map((e) => e.rating)).toEqual(['up']);
  });
});
