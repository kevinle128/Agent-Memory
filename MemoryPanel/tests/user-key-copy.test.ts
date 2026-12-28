import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../src/panel/api/meta-actions';

const metaPost = vi.fn(async (_action: string, _body: Record<string, unknown>): Promise<unknown> => ({}));
vi.mock('../web/src/lib/api/base', () => ({
  metaPost: (action: string, body: Record<string, unknown>) => metaPost(action, body),
  metaListAll: vi.fn(),
  dedupeInFlight: vi.fn(),
}));
const fallbackCopy = vi.fn(async (_text: string) => true);
vi.mock('../web/src/pages/ChatMemoryPage/utils/memory-utils', () => ({
  copyToClipboard: (text: string) => fallbackCopy(text),
}));

const { canCopyMemberKey, copyUserKeyToClipboard, hasValidUserKey, copyKeyErrorTextKey } = await import('../web/src/lib/user-key-copy');

describe('copy button visibility', () => {
  it('shows to the System Admin and to an admin of the team, only on a service card', () => {
    expect(canCopyMemberKey(true, false, 'service')).toBe(true);
    expect(canCopyMemberKey(false, true, 'service')).toBe(true);
    expect(canCopyMemberKey(false, false, 'service')).toBe(false);
    for (const role of ['admin', 'member', 'reviewer']) expect(canCopyMemberKey(true, true, role)).toBe(false);
  });
});

describe('failed copy of a team admin', () => {
  const coreError = (rawMessage: string) => Object.assign(new Error('mapped text'), { rawMessage });

  it('has its own text for a refusal and for an account without a valid key', () => {
    expect(copyKeyErrorTextKey(coreError('permission_denied: the key of this account can be shown only ...'))).toBe('member.copyKey.refused');
    expect(copyKeyErrorTextKey(coreError('user_key_not_found: no active user key'))).toBe('member.copyKey.none');
  });

  it('keeps the error as it is for every other failure', () => {
    expect(copyKeyErrorTextKey(new Error('Failed to fetch'))).toBeNull();
    expect(copyKeyErrorTextKey(undefined)).toBeNull();
  });
});

describe('valid key check', () => {
  const now = Date.parse('2026-12-12T00:00:00Z');
  it('accepts an active key without expiry or with a future expiry', () => {
    expect(hasValidUserKey([{ key_id: 'a', status: 'active' }], now)).toBe(true);
    expect(hasValidUserKey([{ key_id: 'a', status: 'active', expires_at: '2027-01-01T00:00:00Z' }], now)).toBe(true);
  });
  it('rejects revoked and expired keys and an empty list', () => {
    expect(hasValidUserKey([], now)).toBe(false);
    expect(hasValidUserKey([{ key_id: 'a', status: 'revoked', revoked_at: '2026-01-01T00:00:00Z' }], now)).toBe(false);
    expect(hasValidUserKey([{ key_id: 'a', status: 'active', expires_at: '2026-01-01T00:00:00Z' }], now)).toBe(false);
  });
});

describe('copy call', () => {
  class FakeClipboardItem {
    constructor(readonly items: Record<string, Promise<Blob>>) {}
  }
  let written: FakeClipboardItem[] = [];
  const write = vi.fn(async (items: FakeClipboardItem[]) => {
    // A real browser awaits the item data; a rejected reveal fails the write.
    for (const item of items) await item.items['text/plain'];
    written = items;
  });
  beforeEach(() => {
    metaPost.mockReset();
    write.mockClear();
    fallbackCopy.mockClear();
    written = [];
    vi.unstubAllGlobals();
  });

  function secureContext() {
    vi.stubGlobal('window', { isSecureContext: true });
    vi.stubGlobal('navigator', { clipboard: { write } });
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  }

  it('starts the clipboard write before the reveal answers, then writes the full value', async () => {
    secureContext();
    let answer!: (v: unknown) => void;
    metaPost.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const done = copyUserKeyToClipboard('usr-1');
    // The write is already started synchronously, inside the click.
    expect(write).toHaveBeenCalledTimes(1);
    answer({ key_id: 'k1', key_value: 'sk-full-value' });
    await expect(done).resolves.toBe(true);
    expect(metaPost).toHaveBeenCalledWith('user-key/reveal', { user_id: 'usr-1' });
    expect(await (await written[0]!.items['text/plain']).text()).toBe('sk-full-value');
    expect(fallbackCopy).not.toHaveBeenCalled();
  });

  it('uses the off-screen fallback on a plain HTTP Panel with no Clipboard API', async () => {
    vi.stubGlobal('window', { isSecureContext: false });
    vi.stubGlobal('navigator', {});
    metaPost.mockResolvedValueOnce({ key_id: 'k1', key_value: 'sk-full-value' });
    await expect(copyUserKeyToClipboard('usr-1')).resolves.toBe(true);
    expect(fallbackCopy).toHaveBeenCalledWith('sk-full-value');
  });

  it('reports a failed copy when the browser refuses the fallback', async () => {
    vi.stubGlobal('window', { isSecureContext: false });
    vi.stubGlobal('navigator', {});
    metaPost.mockResolvedValueOnce({ key_id: 'k1', key_value: 'sk-full-value' });
    fallbackCopy.mockResolvedValueOnce(false);
    await expect(copyUserKeyToClipboard('usr-1')).resolves.toBe(false);
  });

  it('does not copy anything when Core refuses', async () => {
    secureContext();
    metaPost.mockRejectedValueOnce(new Error('permission_denied'));
    await expect(copyUserKeyToClipboard('usr-1')).rejects.toThrow('permission_denied');
    expect(written).toEqual([]);
    expect(fallbackCopy).not.toHaveBeenCalled();
  });

  it('is an allowed Panel meta action', () => {
    expect(ALLOWED_PANEL_ACTIONS.has('user-key/reveal')).toBe(true);
  });
});
