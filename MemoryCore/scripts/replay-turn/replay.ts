import { chmod, mkdir, open, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensureDirs, patchPaths, safeRel, under } from "./guard.js";
import { checkAbort, git, gitText, ReplayError, withSignal } from "./git.js";
import { readValue, streamValue, type CapturedTurn, type Changes, type Checkpoint, type RepoCheckpoint, type ReplaySource, type Untracked } from "./source.js";
import { treeHash, treeHashV2 } from "./tree-hash.js";
import { ensureCommit, folderSize, freeSpace as realFreeSpace, GIB, human, openRepo, type FreeSpace, type Repo } from "./clone.js";

/**
 * Rebuilds the files of one captured turn in an empty folder: the top repo cloned from its remote, every tracked repo at the newest
 * stored commit that the remote still has (else at the pane's anchor) plus the patches after it, the other submodules at the commits
 * of the checkpoint, then the uncommitted changes of the turn. The result is hashed and compared with the hash the plugin recorded.
 */

const SHA = /^[0-9a-f]{40,64}$/;
const EMPTY_TREES = new Set(["4b825dc642cb6eb9a060e54bf8d69288fbee4904", "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"]);

export interface ReplayResult {
  into: string;
  /** The hash of the rebuilt files; undefined when the recorded hash has a version this tool cannot compute. */
  treeHash: string | undefined;
  /** The hash the plugin recorded for the turn; undefined when the turn has none. */
  expected: string | undefined;
  /** null when there is nothing to compare with. */
  match: boolean | null;
  /** Things that can make the rebuilt folder differ from the original although nothing failed. */
  warnings: string[];
}

interface Located {
  turnId: string;
  treeHash?: string;
  checkpoint?: Checkpoint;
  changes?: Changes;
}
interface Item {
  turnId: string;
  r: RepoCheckpoint;
  patch: Buffer;
}

async function stateOf(src: ReplaySource, t: CapturedTurn): Promise<Located> {
  const g = t.git!;
  if (!g.manifest) return { turnId: t.turn_id, treeHash: g.tree_hash, checkpoint: g.checkpoint, changes: g.changes };
  let content: { checkpoint?: Checkpoint; changes?: Changes };
  try {
    content = JSON.parse((await readValue(src, t.turn_id, g.manifest)).toString("utf8"));
  } catch (e) {
    throw new ReplayError(`the git manifest of turn ${t.turn_id} cannot be read: ${(e as Error).message}`);
  }
  return { turnId: t.turn_id, treeHash: g.tree_hash, checkpoint: content.checkpoint, changes: content.changes };
}

/**
 * The states of the turn's pane at or before the turn, newest first, back to the newest anchor of every repo of the newest checkpoint.
 * A turn that stored no git state (nothing changed in it) is the state of the pane's newest earlier turn that has one. For a turn of
 * a Paseo pane `session_id` is the pane id, so only that session's turns are read.
 */
async function collect(src: ReplaySource, target: CapturedTurn): Promise<Located[]> {
  const g = target.git;
  if (g?.error) throw new ReplayError(`the git snapshot of turn ${target.turn_id} failed when it was taken: ${g.error}`);
  const pane = g?.pane ?? target.session_id;
  const found: Located[] = [];
  const anchored = new Set<string>();
  let last: Checkpoint | undefined;
  let changes = false;
  const take = (l: Located) => {
    found.push(l);
    last ??= l.checkpoint;
    changes ||= l.changes !== undefined;
    for (const r of l.checkpoint?.repos ?? []) if (r.anchor !== undefined) anchored.add(r.path);
  };
  const done = () => last !== undefined && changes && last.repos.every((r) => anchored.has(r.path));
  if (g) take(await stateOf(src, target));
  if (!done())
    for await (const t of src.turnsBefore(target, pane)) {
      checkAbort();
      if (t.git?.pane !== pane || t.git.error) continue;
      take(await stateOf(src, t));
      if (done()) break;
    }
  if (found.length === 0) throw new ReplayError(`turn ${target.turn_id} has no git state, and no earlier turn of its pane (${pane}) has one: no task was linked to the pane`);
  return found;
}

/** The checkpoints of one repo from its newest anchor on, oldest first. */
function chainOf(found: Located[], path: string): { turnId: string; r: RepoCheckpoint }[] {
  const chain: { turnId: string; r: RepoCheckpoint }[] = [];
  for (const l of found) {
    const r = l.checkpoint?.repos.find((x) => x.path === path);
    if (!r) continue;
    chain.push({ turnId: l.turnId, r });
    if (r.anchor !== undefined) break;
  }
  return chain.reverse();
}

