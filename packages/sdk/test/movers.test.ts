import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import type { FetchMoversParams, MoverMarket, MoverResponseMeta } from '../src/index.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

describe('publication-backed movers', () => {
  it('serializes the opt-in relative profile and preserves native measured evidence', async () => {
    const mover = {
      outcomeId: 'hash#1',
      window: '24h',
      change: 2,
      unit: 'relative_change',
      profile: 'landing-relative24h-v1',
      referencePrice: 0.2,
      currentPrice: 0.6,
      referenceAtMs: 1,
      currentAtMs: 86_400_001,
      evaluatedAtMs: 86_400_002,
      currentSource: 'tape',
      nativeOutcomeIndex: 1,
    };
    const meta = {
      profile: 'landing-relative24h-v1',
      unit: 'relative_change',
      measuredCoverage: { sxbet: { eligible: 2, measured: 1, unavailable: 1 } },
    };
    const { fn, calls } = fakeFetch(ok([{ marketId: 'sxbet:hash', mover }], { meta }));
    const client = new Predictefy({ apiKey: 'pk_test_movers', fetch: fn });
    const result = await client.router.fetchMovers({
      profile: 'landing-relative24h-v1',
      window: '24h',
      direction: 'gainers',
      venues: ['sxbet'],
      limit: 3,
    });
    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
      profile: 'landing-relative24h-v1',
      window: '24h',
      direction: 'gainers',
      venues: 'sxbet',
      limit: '3',
    });
    expect(result[0]!.mover).toEqual(mover);
    expect(result.meta).toEqual(meta);
  });
  it('fetchMovers_serializes_and_preserves_page_metadata', async () => {
    const market: MoverMarket = {
      marketId: 'kalshi:market',
      title: 'Market',
      // 2026-11-08: no event name in this fixture, so displayTitle equals title.
      displayTitle: 'Market',
      description: '',
      outcomes: [{ outcomeId: 'yes', label: 'Yes', price: 0.4, priceChange7d: -0.1 }],
      volume24h: 150,
      liquidity: null,
      url: 'https://example.test/market',
      asOf: '2026-10-19T12:00:00.000Z',
      createdAt: null,
      eventTitle: null,
      eventSlug: null,
      imageResolved: null,
      imageSource: null,
      // 2026-11-08: required on UnifiedMarket; this fixture has no past close date.
      closeDatePassed: false,
      // 2026-11-07: required on UnifiedMarket; null when the venue states no expected instant.
      expectedResolutionDate: null,
      provenance: { source: 'venue-rest' },
      capabilities: { read: true, trade: false, depth: false, history: true },
      mover: { outcomeId: 'yes', window: '7d', change: -0.1, unit: 'probability_delta' },
    };
    const available = {
      eligible: 12_000,
      evaluated: 12_000,
      withValue: 11_000,
      oldestEvaluatedAtMs: Date.parse('2026-10-19T12:00:00.000Z'),
    };
    const meta: MoverResponseMeta = {
      asOf: '2026-10-19T12:00:00.000Z',
      provenance: { source: 'venue-rest' },
      generation: 2,
      coverage: {
        '1m': { eligible: 0, evaluated: 0, withValue: 0, oldestEvaluatedAtMs: null },
        '5m': available,
        '15m': available,
        '1h': available,
        '6h': available,
        '24h': available,
        '7d': available,
        '30d': available,
      },
      bounded: true,
      resultLimit: 10_000,
      truncated: true,
    };
    const page = {
      limit: 500,
      offset: 0,
      total: 10_000,
      hasMore: true,
      nextCursor: 'generation-2-cursor',
    };
    // Keep the cursor inside page to exercise unwrapList's cursor fallback.
    const { fn, calls } = fakeFetch(ok([market], { meta, page }));
    const client = new Predictefy({ apiKey: 'pk_test_movers', fetch: fn });
    const params: FetchMoversParams = {
      window: '7d',
      direction: 'losers',
      venues: ['kalshi', 'polymarket'],
      volume24hMin: 100,
      volume24hMax: 200,
      liquidityMin: 0,
      priceMin: 0,
      priceMax: 1,
      limit: 500,
      offset: 0,
      snapshotTTL: 0,
    };
    Object.freeze(params.venues);
    Object.freeze(params);

    const result = await client.router.fetchMovers(params);

    const wire = parseUrl(calls[0]!.url);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('GET');
    expect(wire.path).toBe('/api/router/fetchMovers');
    expect(Object.fromEntries(wire.params)).toEqual({
      window: '7d',
      direction: 'losers',
      venues: 'kalshi,polymarket',
      volume24hMin: '100',
      volume24hMax: '200',
      liquidityMin: '0',
      priceMin: '0',
      priceMax: '1',
      limit: '500',
      offset: '0',
      snapshotTTL: '0',
    });
    expect(params).toEqual({
      window: '7d',
      direction: 'losers',
      venues: ['kalshi', 'polymarket'],
      volume24hMin: 100,
      volume24hMax: 200,
      liquidityMin: 0,
      priceMin: 0,
      priceMax: 1,
      limit: 500,
      offset: 0,
      snapshotTTL: 0,
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(market);
    expect(result[0]!.mover.change).toBe(-0.1);
    expect(result.meta).toEqual(meta);
    expect(result.page).toEqual(page);
    expect(result.nextCursor).toBe('generation-2-cursor');
  });

  it.each(['router', 'kalshi'] as const)(
    '%s exposes movers with server defaults',
    async (venue) => {
      const { fn, calls } = fakeFetch(ok([]));
      const client = new Predictefy({ apiKey: 'pk_test_movers', fetch: fn });

      expect(await client[venue].fetchMovers()).toEqual([]);
      const wire = parseUrl(calls[0]!.url);
      expect(wire.path).toBe(`/api/${venue}/fetchMovers`);
      expect(Object.fromEntries(wire.params)).toEqual({});
    },
  );

  it.each(['router', 'kalshi'] as const)(
    '%s propagates MOVERS_UNAVAILABLE without an empty success',
    async (venue) => {
      const { fn, calls } = fakeFetch(
        apiError(503, 'MOVERS_UNAVAILABLE', 'Movers unavailable', { retryable: true }),
      );
      const client = new Predictefy({ apiKey: 'pk_test_movers', fetch: fn });

      await expect(client[venue].fetchMovers({ cursor: 'pinned-cursor' })).rejects.toMatchObject({
        status: 503,
        code: 'MOVERS_UNAVAILABLE',
        retryable: true,
      });
      expect(calls).toHaveLength(1);
      expect(parseUrl(calls[0]!.url).params.get('cursor')).toBe('pinned-cursor');
    },
  );
});

