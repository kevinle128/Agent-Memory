import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "knowledge-stop-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** The real server as its own process, so a signal reaches its handlers. */
async function startServer(dataDir: string, env: Record<string, string> = {}) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--eval", 'import("./src/server.ts").then(({ runServer }) => runServer())'],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        PORT: "0",
        KNOWLEDGE_DATA_DIR: dataDir,
        KNOWLEDGE_DB_PATH: join(dataDir, "knowledge.db"),
        KNOWLEDGE_SSH_KEY_DIR: join(dataDir, "ssh-keys"),
        LOG_LEVEL: "info",
        ...env,
      },
      // Its own process group, so the cleanup also ends the stub git of a build.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const port = await new Promise<number>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk;
      const found = /listening on http:\/\/localhost:(\d+)/.exec(output);
      if (found) resolve(Number(found[1]));
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    void exited.then(() => reject(new Error(`server exited: ${output}`)));
  });
  cleanups.push(() => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // The group has ended.
    }
  });
  return { child, port, exited, output: () => output };
}

function keepAlive() {
  const agent = new http.Agent({ keepAlive: true });
  cleanups.push(() => agent.destroy());
  return agent;
}

interface Answer {
  status: number;
  connection?: string;
  body: string;
}

/** A POST whose body is sent in two parts, so the test controls how long it stays in flight. */
function openPost(port: number, path: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const req = http.request({
    host: "127.0.0.1",
    port,
    method: "POST",
    path,
    agent: keepAlive(),
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "x-tdai-service-id": "default",
    },
  });
  const answer = new Promise<Answer>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, connection: res.headers.connection, body: text }));
    });
  });
  const sent = new Promise<void>((resolve) => req.write(body.slice(0, 5), () => resolve()));
  return { answer, sent, finish: () => req.end(body.slice(5)) };
}

const post = (port: number, path: string, payload: unknown) => {
  const request = openPost(port, path, payload);
  request.finish();
  return request.answer.then((res) => ({ ...res, data: JSON.parse(res.body).data }));
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Knowledge stop on SIGTERM", () => {
  test("gives a request in flight its full answer, then closes that connection and exits", async () => {
    const server = await startServer(temporaryDirectory());
    const request = openPost(server.port, "/v3/code-graph/list", { team_id: "team" });
    await request.sent;
    await pause(200);
    const signalled = Date.now();
    server.child.kill("SIGTERM");
    await pause(200);
    server.child.kill("SIGTERM");
    await pause(1000);
    request.finish();

    const res = await request.answer;
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).data).toEqual({ items: [], total: 0 });
    // A kept-alive client must move to a new connection, which the Service gives to the new pod.
    expect(res.connection).toBe("close");
    expect(await server.exited).toBe(0);
    expect(Date.now() - signalled).toBeLessThan(5000);
    expect(server.output().match(/shutting down/g)).toHaveLength(1);
  }, 30_000);

  test("does not let a request that never ends hold the process longer than 10 s", async () => {
    const server = await startServer(temporaryDirectory());
    const request = openPost(server.port, "/v3/code-graph/list", { team_id: "team" });
    const answer = request.answer.catch((err: Error) => err);
    await request.sent;
    await pause(200);
    const signalled = Date.now();
    server.child.kill("SIGTERM");

    expect(await server.exited).toBe(0);
    const took = Date.now() - signalled;
    expect(took).toBeGreaterThanOrEqual(9000);
    expect(took).toBeLessThan(13_000);
    expect(await answer).toBeInstanceOf(Error);
  }, 30_000);

  test("marks the builds of its own queue as failed, and no row of the other process", async () => {
    const dataDir = temporaryDirectory();
    // A clone and a model call that never end.
    const bin = temporaryDirectory();
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 60\n");
    chmodSync(join(bin, "git"), 0o755);
    const model = http.createServer((req) => req.resume());
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      model.closeAllConnections();
      model.close();
    });
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      LLM_MODE: "custom",
      LLM_API_KEY: "made-up",
      LLM_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
    };

    const old = await startServer(dataDir, env);
    // The new pod starts, and marks what it finds, before the old one starts its last builds.
    const next = await startServer(dataDir, env);
    const codeGraph = async (port: number, repo: string) =>
      (await post(port, "/v3/code-graph/create", { team_id: "team", repo_url: `https://example.com/${repo}.git` })).data
        .code_graph_id as string;
    const oldCodeGraph = await codeGraph(old.port, "old");
    const newCodeGraph = await codeGraph(next.port, "new");
    const wiki = (await post(old.port, "/v3/wiki/create", { team_id: "team", name: "notes" })).data.wiki_id as string;
    await post(old.port, "/v3/wiki/raw/write", {
      team_id: "team",
      wiki_id: wiki,
      files: [{ filename: "a.md", content: "# A\n\nSome text." }],
    });
    expect((await post(old.port, "/v3/wiki/ingest", { wiki_id: wiki })).status).toBe(202);

    const rowOf = async (kind: "code-graph" | "wiki", id: string) => {
      const items = (await post(next.port, `/v3/${kind}/list`, { team_id: "team" })).data.items as Array<
        Record<string, unknown>
      >;
      return items.find((item) => item[kind === "wiki" ? "wiki_id" : "code_graph_id"] === id)!;
    };
    await pause(500);
    expect((await rowOf("code-graph", oldCodeGraph)).status).toBe("processing");
    expect((await rowOf("wiki", wiki)).status).toBe("processing");

    old.child.kill("SIGTERM");
    expect(await old.exited).toBe(0);

    for (const row of [await rowOf("code-graph", oldCodeGraph), await rowOf("wiki", wiki)]) {
      expect(row).toMatchObject({ status: "failed", sync_error: "interrupted by restart" });
    }
    expect((await rowOf("code-graph", newCodeGraph)).status).toBe("processing");
  }, 40_000);
});
