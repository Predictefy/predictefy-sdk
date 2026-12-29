// read-ohlcv-replay-pagination-parity.test.ts: TDD regression suite for W2/W5
// read, OHLCV, history replay, sports, usage, account, and cursor-pagination parity.
import { describe, expect, it } from '@jest/globals';
import {
  NetworkError,
  Predictefy,
  PredictefyError,
  ValidationError,
  type HistoryReplayPage,
  type ReplayEmptyReason,
  type ReplayRow,
  type ReplayTobRow,
} from '../src/index.js';
import { recordCursor } from '../src/cursor.js';
import { isoTimeMs } from '../src/timestamp.js';
import { fakeFetch, jsonResponse, ok, parseUrl } from './helpers.js';

const READS_URL = 'https://reads.parity.test';
const EXEC_URL = 'https://exec.parity.test';
const KEY = 'pk_w2_w5_audit_key';
const SINCE = '2026-01-01T00:00:00.000Z';
const UNTIL = '2026-01-02T00:00:00.000Z';

function makeSdk(fn: typeof fetch): Predictefy {
  return new Predictefy({
    apiKey: KEY,
    baseUrl: READS_URL,
    execBaseUrl: EXEC_URL,
    fetch: fn,
    sleep: async () => {},
  });
}

function ndjsonResponse(lines: unknown[]): Response {
  return new Response(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

const SPORTS_META = {
  asOf: '2026-09-20T12:00:00.000Z',
  degraded: false,
  degradedReason: null,
  engine: { heartbeatAt: '2026-09-20T12:00:00.000Z', lagMs: 0, fixtures: 1, blocks: 1 },
  index: { refreshedAt: '2026-09-20T12:00:00.000Z', fixtures: 1 },
  freshness: { live: 30000, day: 120000, week: 1200000 },
  unplaced: {},
};

describe('W5 history replay parity: emptyReason, RFC 3339 timestamps, and null optional params', () => {
  it.each<ReplayEmptyReason>([
    'venue_dataset_unsupported',
    'no_records_in_window',
    'no_captured_data_in_window',
  ])('preserves cursor footer emptyReason=%s on HistoryReplayPage', async (emptyReason) => {
    const { fn } = fakeFetch(ndjsonResponse([{ k: 'cursor', next: null, rows: 0, emptyReason }]));
    const page: HistoryReplayPage<ReplayTobRow> = await makeSdk(fn).historyReplay({
      venue: 'kalshi',
      outcomeId: 'o-1',
      kind: 'tob',
      since: SINCE,
      until: UNTIL,
    });
    expect(page.rows).toEqual([]);
    expect(page.next).toBeNull();
    expect(page.rowCount).toBe(0);
    expect(page.emptyReason).toBe(emptyReason);
  });

  it('rejects malformed emptyReason values on replay cursor footers', async () => {
    for (const badReason of ['', '   ', 123, null, {}]) {
      const { fn } = fakeFetch(
        ndjsonResponse([{ k: 'cursor', next: null, rows: 0, emptyReason: badReason }]),
      );
      await expect(
        makeSdk(fn).historyReplay({
          venue: 'kalshi',
          outcomeId: 'o-1',
          kind: 'tob',
          since: SINCE,
          until: UNTIL,
        }),
      ).rejects.toMatchObject({
        constructor: NetworkError,
        code: 'INVALID_RESPONSE',
        retryable: false,
      });
    }
  });

  it('accepts RFC 3339 lowercase t separator in isoTimeMs and historyReplay', async () => {
    expect(isoTimeMs('2026-01-01t00:00:00z', false)).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));
    expect(isoTimeMs('2026-01-01t00:00:00Z', true)).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));

    const { fn, calls } = fakeFetch(ndjsonResponse([{ k: 'cursor', next: null, rows: 0 }]));
    const page = await makeSdk(fn).historyReplay({
      venue: 'kalshi',
      outcomeId: 'o-1',
      kind: 'tob',
      since: '2026-01-01t00:00:00Z',
      until: '2026-01-02t00:00:00z',
    });
    expect(page.rowCount).toBe(0);
    expect(Object.hasOwn(page, 'emptyReason')).toBe(false);
    expect(parseUrl(calls[0]!.url).params.get('since')).toBe('2026-01-01t00:00:00Z');
    expect(parseUrl(calls[0]!.url).params.get('until')).toBe('2026-01-02t00:00:00z');
  });

  it('treats null optional replay params as omitted rather than invalid', async () => {
    const { fn, calls } = fakeFetch(ndjsonResponse([{ k: 'cursor', next: null, rows: 0 }]));
    const params = {
      venue: 'kalshi',
      outcomeId: 'o-1',
      kind: 'tob' as const,
      since: SINCE,
      until: UNTIL,
      limit: null,
      marketId: null,
      cursor: null,
      resolution: null,
    };
    const pages: HistoryReplayPage<ReplayRow>[] = [];
    for await (const page of makeSdk(fn).historyReplayPages(params as never)) {
      pages.push(page);
    }
    expect(pages).toHaveLength(1);
    const sent = parseUrl(calls[0]!.url).params;
    expect(sent.has('limit')).toBe(false);
    expect(sent.has('marketId')).toBe(false);
    expect(sent.has('cursor')).toBe(false);
    expect(sent.has('resolution')).toBe(false);
  });
});

