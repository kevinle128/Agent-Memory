/** The drawer of the decision and embedding cards: the saved key belongs to the origin of the saved address. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, any>;

// There is no DOM: the state is kept here and an effect runs one time, as after a first mount.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], next: 0, effects: 0, ran: 0 }));
vi.mock('../../web/node_modules/react', async (original) => ({
  ...(await original<object>()),
  useState: (initial: unknown) => {
    const at = hooks.next++;
    if (!(at in hooks.slots)) hooks.slots[at] = initial;
    const set = (value: unknown) => void (hooks.slots[at] = value);
    return [hooks.slots[at], set];
  },
  useEffect: (effect: () => unknown) => {
    if (hooks.effects++ >= hooks.ran) {
      hooks.ran++;
      void effect();
    }
  },
}));
vi.mock('../../web/node_modules/react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const seen = vi.hoisted(() => ({ nodes: [] as { type: string; props: Record<string, any> }[] }));
vi.mock('../../web/node_modules/tea-component', () => {
  const stub = (type: string) => (props: Props) => {
    seen.nodes.push({ type, props });
    return [props.footer ?? null, props.children ?? null];
  };
  return {
    Alert: stub('Alert'),
    Button: stub('Button'),
    Drawer: stub('Drawer'),
    Form: Object.assign(stub('Form'), { Item: stub('FormItem') }),
    Input: Object.assign(stub('Input'), { Password: stub('Password') }),
    InputNumber: stub('InputNumber'),
    Select: stub('Select'),
    StatusTip: stub('StatusTip'),
  };
});

const saved = vi.hoisted(() => ({
  configured: true,
  enabled: true,
  provider: 'openai',
  endpoint: 'https://models.example.com/v1',
  model: 'example-model',
  dimensions: 3,
  version: 4,
}));
const api = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), create: vi.fn() }));
vi.mock('../../web/src/lib/api/embedding-provider', () => ({ embeddingProviderApi: api }));
vi.mock('../../web/src/lib/api/decision-provider', () => ({ decisionProviderApi: api }));
vi.mock('../../web/src/lib/tea-bridge', () => ({ tea: { notify: { success: vi.fn(), error: vi.fn() } } }));

vi.hoisted(() => {
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, localStorage: storage, sessionStorage: storage });
});

import { ProviderCard } from '../../web/src/pages/ModelProviderPage/components/ProviderCard';


let kind: 'embedding' | 'decision' = 'embedding';
function render() {
  hooks.next = 0;
  hooks.effects = 0;
  seen.nodes.length = 0;
  renderToStaticMarkup(createElement(ProviderCard, { kind, readOnly: false }));
}

const all = (type: string) => seen.nodes.filter((node) => node.type === type).map((node) => node.props);
const button = (label: string) => all('Button').find((props) => props.children === label)!;
const keyItem = () => all('FormItem').find((props) => props.label === 'providerCard.apiKey')!;
const saveOff = () => button('providerCard.save').disabled;

async function open(next: typeof kind) {
  kind = next;
  render();
  await Promise.resolve();
  render();
  button('providerCard.edit').onClick();
  render();
}

function type(node: 'Input' | 'Password', value: string) {
  all(node)[0]!.onChange(value);
  render();
}

beforeEach(() => {
  hooks.slots.length = 0;
  hooks.ran = 0;
  vi.clearAllMocks();
  api.get.mockResolvedValue(saved);
  api.update.mockResolvedValue(saved);
});

describe('the embedding drawer', () => {
  it('asks for the key of a new host before it can save', async () => {
    await open('embedding');
    expect(keyItem()).toMatchObject({ required: false, extra: 'providerCard.keyKeep' });
    type('Input', 'https://other.example.com/v1');
    expect(keyItem()).toMatchObject({ required: true, extra: 'providerCard.keyNewAddress' });
    expect(saveOff()).toBe(true);
    type('Password', ' new-test-key ');
    expect(saveOff()).toBe(false);
    button('providerCard.save').onClick();
    expect(api.update).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'https://other.example.com/v1', api_key: 'new-test-key' }));
  });

  it('keeps the saved key for another path of the same origin', async () => {
    await open('embedding');
    type('Input', 'https://models.example.com/v2');
    expect(keyItem()).toMatchObject({ required: false, extra: 'providerCard.keyKeep' });
    button('providerCard.save').onClick();
    expect(api.update.mock.calls[0]![0]).not.toHaveProperty('api_key');
  });
});

describe('the decision drawer', () => {
  it('asks for the key of a new host before it can save', async () => {
    await open('decision');
    type('Input', 'https://other.example.com/v1');
    expect(keyItem()).toMatchObject({ required: true, extra: 'providerCard.keyNewAddress' });
    expect(saveOff()).toBe(true);
  });
});
