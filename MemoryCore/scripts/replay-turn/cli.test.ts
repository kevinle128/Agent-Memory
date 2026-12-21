import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bare, git, sandbox, type Sandbox } from "./harness.js";

/** The command as a process: a signal while it waits for Core must stop it and leave the target folder empty. */

let sb: Sandbox;
let server: Server;
let port = 0;
let waiting: (() => void) | null = null;
const data = Buffer.from("q".repeat(5000));
const sha = createHash("sha256").update(data).digest("hex");

beforeAll(async () => {
  sb = sandbox();
  const { remote, seed } = bare(sb.root, "sig");
  const head = git(seed, "rev-parse", "HEAD");
  const turn = {
    turn_id: "t1",
    session_id: "p",
    ended_at: 1,
    git: {
      pane: "p",
      tree_hash: "0".repeat(64),
      checkpoint: { taken_at: 1, top_remote: remote, repos: [{ path: ".", head, patch: "" }], submodules: {} },
      changes: { repos: [{ path: ".", diff: "", untracked: [{ path: "a.txt", mode: 0o644, data: "" }, { path: "big.bin", mode: 0o644, data: { sha256: sha, size: data.length } }] }] },
    },
  };
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.endsWith("/history")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: 0, message: "ok", data: { turns: [turn], next_offset: null } }));
      } else waiting?.(); // the blob request is never answered: the command is stuck here until a signal comes
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  sb.restore();
});

describe.each(["SIGINT", "SIGTERM"] as const)("%s while the command waits for Core", (sig) => {
  it("stops it, removes what it created and exits with 2", async () => {
    const into = join(sb.root, `into-${sig}`);
    const child = spawn(join(process.cwd(), "node_modules/.bin/tsx"), ["scripts/replay-turn/cli.ts", "--turn", "t1", "--into", into], {
      env: { ...process.env, AM_URL: `http://127.0.0.1:${port}`, AM_USER_KEY: "k" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (c) => (err += c));
    await new Promise<void>((resolve) => (waiting = resolve));
    // The clone is done and a file is written by now: there is something to remove.
    expect(existsSync(join(into, ".git"))).toBe(true);
    child.kill(sig);
    const [code] = (await once(child, "exit")) as [number];
    expect(code).toBe(2);
    expect(err).toContain("interrupted");
    expect(readdirSync(into)).toEqual([]);
  }, 60_000);
});