/** The address of a submodule in the `.gitmodules` of its parent; a relative address is resolved against the parent's remote. */
export async function submoduleUrl(parentDir: string, subRel: string, parentRemote: string): Promise<string> {
  const file = join(parentDir, ".gitmodules");
  if (!(await stat(file).then(() => true, () => false))) throw new ReplayError(`${parentDir} has no .gitmodules, so the address of ${subRel} is unknown`);
  const paths = (await git(parentDir, ["config", "-f", file, "-z", "--get-regexp", "^submodule\\..*\\.path$"], { ok: true })).stdout.toString("utf8").split("\0");
  for (const entry of paths) {
    const [key, value] = entry.split("\n");
    if (value !== subRel || !key) continue;
    const name = key.slice("submodule.".length, -".path".length);
    const url = (await gitText(parentDir, ["config", "-f", file, "--get", `submodule.${name}.url`])).trim();
    return withScpUser(resolveUrl(parentRemote, url));
  }
  throw new ReplayError(`.gitmodules of ${parentDir} does not list ${subRel}`);
}

/**
 * A remote in SCP form (`host:path`) with no user gets `git@`: the capture strips the user from a remote, and ssh then uses the
 * local user name. Every other form (URLs, local paths, SCP with a user) is returned as it is.
 */
export function withScpUser(remote: string): string {
  return /^[A-Za-z0-9._-]{2,}:(?!\/\/)/.test(remote) ? `git@${remote}` : remote;
}

export function resolveUrl(base: string, url: string): string {
  if (!/^\.\.?\//.test(url)) return url;
  let b = base.replace(/\/+$/, "");
  let u = url;
  for (;;) {
    if (u.startsWith("./")) u = u.slice(2);
    else if (u.startsWith("../")) {
      u = u.slice(3);
      const i = Math.max(b.lastIndexOf("/"), b.lastIndexOf(":"));
      if (i < 0) throw new ReplayError(`cannot resolve ${url} against ${base}`);
      b = b.slice(0, i);
    } else break;
  }
  return `${b}/${u}`;
}

const apply = async (dir: string, patch: Buffer) => void (patch.length > 0 && (await git(dir, ["apply", "--binary", "-"], { input: patch })));

async function checkout(repo: Repo, sha: string, what: string): Promise<void> {
  if (!(await ensureCommit(repo, sha))) throw new ReplayError(`${what}: commit ${sha} is not in the remote any more`);
  await git(repo.dir, ["checkout", "-q", "-f", "--detach", sha]);
}

/** One repo at the newest commit of its chain that the clone has, then the patches after it; else at the anchor with every patch. */
async function rebuild(repo: Repo, path: string, chain: Item[]): Promise<void> {
  const dir = repo.dir;
  let start = -1;
  for (let i = chain.length - 1; i >= 0 && start < 0; i--) if (await ensureCommit(repo, chain[i]!.r.head)) start = i;
  if (start >= 0) await checkout(repo, chain[start]!.r.head, path);
  else {
    const anchor = chain[0]?.r.anchor;
    if (!anchor) throw new ReplayError(`${path}: no stored commit is in the remote any more, and its chain has no anchor`);
    // The empty tree is no commit: a repo that was opened empty already holds nothing.
    if (!EMPTY_TREES.has(anchor)) await checkout(repo, anchor, path);
  }
  for (const item of chain.slice(start + 1)) await apply(dir, item.patch);
}

async function emptyDir(dir: string): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) await rm(join(dir, name), { recursive: true, force: true });
}

async function writeUntracked(root: string, repoPath: string, u: Untracked, turnId: string, src: ReplaySource, known: Set<string>): Promise<void> {
  const rel = repoPath === "." ? u.path : `${repoPath}/${u.path}`;
  checkAbort();
  const parts = rel.split("/");
  const dir = await ensureDirs(root, parts.slice(0, -1), known);
  const full = join(dir, parts.at(-1)!);
  under(root, rel);
  // A symlink is stored as a link and never followed; the file is created exclusively, so an existing name (a link included) fails.
  if (u.link !== undefined) return symlink(u.link, full);
  const fh = await open(full, "wx", 0o600);
  try {
    if (u.data !== undefined) await streamValue(src, turnId, u.data, async (c) => void (await fh.write(c)));
  } finally {
    await fh.close();
  }
  await chmod(full, u.mode & 0o777);
}

