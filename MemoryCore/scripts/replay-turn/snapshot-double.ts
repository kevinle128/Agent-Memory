import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { treeHash, treeHashV2 } from "./tree-hash.js";

/**
 * Test double of the plugin's git snapshot: it writes the records the plugin writes (checkpoint with anchor and patches, changes with
 * untracked files, every dirty submodule, manifest values inline up to 4 KiB and as blobs above) for a pane folder. The tests send
 * them through the real Core store and replay them.
 */

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const INLINE_BYTES = 4096;
const PATCH_FLAGS = ["--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const g = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 30 });
const gs = (dir: string, ...args: string[]) => g(dir, ...args).toString("utf8").trim();
const gOpt = (dir: string, ...args: string[]) => {
  try {
    return gs(dir, ...args);
  } catch {
    return "";
  }
};

export type Value = string | { sha256: string; size: number; total: number };
interface Untracked {
  path: string;
  mode: number;
  link?: string;
  data?: Value;
}
interface Repo {
  path: string;
  dir: string;
}
export interface PaneState {
  repos: Record<string, string>;
  subs: Record<string, string>;
  changes: string | null;
  init: string[];
}
export interface Snapshot {
  content: { checkpoint?: unknown; changes: unknown };
  blobs: Map<string, Buffer>;
  treeHash: string;
}

const CHUNK = 192 * 1024;

export class Pane {
  state: PaneState | undefined;
  /** `initialized` false imitates an older plugin: it does not record which submodules were initialised, and sends the version 1 hash. */
  constructor(
    readonly cwd: string,
    readonly id: string,
    private readonly initialized = true,
  ) {}

  private blobs = new Map<string, Buffer>();
  private value(bytes: Buffer): Value {
    if (bytes.length <= INLINE_BYTES) return bytes.toString("base64");
    const sha256 = sha(bytes);
    this.blobs.set(sha256, bytes);
    return { sha256, size: bytes.length, total: Math.ceil(bytes.length / CHUNK) };
  }
  private keyOf = (v: Value) => (typeof v === "string" ? sha(v) : v.sha256);

  private repos(): Repo[] {
    const dirs = [realpathSync(gs(this.cwd, "rev-parse", "--show-toplevel"))];
    for (;;) {
      const up = gs(dirs.at(-1)!, "rev-parse", "--show-superproject-working-tree");
      if (!up) break;
      dirs.push(realpathSync(up));
    }
    dirs.reverse();
    return dirs.map((dir) => ({ path: relative(dirs[0]!, dir) || ".", dir }));
  }

  private subsOf(top: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of g(top, "submodule", "status", "--recursive").toString().split("\n")) {
      const m = /^.([0-9a-f]{40,64}) (.+?)(?: \([^()]*\))?$/.exec(line);
      if (m) out[m[2]!] = m[1]!;
    }
    return out;
  }

  private patch(repo: Repo, ...range: string[]): Value {
    const extra = existsSync(join(repo.dir, ".gitmodules")) ? ["--ignore-submodules=all"] : [];
    return this.value(g(repo.dir, "diff", ...PATCH_FLAGS, ...extra, ...range));
  }

  async take(): Promise<Snapshot | null> {
    this.blobs = new Map();
    const repos = this.repos();
    const heads = Object.fromEntries(repos.map((r) => [r.path, gs(r.dir, "rev-parse", "HEAD")]));
    const subs = this.subsOf(repos[0]!.dir);
    const prev = this.state;
    const init = Object.keys(subs).filter((p) => existsSync(join(repos[0]!.dir, p, ".git")));
    const same = (a: Record<string, string>, b: Record<string, string>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
    const moved = !prev || !same(prev.repos, heads) || !same(prev.subs, subs) || (this.initialized && prev.init.join() !== init.join());
    let checkpoint: unknown;
    if (moved) {
      const list = repos.map((r) => {
        const base = prev?.repos[r.path];
        if (base !== undefined) return { path: r.path, head: heads[r.path]!, patch: base === heads[r.path] ? "" : this.patch(r, base, heads[r.path]!) };
        const ref = gOpt(r.dir, "rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD");
        const anchor = (ref && gOpt(r.dir, "merge-base", heads[r.path]!, ref)) || EMPTY_TREE;
        return { path: r.path, head: heads[r.path]!, anchor, patch: this.patch(r, anchor, heads[r.path]!) };
      });
      const remote = gOpt(repos[0]!.dir, "remote", "get-url", "origin");
      checkpoint = { taken_at: Date.now(), top_remote: remote, repos: list, submodules: subs, ...(this.initialized ? { initialized: init } : {}) };
    }
    // Other initialised submodules are part of the workspace: their uncommitted files go with the chain's.
    const others: Repo[] = Object.entries(subs)
      .filter(([p]) => heads[p] === undefined && existsSync(join(repos[0]!.dir, p, ".git")))
      .map(([p]) => ({ path: p, dir: join(repos[0]!.dir, p) }));
    const againstHead = { ...heads, ...Object.fromEntries(others.map((o) => [o.path, subs[o.path]!])) };
    const changed: { path: string; diff: Value; untracked: Untracked[] }[] = [];
    const keys: unknown[] = [];
    for (const repo of [...repos, ...others]) {
      const diff = this.patch(repo, againstHead[repo.path]!);
      const untracked: Untracked[] = g(repo.dir, "ls-files", "--others", "--exclude-standard", "-z")
        .toString()
        .split("\0")
        .filter(Boolean)
        .flatMap((name): Untracked[] => {
          const full = join(repo.dir, name);
          const st = lstatSync(full);
          const mode = st.mode & 0o777;
          if (st.isSymbolicLink()) return [{ path: name, mode, link: readlinkSync(full) }];
          return st.isFile() ? [{ path: name, mode, data: this.value(readFileSync(full)) }] : [];
        });
      if (others.includes(repo) && diff === "" && untracked.length === 0) continue;
      changed.push({ path: repo.path, diff, untracked });
      keys.push([repo.path, this.keyOf(diff), untracked.map((u) => [u.path, u.mode, u.link, u.data === undefined ? null : this.keyOf(u.data)])]);
    }
    const digest = sha(JSON.stringify(keys));
    if (!moved && digest === prev!.changes) return null;
    this.state = { repos: heads, subs, changes: digest, init };
    return { content: { ...(checkpoint ? { checkpoint } : {}), changes: { ...(this.initialized ? { tree_hash_version: 2 } : {}), repos: changed } }, blobs: this.blobs, treeHash: await (this.initialized ? treeHashV2 : treeHash)(repos[0]!.dir, Object.keys(subs)) };
  }
}
