/**
 * The rows of one stream or one turn go from the other capture file into the write file in steps. Each step is one short write
 * transaction, so other work runs between two steps, and a stop loses at most one of them. Where a copy stands is read from the
 * rows it has written, so it goes on from there and reads no row twice.
 */

import type { DatabaseSync } from "node:sqlite";

const STEP_ROWS = 500;
const STEP_BYTES = 4 * 1024 * 1024;

/** What one step may still take. */
export class Step {
  private rows = 0;
  private turns = 0;
  private bytes = 0;

  /** Takes one row when it fits. A step takes at least one row, so a row larger than a step is copied in a step of its own. */
  take(bytes: number): boolean {
    if (this.rows + this.turns >= STEP_ROWS || (this.rows > 0 && this.bytes + bytes > STEP_BYTES)) return false;
    this.rows += 1;
    this.bytes += bytes;
    return true;
  }

  /** Takes the start of one more turn. It counts as a row of the step, and does not fill it with bytes. */
  takeTurn(): boolean {
    if (this.rows + this.turns >= STEP_ROWS) return false;
    this.turns += 1;
    return true;
  }
}

/** The rows of one table that a copy or a delete goes through. */
export interface Range {
  table: string;
  columns: string;
  /** Fixes the rows; `key` is unique among them and gives their order. */
  where: string;
  args: (string | number)[];
  key: string[];
  /** The column whose size counts toward the bytes of a step, for a table with large values. */
  large?: string;
}

/** The last key, in order, of the rows of `file` above `after` that fit in the step, and whether they are all of them. */
function fitting(db: DatabaseSync, file: string, r: Range, after: (string | number)[] | null, step: Step) {
  const key = r.key.join(", ");
  const above = after ? ` AND (${key}) > (${r.key.map(() => "?").join(", ")})` : "";
  const size = r.large ? `length(CAST(${r.large} AS BLOB))` : "0";
  const list = db.prepare(`SELECT ${key}, ${size} AS bytes FROM ${file}.${r.table} WHERE ${r.where}${above} ORDER BY ${key}`);
  let last: (string | number)[] | null = null;
  let all = true;
  for (const row of list.iterate(...r.args, ...(after ?? [])) as Iterable<Record<string, string | number>>) {
    if (!step.take(Number(row.bytes))) {
      all = false;
      break;
    }
    last = r.key.map((k) => row[k]!);
  }
  const upTo = last ? `${above} AND (${key}) <= (${r.key.map(() => "?").join(", ")})` : "";
  return { all, last, upTo, args: last ? [...r.args, ...(after ?? []), ...last] : [] };
}

/** Copies the next rows of `from` into `main`, after the last one `main` holds. True when none is left. */
export function copyRows(db: DatabaseSync, from: string, r: Range, step: Step): boolean {
  const newest = db.prepare(`SELECT ${r.key.join(", ")} FROM main.${r.table} WHERE ${r.where} ORDER BY ${r.key.map((k) => `${k} DESC`).join(", ")} LIMIT 1`).get(...r.args) as Record<string, string | number> | undefined;
  const next = fitting(db, from, r, newest ? r.key.map((k) => newest[k]!) : null, step);
  if (next.last) db.prepare(`INSERT OR REPLACE INTO main.${r.table} (${r.columns}) SELECT ${r.columns} FROM ${from}.${r.table} WHERE ${r.where}${next.upTo}`).run(...next.args);
  return next.all;
}

/** Deletes the next rows of `main`. True when none is left. */
export function deleteRows(db: DatabaseSync, r: Range, step: Step): boolean {
  const next = fitting(db, "main", r, null, step);
  if (next.last) db.prepare(`DELETE FROM main.${r.table} WHERE ${r.where}${next.upTo}`).run(...next.args);
  return next.all;
}
