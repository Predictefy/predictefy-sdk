// filter.test.ts — A6 filter verbs + A7 fetchMatches alias request shaping. The filter
// verbs POST the legacy args tuple { args: [items, criteria] } to /api/router/... and
// return the filtered subset; fetchMatches GETs the deprecated alias path. Zero network.
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import type { UnifiedMarket, UnifiedEvent } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_12345';
function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, fetch: fn });
}

const MARKET = { marketId: 'm1', title: 'Fed cut?' } as unknown as UnifiedMarket;
const EVENT = { id: 'e1', title: 'US Election' } as unknown as UnifiedEvent;

describe('A6 filter verbs — request shaping (router-only)', () => {
  it('filterMarkets POSTs { args: [markets, criteria] } to /api/router/filterMarkets', async () => {
    const { fn, calls } = fakeFetch(ok([MARKET]));
    const out = await client(fn).router.filterMarkets([MARKET], { category: 'Economics' });
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/api/router/filterMarkets');
    expect(JSON.parse(call.body!)).toEqual({ args: [[MARKET], { category: 'Economics' }] });
    expect(out).toEqual([MARKET]);
  });

  it('filterMarkets accepts a plain string criteria', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).router.filterMarkets([MARKET], 'fed');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ args: [[MARKET], 'fed'] });
  });

  it('filterEvents POSTs { args: [events, criteria] } to /api/router/filterEvents', async () => {
    const { fn, calls } = fakeFetch(ok([EVENT]));
    const out = await client(fn).router.filterEvents([EVENT], { marketCount: { min: 2 } });
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/api/router/filterEvents');
    expect(JSON.parse(call.body!)).toEqual({ args: [[EVENT], { marketCount: { min: 2 } }] });
    expect(out).toEqual([EVENT]);
  });
});

describe('A7 fetchMatches — deprecated alias of fetchMarketMatches', () => {
  it('GETs /api/router/fetchMatches with the same params + list unwrap', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).router.fetchMatches({ marketId: 'polymarket:m1', minSimilarity: 0.9 });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(calls[0]!.method).toBe('GET');
    expect(path).toBe('/api/router/fetchMatches');
    expect(params.get('marketId')).toBe('polymarket:m1');
    expect(params.get('minSimilarity')).toBe('0.9');
  });

  // 2026-10-05: The deprecated browse alias must carry the same both-leg filter.
  it.each([{ pairVenues: ['kalshi', 'polymarket'] }, { pairVenues: 'kalshi,polymarket' }])(
    'serializes pairVenues in browse mode %j',
    async ({ pairVenues }) => {
      const { fn, calls } = fakeFetch(ok([]));
      await client(fn).router.fetchMatches({ pairVenues, venues: pairVenues });
      const { path, params } = parseUrl(calls[0]!.url);
      expect(calls[0]!.method).toBe('GET');
      expect(path).toBe('/api/router/fetchMatches');
      expect(params.getAll('pairVenues')).toEqual(['kalshi,polymarket']);
      expect(params.get('venues')).toBe('kalshi,polymarket');
      expect(params.has('marketId')).toBe(false);
      expect(params.has('slug')).toBe(false);
    },
  );

  it('omits pairVenues when only venues is given', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).router.fetchMatches({ venues: ['kalshi', 'polymarket'] });
    const { params } = parseUrl(calls[0]!.url);
    expect(params.get('venues')).toBe('kalshi,polymarket');
    expect(params.has('pairVenues')).toBe(false);
  });
});