// WHY (2026-11-06): Older servers omit disclosure; clients preserve that absence.
describe('freshness_disclosure', () => {
  it.each(['fresh', 'bounded_stale', undefined] as const)(
    'preserves disclosure or older-server absence (%s)',
    async (freshness) => {
      const disclosure: Pick<MoverResponseMeta, 'freshness' | 'ageSeconds' | 'hardExpiresAt'> =
        freshness === undefined
          ? {}
          : {
              freshness,
              ageSeconds: freshness === 'fresh' ? 1200 : 2520,
              hardExpiresAt: '2026-11-06T19:30:00.000Z',
            };
      const meta = { asOf: '2026-11-06T18:00:00.000Z', ...disclosure };
      for (const verb of ['fetchMovers', 'fetchMarkets'] as const) {
        const { fn } = fakeFetch(ok([], { meta }));
        const client = new Predictefy({ apiKey: 'pk_test_movers', fetch: fn });
        const result =
          verb === 'fetchMovers'
            ? await client.router.fetchMovers()
            : await client.router.fetchMarkets({ sort: 'priceChange24h' });
        const label: 'fresh' | 'bounded_stale' | undefined = result.meta?.freshness;
        const age: number | undefined = result.meta?.ageSeconds;
        const expiry: string | undefined = result.meta?.hardExpiresAt;
        expect(result.meta).toEqual(meta);
        expect(label).toBe(freshness);
        expect(age).toBe(disclosure.ageSeconds);
        expect(expiry).toBe(disclosure.hardExpiresAt);
        if (freshness === undefined) {
          for (const key of ['freshness', 'ageSeconds', 'hardExpiresAt'])
            expect(Object.hasOwn(result.meta!, key)).toBe(false);
        }
      }
    },
  );
});
