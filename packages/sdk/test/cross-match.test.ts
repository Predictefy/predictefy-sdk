import type { DiscrepancyLeg, MatchedMarketPair, PriceBasis } from '../src/types.js';
// cross-match.test.ts — the router-only cross-match verbs shape exactly the
// /api/router/... surface (paths, query params) and unwrap the list envelope, with
// honest similarity + indicative labels preserved. Zero network (injected fetch).
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import { PlatformUnavailableError, NotFoundError } from '../src/errors.js';
import { fakeFetch, ok, apiError, parseUrl } from './helpers.js';

const KEY = 'pk_test_12345';
function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, fetch: fn });
}

describe('cross-match request shaping (router-only)', () => {
  // 2026-10-05: Both-leg browse filters must preserve CSV and array inputs.
  describe.each(['fetchMarketMatches', 'fetchMatchedMarkets'] as const)(
    '%s pairVenues',
    (method) => {
      it.each([{ pairVenues: ['kalshi', 'polymarket'] }, { pairVenues: 'kalshi,polymarket' }])(
        'serializes browse filters %j alongside venues',
        async ({ pairVenues }) => {
          const { fn, calls } = fakeFetch(ok([]));
          await client(fn).router[method]({ pairVenues, venues: pairVenues });
          const { path, params } = parseUrl(calls[0]!.url);
          expect(calls[0]!.method).toBe('GET');
          expect(path).toBe(`/api/router/${method}`);
          expect(params.getAll('pairVenues')).toEqual(['kalshi,polymarket']);
          expect(params.get('venues')).toBe('kalshi,polymarket');
          expect(params.has('marketId')).toBe(false);
          expect(params.has('slug')).toBe(false);
        },
      );

      it('omits pairVenues when only venues is given', async () => {
        const { fn, calls } = fakeFetch(ok([]));
        await client(fn).router[method]({ venues: ['kalshi', 'polymarket'] });
        const { params } = parseUrl(calls[0]!.url);
        expect(params.get('venues')).toBe('kalshi,polymarket');
        expect(params.has('pairVenues')).toBe(false);
      });
    },
  );

  it('fetchMarketMatches serializes lookup params on /api/router/fetchMarketMatches', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).router.fetchMarketMatches({
      marketId: 'polymarket:m1',
      minSimilarity: 0.9,
      relation: 'subset',
      venues: ['polymarket', 'kalshi'],
      updatedSince: '2026-07-01T12:00:00.000Z',
      sort: 'similarity',
      category: 'politics',
      limit: 5,
    });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(calls[0]!.method).toBe('GET');
    expect(path).toBe('/api/router/fetchMarketMatches');
    expect(params.get('marketId')).toBe('polymarket:m1');
    expect(params.get('minSimilarity')).toBe('0.9');
    expect(params.get('relation')).toBe('subset');
    expect(params.get('venues')).toBe('polymarket,kalshi');
    expect(params.get('updatedSince')).toBe('2026-07-01T12:00:00.000Z');
    expect(params.get('sort')).toBe('similarity');
    expect(params.get('category')).toBe('politics');
    expect(params.get('limit')).toBe('5');
  });

  it('fetchMarketMatches with no params (browse mode) sends no query string', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).router.fetchMarketMatches();
    expect(parseUrl(calls[0]!.url).path).toBe('/api/router/fetchMarketMatches');
    expect(new URL(calls[0]!.url).search).toBe('');
  });

  it('fetchMatchedMarkets serializes minDifference/sort; fetchMatchedPrices hits the alias path', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const c = client(fn);
    await c.router.fetchMatchedMarkets({
      includeUnpricedPairs: true,
      minDifference: 0.05,
      relations: ['identity', 'superset'],
      venue: 'smarkets',
      updatedSince: new Date('2026-07-02T00:00:00.000Z'),
      sort: 'priceDifference',
    });
    await c.router.fetchMatchedPrices({ category: 'crypto', includeUnpricedPairs: true });
    const matched = parseUrl(calls[0]!.url);
    expect(matched.path).toBe('/api/router/fetchMatchedMarkets');
    expect(matched.params.get('includeUnpricedPairs')).toBe('true');
    expect(parseUrl(calls[1]!.url).params.get('includeUnpricedPairs')).toBe('true');
    expect(matched.params.get('minDifference')).toBe('0.05');
    expect(matched.params.get('relations')).toBe('identity,superset');
    expect(matched.params.get('venue')).toBe('smarkets');
    expect(matched.params.get('updatedSince')).toBe('2026-07-02T00:00:00.000Z');
    expect(matched.params.get('sort')).toBe('priceDifference');
    expect(parseUrl(calls[1]!.url).path).toBe('/api/router/fetchMatchedPrices');
    expect(parseUrl(calls[1]!.url).params.get('category')).toBe('crypto');
  });

  it('compareMarketPrices accepts a marketId string shorthand or a {slug} object', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const c = client(fn);
    await c.router.compareMarketPrices('polymarket:m1');
    await c.router.compareMarketPrices({ slug: 'fed-cut-march', live: false, limit: 3 });
    expect(parseUrl(calls[0]!.url).path).toBe('/api/router/compareMarketPrices');
    expect(parseUrl(calls[0]!.url).params.get('marketId')).toBe('polymarket:m1');
    expect(parseUrl(calls[1]!.url).params.get('slug')).toBe('fed-cut-march');
    expect(parseUrl(calls[1]!.url).params.get('live')).toBe('false');
    expect(parseUrl(calls[1]!.url).params.get('limit')).toBe('3');
  });

  it('fetchHedges accepts a marketId string shorthand or a {marketId} object', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const c = client(fn);
    await c.router.fetchHedges('kalshi:k1');
    await c.router.fetchHedges({ marketId: 'kalshi:k2', offset: 10 });
    expect(parseUrl(calls[0]!.url).path).toBe('/api/router/fetchHedges');
    expect(parseUrl(calls[0]!.url).params.get('marketId')).toBe('kalshi:k1');
    expect(parseUrl(calls[1]!.url).params.get('offset')).toBe('10');
  });
});

