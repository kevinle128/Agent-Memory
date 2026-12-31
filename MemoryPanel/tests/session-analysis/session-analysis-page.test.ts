import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreVisible } from '../../web/src/extensions/catalog';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import { SKILL_STEPS } from '../../web/src/pages/SessionAnalysisPage/lib/skill-models';
import { formatTime, viewOf } from '../../web/src/pages/SessionAnalysisPage/lib/store';
import { i18n } from './i18n-test-support';
import {
  all, deferred, elements, html, loaded, members, missing, models, off, ready, refusal, setting, setup, some, steps, stopped, unset,
  type Setup,
} from './page-test-support';

vi.mock('../../web/node_modules/react-i18next', async (original) => (await import('./i18n-test-support')).translated(original));

const en = enUS as Record<string, string>;
const zh = zhCN as Record<string, string>;
const choice = (source_group_id: string, model: string) => ({ source_group_id, model });
const gpt = choice('g-openai', 'gpt-example');
const view = (s: Setup) => viewOf(s.store.getState());
const canSave = (s: Setup) => view(s).canSave;

describe('the switch of the team in the store', () => {
  it('loads the row and the members, and for a System Admin the models', async () => {
    const s = setup(some);
    await s.store.load('A', true);
    expect(s.store.getState()).toMatchObject({ teamId: 'A', saved: some, mode: 'some', selected: ['u1', 'u2'], members, saving: false, error: null });
    expect(Object.keys(s.store.getState().settings)).toEqual(SKILL_STEPS.map((x) => x.step));
  });

  it('sends the mode and the members, with no version for a team that was never saved', async () => {
    const s = await loaded();
    s.store.setMode('some');
    s.store.toggleUser('u2', true);
    await s.store.save();
    expect(s.api.save.mock.calls).toEqual([[{ team_id: 'A', mode: 'some', user_ids: ['u2'] }]]);
    expect(s.store.getState()).toMatchObject({ saved: { mode: 'some', version: 1 }, selected: ['u2'] });
  });

  it('sends the version of the stored row, and no member list for the whole team', async () => {
    const s = await loaded({ row: some });
    s.store.setMode('all');
    await s.store.save();
    expect(s.api.save.mock.calls).toEqual([[{ team_id: 'A', mode: 'all', user_ids: [], expected_version: 3 }]]);
  });

  it('sends nothing for a second Save while one runs', async () => {
    const s = await loaded();
    s.store.setMode('all');
    const wait = deferred<typeof all>();
    s.api.save.mockReturnValueOnce(wait.promise);
    const first = s.store.save();
    expect(s.store.getState().saving).toBe(true);
    await s.store.save();
    wait.resolve(all);
    await first;
    expect(s.api.save).toHaveBeenCalledTimes(1);
  });

  it.each(['get', 'save'] as const)('drops the late %s answer of the earlier team', async (call) => {
    const s = setup();
    const wait = deferred<typeof all>();
    if (call === 'get') s.api.get.mockReturnValueOnce(wait.promise);
    let running = s.store.load('A', false);
    if (call === 'save') {
      await running;
      s.store.setMode('all');
      s.api.save.mockReturnValueOnce(wait.promise);
      running = s.store.save();
    }
    await s.store.load('B', false);
    wait.resolve(all);
    await running;
    expect(s.store.getState()).toMatchObject({ teamId: 'B', saved: off, saving: false, error: null });
  });

  it('does not show a member who left, sees no change in it, and the next save drops them', async () => {
    const s = setup({ ...some, user_ids: ['gone', 'u1'] });
    await s.store.load('A', false);
    expect(s.store.getState().selected).toEqual(['u1']);
    expect(view(s).changed).toBe(false);
    s.store.toggleUser('u2', true);
    await s.store.save();
    expect(s.api.save.mock.calls[0]![0].user_ids).toEqual(['u1', 'u2']);
  });

  it('says when the row cannot be read, and reads it on the next try', async () => {
    const s = setup();
    s.api.get.mockRejectedValueOnce(refusal('boom'));
    await s.store.load('A', false);
    expect(s.store.getState()).toMatchObject({ loadFailed: true, saved: null });
    await s.store.load('A', false);
    expect(s.store.getState()).toMatchObject({ loadFailed: false, saved: off });
  });

  it('reads the models again after they could not be read', async () => {
    const s = setup();
    s.api.sources.mockRejectedValueOnce(refusal('boom'));
    await s.store.load('A', true);
    expect(s.store.getState().settings).toBe('failed');
    await s.store.retryModels();
    expect(typeof s.store.getState().settings).toBe('object');
  });

  it.each([
    ['WRITE_CONFLICT: version differs', 'conflict'],
    ['SKILL_ANALYSIS_MODEL_MISSING: these models are not configured or are off: pair', 'modelMissing'],
    ['internal error', 'other'],
  ])('reads the stored row again after "%s" and keeps the input', async (message, error) => {
    const s = await loaded({ row: some });
    s.store.setMode('all');
    s.api.save.mockRejectedValueOnce(refusal(message));
    s.core.row = { ...some, version: 9 };
    await s.store.save();
    expect(s.store.getState()).toMatchObject({ saved: { version: 9 }, mode: 'all', saving: false, error });
    s.store.setMode('off');
    expect(s.store.getState().error).toBeNull();
  });
});

