import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandbox, type Sandbox } from "./harness.js";
import { httpApi } from "./http-api.js";
import { replayTurn, resolveUrl, withScpUser } from "./replay.js";
import type { CapturedTurn, ReplaySource } from "./source.js";

let sb: Sandbox;
beforeAll(() => {
  sb = sandbox();
});
afterAll(() => sb.restore());

describe("a remote in SCP form whose user the capture removed", () => {
  it("gets git@, and every other form stays as it is", () => {
    expect(withScpUser("git.oceanlabs.dev:vtc/repo.git")).toBe("git@git.oceanlabs.dev:vtc/repo.git");
    for (const same of ["git@git.oceanlabs.dev:vtc/repo.git", "alice@host:x.git", "https://host/org/repo.git", "ssh://host/org/repo.git", "ssh://git@host/x.git", "/srv/git/repo.git", "./repo.git", "../repo.git", "C:/repo.git", "C:\\repo.git", "file:///tmp/r.git", ""]) expect(withScpUser(same)).toBe(same);
  });

  it("a relative submodule address resolved against such a remote gets it too", () => {
    expect(withScpUser(resolveUrl("git.oceanlabs.dev:vtc/master.git", "../task.git"))).toBe("git@git.oceanlabs.dev:vtc/task.git");
  });

  it("the clone runs ssh as git, and keeps the GIT_SSH_COMMAND of the person who runs it", async () => {
    const log = join(sb.root, "ssh-args.txt");
    const fake = join(sb.root, "fake-ssh.sh");
    writeFileSync(fake, `#!/bin/sh\necho "$@" > "${log}"\nexit 1\n`);
    chmodSync(fake, 0o755);
    const saved = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = fake;
    try {
      const turn: CapturedTurn = {
        turn_id: "t1",
        session_id: "p",
        ended_at: 1,
        git: { pane: "p", tree_hash: "0".repeat(64), checkpoint: { taken_at: 1, top_remote: "git.example.test:vtc/repo.git", repos: [{ path: ".", head: "a".repeat(40), patch: "" }], submodules: {} }, changes: { repos: [] } },
      };
      const src: ReplaySource = { turn: async () => turn, turnsBefore: async function* () {}, blobSlice: async () => Promise.reject(new Error("unused")) };
      const into = join(sb.root, "into");
      mkdirSync(into);
      await expect(replayTurn({ source: src, turnId: "t1", into })).rejects.toThrow(/git fetch failed/);
      expect(readFileSync(log, "utf8")).toContain("git@git.example.test");
    } finally {
      saved === undefined ? delete process.env.GIT_SSH_COMMAND : (process.env.GIT_SSH_COMMAND = saved);
    }
  });
});

describe("reading the history over the network", () => {
  let server: Server;
  let port = 0;
  let drop = 0; // connections to cut before answering
  let status = 0; // status to answer instead of 200, while > 0 attempts are left
  let hits = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        hits++;
        if (drop > 0) return (drop--, req.socket.destroy());
        if (status > 0) {
          const s = status;
          status = 0;
          res.statusCode = s;
          return res.end("{}");
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: 0, message: "ok", data: { turns: [], next_offset: null } }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  const api = (o: { retries?: number; url?: string } = {}) => httpApi({ url: o.url ?? `http://127.0.0.1:${port}`, userKey: "k", serviceId: "default", delayMs: 5, ...o });

  it("a dropped connection and a gateway error are retried, and the answer is returned", async () => {
    drop = 2;
    hits = 0;
    expect((await api().history({ limit: 1, offset: 0 })).turns).toEqual([]);
    expect(hits).toBe(3);
    status = 503;
    hits = 0;
    await api().blob({ turn_id: "t", sha256: "x", offset: 0, length: 1 });
    expect(hits).toBe(2);
  });

  it("the retries are limited, and the error says why the request failed", async () => {
    drop = 100;
    hits = 0;
    const e = await api({ retries: 2 }).history({ limit: 1, offset: 0 }).then(() => null, (x: Error) => x);
    expect(hits).toBe(3);
    expect(e?.message).toMatch(/history: network error after 3 tries: fetch failed: .+/);
    expect(e?.message).not.toMatch(/^history: network error after 3 tries: fetch failed$/);
    drop = 0;
    // A port that was just freed: nothing listens there.
    const spare = createServer();
    spare.listen(0, "127.0.0.1");
    await once(spare, "listening");
    const free = (spare.address() as { port: number }).port;
    spare.close();
    await once(spare, "close");
    const refused = await api({ retries: 0, url: `http://127.0.0.1:${free}` }).history({ limit: 1, offset: 0 }).then(() => null, (x: Error) => x);
    expect(refused?.message).toMatch(/ECONNREFUSED/);
  });

  it("an answer that is an error of the request is not retried", async () => {
    status = 401;
    hits = 0;
    await expect(api().history({ limit: 1, offset: 0 })).rejects.toThrow(/HTTP 401/);
    expect(hits).toBe(1);
  });
});