function checkStored(found: Located[]): void {
  const hex = (v: unknown, what: string) => {
    if (typeof v !== "string" || !SHA.test(v)) throw new ReplayError(`${what}: not a commit id`);
  };
  for (const l of found) {
    const c = l.checkpoint;
    if (c) {
      if (typeof c.top_remote !== "string") throw new ReplayError("the checkpoint has no remote address");
      for (const r of c.repos) {
        safeRel(r.path, "checkpoint repo", { repo: true });
        hex(r.head, `head of ${r.path}`);
        if (r.anchor !== undefined && !EMPTY_TREES.has(r.anchor)) hex(r.anchor, `anchor of ${r.path}`);
      }
      for (const [p, sha] of Object.entries(c.submodules)) (safeRel(p, "submodule"), hex(sha, `commit of ${p}`));
      if (c.initialized !== undefined && (!Array.isArray(c.initialized) || c.initialized.some((p) => !(p in c.submodules)))) throw new ReplayError("the checkpoint lists initialised submodules that it does not hold");
    }
    for (const r of l.changes?.repos ?? []) {
      safeRel(r.path, "changes repo", { repo: true });
      for (const u of r.untracked) {
        safeRel(u.path, `untracked file of ${r.path}`);
        if (!Number.isInteger(u.mode)) throw new ReplayError(`untracked file ${u.path}: bad mode`);
        if (u.link !== undefined && (typeof u.link !== "string" || u.link.includes("\0"))) throw new ReplayError(`untracked link ${u.path}: bad target`);
      }
    }
  }
}

export interface ReplayOptions {
  source: ReplaySource;
  turnId: string;
  into: string;
  log?: (m: string) => void;
  signal?: AbortSignal;
  /** A folder with clones of the same repos (the top repo at its root, each submodule at its path); their objects are reused. */
  referenceRoot?: string;
  /** The replay stops, and the folder is emptied, when the drive of `into` has less free space than this many GB. 0 = no check. */
  minFreeGb?: number;
  /** Free bytes of the drive that holds a path; a test can replace it. */
  freeSpace?: FreeSpace;
  /** One git call may run this long (ms); a longer one is stopped and the replay fails, naming the repo. 0 = no limit. */
  stepTimeoutMs?: number;
}

/** The folder, or the nearest parent of it that exists: the drive that will hold the replay. */
async function existingAncestor(path: string): Promise<string> {
  let p = path;
  while (!(await stat(p).then(() => true, () => false))) p = dirname(p);
  return p;
}

const POLL_MS = 2000;

/** `signal` stops the replay (git calls, blob reads, requests); the folder is emptied like after any failure. */
export async function replayTurn(o: ReplayOptions): Promise<ReplayResult> {
  const limit = (o.minFreeGb ?? 0) * GIB;
  const free = o.freeSpace ?? realFreeSpace;
  const inner = new AbortController();
  const stop = () => inner.abort();
  if (o.signal?.aborted) inner.abort();
  else o.signal?.addEventListener("abort", stop, { once: true });
  let low: string | undefined;
  const lowMessage = (bytes: number) => `stopped: ${human(bytes)} free on the drive of --into, below --min-free-gb ${o.minFreeGb}`;
  let timer: NodeJS.Timeout | undefined;
  let busy = false;
  if (limit > 0) {
    timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void existingAncestor(o.into)
        .then(free)
        .then((b) => {
          if (b < limit && !low) {
            low = lowMessage(b);
            inner.abort();
          }
        })
        .catch(() => undefined)
        .finally(() => (busy = false));
    }, POLL_MS);
  }
  try {
    return await withSignal(inner.signal, () => replay({ ...o, limit, free }), o.stepTimeoutMs ?? 0);
  } catch (e) {
    if (low) throw new ReplayError(low);
    throw e;
  } finally {
    if (timer) clearInterval(timer);
    o.signal?.removeEventListener("abort", stop);
  }
}

