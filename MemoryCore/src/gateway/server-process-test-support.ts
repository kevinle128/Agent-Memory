/** A real Core in a process of its own, started through `main()`, for the hand-over tests. It does not import the test runner. */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL("../..", import.meta.url));
/** A SIGUSR2 then blocks the event loop of the child. */
export const BLOCK_PRELOAD = new URL("./server-block-test-preload.ts", import.meta.url).href;

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

export interface CoreProcess {
  port: number;
  pid: number;
  /** Everything the process wrote, with the time each piece was read. */
  log: { at: number; text: string }[];
  output(): string;
  kill(signal: NodeJS.Signals): void;
  ended: Promise<number | null>;
  /** The state of `/ready` once it has the status `status`. */
  ready(status?: number): Promise<string>;
}

/** `dir` is the data folder; the settings are those of `env` and of the folder, nothing of this machine. */
export function spawnCore(dir: string, port: number, env: Record<string, string | undefined>, preload: string[] = []): CoreProcess {
  const child = spawn(process.execPath, ["--import", "tsx", ...preload.flatMap((p) => ["--import", p]), "src/gateway/server.ts"], {
    cwd: packageDir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      TDAI_GATEWAY_CONFIG: path.join(dir, "gateway.json"),
      TDAI_DATA_DIR: dir,
      TDAI_GATEWAY_HOST: "127.0.0.1",
      TDAI_GATEWAY_PORT: String(port),
      TDAI_METADATA_SQLITE_BASE_DIR: path.join(dir, "metadata"),
      TDAI_METADATA_BACKEND: "sqlite",
      TDAI_LLM_BASE_URL: "http://localhost:1",
      TDAI_LLM_API_KEY: "test-key",
      TDAI_LLM_MODEL: "test-model",
      LANGFUSE_ENABLED: "false",
      // Nothing listens there: Core must not reach a service of this machine.
      PANEL_BASE_URL: "http://127.0.0.1:1",
      ...env,
    },
  });
  const log: CoreProcess["log"] = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => log.push({ at: Date.now(), text: String(d) }));
  const ended = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  const output = () => log.map((l) => l.text).join("");
  return {
    port,
    pid: child.pid!,
    log,
    output,
    kill: (signal) => void child.kill(signal),
    ended,
    async ready(status = 200) {
      for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
        if (child.exitCode !== null) throw new Error(`Core ended with ${child.exitCode}:\n${output().slice(-4000)}`);
        const res = await fetch(`http://127.0.0.1:${port}/ready`).catch(() => null);
        const body = res && ((await res.json()) as { state: string });
        if (res?.status === status) return body!.state;
      }
      throw new Error(`Core did not answer /ready with ${status}:\n${output().slice(-4000)}`);
    },
  };
}

/** Each entry under `dir` with its size and time of change. */
export function folderState(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
    const s = statSync(path.join(dir, name));
    return s.isDirectory() ? `${name}/` : `${name} ${s.size} ${s.mtimeMs}`;
  });
}

/** The files of `dir` that the process `pid` has open. */
export function openFilesOf(pid: number, dir: string): string[] {
  const root = `${realpathSync(dir)}/`;
  let paths: string[];
  if (existsSync(`/proc/${pid}/fd`)) {
    paths = readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
      try {
        return [readlinkSync(`/proc/${pid}/fd/${fd}`)];
      } catch {
        return [];
      }
    });
  } else {
    paths = execFileSync("lsof", ["-p", String(pid), "-Fn"], { encoding: "utf-8" }).split("\n").map((l) => l.slice(1));
  }
  return [...new Set(paths.filter((p) => p.startsWith(root)).map((p) => p.slice(root.length)))].sort();
}
