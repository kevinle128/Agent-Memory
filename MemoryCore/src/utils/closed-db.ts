import type { DatabaseSync } from "node:sqlite";

const refuse = (): never => {
  throw new Error("the store is stopped");
};

/** Takes the place of a database that was closed: work that wakes up late meets a refusal, and no statement reaches the closed file. */
export const CLOSED_DB = { exec: refuse, prepare: refuse, close: () => {} } as unknown as DatabaseSync;
