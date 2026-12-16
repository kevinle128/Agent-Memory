/** 内核 HTTP 响应信封（与 /v3/meta/* 一致）。 */

export interface MetaEnvelope<T = unknown> {
  code: number;
  message: string;
  request_id: string;
  data: T;
}

/** envelope.code → HTTP status: 0→200; 400–599→code; a Core refusal 4xxyy→4xx; anything else→502. */
export function mapHttpStatusFromEnvelopeCode(code: number): number {
  if (code >= 400 && code < 600) return code;
  if (code === 0) return 200;
  // A refusal must not leave as 502: an edge proxy such as Cloudflare replaces a 502 body, and the client loses the code.
  if (code >= 40_000 && code < 50_000) return Math.floor(code / 100);
  return 502;
}