async function replay(o: ReplayOptions & { limit: number; free: FreeSpace }): Promise<ReplayResult> {
  const { source: src } = o;
  const log = o.log ?? (() => undefined);
  const target = await src.turn(o.turnId);
  if (!target) throw new ReplayError(`turn ${o.turnId} is not in the history this key may read`);

  // Nothing is created before the folder is known to be empty.
  const existing = await readdir(o.into).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw new ReplayError(`--into: ${e.message}`);
  });
  if (existing && existing.length > 0) throw new ReplayError(`--into ${o.into} is not empty`);
  let root: string | undefined;

  try {
    const found = await collect(src, target);
    const last = found.find((l) => l.checkpoint)?.checkpoint;
    if (!last) throw new ReplayError(`turn ${o.turnId}: no checkpoint is stored for its pane, so there is no commit to start from`);
    checkStored(found);

    // Everything the clone steps need is read and checked now, before anything is cloned or written.
    const tracked = last.repos.map((r) => r.path);
    const chains = new Map<string, Item[]>();
    for (const path of tracked) {
      const items: Item[] = [];
      for (const { turnId, r } of chainOf(found, path)) {
        const patch = await readValue(src, turnId, r.patch);
        await patchPaths(patch, `patch of ${path}`);
        items.push({ turnId, r, patch });
      }
      chains.set(path, items);
    }
    const changes = found.find((l) => l.changes);
    if (!changes) throw new ReplayError(`turn ${o.turnId}: no uncommitted-changes record is stored for its pane`);
    const diffs = new Map<string, Buffer>();
    for (const r of changes.changes!.repos) {
      const diff = await readValue(src, changes.turnId, r.diff);
      await patchPaths(diff, `changes of ${r.path}`);
      diffs.set(r.path, diff);
    }

    const wantedSubs = last.initialized ?? Object.keys(last.submodules);
    const repoCount = new Set([...tracked, ...wantedSubs, "."]).size;
    const enough = async (where: string) => {
      const bytes = await o.free(where);
      if (o.limit > 0 && bytes < o.limit) throw new ReplayError(`stopped: ${human(bytes)} free on the drive of --into, below the minimum of ${human(o.limit)} (--min-free-gb)`);
      return bytes;
    };
    const before = await enough(await existingAncestor(o.into));
    log(`${repoCount} repo${repoCount === 1 ? "" : "s"} to open, each fetched without history; ${human(before)} free on the drive of --into${o.limit > 0 ? `, stop below ${human(o.limit)}` : ""}`);

    // The folder is made only now: a refusal above leaves nothing behind.
    if (!existing) await mkdir(o.into, { recursive: true });
    root = await realpath(o.into);
    const known = new Set<string>([root]);
    const topRemote = withScpUser(last.top_remote);
    let done = 0;
    const progress = async (path: string, dir: string, started: number) => {
      done++;
      const left = await enough(root!);
      log(`[${done}/${repoCount}] ${path}: ${((Date.now() - started) / 1000).toFixed(1)} s, ${human(await folderSize(dir))}, ${human(left)} free`);
    };
    const ref = (path: string) => (o.referenceRoot ? (path === "." ? o.referenceRoot : join(o.referenceRoot, path)) : undefined);
    const started0 = Date.now();
    log(`opening . from ${topRemote || "(no remote)"}`);
    const topRepo = await openRepo(root, topRemote, ref("."));
    const dirs = new Map<string, string>([[".", root]]);
    const repos = new Map<string, Repo>([[".", topRepo]]);
    await rebuild(topRepo, ".", chains.get(".") ?? []);
    await progress(".", root, started0);

    // Every other repo (tracked or not) is cloned on its own: a parent may point to a commit that a squash removed.
    // A submodule that was not initialised on the pane's machine stays an empty folder, as there. An older plugin did not say which were.
    const warnings: string[] = [];
    const wanted = wantedSubs;
    if (last.initialized === undefined && Object.keys(last.submodules).length > 0) warnings.push("the checkpoint does not say which submodules were initialised, so all are cloned; the hash differs if the original machine had one that was not initialised");
    const all = [...new Set([...tracked, ...wanted])].filter((p) => p !== ".").sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    const remotes = new Map<string, string>([[".", topRemote]]);
    for (const path of all) {
      const parent = [...dirs.keys()].filter((p) => p === "." || path.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0]!;
      const url = await submoduleUrl(dirs.get(parent)!, parent === "." ? path : path.slice(parent.length + 1), remotes.get(parent)!);
      const dir = await ensureDirs(root, path.split("/"), known);
      if ((await readdir(dir)).length > 0) throw new ReplayError(`${path} is not empty before its clone`);
      log(`opening ${path} from ${url}`);
      const started = Date.now();
      const repo = await openRepo(dir, url, ref(path));
      dirs.set(path, dir);
      repos.set(path, repo);
      remotes.set(path, url);
      if (chains.has(path)) await rebuild(repo, path, chains.get(path)!);
      else await checkout(repo, last.submodules[path]!, path);
      await progress(path, dir, started);
    }

    for (const r of changes.changes!.repos) {
      const dir = dirs.get(r.path);
      if (!dir) throw new ReplayError(`the changes name ${r.path}, which the replay did not rebuild`);
      await apply(dir, diffs.get(r.path)!);
      for (const u of r.untracked) await writeUntracked(root, r.path, u, changes.turnId, src, known);
    }

    // The hash belongs to the newest state, and so does the version it was made with. One this tool does not know cannot be compared.
    const version = found[0]!.changes?.tree_hash_version ?? 1;
    const comparable = version === 1 || version === 2;
    if (!comparable) warnings.push(`the recorded hash has version ${version}, which this tool cannot compute, so the rebuilt files are not checked`);
    if (!comparable) return { into: root, treeHash: undefined, expected: undefined, match: null, warnings };
    const hash = await (version === 1 ? treeHash : treeHashV2)(root, Object.keys(last.submodules));
    const expected = found[0]!.treeHash;
    return { into: root, treeHash: hash, expected, match: expected === undefined ? null : expected === hash, warnings };
  } catch (e) {
    if (root) await emptyDir(root);
    throw e;
  }
}
