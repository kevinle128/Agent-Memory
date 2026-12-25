import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bare, git, sandbox, write, type Sandbox } from "./harness.js";
import { patchPaths, safeRel, unquote } from "./guard.js";
import { replayTurn } from "./replay.js";
import type { CapturedTurn, ReplaySource, Untracked } from "./source.js";
import { treeHash } from "./tree-hash.js";

/**
 * A stored record is data from another machine. These tests hand the replay records with hostile paths and check that nothing is
 * written outside the target folder, that the folder is left empty after a refusal, and that a good record still replays.
 */

let sb: Sandbox;
let remote = "";
let head = "";
let outside = "";
beforeAll(() => {
  sb = sandbox();
  const b = bare(sb.root, "victim");
  remote = b.remote;
  // The remote also holds a symlink to a folder outside the replay: a file below it must never be written.
  outside = join(sb.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(b.seed, "docs"));
  git(b.seed, "add", "-A");
  git(b.seed, "commit", "-qm", "docs link");
  git(b.seed, "push", "-q", "origin", "HEAD:main");
  head = git(b.seed, "rev-parse", "HEAD");
});
afterAll(() => sb.restore());

const b64 = (t: string | Buffer) => Buffer.from(t).toString("base64");
const newFilePatch = (path: string, body = "x") => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${body}\n`;

/** One turn whose checkpoint is a real commit of the remote and whose changes are the given ones. */
function source(changes: { diff?: string; untracked?: Untracked[] }, o: { blobs?: Record<string, Buffer>; failBlob?: boolean } = {}): ReplaySource {
  const turn: CapturedTurn = {
    turn_id: "t1",
    session_id: "p",
    ended_at: 1,
    git: {
      pane: "p",
      tree_hash: "0".repeat(64),
      checkpoint: { taken_at: 1, top_remote: remote, repos: [{ path: ".", head, patch: "" }], submodules: {} },
      changes: { repos: [{ path: ".", diff: b64(changes.diff ?? ""), untracked: changes.untracked ?? [] }] },
    },
  };
  return {
    turn: async () => turn,
    turnsBefore: async function* () {},
    blobSlice: async (_t, sha, offset, length) => {
      if (o.failBlob) throw new Error("blob store is gone");
      const data = o.blobs?.[sha];
      if (!data) throw new Error("no such blob");
      return { size: data.length, data: data.subarray(offset, offset + length) };
    },
  };
}

let n = 0;
const intoDir = () => join(sb.root, "into", String(++n));
// A refusal before anything was cloned does not even make the folder; a later one leaves it empty.
const entries = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
const refused = async (changes: Parameters<typeof source>[0], match: RegExp, o: Parameters<typeof source>[1] = {}) => {
  const into = intoDir();
  await expect(replayTurn({ source: source(changes, o), turnId: "t1", into })).rejects.toThrow(match);
  expect(entries(into)).toEqual([]);
  return into;
};

describe("stored paths that must never be written", () => {
  it("a recorded hash of a version this tool does not know is not compared, and the result says so", async () => {
    const s = source({ untracked: [] });
    const turn = s.turn;
    s.turn = async (id) => {
      const t = await turn(id);
      if (t?.git?.changes) t.git.changes.tree_hash_version = 99;
      return t;
    };
    const r = await replayTurn({ source: s, turnId: "t1", into: intoDir() });
    expect(r.match).toBeNull();
    expect(r.treeHash).toBeUndefined();
    expect(r.warnings.join()).toContain("version 99");
  });

  it("a good record replays (control)", async () => {
    const into = intoDir();
    const r = await replayTurn({ source: source({ untracked: [{ path: "new/a.txt", mode: 0o644, data: b64("hi") }] }), turnId: "t1", into });
    expect(readFileSync(join(into, "new/a.txt"), "utf8")).toBe("hi");
    expect(r.treeHash).toBe(await treeHash(into, []));
    // The recorded hash of this fake turn is zeros, so the comparison reports a mismatch.
    expect(r.match).toBe(false);
  });

  it("an absolute path in an untracked file", async () => {
    const target = join(outside, "abs.txt");
    await refused({ untracked: [{ path: target, mode: 0o644, data: b64("x") }] }, /absolute/);
    expect(existsSync(target)).toBe(false);
  });

  it("a ../ path in an untracked file", async () => {
    await refused({ untracked: [{ path: "../../escape.txt", mode: 0o644, data: b64("x") }] }, /\.\./);
    expect(existsSync(join(sb.root, "escape.txt"))).toBe(false);
  });

  it("a ../ path inside a patch", async () => {
    await refused({ diff: newFilePatch("../escape-patch.txt") }, /\.\.|outside|invalid|refus/i);
    expect(existsSync(join(sb.root, "escape-patch.txt"))).toBe(false);
    expect(existsSync(join(sb.root, "into", "escape-patch.txt"))).toBe(false);
  });

  it("an old name of a rename that leaves the folder", async () => {
    const patch = "diff --git a/../victim b/moved\nsimilarity index 100%\nrename from ../victim\nrename to moved\n";
    await refused({ diff: patch }, /\.\.|outside|invalid|refus|git apply/i);
  });

  it("a NUL byte, a backslash and a .git folder in an untracked path", async () => {
    await refused({ untracked: [{ path: "a\0b", mode: 0o644, data: b64("x") }] }, /NUL/);
    await refused({ untracked: [{ path: "a\\..\\b", mode: 0o644, data: b64("x") }] }, /backslash/);
    await refused({ untracked: [{ path: ".git/hooks/post-checkout", mode: 0o755, data: b64("#!/bin/sh\ntouch /tmp/pwned\n") }] }, /\.git/);
    await refused({ untracked: [{ path: "sub/.GIT/config", mode: 0o644, data: b64("x") }] }, /\.git/);
  });

  it("a stored symlink folder followed by a file inside it", async () => {
    await refused(
      {
        untracked: [
          { path: "linked", mode: 0o777, link: outside },
          { path: "linked/pwn.txt", mode: 0o644, data: b64("x") },
        ],
      },
      /symlink/,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it("a file below a symlink that the remote itself holds", async () => {
    await refused({ untracked: [{ path: "docs/pwn.txt", mode: 0o644, data: b64("x") }] }, /symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("a symlink is stored as a link and never followed", async () => {
    const into = intoDir();
    await replayTurn({ source: source({ untracked: [{ path: "link", mode: 0o777, link: "/etc/passwd" }] }), turnId: "t1", into });
    expect(readFileSync(join(into, "link")).length).toBeGreaterThan(0);
    expect(git(into, "ls-files", "--others", "--exclude-standard")).toContain("link");
  });

  it("a stored path that is not text, or a mode that is not a number", async () => {
    await refused({ untracked: [{ path: 5 as never, mode: 0o644 }] }, /empty or not a text/);
    await refused({ untracked: [{ path: "a", mode: "rw" as never }] }, /bad mode/);
  });

  it("a target folder reached through a symlinked path is resolved first, so nothing lands in the link's own folder", async () => {
    const real = join(sb.root, "real-target");
    mkdirSync(real);
    symlinkSync(real, join(sb.root, "via-link"));
    const r = await replayTurn({ source: source({ untracked: [{ path: "f.txt", mode: 0o644, data: b64("ok") }] }), turnId: "t1", into: join(sb.root, "via-link", "out") });
    expect(r.into).toBe(join(real, "out"));
    expect(readFileSync(join(real, "out", "f.txt"), "utf8")).toBe("ok");
  });
});

describe("the target folder", () => {
  it("a folder that is not empty is refused and left as it was", async () => {
    const into = intoDir();
    mkdirSync(into, { recursive: true });
    writeFileSync(join(into, "keep.txt"), "mine");
    await expect(replayTurn({ source: source({}), turnId: "t1", into })).rejects.toThrow(/not empty/);
    expect(readFileSync(join(into, "keep.txt"), "utf8")).toBe("mine");
    expect(entries(into)).toEqual(["keep.txt"]);
  });

  it("a failure after the clone and a part of the files removes everything that was created", async () => {
    const data = Buffer.from("x".repeat(10_000));
    const sha = (await import("node:crypto")).createHash("sha256").update(data).digest("hex");
    const into = intoDir();
    const src = source(
      { untracked: [{ path: "first.txt", mode: 0o644, data: b64("fine") }, { path: "second.bin", mode: 0o644, data: { sha256: sha, size: data.length } }] },
      { failBlob: true },
    );
    await expect(replayTurn({ source: src, turnId: "t1", into })).rejects.toThrow(/blob store is gone/);
    expect(entries(into)).toEqual([]);
  });

  it("a blob that does not match its hash is refused and the folder is left empty", async () => {
    const data = Buffer.from("y".repeat(5000));
    const wrong = "a".repeat(64);
    await refused({ untracked: [{ path: "bad.bin", mode: 0o644, data: { sha256: wrong, size: data.length } }] }, /does not match its hash/, { blobs: { [wrong]: data } });
  });

  it("an abort in the middle of the files stops the replay and leaves the folder empty", async () => {
    const stop = new AbortController();
    const data = Buffer.from("z".repeat(3000));
    const sha = (await import("node:crypto")).createHash("sha256").update(data).digest("hex");
    const base = source({ untracked: [{ path: "a.txt", mode: 0o644, data: b64("fine") }, { path: "big.bin", mode: 0o644, data: { sha256: sha, size: data.length } }] }, { blobs: { [sha]: data } });
    const src: ReplaySource = { ...base, blobSlice: async (...a) => (stop.abort(), base.blobSlice(...a)) };
    const into = intoDir();
    await expect(replayTurn({ source: src, turnId: "t1", into, signal: stop.signal })).rejects.toThrow(/interrupted/);
    expect(entries(into)).toEqual([]);
  });

  it("a remote that cannot be cloned leaves the folder empty", async () => {
    const into = intoDir();
    const src = source({});
    const t = (await src.turn("t1"))!;
    t.git!.checkpoint!.top_remote = join(sb.root, "does-not-exist.git");
    await expect(replayTurn({ source: src, turnId: "t1", into })).rejects.toThrow(/git fetch failed/);
    expect(entries(into)).toEqual([]);
  });

  it("a turn that is not in the history, and one whose snapshot failed, are refused before anything is made", async () => {
    const into = join(sb.root, "never-made");
    const gone: ReplaySource = { turn: async () => null, turnsBefore: async function* () {}, blobSlice: async () => Promise.reject(new Error("unused")) };
    await expect(replayTurn({ source: gone, turnId: "x", into })).rejects.toThrow(/not in the history/);
    expect(existsSync(into)).toBe(false);
    const failed: ReplaySource = { ...gone, turn: async () => ({ turn_id: "x", session_id: "p", ended_at: 1, git: { pane: "p", error: "timeout" } }) };
    await expect(replayTurn({ source: failed, turnId: "x", into })).rejects.toThrow(/timeout/);
    expect(existsSync(into)).toBe(false);
  });
});

describe("path checks", () => {
  it("safeRel accepts clean relative paths and refuses the rest", () => {
    expect(safeRel("a/b c/é.txt", "t")).toBe("a/b c/é.txt");
    expect(safeRel(".", "t", { repo: true })).toBe(".");
    for (const bad of ["", "/a", "a//b", "a/", "./a", "a/./b", "a/../b", "..", "C:/x", "a/.git/x", "a\\b"]) expect(() => safeRel(bad, "t")).toThrow();
    expect(() => safeRel(".", "t")).toThrow();
  });

  it("unquote reads the names git writes in a patch header", () => {
    expect(unquote('"caf\\303\\251"')).toBe("café");
    expect(unquote('"a\\tb\\"c\\\\d"')).toBe('a\tb"c\\d');
    expect(unquote("plain")).toBe("plain");
  });

  it("patchPaths lists every path of a patch, including renames", async () => {
    write(join(sb.root, "pp", "a.txt"), "1\n");
    const dir = join(sb.root, "pp");
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "i");
    git(dir, "mv", "a.txt", "b.txt");
    write(join(dir, "c d/é.txt"), "x");
    git(dir, "add", "-A");
    const patch = Buffer.from(git(dir, "diff", "--binary", "--cached", "HEAD") + "\n");
    expect((await patchPaths(patch, "t")).sort()).toEqual(["b.txt", "a.txt", "b.txt", "c d/é.txt"].sort());
  });
});
