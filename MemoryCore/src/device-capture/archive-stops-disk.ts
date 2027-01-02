import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import type { ObjectStore } from "./s3-client.js";
import type { Rig } from "./sessions-test-support.js";

export type Pending = { key: string; body?: Buffer };
export type Point = (name: string, pending?: Pending) => void;

export function files<T>(dir: string, name: string, initial: T) {
  const path = join(dir, name);
  const data: T = existsSync(path) ? deserialize(readFileSync(path)) : initial;
  return { data, save: () => writeFileSync(path, serialize(data)) };
}

export function diskObjects(dir: string, point: Point) {
  const { data, save } = files(dir, "objects", new Map<string, Buffer>());
  const fail: Error[] = [];
  function check() {
    if (fail.length) throw fail.shift();
  }
  function complete({ key, body }: Pending) {
    if (body) data.set(key, body);
    else data.delete(key);
    save();
    point(body ? "put" : "delete");
  }
  const objects: ObjectStore = {
    async put(key, body) {
      check();
      point("before put", { key, body });
      complete({ key, body });
    },
    async delete(key) {
      check();
      point("before delete", { key });
      complete({ key });
    },
    async get(key) {
      check();
      return data.get(key) ?? null;
    },
    async list(prefix) {
      check();
      return [...data.keys()].filter((k) => k.startsWith(prefix));
    },
  };
  return { objects, data, fail, complete };
}

export function watch(h: Rig, point: Point) {
  const db = h.store.connection();
  const exec = db.exec.bind(db);
  const writes = new Set<string>();
  db.exec = (sql) => {
    exec(sql);
    if (sql === "COMMIT") point([...writes].join(", ") || "commit");
    if (!db.isTransaction) writes.clear();
  };
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    const run = statement.run.bind(statement);
    statement.run = ((...args: never[]) => {
      const result = run(...args);
      const name = sql.replace(/main\.|device_capture_/g, "").split(/\s+(?:SET|WHERE|VALUES|\()/i)[0]!;
      if (db.isTransaction) writes.add(name);
      else point(name);
      return result;
    }) as typeof run;
    return statement;
  }) as typeof prepare;
  const now = performance.now;
  let time = performance.now();
  performance.now = () => (time += 60);
  return () => {
    performance.now = now;
    db.prepare = prepare;
    db.exec = exec;
  };
}
