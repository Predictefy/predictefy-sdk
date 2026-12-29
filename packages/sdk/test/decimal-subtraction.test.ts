// Balances and remaining sizes come from two exact venue decimals. Subtracting them as floats
// reports 0.19999999999999998 for 0.3 - 0.1, so every client uses the exact helper.
import { describe, expect, it } from '@jest/globals';
import { normalizeOpinionOrder } from '../src/account/normalize-opinion.js';
import { createVenueAccountsClient, normalizePascalOrder } from '../src/index.js';
import { subtractDecimal } from '../src/venue-accounts/lossless-decimal.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const ADDRESS = '0x2222222222222222222222222222222222222222';

describe('subtractDecimal', () => {
  it.each([
    [0.3, 0.1, 0.2],
    [0.1, 0.3, -0.2],
    [100.1, 0.2, 99.9],
    [-0.1, 0.2, -0.3],
    [-0.1, -0.3, 0.2],
    [1e-7, 3e-8, 7e-8],
    [1.5e21, 5e20, 1e21],
    [Number.MAX_VALUE, 0, Number.MAX_VALUE],
    [Number.MIN_VALUE, 0, Number.MIN_VALUE],
  ])('%d - %d is exactly %d', (left, right, expected) => {
    expect(subtractDecimal(left, right)).toBe(expected);
  });

  it('returns a positive zero for equal values and keeps non-finite input non-finite', () => {
    expect(Object.is(subtractDecimal(0.3, 0.3), 0)).toBe(true);
    expect(subtractDecimal(Number.NaN, 1)).toBeNaN();
    expect(subtractDecimal(Number.POSITIVE_INFINITY, 1)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('venue balances and remaining sizes carry no float drift', () => {
  it('Hyperliquid spot, perp and open orders', async () => {
    const { fn } = fakeFetch(
      jsonResponse({ crossMarginSummary: { accountValue: '0.3', totalMarginUsed: '0.1' } }),
      jsonResponse({ balances: [{ coin: 'USDC', total: '0.3', hold: '0.1' }] }),
      jsonResponse([{ oid: 1, coin: '#70', side: 'B', limitPx: '0.4', sz: '0.1', origSz: '0.3' }]),
    );
    const { hyperliquid } = createVenueAccountsClient({ fetchImpl: fn });

    expect((await hyperliquid.fetchBalance(ADDRESS)).map((row) => row.available)).toEqual([
      0.2, 0.2,
    ]);
    expect((await hyperliquid.fetchOpenOrders(ADDRESS))[0]).toMatchObject({ filled: 0.2 });
  });

  it('Polymarket open orders', async () => {
    const order = { id: '1', market: '0xm', original_size: '0.3', size_matched: '0.1' };
    const { fn } = fakeFetch(jsonResponse({ next_cursor: 'LTE=', data: [order] }));
    const { polymarket } = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        polymarket: {
          address: ADDRESS,
          apiKey: 'key',
          secret: 'MTIzNDU2Nzg5MGFiY2RlZg==',
          passphrase: 'pass',
        },
      },
    });
    expect((await polymarket.fetchOpenOrders({ address: ADDRESS }))[0]).toMatchObject({
      remainingSize: 0.2,
    });
  });

  it('Gemini orders', async () => {
    const { fn } = fakeFetch(
      jsonResponse({
        orderId: 1,
        status: 'cancelled',
        symbol: 'GEMI-TEST',
        side: 'buy',
        outcome: 'yes',
        orderType: 'limit',
        quantity: '0.3',
        filledQuantity: '0.1',
        price: '0.4',
        createdAt: '2026-07-10T00:00:00.000Z',
      }),
    );
    const { gemini } = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { gemini: { apiKey: 'key', apiSecret: 'secret' } },
    });
    await expect(gemini.cancelOrder('1')).resolves.toMatchObject({ remaining: 0.2 });
  });

  it('Pascal and Opinion orders', () => {
    expect(normalizePascalOrder({ id: '1', size: '0.3', filled_size: '0.1' })).toMatchObject({
      remainingSize: 0.2,
    });
    expect(
      normalizeOpinionOrder({
        orderId: '1',
        marketId: 42,
        orderShares: '0.3',
        filledShares: '0.1',
      } as never),
    ).toMatchObject({ remainingSize: 0.2 });
  });
});