describe('the order of a Save', () => {
  it('saves only the switch with no call of a model', async () => {
    const s = await loaded();
    s.store.setMode('all');
    await s.store.save();
    expect(s.calls).toEqual(['save all']);
  });

  it('saves only the changed models, not the switch, and reads the row again', async () => {
    const s = await loaded({ row: some });
    s.store.choose('skill-split', gpt);
    s.store.choose('skill-judge', gpt);
    await s.store.save();
    expect(s.calls).toEqual(['update skill-split', 'update skill-judge', 'get']);
    expect(s.store.getState()).toMatchObject({ drafts: {}, result: { kind: 'saved', models: 2, switched: false } });
    expect(view(s).footer).toEqual({ tone: 'ok', key: 'skillModels.foot.saved', values: { count: 2 } });
  });

  it('has each answer of a model before the save of the switch starts', async () => {
    const s = await loaded();
    const wait = deferred<ReturnType<typeof setting>>();
    s.api.update.mockImplementationOnce(async () => (s.calls.push('update skill-split'), wait.promise));
    s.store.choose('skill-split', gpt);
    s.store.choose('skill-judge', gpt);
    s.store.setMode('all');
    const running = s.store.save();
    await Promise.resolve();
    expect(s.api.save).not.toHaveBeenCalled();
    expect(s.store.getState()).toMatchObject({ saving: true, testing: true });
    wait.resolve(setting(gpt));
    await running;
    expect(s.calls).toEqual(['update skill-split', 'update skill-judge', 'save all']);
    expect(view(s).footer).toEqual({ tone: 'ok', key: 'sessionAnalysis.foot.saved' });
  });

  it('keeps the switch and all input when a model is refused, and sends only this model the next time', async () => {
    const s = await loaded();
    s.api.update.mockImplementation(async (step: string, picked) => {
      s.calls.push(`update ${step}`);
      if (step === 'skill-judge' && picked.model === 'gpt-example') throw refusal('SKILL_JUDGE_REJECTED: auth');
      return setting(picked);
    });
    s.store.choose('skill-split', gpt);
    s.store.choose('skill-judge', gpt);
    s.store.setMode('some');
    s.store.toggleUser('u1', true);
    await s.store.save();
    expect(s.api.save).not.toHaveBeenCalled();
    expect(s.store.getState()).toMatchObject({ mode: 'some', selected: ['u1'], drafts: { 'skill-judge': gpt }, failures: { 'skill-judge': 'SKILL_JUDGE_REJECTED: auth' } });
    expect(view(s).footer).toEqual({ tone: 'part', key: 'sessionAnalysis.foot.partSwitch', values: { saved: 1, failed: 1 } });
    s.calls.length = 0;
    s.store.choose('skill-judge', choice('g-openai', 'claude-sonnet-5-6'));
    await s.store.save();
    expect(s.calls).toEqual(['update skill-judge', 'save some']);
  });

  it('says only the steps when a model is refused and the switch was not changed', async () => {
    const s = await loaded();
    s.api.update.mockRejectedValueOnce(refusal('SKILL_JUDGE_REJECTED: auth'));
    s.store.choose('skill-split', gpt);
    await s.store.save();
    expect(view(s).footer).toEqual({ tone: 'part', key: 'skillModels.foot.part', values: { saved: 0, failed: 1 } });
  });

  it('calls no model again after a conflict of the switch, and sends the new version', async () => {
    const s = await loaded({ row: some });
    s.api.save.mockImplementationOnce(async () => {
      s.core.row = { ...some, version: 8 };
      throw refusal('WRITE_CONFLICT: version differs');
    });
    s.store.choose('skill-split', gpt);
    s.store.setMode('all');
    await s.store.save();
    expect(s.store.getState()).toMatchObject({ error: 'conflict', mode: 'all', drafts: {} });
    expect(view(s).footer).toEqual({ tone: 'part', key: 'sessionAnalysis.foot.modelsOnly' });
    s.calls.length = 0;
    await s.store.save();
    expect(s.calls).toEqual(['save all']);
    expect(s.api.save.mock.calls.at(-1)![0].expected_version).toBe(8);
  });

  it('counts a model as saved when only its answer was lost', async () => {
    const s = await loaded();
    s.api.update.mockImplementationOnce(async (step: string, picked) => {
      s.core.settings[step] = setting(picked);
      throw new TypeError('Failed to fetch');
    });
    s.store.choose('skill-split', gpt);
    s.store.setMode('all');
    await s.store.save();
    expect(s.store.getState()).toMatchObject({ failures: {}, drafts: {}, saved: { mode: 'all' } });
  });

  it('says nothing when only the answer of a stored switch was lost', async () => {
    const s = await loaded({ row: some });
    s.api.save.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    s.store.setMode('off');
    s.api.get.mockResolvedValueOnce({ ...off, version: 4 });
    await s.store.save();
    expect(s.store.getState()).toMatchObject({ saved: { mode: 'off', version: 4 }, saving: false, error: null });
  });
});

