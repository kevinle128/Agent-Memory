import { spawn } from "node:child_process";

/** A refusal or failure the command reports to the person who runs it. */
export class ReplayError extends Error {}

/**
 * Settings for every git call: no hooks, no line-ending changes, no prompts, and only the transports a remote needs (a stored
 * remote or submodule address must not start `ext::` or `fd::` helpers).
 */
const BASE = ["-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "advice.detachedHead=false"];
const env = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL ?? "file:git:http:https:ssh" });

export interface GitRun {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** Runs git in `cwd`. A non-zero exit throws unless `ok` is set. `extra` goes before the command as `-c` settings. */
export function git(cwd: string, args: string[], o: { input?: Buffer; ok?: boolean; extra?: string[] } = {}): Promise<GitRun> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...BASE, ...(o.extra ?? []), ...args], { cwd, env: env(), stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => reject(new ReplayError(`cannot run git: ${e.message}`)));
    // A git that exits before it reads its input closes the pipe; the exit code tells what happened.
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      const run = { code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
      if (code !== 0 && !o.ok) reject(new ReplayError(`git ${args[0]} failed: ${run.stderr.trim().slice(0, 400) || `exit ${code}`}`));
      else resolve(run);
    });
    child.stdin.end(o.input);
  });
}

export const gitText = async (cwd: string, args: string[]) => (await git(cwd, args)).stdout.toString("utf8");
