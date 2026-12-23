import { describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));

const { formatApiErrorMessage } = await import('../../web/src/lib/error-message');

describe('web text for a 503 from the Panel', () => {
  it('shows a sentence for CORE_UNAVAILABLE and not the code', () => {
    const text = formatApiErrorMessage({ code: 503, message: 'CORE_UNAVAILABLE', httpStatus: 503 });
    expect(text).toBe('error.KERNEL_UNAVAILABLE');
  });
});
