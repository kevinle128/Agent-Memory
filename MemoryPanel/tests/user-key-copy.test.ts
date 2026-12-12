import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../src/panel/api/meta-actions';

const metaPost = vi.fn(async (_action: string, _body: Record<string, unknown>): Promise<unknown> => ({}));
vi.mock('../web/src/lib/api/base', () => ({
  metaPost: (action: string, body: Record<string, unknown>) => metaPost(action, body),
  metaListAll: vi.fn(),
  dedupeInFlight: vi.fn(),
}));

const { canCopyMemberKey, copyUserKeyToClipboard, hasValidUserKey } = await import('../web/src/lib/user-key-copy');

describe('copy button visibility', () => {
  it('shows only to the System Admin, and only on a service card', () => {
    expect(canCopyMemberKey(true, 'service')).toBe(true);
    expect(canCopyMemberKey(false, 'service')).toBe(false);
    for (const role of ['admin', 'member', 'reviewer']) expect(canCopyMemberKey(true, role)).toBe(false);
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
  const writeText = vi.fn(async (_text: string) => {});
  beforeEach(() => {
    metaPost.mockClear();
    writeText.mockClear();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
  });

  it('asks Core to reveal the key and writes the full value to the clipboard', async () => {
    metaPost.mockResolvedValueOnce({ key_id: 'k1', key_value: 'sk-full-value' });
    await copyUserKeyToClipboard('usr-1');
    expect(metaPost).toHaveBeenCalledWith('user-key/reveal', { user_id: 'usr-1' });
    expect(writeText).toHaveBeenCalledWith('sk-full-value');
  });

  it('does not touch the clipboard when Core refuses', async () => {
    metaPost.mockRejectedValueOnce(new Error('permission_denied'));
    await expect(copyUserKeyToClipboard('usr-1')).rejects.toThrow('permission_denied');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('is an allowed Panel meta action', () => {
    expect(ALLOWED_PANEL_ACTIONS.has('user-key/reveal')).toBe(true);
  });
});
