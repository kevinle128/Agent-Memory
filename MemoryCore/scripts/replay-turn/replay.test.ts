import { chmodSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bare, coreStore, git, gitOk, sandbox, write, type Sandbox } from "./harness.js";
import { replayTurn, resolveUrl } from "./replay.js";
import { Pane } from "./snapshot-double.js";
import { treeHash, treeHashV2 } from "./tree-hash.js";
import { READ_ALL } from "../../src/device-capture/read-access.js";

/**
 * Each layout is captured turn by turn with the snapshot double, stored through the real Core capture store, and every turn is
 * rebuilt by `replayTurn` from the history routes. The rebuilt folder must hash to the value recorded at the turn end.
 */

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

type Turns = { label: string; id: string; stored: boolean }[];
function recorder(pane: Pane) {
  const turns: Turns = [];
  return { turns, turn: async (label: string) => void turns.push({ label, ...(await core.turn(pane, label)) }) };
}

let out = 0;
async function verify(turns: Turns, expectedQuiet = 0) {
  expect(turns.filter((t) => !t.stored)).toHaveLength(expectedQuiet);
  for (const t of turns) {
    const into = join(sb.root, "replay", String(++out));
    const r = await replayTurn({ source: core.source, turnId: t.id, into });
    expect(r.match, `turn "${t.label}" rebuilt ${r.treeHash}, recorded ${r.expected}`).toBe(true);
  }
}

