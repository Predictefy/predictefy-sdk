// Polymarket `created_at` normalization: only years 0001..9999 inside the Postgres-safe range
// survive, and the result never depends on the host timezone (run under TZ=UTC,
// Pacific/Kiritimati and Pacific/Pago_Pago).
import { describe, expect, it } from '@jest/globals';
import { PolymarketAccountClient } from '../src/index.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const ADDRESS = '0x2222222222222222222222222222222222222222';
const credentials = {
  address: ADDRESS,
  apiKey: 'pm-api-key-123',
  secret: 'MTIzNDU2Nzg5MGFiY2RlZg==',
  passphrase: 'pm-passphrase-xyz',
};

/** Run one open order through the public reader and return its normalized `createdAt`. */
async function createdAtFor(createdAt: unknown): Promise<string | null> {
  const { fn } = fakeFetch(
    jsonResponse({
      next_cursor: 'LTE=',
      data: [
        {
          id: 'order-1',
          status: 'LIVE',
          market: '0xcondition',
          asset_id: '111',
          side: 'BUY',
          original_size: '10',
          size_matched: '0',
          price: '0.42',
          order_type: 'GTC',
          created_at: createdAt,
        },
      ],
    }),
  );
  const client = new PolymarketAccountClient({ ...credentials, fetchImpl: fn, clock: () => 1e12 });
  const [order] = await client.fetchOpenOrders({ address: ADDRESS });
  return order!.createdAt;
}

describe('Polymarket createdAt range and timezone safety', () => {
  it.each([
    ['year 0000', '0000-01-01T00:00:00Z'],
    ['year 0000 shifted by offset', '0000-12-31T23:00:00-01:00'],
    ['year 0001 shifted below range', '0001-01-01T00:00:00+02:00'],
    ['year 9999 shifted above range', '9999-12-31T23:59:59-01:00'],
    ['six-digit year', '+010000-01-01T00:00:00Z'],
    ['BCE year', '-000001-01-01T00:00:00Z'],
    ['day zero', '0001-01-00'],
    ['month 19', '0002-19-28'],
    ['offsetless datetime', '2026-08-12T16:15:00'],
    ['seconds past the last second of 9999', 253_402_300_800],
    ['milliseconds past the last instant of 9999', 253_402_300_800_000],
    ['one ms before year 0001', -62_135_596_800_001],
    ['fractional ms before year 0001', -62_135_596_800_000.5],
    ['fractional ms after year 9999', 253_402_300_799_999.5],
    ['numeric string seconds past 9999', '253402300800'],
    ['negative numeric string', '-1'],
    ['free-form legacy date text', 'Aug 12 2026 16:15:00'],
    ['empty string', ''],
    ['whitespace only string', '   '],
    ['non-leap Feb 29', '2025-02-29T12:00:00Z'],
    ['April 31', '2026-04-31'],
    ['June 31', '2026-06-31'],
    ['September 31', '2026-09-31'],
    ['November 31', '2026-11-31'],
    ['century non-leap Feb 29', '1900-02-29T00:00:00Z'],
  ])('rejects %s', async (_label, input) => {
    await expect(createdAtFor(input)).resolves.toBeNull();
  });

  it.each([
    ['first instant of year 0001', '0001-01-01T00:00:00.000Z', '0001-01-01T00:00:00.000Z'],
    ['last instant of year 9999', '9999-12-31T23:59:59.999Z', '9999-12-31T23:59:59.999Z'],
    ['numeric zero', 0, '1970-01-01T00:00:00.000Z'],
    ['unix seconds', 1_700_000_000, '2023-11-14T22:13:20.000Z'],
    ['unix seconds string', '1700000000', '2023-11-14T22:13:20.000Z'],
    ['unix milliseconds', 1_700_000_000_000, '2023-11-14T22:13:20.000Z'],
    ['ISO with Z', '2026-07-18T01:02:03.000Z', '2026-07-18T01:02:03.000Z'],
    ['ISO with offset', '2026-07-18T03:02:03+02:00', '2026-07-18T01:02:03.000Z'],
    ['date only is UTC midnight', '2026-07-18', '2026-07-18T00:00:00.000Z'],
    ['year 0001 offset staying in range', '0001-01-01T02:00:00+02:00', '0001-01-01T00:00:00.000Z'],
    ['last second of 9999 as seconds', 253_402_300_799, '9999-12-31T23:59:59.000Z'],
    ['whitespace padded ISO', '  2026-07-18T01:02:03.000Z  ', '2026-07-18T01:02:03.000Z'],
    ['leap year Feb 29', '2024-02-29T00:00:00Z', '2024-02-29T00:00:00.000Z'],
    ['400-year leap Feb 29', '2000-02-29', '2000-02-29T00:00:00.000Z'],
  ])('keeps %s', async (_label, input, expected) => {
    await expect(createdAtFor(input)).resolves.toBe(expected);
  });
});
