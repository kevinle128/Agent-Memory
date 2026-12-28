/** Two real processes on one data folder: only one has the lock, and the next one gets it soon after the first is gone. */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireDataLock } from "./data-lock.js";

let dir: string;
const children: ChildProcessWithoutNullStreams[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "data-lock-"));
});
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

function holder() {
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./data-lock-test-child.ts", import.meta.url)), path.join(dir, "data")], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
  });
  children.push(child);
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.pipe(process.stderr);
  /** The time the child wrote with `word`, or 0 for a line without one. */
  const said = (word: string) =>
    new Promise<number>((resolve) => {
      const look = () => {
        const line = new RegExp(`^${word}(?: (\\d+))?$`, "m").exec(out);
        if (!line) return;
        child.stdout.off("data", look);
        resolve(Number(line[1] ?? 0));
      };
      child.stdout.on("data", look);
      look();
    });
  return { child, said, has: (word: string) => out.includes(word) };
}

describe("data lock", () => {
  async function takeOver(endFirst: (first: ReturnType<typeof holder>) => Promise<number>) {
    const first = holder();
    await first.said("locked");
    const second = holder();
    await second.said("asking");
    await new Promise((r) => setTimeout(r, 500));
    expect(second.has("locked")).toBe(false);
    const gone = await endFirst(first);
    return (await second.said("locked")) - gone;
  }

  it("makes a second process wait and gives it the lock within 300 ms of a clean end", async () => {
    const waited = await takeOver(async (first) => {
      first.child.stdin.end();
      return first.said("released");
    });
    expect(waited).toBeLessThan(300);
  });

  it("gives the lock within 300 ms after the holder is killed", async () => {
    const waited = await takeOver(async (first) => {
      const at = Date.now();
      first.child.kill("SIGKILL");
      return at;
    });
    expect(waited).toBeLessThan(300);
  });

  it("stops waiting when the caller gives up", async () => {
    const first = holder();
    await first.said("locked");
    let giveUp = false;
    setTimeout(() => (giveUp = true), 300);
    expect(await acquireDataLock(path.join(dir, "data"), () => giveUp)).toBeNull();
  });
});
