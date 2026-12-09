// Tests for the hook's recall through the Paseo Agent-Memory plugin (a loopback endpoint).
// The real hook.sh runs against a temporary HOME, a fake proxy and a fake plugin endpoint.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK_SH = fileURLToPath(new URL("../../assets/client-hooks/hook.sh", import.meta.url));
const TOKEN = "plugin-test-token";
const CLAUDE_LINE = '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"<tdai_recalled_l1_memories>a</tdai_recalled_l1_memories>"}}';
const AGY_LINE = '{"injectSteps":[{"ephemeralMessage":"a"}]}';

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function listen(handler: (seen: Seen, res: http.ServerResponse) => void) {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const seen = { url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      requests.push(seen);
      handler(seen, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function run(env: NodeJS.ProcessEnv, args: string[], input: object): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [HOOK_SH, ...args], { env });
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

const tmp: string[] = [];
const mkTmp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmp.push(dir);
  return dir;
};
afterEach(() => {
  while (tmp.length) fs.rmSync(tmp.pop() as string, { recursive: true, force: true });
});

let home: string;
let dataDir: string;
let proxy: Awaited<ReturnType<typeof listen>>;
beforeEach(async () => {
  home = mkTmp("am-home-");
  dataDir = mkTmp("am-plugin-");
  proxy = await listen((_seen, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
afterEach(async () => {
  await proxy.close();
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PASEO_AGENT_MEMORY_DATA_DIR: dataDir,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxy.port}/claude-code/default`,
    ANTHROPIC_AUTH_TOKEN: "sk-mem-test-token",
    ...extra,
  };
  delete base.AGENT_MEMORY_RECALL;
  if (extra.AGENT_MEMORY_RECALL) base.AGENT_MEMORY_RECALL = extra.AGENT_MEMORY_RECALL;
  return base;
}

async function pluginEndpoint(answer: { status: number; body?: string }) {
  const plugin = await listen((_seen, res) => {
    res.writeHead(answer.status);
    res.end(answer.body ?? "");
  });
  fs.writeFileSync(path.join(dataDir, "sub-endpoint"), `port=${plugin.port}\ntoken=${TOKEN}\n`);
  return plugin;
}

const prompt = { session_id: "sess-1", cwd: os.tmpdir(), hook_event_name: "UserPromptSubmit", prompt: "what next" };
const recallUrls = () => proxy.requests.map((r) => r.url).filter((u) => u.endsWith("/v3/hook/recall"));

describe("hook.sh with the plugin endpoint", () => {
  it("prints the plugin's answer for Claude Code and sends the plugin the prompt and the token", async () => {
    const plugin = await pluginEndpoint({ status: 200, body: CLAUDE_LINE });
    try {
      const r = await run(env(), [], prompt);
      expect(r).toEqual({ code: 0, stdout: `${CLAUDE_LINE}\n` });
      expect(plugin.requests).toHaveLength(1);
      expect(plugin.requests[0].url).toBe("/recall/hook");
      expect(plugin.requests[0].headers["x-pam-token"]).toBe(TOKEN);
      expect(JSON.parse(plugin.requests[0].body)).toMatchObject({
        client: "claude-code",
        session_id: "sess-1",
        prompt: "what next",
      });
      expect(recallUrls()).toEqual([]);
      expect(proxy.requests.map((r) => r.url)).toEqual(["/claude-code/default/v3/hook/report"]);
    } finally {
      await plugin.close();
    }
  });

  it("gives Codex recall, also when Codex has no proxy route", async () => {
    const plugin = await pluginEndpoint({ status: 200, body: CLAUDE_LINE });
    try {
      const codexHome = mkTmp("am-codex-");
      const e = env({ CODEX_HOME: codexHome });
      delete e.ANTHROPIC_BASE_URL;
      delete e.ANTHROPIC_AUTH_TOKEN;
      const r = await run(e, ["codex"], prompt);
      expect(r).toEqual({ code: 0, stdout: `${CLAUDE_LINE}\n` });
      expect(JSON.parse(plugin.requests[0].body)).toMatchObject({ client: "codex", session_id: "sess-1" });
      expect(proxy.requests).toEqual([]);
    } finally {
      await plugin.close();
    }
  });

  it("gives AntiGravity its injectSteps on the first invocation", async () => {
    const plugin = await pluginEndpoint({ status: 200, body: AGY_LINE });
    try {
      const e = env({ AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${proxy.port}/antigravity/default/key123` });
      const r = await run(e, ["antigravity"], {
        conversationId: "conv-1",
        workspacePaths: [os.tmpdir()],
        hookEventName: "PreInvocation",
        invocationNum: 0,
        lastUserInput: "what next",
      });
      expect(r).toEqual({ code: 0, stdout: `${AGY_LINE}\n` });
      expect(JSON.parse(plugin.requests[0].body)).toMatchObject({ client: "antigravity", session_id: "conv-1" });
    } finally {
      await plugin.close();
    }
  });

  it("prints nothing for a 204, a wrong shape, or a plugin that is down, and never falls back to the proxy while the plugin answers", async () => {
    for (const answer of [{ status: 204 }, { status: 200, body: "{}" }, { status: 200, body: AGY_LINE }]) {
      const plugin = await pluginEndpoint(answer);
      try {
        expect(await run(env(), [], prompt)).toEqual({ code: 0, stdout: "" });
      } finally {
        await plugin.close();
      }
    }
    expect(recallUrls()).toEqual([]);
  });

  it("does not ask the plugin when recall is turned off", async () => {
    const plugin = await pluginEndpoint({ status: 200, body: CLAUDE_LINE });
    try {
      expect(await run(env({ AGENT_MEMORY_RECALL: "0" }), [], prompt)).toEqual({ code: 0, stdout: "" });
      expect(plugin.requests).toEqual([]);
    } finally {
      await plugin.close();
    }
  });

  it.each(["/review", "  /sub claude"])("asks nobody for recall on the slash prompt %j", async (slash) => {
    const plugin = await pluginEndpoint({ status: 200, body: CLAUDE_LINE });
    try {
      expect(await run(env(), [], { ...prompt, prompt: slash })).toEqual({ code: 0, stdout: "" });
      expect(plugin.requests).toEqual([]);
      expect(recallUrls()).toEqual([]);
    } finally {
      await plugin.close();
    }
  });

  it("treats a plugin port that refuses the connection as absent and uses the proxy path", async () => {
    const plugin = await pluginEndpoint({ status: 200, body: CLAUDE_LINE });
    await plugin.close();
    expect(await run(env(), [], prompt)).toEqual({ code: 0, stdout: "" });
    expect(recallUrls()).toEqual(["/claude-code/default/v3/hook/recall"]);
  });

  it("uses the proxy recall when the plugin has no endpoint file", async () => {
    expect(await run(env(), [], prompt)).toEqual({ code: 0, stdout: "" });
    expect(recallUrls()).toEqual(["/claude-code/default/v3/hook/recall"]);
  });
});
