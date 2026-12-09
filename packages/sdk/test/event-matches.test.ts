// fetchEventMatches — the cross-venue EVENT matching SDK method. Zero network (injected
// fetch). Asserts the exact request shape (GET /api/router/fetchEventMatches + query) and
// that the honest envelope maps to PageOf<EventMatchResult> — `similarity` never
// `confidence`, and no "arbitrage" framing (event matching is discovery, not a price signal).
import { describe, it, expect, jest } from '@jest/globals';
import { Predictefy, DEFAULT_BASE_URL } from '../src/index.js';
import type { EventMatchResult } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_events';
const client = (fn: typeof fetch) => new Predictefy({ apiKey: KEY, fetch: fn });

const BROWSE_ROW: EventMatchResult = {
  // 2026-10-05: The required pair label must not infer a market verdict for an event.
  matchQuality: {
    verdict: 'not_judged',
    judgedAt: null,
    confidence: null,
    differenceKinds: [],
    vetoes: [],
  },
  event: {
    venue: 'kalshi',
    eventId: 'PRES-2024',
    eventPk: 'kalshi:PRES-2024',
    title: '2024 Presidential Election',
    marketCount: 4,
  },
  sourceEvent: {
    venue: 'polymarket',
    eventId: 'us-election',
    eventPk: 'polymarket:us-election',
    title: 'US Presidential Election 2024',
    marketCount: 6,
  },
  clusterId: 'ecluster:us',
  similarity: 0.94,
  reasoning: null,
  asOf: '2026-06-30T10:00:00.000Z',
};

describe('fetchEventMatches', () => {
  it('browse mode: GETs /api/router/fetchEventMatches with query filters + auth', async () => {
    const { fn, calls } = fakeFetch(
      ok([BROWSE_ROW], { page: { limit: 20, offset: 0, total: 1, hasMore: false } }),
    );
    const page = await client(fn).router.fetchEventMatches({
      minSimilarity: 0.8,
      category: 'Politics',
    });
    const call = calls[0]!;
    expect(call.method).toBe('GET');
    expect(call.url.startsWith(`${DEFAULT_BASE_URL}/api/router/fetchEventMatches`)).toBe(true);
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    const { params } = parseUrl(call.url);
    expect(params.get('minSimilarity')).toBe('0.8');
    expect(params.get('category')).toBe('Politics');
    // Envelope → PageOf<EventMatchResult>: data + pagination surfaced.
    expect(page).toHaveLength(1);
    expect(page[0]!.clusterId).toBe('ecluster:us');
    expect(page[0]!.similarity).toBe(0.94);
    expect(page[0]!.reasoning).toBeNull();
    expect(page.page).toEqual({ limit: 20, offset: 0, total: 1, hasMore: false });
    // 2026-10-05: Judge confidence is nested; it must not rename discovery similarity.
    expect(page[0]).not.toHaveProperty('confidence');
    expect(page[0]!.matchQuality).toEqual(BROWSE_ROW.matchQuality);
    // 2026-10-05 (lead): scan the whole body as before, minus the nested judge block only.
    const withoutQuality = Array.from(page, (row) => {
      const copy: Record<string, unknown> = { ...row };
      delete copy.matchQuality;
      return copy;
    });
    expect(JSON.stringify(withoutQuality)).not.toMatch(/confidence/i);
    const text = JSON.stringify(page);
    expect(text).not.toMatch(/arbitrage/i);
  });

  it('lookup mode: passes the canonical eventId through the query', async () => {
    const { fn, calls } = fakeFetch(ok([{ ...BROWSE_ROW, sourceEvent: undefined }]));
    await client(fn).router.fetchEventMatches({ eventId: 'polymarket:us-election' });
    const { params } = parseUrl(calls[0]!.url);
    expect(params.get('eventId')).toBe('polymarket:us-election');
  });

  it('defaults to browse mode with no params (empty query)', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    const page = await client(fn).router.fetchEventMatches();
    expect(page).toEqual([]);
    expect(calls[0]!.url.startsWith(`${DEFAULT_BASE_URL}/api/router/fetchEventMatches`)).toBe(true);
  });

  it('keeps the deprecated top-level alias delegating to router.fetchEventMatches', async () => {
    const { fn } = fakeFetch(ok([BROWSE_ROW]));
    const c = client(fn);
    const delegate = jest.spyOn(c.router, 'fetchEventMatches');
    const params = { eventId: 'polymarket:us-election' };

    const page = await c.fetchEventMatches(params);

    expect(delegate).toHaveBeenCalledTimes(1);
    expect(delegate).toHaveBeenCalledWith(params);
    expect(page[0]).toEqual(BROWSE_ROW);
  });
});