describe('when Save can be used', () => {
  const unsetAll = () => Object.fromEntries(SKILL_STEPS.map((x) => [x.step, unset(x.suggested)]));

  it('is not there before a change', async () => {
    expect(canSave(await loaded({ row: some }))).toBe(false);
  });

  it('takes chosen models while the team stays off', async () => {
    const s = await loaded({ row: { ...off, models: { ...models, model: missing } }, settings: unsetAll() });
    s.store.choose('skill-split', gpt);
    expect(canSave(s)).toBe(true);
  });

  it('waits for a missing model until the draft has one', async () => {
    const s = await loaded({ row: { ...off, models: { ...models, model: missing } }, settings: { ...steps(), 'skill-split': unset() } });
    s.store.setMode('some');
    s.store.toggleUser('u1', true);
    expect(canSave(s)).toBe(false);
    expect(view(s).footer).toEqual({ tone: '', key: 'sessionAnalysis.foot.missing' });
    s.store.choose('skill-split', gpt);
    expect(canSave(s)).toBe(true);
  });

  it('cannot switch on while the embedding model is missing', async () => {
    const s = await loaded({ row: { ...off, models: { ...models, embedding: missing } } });
    s.store.setMode('all');
    expect(canSave(s)).toBe(false);
  });

  it('takes one of two missing models while the team is on and the switch is not changed', async () => {
    const s = await loaded({ row: { ...some, models: { ...models, model: missing, judge: missing } }, settings: unsetAll() });
    s.store.choose('skill-split', gpt);
    expect(canSave(s)).toBe(true);
  });

  it.each([true, false])('takes a person out and off with a missing model, and lets nobody in (System Admin: %s)', async (systemAdmin) => {
    const s = await loaded({ row: { ...some, models: { ...models, pair: missing } }, systemAdmin });
    s.store.toggleUser('u2', false);
    expect(canSave(s)).toBe(true);
    s.store.toggleUser('u3', true);
    expect(canSave(s)).toBe(false);
    s.store.setMode('all');
    expect(canSave(s)).toBe(false);
    s.store.setMode('off');
    expect(canSave(s)).toBe(true);
  });

  it('takes "some" over "whole team" with a missing model', async () => {
    const s = await loaded({ row: { ...all, models: { ...models, pair: missing } } });
    s.store.setMode('some');
    s.store.toggleUser('u1', true);
    expect(canSave(s)).toBe(true);
  });

  it('saves a model alone while every member of the unchanged "some" has left', async () => {
    const s = await loaded({ row: { ...some, user_ids: ['gone'] } });
    expect(canSave(s)).toBe(false);
    s.store.choose('skill-split', gpt);
    expect(canSave(s)).toBe(true);
    expect(view(s).footer).toEqual({ tone: '', key: 'skillModels.foot.changed', values: { count: 1 } });
    await s.store.save();
    expect(s.calls).toEqual(['update skill-split', 'get']);
  });

  it('needs a member in "some"', async () => {
    const s = await loaded();
    s.store.setMode('some');
    expect(canSave(s)).toBe(false);
    expect(view(s).footer).toEqual({ tone: '', key: 'sessionAnalysis.foot.pickOne' });
  });
});

