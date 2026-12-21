import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { gitText } from "./git.js";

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
 * definition the plugin records at the end of a turn; both sides must stay the same.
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
