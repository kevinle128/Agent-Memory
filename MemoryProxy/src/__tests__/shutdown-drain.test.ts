import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_DRAIN_MS, drainServer, resolveDrainMs } from "../shutdown-drain.js";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** A server whose /stream answers with `chunks` chunks, one every `gapMs`; `hang` never ends it. */
async function start(opts: { chunks: number; gapMs: number; hang?: boolean }): Promise<{ server: Server; port: number }> {
  const server = http.createServer((req, res) => {
    if (req.url === "/ping") return void res.end("pong");
    res.writeHead(200, { "content-type": "text/event-stream" });
    let sent = 0;
    const timer = setInterval(() => {
      if (sent === opts.chunks) {
        if (opts.hang) return;
        clearInterval(timer);
        return void res.end("data: done\n\n");
      }
      res.write(`data: ${sent++}\n\n`);
    }, opts.gapMs);
    res.on("close", () => clearInterval(timer));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as AddressInfo).port };
}

describe("resolveDrainMs", () => {
  it("follows the request timeout of the config", () => {
    expect(resolveDrainMs(undefined, 600_000)).toBe(600_000);
    expect(resolveDrainMs("", 45_000)).toBe(45_000);
  });
  it("uses the default when the config has no timeout", () => {
    expect(resolveDrainMs(undefined, 0)).toBe(DEFAULT_DRAIN_MS);
    expect(resolveDrainMs(undefined, undefined)).toBe(DEFAULT_DRAIN_MS);
  });
  it("lets a valid override win and ignores an invalid one", () => {
    expect(resolveDrainMs("30000", 600_000)).toBe(30_000);
    expect(resolveDrainMs("0", 600_000)).toBe(0);
    for (const raw of ["abc", "-5", "1.5", "  "]) expect(resolveDrainMs(raw, 600_000)).toBe(600_000);
  });
});

describe("drainServer", () => {
  it("refuses new connections, lets a stream finish, then resolves without force", async () => {
    const { server, port } = await start({ chunks: 4, gapMs: 100 });
    const streamed = fetch(`http://127.0.0.1:${port}/stream`).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 150)); // the stream is open

    let drained = false;
    const drain = drainServer(server, 5_000).then((r) => ((drained = true), r));

    await expect(fetch(`http://127.0.0.1:${port}/ping`)).rejects.toThrow();
    expect(drained).toBe(false); // the open stream holds the drain

    const body = await streamed;
    expect(body.endsWith("data: done\n\n")).toBe(true);
    expect(body).toContain("data: 3");
    await expect(drain).resolves.toEqual({ forced: false });
  });

  it("closes an idle keep-alive socket so the drain can finish", async () => {
    const { server, port } = await start({ chunks: 0, gapMs: 10 });
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/ping", agent }, (res) => {
        res.resume();
        res.on("end", resolve);
      }).on("error", reject);
    });
    const started = Date.now();
    await expect(drainServer(server, 5_000)).resolves.toEqual({ forced: false });
    expect(Date.now() - started).toBeLessThan(2_000);
    agent.destroy();
  });

  it("gives up at the deadline while a stream is still open", async () => {
    const { server, port } = await start({ chunks: 1, gapMs: 50, hang: true });
    const res = await fetch(`http://127.0.0.1:${port}/stream`);
    const started = Date.now();
    await expect(drainServer(server, 300)).resolves.toEqual({ forced: true });
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(290);
    expect(waited).toBeLessThan(2_000);
    await res.body?.cancel();
  });
});
