import { describe, expect, it, vi } from 'vitest';
import { ALLOWED_PANEL_ACTIONS } from '../../src/panel/api/meta-actions';
import { FetchMetaKernelAdapter } from '../../src/panel/kernel/adapters/fetch-meta-kernel-adapter';
import type { KernelHttpPort } from '../../src/panel/kernel/ports/kernel-http-port';
import type { MetaCallContext } from '../../src/panel/kernel/types';

async function timeoutOf(action: string, configured = 15_000): Promise<number> {
  const postEnvelope = vi.fn(async (..._args: unknown[]) => ({ code: 0, message: 'ok', request_id: '', data: {} }));
  const adapter = new FetchMetaKernelAdapter({ postEnvelope } as unknown as KernelHttpPort, configured);
  await adapter.invoke(action, {}, { instanceId: 'i', gatewayEndpoint: 'http://127.0.0.1:1', gatewayApiKey: 'k' } as MetaCallContext);
  return (postEnvelope.mock.calls[0]![2] as { timeoutMs: number }).timeoutMs;
}

describe('panel actions of the step models', () => {
  it.each([
    'skill-judge/get', 'skill-judge/update', 'skill-split/get', 'skill-split/update', 'skill-group/get', 'skill-group/update', 'skill-pair/get', 'skill-pair/update', 'skill-author/get', 'skill-author/update',
  ])(
    'allows %s through the meta proxy',
    (action) => {
      expect(ALLOWED_PANEL_ACTIONS.has(action as never)).toBe(true);
    },
  );

  it.each(['skill-judge/toggle', 'skill-split/toggle', 'skill-group/toggle', 'skill-pair/toggle', 'skill-author/toggle'])('has no %s', (action) => {
    expect(ALLOWED_PANEL_ACTIONS.has(action as never)).toBe(false);
  });

  it.each(['skill-judge/update', 'skill-split/update', 'skill-group/update', 'skill-pair/update', 'skill-author/update'])('waits 100 s for %s, which can make two test calls of 45 s', async (action) => {
    expect(await timeoutOf(action)).toBe(100_000);
  });

  it('keeps a longer configured wait', async () => {
    expect(await timeoutOf('skill-split/update', 120_000)).toBe(120_000);
  });

  it.each(['skill-judge/get', 'skill-split/get', 'skill-group/get', 'skill-pair/get', 'skill-author/get', 'instance-upstream/decision/update'])(
    'keeps the configured wait for %s',
    async (action) => {
      expect(await timeoutOf(action)).toBe(15_000);
    },
  );
});
