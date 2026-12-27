import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { decryptSecret, encryptSecret } from './identity-store.js';

export interface SessionUser {
  user_id: string;
  username?: string;
  display_name?: string;
  email?: string;
  user_type?: string;
  status?: string;
}

export interface IdpSession {
  token: string;
  instanceId: string;
  coreUserId: string;
  userKey: string;
  providerId: string;
  externalSubject: string;
  displayName?: string;
  user?: SessionUser;
  createdAt: number;
  expiresAt: number;
}

export interface SessionStore {
  create(input: Omit<IdpSession, 'token' | 'createdAt' | 'expiresAt'>): IdpSession;
  get(token: string | undefined): IdpSession | null;
  destroy(token: string | undefined): void;
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, IdpSession>();

  constructor(private readonly ttlSeconds: number) {}

  create(input: Omit<IdpSession, 'token' | 'createdAt' | 'expiresAt'>): IdpSession {
    const now = Date.now();
    const session: IdpSession = {
      ...input,
      token: randomUUID(),
      createdAt: now,
      expiresAt: now + this.ttlSeconds * 1000,
    };
    this.sessions.set(session.token, session);
    return session;
  }

  get(token: string | undefined): IdpSession | null {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    return session;
  }

  destroy(token: string | undefined): void {
    if (token) this.sessions.delete(token);
  }
}

const SESSION_FILE = /^[0-9a-f]{64}$/;
/** A temporary file older than this was left by a process that was killed. */
const TEMPORARY_MAX_AGE_MS = 3_600_000;

/**
 * Sessions as encrypted files on the data volume, so they survive a restart and both pods of a
 * rollout accept them. One file per session, named by the hash of the token. A file is written once
 * and never changed, so two processes cannot lose each other's updates.
 */
export class FileSessionStore implements SessionStore {
  private readonly secret: string;

  constructor(private readonly dir: string, private readonly ttlSeconds: number) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.secret = this.readOrCreateSecret();
    this.sweep();
  }

  create(input: Omit<IdpSession, 'token' | 'createdAt' | 'expiresAt'>): IdpSession {
    this.sweep();
    const now = Date.now();
    const session: IdpSession = {
      ...input,
      token: randomUUID(),
      createdAt: now,
      expiresAt: now + this.ttlSeconds * 1000,
    };
    const temporary = join(this.dir, `${randomUUID()}.tmp`);
    const { token, ...stored } = session;
    writeFileSync(temporary, encryptSecret(JSON.stringify(stored), this.secret), { mode: 0o600 });
    renameSync(temporary, this.pathOf(token));
    return session;
  }

  get(token: string | undefined): IdpSession | null {
    if (!token) return null;
    const stored = this.read(this.pathOf(token));
    if (!stored) return null;
    if (stored.expiresAt <= Date.now()) {
      this.destroy(token);
      return null;
    }
    return { ...stored, token };
  }

  destroy(token: string | undefined): void {
    if (token) rmSync(this.pathOf(token), { force: true });
  }

  /** Removes expired sessions and abandoned temporary files. */
  sweep(): void {
    const now = Date.now();
    for (const name of readdirSync(this.dir)) {
      const path = join(this.dir, name);
      if (SESSION_FILE.test(name)) {
        const stored = this.read(path);
        if (stored && stored.expiresAt <= now) rmSync(path, { force: true });
      } else if (name.endsWith('.tmp')) {
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat && now - stat.mtimeMs > TEMPORARY_MAX_AGE_MS) rmSync(path, { force: true });
      }
    }
  }

  /** The name is a hash, so no token can point outside the folder. */
  private pathOf(token: string): string {
    return join(this.dir, createHash('sha256').update(token).digest('hex'));
  }

  /** Null for a file that is missing, damaged, or made with another secret. */
  private read(path: string): Omit<IdpSession, 'token'> | null {
    try {
      return JSON.parse(decryptSecret(readFileSync(path, 'utf8'), this.secret)) as Omit<IdpSession, 'token'>;
    } catch {
      return null;
    }
  }

  /**
   * The secret of the folder, shared by all processes that use it. An empty file is replaced: no
   * session can be read without its secret, so people only sign in again.
   */
  private readOrCreateSecret(): string {
    const path = join(this.dir, '.secret');
    const found = this.createSecretUnlessPresent(path);
    if (found) return found;
    // No lock: two processes that repair together can end with two secrets, which costs a new sign-in.
    rmSync(path, { force: true });
    const secret = this.createSecretUnlessPresent(path);
    if (!secret) throw new Error(`empty session secret file: ${path}`);
    return secret;
  }

  /**
   * The link gives the final name only to a complete file, and fails when another process was
   * first. Returns what the file under that name holds.
   */
  private createSecretUnlessPresent(path: string): string {
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    try {
      linkSync(temporary, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    } finally {
      rmSync(temporary, { force: true });
    }
    return readFileSync(path, 'utf8').trim();
  }
}
