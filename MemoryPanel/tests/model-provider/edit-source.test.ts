/** Editing a model source on the Model Provider page: the button, the filled form, what is saved and the error on a row. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, any>;

// There is no DOM: the state of the components is kept here, so that a new static render shows what a click changed.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], next: 0 }));
vi.mock('../../web/node_modules/react', async (original) => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    const at = hooks.next++;
    if (!(at in hooks.slots)) hooks.slots[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    const set = (value: unknown) => {
      hooks.slots[at] = typeof value === 'function' ? (value as (old: unknown) => unknown)(hooks.slots[at]) : value;
    };
    return [hooks.slots[at], set];
  },
  useEffect: (effect: () => unknown) => void effect(),
}));
vi.mock('../../web/node_modules/react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const seen = vi.hoisted(() => ({ nodes: [] as { type: string; props: Record<string, any> }[] }));
vi.mock('../../web/node_modules/tea-component', () => {
  const stub = (type: string) => (props: Props) => {
    seen.nodes.push({ type, props });
    return (props.operation ?? null) === null ? (props.children ?? null) : [props.operation, props.children];
  };
  return {
    Alert: stub('Alert'),
    Button: stub('Button'),
    Card: Object.assign(stub('Card'), { Body: stub('CardBody') }),
    Checkbox: stub('Checkbox'),
    Input: Object.assign(stub('Input'), { Password: stub('Password') }),
    Modal: Object.assign(stub('Modal'), { Body: stub('ModalBody'), Footer: stub('ModalFooter') }),
    Select: stub('Select'),
    StatusTip: stub('StatusTip'),
    Switch: stub('Switch'),
    Tag: stub('Tag'),
  };
});

const api = vi.hoisted(() => ({
  update: vi.fn(),
  create: vi.fn(),
  refresh: vi.fn(),
  suggestSourceName: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('../../web/src/lib/api/model-providers', () => ({ modelProvidersApi: api }));
vi.mock('../../web/src/lib/tea-bridge', () => ({ tea: { notify: { success: vi.fn(), error: vi.fn() } } }));

const viewer = vi.hoisted(() => ({ admin: true }));
const page = vi.hoisted(() => ({ groups: [] as unknown[], reload: vi.fn() }));
vi.mock('../../web/src/stores/auth', () => ({ useAuthStore: () => ({ auth: { user: {}, isAdmin: viewer.admin } }) }));
vi.mock('../../web/src/services', () => ({ isGlobalAdmin: () => viewer.admin }));
vi.mock('../../web/src/pages/ModelProviderPage/use-provider-groups', () => ({
  useProviderGroups: () => ({ groups: page.groups, loading: false, error: null, takenNames: () => new Set(['team-source']), reload: page.reload }),
}));
vi.mock('../../web/src/pages/ModelProviderPage/components/ProviderCard', () => ({ ProviderCard: () => null }));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

import { ApiError } from '../../web/src/lib/api/base';
import { ModelProviderPage } from '../../web/src/pages/ModelProviderPage';

const source = {
  group_id: 'group-1',
  group_type: 'custom',
  name: 'team-source',
  source_name: 'team-source',
  source_provider: 'deepseek',
  source_formats: ['openai-chat', 'openai-responses'],
  source_models: [],
  source_models_fetched_at: null,
  source_models_error: null as string | null,
  mode: 'custom_unified',
  base_url: 'https://models.example.com/v1',
  api_key_configured: true,
  enabled: true,
  source_enabled: true,
  version: 7,
};

let out = '';
function render() {
  hooks.next = 0;
  seen.nodes.length = 0;
  out = renderToStaticMarkup(createElement(ModelProviderPage));
}

const all = (type: string) => seen.nodes.filter((node) => node.type === type).map((node) => node.props);
const button = (label: string) => all('Button').find((props) => props.children === label);
const modal = () => all('Modal')[0];
const inForm = (type: string) => {
  const props = all(type)[0];
  if (!props) throw new Error(`the form has no ${type}`);
  return props;
};
/** The text inputs of the form, in their order: the base URL, then the source name. */
const inputs = () => all('Input');

function open(group: Partial<typeof source> = {}) {
  page.groups = [{ ...source, ...group }];
  render();
  const edit = button('providerCard.edit');
  if (!edit) throw new Error('the row has no Edit button');
  edit.onClick();
  render();
}

async function save() {
  render();
  button('modelProvider.save')!.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  render();
}

const sent = () => api.update.mock.calls[0]![0] as Record<string, unknown>;
const refusal = (code: string) => new ApiError(409, 'Conflict', '', { rawMessage: `${code}: refused` });

beforeEach(() => {
  hooks.slots.length = 0;
  viewer.admin = true;
  page.groups = [source];
  vi.clearAllMocks();
  api.update.mockResolvedValue(source);
  api.refresh.mockResolvedValue(source);
  api.suggestSourceName.mockResolvedValue('proposed-name');
});

describe('the Edit button of a source', () => {
  it('is there for a System Admin only', () => {
    render();
    expect(button('providerCard.edit')).toBeDefined();
    viewer.admin = false;
    render();
    expect(button('providerCard.edit')).toBeUndefined();
  });
});

