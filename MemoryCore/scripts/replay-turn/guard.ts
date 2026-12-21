import { lstat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { git, ReplayError } from "./git.js";

/**
 * The checks that keep a replay inside its folder. Stored paths come from a captured machine and are data, never trusted: every
 * one is checked before any file is written, and every folder on the way is checked again when the file is written.
 */

/** A stored path that is relative, clean, and cannot name a git folder. `"."` is the top repo and is allowed only when `repo` is set. */
export function safeRel(path: unknown, what: string, o: { repo?: boolean } = {}): string {
  if (typeof path !== "string" || path.length === 0) throw new ReplayError(`${what}: the path is empty or not a text`);
  if (o.repo && path === ".") return path;
  const bad = (why: string) => new ReplayError(`${what}: refused path ${JSON.stringify(path.slice(0, 200))} (${why})`);
  if (path.includes("\0")) throw bad("it holds a NUL");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw bad("it is absolute");
  if (path.includes("\\")) throw bad("it holds a backslash");
  for (const part of path.split("/")) {
    if (part === "" || part === "." || part === "..") throw bad("it holds an empty, . or .. part");
    // A file inside a git folder (hooks, config) would run on this machine at the next git command.
    if (part.toLowerCase() === ".git") throw bad("it enters a .git folder");
  }
  return path;
}

/** The text of a C-quoted name as git writes it in a patch header (`"caf\303\251"`); a name without quotes is returned as it is. */
export function unquote(name: string): string {
  if (!name.startsWith('"')) return name;
  if (!name.endsWith('"') || name.length < 2) throw new ReplayError("a patch header holds a name that is not closed");
  const bytes: number[] = [];
  const text = name.slice(1, -1);
  const simple: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92 };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c));
      continue;
    }
    const next = text[++i];
    if (next !== undefined && next in simple) bytes.push(simple[next]!);
    else if (next !== undefined && /[0-7]/.test(next)) {
      const oct = /^[0-7]{1,3}/.exec(text.slice(i))![0];
      bytes.push(parseInt(oct, 8));
      i += oct.length - 1;
    } else throw new ReplayError("a patch header holds an escape that git does not write");
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Every path a patch touches: the ones `git apply --numstat` lists, and the old names of renames and copies, which it leaves
 * out. All of them are checked with `safeRel`. A patch that git cannot read is refused.
 */
export async function patchPaths(patch: Buffer, what: string): Promise<string[]> {
  if (patch.length === 0) return [];
  const paths: string[] = [];
  const numstat = (await git(tmpdir(), ["apply", "--numstat", "-z"], { input: patch })).stdout.toString("utf8").split("\0");
  for (let i = 0; i < numstat.length; i++) {
    const m = /^(?:-|\d+)\t(?:-|\d+)\t(.*)$/s.exec(numstat[i]!);
    if (!m) continue;
    // A rename may list `\0old\0new` after an empty path.
    if (m[1] === "") paths.push(numstat[++i] ?? "", numstat[++i] ?? "");
    else paths.push(m[1]!);
  }
  for (const line of patch.toString("latin1").split("\n")) {
    const m = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (m) paths.push(unquote(Buffer.from(m[1]!, "latin1").toString("utf8")));
  }
  return paths.map((p) => safeRel(p, what));
}

/**
 * Makes the folders of `parts` under `root` and returns the path of the last one. Every folder that already exists must be a real
 * folder: a symlink, even one that points inside `root`, is refused. `known` remembers folders that were checked.
 */
export async function ensureDirs(root: string, parts: string[], known: Set<string>): Promise<string> {
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    if (known.has(cur)) continue;
    const st = await lstat(cur).catch(() => null);
    if (!st) {
      await mkdir(cur).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
      // Another process may have made a symlink in between: look again.
      if (!(await lstat(cur)).isDirectory()) throw new ReplayError(`${cur}: not a folder`);
    } else if (!st.isDirectory()) throw new ReplayError(`refused: ${cur} is ${st.isSymbolicLink() ? "a symlink" : "not a folder"}, a stored path must not pass through it`);
    known.add(cur);
  }
  return cur;
}

/** `rel` under `root`, with a final check that the result did not leave `root`. */
export function under(root: string, rel: string): string {
  const full = join(root, ...rel.split("/"));
  if (full !== root && !full.startsWith(root + sep)) throw new ReplayError(`refused path ${JSON.stringify(rel)}: it leaves the folder`);
  return full;
}