/** The text of the page as a person reads it, without the entries of the lists. */
const text = (s: Setup) => html(s).replace(/<option[\s\S]*?<\/option>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const modes = (s: Setup) => elements(s).filter((e) => e.type === 'button' && 'aria-pressed' in e.props);
const pressed = (s: Setup) => modes(s).map((e) => [e.props['aria-pressed'], !e.props.disabled]);
const boxes = (s: Setup) => elements(s).filter((e) => e.type === 'input' && e.props.type === 'checkbox');
const searchBox = (s: Setup) => elements(s).find((e) => e.type === 'input' && e.props.type === 'search')!;
const selects = (s: Setup) => (html(s).match(/<select/g) ?? []).length;
const buttonTexts = (s: Setup) => [...html(s).matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ''));
const saveControl = (s: Setup) => elements(s).find((e) => e.props.type === 'primary')!;

describe('the rendered page', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en-US');
  });

  it.each([true, false])('has the blocks in their order with one Save and no old switch (System Admin: %s)', async (systemAdmin) => {
    const s = await loaded({ row: some, systemAdmin });
    const out = html(s);
    const at = ['1. Who it is for', '2. Model for each step', 'Sessions of the people it is on for'].map((title) => out.indexOf(title));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[0]).toBeGreaterThan(-1);
    expect(buttonTexts(s).filter((b) => b === 'Save')).toHaveLength(1);
    expect(out).not.toContain('tea-switch');
  });

  it('shows the chosen mode, the members only in "some", and uses its controls', async () => {
    const s = await loaded();
    expect(pressed(s)).toEqual([[true, true], [false, true], [false, true]]);
    expect(boxes(s)).toHaveLength(0);
    modes(s)[1]!.props.onClick();
    expect(pressed(s)).toEqual([[false, true], [true, true], [false, true]]);
    expect(boxes(s).map((b) => b.props.checked)).toEqual([false, false, false]);
    expect(text(s)).toContain('0 of 3 selected');
    expect(text(s)).toContain('Choose at least one person.');
    boxes(s)[0]!.props.onChange({ target: { checked: true } });
    expect(text(s)).toContain('1 of 3 selected');
    searchBox(s).props.onChange({ target: { value: 'bob' } });
    expect(boxes(s)).toHaveLength(1);
    elements(s).find((e) => e.type === 'button' && e.props.children === 'Clear all')!.props.onClick();
    expect(s.store.getState().selected).toEqual([]);
    searchBox(s).props.onChange({ target: { value: '' } });
    boxes(s)[2]!.props.onChange({ target: { checked: true } });
    saveControl(s).props.onClick();
    await vi.waitFor(() => expect(text(s)).toContain('Saved.'));
    expect(s.api.save.mock.calls).toEqual([[{ team_id: 'A', mode: 'some', user_ids: ['u3'] }]]);
    expect(text(s)).toContain('On for 1 person');
  });

  it('takes no input while a save runs, at the test of the models and at the save of the switch', async () => {
    // One step keeps another model than the suggested one, so that the button of the suggested set stays.
    const s = await loaded({ row: some, settings: { ...steps(), 'skill-pair': setting({ model: 'claude-sonnet-5-6' }) } });
    const model = deferred<ReturnType<typeof setting>>();
    const team = deferred<typeof some>();
    s.api.update.mockReturnValueOnce(model.promise);
    s.api.save.mockReturnValueOnce(team.promise);
    /** Whether each control of the page is disabled. Each kind of control has to be there. */
    const disabled = () => {
      const button = (words: string) => elements(s).filter((e) => e.props.children === words);
      const controls = [modes(s), [searchBox(s)], button('Clear all'), boxes(s), button('Use the suggested set'), [saveControl(s)]];
      expect(controls.map((list) => list.length)).toEqual([3, 1, 1, members.length, 1, 1]);
      const lists = (html(s).match(/<select[^>]*>/g) ?? []).map((tag) => tag.includes('disabled=""'));
      expect(lists).toHaveLength(SKILL_STEPS.length);
      return [...controls.flat().map((e) => !!e.props.disabled), ...lists];
    };
    const change = () => {
      s.store.toggleUser('u3', true);
      s.store.choose('skill-split', gpt);
    };
    change();
    expect(disabled()).not.toContain(true);
    const running = s.store.save();
    expect(s.api.save).not.toHaveBeenCalled();
    expect(disabled()).not.toContain(false);
    model.resolve(setting(gpt));
    await vi.waitFor(() => expect(s.api.save).toHaveBeenCalled());
    expect(disabled()).not.toContain(false);
    team.resolve({ ...some, user_ids: ['u1', 'u2', 'u3'], version: 4 });
    await running;
    // Save waits for a change, so one is made before each control is read.
    s.store.toggleUser('u3', false);
    expect(disabled()).not.toContain(true);
  });

  it('gives a System Admin a select for each step, the suggested mark and the button of the suggested set', async () => {
    const s = await loaded({ settings: { ...steps(), 'skill-judge': unset() } });
    expect(selects(s)).toBe(SKILL_STEPS.length);
    expect(html(s)).toContain('claude-haiku-5-5 · g-anthropic-source (suggested)');
    elements(s).find((e) => e.props.children === 'Use the suggested set')!.props.onClick();
    expect(s.store.getState().drafts).toEqual({ 'skill-judge': choice('g-anthropic', 'claude-sonnet-5-6') });
    expect(s.calls).toEqual([]);
    expect(html(s)).not.toContain('Use the suggested set');
  });

  it('gives a team admin the state of each step, no select and no button of the suggested set', async () => {
    const s = await loaded({ systemAdmin: false, row: { ...off, models: { ...models, model: missing, judge: stopped('quota') } } });
    expect(selects(s)).toBe(0);
    expect(html(s)).not.toContain('Use the suggested set');
    const rows = [...html(s).matchAll(/<li class="_sa-model">([\s\S]*?)<\/li>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatch(/^Split sessions into tasks [\s\S]* Not set$/);
    expect(rows[1]).toMatch(/^Judge a skill use [\s\S]* No credit$/);
    expect(rows[2]).toMatch(/^Confirm repeated work [\s\S]* Ready$/);
    expect(text(s)).toContain('A model is missing, so it cannot be turned on yet. Ask a System Admin to choose it on this page.');
  });

  it('says that only a System Admin changes the models while none is missing', async () => {
    expect(text(await loaded({ systemAdmin: false }))).toContain('Only a System Admin can change the models.');
  });

  it.each([
    ['en-US', 'This choice is in use since', 'Sessions of the people it is on for', 'Only sessions that begin after a person is switched on are analysed.', 'On for 2 people'],
    ['zh-CN', '当前选择自', '已开启成员的会话', '只分析成员开启后开始的会话。', '已为 2 人开启'],
  ])('has the lines, the tag and the numbers in %s; off has no numbers and no time', async (lang, since, numbers, after, tag) => {
    await i18n.changeLanguage(lang);
    const on = text(await loaded({ row: some }));
    for (const words of [since, numbers, after, tag]) expect(on).toContain(words);
    const out = text(await loaded());
    expect(out).toContain(after);
    expect(out).not.toContain(since);
    expect(out).not.toContain(numbers);
    expect(text(await loaded({ row: { ...some, sessions: null } }))).not.toContain(numbers);
  });

  it.each([
    ['en-US', 'On for the whole team'],
    ['zh-CN', '已为全团队开启'],
  ])('tags the whole team in %s', async (lang, tag) => {
    await i18n.changeLanguage(lang);
    const s = await loaded({ row: all });
    expect(text(s)).toContain(tag);
    expect(boxes(s)).toHaveLength(0);
  });

  it.each([
    ['en-US', 'It cannot be turned on yet. Not set up or turned off:', 'Judge a skill use', 'A System Admin chooses the models of the steps on this page.'],
    ['zh-CN', '暂时无法开启。尚未配置或已停用：', '评判技能使用', '请系统管理员在本页面选择各步骤的模型。'],
  ])('names a missing model of a step in bold in %s', async (lang, start, name, end) => {
    await i18n.changeLanguage(lang);
    const s = await loaded({ row: { ...off, models: { ...models, judge: missing } } });
    expect(html(s)).toContain(`<b>${name}</b>`);
    expect(text(s)).toContain(start);
    expect(text(s)).toContain(end);
  });

  it.each([
    ['en-US', 'Write suggestions for a skill'],
    ['zh-CN', '为技能撰写修改建议'],
  ])('names the missing model of the suggestions, which "on" needs, in %s', async (lang, name) => {
    await i18n.changeLanguage(lang);
    const s = await loaded({ row: { ...off, models: { ...models, author: missing } }, settings: { ...steps(), 'skill-author': unset() } });
    expect(html(s)).toContain(`<b>${name}</b>`);
    s.store.setMode('all');
    expect(canSave(s)).toBe(false);
    s.store.choose('skill-author', gpt);
    expect(canSave(s)).toBe(true);
  });

  it('names in the box of a team that is off only the models that would still be missing after this Save', async () => {
    const s = await loaded({ row: { ...off, models: { ...models, model: missing, judge: missing } }, settings: { ...steps(), 'skill-split': unset(), 'skill-judge': unset() } });
    s.store.choose('skill-split', gpt);
    expect(html(s)).toContain('<b>Judge a skill use</b>');
    s.store.choose('skill-judge', gpt);
    expect(text(s)).not.toContain('It cannot be turned on yet.');
  });

  it('keeps the box of the pause of a team that is on until the models are saved', async () => {
    const s = await loaded({ row: { ...some, models: { ...models, judge: missing } }, settings: { ...steps(), 'skill-judge': unset() } });
    s.store.choose('skill-judge', gpt);
    expect(html(s)).toContain('<b>Judge a skill use</b>');
    expect(text(s)).toContain('No new session starts');
  });

  it('pauses a team that is on, and sends to "Model Provider" for the embedding model', async () => {
    const s = await loaded({ row: { ...some, models: { ...models, embedding: missing } } });
    expect(text(s)).toContain('Paused');
    expect(text(s)).toContain('No new session starts');
    expect(text(s)).toContain('A System Admin sets this on the Model Provider page.');
    expect(text(s)).toContain('Set on the Model Provider page.');
    expect(html(s)).toContain('href="/team/model-provider"');
  });

  it('shows a stopped model with its times, and a stopped step points to this page', async () => {
    const s = await loaded({ row: { ...some, models: { ...models, embedding: stopped('auth'), judge: stopped('not_found') } } });
    const out = text(s);
    expect(out).toContain('Paused since');
    expect(out).toContain('A System Admin chooses another model on this page, or checks the address on the Model Provider page.');
    expect(out).toContain('The key is refused. A System Admin corrects it on the Model Provider page.');
    expect(out).toContain('The server tries again with the next session, not before');
  });

  it('allows only "off" while the server has the feature off', async () => {
    const s = await loaded({ row: { ...some, server_enabled: false, sessions: null } });
    expect(pressed(s).map(([, usable]) => usable)).toEqual([true, false, false]);
    expect(boxes(s).every((b) => b.props.disabled)).toBe(true);
    expect(text(s)).toContain('The server has this feature turned off.');
  });

  it('shows the failure at its step and on the line of Save', async () => {
    const s = await loaded();
    s.api.update.mockRejectedValueOnce(refusal('SKILL_JUDGE_REJECTED: auth'));
    s.store.choose('skill-split', gpt);
    s.store.setMode('all');
    await s.store.save();
    expect(html(s)).toContain('role="alert"');
    expect(text(s)).toContain('The test call failed: the source refused the key. This step was not saved and still uses claude-haiku-5-5.');
    expect(text(s)).toContain('0 steps saved, 1 not saved. Who it is for was not saved. See the red text.');
  });

  it('says that the models are saved when the switch failed after them', async () => {
    const s = await loaded();
    s.api.save.mockRejectedValueOnce(refusal('WRITE_CONFLICT: version differs'));
    s.store.choose('skill-split', gpt);
    s.store.setMode('all');
    await s.store.save();
    expect(text(s)).toContain('Somebody else changed this setting, so your change was not saved.');
    expect(text(s)).toContain('The models are saved. Who it is for was not saved.');
  });

  it('writes a time with day, month, year and time in the language of the page', () => {
    expect(formatTime('2026-12-30T07:05:00.000Z', 'en-US', 'UTC')).toMatch(/^Dec 30, 2026, 7:05\sAM$/);
    expect(formatTime('2026-12-30T07:05:00.000Z', 'zh-CN', 'UTC')).toBe('2026年12月30日 07:05');
  });
});

