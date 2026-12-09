// books-archive.test.ts — the SDK exposes the existing fetchOrderBook archive modes
// without creating a second route vocabulary or hiding range coverage metadata.
import { describe, it, expect } from '@jest/globals';
import { NotFoundError, Predictefy } from '../src/index.js';
import type { ArchivedOrderBookSeries, OrderBook } from '../src/types.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: 'pk_test', fetch: fn });
}

const BOOK: OrderBook = {
  bids: [{ price: 0.41, size: 3 }],
  asks: [{ price: 0.46, size: 5 }],
  timestamp: Date.parse('2026-08-08T10:00:00.000Z'),
  datetime: '2026-08-08T10:00:00.000Z',
  asOf: '2026-08-08T10:00:00.000Z',
  isNegRisk: true,
  lastTradePrice: 0.44,
  provenance: { source: 'archive' },
};

describe('fetchOrderBook archive reads', () => {
  it('serializes at and since/until params to the fetchOrderBook path exactly', async () => {
    const { fn, calls } = fakeFetch(ok(BOOK), ok([BOOK]));
    const c = client(fn).polymarket;

    await c.fetchOrderBook({
      outcomeId: 'token/yes',
      at: new Date('2026-08-08T10:30:00.000Z'),
      side: 'asks',
      limit: 5,
    });
    await c.fetchOrderBook({
      outcomeId: 'token/yes',
      since: '2026-08-08T10:00:00.000Z',
      until: 1_786_186_800_000,
      side: 'bids',
      limit: 25,
    });

    const at = parseUrl(calls[0]!.url);
    expect(at.path).toBe('/api/polymarket/fetchOrderBook');
    expect(Object.fromEntries(at.params)).toEqual({
      outcomeId: 'token/yes',
      at: '2026-08-08T10:30:00.000Z',
      side: 'asks',
      limit: '5',
    });
    const range = parseUrl(calls[1]!.url);
    expect(range.path).toBe('/api/polymarket/fetchOrderBook');
    expect(Object.fromEntries(range.params)).toEqual({
      outcomeId: 'token/yes',
      since: '2026-08-08T10:00:00.000Z',
      until: '1786186800000',
      side: 'bids',
      limit: '25',
    });
  });

  it('unwraps an archived snapshot series and preserves its range metadata', async () => {
    const meta = {
      count: 1,
      truncated: false,
      coverage: {
        from: '2026-08-08T10:00:00.000Z',
        to: '2026-08-08T10:00:00.000Z',
      },
      provenance: { source: 'archive' },
      reconstruction: 'snapshot-series',
    } as const;
    const { fn } = fakeFetch(ok([BOOK], { meta }));

    const books: ArchivedOrderBookSeries = await client(fn).kalshi.fetchOrderBook({
      outcomeId: 'KX-YES',
      since: '2026-08-08T10:00:00.000Z',
      until: '2026-08-08T11:00:00.000Z',
    });

    expect(books.slice()).toEqual([BOOK]);
    expect(books[0]!.isNegRisk).toBe(true);
    expect(books[0]!.lastTradePrice).toBe(0.44);
    expect(books.meta).toEqual(meta);
  });

  it('maps SNAPSHOT_NOT_FOUND through the standard SDK error funnel', async () => {
    const { fn } = fakeFetch(apiError(404, 'SNAPSHOT_NOT_FOUND', 'order-book snapshot not found'));

    await expect(
      client(fn).polymarket.fetchOrderBook({
        outcomeId: 'missing',
        since: '2026-08-08T10:00:00.000Z',
      }),
    ).rejects.toMatchObject({
      constructor: NotFoundError,
      status: 404,
      code: 'SNAPSHOT_NOT_FOUND',
      message: 'order-book snapshot not found',
      retryable: false,
    });
  });
});

// The tape UNDER the snapshot series: GET /v1/history/books/events, which had no SDK
// method until now. Its cursor rides in `meta.cursor`, so the lift is what these pin.
describe('fetchBookEvents', () => {
  const snapshot = {
    ts: '2026-08-08T10:00:00.000Z',
    tsVenue: '2026-08-08T09:59:59.900Z',
    seq: '9007199254740993', // beyond Number.MAX_SAFE_INTEGER: proves the string contract
    kind: 'snapshot' as const,
    levels: { bids: [{ price: 0.41, size: 3 }], asks: [{ price: 0.46, size: 5 }] },
  };
  const gap = { ts: '2026-08-08T10:05:00.000Z', seq: '9007199254740994', kind: 'gap' as const };

  it('serializes the required window and lifts meta.cursor onto nextCursor', async () => {
    const { fn, calls } = fakeFetch(
      ok([snapshot, gap], { meta: { truncated: true, cursor: 'events-2' } }),
    );

    const page = await client(fn).fetchBookEvents({
      venue: 'kalshi',
      outcomeId: 'KX-YES',
      since: '2026-08-08T10:00:00.000Z',
      until: new Date('2026-08-08T11:00:00.000Z'),
      limit: 500,
      cursor: 'events-1',
    });

    expect(calls[0]!.method).toBe('GET');
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/history/books/events');
    expect(Object.fromEntries(params)).toEqual({
      venue: 'kalshi',
      outcomeId: 'KX-YES',
      since: '2026-08-08T10:00:00.000Z',
      until: '2026-08-08T11:00:00.000Z',
      limit: '500',
      cursor: 'events-1',
    });
    expect(page.slice()).toEqual([snapshot, gap]);
    // The gap row is kept, not filtered: an incomplete tape must stay visible.
    expect(page[1]!.kind).toBe('gap');
    expect(page.meta).toEqual({ truncated: true, cursor: 'events-2' });
    expect(page.nextCursor).toBe('events-2');
  });

  it('leaves nextCursor unset on the last page, which sends no cursor at all', async () => {
    const { fn } = fakeFetch(ok([snapshot], { meta: { truncated: false } }));

    const page = await client(fn).fetchBookEvents({
      venue: 'polymarket',
      outcomeId: 'token/yes',
      since: '2026-08-08T10:00:00.000Z',
      until: '2026-08-08T11:00:00.000Z',
    });

    expect(page.meta).toEqual({ truncated: false });
    expect(page.nextCursor).toBeUndefined();
  });

  it('maps an uncaptured outcome through the standard typed error funnel', async () => {
    const { fn } = fakeFetch(
      apiError(404, 'MARKET_NOT_FOUND', 'order-book events not found on kalshi: KX-YES'),
    );

    await expect(
      client(fn).fetchBookEvents({
        venue: 'kalshi',
        outcomeId: 'KX-YES',
        since: '2026-08-08T10:00:00.000Z',
        until: '2026-08-08T11:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
