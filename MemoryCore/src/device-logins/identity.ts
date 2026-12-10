import { createHash } from "node:crypto";

/** The install id comes from a header the caller chooses, so its shape is checked before it is used. */
export const INSTALL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The id of a Device: one install of the plugin for one Member. A new Device Key (a login again) does not
 * change it; only a new install does. It is a hash, so it carries neither id and is safe in a path or a key.
 */
export function deviceIdOf(userId: string, installId: string): string {
  return `dev_${createHash("sha256").update(userId).update("\0").update(installId).digest("hex").slice(0, 32)}`;
}
