import { describe, expect, it, vi } from 'vitest';
import {
  cardStatus,
  canSave,
  createSaver,
  levelsOf,
  modelsOf,
  openDraft,
  pickModel,
  pickSource,
  problemName,
  rejectedKind,
  sourceChoices,
} from '../../web/src/pages/ModelProviderPage/lib/skill-judge';
import { setting, sources } from './skill-judge-fixture';

vi.hoisted(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal('window', { addEventListener: () => undefined });
});

describe('card status', () => {
  it.each([
    [setting(), 'on'],
    [setting({ enabled: false }), 'off'],
    [setting({ configured: false, enabled: false, source_group_id: '', source_name: null }), 'none'],
    [setting({ problem: 'auth' }), 'error'],
    [setting({ enabled: false, problem: 'auth' }), 'off'],
  ] as const)('of %o is %s', (value, status) => {
    expect(cardStatus(value)).toBe(status);
  });

  it.each(['source_missing', 'source_off', 'model_missing', 'auth', 'quota', 'unreachable'])(
    'names the problem %s',
    (problem) => expect(problemName(problem)).toBe(problem),
  );

  it('gives a general name for a problem that the page does not know', () => {
    expect(problemName('brand_new')).toBe('unknown');
  });
});

describe('choices of the drawer', () => {
  it('offers only sources that are on; the others are off', () => {
    expect(sourceChoices(sources, setting()).map((c) => [c.group.group_id, c.off])).toEqual([
      ['g-anthropic', false],
      ['g-openai', false],
      ['g-off', true],
    ]);
  });

  it('offers only selected and available models of the source', () => {
    expect(modelsOf(sources, 'g-anthropic')).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-6']);
    expect(modelsOf(sources, 'gone')).toEqual([]);
  });

  it('takes the level list from the chosen source', () => {
    expect(levelsOf(setting(), 'g-anthropic')).toContain('max');
    expect(levelsOf(setting(), 'g-openai')).not.toContain('max');
    expect(levelsOf(setting(), 'g-off')).toEqual([]);
  });

  it('keeps the model when the same source is chosen again', () => {
    const draft = openDraft(setting());
    expect(pickSource(draft, draft.source_group_id)).toEqual(draft);
  });

  it('clears the model when the source changes', () => {
    const draft = openDraft(setting());
    expect(pickSource(draft, 'g-openai')).toEqual({ source_group_id: 'g-openai', model: '', thinking: 'high' });
  });

  it.each([
    ['max', ['default', 'high', 'max'], 'max'],
    ['max', ['default', 'high'], 'high'],
    ['max', ['default', 'low'], 'default'],
  ])('keeps the level %s when the levels %o have it', (thinking, levels, expected) => {
    const value = setting({ levels: { 'g-anthropic': levels } });
    const draft = { source_group_id: 'g-anthropic', model: '', thinking };
    expect(pickModel(value, draft, 'claude-sonnet-5-6').thinking).toBe(expected);
  });

  it('keeps a saved level that the source has no more, and saves only after a new choice', () => {
    const value = setting({ source_group_id: 'g-openai', model: 'gpt-example', thinking: 'max' });
    const draft = openDraft(value);
    expect(draft.thinking).toBe('max');
    expect(canSave(value, sources, draft)).toBe(false);
    expect(canSave(value, sources, { ...draft, thinking: 'high' })).toBe(true);
  });

  it('can save a source that is on with one of its models and levels', () => {
    expect(canSave(setting(), sources, openDraft(setting()))).toBe(true);
  });

  it('can save after a rejected login, because the key can be corrected', () => {
    const value = setting({ problem: 'auth' });
    expect(canSave(value, sources, openDraft(value))).toBe(true);
  });

  it.each([
    ['a source that is gone', setting({ source_group_id: 'gone', source_name: null })],
    ['a source that is off', setting({ source_group_id: 'g-off' })],
    ['a model that is gone', setting({ model: 'claude-old' })],
    ['nothing chosen', setting({ configured: false, source_group_id: '', source_name: null })],
  ])('cannot save %s', (_name, value) => {
    expect(canSave(value, sources, openDraft(value))).toBe(false);
  });
});

describe('save', () => {
  const hooks = () => ({ busy: vi.fn(), saved: vi.fn(), failed: vi.fn() });

  it('sends one call for two clicks', async () => {
    let finish!: (v: string) => void;
    const send = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const on = hooks();
    const save = createSaver();
    const first = save(send, on);
    await save(send, on);
    finish('ok');
    await first;
    expect(send).toHaveBeenCalledTimes(1);
    expect(on.busy.mock.calls).toEqual([[true], [false]]);
    expect(on.saved).toHaveBeenCalledWith('ok');
  });

  it('reports a failure, does not report a save, and can try again', async () => {
    const error = new Error('no');
    const on = hooks();
    const save = createSaver();
    await save(() => Promise.reject(error), on);
    expect(on.failed).toHaveBeenCalledWith(error);
    expect(on.saved).not.toHaveBeenCalled();
    await save(() => Promise.resolve('ok'), on);
    expect(on.saved).toHaveBeenCalledWith('ok');
  });

  it('reads the kind of a rejected test call', () => {
    expect(rejectedKind('SKILL_JUDGE_REJECTED: auth')).toBe('auth');
    expect(rejectedKind('SOURCE_DISABLED: off')).toBeNull();
  });
});
