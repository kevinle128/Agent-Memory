import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bare, coreStore, git, sandbox, write, type Sandbox } from "./harness.js";
import { folderSize, GIB } from "./clone.js";
import { replayTurn } from "./replay.js";
import { Pane } from "./snapshot-double.js";

let sb: Sandbox;
let core: ReturnType<typeof coreStore>;
beforeAll(() => {
  sb = sandbox();
  core = coreStore();
});
afterAll(() => {
  core.close();
  sb.restore();
});

const entries = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
let n = 0;
const target = () => join(sb.root, "out", String(++n));

/** A remote whose history is long: many commits that each rewrite one file with random bytes, so every old version costs space that only the history holds. */
function longHistory(name: string, strict = false) {
  const { remote, seed } = bare(sb.root, name, { readme: `${name}\n`, ".gitignore": "node_modules/\n" }, strict);
  for (let i = 0; i < 40; i++) {
    write(join(seed, "data/big.bin"), randomBytes(150_000));
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", `c${i}`);
  }
  git(seed, "push", "-q", "origin", "HEAD:main");
  return remote;
}

async function capture(remote: string, label: string) {
  const ws = join(sb.root, `ws-${label}`);
  git(sb.root, "clone", "-q", "-b", "main", remote, ws);
  const pane = new Pane(ws, label);
  await core.turn(pane, "start");
  write(join(ws, "data/big.bin"), randomBytes(2000));
  write(join(ws, "new.txt"), "new\n");
  const t = await core.turn(pane, "edit");
  return { ws, id: t.id };
}

describe("small clones", () => {
  it("a long history is not downloaded: the rebuilt repo is far smaller than a full clone and has the recorded hash", async () => {
    const remote = longHistory("long");
    const { id } = await capture(remote, "long");
    const full = join(sb.root, "full-clone");
    git(sb.root, "clone", "-q", "--no-checkout", remote, full);
    const fullSize = await folderSize(full);
    const into = target();
    const r = await replayTurn({ source: core.source, turnId: id, into });
    expect(r.match).toBe(true);
    const small = await folderSize(into);
    console.log(`replay size ${small} bytes; full clone (history only) ${fullSize} bytes`);
    expect(small).toBeLessThan(fullSize / 5);
  });

  it("a remote that cannot filter or give a commit by its id still rebuilds the exact tree", async () => {
    const remote = longHistory("strict", true);
    const { id } = await capture(remote, "strict");
    const r = await replayTurn({ source: core.source, turnId: id, into: target() });
    expect(r.match).toBe(true);
  });

  it("a clone on this machine is used as a source of objects, and the hash still matches", async () => {
    const remote = longHistory("ref");
    const { ws, id } = await capture(remote, "ref");
    const into = target();
    const lines: string[] = [];
    const r = await replayTurn({ source: core.source, turnId: id, into, referenceRoot: ws, log: (m) => lines.push(m) });
    expect(r.match).toBe(true);
    expect(readFileSync(join(into, ".git/objects/info/alternates"), "utf8").trim()).toBe(join(ws, ".git/objects"));
  });

  it("a reference folder that is no repo is ignored", async () => {
    const remote = longHistory("noref");
    const { id } = await capture(remote, "noref");
    const empty = join(sb.root, "empty-ref");
    mkdirSync(empty);
    const r = await replayTurn({ source: core.source, turnId: id, into: target(), referenceRoot: empty });
    expect(r.match).toBe(true);
  });

  it("stops before it clones when the free space is below the minimum, and leaves nothing", async () => {
    const { remote } = bare(sb.root, "space-a");
    const { id } = await capture(remote, "space-a");
    const into = target();
    await expect(replayTurn({ source: core.source, turnId: id, into, minFreeGb: 20, freeSpace: async () => 5 * GIB })).rejects.toThrow(/free on the drive.*minimum of 20\.0 GB/);
    expect(entries(into)).toEqual([]);
    expect(existsSync(into)).toBe(false);
  });

  it("stops while it works when the space falls below the minimum, and empties the folder", async () => {
    const { remote } = bare(sb.root, "space-b");
    const { id } = await capture(remote, "space-b");
    const into = target();
    let calls = 0;
    // Enough for the first check; after the first repo is rebuilt the drive is nearly full.
    const freeSpace = async () => (++calls <= 1 ? 100 * GIB : 1 * GIB);
    await expect(replayTurn({ source: core.source, turnId: id, into, minFreeGb: 20, freeSpace })).rejects.toThrow(/stopped: .*free on the drive/);
    expect(entries(into)).toEqual([]);
  });

  it("does not check the space when the minimum is 0", async () => {
    const { remote } = bare(sb.root, "space-c");
    const { id } = await capture(remote, "space-c");
    const r = await replayTurn({ source: core.source, turnId: id, into: target(), minFreeGb: 0, freeSpace: async () => 0 });
    expect(r.match).toBe(true);
  });

  it("prints one progress line per repo with its name, time and size", async () => {
    const { remote } = bare(sb.root, "progress");
    const { id } = await capture(remote, "progress");
    const lines: string[] = [];
    await replayTurn({ source: core.source, turnId: id, into: target(), log: (m) => lines.push(m) });
    expect(lines.some((l) => /^1 repo to open/.test(l))).toBe(true);
    expect(lines.some((l) => /^\[1\/1\] \.: [\d.]+ s, [\d.]+ [MG]B, [\d.]+ [MG]B free$/.test(l))).toBe(true);
  });
});

