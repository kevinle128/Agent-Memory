/**
 * Copy a member's API key to the clipboard (Core decides who may have it).
 * The key value goes straight to the clipboard and is never rendered.
 */

import { copyToClipboard } from '../pages/ChatMemoryPage/utils/memory-utils';
import { userKeysApi, type UserKey } from './api/users';

/** True when the key is active and not expired. */
export function isValidUserKey(key: UserKey, now: number = Date.now()): boolean {
  if (key.status !== 'active' || key.revoked_at) return false;
  if (key.expires_at && Date.parse(key.expires_at) <= now) return false;
  return true;
}

export function hasValidUserKey(keys: UserKey[], now: number = Date.now()): boolean {
  return keys.some((key) => isValidUserKey(key, now));
}

/** Everyone sees the copy button on their own card; the System Admin and an admin of the open team see it on every card. */
export function canCopyMemberKey(isSystemAdmin: boolean, isAdminOfTeam: boolean, isMe: boolean): boolean {
  return isSystemAdmin || isAdminOfTeam || isMe;
}

/** The text of a failed copy that anyone but the System Admin gets instead of the error of Core; null keeps the error. */
export function copyKeyErrorTextKey(err: unknown): 'member.copyKey.refused' | 'member.copyKey.none' | null {
  const message = (err as { rawMessage?: string } | null | undefined)?.rawMessage ?? '';
  if (/^permission_denied\b/.test(message)) return 'member.copyKey.refused';
  return /^user_key_not_found\b/.test(message) ? 'member.copyKey.none' : null;
}

/**
 * Reveals the key and copies it. Rejects when Core refuses; resolves to false when the
 * browser does not accept the clipboard write.
 *
 * Call it synchronously from the click handler: in a secure context the clipboard write
 * starts before the network call (with the reveal promise as the item data), so browsers
 * that require user activation (Safari) accept it. A plain-HTTP Panel has no Clipboard
 * API, so the value goes through the off-screen textarea fallback.
 */
export async function copyUserKeyToClipboard(userId: string): Promise<boolean> {
  const reveal = userKeysApi.reveal(userId).then((r) => r.key_value);
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (
    typeof window !== 'undefined' && window.isSecureContext &&
    typeof clipboard?.write === 'function' && typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const blob = reveal.then((value) => new Blob([value], { type: 'text/plain' }));
      blob.catch(() => {});
      await clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      return true;
    } catch {
      // A Core refusal rethrows below; otherwise try the fallback.
    }
  }
  return copyToClipboard(await reveal);
}