describe('the models in the view', () => {
  it('lists the steps in the order of the list, then the embedding model, then a model that the page does not know', async () => {
    const s = await loaded({ row: { ...off, models: { extra: ready, embedding: ready, author: ready, group: ready, pair: ready, judge: ready, model: ready } } });
    expect(view(s).models.map((r) => [r.key, r.name])).toEqual([
      ['model', 'skillModels.step.skill-split.name'],
      ['judge', 'skillModels.step.skill-judge.name'],
      ['pair', 'skillModels.step.skill-pair.name'],
      ['group', 'skillModels.step.skill-group.name'],
      ['author', 'skillModels.step.skill-author.name'],
      ['embedding', 'sessionAnalysis.model.embedding.name'],
      ['extra', 'sessionAnalysis.model.other.name'],
    ]);
  });

  it.each(['auth', 'quota', 'rate_limit', 'limited', 'unreachable', 'level_refused', 'not_found'])('has a word and a sentence for %s', async (problem) => {
    const s = await loaded({ row: { ...some, models: { pair: stopped(problem), embedding: stopped(problem) } } });
    for (const row of view(s).models) {
      expect(row.tag).toEqual({ tone: 'bad', key: `sessionAnalysis.tag.${problem}` });
      for (const bundle of [en, zh]) expect([bundle[row.tag.key], bundle[row.problem!]]).toEqual([expect.any(String), expect.any(String)]);
    }
  });

  it.each([null, 'a_word_of_a_later_server'])('says only that the model cannot be used for %s', async (problem) => {
    const [row] = view(await loaded({ row: { ...some, models: { pair: stopped(problem) } } })).models;
    expect(row!.tag.key).toBe('sessionAnalysis.tag.stopped');
    expect(en[row!.problem!]).toBe('This model cannot be used now.');
  });
});

