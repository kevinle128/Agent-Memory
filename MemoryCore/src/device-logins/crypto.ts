/**
 * AES-256-GCM for login blobs. The account id and version are bound as additional data,
 * so a blob copied to another row or version does not open.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DeviceLoginKeyring } from "./config.js";

const IV_LEN = 12;
const TAG_LEN = 16;

export interface SealedBlob {
  keyId: string;
  /** iv (12) | tag (16) | ciphertext */
  data: Buffer;
}

export function sealBlob(keyring: DeviceLoginKeyring, plaintext: string, aad: string): SealedBlob {
  const key = keyring.keys.get(keyring.activeId)!;
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { keyId: keyring.activeId, data: Buffer.concat([iv, cipher.getAuthTag(), ct]) };
}

/** Throws a generic error on a wrong key, a changed blob or a wrong aad. The message never holds blob data. */
export function openBlob(keyring: DeviceLoginKeyring, sealed: SealedBlob, aad: string): string {
  const key = keyring.keys.get(sealed.keyId);
  if (!key) throw new Error(`device login key ${sealed.keyId} is not configured`);
  // A short blob would set a truncated tag, which GCM accepts down to 4 bytes.
  if (sealed.data.length < IV_LEN + TAG_LEN) throw new Error("device login blob failed to decrypt");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.data.subarray(0, IV_LEN), { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(sealed.data.subarray(IV_LEN, IV_LEN + TAG_LEN));
    return Buffer.concat([decipher.update(sealed.data.subarray(IV_LEN + TAG_LEN)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("device login blob failed to decrypt");
  }
}

export const blobAad = (accountId: string, version: number): string => `${accountId}\u0000${version}`;
