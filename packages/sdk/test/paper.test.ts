// paper.test.ts — one test per /v1/paper/* method: path, verb, query, header, body,
// and unwrapping. Every request uses the injected fetch fake, so there is no network.
import { describe, expect, it } from '@jest/globals';
import { Predictefy, ValidationError } from '../src/index.js';
import type { PlacePaperOrderParams } from '../src/index.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const ORDER_ID = '11111111-2222-4333-8444-555555555555';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: 'pk_test_paper', baseUrl: 'https://api.test', fetch: fn });
}

const account = {
  cash: 9500,
  createdAt: '2026-09-05T00:00:00.000Z',
  currency: 'USD' as const,
  equity: 10000,
  initialCash: 10000,
  reserved: 500,
  resetAt: null,
};

const order = {
  avgFillPrice: null,
  clientOrderId: 'my-order-1',
  createdAt: '2026-09-05T00:00:00.000Z',
  expiresAt: null,
  feesPaid: 0,
  filledSize: 0,
  id: ORDER_ID,
  marketId: 'PRES-2028-DEM',
  outcomeId: 'kalshi:PRES-2028-DEM:yes',
  price: 0.62,
  reason: null,
  side: 'buy' as const,
  size: 100,
  status: 'open' as const,
  tif: 'GTC' as const,
  updatedAt: '2026-09-05T00:00:00.000Z',
  venue: 'kalshi',
};

const fill = {
  bookTs: '2026-09-05T00:00:01.000Z',
  fee: 0.35,
  feeModel: 'verified' as const,
  id: '99999999-2222-4333-8444-555555555555',
  liquidity: 'taker' as const,
  orderId: ORDER_ID,
  price: 0.62,
  rule: 'marketable_walk' as const,
  size: 25,
  ts: '2026-09-05T00:00:01.000Z',
};

const position = {
  avgCost: 0.62,
  mark: 0.65,
  markSource: 'catalog' as const,
  outcomeId: 'kalshi:PRES-2028-DEM:yes',
  realizedPnl: 0,
  settlement: null,
  size: 25,
  unrealizedPnl: 0.75,
  venue: 'kalshi',
};

