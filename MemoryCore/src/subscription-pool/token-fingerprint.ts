import { createHash } from "node:crypto";

/**
 * Fingerprint of the token pair of a Subscription Account. It moves only when a token changes (a
 * refresh or a new login), never on a usage or quota write, so it tells whether the login a refresh
 * started from is still the stored one. A hash only: the tokens never leave the row.
 */
export function tokenFingerprint(accessToken: string, refreshToken: string): string {
  return createHash("sha256").update(accessToken).update("\0").update(refreshToken).digest("hex");
}
