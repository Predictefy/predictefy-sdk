// local-filter.test.ts: the MCP 5c range filters. 2026-10-16: the hosted
// POST /api/router/filterMarkets|filterEvents route is a "bulk" entitlement, so a Free API key
// gets a 403 and every MCP tool that filtered through it failed. The tools now filter in-process.
// 2026-10-29: price and priceChange24h go to the SERVER
// (priceMin/priceMax, priceChange24hMin). The seven windows the API lacks keep a bounded
// local page walk that reports meta.localFilter honestly. RED SUITE: neither behavior
// exists yet. The rig below injects a fake API whose filter paths THROW IF CALLED.
import { describe, it, expect, afterEach, beforeEach, jest } from '@jest/globals';
import {
  callTool,
  connect as connectServer,
  jsonResponse,
  ok,
  parseUrl,
  type FetchCall,
  type Rig,
} from './helpers.js';

/** A fake API that answers catalog reads with one canned page and refuses filter-route talk. */
function guardedApi(
  page: unknown,
  pageMeta?: Record<string, unknown>,
): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal,
    });
    if (url.includes('/filterMarkets') || url.includes('/filterEvents')) {
      throw new Error(`the hosted bulk filter route is forbidden for this client: ${url}`);
    }
    return jsonResponse({
      success: true,
      data: page,
      ...(pageMeta === undefined ? {} : { page: pageMeta }),
    });
  };
  return { fn, calls };
}

/** The walk's three bounds, pinned by the authority's rev 2 ruling (2026-10-29). */
const SCAN_CAP = { maxPages: 10, maxRows: 1_000, maxElapsedMs: 8_000 };

interface CannedPage {
  rows: unknown[];
  total: number | null;
  hasMore: boolean;
}

/** A paged fake API: the walk sets offset and limit, the maker returns that page. */
function walkApi(makePage: (offset: number, limit: number) => CannedPage): {
  fn: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal,
    });
    if (url.includes('/filterMarkets') || url.includes('/filterEvents')) {
      throw new Error(`the hosted bulk filter route is forbidden for this client: ${url}`);
    }
    const { params } = parseUrl(url);
    const offset = Number(params.get('offset') ?? '0');
    const limit = Number(params.get('limit') ?? '20');
    const page = makePage(offset, limit);
    return ok(page.rows, { page: { limit, offset, total: page.total, hasMore: page.hasMore } });
  };
  return { fn, calls };
}

/** A market row the local predicate can read: a yes side with an optional 1h delta. */
function marketRow(
  marketId: string,
  change1h: number | null,
  padding = 0,
): Record<string, unknown> {
  return {
    marketId,
    venue: 'polymarket',
    title: padding > 0 ? 'x'.repeat(padding) : `market ${marketId}`,
    yes: { price: 0.5, ...(change1h === null ? {} : { priceChange1h: change1h }) },
  };
}

interface WalkPayload {
  data: Array<{ marketId: string }>;
  page: { total: number | null; returned?: number };
  meta: {
    localFilter: {
      scope: string;
      pagesScanned: number;
      rowsScanned: number;
      matched: number;
      unfilteredTotal: number | null;
      exhausted: boolean;
      scanCap: typeof SCAN_CAP;
      elapsedMs: number;
    };
  };
}

let rig: Rig | undefined;
afterEach(async () => {
  // A failed assertion must never leak fake timers into the next test.
  jest.useRealTimers();
  await rig?.close();
  rig = undefined;
});

