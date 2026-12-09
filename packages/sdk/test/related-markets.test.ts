// fetchRelatedMarkets — verified subset/superset related-markets SDK method (client.router).
// Zero network (injected fetch). Asserts the request shape and honest envelope mapping:
// relation is subset/superset, scores are `similarity` never `confidence`, and there is no
// same_event or "arbitrage" framing.
import { describe, it, expect } from '@jest/globals';
import { Predictefy, DEFAULT_BASE_URL } from '../src/index.js';
import type { RelatedMarket, UnifiedMarket } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_related';
const client = (fn: typeof fetch) => new Predictefy({ apiKey: KEY, fetch: fn });

const MARKET: UnifiedMarket = {
  marketId: 'PRES-2024-DEM',
  title: 'Will a Democrat win the 2024 election?',
  description: '',
  outcomes: [],
  volume24h: 0,
  liquidity: 0,
  url: '',
  sourceExchange: 'kalshi',
  status: 'open',
  tags: [],
  resolutionDate: null,
  asOf: '2026-06-30T09:00:00.000Z',
  provenance: { source: 'venue-rest' },
  capabilities: {},
} as unknown as UnifiedMarket;

const CROSS_ROW: RelatedMarket = {
  market: MARKET,
  venue: 'kalshi',
  relation: 'subset',
  eventClusterId: 'ecluster:us',
  similarity: 0.94,
  reasoning: null,
  method: 'manual_seed',
  bestBid: null,
  bestAsk: null,
  label: 'verified outcome implication',
  asOf: '2026-06-30T10:00:00.000Z',
};

describe('router.fetchRelatedMarkets', () => {
  it('GETs /api/router/fetchRelatedMarkets with marketId + category + auth', async () => {
    const { fn, calls } = fakeFetch(
      ok([CROSS_ROW], { page: { limit: 20, offset: 0, total: 1, hasMore: false } }),
    );
    const page = await client(fn).router.fetchRelatedMarkets({
      marketId: 'polymarket:us-election-dem',
      category: 'Politics',
      relation: 'subset',
    });
    const call = calls[0]!;
    expect(call.method).toBe('GET');
    expect(call.url.startsWith(`${DEFAULT_BASE_URL}/api/router/fetchRelatedMarkets`)).toBe(true);
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    const { params } = parseUrl(call.url);
    expect(params.get('marketId')).toBe('polymarket:us-election-dem');
    expect(params.get('category')).toBe('Politics');
    expect(params.get('relation')).toBe('subset');
    // Envelope → PageOf<RelatedMarket>.
    expect(page).toHaveLength(1);
    expect(page[0]!.relation).toBe('subset');
    expect(page[0]!.eventClusterId).toBe('ecluster:us');
    expect(page[0]!.similarity).toBe(0.94);
    expect(page[0]!.reasoning).toBeNull();
    expect(page[0]!.method).toBe('manual_seed');
    expect(page[0]!.bestBid).toBeNull();
    expect(page.page).toEqual({ limit: 20, offset: 0, total: 1, hasMore: false });
    // Honesty: verified implication relation, never same_event/confidence/arbitrage.
    const text = JSON.stringify(page);
    expect(text).not.toMatch(/same_event/i);
    expect(text).not.toMatch(/confidence/i);
    expect(text).not.toMatch(/arbitrage/i);
  });

  it('accepts a marketId string shorthand', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).router.fetchRelatedMarkets('kalshi:PRES-2024-DEM');
    const { params } = parseUrl(calls[0]!.url);
    expect(params.get('marketId')).toBe('kalshi:PRES-2024-DEM');
  });

  it('passes slug lookup through the query', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).router.fetchRelatedMarkets({ slug: 'will-a-dem-win' });
    const { params } = parseUrl(calls[0]!.url);
    expect(params.get('slug')).toBe('will-a-dem-win');
  });
});
