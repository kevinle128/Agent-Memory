import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';
import type { LangfuseSaveBody, LangfuseTestBody, TeamLangfuse } from '../../web/src/lib/api/team-langfuse';
import { createLangfuseStore, formRules } from '../../web/src/pages/LangfusePage/lib/store';

const off: TeamLangfuse = {
  configured: false,
  enabled: false,
  host: '',
  public_key: '',
  project_name: '',
  version: null,
};
const on: TeamLangfuse = {
  configured: true,
  enabled: true,
  host: 'https://langfuse.test',
  public_key: 'pk-lf-1',
  project_name: 'agent-memory',
  version: 3,
};

const refusal = (message: string) => Object.assign(new Error(message), { rawMessage: message });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

function setup(row: TeamLangfuse = off) {
  const api = {
    get: vi.fn(async (_teamId: string) => row),
    test: vi.fn(async (_body: LangfuseTestBody) => ({ project_name: 'agent-memory' })),
    save: vi.fn(async (body: LangfuseSaveBody) =>
      body.enabled ? { ...on, host: body.host, public_key: body.public_key, version: 4 } : { ...on, enabled: false, version: 4 },
    ),
  };
  const store = createLangfuseStore(api);
  const rules = () => formRules(store.getState());
  const type = () => store.edit({ on: true, host: ' https://langfuse.test ', publicKey: 'pk-lf-1', secret: 'sk-lf-1' });
  return { api, store, rules, type };
}

describe('the Langfuse connection of a team', () => {
  it('shows the saved connection, without a secret', async () => {
    const { store, rules } = setup(on);
    await store.load('A');
    expect(store.getState().form).toEqual({ on: true, host: on.host, publicKey: 'pk-lf-1', secret: '' });
    expect(rules()).toEqual({ keep: true, canTest: true, canSave: false, hint: null, secretHelp: 'keep' });
  });

  it('asks for address, public key and secret key before a test', async () => {
    const { store, rules } = setup();
    await store.load('A');
    store.edit({ on: true });
    store.edit({ host: 'https://langfuse.test', publicKey: 'pk-lf-1' });
    expect(rules()).toMatchObject({ canTest: false, secretHelp: 'new' });
    store.edit({ secret: 'sk-lf-1' });
    expect(rules()).toMatchObject({ canTest: true, canSave: false, hint: 'test' });
  });

  it('saves only after a passed test of the present values, then empties the secret', async () => {
    const { api, store, rules, type } = setup();
    await store.load('A');
    type();
    await store.save();
    expect(api.save).not.toHaveBeenCalled();
    await store.test();
    expect(api.test).toHaveBeenCalledWith({
      team_id: 'A',
      host: 'https://langfuse.test',
      public_key: 'pk-lf-1',
      secret_key: 'sk-lf-1',
    });
    expect(store.getState().result).toEqual({ kind: 'connected', project: 'agent-memory' });
    expect(rules()).toMatchObject({ canSave: true, hint: null });
    await store.save();
    expect(api.save).toHaveBeenCalledWith({
      team_id: 'A',
      enabled: true,
      host: 'https://langfuse.test',
      public_key: 'pk-lf-1',
      secret_key: 'sk-lf-1',
    });
    expect(store.getState().form.secret).toBe('');
    expect(store.getState().saved?.version).toBe(4);
    expect(store.getState().result).toEqual({ kind: 'saved' });
    expect(rules().canSave).toBe(false);
  });

  it('clears the test when a field changes', async () => {
    const { store, rules, type } = setup();
    await store.load('A');
    type();
    await store.test();
    store.edit({ publicKey: 'pk-lf-2' });
    expect(store.getState().result).toBeNull();
    expect(rules()).toMatchObject({ canSave: false, hint: 'test' });
  });

  it('drops the answer of a test when a field changed while it ran', async () => {
    const { api, store, rules, type } = setup();
    await store.load('A');
    type();
    const wait = deferred<{ project_name: string }>();
    api.test.mockReturnValueOnce(wait.promise);
    const running = store.test();
    expect(store.getState().testing).toBe(true);
    store.edit({ secret: 'sk-lf-other' });
    wait.resolve({ project_name: 'agent-memory' });
    await running;
    expect(store.getState()).toMatchObject({ testing: false, result: null });
    expect(rules().canSave).toBe(false);
  });

  it('keeps the saved secret only while address and public key are the saved ones', async () => {
    const { api, store, rules } = setup({ ...on, enabled: false });
    await store.load('A');
    store.edit({ on: true });
    await store.test();
    expect(api.test).toHaveBeenCalledWith({ team_id: 'A', host: on.host, public_key: 'pk-lf-1' });
    await store.save();
    expect(api.save).toHaveBeenCalledWith({
      team_id: 'A',
      enabled: true,
      host: on.host,
      public_key: 'pk-lf-1',
      expected_version: 3,
    });
    store.edit({ host: 'https://other.test' });
    expect(rules()).toMatchObject({ keep: false, canTest: false, secretHelp: 'changed' });
  });

  it('turns off without a test', async () => {
    const { api, store, rules } = setup(on);
    await store.load('A');
    store.edit({ on: false });
    expect(rules()).toMatchObject({ canSave: true, hint: 'turnOff' });
    await store.save();
    expect(api.save).toHaveBeenCalledWith({ team_id: 'A', enabled: false, expected_version: 3 });
    expect(store.getState().saved?.enabled).toBe(false);
    expect(store.getState().result).toBeNull();
    expect(api.test).not.toHaveBeenCalled();
  });

  it('gives the code of a failed test, the part before the first colon', async () => {
    const { api, store, rules, type } = setup();
    await store.load('A');
    type();
    api.test.mockRejectedValueOnce(refusal('LANGFUSE_KEYS_REFUSED: keys refused: 401'));
    await store.test();
    expect(store.getState().result).toEqual({ kind: 'error', code: 'LANGFUSE_KEYS_REFUSED' });
    expect(rules().canSave).toBe(false);
  });

  it('loads the row again and says so after a version conflict', async () => {
    const { api, store } = setup(on);
    await store.load('A');
    store.edit({ on: false });
    api.get.mockResolvedValueOnce({ ...on, public_key: 'pk-lf-new', version: 9 });
    api.save.mockRejectedValueOnce(refusal('WRITE_CONFLICT: version differs'));
    await store.save();
    expect(store.getState().saved?.version).toBe(9);
    expect(store.getState().form).toMatchObject({ on: true, publicKey: 'pk-lf-new' });
    expect(store.getState().result).toEqual({ kind: 'error', code: 'WRITE_CONFLICT' });
  });

  it('says when the row cannot be read', async () => {
    const { api, store } = setup();
    api.get.mockRejectedValueOnce(refusal('boom'));
    await store.load('A');
    expect(store.getState()).toMatchObject({ loadFailed: true, saved: null });
  });

  it.each(['get', 'test', 'save'] as const)('drops the late %s answer of the earlier team', async (step) => {
    const { api, store, type } = setup();
    const wait = deferred<never>();
    if (step === 'get') api.get.mockReturnValueOnce(wait.promise);
    let running = store.load('A');
    if (step !== 'get') {
      await running;
      type();
      if (step === 'save') await store.test();
      api[step].mockReturnValueOnce(wait.promise);
      running = store[step]();
    }
    await store.load('B');
    wait.resolve({ ...on, public_key: 'pk-of-team-A' } as never);
    await running;
    expect(store.getState()).toMatchObject({ teamId: 'B', saved: off, result: null, testing: false, saving: false });
    expect(store.getState().form.publicKey).toBe('');
  });
});

