import { describe, expect, it } from 'vitest';
import { mapHttpStatusFromEnvelopeCode } from '../../src/panel/kernel/envelope.js';

describe('mapHttpStatusFromEnvelopeCode', () => {
  it('sends a Core refusal as its 4xx status, so an edge proxy keeps the body', () => {
    expect(mapHttpStatusFromEnvelopeCode(40401)).toBe(404);
    expect(mapHttpStatusFromEnvelopeCode(40301)).toBe(403);
    expect(mapHttpStatusFromEnvelopeCode(40901)).toBe(409);
    expect(mapHttpStatusFromEnvelopeCode(41301)).toBe(413);
    expect(mapHttpStatusFromEnvelopeCode(42901)).toBe(429);
  });

  it('keeps success, plain HTTP codes and unknown codes as before', () => {
    expect(mapHttpStatusFromEnvelopeCode(0)).toBe(200);
    expect(mapHttpStatusFromEnvelopeCode(404)).toBe(404);
    expect(mapHttpStatusFromEnvelopeCode(503)).toBe(503);
    expect(mapHttpStatusFromEnvelopeCode(50001)).toBe(502);
    expect(mapHttpStatusFromEnvelopeCode(1)).toBe(502);
  });
});