describe('W2 sports pagination and envelope parity', () => {
  it('lifts page.nextCursor when top-level nextCursor is absent on sports screen and fixtures', async () => {
    const pageObj = { limit: 2, hasMore: true, nextCursor: 'sports-cur-2' };
    const { fn } = fakeFetch(
      ok([], { meta: SPORTS_META, page: pageObj }),
      ok([], { meta: SPORTS_META, page: pageObj }),
    );
    const sdk = makeSdk(fn);

    const screen = await sdk.fetchSportsScreen();
    const fixtures = await sdk.fetchSportsFixtures();
    expect(screen.nextCursor).toBe('sports-cur-2');
    expect(fixtures.nextCursor).toBe('sports-cur-2');
  });

  it('rejects non-string nextCursor on sports pages instead of stopping pagination silently', async () => {
    for (const body of [
      {
        success: true,
        data: [],
        meta: SPORTS_META,
        page: { limit: 2, hasMore: true, nextCursor: null },
        nextCursor: 123,
      },
      {
        success: true,
        data: [],
        meta: SPORTS_META,
        page: { limit: 2, hasMore: true, nextCursor: {} },
      },
    ]) {
      const { fn } = fakeFetch(jsonResponse(body));
      await expect(makeSdk(fn).fetchSportsScreen()).rejects.toMatchObject({
        constructor: NetworkError,
        code: 'INVALID_RESPONSE',
        retryable: false,
      });
    }
  });

  it('rejects malformed data or meta on single-object sports reads with NetworkError', async () => {
    const badBodies = [
      { success: true, data: null, meta: SPORTS_META },
      { success: true, data: [], meta: SPORTS_META },
      { success: true, data: { sports: [] }, meta: null },
      { success: true, data: { sports: [] } },
    ];
    for (const body of badBodies) {
      await expect(
        makeSdk(fakeFetch(jsonResponse(body)).fn).fetchSportsFacets(),
      ).rejects.toMatchObject({
        constructor: NetworkError,
        code: 'INVALID_RESPONSE',
        retryable: false,
      });
      await expect(
        makeSdk(fakeFetch(jsonResponse(body)).fn).fetchSportsFixture('soccer:epl:1'),
      ).rejects.toMatchObject({
        constructor: NetworkError,
        code: 'INVALID_RESPONSE',
        retryable: false,
      });
      await expect(
        makeSdk(fakeFetch(jsonResponse(body)).fn).fetchFixturePriceHistory({
          fixtureId: 'soccer:epl:1',
        }),
      ).rejects.toMatchObject({
        constructor: NetworkError,
        code: 'INVALID_RESPONSE',
        retryable: false,
      });
    }
  });
});

describe('W2 usage, conditional, and hosted account cursor/envelope parity', () => {
  it('fetchUsage rejects malformed data, page, or non-string nextCursor', async () => {
    const validData = {
      balance: 100,
      period: { startsAt: SINCE, endsAt: UNTIL, requests: 1, credits: 1, breakdown: [] },
      ledger: [],
    };
    const badBodies = [
      { success: true, data: null },
      { success: true, data: [] },
      { success: true, data: validData, page: 'bad' },
      { success: true, data: validData, page: { hasMore: true }, nextCursor: 99 },
      { success: true, data: validData, page: { hasMore: true, nextCursor: {} } },
    ];
    for (const body of badBodies) {
      await expect(makeSdk(fakeFetch(jsonResponse(body)).fn).fetchUsage()).rejects.toMatchObject({
        constructor: NetworkError,
        code: 'INVALID_RESPONSE',
        retryable: false,
      });
    }
  });

  it('listConditionalOrders rejects non-string meta.nextCursor with INVALID_RESPONSE', async () => {
    const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta: { nextCursor: 42 } }));
    await expect(makeSdk(fn).exec.listConditionalOrders()).rejects.toMatchObject({
      constructor: NetworkError,
      code: 'INVALID_RESPONSE',
      retryable: false,
    });
  });

  it('account.fetchPositions lifts page.nextCursor and rejects malformed envelopes or cursors', async () => {
    const { fn } = fakeFetch(
      ok([], { page: { limit: 10, offset: 0, total: 20, hasMore: true, nextCursor: 'acct-2' } }),
    );
    const page = await makeSdk(fn).account.fetchPositions({
      venue: 'polymarket',
      accountId: '0x1111111111111111111111111111111111111111',
    });
    expect(page.nextCursor).toBe('acct-2');

    for (const badBody of [
      { success: true, data: null },
      { success: true, data: {}, nextCursor: 'a' },
      { success: true, data: [], nextCursor: 123 },
      { success: true, data: [], page: { nextCursor: {} } },
      { success: true, data: [], meta: 'bad' },
    ]) {
      await expect(
        makeSdk(fakeFetch(jsonResponse(badBody)).fn).account.fetchPositions({
          venue: 'polymarket',
          accountId: '0x1111111111111111111111111111111111111111',
        }),
      ).rejects.toMatchObject({
        constructor: NetworkError,
        code: 'INVALID_RESPONSE',
        retryable: false,
      });
    }
  });
});

