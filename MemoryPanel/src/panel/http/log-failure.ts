/**
 * The log line of a failed call. The browser gets a fixed code; the text of the
 * failure is for the operator only, without keys.
 */
import type { Logger } from '../infra/logger.js';

export function logFailure(
  logger: Logger,
  msg: string,
  reqId: string | undefined,
  err: unknown,
  keys: Array<string | undefined>,
): void {
  const cause = err instanceof Error && err.cause instanceof Error ? ` (cause: ${err.cause.message})` : '';
  let text = err instanceof Error ? `${err.message}${cause}` : String(err);
  for (const key of keys) if (key) text = text.split(key).join('***');
  text = text.replace(/(Bearer\s+)[^\s"']+/gi, '$1***').replace(/\bsk-[\w-]+/g, '***');
  logger.warn(msg, { reqId, err: text });
}
