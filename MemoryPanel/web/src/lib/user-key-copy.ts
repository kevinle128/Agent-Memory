/**
 * Copy a member's API key to the clipboard (System Admin only; Core enforces it).
 * The key value goes straight to the clipboard and is never rendered.
 */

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

export async function copyUserKeyToClipboard(userId: string): Promise<void> {
  const { key_value } = await userKeysApi.reveal(userId);
  await navigator.clipboard.writeText(key_value);
}
