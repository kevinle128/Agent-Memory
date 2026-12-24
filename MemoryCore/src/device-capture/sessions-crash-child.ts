/**
 * A process that runs one period of uploads and kills itself, for the tests of a stop at any point. It counts the points at which
 * something becomes durable (each commit, and each write outside a transaction) and dies right after the one it was told.
 */

import { readFileSync, writeSync } from "node:fs";
import type { CaptureBatch } from "./service.js";
import { rig } from "./sessions-test-support.js";
import { Step } from "./stepped-copy.js";

export interface Job {
  dir: string;
  sessionsFile: boolean;
  batches: CaptureBatch[];
  identityDown?: boolean;
  noticesDown?: boolean;
  /** Rows and turns that one step of a copy may take, so that small data needs several steps in each phase. */
  stepRows?: number;
  /** The point after which the process dies; 0 is before the first one. Without it the process runs to the end. */
  killAfter?: number;
  /** Die inside the write of a receipt, when it reports the turns it completed. */
  killInTurnsChanged?: boolean;
}

const die = () => process.kill(process.pid, "SIGKILL");

async function main(job: Job): Promise<void> {
  if (job.stepRows) {
    // Rows and turns are counted apart, as a step must be able to take a turn and then a row of it.
    const fits = (taken: WeakMap<Step, number>) =>
      function (this: Step) {
        const n = taken.get(this) ?? 0;
        if (n >= job.stepRows!) return false;
        taken.set(this, n + 1);
        return true;
      };
    Step.prototype.take = fits(new WeakMap());
    Step.prototype.takeTurn = fits(new WeakMap());
  }
  const h = rig(job.dir);
  h.identityDown = !!job.identityDown;
  h.noticesDown = !!job.noticesDown;
  h.sender = { send: async () => ({ outcome: "sent" }) };
  h.open(job.sessionsFile);
  if (job.killAfter === 0) die();
  let points = 0;
  const durable = () => {
    points += 1;
    if (points === job.killAfter) die();
  };
  const db = h.store.connection();
  const exec = db.exec.bind(db);
  db.exec = (sql: string) => {
    exec(sql);
    if (sql === "COMMIT") durable();
  };
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    const run = statement.run.bind(statement);
    statement.run = ((...args: never[]) => {
      const out = run(...args);
      if (!db.isTransaction) durable();
      return out;
    }) as typeof statement.run;
    return statement;
  }) as typeof db.prepare;
  if (job.killInTurnsChanged) h.store.onTurnsChanged = () => die();
  writeSync(1, "ready\n");
  for (const batch of job.batches) writeSync(1, `answered ${(await h.send(batch)).status}\n`);
  await h.drain();
  writeSync(1, `points=${points}\n`);
  h.close();
}

await main(JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Job);
