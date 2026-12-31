/** A source can name its models with a prefix, as `maker/model`. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderGroup } from '../../web/src/lib/api/model-providers';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import { i18n } from './i18n-test-support';
import { elements, html, setting, setup, steps, unset, type Setup } from './page-test-support';

vi.mock('../../web/node_modules/react-i18next', async (original) => (await import('./i18n-test-support')).translated(original));

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-6';
const OPUS = 'claude-opus-5-6';
const BUTTON = 'Use the suggested set';
const SUGGESTED: Record<string, string> = {
  'skill-split': HAIKU,
  'skill-judge': SONNET,
  'skill-pair': HAIKU,
  'skill-group': HAIKU,
  'skill-author': OPUS,
};

const source = (group_id: string, ...ids: string[]) =>
  ({
    group_id,
    mode: 'custom_unified',
    source_name: `${group_id}-source`,
    enabled: true,
    source_enabled: true,
    source_models: ids.map((id) => ({ id, display_name: id, enabled: true, available: true })),
  }) as ProviderGroup;

const unsetAll = () => Object.fromEntries(Object.entries(SUGGESTED).map(([step, model]) => [step, unset(model)]));
const choice = (source_group_id: string, model: string) => ({ source_group_id, model });
/** The suggested model of each step at one source, with `prefix` in front of its id. */
const all = (group: string, prefix = '') =>
  Object.fromEntries(Object.entries(SUGGESTED).map(([step, model]) => [step, choice(group, prefix + model)]));

async function page(sources: ProviderGroup[], settings = unsetAll(), systemAdmin = true) {
  const s = setup(undefined, settings);
  s.api.sources.mockResolvedValue(sources);
  await s.store.load('A', systemAdmin);
  return s;
}

const press = (s: Setup) => elements(s).find((e) => e.props.children === BUTTON)!.props.onClick();
const marked = (s: Setup, step: string) => {
  const select = new RegExp(`<select[^>]*id="skill-model-${step}"[^>]*>[\\s\\S]*?</select>`).exec(html(s))![0];
  return [...select.matchAll(/>([^<]*) \(suggested\)<\/option>/g)].map((m) => m[1]);
};
const line = (names: string) => `No source offers the suggested models: ${names}.`;

afterEach(async () => {
  await i18n.changeLanguage('en-US');
});

describe('a suggested model that a source names with a prefix', () => {
  it('is offered: the button is there, the drafts and the save hold the full id, and the marks are right', async () => {
    const s = await page([source('g-router', `anthropic/${HAIKU}`, `anthropic/${SONNET}`, `anthropic/${OPUS}`)]);
    expect(html(s)).toContain(BUTTON);
    expect(marked(s, 'skill-split')).toEqual([`anthropic/${HAIKU} · g-router-source`]);
    expect(marked(s, 'skill-judge')).toEqual([`anthropic/${SONNET} · g-router-source`]);
    expect(marked(s, 'skill-author')).toEqual([`anthropic/${OPUS} · g-router-source`]);
    press(s);
    const wanted = all('g-router', 'anthropic/');
    expect(s.store.getState().drafts).toEqual(wanted);
    await s.store.save();
    expect(Object.fromEntries(s.api.update.mock.calls)).toEqual(wanted);
  });

  it('gives way to the exact id of the same source, which alone is marked', async () => {
    const s = await page([source('g-both', `anthropic/${HAIKU}`, HAIKU, `anthropic/${SONNET}`, SONNET, `anthropic/${OPUS}`, OPUS)]);
    expect(marked(s, 'skill-split')).toEqual([`${HAIKU} · g-both-source`]);
    press(s);
    expect(s.store.getState().drafts).toEqual(all('g-both'));
  });

  it('is the first one in the list of the source when several ids fit', async () => {
    const s = await page([source('g-router', `one/${HAIKU}`, `two/${HAIKU}`)]);
    expect(marked(s, 'skill-split')).toEqual([`one/${HAIKU} · g-router-source`]);
    press(s);
    expect(s.store.getState().drafts['skill-split']).toEqual(choice('g-router', `one/${HAIKU}`));
  });

  it('stays at the present source of the step, although another source has the exact id', async () => {
    const settings = {
      ...steps(),
      'skill-judge': setting({ source_group_id: 'g-router', model: 'anthropic/other-model' }),
    };
    const s = await page([source('g-plain', SONNET), source('g-router', `anthropic/${SONNET}`, 'anthropic/other-model')], settings);
    press(s);
    expect(s.store.getState().drafts).toEqual({ 'skill-judge': choice('g-router', `anthropic/${SONNET}`) });
  });

  it('loses to the exact id of a later source when the step has no present source', async () => {
    const s = await page([source('g-router', `anthropic/${HAIKU}`), source('g-plain', HAIKU)]);
    press(s);
    expect(s.store.getState().drafts['skill-split']).toEqual(choice('g-plain', HAIKU));
    expect(marked(s, 'skill-split')).toEqual([`anthropic/${HAIKU} · g-router-source`, `${HAIKU} · g-plain-source`]);
  });

  it('does not fit an id that only ends in the same letters', async () => {
    const s = await page([source('g-near', `x-${HAIKU}`, `anthropic/${HAIKU}:batch`, `anthropic/x-${HAIKU}`)]);
    expect(html(s)).not.toContain(BUTTON);
    expect(marked(s, 'skill-split')).toEqual([]);
    expect(html(s)).toContain(line(`${HAIKU}, ${SONNET}, ${OPUS}`));
  });

  it('gives no draft and no line when a step shows it already', async () => {
    const settings = Object.fromEntries(
      Object.entries(SUGGESTED).map(([step, model]) => [step, setting({ source_group_id: 'g-router', model: `anthropic/${model}` })]),
    );
    const s = await page([source('g-router', `anthropic/${HAIKU}`, `anthropic/${SONNET}`, `anthropic/${OPUS}`)], settings);
    expect(html(s)).not.toContain(BUTTON);
    expect(html(s)).not.toContain('No source offers');
  });
});

describe('a suggested model that no source offers', () => {
  it.each([
    ['en-US', line(`${HAIKU}, ${SONNET}, ${OPUS}`), enUS],
    ['zh-CN', `没有来源提供建议的模型：${HAIKU}, ${SONNET}, ${OPUS}。`, zhCN],
  ])('is named once in one line at the place of the button, in %s', async (lang, text, texts) => {
    await i18n.changeLanguage(lang);
    const s = await page([source('g-other', 'gpt-example')]);
    expect(html(s).split(text)).toHaveLength(2);
    expect(html(s)).not.toContain((texts as Record<string, string>)['sessionAnalysis.models.useSuggested']);
  });

  it('is not said to a person who is no System Admin, who also gets no button', async () => {
    for (const sources of [[source('g-other', 'gpt-example')], [source('g-router', `anthropic/${HAIKU}`)]]) {
      const s = await page(sources, unsetAll(), false);
      expect(html(s)).not.toContain('No source offers');
      expect(html(s)).not.toContain(BUTTON);
    }
  });

  it('leaves the button for the models that are offered, which alone are filled', async () => {
    const s = await page([source('g-router', `anthropic/${HAIKU}`)]);
    expect(html(s)).not.toContain('No source offers');
    press(s);
    expect(Object.keys(s.store.getState().drafts)).toEqual(['skill-split', 'skill-pair', 'skill-group']);
    expect(html(s)).toContain(line(`${SONNET}, ${OPUS}`));
  });
});
