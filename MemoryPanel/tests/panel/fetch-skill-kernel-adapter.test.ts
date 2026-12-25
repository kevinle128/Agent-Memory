import { describe, expect, it, vi } from 'vitest';

import {
  CATALOG_TRANSFER_TIMEOUT_MS,
  FetchSkillKernelAdapter,
} from '../../src/panel/kernel/adapters/fetch-skill-kernel-adapter.js';
import type { KernelHttpPort } from '../../src/panel/kernel/ports/kernel-http-port.js';
import type { MetaCallContext } from '../../src/panel/kernel/types.js';

const ctx = {
  gatewayEndpoint: 'http://core.test',
  gatewayApiKey: 'gw-key',
  instanceId: 'inst-1',
  userKey: 'user-key',
} as unknown as MetaCallContext;

function adapter(timeoutMs: number) {
  const postEnvelope = vi.fn(async () => ({ code: 0, data: {} }));
  const http = { postEnvelope } as unknown as KernelHttpPort;
  return { skill: new FetchSkillKernelAdapter(http, timeoutMs), postEnvelope };
}

const timeoutOf = (call: unknown[]) => (call[2] as { timeoutMs: number }).timeoutMs;

describe('FetchSkillKernelAdapter', () => {
  it('gives a catalog upload and download the longer timeout', async () => {
    const { skill, postEnvelope } = adapter(15_000);
    await skill.invoke('team-catalog/upsert', {}, ctx);
    await skill.invoke('team-catalog/get', {}, ctx);
    expect(timeoutOf(postEnvelope.mock.calls[0]!)).toBe(CATALOG_TRANSFER_TIMEOUT_MS);
    expect(timeoutOf(postEnvelope.mock.calls[1]!)).toBe(CATALOG_TRANSFER_TIMEOUT_MS);
    expect(postEnvelope.mock.calls[0]![0]).toBe('/v3/skill/team-catalog/upsert');
  });

  it('gives a request submit, review download, and approve the longer timeout', async () => {
    const { skill, postEnvelope } = adapter(15_000);
    const actions = ['team-catalog/request/submit', 'team-catalog/request/get', 'team-catalog/request/approve', 'team-catalog/request/submit-changes'];
    for (const action of actions) {
      await skill.invoke(action, {}, ctx);
    }
    expect(postEnvelope.mock.calls.map(timeoutOf)).toEqual([
      CATALOG_TRANSFER_TIMEOUT_MS,
      CATALOG_TRANSFER_TIMEOUT_MS,
      CATALOG_TRANSFER_TIMEOUT_MS,
      CATALOG_TRANSFER_TIMEOUT_MS,
    ]);
    expect(postEnvelope.mock.calls[0]![0]).toBe('/v3/skill/team-catalog/request/submit');
  });

  it('gives one part of a package upload the longer timeout', async () => {
    const { skill, postEnvelope } = adapter(15_000);
    await skill.invoke('team-catalog/request/upload-part', {}, ctx);
    expect(postEnvelope.mock.calls.map(timeoutOf)).toEqual([CATALOG_TRANSFER_TIMEOUT_MS]);
    expect(postEnvelope.mock.calls[0]![0]).toBe('/v3/skill/team-catalog/request/upload-part');
  });

  it('gives a version download the longer timeout and a version list the metadata timeout', async () => {
    const { skill, postEnvelope } = adapter(15_000);
    await skill.invoke('team-catalog/history/get', {}, ctx);
    await skill.invoke('team-catalog/history/list', {}, ctx);
    expect(postEnvelope.mock.calls.map(timeoutOf)).toEqual([CATALOG_TRANSFER_TIMEOUT_MS, 15_000]);
    expect(postEnvelope.mock.calls[0]![0]).toBe('/v3/skill/team-catalog/history/get');
  });

  it('gives the upload and download of a skill copy the longer timeout', async () => {
    const { skill, postEnvelope } = adapter(15_000);
    await skill.invoke('skill-copy/send', {}, ctx);
    await skill.invoke('skill-copy/get', {}, ctx);
    await skill.invoke('skill-copy/list', {}, ctx);
    expect(postEnvelope.mock.calls.map(timeoutOf)).toEqual([CATALOG_TRANSFER_TIMEOUT_MS, CATALOG_TRANSFER_TIMEOUT_MS, 15_000]);
  });

  it('gives a send and a merge of a synced copy the longer timeout', async () => {
    const { skill, postEnvelope } = adapter(15_000);
    await skill.invoke('sync/send', {}, ctx);
    await skill.invoke('sync/merge', {}, ctx);
    await skill.invoke('sync/list', {}, ctx);
    expect(postEnvelope.mock.calls.map(timeoutOf)).toEqual([CATALOG_TRANSFER_TIMEOUT_MS, CATALOG_TRANSFER_TIMEOUT_MS, 15_000]);
  });

  it('keeps the metadata timeout for every other skill action', async () => {
    const { skill, postEnvelope } = adapter(15_000);
    await skill.invoke('team-catalog/list', {}, ctx);
    await skill.invoke('usage/list', {}, ctx);
    await skill.invoke('team-catalog/request/reject', {}, ctx);
    expect(postEnvelope.mock.calls.map(timeoutOf)).toEqual([15_000, 15_000, 15_000]);
  });

  it('never shortens a timeout that is already longer', async () => {
    const { skill, postEnvelope } = adapter(120_000);
    await skill.invoke('team-catalog/upsert', {}, ctx);
    expect(timeoutOf(postEnvelope.mock.calls[0]!)).toBe(120_000);
  });
});
