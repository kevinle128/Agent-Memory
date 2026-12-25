import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { git, gitText, ReplayError } from "./git.js";

const FILE_BATCH = 32;
const sha256Of = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

async function fileSha(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const c of createReadStream(path)) hash.update(c as Buffer);
  return hash.digest("hex");
}

/**
 * Hash of the workspace under `top`: the top repo and every initialised submodule in `subPaths`. The files are the tracked files that
 * exist and the untracked files that are not ignored; a folder (a nested repo) is no file. Each file is `path\0kind:sha256\n` with
 * kind `f` (file), `x` (exec bit) or `l` (symlink; sha256 of the target text), sorted by the UTF-8 bytes of the path. This is the
 * definition of a manifest without `changes.tree_hash_version`, which older plugins send; stored turns still need it.
 */
export async function treeHash(top: string, subPaths: string[]): Promise<string> {
  const repos: { path: string; dir: string }[] = [{ path: ".", dir: top }];
  for (const path of subPaths) {
    const dir = join(top, path);
    if (await stat(join(dir, ".git")).then(() => true, () => false)) repos.push({ path, dir });
  }
  const entries = new Map<string, string>();
  for (const repo of repos) {
    const names = [...new Set((await gitText(repo.dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean))];
    for (let i = 0; i < names.length; i += FILE_BATCH) {
      await Promise.all(
        names.slice(i, i + FILE_BATCH).map(async (name) => {
          const full = join(repo.dir, name);
          const st = await lstat(full).catch(() => null);
          if (!st) return;
          const rel = repo.path === "." ? name : `${repo.path}/${name}`;
          if (st.isSymbolicLink()) entries.set(rel, `l:${sha256Of(await readlink(full))}`);
          else if (st.isFile()) entries.set(rel, `${st.mode & 0o100 ? "x" : "f"}:${await fileSha(full)}`);
        }),
      );
    }
  }
  const hash = createHash("sha256");
  const sorted = [...entries].map(([rel, what]) => [Buffer.from(rel), what] as const).sort((a, b) => Buffer.compare(a[0], b[0]));
  for (const [rel, what] of sorted) hash.update(Buffer.concat([rel, Buffer.from(`\0${what}\n`)]));
  return hash.digest("hex");
}

/** The listing of one repo: `path\0kind:oid\n` per file in the byte order of the path, with the object id `git add` gives the file. */
async function listingHash(dir: string): Promise<string> {
  const names = async (args: string[]) => (await gitText(dir, args)).split("\0").filter(Boolean);
  const own = new Map<string, { kind: string; oid: string } | null>();
  const files: string[] = [];
  const algorithm = (await gitText(dir, ["rev-parse", "--show-object-format"])).trim();
  for (const name of new Set([...(await names(["diff-files", "--name-only", "-z", "--ignore-submodules=all"])), ...(await names(["ls-files", "--others", "--exclude-standard", "-z"]))])) {
    const full = join(dir, name);
    const st = await lstat(full).catch(() => null);
    if (st?.isSymbolicLink()) {
      const target = Buffer.from(await readlink(full));
      own.set(name, { kind: "l", oid: createHash(algorithm).update(`blob ${target.length}\0`).update(target).digest("hex") });
    } else if (st?.isFile()) {
      own.set(name, { kind: st.mode & 0o100 ? "x" : "f", oid: "" });
      files.push(name);
    } else own.set(name, null);
  }
  if (files.length > 0) {
    // One path per line; git reads a path in quotes with escapes, which is the only way to give it a line break.
    const quoted = files.map((f) => (/["\\\n]/.test(f) ? `"${f.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"` : f));
    const oids = (await git(dir, ["hash-object", "--stdin-paths"], { input: Buffer.from(`${quoted.join("\n")}\n`) })).stdout.toString("utf8").trim().split("\n");
    if (oids.length !== files.length) throw new ReplayError("git hash-object did not answer for every file");
    files.forEach((f, i) => (own.get(f)!.oid = oids[i]!));
  }
  const entries: { path: Buffer; what: string }[] = [];
  for (const [name, w] of own) if (w) entries.push({ path: Buffer.from(name), what: `${w.kind}:${w.oid}` });
  // `<mode> <oid> <stage>\t<path>\0`: a file that is not in `own` is on disk as it is in the index.
  const index = (await git(dir, ["ls-files", "-s", "-z"])).stdout;
  for (let from = 0, end = index.indexOf(0); end !== -1; from = end + 1, end = index.indexOf(0, from)) {
    const tab = index.indexOf(9, from);
    const [mode, oid] = index.toString("latin1", from, tab).split(" ");
    const path = index.subarray(tab + 1, end);
    if (mode !== "160000" && !own.has(path.toString("utf8"))) entries.push({ path, what: `${mode === "120000" ? "l" : mode === "100755" ? "x" : "f"}:${oid}` });
  }
  const hash = createHash("sha256");
  for (const e of entries.sort((a, b) => Buffer.compare(a.path, b.path))) hash.update(e.path).update(`\0${e.what}\n`);
  return hash.digest("hex");
}

/**
 * Hash of the workspace for `changes.tree_hash_version` 2: sha256 over `repo\0<hash of its listing>\n` for the top repo (`.`) and every
 * initialised submodule in `subPaths`, sorted by the UTF-8 bytes of the repo path. The plugin records the same (`treeHash` in its
 * `server/capture-git.ts`); both sides must stay the same.
 */
export async function treeHashV2(top: string, subPaths: string[]): Promise<string> {
  const repos = ["."];
  for (const path of subPaths) if (await stat(join(top, path, ".git")).then(() => true, () => false)) repos.push(path);
  const hash = createHash("sha256");
  for (const path of repos.map((p) => Buffer.from(p)).sort(Buffer.compare)) hash.update(path).update(`\0${await listingHash(join(top, path.toString("utf8")))}\n`);
  return hash.digest("hex");
}