describe('a new step', () => {
  it('is one entry of the list: a sixth row and read, and it counts for a missing model', async () => {
    SKILL_STEPS.push({ step: 'skill-new', model: 'new', suggested: 'claude-haiku-5-5' });
    try {
      const s = setup({ ...off, models: { ...models, new: missing } }, { ...steps(), 'skill-new': unset() });
      await s.store.load('A', true);
      expect(s.api.setting).toHaveBeenCalledTimes(6);
      expect(selects(s)).toBe(6);
      expect(html(s)).toContain('id="skill-model-skill-new"');
      s.store.setMode('all');
      expect(canSave(s)).toBe(false);
      s.store.choose('skill-new', gpt);
      expect(canSave(s)).toBe(true);
    } finally {
      SKILL_STEPS.pop();
    }
  });
});

describe('the menu entry', () => {
  it('is seen by who sees the history of the team, so by no member and no reviewer', () => {
    const ctx = { userRole: 'admin' as const, isSystemAdmin: false, analyticsVisible: false };
    expect(coreVisible('session_analysis', { ...ctx, historyVisible: true })).toBe(true);
    expect(coreVisible('session_analysis', { ...ctx, userRole: 'member', historyVisible: false })).toBe(false);
  });
});

describe('page texts', () => {
  const page = ['index.tsx', 'SessionAnalysisView.tsx', 'components/SkillModelsCard.tsx', 'lib/store.ts', 'lib/skill-models.ts']
    .map((f) => readFileSync(join(__dirname, '../../web/src/pages/SessionAnalysisPage', f), 'utf8'))
    .join('\n');
  const literal = [...page.matchAll(/['"`]((?:sessionAnalysis|skillModels)\.[A-Za-z0-9_.-]*[A-Za-z0-9_])['"`]/g)].map((m) => m[1]!);
  const problems = ['auth', 'quota', 'rate_limit', 'limited', 'unreachable', 'level_refused', 'not_found', 'stopped'];
  /** The keys that the code builds from a word. */
  const built = (prefix: string, words: string[]) => words.map((word) => `${prefix}${word}`);
  const used = [...new Set([
    ...literal,
    ...SKILL_STEPS.flatMap((s) => [`skillModels.step.${s.step}.name`, `skillModels.step.${s.step}.what`]),
    ...built('skillModels.problem.', ['source_missing', 'source_off', 'model_missing', 'quota', 'auth', 'rate_limit', 'level_refused', 'not_found', 'unreachable', 'limited', 'unknown']),
    ...built('skillModels.fail.', ['auth', 'quota_exhausted', 'rate_limit', 'timeout', 'level_refused', 'bad_request', 'bad_form', 'other']),
    ...built('skillModels.error.', ['SOURCE_NOT_FOUND', 'SOURCE_DISABLED', 'SOURCE_MODEL_NOT_FOUND', 'DECISION_PROVIDER_NOT_CONFIGURED', 'other']),
    ...built('sessionAnalysis.tag.', [...problems, 'ready', 'notSet']),
    ...built('sessionAnalysis.problem.', [...problems, 'level_refusedStep', 'not_foundStep']),
    ...built('sessionAnalysis.status.', ['off', 'paused', 'all', 'someOne', 'someMany']),
    ...built('sessionAnalysis.mode.', ['off', 'some', 'all']),
    ...built('sessionAnalysis.box.', ['missingOff', 'missingOn', 'missingOffOther', 'missingOnOther']),
    ...built('sessionAnalysis.sessions.', ['done', 'waiting', 'failed']),
    ...built('sessionAnalysis.error.', ['conflict', 'modelMissing', 'other']),
    'sessionAnalysis.model.embedding.name', 'sessionAnalysis.model.embedding.what', 'sessionAnalysis.model.other.name',
  ])];
  const own = (bundle: Record<string, string>) => Object.keys(bundle).filter((k) => /^(sessionAnalysis|skillModels)\./.test(k)).sort();

  it.each([
    ['en-US', en],
    ['zh-CN', zh],
  ])('has every text of the page in %s', (_lang, bundle) => {
    const shared = ['menu.session_analysis', 'menu.desc.session_analysis', 'teamSwitch.search', 'teamSwitch.count', 'teamSwitch.clear'];
    expect([...used, ...shared].filter((k) => !bundle[k])).toEqual([]);
  });

  it('has the same keys in both languages, and none that is not used', () => {
    expect(own(zh)).toEqual(own(en));
    expect(own(en).filter((k) => !used.includes(k))).toEqual([]);
  });

  it('sends nobody to "Model Provider" for the model of a step', () => {
    for (const [bundle, name] of [[en, 'Model Provider'], [zh, '模型供应商']] as const) {
      const steps = Object.entries(bundle).filter(([k]) => k.startsWith('skillModels.'));
      expect(steps.filter(([, v]) => v.includes(name) || /card|table|卡片|下表/.test(v))).toEqual([]);
    }
  });
});
