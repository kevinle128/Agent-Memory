/**
 * Copy a member's API key to the clipboard (System Admin only; Core enforces it).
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

/** Only the System Admin sees the copy button, and only on the card of a service member. */
export function canCopyMemberKey(isSystemAdmin: boolean, role: string): boolean {
  return isSystemAdmin && role === 'service';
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