describe('screen/search filter locally over the fetched page', () => {
  // Three rows: in range, below range, and one with no yes outcome at all (never a match).
  // 2026-10-29: priceChange24h is added so a server-forwarding
  // regression is visible as well as a page-local one.
  const page = [
    {
      marketId: 'mk-in',
      venue: 'polymarket',
      yes: { price: 0.65, priceChange1h: 0.05, priceChange24h: 0.9 },
    },
    {
      marketId: 'mk-below',
      venue: 'polymarket',
      yes: { price: 0.2, priceChange1h: 0.5, priceChange24h: 0.01 },
    },
    { marketId: 'mk-no-side', venue: 'polymarket', no: { price: 0.4 } },
  ];

  // priceMin/priceMax filter stored binary yes_price on the server, so price(yes) runs
  // server-side without a walk. priceChange24hMin uses selectRepresentativeOutcome (which
  // picks the highest-priced leg on >2-outcome markets), so priceChange24h(yes) may pre-filter
  // with priceChange24hMin on movers-compatible queries but ALWAYS verifies locally too.
  describe.each(['search_markets', 'screen_markets'])(
    '%s maps 5c filters honestly to server and local verification',
    (toolName) => {
      it('forwards price(yes) to priceMin/priceMax without filtering locally', async () => {
        const api = guardedApi(page);
        rig = await connectServer([], { fetch: api.fn, enableTrade: false });
        const { json, isError } = await callTool(rig.client, toolName, {
          venue: 'polymarket',
          price: { outcome: 'yes', min: 0.6, max: 0.7 },
        });
        expect(isError).toBe(false);
        expect(api.calls).toHaveLength(1);
        const { path, params } = parseUrl(api.calls[0]!.url);
        expect(path).toBe('/api/polymarket/fetchMarkets');
        expect(params.get('priceMin')).toBe('0.6');
        expect(params.get('priceMax')).toBe('0.7');
        const payload = json as {
          data: Array<{ marketId: string }>;
          meta?: { localFilter?: unknown };
        };
        expect(payload.data.map((m) => m.marketId)).toEqual(['mk-in', 'mk-below', 'mk-no-side']);
        expect(payload.meta?.localFilter).toBeUndefined();
      });

      it('forwards priceChange24h(yes) as a movers pre-filter and still enforces literal YES locally', async () => {
        const api = guardedApi(page);
        rig = await connectServer([], { fetch: api.fn, enableTrade: false });
        const { json, isError } = await callTool(rig.client, toolName, {
          venue: 'polymarket',
          priceChange24h: { outcome: 'yes', min: 0.5 },
        });
        expect(isError).toBe(false);
        expect(api.calls).toHaveLength(1);
        const { path, params } = parseUrl(api.calls[0]!.url);
        expect(path).toBe('/api/polymarket/fetchMarkets');
        expect(params.get('priceChange24hMin')).toBe('0.5');
        const payload = json as {
          data: Array<{ marketId: string }>;
          meta?: { localFilter?: { scope?: string } };
        };
        // Only mk-in carries a literal yes outcome with priceChange24h >= 0.5.
        expect(payload.data.map((m) => m.marketId)).toEqual(['mk-in']);
        expect(payload.meta?.localFilter?.scope).toBe('page-walk');
      });
    },
  );

  it('search_markets serves a priceChange window without any filter-route call', async () => {
    // 2026-10-29: page metadata tells the walk the set is done.
    const api = guardedApi(page, { limit: 20, offset: 0, total: 3, hasMore: false });
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'search_markets', {
      query: 'fed',
      priceChange1h: { outcome: 'yes', min: 0.01 },
    });
    expect(isError).toBe(false);
    const payload = json as { data: Array<{ marketId: string }> };
    // mk-below carries priceChange1h 0.5 and matches; mk-no-side has no yes side, so it never
    // matches (an absent window is unknown, never zero).
    expect(payload.data.map((m) => m.marketId).sort()).toEqual(['mk-below', 'mk-in']);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.url).toContain('/api/router/fetchMarkets');
  });

  it('a filtered screen keeps the page meta and never fetches twice', async () => {
    const api = guardedApi([{ marketId: 'mk-in', yes: { price: 0.5 } }]);
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { isError } = await callTool(rig.client, 'screen_markets', {
      price: { outcome: 'yes', min: 0.4 },
    });
    expect(isError).toBe(false);
    expect(api.calls).toHaveLength(1);
  });

  // 2026-10-29: the server bounds are YES-side only, so a filter
  // for another outcome side must stay in the walk instead of being applied to the wrong side.
  it('walks pages for a price side the server bounds cannot express', async () => {
    const api = guardedApi(
      [
        { marketId: 'mk-no-in', venue: 'polymarket', no: { price: 0.65 } },
        { marketId: 'mk-no-out', venue: 'polymarket', no: { price: 0.2 } },
        { marketId: 'mk-yes', venue: 'polymarket', yes: { price: 0.65 } },
      ],
      { limit: 20, offset: 0, total: 3, hasMore: false },
    );
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'search_markets', {
      venue: 'polymarket',
      price: { outcome: 'no', min: 0.6, max: 0.7 },
    });
    expect(isError).toBe(false);
    expect(api.calls).toHaveLength(1);
    // The server got no yes-price bound at all; the walk applied the no side itself.
    const { params } = parseUrl(api.calls[0]!.url);
    expect(params.has('priceMin')).toBe(false);
    expect(params.has('priceMax')).toBe(false);
    const payload = json as {
      data: Array<{ marketId: string }>;
      meta: { localFilter?: { scope?: string } };
    };
    expect(payload.data.map((m) => m.marketId)).toEqual(['mk-no-in']);
    expect(payload.meta.localFilter?.scope).toBe('page-walk');
  });

  // 2026-10-29: the route has a 24h minimum only, so a maximum
  // bound stays in the walk rather than being dropped on the way to the server.
  it('walks pages for a 24h maximum the server does not have', async () => {
    const api = guardedApi(
      [
        { marketId: 'mk-in', venue: 'polymarket', yes: { price: 0.5, priceChange24h: 0.2 } },
        { marketId: 'mk-high', venue: 'polymarket', yes: { price: 0.5, priceChange24h: 0.9 } },
      ],
      { limit: 20, offset: 0, total: 2, hasMore: false },
    );
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'screen_markets', {
      venue: 'polymarket',
      priceChange24h: { outcome: 'yes', min: 0.1, max: 0.5 },
    });
    expect(isError).toBe(false);
    expect(api.calls).toHaveLength(1);
    expect(parseUrl(api.calls[0]!.url).params.has('priceChange24hMin')).toBe(false);
    const payload = json as {
      data: Array<{ marketId: string }>;
      meta: { localFilter?: { scope?: string } };
    };
    expect(payload.data.map((m) => m.marketId)).toEqual(['mk-in']);
    expect(payload.meta.localFilter?.scope).toBe('page-walk');
  });

  // 2026-10-29: both forms are inclusive bounds, so the tighter
  // one reaches the wire and neither bound is weakened or dropped.
  it('tightens an explicit priceMin with the yes price minimum', async () => {
    const api = guardedApi([]);
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { isError } = await callTool(rig.client, 'search_markets', {
      venue: 'polymarket',
      priceMin: 0.7,
      price: { outcome: 'yes', min: 0.6, max: 0.9 },
    });
    expect(isError).toBe(false);
    const { params } = parseUrl(api.calls[0]!.url);
    expect(params.get('priceMin')).toBe('0.7');
    expect(params.get('priceMax')).toBe('0.9');
  });
});