describe('paper trading client', () => {
  it('paperAccount reads the simulated account', async () => {
    const { fn, calls } = fakeFetch(ok(account));

    await expect(client(fn).paperAccount()).resolves.toEqual(account);

    expect(calls[0]!.method).toBe('GET');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/paper/account');
  });

  it('resetPaperAccount posts the new baseline and unwraps the restarted account', async () => {
    const { fn, calls } = fakeFetch(ok({ ...account, cash: 25000, initialCash: 25000 }));

    const result = await client(fn).resetPaperAccount({ initialCash: 25000 });

    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/paper/account/reset');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ initialCash: 25000 });
    expect(result.initialCash).toBe(25000);
  });

  it('placePaperOrder sends the Idempotency-Key header and keeps it out of the body', async () => {
    const { fn, calls } = fakeFetch(ok(order));

    const result = await client(fn).placePaperOrder({
      venue: 'kalshi',
      marketId: 'PRES-2028-DEM',
      outcomeId: 'kalshi:PRES-2028-DEM:yes',
      side: 'buy',
      price: 0.62,
      size: 100,
      clientOrderId: 'my-order-1',
      idempotencyKey: 'retry-me-1',
    });

    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/paper/orders');
    expect(calls[0]!.headers['idempotency-key']).toBe('retry-me-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      venue: 'kalshi',
      marketId: 'PRES-2028-DEM',
      outcomeId: 'kalshi:PRES-2028-DEM:yes',
      side: 'buy',
      price: 0.62,
      size: 100,
      clientOrderId: 'my-order-1',
    });
    expect(result).toEqual(order);
  });

  it('placePaperOrder refuses an omitted key before it can reach fetch as "undefined"', async () => {
    const { fn, calls } = fakeFetch(ok(order));

    // A plain-JavaScript caller can omit the key the type demands; fetch would then stringify
    // the missing value into the literal header "undefined", which the server replays against.
    const placed = client(fn).placePaperOrder({
      venue: 'kalshi',
      marketId: 'PRES-2028-DEM',
      outcomeId: 'kalshi:PRES-2028-DEM:yes',
      side: 'buy',
      price: 0.62,
      size: 100,
    } as unknown as PlacePaperOrderParams);

    await expect(placed).rejects.toThrow(ValidationError);
    await expect(placed).rejects.toThrow(
      'placePaperOrder: idempotencyKey is required and must be a non-empty string; reuse the SAME key when you retry',
    );
    // No order may be placed: the guard runs before any request is built.
    expect(calls).toHaveLength(0);
  });

  it('listPaperOrders serializes the filters and flattens meta onto the page', async () => {
    const { fn, calls } = fakeFetch(ok([order], { meta: { total: 7, nextCursor: 'cur-2' } }));

    const page = await client(fn).listPaperOrders({
      status: 'open',
      venue: 'kalshi',
      limit: 25,
      cursor: 'cur-1',
    });

    expect(calls[0]!.method).toBe('GET');
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/paper/orders');
    expect(Object.fromEntries(params)).toEqual({
      status: 'open',
      venue: 'kalshi',
      limit: '25',
      cursor: 'cur-1',
    });
    expect(page.data).toEqual([order]);
    expect(page.nextCursor).toBe('cur-2');
    expect(page.total).toBe(7);
  });

  it('listPaperOrders omits nextCursor on the last page, where the route sends null', async () => {
    const { fn } = fakeFetch(ok([order], { meta: { total: 1, nextCursor: null } }));

    const page = await client(fn).listPaperOrders();

    expect(page.nextCursor).toBeUndefined();
    expect(page.total).toBe(1);
  });

  it('getPaperOrder encodes the id and unwraps the order with its fills', async () => {
    const { fn, calls } = fakeFetch(ok({ ...order, fills: [fill] }));

    const result = await client(fn).getPaperOrder(ORDER_ID);

    expect(calls[0]!.method).toBe('GET');
    expect(parseUrl(calls[0]!.url).path).toBe(`/v1/paper/orders/${ORDER_ID}`);
    expect(result.fills).toEqual([fill]);
  });

  it('cancelPaperOrder posts to the cancel suffix and unwraps the canceled order', async () => {
    const { fn, calls } = fakeFetch(ok({ ...order, status: 'canceled' }));

    const result = await client(fn).cancelPaperOrder(ORDER_ID);

    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe(`/v1/paper/orders/${ORDER_ID}/cancel`);
    expect(calls[0]!.body).toBeUndefined();
    expect(result.status).toBe('canceled');
  });

  it('listPaperFills serializes the cursor page and flattens meta', async () => {
    const { fn, calls } = fakeFetch(ok([fill], { meta: { total: 3, nextCursor: 'fills-2' } }));

    const page = await client(fn).listPaperFills({ limit: 10, cursor: 'fills-1' });

    expect(calls[0]!.method).toBe('GET');
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/paper/fills');
    expect(Object.fromEntries(params)).toEqual({ limit: '10', cursor: 'fills-1' });
    expect(page.data).toEqual([fill]);
    expect(page.nextCursor).toBe('fills-2');
    expect(page.total).toBe(3);
  });

  it('paperPositions unwraps the position array', async () => {
    const { fn, calls } = fakeFetch(ok([position]));

    await expect(client(fn).paperPositions()).resolves.toEqual([position]);

    expect(calls[0]!.method).toBe('GET');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/paper/positions');
  });

  it('paperPortfolio unwraps the account, positions, and totals', async () => {
    const portfolio = {
      account,
      asOf: '2026-09-05T00:00:02.000Z',
      positions: [position],
      totals: { equity: 10000.75, realizedPnl: 0, unrealizedPnl: 0.75 },
    };
    const { fn, calls } = fakeFetch(ok(portfolio));

    await expect(client(fn).paperPortfolio()).resolves.toEqual(portfolio);

    expect(calls[0]!.method).toBe('GET');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/paper/portfolio');
  });
});
