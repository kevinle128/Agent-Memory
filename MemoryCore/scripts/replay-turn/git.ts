import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";

/** A refusal or failure the command reports to the person who runs it. */
export class ReplayError extends Error {}

/**
 * Settings for every git call: no hooks, no line-ending changes, no prompts, and only the transports a remote needs (a stored
 * remote or submodule address must not start `ext::` or `fd::` helpers).
 */
const BASE = ["-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "advice.detachedHead=false"];
const env = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh" });

/** The abort signal of the replay that is running: every git call, blob read and request in it stops when it fires. */
const running = new AsyncLocalStorage<{ signal?: AbortSignal; stepMs: number }>();
/** `stepMs` is how long one git call may run (0 = no limit). */
export const withSignal = <T>(signal: AbortSignal | undefined, fn: () => Promise<T>, stepMs = 0): Promise<T> => running.run({ signal, stepMs }, fn);
export const currentSignal = () => running.getStore()?.signal;
export function checkAbort(): void {
  if (currentSignal()?.aborted) throw new ReplayError("interrupted");
}

export interface GitRun {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** Runs git in `cwd`. A non-zero exit throws unless `ok` is set. `extra` goes before the command as `-c` settings. */
export function git(cwd: string, args: string[], o: { input?: Buffer; ok?: boolean; extra?: string[]; vars?: Record<string, string> } = {}): Promise<GitRun> {
  return new Promise((resolve, reject) => {
    const signal = currentSignal();
    if (signal?.aborted) return reject(new ReplayError("interrupted"));
    const stepMs = running.getStore()?.stepMs ?? 0;
    let timedOut = false;
    // git runs in its own process group, so a stop also kills the helpers it starts (ssh, remote helpers, index-pack, a local
    // upload-pack); `close` fires only after every process that holds its pipes has exited.
    const child = spawn("git", [...BASE, ...(o.extra ?? []), ...args], { cwd, env: { ...env(), ...o.vars }, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const killGroup = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL"); // the group is gone already, or the platform has none
      }
    };
    const onAbort = () => killGroup();
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => (clearTimeout(timer), signal?.removeEventListener("abort", onAbort));
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = stepMs > 0 ? setTimeout(() => ((timedOut = true), killGroup()), stepMs) : undefined;
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => (done(), reject(new ReplayError(`cannot run git: ${e.message}`))));
    // A git that exits before it reads its input closes the pipe; the exit code tells what happened.
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      done();
      if (signal?.aborted) return reject(new ReplayError("interrupted"));
      if (timedOut) return reject(new ReplayError(`git ${args[0]} in ${cwd} ran longer than ${Math.round(stepMs / 60000 * 10) / 10} min and was stopped`));
      const run = { code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
      if (code !== 0 && !o.ok) reject(new ReplayError(`git ${args[0]} failed: ${run.stderr.trim().slice(0, 400) || `exit ${code}`}`));
      else resolve(run);
    });
    child.stdin.end(o.input);
  });
}

export const gitText = async (cwd: string, args: string[]) => (await git(cwd, args)).stdout.toString("utf8");