// 2026-10-29: the seven windows the API lacks walk pages under
// three bounds (10 pages, 1,000 rows, 8,000 ms). The fake clock freezes wall time so each
// meta.localFilter value below is exact; only the time-cap test advances it.
describe('bounded page walk for the windows the API lacks', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-29T00:00:00Z'));
  });

  const walkArgs = {
    venue: 'polymarket',
    query: 'fed',
    priceChange1h: { outcome: 'yes', min: 0.5 },
  };

  it('stops at the requested match count and reports exact localFilter values', async () => {
    const pages: Record<number, CannedPage> = {
      0: { rows: [marketRow('a', 0.01)], total: 4, hasMore: true },
      1: { rows: [marketRow('b', null)], total: 4, hasMore: true },
      2: { rows: [marketRow('c', 0.9)], total: 4, hasMore: true },
    };
    const api = walkApi((offset) => {
      const page = pages[offset];
      if (page === undefined) throw new Error(`walkApi: no page at offset ${offset}`);
      return page;
    });
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'search_markets', {
      ...walkArgs,
      limit: 1,
    });
    expect(isError).toBe(false);
    const payload = json as WalkPayload;
    expect(payload.data.map((m) => m.marketId)).toEqual(['c']);
    // Contiguous offsets: the walk never skips a page.
    expect(api.calls.map((call) => parseUrl(call.url).params.get('offset'))).toEqual([
      '0',
      '1',
      '2',
    ]);
    // page.total stays the API's UNFILTERED total; the match count is never reported as it.
    expect(payload.page.total).toBe(4);
    expect(payload.page.returned).toBe(1);
    expect(payload.meta).toEqual({
      localFilter: {
        scope: 'page-walk',
        pagesScanned: 3,
        rowsScanned: 3,
        matched: 1,
        unfilteredTotal: 4,
        exhausted: false,
        scanCap: SCAN_CAP,
        elapsedMs: 0,
      },
    });
  });

  it('reports exhausted when the final page is reached', async () => {
    const api = walkApi((offset) => {
      if (offset !== 0) throw new Error(`walkApi: no page at offset ${offset}`);
      return { rows: [marketRow('m1', 0.9), marketRow('m2', 0.01)], total: 2, hasMore: false };
    });
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'screen_markets', {
      ...walkArgs,
      limit: 5,
    });
    expect(isError).toBe(false);
    const payload = json as WalkPayload;
    expect(payload.data.map((m) => m.marketId)).toEqual(['m1']);
    expect(payload.page.total).toBe(2);
    expect(payload.page.returned).toBe(1);
    expect(payload.meta.localFilter).toEqual({
      scope: 'page-walk',
      pagesScanned: 1,
      rowsScanned: 2,
      matched: 1,
      unfilteredTotal: 2,
      exhausted: true,
      scanCap: SCAN_CAP,
      elapsedMs: 0,
    });
  });

  it('stops at the 10-page scan cap', async () => {
    const api = walkApi((offset) => ({
      rows: [marketRow(`m${offset}`, 0.01)],
      total: 1000,
      hasMore: true,
    }));
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'search_markets', {
      ...walkArgs,
      limit: 5,
    });
    expect(isError).toBe(false);
    const payload = json as WalkPayload;
    expect(payload.data).toEqual([]);
    // Exactly ten upstream pages: the cap stops the walk, it does not overshoot.
    expect(api.calls).toHaveLength(10);
    expect(payload.meta.localFilter).toEqual({
      scope: 'page-walk',
      pagesScanned: 10,
      rowsScanned: 10,
      matched: 0,
      unfilteredTotal: 1000,
      exhausted: false,
      scanCap: SCAN_CAP,
      elapsedMs: 0,
    });
  });

  it('stops at the 1,000-row scan cap', async () => {
    // The mock serves 600 rows per page whatever the requested page size, so the row cap
    // binds before the page cap and the second page contributes only 400 scanned rows.
    const api = walkApi((offset) => ({
      rows: Array.from({ length: 600 }, (_, i) => marketRow(`m${offset + i}`, 0.01)),
      total: 5000,
      hasMore: true,
    }));
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'search_markets', {
      ...walkArgs,
      limit: 10,
    });
    expect(isError).toBe(false);
    const payload = json as WalkPayload;
    expect(payload.data).toEqual([]);
    expect(api.calls).toHaveLength(2);
    expect(payload.meta.localFilter).toEqual({
      scope: 'page-walk',
      pagesScanned: 2,
      rowsScanned: 1000,
      matched: 0,
      unfilteredTotal: 5000,
      exhausted: false,
      scanCap: SCAN_CAP,
      elapsedMs: 0,
    });
  });

  it('stops at the 8,000 ms wall-clock cap', async () => {
    // 3,000 ms per upstream page: pages 1 to 3 finish inside 8,000 ms; page 4 never starts.
    const api = walkApi((offset) => {
      jest.advanceTimersByTime(3_000);
      return { rows: [marketRow(`m${offset}`, 0.01)], total: 1000, hasMore: true };
    });
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'screen_markets', {
      ...walkArgs,
      limit: 5,
    });
    expect(isError).toBe(false);
    const payload = json as WalkPayload;
    expect(payload.data).toEqual([]);
    expect(api.calls).toHaveLength(3);
    expect(payload.meta.localFilter).toEqual({
      scope: 'page-walk',
      pagesScanned: 3,
      rowsScanned: 3,
      matched: 0,
      unfilteredTotal: 1000,
      exhausted: false,
      scanCap: SCAN_CAP,
      elapsedMs: 9_000,
    });
  });

  it('de-duplicates rows by venue and market id across overlapping pages', async () => {
    const pages: Record<number, CannedPage> = {
      0: { rows: [marketRow('x', 0.9)], total: 5, hasMore: true },
      1: { rows: [marketRow('x', 0.9), marketRow('y', 0.9)], total: 5, hasMore: true },
    };
    const api = walkApi((offset) => {
      const page = pages[offset];
      if (page === undefined) throw new Error(`walkApi: no page at offset ${offset}`);
      return page;
    });
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'search_markets', {
      ...walkArgs,
      limit: 2,
    });
    expect(isError).toBe(false);
    const payload = json as WalkPayload;
    expect(payload.data.map((m) => m.marketId)).toEqual(['x', 'y']);
    expect(payload.meta.localFilter).toEqual({
      scope: 'page-walk',
      pagesScanned: 2,
      rowsScanned: 3,
      matched: 2,
      unfilteredTotal: 5,
      exhausted: false,
      scanCap: SCAN_CAP,
      elapsedMs: 0,
    });
  });

  it('serves an oversized walk under the 50 KB budget through the class 01 path', async () => {
    // 20 matching rows of about 4 KB each: the first walk serializes over 50,000 bytes, so the
    // class 01 helper refetches the walk with a smaller limit and marks the reduction.
    const all = Array.from({ length: 20 }, (_, i) => marketRow(`m${i}`, 0.9, 4_000));
    const api = walkApi((offset, limit) => ({
      rows: all.slice(offset, offset + limit),
      total: all.length,
      hasMore: offset + limit < all.length,
    }));
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { text, isError } = await callTool(rig.client, 'screen_markets', {
      ...walkArgs,
      limit: 20,
    });
    expect(isError).toBe(false);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(50_000);
    const payload = JSON.parse(text) as WalkPayload & {
      truncated?: boolean;
      truncatedNote?: string;
      page: {
        total: number | null;
        limitReduced?: { requested: number; served: number; reason: string; note?: string };
      };
    };
    expect(payload.truncated).toBe(true);
    expect(payload.data.length).toBeGreaterThan(0);
    expect(payload.data.length).toBeLessThan(20);
    // The class 01 reduced-page marks, not a silent slice.
    expect(payload.page.limitReduced?.requested).toBe(20);
    expect(payload.page.limitReduced?.served).toBe(payload.data.length);
    expect(payload.page.limitReduced?.reason).toBe('response_budget');
    // The continuation sentence is class 01's wording; the walk only has to carry it.
    expect(typeof payload.page.limitReduced?.note).toBe('string');
    // Today's truncation note shape stays byte-identical (authority rev 2).
    expect(payload.truncatedNote).toMatch(
      /^showing \d+ of 20 items \(50000-byte response budget\)$/,
    );
    expect(payload.page.total).toBe(20);
    expect(payload.meta.localFilter.matched).toBe(payload.data.length);
    // One walk, one budget refetch.
    expect(api.calls).toHaveLength(2);
  });

  // 2026-10-29: a reduced walk continues at its own
  // page.resumeOffset, and resuming there resumes the SCAN, so no match is skipped or repeated.
  it('names page.resumeOffset on a reduced walk and resumes the scan without a gap', async () => {
    // 240 rows: every even index matches, each row about 4 KB. A walk page holds 100 rows, so
    // a 30-match target stops with rows unscanned and page.hasMore true.
    const all = Array.from({ length: 240 }, (_, i) =>
      marketRow(`m${i}`, i % 2 === 0 ? 0.9 : 0.01, 4_000),
    );
    const api = walkApi((offset, limit) => ({
      rows: all.slice(offset, offset + limit),
      total: all.length,
      hasMore: offset + limit < all.length,
    }));
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const first = await callTool(rig.client, 'search_markets', { ...walkArgs, limit: 30 });
    expect(first.isError).toBe(false);
    const payload = first.json as WalkPayload & {
      truncated?: boolean;
      page: {
        total: number | null;
        resumeOffset?: number;
        limitReduced?: { served: number; note?: string };
      };
    };
    const served = payload.data.length;
    expect(payload.truncated).toBe(true);
    expect(served).toBeGreaterThan(0);
    expect(served).toBeLessThan(30);
    // The note names the key the walk actually continues with.
    expect(payload.page.limitReduced?.note).toBe(
      'page.resumeOffset continues after the last row shown',
    );
    // The resume position is the row after the last match EXAMINED, not a match count.
    expect(payload.meta.localFilter.exhausted).toBe(false);
    expect(payload.page.resumeOffset).toBe(served * 2 - 1);
    const firstIds = payload.data.map((m) => m.marketId);
    expect(firstIds).toEqual(Array.from({ length: served }, (_, i) => `m${i * 2}`));
    // Resume at the offset the note names, with the same filters.
    const second = await callTool(rig.client, 'screen_markets', {
      ...walkArgs,
      limit: 5,
      offset: payload.page.resumeOffset,
    });
    expect(second.isError).toBe(false);
    const resumedIds = (second.json as WalkPayload).data.map((m) => m.marketId);
    expect(resumedIds).toEqual(Array.from({ length: 5 }, (_, i) => `m${(served + i) * 2}`));
    // No gap and no duplicate: the two answers are consecutive matches of the catalog.
    const ids = [...firstIds, ...resumedIds];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(Array.from({ length: served + 5 }, (_, i) => `m${i * 2}`));
    // The resumed walk's first upstream request starts exactly at the resume offset.
    const resumedOffsets = api.calls
      .slice(2)
      .map((call) => parseUrl(call.url).params.get('offset'));
    expect(resumedOffsets[0]).toBe(String(payload.page.resumeOffset));
  });

  // 2026-10-29: when the tool deadline blocks the budget
  // refetch, the withheld page must never carry the walk's inherited resumeOffset, because
  // following it would skip the matches the fallback dropped.
  it('withholds a walk page without an inherited resumeOffset when the refetch is blocked', async () => {
    const all = Array.from({ length: 240 }, (_, i) =>
      marketRow(`m${i}`, i % 2 === 0 ? 0.9 : 0.01, 4_000),
    );
    const api = walkApi((offset, limit) => {
      // 14 s for the first page: nothing of the 15 s tool budget is left for a refetch.
      jest.advanceTimersByTime(14_000);
      return {
        rows: all.slice(offset, offset + limit),
        total: all.length,
        hasMore: offset + limit < all.length,
      };
    });
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'search_markets', {
      ...walkArgs,
      limit: 20,
    });
    expect(isError).toBe(false);
    const payload = json as WalkPayload & {
      truncated?: boolean;
      cursorWithheld?: string;
      page: {
        total: number | null;
        hasMore?: boolean;
        restartRequired?: boolean;
        resumeOffset?: number;
        limitReduced?: { note?: string };
      };
    };
    expect(payload.truncated).toBe(true);
    expect(payload.data.length).toBeGreaterThan(0);
    expect(payload.data.length).toBeLessThan(20);
    // The walk itself stopped with rows unscanned, so it held a resumeOffset of its own.
    expect(payload.meta.localFilter.exhausted).toBe(false);
    // The withheld page restarts, and never inherits that offset.
    expect(payload.page.restartRequired).toBe(true);
    expect('resumeOffset' in payload.page).toBe(false);
    expect(payload.page.hasMore).toBe(true);
    expect(typeof payload.cursorWithheld).toBe('string');
    expect(payload.page.limitReduced?.note).toBe(
      'no continuation: page.restartRequired is true, so repeat the page',
    );
    // No refetch ran: one upstream page only.
    expect(api.calls).toHaveLength(1);
  });

  // 2026-10-29: the match limit breaks the
  // scan inside the catalog's last page, so its later rows are unexamined and stay resumable.
  it('keeps a resumeOffset when the match limit cuts the catalog last page', async () => {
    const all = [
      marketRow('m0', 0.9),
      marketRow('m1', 0.01),
      marketRow('m2', 0.9),
      marketRow('m3', 0.9),
      marketRow('m4', 0.01),
      marketRow('m5', 0.9),
    ];
    // Six rows fit one page, so the page reports hasMore false after the first fetch.
    const api = walkApi((offset, limit) => ({
      rows: all.slice(offset, offset + limit),
      total: all.length,
      hasMore: offset + limit < all.length,
    }));
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const first = await callTool(rig.client, 'search_markets', { ...walkArgs, limit: 2 });
    expect(first.isError).toBe(false);
    const payload = first.json as WalkPayload & {
      page: { total: number | null; hasMore?: boolean; resumeOffset?: number };
    };
    // The catalog's last page, but rows m3 to m5 were never examined.
    expect(payload.data.map((m) => m.marketId)).toEqual(['m0', 'm2']);
    expect(payload.meta.localFilter.exhausted).toBe(false);
    expect(payload.page.hasMore).toBe(true);
    expect(payload.page.resumeOffset).toBe(3);
    // Resume at the first unexamined row; the tail holds the next matching rows.
    const second = await callTool(rig.client, 'search_markets', {
      ...walkArgs,
      limit: 2,
      offset: payload.page.resumeOffset,
    });
    expect(second.isError).toBe(false);
    const resumed = second.json as WalkPayload & { page: { hasMore?: boolean } };
    expect(resumed.data.map((m) => m.marketId)).toEqual(['m3', 'm5']);
    expect(resumed.page.hasMore).toBe(false);
    // No gap and no duplicate: together they are the catalog's matching rows in order.
    const ids = [...payload.data, ...resumed.data].map((m) => m.marketId);
    expect(ids).toEqual(['m0', 'm2', 'm3', 'm5']);
    expect(new Set(ids).size).toBe(ids.length);
    // The resumed walk's first upstream request starts at the resume offset.
    expect(parseUrl(api.calls[1]!.url).params.get('offset')).toBe('3');
  });

  // 2026-10-29: the 1,000-row cap truncates
  // the catalog's last page here; the rows past the cap stay reachable through resumeOffset.
  it('keeps a resumeOffset when the row cap cuts the catalog last page', async () => {
    const matches = new Set([10, 20, 30, 1_010, 1_020, 1_030]);
    const all = Array.from({ length: 1_100 }, (_, i) =>
      marketRow(`m${i}`, matches.has(i) ? 0.9 : 0.01),
    );
    // The API ignores the page size and serves the whole tail, so the 1,000-row scan cap
    // truncates this final page after 1,000 of its 1,100 rows.
    const api = walkApi((offset) => ({
      rows: all.slice(offset),
      total: all.length,
      hasMore: false,
    }));
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const first = await callTool(rig.client, 'search_markets', { ...walkArgs, limit: 5 });
    expect(first.isError).toBe(false);
    const payload = first.json as WalkPayload & {
      page: { total: number | null; hasMore?: boolean; resumeOffset?: number };
    };
    expect(payload.data.map((m) => m.marketId)).toEqual(['m10', 'm20', 'm30']);
    expect(payload.meta.localFilter.rowsScanned).toBe(1_000);
    expect(payload.meta.localFilter.exhausted).toBe(false);
    expect(payload.page.hasMore).toBe(true);
    expect(payload.page.resumeOffset).toBe(1_000);
    // Resume at the first row the cap left unexamined.
    const second = await callTool(rig.client, 'search_markets', {
      ...walkArgs,
      limit: 5,
      offset: payload.page.resumeOffset,
    });
    expect(second.isError).toBe(false);
    const resumed = second.json as WalkPayload & { page: { hasMore?: boolean } };
    expect(resumed.data.map((m) => m.marketId)).toEqual(['m1010', 'm1020', 'm1030']);
    expect(resumed.page.hasMore).toBe(false);
    // No gap and no duplicate: together they are the catalog's matching rows in order.
    const ids = [...payload.data, ...resumed.data].map((m) => m.marketId);
    expect(ids).toEqual(['m10', 'm20', 'm30', 'm1010', 'm1020', 'm1030']);
    expect(new Set(ids).size).toBe(ids.length);
    // The resumed walk's first upstream request starts at the resume offset.
    expect(parseUrl(api.calls[1]!.url).params.get('offset')).toBe('1000');
  });
});