describe('page texts', () => {
  const page = ['index.tsx', 'lib/store.ts']
    .map((f) => readFileSync(join(__dirname, '../../web/src/pages/LangfusePage', f), 'utf8'))
    .join('\n');
  const used = [...new Set(page.match(/(?<=')langfuse\.[A-Za-z0-9_.]+(?=')/g))];
  // Keys that the page builds, and the codes that Core can give to the three routes and the raw reads.
  const built = [
    ...['keep', 'changed', 'new'].map((k) => `langfuse.secretHelp.${k}`),
    ...['test', 'turnOff'].map((k) => `langfuse.hint.${k}`),
    ...['KEYS_REFUSED', 'UNREACHABLE', 'ADDRESS_INVALID', 'SECRET_REQUIRED', 'NOT_ENABLED'].map(
      (k) => `langfuse.error.LANGFUSE_${k}`,
    ),
    'langfuse.error.WRITE_CONFLICT',
    ...['NOT_ENABLED', 'KEYS_REFUSED', 'UNREACHABLE'].map((k) => `history.error.LANGFUSE_${k}`),
    'history.error.RAW_CALL_NOT_FOUND',
    'menu.langfuse',
    'menu.desc.langfuse',
  ];

  it.each([
    ['en-US', enUS as Record<string, string>],
    ['zh-CN', zhCN as Record<string, string>],
  ])('has every text of the page and of its errors in %s', (_lang, bundle) => {
    expect(used.length).toBeGreaterThan(10);
    expect([...used, ...built].filter((k) => !bundle[k])).toEqual([]);
  });
});