describe("one pack per repo", () => {
  /** Counts the packs a server builds (one per fetch) through a hook in the global git config, and can make each of them slow. */
  function packCounter() {
    const count = join(sb.root, "packs.log");
    const slow = join(sb.root, "slow.flag");
    const hook = join(sb.root, "pack-hook.sh");
    const pid = join(sb.root, "slow.pid");
    writeFileSync(count, "");
    writeFileSync(hook, `#!/bin/sh\necho x >> "${count}"\n[ -f "${slow}" ] && { sleep 20 & echo $! > "${pid}"; wait $!; }\nexec "$@"\n`);
    chmodSync(hook, 0o755);
    appendFileSync(process.env.GIT_CONFIG_GLOBAL!, `[uploadpack]\n\tpackObjectsHook = ${hook}\n`);
    return {
      reset: () => writeFileSync(count, ""),
      packs: () => readFileSync(count, "utf8").split("\n").filter(Boolean).length,
      slow: (on: boolean) => (on ? writeFileSync(slow, "") : rmSync(slow, { force: true })),
      /** The pid of the slow hook, which git started as a helper of the fetch. */
      slowPid: () => Number(readFileSync(pid, "utf8").trim()),
    };
  }

  function wide(name: string) {
    const { remote, seed } = bare(sb.root, name);
    for (let i = 0; i < 300; i++) write(join(seed, `src/d${i % 20}/file${i}.txt`), `file ${i}\n${"x".repeat(200)}\n`);
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", "many files");
    git(seed, "push", "-q", "origin", "HEAD:main");
    return remote;
  }

  it("a tree of 300 files is checked out from one fetch, not from many small ones", async () => {
    const remote = wide("wide");
    const { id } = await capture(remote, "wide");
    const hooks = packCounter();
    hooks.reset();
    const r = await replayTurn({ source: core.source, turnId: id, into: target() });
    expect(r.match).toBe(true);
    expect(hooks.packs()).toBe(1);
  });

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("a fetch that runs longer than the step limit stops the replay, names the repo, empties the folder and kills its helpers", async () => {
    const remote = wide("slow");
    const { id } = await capture(remote, "slow");
    const hooks = packCounter();
    hooks.slow(true);
    const into = target();
    await expect(replayTurn({ source: core.source, turnId: id, into, stepTimeoutMs: 700 })).rejects.toThrow(/git fetch in .*ran longer than/);
    expect(entries(into)).toEqual([]);
    hooks.slow(false);
    const pid = hooks.slowPid();
    for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  }, 20_000);
});
