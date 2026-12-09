import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  MetaError,
  type ExtensionAuthPort,
  type ExtensionLogger,
  type MetaFacade,
  type RateLimiter,
} from '../../../panel/extensions/types.js';

export interface DevicesRouteDeps {
  instanceId: string;
  auth: ExtensionAuthPort;
  meta: MetaFacade;
  logger: ExtensionLogger;
  limiter: RateLimiter;
}

const emptyBody = z.object({});
const accountBody = z.object({ account: z.string().min(1).max(256), enabled: z.boolean() });
const revokeBody = z.object({ device_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });

function envelope(c: Context, status: number, message: string, data: unknown) {
  return c.json({ code: status === 200 ? 0 : status, message, request_id: c.get('reqId') ?? '', data }, status as 200);
}

/** What Core says about a refusal, as the page needs it. Anything else is a Core failure. */
const REFUSALS: Record<string, [400 | 403 | 404, string]> = {
  invalid_device_id: [400, 'INVALID_PARAM'],
  not_a_device_key: [400, 'INVALID_PARAM'],
  forbidden: [403, 'FORBIDDEN'],
  account_not_found: [404, 'ACCOUNT_NOT_FOUND'],
  device_not_found: [404, 'DEVICE_NOT_FOUND'],
};

/**
 * The account page of the signed-in owner: stored logins with their state and the devices that use
 * them, enable and disable, and revoke of a device. Core is asked as the system user on behalf of the
 * signed-in user, so Core checks ownership. Every route is POST. Nothing here ever carries a token.
 */
export function registerDevicesRoutes(api: Hono, deps: DevicesRouteDeps): void {
  const { auth, meta, logger, limiter } = deps;

  function route<S extends z.ZodTypeAny>(
    path: string,
    schema: S,
    handler: (input: z.infer<S>, userId: string) => Promise<unknown>,
  ): void {
    api.post(path, async (c) => {
      const user = await auth.requireUser(c);
      if (user instanceof Response) return user;
      if (!limiter.allow(c)) return envelope(c, 429, 'RATE_LIMITED', null);
      const parsed = schema.safeParse((await c.req.json().catch(() => ({}))) ?? {});
      if (!parsed.success) return envelope(c, 400, 'INVALID_PARAM', null);
      // A user ID means nothing on another instance.
      if (user.instanceId !== deps.instanceId) return envelope(c, 403, 'FORBIDDEN', null);
      try {
        return envelope(c, 200, 'ok', await handler(parsed.data, user.userId));
      } catch (err) {
        const code = err instanceof MetaError ? err.code : 'unexpected';
        const refusal = REFUSALS[code];
        if (refusal) return envelope(c, refusal[0], refusal[1], null);
        // Codes only: a Core message can echo names and addresses.
        logger.error('vtc devices action failed', { path, code });
        return envelope(c, 502, 'CORE_ERROR', { code });
      }
    });
  }

  route('/devices/status', emptyBody, async () => ({ enabled: await meta.devices.status(deps.instanceId) }));

  route('/devices/overview', emptyBody, (_input, userId) => meta.devices.overview(deps.instanceId, userId));

  route('/devices/account', accountBody, async (input, userId) => {
    await meta.devices.setAccountEnabled(deps.instanceId, userId, input.account, input.enabled);
    return { account: input.account, enabled: input.enabled };
  });

  route('/devices/revoke', revokeBody, async (input, userId) => {
    await meta.devices.revoke(deps.instanceId, userId, input.device_id);
    return { revoked: true };
  });
}
