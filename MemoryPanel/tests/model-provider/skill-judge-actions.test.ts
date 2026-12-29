import { describe, expect, it, vi } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../../src/panel/api/meta-actions';
import { FetchMetaKernelAdapter } from '../../src/panel/kernel/adapters/fetch-meta-kernel-adapter';
import type { KernelHttpPort } from '../../src/panel/kernel/ports/kernel-http-port';
import type { MetaCallContext } from '../../src/panel/kernel/types';

const ACTIONS = ['skill-judge/get', 'skill-judge/update', 'skill-judge/toggle'];

async function timeoutOf(action: string, configured = 15_000): Promise<number> {
  const postEnvelope = vi.fn(async (..._args: unknown[]) => ({ code: 0, message: 'ok', request_id: '', data: {} }));
  const adapter = new FetchMetaKernelAdapter({ postEnvelope } as unknown as KernelHttpPort, configured);
  await adapter.invoke(action, {}, { instanceId: 'i', gatewayEndpoint: 'http://127.0.0.1:1', gatewayApiKey: 'k' } as MetaCallContext);
  return (postEnvelope.mock.calls[0]![2] as { timeoutMs: number }).timeoutMs;
}

describe('skill judge panel actions', () => {
  it.each(ACTIONS)('allows %s through the meta proxy', (action) => {
    expect(ALLOWED_PANEL_ACTIONS.has(action as never)).toBe(true);
  });

  it('waits 60 s for the save, which makes a test call', async () => {
    expect(await timeoutOf('skill-judge/update')).toBe(60_000);
  });

  it('keeps a longer configured wait', async () => {
    expect(await timeoutOf('skill-judge/update', 90_000)).toBe(90_000);
  });

  it.each(['skill-judge/get', 'skill-judge/toggle', 'instance-upstream/decision/update'])(
    'keeps the configured wait for %s',
    async (action) => {
      expect(await timeoutOf(action)).toBe(15_000);
    },
  );
});