describe('cross-match envelope + honesty', () => {
  it('fetchMarketMatches unwraps the list envelope with page/meta and honest similarity', async () => {
    const match = {
      market: { marketId: 'kalshi:k1' },
      clusterId: null,
      relation: 'subset',
      similarity: 0.87,
      reasoning: null,
      bestBid: null,
      bestAsk: null,
      asOf: '2026-07-07T00:00:00.000Z',
    };
    const { fn } = fakeFetch(
      ok([match], {
        meta: { asOf: '2026-07-07T00:00:00.000Z', provenance: { source: 'venue-rest' } },
        page: { limit: 20, offset: 0, total: 1, hasMore: false },
      }),
    );
    const matches = await client(fn).router.fetchMarketMatches({ marketId: 'polymarket:m1' });
    expect(matches).toHaveLength(1);
    expect(matches[0]!.similarity).toBe(0.87); // honest similarity, never "confidence"
    expect(matches[0]!.clusterId).toBeNull();
    expect(matches[0]!.relation).toBe('subset');
    expect(matches[0]!.reasoning).toBeNull();
    expect(matches[0]!.bestBid).toBeNull();
    expect(matches.page?.total).toBe(1);
    expect(matches.meta?.asOf).toBe('2026-07-07T00:00:00.000Z');
  });

  it('fetchMatchedMarkets carries the indicative label (never "arbitrage")', async () => {
    const pair = {
      marketA: { marketId: 'polymarket:m1' },
      marketB: { marketId: 'kalshi:k1' },
      venueA: 'polymarket',
      venueB: 'kalshi',
      priceA: 0.4,
      priceB: 0.52,
      priceAAsOf: '2026-07-07T00:00:00.000Z',
      priceBAsOf: '2026-07-07T00:00:01.000Z',
      priceDifference: 0.12,
      clusterId: null,
      relation: 'superset',
      similarity: 0.9,
      reasoning: null,
      label: 'indicative price difference',
      asOf: '2026-07-07T00:00:00.000Z',
    };
    const { fn } = fakeFetch(
      ok([pair], { page: { limit: 20, offset: 0, total: 1, hasMore: false } }),
    );
    const pairs = await client(fn).router.fetchMatchedMarkets();
    expect(pairs[0]!.label).toBe('indicative price difference');
    expect(pairs[0]!.clusterId).toBeNull();
    expect(pairs[0]!.relation).toBe('superset');
    expect(pairs[0]!.reasoning).toBeNull();
    expect(pairs[0]!.priceDifference).toBeCloseTo(0.12);
    expect(pairs[0]!.priceAAsOf).toBe('2026-07-07T00:00:00.000Z');
  });
});

describe('cross-match error mapping', () => {
  it('maps the dark-path 503 MATCHES_UNAVAILABLE to a retryable PlatformUnavailableError', async () => {
    const { fn } = fakeFetch(
      apiError(503, 'MATCHES_UNAVAILABLE', 'cross-match reads are not enabled', {
        retryable: true,
      }),
    );
    await expect(client(fn).router.fetchMarketMatches()).rejects.toMatchObject({
      code: 'MATCHES_UNAVAILABLE',
      retryable: true,
    });
    const { fn: fn2 } = fakeFetch(
      apiError(503, 'MATCHES_UNAVAILABLE', 'cross-match reads are not enabled', {
        retryable: true,
      }),
    );
    await expect(client(fn2).router.fetchMarketMatches()).rejects.toBeInstanceOf(
      PlatformUnavailableError,
    );
  });

  it('maps a MARKET_NOT_FOUND anchor to NotFoundError', async () => {
    const { fn } = fakeFetch(apiError(404, 'MARKET_NOT_FOUND', 'market not found: polymarket:x'));
    await expect(client(fn).router.compareMarketPrices('polymarket:x')).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

type SameBasis<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

it('exposes optional discrepancy and pair basis fields with the existing SDK union', () => {
  const exact: [
    SameBasis<DiscrepancyLeg['priceBasis'], PriceBasis | undefined>,
    SameBasis<MatchedMarketPair['priceBasisA'], PriceBasis | undefined>,
    SameBasis<MatchedMarketPair['priceBasisB'], PriceBasis | undefined>,
  ] = [true, true, true];
  const legacyLeg: Pick<DiscrepancyLeg, 'priceBasis'> = {};
  const legacyPair: Pick<MatchedMarketPair, 'priceBasisA' | 'priceBasisB'> = {};
  const leg: Pick<DiscrepancyLeg, 'priceBasis'> = { priceBasis: 'mid' };
  const pair: Pick<MatchedMarketPair, 'priceBasisA' | 'priceBasisB'> = {
    priceBasisA: 'mid',
    priceBasisB: 'last-trade',
  };
  expect(exact).toEqual([true, true, true]);
  expect(legacyLeg).toEqual({});
  expect(legacyPair).toEqual({});
  expect(leg.priceBasis).toBe('mid');
  expect(pair).toEqual({ priceBasisA: 'mid', priceBasisB: 'last-trade' });
});
