// Opinion owner-order createdAt must stay inside Postgres-safe four-digit UTC years (0001..9999).
import { describe, expect, it } from '@jest/globals';
import { normalizeOpinionOrder } from '../src/account/normalize-opinion.js';

// Venue JSON is untyped at runtime, so feed non-number values through the typed createdAt slot.
const createdAt = (value: unknown): string | null | undefined =>
  normalizeOpinionOrder({ orderId: 'o1', marketId: 7, createdAt: value as number })?.createdAt;

describe('normalizeOpinionOrder createdAt UTC bounds', () => {
  it.each([
    -62_135_596_800_001,
    -62_135_596_800_000.5,
    -100_000_000_000_000,
    253_402_300_800_000,
    253_402_300_799_999.5,
    1e16,
    -1e16,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ])('returns null for out-of-range epoch %p without throwing', (value) => {
    expect(() => createdAt(value)).not.toThrow();
    expect(createdAt(value)).toBeNull();
  });

  it('keeps the exact inclusive year 0001 and 9999 endpoints', () => {
    expect(createdAt(-62_135_596_800_000)).toBe('0001-01-01T00:00:00.000Z');
    expect(createdAt(253_402_300_799_999)).toBe('9999-12-31T23:59:59.999Z');
  });

  it('leaves ordinary timestamps and the epoch unchanged', () => {
    expect(createdAt(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(createdAt(1_700_000_000_000)).toBe('2023-11-14T22:13:20.000Z');
  });

  it.each(['', '   ', '1700000000000', null, undefined, {}])(
    'returns null for non-number input %p',
    (value) => {
      expect(createdAt(value)).toBeNull();
    },
  );
});
