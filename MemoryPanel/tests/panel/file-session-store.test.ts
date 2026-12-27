import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileSessionStore } from '../../src/panel/auth/session-store.js';

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sessions-'));
  dir = join(root, 'sessions');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const input = {
  instanceId: 'default',
  coreUserId: 'usr-1',
  userKey: 'made-up-user-key-0123456789',
  providerId: 'vtc',
  externalSubject: '10482',
  user: { user_id: 'usr-1', email: 'a.b@vtc.vn' },
};
// Each store stands for one Panel process on the shared volume, or for one that was restarted.
const open = (ttlSeconds = 3600) => new FileSessionStore(dir, ttlSeconds);
const fileOf = (token: string) => join(dir, createHash('sha256').update(token).digest('hex'));
const mode = (path: string) => statSync(path).mode & 0o777;

describe('FileSessionStore', () => {
  it('accepts a session in another process and after a restart', () => {
    const first = open();
    const second = open();
    const session = first.create(input);
    expect(second.get(session.token)).toEqual(session);
    expect(open().get(session.token)).toEqual(session);
  });

  it('signs out in every process', () => {
    const first = open();
    const second = open();
    const session = first.create(input);
    second.destroy(session.token);
    expect(first.get(session.token)).toBeNull();
    expect(second.get(session.token)).toBeNull();
    expect(() => first.destroy(session.token)).not.toThrow();
  });

  it('refuses an expired session and removes its file', () => {
    const session = open(0).create(input);
    expect(open().get(session.token)).toBeNull();
    expect(existsSync(fileOf(session.token))).toBe(false);
  });

  it('sweeps expired sessions and old temporary files, and nothing else', () => {
    const live = open().create(input);
    const expired = open(0).create(input);
    const old = join(dir, 'left-by-a-killed-process.tmp');
    const recent = join(dir, 'being-written.tmp');
    writeFileSync(old, '');
    writeFileSync(recent, '');
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);

    open().sweep();

    expect(existsSync(fileOf(live.token))).toBe(true);
    expect(existsSync(fileOf(expired.token))).toBe(false);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  it('keeps neither the token nor the user key in clear, in files only the owner reads', () => {
    const session = open().create(input);
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, '.secret'))).toBe(0o600);
    expect(mode(fileOf(session.token))).toBe(0o600);
    const stored = readFileSync(fileOf(session.token), 'utf8');
    expect(stored).not.toContain(session.token);
    expect(stored).not.toContain(input.userKey);
    expect(readdirSync(dir).join()).not.toContain(session.token);
  });

  it('treats a damaged file, or one made with another secret, as not signed in', () => {
    const store = open();
    const damaged = store.create(input);
    for (const content of ['', 'not a session', 'aaaa.bbbb.cccc']) {
      writeFileSync(fileOf(damaged.token), content);
      expect(store.get(damaged.token)).toBeNull();
    }
    expect(() => store.sweep()).not.toThrow();

    const foreign = store.create(input);
    writeFileSync(join(dir, '.secret'), 'another-made-up-secret\n');
    expect(open().get(foreign.token)).toBeNull();
    expect(() => open().sweep()).not.toThrow();
  });

  it('replaces an empty secret file and goes on', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, '.secret'), '');
    const session = open().create(input);
    expect(open().get(session.token)).toEqual(session);
    expect(readdirSync(dir).filter((name) => name.includes('secret') || name.endsWith('.tmp'))).toEqual(['.secret']);
  });

  it('never reaches a path outside its folder, whatever the token is', () => {
    const outside = join(root, 'outside');
    writeFileSync(outside, 'keep');
    const store = open();
    for (const token of ['../outside', outside, '..', '.', '.secret', '../../etc/passwd', 'a\u0000b', 'x'.repeat(5000)]) {
      expect(store.get(token)).toBeNull();
      store.destroy(token);
    }
    expect(store.get(undefined)).toBeNull();
    expect(readFileSync(outside, 'utf8')).toBe('keep');
    expect(existsSync(join(dir, '.secret'))).toBe(true);
  });
});

/** Runs `body` in a second Node process that has `store` on the same folder. */
function otherProcess(body: string) {
  const code = `
    const { FileSessionStore } = await import('./src/panel/auth/session-store.ts');
    const { createInterface } = await import('node:readline');
    const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const receive = async () => (await lines.next()).value;
    const send = (line) => process.stdout.write(line + '\\n');
    const input = ${JSON.stringify(input)};
    send('ready');
    await receive();
    const store = new FileSessionStore(${JSON.stringify(dir)}, 3600);
    ${body}
    process.exit(0);
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', code], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  return {
    receive: async () => (await lines.next()).value as string | undefined,
    send: (line: string) => child.stdin!.write(`${line}\n`),
    exited: new Promise<number | null>((resolve) => child.on('exit', resolve)),
  };
}

describe('two processes on one folder', () => {
  it('end with one secret when they start together, and read each other', async () => {
    const body = `
      send(store.create(input).token);
      send(store.get(await receive()) ? 'accepted' : 'refused');
    `;
    for (let round = 0; round < 3; round += 1) {
      rmSync(dir, { recursive: true, force: true });
      const [a, b] = [otherProcess(body), otherProcess(body)];
      expect([await a.receive(), await b.receive()]).toEqual(['ready', 'ready']);
      a.send('go');
      b.send('go');
      const [fromA, fromB] = [await a.receive(), await b.receive()];
      a.send(fromB!);
      b.send(fromA!);
      expect([await a.receive(), await b.receive()]).toEqual(['accepted', 'accepted']);
      expect(await Promise.all([a.exited, b.exited])).toEqual([0, 0]);
      expect(readdirSync(dir).filter((name) => name.includes('secret') || name.endsWith('.tmp'))).toEqual(['.secret']);
    }
  }, 30_000);

  it('refuses no live session and accepts no destroyed one while the other sweeps', async () => {
    const store = open();
    const live = [store.create(input), store.create(input)];
    const child = otherProcess(`
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        const session = store.create(input);
        if (!store.get(session.token)) throw new Error('refused its own live session');
        store.destroy(session.token);
        send(session.token);
      }
    `);
    expect(await child.receive()).toBe('ready');
    child.send('go');

    const destroyed: string[] = [];
    let done = false;
    const reading = (async () => {
      for (let token = await child.receive(); token !== undefined; token = await child.receive()) destroyed.push(token);
      done = true;
    })();
    let checked = 0;
    while (!done) {
      store.sweep();
      for (const session of live) expect(store.get(session.token)).not.toBeNull();
      for (const token of destroyed.slice(checked)) expect(store.get(token)).toBeNull();
      checked = destroyed.length;
      await yieldToEvents();
    }
    await reading;

    expect(await child.exited).toBe(0);
    expect(destroyed.length).toBeGreaterThan(10);
    for (const token of destroyed) expect(store.get(token)).toBeNull();
  }, 30_000);
});