describe('W2 cursor iteration and query array serialization parity', () => {
  it('recordCursor ignores null and undefined without inserting them into seen set', () => {
    const seen = new Set<string>();
    recordCursor(seen, null);
    recordCursor(seen, undefined);
    expect(seen.size).toBe(0);
    recordCursor(seen, 'c1');
    expect(seen.size).toBe(1);
    expect(() => recordCursor(seen, 'c1')).toThrow(PredictefyError);
    try {
      recordCursor(seen, 'c1');
    } catch (err) {
      expect(err).toBeInstanceOf(PredictefyError);
      expect((err as PredictefyError).code).toBe('CURSOR_LOOP');
    }
  });

  it('iterateMarkets and iterateArbitrage ignore null starting cursor without poisoning cursor history', async () => {
    const { fn, calls } = fakeFetch(
      ok([{ marketId: 'm1' }], { nextCursor: 'c2' }),
      ok([{ marketId: 'm2' }]),
      ok([{ clusterId: 'k1' }], { nextCursor: 'a2' }),
      ok([{ clusterId: 'k2' }]),
    );
    const sdk = makeSdk(fn);

    const markets: string[] = [];
    for await (const m of sdk.router.iterateMarkets({ cursor: null } as never)) {
      markets.push(m.marketId);
    }
    const arbs: string[] = [];
    for await (const a of sdk.router.iterateArbitrage({ cursor: null } as never)) {
      arbs.push(a.clusterId);
    }

    expect(markets).toEqual(['m1', 'm2']);
    expect(arbs).toEqual(['k1', 'k2']);
    expect(parseUrl(calls[0]!.url).params.has('cursor')).toBe(false);
    expect(parseUrl(calls[1]!.url).params.get('cursor')).toBe('c2');
    expect(parseUrl(calls[2]!.url).params.has('cursor')).toBe(false);
    expect(parseUrl(calls[3]!.url).params.get('cursor')).toBe('a2');
  });

  it('rejects non-finite numbers and invalid Dates inside array query params before any request', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    const sdk = makeSdk(fn);

    for (const badList of [
      ['kalshi', Number.NaN],
      [Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY],
      [new Date('not-a-date')],
    ]) {
      await expect(
        sdk.router.fetchMarkets({ venues: badList as unknown as string[] }),
      ).rejects.toMatchObject({
        constructor: ValidationError,
        code: 'INVALID_QUERY_PARAM',
        retryable: false,
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('serializes valid Dates inside array query params as ISO strings', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await makeSdk(fn).router.fetchMarkets({
      tags: [new Date('2026-01-01T00:00:00.000Z')] as unknown as string[],
    });
    expect(parseUrl(calls[0]!.url).params.get('tags')).toBe('2026-01-01T00:00:00.000Z');
  });

  it('forwards marketId on fetchBookEvents and exposes emptyReason on fetchOHLCV and fetchTrades', async () => {
    const { fn, calls } = fakeFetch(
      ok([], { meta: { truncated: false } }),
      ok([], { meta: { provenance: 'predictefy-store', emptyReason: 'no_records_in_window' } }),
      ok([], {
        meta: {
          asOf: null,
          provenance: { source: 'archive' },
          coverage: null,
          coverageStatus: 'none',
          emptyReason: 'venue_not_captured',
        },
      }),
    );
    const sdk = makeSdk(fn);

    await sdk.fetchBookEvents({
      venue: 'myriad',
      outcomeId: '0',
      marketId: 'ob:56:mkt-1',
      since: SINCE,
      until: UNTIL,
    });
    expect(parseUrl(calls[0]!.url).params.get('marketId')).toBe('ob:56:mkt-1');

    const candles = await sdk.kalshi.fetchOHLCV({ outcomeId: 'o-1', resolution: '1h' });
    expect(candles.meta?.emptyReason).toBe('no_records_in_window');

    const trades = await sdk.kalshi.fetchTrades({ outcomeId: 'o-1', start: SINCE, end: UNTIL });
    expect(trades.meta?.emptyReason).toBe('venue_not_captured');
  });
});
