import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionStoragePort, JsonDocument } from './types.js';

const NAME_PATTERN = /^[a-z0-9-]+$/;

/** Changes when the file is replaced or rewritten; undefined when there is no file. */
export function fileStamp(path: string): string | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : undefined;
}

/**
 * JSON documents under one folder. Nothing is created until the first write, so an extension that
 * never writes leaves no trace. An unreadable file is never overwritten.
 */
export function createJsonStorage(dir: string): ExtensionStoragePort {
  // One state per file name: two opens of the same name share the in-memory copy and the write queue,
  // so they cannot overwrite each other's updates.
  const documents = new Map<string, JsonDocument<{ version: 1 }>>();
  return {
    json<T extends { version: 1 }>(name: string, initial: T): JsonDocument<T> {
      if (!NAME_PATTERN.test(name)) throw new Error(`invalid extension data file name: ${name}`);
      const known = documents.get(name);
      if (known) return known as JsonDocument<T>;
      const path = join(dir, `${name}.json`);
      let current: T = initial;
      let stamp: string | undefined;
      // During a rollout a second Panel process writes the same folder, so the file is loaded again
      // when it changed. Known limit: two processes that write in the same millisecond can lose one
      // change. The Service sends requests to one pod only after the switch, so this is accepted.
      const load = (): T => {
        const found = fileStamp(path);
        if (found === undefined || found === stamp) return current;
        try {
          const parsed = JSON.parse(readFileSync(path, 'utf8')) as T;
          if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) throw new Error('bad version');
          current = parsed;
          stamp = found;
        } catch {
          throw new Error(`unreadable extension data file: ${name}.json`);
        }
        return current;
      };
      load();
      // Updates run one after another so two writers never read the same state.
      let queue: Promise<unknown> = Promise.resolve();
      const document: JsonDocument<T> = {
        read: load,
        update(mutate) {
          // No await between the load and the rename: the other process gets no chance to write in between.
          const run = queue.then(() => {
            const next = mutate(load());
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const tmp = `${path}.${randomUUID()}.tmp`;
            writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
            const written = fileStamp(tmp);
            renameSync(tmp, path);
            current = next;
            stamp = written;
            return next;
          });
          queue = run.catch(() => undefined);
          return run;
        },
      };
      documents.set(name, document);
      return document;
    },
  };
}
