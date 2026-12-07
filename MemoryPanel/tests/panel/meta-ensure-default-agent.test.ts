import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetaEnvelope } from '../../src/panel/kernel/envelope.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerMetaProxyRoutes } from '../../src/panel/http/routes/meta/proxy.js';
import { saveAgentTemplate } from '../../src/panel/state/agent-template-store.js';

const INSTANCE_ID = 'inst-test';
const TEAM_ID = 'team-1';
const CALLER_ID = 'usr-self';

// Faithful copy of agentCreateSchema (MemoryCore/src/metadata/router/v3-meta-schemas.ts): Core
// accepts a string or an absent field, never null. Keep in step with that schema.
const nonEmpty = z.string().min(1);
const agentCreateSchema = z.object({
  team_id: nonEmpty,
  owner_user_id: nonEmpty,
  name: nonEmpty,
  description: z.string().optional(),
  prompt: z.string().optional(),
  visibility: z.enum(['private', 'team', 'restricted', 'agent', 'task']).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  metadata_json: z.string().optional(),
});

const ok = (data: unknown): MetaEnvelope<unknown> => ({ code: 0, message: 'ok', request_id: 'r', data });
const fail = (code: number): MetaEnvelope<unknown> => ({ code, message: 'no', request_id: 'r', data: null });

describe('agent/ensure-default', () => {
  let templateDir: string;
  let agents: Array<{ agent_id: string; name: string; status: string }>;
  let createDelay: Promise<void> | null;
  let memberStatus: string | null;
  let keyValid: boolean;
  let createCalls: Array<Record<string, unknown>>;
  let skillCreates: number;
  let app: Hono;

  beforeEach(() => {
    templateDir = mkdtempSync(path.join(tmpdir(), 'tpl-'));
    agents = [];
    createDelay = null;
    memberStatus = 'active';
    keyValid = true;
    createCalls = [];
    skillCreates = 0;

    const invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
      switch (action) {
        case 'auth/verify':
          return ok(keyValid ? { valid: true, user: { user_id: CALLER_ID } } : { valid: false });
        case 'team-member/get':
          return memberStatus ? ok({ role: 'member', status: memberStatus }) : fail(40401);
        case 'user/get':
          return ok({ user_id: CALLER_ID, username: 'self' });
        case 'agent/list': {
          const items = body.status ? agents.filter((a) => a.status === body.status) : agents;
          return ok({ items, total: items.length });
        }
        case 'agent/create': {
          createCalls.push(body);
          if (!agentCreateSchema.safeParse(body).success) return fail(40001);
          if (createDelay) await createDelay;
          const created = { agent_id: `agt-${createCalls.length}`, name: body.name as string, status: 'active' };
          agents.push(created);
          return ok(created);
        }
        default:
          throw new Error(`unexpected action ${action}`);
      }
    });
    const skillInvoke = vi.fn(async () => {
      skillCreates += 1;
      return ok({});
    });

    const deps = {
      config: { agentTemplateDir: templateDir, auth: { sessionCookieName: 'sid' } },
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      instanceRegistry: {
        resolve: () => ({ instance_id: INSTANCE_ID, gateway_endpoint: 'http://core', api_key: 'k' }),
      },
      auth: { resolveSession: () => null },
      metaKernel: { invoke },
      skillKernel: { invoke: skillInvoke },
    } as unknown as PanelDeps;

    app = new Hono();
    registerMetaProxyRoutes(app, deps);
  });

  afterEach(() => {
    rmSync(templateDir, { recursive: true, force: true });
  });

  function ensure(body: Record<string, unknown> = { team_id: TEAM_ID }): Promise<Response> {
    return Promise.resolve(app.request('/meta/agent/ensure-default', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tdai-service-id': INSTANCE_ID,
        'x-tdai-user-key': 'key-self',
      },
      body: JSON.stringify(body),
    }));
  }

  it('creates default-agent-<username> owned by the caller when no template exists', async () => {
    const res = await ensure();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { agent_id: string } }).data.agent_id).toBe('agt-1');
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toMatchObject({
      team_id: TEAM_ID,
      owner_user_id: CALLER_ID,
      name: 'default-agent-self',
      status: 'active',
    });
    expect(skillCreates).toBeGreaterThan(0);
  });

  it('uses the team template for the agent name and fields when one exists', async () => {
    saveAgentTemplate(templateDir, INSTANCE_ID, TEAM_ID, { name: 'tpl-agent', prompt: 'p' });
    const res = await ensure();
    expect(res.status).toBe(200);
    expect(createCalls[0]).toMatchObject({ name: 'tpl-agent', prompt: 'p', owner_user_id: CALLER_ID });
    expect(skillCreates).toBe(0);
  });

  it('returns the existing agent on a second call without creating another', async () => {
    const first = (await (await ensure()).json()) as { data: { agent_id: string } };
    const second = (await (await ensure()).json()) as { data: { agent_id: string } };
    expect(second.data.agent_id).toBe(first.data.agent_id);
    expect(createCalls).toHaveLength(1);
  });

  it('rejects a caller that is not an active member of the team', async () => {
    memberStatus = null;
    expect((await ensure()).status).toBe(403);
    memberStatus = 'removed';
    expect((await ensure()).status).toBe(403);
    expect(createCalls).toHaveLength(0);
  });

  it('rejects an invalid user key and a missing team_id', async () => {
    keyValid = false;
    expect((await ensure()).status).toBe(401);
    keyValid = true;
    expect((await ensure({})).status).toBe(400);
    expect(createCalls).toHaveLength(0);
  });

  it('ignores a user_id in the body so a caller cannot provision for someone else', async () => {
    await ensure({ team_id: TEAM_ID, user_id: 'usr-other' });
    expect(createCalls[0]).toMatchObject({ owner_user_id: CALLER_ID });
  });

  it('creates the agent from a template that has no description', async () => {
    saveAgentTemplate(templateDir, INSTANCE_ID, TEAM_ID, { name: 'tpl-agent' });
    const res = await ensure();
    expect(res.status).toBe(200);
    expect(createCalls[0]).not.toHaveProperty('description', null);
  });

  it('creates a new active agent when the default agent was archived', async () => {
    agents.push({ agent_id: 'agt-old', name: 'default-agent-self', status: 'inactive' });
    const res = await ensure();
    expect(res.status).toBe(200);
    const id = ((await res.json()) as { data: { agent_id: string } }).data.agent_id;
    expect(id).not.toBe('agt-old');
    expect(createCalls).toHaveLength(1);
  });

  it('runs one agent/create for two concurrent calls of the same member', async () => {
    let release!: () => void;
    createDelay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = ensure();
    const second = ensure();
    await vi.waitFor(() => expect(createCalls.length).toBeGreaterThan(0));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(createCalls).toHaveLength(1);
    const idA = ((await a.json()) as { data: { agent_id: string } }).data.agent_id;
    const idB = ((await b.json()) as { data: { agent_id: string } }).data.agent_id;
    expect(idA).toBe(idB);
  });
});
