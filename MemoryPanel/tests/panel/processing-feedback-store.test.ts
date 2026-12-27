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
