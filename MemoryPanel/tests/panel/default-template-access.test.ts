import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpHarness, mcpHeaders, type McpHarness } from '../mcp/support/meta-fixture.js';

let h: McpHarness;
let dir: string;

async function send(action: string, key: string, body: Record<string, unknown>) {
  const res = await h.app.request(`http://panel.test/api/v1/meta/agent/${action}`, {
    method: 'POST',
    headers: mcpHeaders(key),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as { message: string; data: Record<string, unknown> | null } };
}
const read = (key: string, teamId = 'A') => send('get-default-template', key, { team_id: teamId });

beforeEach(async () => {
  h = await createMcpHarness();
  dir = mkdtempSync(join(tmpdir(), 'agent-templates-'));
  h.fixture.deps.config.agentTemplateDir = dir;
  const { world } = h;
  world.addUser('root', 'system_admin');
  world.addUser('ann');
  world.addTeam('A', 'Alpha', 'ann');
  world.addUser('mia');
  world.addMember('A', 'mia', 'member');
  world.addUser('bea');
  world.addTeam('B', 'Beta', 'bea');
  const saved = await send('set-default-template', world.keyOf('root'), { team_id: 'A', template: { name: 'team template' } });
  expect(saved.status).toBe(200);
});
afterEach(() => {
  h.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe('default agent template of a team', () => {
  it.each(['ann', 'mia', 'root'])('is read by %s', async (user) => {
    const res = await read(h.world.keyOf(user));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ name: 'team template' });
  });

  it('answers 403 to a user of another team', async () => {
    const res = await read(h.world.keyOf('bea'));
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('NOT_TEAM_MEMBER');
    expect(res.text).not.toContain('team template');
  });

  it('answers 403 to a user who left the team', async () => {
    h.world.removeMember('A', 'mia');
    expect((await read(h.world.keyOf('mia'))).status).toBe(403);
  });

  it('answers 401 for a key that Core does not accept', async () => {
    const res = await read('no-such-key');
    expect(res.status).toBe(401);
    expect(res.text).not.toContain('team template');
  });

  it('reads nothing when the key check gives no answer', async () => {
    h.world.failWith('auth/verify', 500);
    const res = await read(h.world.keyOf('ann'));
    expect(res.status).toBe(502);
    expect(res.body.message).toBe('AUTH_VERIFY_FAILED');
    expect(res.text).not.toContain('team template');
  });
});
