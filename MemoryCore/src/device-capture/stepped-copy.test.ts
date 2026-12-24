/** A step of a copy takes a bounded count of rows and bytes, and a copy that stops goes on from what it has written. */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { copyRows, deleteRows, Step, type Range } from "./stepped-copy.js";

const MB = 1024 * 1024;

function files(sizes: number[]) {
  const db = new DatabaseSync(":memory:");
  db.exec("ATTACH DATABASE ':memory:' AS other");
  for (const f of ["main", "other"]) db.exec(`CREATE TABLE ${f}.t (stream TEXT, a INTEGER, b TEXT, item TEXT, PRIMARY KEY (stream, a, b))`);
  const insert = db.prepare("INSERT INTO other.t VALUES ('s', ?, ?, ?)");
  sizes.forEach((size, i) => insert.run(Math.floor(i / 2), String(i % 2), "x".repeat(size)));
  const range: Range = { table: "t", columns: "stream, a, b, item", where: "stream = ?", args: ["s"], key: ["a", "b"], large: "item" };
  /** How many rows each step added to `main`. */
  const run = () => {
    const steps: number[] = [];
    const held = () => Number((db.prepare("SELECT COUNT(*) AS n FROM main.t").get() as { n: number }).n);
    for (let done = false; !done; ) {
      const before = held();
      done = copyRows(db, "other", range, new Step());
      steps.push(held() - before);
    }
    return steps;
  };
  return { db, range, run };
}

describe("a stepped copy", () => {
  it("takes at most 500 rows in a step", () => {
    expect(files(Array<number>(501).fill(1)).run()).toEqual([500, 1]);
  });

  it("takes at most 4 MB in a step", () => {
    expect(files([2 * MB, 2 * MB, 1]).run()).toEqual([2, 1]);
  });

  it("copies a row larger than a step alone", () => {
    expect(files([1, 6 * MB, 1]).run()).toEqual([1, 1, 1]);
  });

  it("deletes in steps of the same size", () => {
    const { db, range, run } = files(Array<number>(1_001).fill(1));
    run();
    let steps = 1;
    while (!deleteRows(db, range, new Step())) steps += 1;
    expect(steps).toBe(3);
    expect(db.prepare("SELECT COUNT(*) AS n FROM main.t").get()).toEqual({ n: 0 });
  });
});
