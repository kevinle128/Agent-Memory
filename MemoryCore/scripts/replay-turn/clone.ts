import { spawn } from "node:child_process";
import { mkdir, realpath, statfs, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { git, ReplayError } from "./git.js";

/**
 * Small repos for a replay. A repo is opened empty and gets only what the replay needs: the commits it asks for, one at a time and
 * without history (`--depth=1`), with no file contents (`--filter=blob:none`); git then loads the files of the checked-out commit
 * and of the patches when it needs them. A server that does not take a commit by its id gets one ordinary fetch of its branches
 * (still without file contents); a server that cannot filter sends the files too, for the requested commits only.
 */

export interface Repo {
  dir: string;
  /** The address of the remote; "" for a repo with no remote. */
  url: string;
  /** The branches were fetched in full already: a commit that is still missing is not on the remote. */
  full: boolean;
}

/** Where a commit is looked for in the clone only: git must not fetch it behind our back (an older git ignores this and may). */
const LOCAL_ONLY = { GIT_NO_LAZY_FETCH: "1" };

export async function hasCommit(dir: string, sha: string): Promise<boolean> {
  // The commit-graph file can list a commit whose objects a gc removed, so ask for its tree without it.
  return (await git(dir, ["ls-tree", sha], { ok: true, extra: ["-c", "core.commitGraph=false"], vars: LOCAL_ONLY })).code === 0;
}

/**
 * An empty repo in `dir` with `url` as its remote. With `reference` (a clone of the same repo that is already on this machine) the
 * objects of that clone are used instead of being downloaded again; a folder that is no repo is ignored.
 */
export async function openRepo(dir: string, url: string, reference?: string): Promise<Repo> {
  if (url.startsWith("-")) throw new ReplayError(`refused remote address ${JSON.stringify(url.slice(0, 100))}`);
  await git(dir, ["init", "-q"]);
  if (url) {
    await git(dir, ["config", "--", "remote.origin.url", url]);
    await git(dir, ["config", "--", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
  }
  if (reference) {
    const objects = (await git(reference, ["rev-parse", "--git-path", "objects"], { ok: true })).stdout.toString("utf8").trim();
    if (objects) {
      const abs = await realpath(isAbsolute(objects) ? objects : resolve(reference, objects)).catch(() => null);
      if (abs) {
        await mkdir(join(dir, ".git", "objects", "info"), { recursive: true });
        await writeFile(join(dir, ".git", "objects", "info", "alternates"), `${abs}\n`);
      }
    }
  }
  return { dir, url, full: false };
}

/** Makes `sha` present in the repo when the remote has it. False when it has not. */
export async function ensureCommit(repo: Repo, sha: string): Promise<boolean> {
  if (await hasCommit(repo.dir, sha)) return true;
  if (!repo.url || repo.full) return false;
  const one = await git(repo.dir, ["fetch", "-q", "--depth=1", "--filter=blob:none", "origin", sha], { ok: true });
  if (one.code === 0 && (await hasCommit(repo.dir, sha))) return true;
  // The server did not give that commit: it may not take commits by id, or it does not have it. Look at its branches once.
  repo.full = true;
  await git(repo.dir, ["fetch", "-q", "--filter=blob:none", "origin"]);
  return hasCommit(repo.dir, sha);
}

/** Bytes that a program may still write on the drive that holds `path`. */
export type FreeSpace = (path: string) => Promise<number>;
export const freeSpace: FreeSpace = async (path) => {
  const s = await statfs(path);
  return Number(s.bavail) * Number(s.bsize);
};

/** Size of a folder in bytes (`du`), for the progress lines. 0 when it cannot be measured. */
export function folderSize(dir: string): Promise<number> {
  return new Promise((done) => {
    const child = spawn("du", ["-sk", dir], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("error", () => done(0));
    child.on("close", () => done((Number.parseInt(out, 10) || 0) * 1024));
  });
}

export const GIB = 1024 ** 3;
export const human = (bytes: number) => (bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`);