describe('filter_catalog filters caller rows with zero network', () => {
  it('filters markets in-process and reports filteredFrom', async () => {
    const api = guardedApi([]);
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'filter_catalog', {
      kind: 'markets',
      items: [
        { marketId: 'mk-fed', title: 'Will the Fed cut rates?' },
        { marketId: 'mk-btc', title: 'Will BTC top 100k?' },
      ],
      criteria: 'fed',
    });
    expect(isError).toBe(false);
    const payload = json as { data: Array<{ marketId: string }>; filteredFrom: number };
    expect(payload.data.map((m) => m.marketId)).toEqual(['mk-fed']);
    expect(payload.filteredFrom).toBe(2);
    expect(api.calls).toHaveLength(0);
  });

  it('filters events in-process (marketCount criteria)', async () => {
    const api = guardedApi([]);
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { json, isError } = await callTool(rig.client, 'filter_catalog', {
      kind: 'events',
      items: [
        { id: 'ev-big', markets: [{ volume24h: 1 }, { volume24h: 2 }] },
        { id: 'ev-small', markets: [{ volume24h: 1 }] },
      ],
      criteria: { marketCount: { min: 2 } },
    });
    expect(isError).toBe(false);
    const payload = json as { data: Array<{ id: string }> };
    expect(payload.data.map((e) => e.id)).toEqual(['ev-big']);
    expect(api.calls).toHaveLength(0);
  });

  it('reports malformed criteria as a clean tool error, never a crash or a fetch', async () => {
    const api = guardedApi([]);
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { text, isError } = await callTool(rig.client, 'filter_catalog', {
      kind: 'markets',
      items: [{ marketId: 'mk-1' }],
      criteria: { bogus: 1 },
    });
    expect(isError).toBe(true);
    expect(text).toContain('unknown market filter field: bogus');
    expect(api.calls).toHaveLength(0);
  });

  it('a caller-supplied Free-key client still filters: one fetch, no bulk route', async () => {
    // The 403 shape this change removes: the fake API refuses filter-route calls outright,
    // which is exactly what the gateway's "bulk" entitlement does to a Free key.
    const api = guardedApi([{ marketId: 'mk-1', yes: { price: 0.9 } }]);
    rig = await connectServer([], { fetch: api.fn, enableTrade: false });
    const { isError } = await callTool(rig.client, 'screen_markets', {
      venue: 'kalshi',
      price: { outcome: 'yes', min: 0.5 },
    });
    expect(isError).toBe(false);
    expect(api.calls.map((c) => c.url)).toEqual([
      expect.stringContaining('/api/kalshi/fetchMarkets'),
    ]);
  });
});
