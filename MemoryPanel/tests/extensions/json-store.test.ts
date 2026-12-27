import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJsonStorage } from '../../src/panel/extensions/json-store.js';

interface Doc {
  version: 1;
  names: string[];
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'json-store-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Each storage stands for one Panel process on the shared volume.
const open = () => createJsonStorage(dir).json<Doc>('devices', { version: 1, names: [] });
const add = (name: string) => (doc: Doc): Doc => ({ ...doc, names: [...doc.names, name] });
const stored = () => (JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8')) as Doc).names;

describe('two storages on one folder', () => {
  it('keeps the changes of both writers', async () => {
    const first = open();
    const second = open();
    await first.update(add('first'));
    await second.update(add('second'));
    expect(stored()).toEqual(['first', 'second']);
  });

  it('reads what the other storage wrote after it opened', async () => {
    const first = open();
    const second = open();
    expect(second.read().names).toEqual([]);
    await first.update(add('first'));
    expect(second.read().names).toEqual(['first']);
  });

  it('never overwrites a file that became unreadable after the open', async () => {
    const document = open();
    await document.update(add('first'));
    writeFileSync(join(dir, 'devices.json'), '{ not json');
    await expect(document.update(add('second'))).rejects.toThrow('unreadable extension data file');
    expect(readFileSync(join(dir, 'devices.json'), 'utf8')).toBe('{ not json');
  });
});