describe('the edit form', () => {
  it('is filled from the source, with an empty key field and a locked name', () => {
    open();
    expect(modal()!.caption).toBe('modelProvider.edit.title');
    expect(inForm('Select').value).toBe('deepseek');
    expect(inputs()[0]!.value).toBe('https://models.example.com/v1');
    expect(all('Checkbox').map((box) => box.value)).toEqual([false, true, true]);
    expect(inForm('Password').value).toBe('');
    expect(inputs()[1]).toMatchObject({ value: 'team-source', readonly: true });
    expect(out).toContain('providerCard.keyKeep');
    expect(button('modelProvider.save')!.disabled).toBe(false);
    expect(api.suggestSourceName).not.toHaveBeenCalled();
  });

  it('sends no key property when the key field stays empty, and no field that the form does not have', async () => {
    open();
    await save();
    expect(sent()).toStrictEqual({
      group_id: 'group-1',
      expected_version: 7,
      base_url: 'https://models.example.com/v1',
      source_formats: ['openai-chat', 'openai-responses'],
    });
  });

  it('sends a typed key', async () => {
    open();
    inForm('Password').onChange('  new-test-key ');
    await save();
    expect(sent().api_key).toBe('new-test-key');
  });

  it('saves a new URL, reads the models of the same source, then reloads the page', async () => {
    const steps: string[] = [];
    api.update.mockImplementation(async () => (steps.push('update'), source));
    api.refresh.mockImplementation(async (id: string) => void steps.push(`refresh ${id}`));
    page.reload.mockImplementation(async () => void steps.push('reload'));
    open();
    inputs()[0]!.onChange('https://other.example.com/v1');
    render();
    inForm('Password').onChange('new-test-key');
    await save();
    expect(sent().base_url).toBe('https://other.example.com/v1');
    expect(steps).toEqual(['update', 'refresh group-1', 'reload']);
    expect(modal()).toBeUndefined();
  });

  it('does not send a stored provider without a preset that nobody changed', async () => {
    open({ source_provider: 'house-provider' });
    expect(inForm('Select').value).toBe('custom');
    // Choosing the shown entry again is no change.
    inForm('Select').onChange('custom');
    await save();
    expect(sent()).not.toHaveProperty('source_provider');
    expect(sent().base_url).toBe('https://models.example.com/v1');
  });

  it('sends a provider that the person changed', async () => {
    open({ source_provider: 'house-provider' });
    inForm('Select').onChange('openai');
    render();
    inForm('Password').onChange('new-test-key');
    await save();
    expect(sent()).toMatchObject({ source_provider: 'openai', base_url: 'https://api.openai.com/v1' });
  });

  it('stays open with the typed values after a refused save', async () => {
    api.update.mockRejectedValue(refusal('SOURCE_BASE_URL_INVALID'));
    open();
    inputs()[0]!.onChange('https://other.example.com/v1');
    render();
    inForm('Password').onChange('new-test-key');
    await save();
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(inputs()[0]!.value).toBe('https://other.example.com/v1');
    expect(page.reload).not.toHaveBeenCalled();
  });

  it.each(['WRITE_CONFLICT', 'GROUP_NOT_FOUND'])('closes and reloads the page on %s, so that no newer version is saved over', async (code) => {
    api.update.mockRejectedValue(refusal(code));
    open();
    await save();
    expect(modal()).toBeUndefined();
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(api.refresh).not.toHaveBeenCalled();
  });
});

describe('the key of a source and its address', () => {
  const saveOff = () => button('modelProvider.save')!.disabled;

  it('asks for the key of a new host before it can save', async () => {
    open();
    inputs()[0]!.onChange('https://other.example.com/v1');
    render();
    expect(out).toContain('providerCard.keyNewAddress');
    expect(out).not.toContain('providerCard.keyKeep');
    expect(saveOff()).toBe(true);
    inForm('Password').onChange('new-test-key');
    render();
    expect(saveOff()).toBe(false);
    await save();
    expect(sent()).toMatchObject({ base_url: 'https://other.example.com/v1', api_key: 'new-test-key' });
  });

  it('keeps the saved key for another path of the same origin', async () => {
    open();
    inputs()[0]!.onChange('https://models.example.com/v2');
    render();
    expect(out).toContain('providerCard.keyKeep');
    await save();
    expect(sent()).not.toHaveProperty('api_key');
    expect(sent().base_url).toBe('https://models.example.com/v2');
  });

  it('asks for a key when the provider preset moves the address to another host', () => {
    open();
    inForm('Select').onChange('openai');
    render();
    expect(out).toContain('providerCard.keyNewAddress');
    expect(saveOff()).toBe(true);
  });

  it('asks for no key when the source has no saved key', () => {
    open({ api_key_configured: false });
    inputs()[0]!.onChange('https://other.example.com/v1');
    render();
    expect(out).not.toContain('providerCard.keyNewAddress');
    expect(saveOff()).toBe(false);
  });
});

describe('a row of the table', () => {
  it.each([true, false])('shows the stored error of the model list (System Admin: %s)', (admin) => {
    viewer.admin = admin;
    page.groups = [{ ...source, source_models_error: 'the provider answered 401' }];
    render();
    expect(out).toContain('modelProvider.form.lastError');
    expect(out).toContain('the provider answered 401');
  });

  it('shows no error when none is stored', () => {
    render();
    expect(out).not.toContain('modelProvider.form.lastError');
  });
});