describe("replay of every layout, turn by turn", () => {
  it("a standalone repo: edits, ignored files, unicode, binary, rename, delete, exec bit, symlink, stash, branches, rebase, open merge conflict, squash and force-push", async () => {
    const { remote, seed } = bare(sb.root, "solo");
    const ws = join(sb.root, "solo-ws");
    git(sb.root, "clone", "-q", "-b", "main", remote, ws);
    const c = recorder(new Pane(ws, "solo"));
    await c.turn("start");
    await c.turn("a quiet turn right after the start");
    write(join(ws, "readme"), "edited\n");
    write(join(ws, "node_modules/a.js"), "1");
    write(join(ws, "k.local"), "ignored");
    await c.turn("tracked edit and ignored files");
    write(join(ws, "dir with space/tên file ü.txt"), "unicode\n");
    write(join(ws, "big.bin"), randomBytes(700_000));
    await c.turn("unicode name and a binary file");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "c1");
    git(ws, "push", "-q", "origin", "HEAD:main");
    await c.turn("commit and push");
    git(ws, "mv", "readme", "README.md");
    await c.turn("rename a tracked file");
    write(join(ws, "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(ws, "run.sh"), 0o755);
    symlinkSync("README.md", join(ws, "link-to-readme"));
    await c.turn("exec file and symlink");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "c2");
    await c.turn("commit, not pushed");
    chmodSync(join(ws, "run.sh"), 0o644);
    await c.turn("mode change only");
    git(ws, "stash", "-q");
    await c.turn("stash");
    git(ws, "stash", "pop", "-q");
    git(ws, "commit", "-qam", "c3");
    await c.turn("stash pop and commit");
    git(ws, "checkout", "-q", "-b", "side", "HEAD~2");
    write(join(ws, "side.txt"), "side\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "s1");
    await c.turn("another branch");
    git(ws, "checkout", "-q", "main");
    git(ws, "merge", "-q", "--no-edit", "side");
    await c.turn("merge commit");
    git(seed, "pull", "-q", "origin", "main");
    write(join(seed, "upstream.txt"), "up\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", "u1");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(ws, "fetch", "-q");
    git(ws, "rebase", "-q", "origin/main");
    await c.turn("rebase onto a moved upstream");
    write(join(seed, "upstream.txt"), "theirs\n");
    git(seed, "commit", "-qam", "u2");
    git(seed, "push", "-q", "origin", "HEAD:main");
    write(join(ws, "upstream.txt"), "mine\n");
    git(ws, "commit", "-qam", "m1");
    git(ws, "fetch", "-q");
    gitOk(ws, "merge", "-q", "origin/main");
    await c.turn("merge conflict left open");
    git(ws, "merge", "--abort");
    git(ws, "reset", "-q", "--soft", "origin/main");
    git(ws, "commit", "-qm", "squash all");
    git(ws, "push", "-q", "-f", "origin", "HEAD:main");
    await c.turn("squash everything and force-push");
    git(remote, "gc", "-q", "--prune=now");
    await c.turn("a quiet turn after the squash and gc");
    await verify(c.turns, 2);
  });

  it("a turn with no git field replays as the pane's newest stored state, and a turn of a pane with no stored state says so", async () => {
    const { remote } = bare(sb.root, "quiet");
    const ws = join(sb.root, "quiet-ws");
    git(sb.root, "clone", "-q", "-b", "main", remote, ws);
    const c = recorder(new Pane(ws, "quiet"));
    await c.turn("first");
    write(join(ws, "x.txt"), "x\n");
    await c.turn("an untracked file");
    await c.turn("nothing 1");
    await c.turn("nothing 2");
    core.calls.length = 0;
    await verify(c.turns, 2);
    // Only the pane's own session is read, never the whole history of the owner.
    expect(core.calls.filter((q) => !q.turn_id).length).toBeGreaterThan(0);
    expect(core.calls.filter((q) => !q.turn_id).every((q) => q.session_id === "quiet")).toBe(true);
    // The history holds the pane's turns as sessions: a turn of another session without any git state has nothing to rebuild.
    const stranger = new Pane(ws, "no-link-pane");
    const bare0 = await core.turnWithoutGit(stranger.id);
    await expect(replayTurn({ source: core.source, turnId: bare0, into: join(sb.root, "replay", "stranger") })).rejects.toThrow(/no earlier turn of its pane \(no-link-pane\)/);
  });

  it("a linked git worktree outside any master, pane in a subfolder", async () => {
    const { remote } = bare(sb.root, "wtrepo");
    const main = join(sb.root, "wt-main");
    git(sb.root, "clone", "-q", "-b", "main", remote, main);
    const wt = join(sb.root, "wt/NT-1");
    git(main, "worktree", "add", "-q", "-b", "feat/NT-1", wt, "main");
    mkdirSync(join(wt, "src"), { recursive: true });
    const c = recorder(new Pane(join(wt, "src"), "wt"));
    await c.turn("start");
    write(join(wt, "readme"), "wt edit\n");
    write(join(wt, "new.txt"), "n\n");
    await c.turn("edit and new file");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "w1");
    git(wt, "push", "-q", "origin", "feat/NT-1");
    await c.turn("commit and push the branch");
    write(join(wt, "readme"), "more\n");
    git(wt, "commit", "-qam", "w2");
    await c.turn("commit, not pushed");
    git(wt, "reset", "-q", "--soft", "main");
    git(wt, "commit", "-qm", "squash");
    git(wt, "push", "-q", "-f", "origin", "feat/NT-1");
    await c.turn("squash and force-push");
    git(remote, "gc", "-q", "--prune=now");
    await verify(c.turns);
  });

  for (const sub of [false, true]) {
    it(`a master repo with the task as a submodule and other submodules, one of them dirty${sub ? ", pane in a subfolder of the task repo" : ""}`, async () => {
      const x = sub ? "s" : "";
      const task = bare(sb.root, `${x}mtask`);
      const other = bare(sb.root, `${x}mother`);
      const third = bare(sb.root, `${x}mthird`);
      const master = bare(sb.root, `${x}mmaster`, { readme: "m\n", ".gitignore": "build/\n" });
      write(join(other.seed, "readme"), "v2\n");
      git(other.seed, "commit", "-qam", "v2");
      git(other.seed, "push", "-q", "origin", "HEAD:main");
      git(master.seed, "submodule", "-q", "add", "-b", "main", task.remote, "task");
      git(master.seed, "submodule", "-q", "add", "-b", "main", other.remote, "libs/other");
      git(master.seed, "submodule", "-q", "add", "-b", "main", third.remote, "libs/third");
      git(join(master.seed, "libs/other"), "checkout", "-q", "HEAD~1");
      write(join(master.seed, "plans/p.md"), "p\n");
      git(master.seed, "add", "-A");
      git(master.seed, "commit", "-qm", "subs");
      git(master.seed, "push", "-q", "origin", "HEAD:main");
      const ws = join(sb.root, `${x}m-ws`);
      git(sb.root, "clone", "-q", "--recurse-submodules", "-b", "main", master.remote, ws);
      git(join(ws, "task"), "checkout", "-q", "main");
      const cwd = sub ? join(ws, "task/src") : join(ws, "task");
      mkdirSync(cwd, { recursive: true });
      const c = recorder(new Pane(cwd, `m${x}`));
      await c.turn("start");
      write(join(ws, "plans/p.md"), "plan edit\n");
      await c.turn("only the master changes");
      write(join(ws, "task/src/a.ts"), "x\n");
      write(join(ws, "libs/third/dirty.txt"), "another submodule, dirty\n");
      await c.turn("task new file and a dirty other submodule");
      git(join(ws, "task"), "add", "-A");
      git(join(ws, "task"), "commit", "-qm", "t1");
      git(join(ws, "task"), "push", "-q", "origin", "HEAD:main");
      await c.turn("task commit and push, master pointer not committed");
      git(ws, "add", "task");
      git(ws, "commit", "-qm", "bump");
      git(ws, "push", "-q", "origin", "HEAD:main");
      await c.turn("master commit with the new pointer");
      git(join(ws, "libs/other"), "checkout", "-q", "main");
      await c.turn("another submodule moved, master not committed");
      git(join(ws, "task"), "reset", "-q", "--soft", "HEAD~1");
      git(join(ws, "task"), "commit", "-qm", "t1 again");
      git(join(ws, "task"), "push", "-q", "-f", "origin", "HEAD:main");
      await c.turn("task squash and force-push, master points to a lost commit");
      git(task.remote, "gc", "-q", "--prune=now");
      await verify(c.turns);
    });
  }

  for (const recorded of [true, false]) {
    it(`a submodule that was not initialised on the pane's machine ${recorded ? "stays an empty folder" : "is cloned, with a warning, when the plugin did not say which were initialised"}`, async () => {
      const x = recorded ? "ri" : "ro";
      const task = bare(sb.root, `${x}task`);
      const idle = bare(sb.root, `${x}idle`);
      const master = bare(sb.root, `${x}master`, { readme: "m\n" });
      git(master.seed, "submodule", "-q", "add", "-b", "main", task.remote, "task");
      git(master.seed, "submodule", "-q", "add", "-b", "main", idle.remote, "libs/idle");
      git(master.seed, "commit", "-qm", "subs");
      git(master.seed, "push", "-q", "origin", "HEAD:main");
      const ws = join(sb.root, `${x}-ws`);
      git(sb.root, "clone", "-q", "--recurse-submodules", "-b", "main", master.remote, ws);
      git(join(ws, "task"), "checkout", "-q", "main");
      git(ws, "submodule", "deinit", "-q", "-f", "libs/idle");
      const c = recorder(new Pane(join(ws, "task"), `pane-${x}`, recorded));
      await c.turn("start with libs/idle not initialised");
      write(join(ws, "task/a.txt"), "a\n");
      await c.turn("task file");
      for (const t of c.turns) {
        const r = await replayTurn({ source: core.source, turnId: t.id, into: join(sb.root, "replay", `${x}-${++out}`) });
        if (recorded) {
          expect(r.match).toBe(true);
          expect(r.warnings).toEqual([]);
          expect(readdirSync(join(r.into, "libs/idle"))).toEqual([]);
        } else {
          expect(r.match).toBe(false);
          expect(r.warnings.join()).toMatch(/does not say which submodules were initialised/);
          expect(readdirSync(join(r.into, "libs/idle")).length).toBeGreaterThan(0);
        }
      }
    });
  }

  it("nested: top, a mid submodule and a task submodule, edits in all three", async () => {
    const task = bare(sb.root, "ntask");
    const mid = bare(sb.root, "nmid");
    const top = bare(sb.root, "ntop");
    git(mid.seed, "submodule", "-q", "add", "-b", "main", task.remote, "task");
    git(mid.seed, "commit", "-qm", "add task");
    git(mid.seed, "push", "-q", "origin", "HEAD:main");
    git(top.seed, "submodule", "-q", "add", "-b", "main", mid.remote, "mid");
    git(top.seed, "submodule", "-q", "update", "--init", "--recursive");
    git(top.seed, "commit", "-qam", "add mid");
    git(top.seed, "push", "-q", "origin", "HEAD:main");
    const ws = join(sb.root, "n-ws");
    git(sb.root, "clone", "-q", "--recurse-submodules", "-b", "main", top.remote, ws);
    for (const d of ["mid", "mid/task"]) git(join(ws, d), "checkout", "-q", "main");
    const t = join(ws, "mid/task");
    const c = recorder(new Pane(t, "nested"));
    await c.turn("start");
    write(join(t, "readme"), "deep edit\n");
    write(join(ws, "mid/notes.md"), "mid uncommitted\n");
    write(join(ws, "top-notes.md"), "top uncommitted\n");
    await c.turn("edits in all three repos");
    git(t, "commit", "-qam", "d1");
    git(t, "push", "-q", "origin", "HEAD:main");
    await c.turn("task commit and push");
    git(join(ws, "mid"), "add", "-A");
    git(join(ws, "mid"), "commit", "-qm", "mid bump");
    git(join(ws, "mid"), "push", "-q", "origin", "HEAD:main");
    await c.turn("mid commit and push");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "top bump");
    git(ws, "push", "-q", "origin", "HEAD:main");
    await c.turn("top commit and push");
    git(t, "reset", "-q", "--soft", "HEAD~1");
    git(t, "commit", "-qm", "d1 squashed");
    git(t, "push", "-q", "-f", "origin", "HEAD:main");
    await c.turn("task squash and force-push");
    git(task.remote, "gc", "-q", "--prune=now");
    await verify(c.turns);
  });

  it("two panes on one task branch: pane B squashes and force-pushes, the remote is garbage-collected", async () => {
    const { remote } = bare(sb.root, "tp");
    const A = join(sb.root, "tpA");
    const B = join(sb.root, "tpB");
    git(sb.root, "clone", "-q", "-b", "main", remote, A);
    git(sb.root, "clone", "-q", "-b", "main", remote, B);
    git(A, "checkout", "-q", "-b", "feat/NT-2");
    const a = recorder(new Pane(A, "paneA"));
    const b = recorder(new Pane(B, "paneB"));
    await a.turn("A start");
    write(join(A, "f.txt"), "a1\n");
    git(A, "add", "-A");
    git(A, "commit", "-qm", "a1");
    git(A, "push", "-q", "origin", "feat/NT-2");
    await a.turn("A commit and push");
    write(join(A, "f.txt"), "a2\n");
    await a.turn("A uncommitted edit");
    git(B, "fetch", "-q");
    git(B, "checkout", "-q", "-b", "feat/NT-2", "origin/feat/NT-2");
    await b.turn("B start on the pushed branch");
    write(join(B, "g.txt"), "b1\n");
    git(B, "add", "-A");
    git(B, "commit", "-qm", "b1");
    await b.turn("B commit");
    git(B, "reset", "-q", "--soft", "main");
    git(B, "commit", "-qm", "squash a1 and b1");
    git(B, "push", "-q", "-f", "origin", "feat/NT-2");
    await b.turn("B squash and force-push");
    git(remote, "gc", "-q", "--prune=now");
    await a.turn("A quiet turn after B rewrote the branch");
    await b.turn("B quiet turn");
    await verify([...a.turns, ...b.turns], 2);
  });

  it("a repo with no origin/HEAD anchors on the empty tree and replays after its commit is force-pushed away", async () => {
    const { remote } = bare(sb.root, "nohead");
    const ws = join(sb.root, "nohead-ws");
    git(sb.root, "clone", "-q", "-b", "main", remote, ws);
    git(ws, "remote", "set-head", "origin", "-d");
    const c = recorder(new Pane(ws, "nohead"));
    await c.turn("start");
    write(join(ws, "a.txt"), "a\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "a");
    git(ws, "push", "-q", "origin", "HEAD:main");
    await c.turn("commit and push");
    git(ws, "reset", "-q", "--hard", "HEAD~1");
    git(ws, "push", "-q", "-f", "origin", "HEAD:main");
    git(remote, "gc", "-q", "--prune=now");
    await verify(c.turns.slice(0, 1));
  });

  it("a repo with no remote at all replays from a fresh repo", async () => {
    const ws = join(sb.root, "noremote");
    mkdirSync(ws);
    git(ws, "init", "-q");
    write(join(ws, "a.txt"), "a\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "a");
    const c = recorder(new Pane(ws, "noremote"));
    await c.turn("start");
    write(join(ws, "b.txt"), "b\n");
    await c.turn("new file");
    await verify(c.turns);
  });

  it("a state with thousands of files and a big blob, in one manifest", async () => {
    const { remote } = bare(sb.root, "many");
    const ws = join(sb.root, "many-ws");
    git(sb.root, "clone", "-q", "-b", "main", remote, ws);
    for (let i = 0; i < 3000; i++) writeFileSync(join(ws, `f-${i}.txt`), `note ${i}\n`.repeat(i % 7 === 0 ? 400 : 1));
    write(join(ws, "big.bin"), randomBytes(1_200_000));
    const c = recorder(new Pane(ws, "many"));
    await c.turn("many files");
    await verify(c.turns);
  });
});

describe("tree hash", () => {
  it("equals the value the plugin records for a fixed workspace", async () => {
    const ws = join(sb.root, "golden");
    mkdirSync(ws);
    git(ws, "init", "-q");
    write(join(ws, "a.txt"), "hello\n");
    write(join(ws, ".gitignore"), "ignored/\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "i");
    write(join(ws, "bin/run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(ws, "bin/run.sh"), 0o755);
    symlinkSync("a.txt", join(ws, "link"));
    write(join(ws, "dir with space/é.txt"), "x");
    write(join(ws, "empty"), "");
    write(join(ws, "ignored/z"), "z");
    write(join(ws, "a.txt"), "edited\n");
    // Computed by the plugin's own snapshot code (server/capture-git.ts of the plugin release that sends each version) on this workspace.
    expect(await treeHash(ws, [])).toBe("810b07f9e13f9989e5eefd2d40ecf816027780a53cb5816476c3c0b9b1cc5fb2");
    expect(await treeHashV2(ws, [])).toBe("f6d1ab86030b4f6d5080db8869eba25b0cdaf56a7dfba5a6feab147f8d47761b");
  });
});

describe("submodule addresses", () => {
  it("a relative address is resolved against the remote of the parent", () => {
    expect(resolveUrl("https://host/org/master.git", "../task.git")).toBe("https://host/org/task.git");
    expect(resolveUrl("git@host:org/master.git", "../task.git")).toBe("git@host:org/task.git");
    expect(resolveUrl("/srv/git/master.git", "./libs/x.git")).toBe("/srv/git/master.git/libs/x.git");
    expect(resolveUrl("https://host/a.git", "https://other/b.git")).toBe("https://other/b.git");
  });
});
