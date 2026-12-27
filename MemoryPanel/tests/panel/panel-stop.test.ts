import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/** A gateway that answers each Core call after `delayMs`, or never when it is null. */
async function gateway(delayMs: number | null) {
  let onCall: () => void = () => undefined;
  const called = new Promise<void>((resolve) => (onCall = resolve));
  const server = http.createServer((req, res) => {
    req.resume();
    onCall();
    if (delayMs === null) return;
    setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 0, message: 'ok', request_id: 'r', data: { valid: false } }));
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, called };
}

/** The real Panel entry point as its own process, so a signal reaches its handlers. */
async function startPanel(gatewayUrl: string) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-stop-'));
  writeFileSync(
    join(dir, 'instances.json'),
    JSON.stringify({ instances: [{ id: 'default', name: 'Test', gateway_endpoint: gatewayUrl, api_key: 'test-key-not-real' }] }),
  );
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: {
      PATH: process.env.PATH,
      HOST: '127.0.0.1',
      PORT: '0',
      METADATA_INSTANCES_CONFIG: join(dir, 'instances.json'),
      METADATA_REMOTE_TIMEOUT_MS: '60000',
      TDAI_AGENT_TEMPLATE_DIR: join(dir, 'knowledge', 'agent-templates'),
      PANEL_AUTH_IDENTITY_STORE_PATH: join(dir, 'identities.json'),
      UI_DIST_DIR: dir,
      KNOWLEDGE_LLM_BINDING_SYNC: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const port = await new Promise<number>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk;
      const found = /panel listening.*?127\.0\.0\.1:(\d+)/.exec(output);
      if (found) resolve(Number(found[1]));
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    void exited.then(() => reject(new Error(`panel exited: ${output}`)));
  });
  cleanups.push(() => {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  return { child, port, exited, output: () => output };
}

/** A request whose answer needs one call to the gateway. */
function login(port: number, agent: http.Agent) {
  return new Promise<{ status: number; connection?: string; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/api/v1/auth/user-key/login', agent, headers: { 'content-type': 'application/json' } },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, connection: res.headers.connection, body }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ instance_id: 'default', user_key: 'made-up-key-0123456789' }));
  });
}

function keepAlive() {
  const agent = new http.Agent({ keepAlive: true });
  cleanups.push(() => agent.destroy());
  return agent;
}

describe('Panel stop on SIGTERM', () => {
  it('gives a request in flight its full answer, then closes that connection and exits', async () => {
    const upstream = await gateway(1500);
    const panel = await startPanel(upstream.url);
    const answer = login(panel.port, keepAlive());
    await upstream.called;
    const signalled = Date.now();
    panel.child.kill('SIGTERM');
    panel.child.kill('SIGTERM');

    const res = await answer;
    expect(res.status).toBe(403);
    expect(res.body).toContain('USER_KEY_ADMIN_ONLY');
    // A kept-alive client must move to a new connection, which the Service gives to the new pod.
    expect(res.connection).toBe('close');
    expect(await panel.exited).toBe(0);
    expect(Date.now() - signalled).toBeLessThan(5000);
    expect(panel.output().match(/panel shutting down/g)).toHaveLength(1);
  }, 30_000);

  it('does not let a request that never ends hold the process longer than 10 s', async () => {
    const upstream = await gateway(null);
    const panel = await startPanel(upstream.url);
    const answer = login(panel.port, keepAlive()).catch((err: Error) => err);
    await upstream.called;
    const signalled = Date.now();
    panel.child.kill('SIGTERM');

    expect(await panel.exited).toBe(0);
    const took = Date.now() - signalled;
    expect(took).toBeGreaterThanOrEqual(9000);
    expect(took).toBeLessThan(13_000);
    expect(await answer).toBeInstanceOf(Error);
  }, 30_000);
});
