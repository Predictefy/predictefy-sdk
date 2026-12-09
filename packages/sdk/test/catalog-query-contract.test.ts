import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import type {
  FetchEventsParams,
  FetchMarketsParams,
  MarketRewards,
  RewardProgram,
} from '../src/types.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

describe('typed market incentives contract', () => {
  const rewards: MarketRewards = {
    coverage: 'verified',
    programs: [
      {
        id: 'points-1',
        poolId: 'pool-1',
        scope: 'event',
        type: 'points',
        amount: { kind: 'budget', value: '1234.567890123456789', unit: 'points', currency: null },
        period: { start: null, end: null },
        constraints: [
          { name: 'size', value: '100', unit: 'contracts', basis: 'aggregate_book_depth' },
        ],
        source: { url: 'https://example.invalid/rewards', observedAt: '2026-11-05T12:00:00.000Z' },
        provenance: 'published',
      },
    ],
  };
  it.each(['fetchMarkets', 'fetchMarketsPaginated'] as const)(
    '%s preserves rewards and sends incentives independently of USD controls',
    async (method) => {
      const filters: NonNullable<FetchMarketsParams['incentives']>[] = [
        'any',
        ['liquidity', 'points'],
      ];
      for (const incentives of filters) {
        const { fn, calls } = fakeFetch(
          ok([{ marketId: 'points-1', rewards, rewardsDailyRate: null }]),
        );
        const client = new Predictefy({ apiKey: 'pk_test_rewards', fetch: fn });
        const params: FetchMarketsParams = {
          incentives,
          rewardsOnly: false,
          sort: 'rewardsDailyRate',
        };
        Object.freeze(params);
        if (Array.isArray(incentives)) Object.freeze(incentives);
        const page = await client.router[method](params);
        expect(page[0]?.rewards).toEqual(rewards);
        expect(page[0]?.rewardsDailyRate).toBeNull();
        expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
          incentives: Array.isArray(incentives) ? incentives.join(',') : incentives,
          rewardsOnly: 'false',
          sort: 'rewardsDailyRate',
        });
      }
    },
  );
});

function rewardsTypeGuards(): void {
  // @ts-expect-error Points cannot acquire a monetary currency.
  const currency: Extract<RewardProgram, { type: 'points' }>['amount']['currency'] = 'USD';
  // @ts-expect-error Unknown incentive types are not supported.
  const incentives: FetchMarketsParams['incentives'] = ['usd'];
  void [currency, incentives];
}
void rewardsTypeGuards;

describe('prepared market-list query contract', () => {
  it.each(['fetchMarkets', 'fetchMarketsPaginated'] as const)(
    '%s sends the cumulative catalog sort with close, taxonomy and undated filters',
    async (method) => {
      const { fn, calls } = fakeFetch(
        ok([], {
          meta: { closeAfter: '2026-10-27T00:00:00.000Z', sort: 'totalVolume', sortDir: 'desc' },
        }),
      );
      const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
      const page = await client.router[method]({
        sort: 'totalVolume',
        sortDir: 'desc',
        closeAfter: '2026-10-27T00:00:00Z',
        undated: 'include',
        categories: ['crypto'],
        cursor: 'catalog-cursor',
      });
      expect(page.meta).toMatchObject({ sort: 'totalVolume', sortDir: 'desc' });
      expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
        sort: 'totalVolume',
        sortDir: 'desc',
        closeAfter: '2026-10-27T00:00:00Z',
        undated: 'include',
        categories: 'crypto',
        cursor: 'catalog-cursor',
      });
    },
  );

  it.each(['fetchMarkets', 'fetchMarketsPaginated'] as const)(
    'additional_list_controls_serialize_on_both_aliases: %s',
    async (method) => {
      const sorts = [
        'priceChange24h',
        'priceChange7d',
        'priceChange30d',
        'price',
        'lifetimeVolume',
      ] as const;
      for (const sort of sorts) {
        const { fn, calls } = fakeFetch(ok([]));
        const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
        const params: FetchMarketsParams = {
          sort,
          sortDir: 'asc',
          priceChange24hMin: -0.1,
          venues: ['kalshi', 'polymarket'],
          volume24hMin: 100,
          liquidityMin: 0,
          priceMin: 0,
          priceMax: 1,
          limit: 500,
          cursor: 'generation-1-cursor',
          snapshotTTL: 0,
        };
        Object.freeze(params.venues);
        Object.freeze(params);

        await client.router[method](params);

        const wire = parseUrl(calls[0]!.url);
        expect(wire.path).toBe('/api/router/fetchMarkets');
        expect(Object.fromEntries(wire.params)).toEqual({
          sort,
          sortDir: 'asc',
          priceChange24hMin: '-0.1',
          venues: 'kalshi,polymarket',
          volume24hMin: '100',
          liquidityMin: '0',
          priceMin: '0',
          priceMax: '1',
          limit: '500',
          cursor: 'generation-1-cursor',
          snapshotTTL: '0',
        });
        expect(params.venues).toEqual(['kalshi', 'polymarket']);
        expect(params.priceChange24hMin).toBe(-0.1);
        expect(params.cursor).toBe('generation-1-cursor');
      }
    },
  );

  it('keeps additional list controls and cursors during market iteration', async () => {
    const { fn, calls } = fakeFetch(
      ok([{ marketId: 'first' }], { page: { nextCursor: 'generation-1-cursor' } }),
      ok([{ marketId: 'second' }]),
    );
    const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
    const params: FetchMarketsParams = {
      sort: 'priceChange7d',
      sortDir: 'asc',
      priceChange24hMin: -0.1,
      venues: ['kalshi'],
      volume24hMin: 100,
      limit: 500,
    };
    Object.freeze(params.venues);
    Object.freeze(params);
    const ids: string[] = [];

    for await (const market of client.router.iterateMarkets(params)) ids.push(market.marketId);

    expect(ids).toEqual(['first', 'second']);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const wire = parseUrl(call.url);
      expect(wire.path).toBe('/api/router/fetchMarkets');
      expect(wire.params.get('sort')).toBe('priceChange7d');
      expect(wire.params.get('sortDir')).toBe('asc');
      expect(wire.params.get('priceChange24hMin')).toBe('-0.1');
      expect(wire.params.get('venues')).toBe('kalshi');
      expect(wire.params.get('volume24hMin')).toBe('100');
      expect(wire.params.get('limit')).toBe('500');
      expect(wire.params.get('snapshotTTL')).toBe('0');
    }
    expect(parseUrl(calls[0]!.url).params.has('cursor')).toBe(false);
    expect(parseUrl(calls[1]!.url).params.get('cursor')).toBe('generation-1-cursor');
    expect(params).toEqual({
      sort: 'priceChange7d',
      sortDir: 'asc',
      priceChange24hMin: -0.1,
      venues: ['kalshi'],
      volume24hMin: 100,
      limit: 500,
    });
  });

  it.each(['fetchMarkets', 'fetchMarketsPaginated'] as const)(
    '%s serializes venue selection, direction, numeric bounds and 500-row page',
    async (method) => {
      const { fn, calls } = fakeFetch(ok([]));
      const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
      const params: FetchMarketsParams = {
        venues: ['kalshi', 'polymarket'],
        sort: 'closeDate',
        sortDir: 'desc',
        volume24hMin: 0,
        liquidityMin: 12.5,
        priceMin: 0,
        priceMax: 1,
        limit: 500,
      };

      await client.router[method](params);

      const wire = parseUrl(calls[0]!.url);
      expect(wire.path).toBe('/api/router/fetchMarkets');
      expect(Object.fromEntries(wire.params)).toEqual({
        venues: 'kalshi,polymarket',
        sort: 'closeDate',
        sortDir: 'desc',
        volume24hMin: '0',
        liquidityMin: '12.5',
        priceMin: '0',
        priceMax: '1',
        limit: '500',
      });
      expect(params.venues).toEqual(['kalshi', 'polymarket']);
    },
  );

  it('keeps filters and direction when following a market cursor', async () => {
    const { fn, calls } = fakeFetch(
      ok([{ marketId: 'first' }], { nextCursor: 'cursor-2' }),
      ok([{ marketId: 'second' }]),
    );
    const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
    const ids: string[] = [];
    for await (const market of client.router.iterateMarkets({
      venues: ['polymarket'],
      sort: 'volume',
      sortDir: 'asc',
      volume24hMin: 10,
      limit: 500,
    })) {
      ids.push(market.marketId);
    }
    expect(ids).toEqual(['first', 'second']);
    for (const call of calls) {
      const wire = parseUrl(call.url);
      expect(wire.params.get('venues')).toBe('polymarket');
      expect(wire.params.get('sortDir')).toBe('asc');
      expect(wire.params.get('volume24hMin')).toBe('10');
      expect(wire.params.get('limit')).toBe('500');
    }
    expect(parseUrl(calls[1]!.url).params.get('cursor')).toBe('cursor-2');
  });
});

describe('prepared event-list query contract', () => {
  it.each(['fetchEvents', 'fetchEventsPaginated'] as const)(
    '%s serializes supported event controls without market-only parameters',
    async (method) => {
      const event = { id: 'event', markets: [{ marketId: 'a' }, { marketId: 'b' }] };
      const { fn, calls } = fakeFetch(ok([event], { page: { limit: 500, total: 1 } }));
      const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
      const params: FetchEventsParams = {
        venues: ['polymarket', 'kalshi'],
        sort: 'closeDate',
        sortDir: 'asc',
        query: 'Fed rates',
        limit: 500,
      };

      const result = await client.router[method](params);

      const wire = parseUrl(calls[0]!.url);
      expect(wire.path).toBe('/api/router/fetchEvents');
      expect(Object.fromEntries(wire.params)).toEqual({
        venues: 'polymarket,kalshi',
        sort: 'closeDate',
        sortDir: 'asc',
        query: 'Fed rates',
        limit: '500',
      });
      expect(result[0]).toEqual(event);
      expect(result.page).toMatchObject({ limit: 500, total: 1 });
    },
  );

  it('propagates an unsupported-server error without retrying or dropping controls', async () => {
    const { fn, calls } = fakeFetch(apiError(400, 'NOT_SUPPORTED', 'unsupported contract'));
    const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
    await expect(
      client.router.fetchEvents({ venues: ['kalshi'], sortDir: 'asc', limit: 500 }),
    ).rejects.toMatchObject({ status: 400, code: 'NOT_SUPPORTED' });
    expect(calls).toHaveLength(1);
  });
});

describe('explicit event keyword profile', () => {
  const meta = {
    searchProfile: 'event-keyword-full-v1',
    searchCorpus: 'member-question-title-v1',
    searchMode: 'lexical',
    searchMatch: 'word',
    query: 'bitcoin',
    searchSynonymsRevision: 'search-synonyms-v1',
    aggregateScope: 'eligible-members-v1',
    aggregatePolicy: 'all-known-compatible-units-v1',
    representativePolicy: 'full-group-price-volume-liquidity-v1',
    sort: 'volume',
    sortDir: 'desc',
    undated: 'include',
    pagination: 'mutable-offset',
    closeAfter: '2026-10-27T00:00:00.000Z',
  };
  const params = {
    searchProfile: 'event-keyword-full-v1',
    query: ' BITCOIN ',
    closeAfter: '2026-10-27',
    venues: ['polymarket'],
  } as const;
  it.each(['fetchEvents', 'fetchEventsPaginated'] as const)(
    '%s sends and requires explicit empty-page acknowledgement',
    async (method) => {
      const { fn, calls } = fakeFetch(ok([], { meta, page: { nextCursor: null } }));
      const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
      const page = await client.router[method]({ ...params, venues: [...params.venues] });
      expect(page.meta).toEqual(meta);
      expect(page.page?.nextCursor).toBeNull();
      expect(page.nextCursor).toBeUndefined();
      expect(parseUrl(calls[0]!.url).params.get('searchProfile')).toBe('event-keyword-full-v1');
      expect(parseUrl(calls[0]!.url).params.get('undated')).toBe('include');
    },
  );
  it.each(Object.keys(meta).filter((key) => key !== 'closeAfter'))(
    'refuses a missing %s echo even with no rows',
    async (key) => {
      const missing = { ...meta } as Record<string, unknown>;
      delete missing[key];
      const { fn } = fakeFetch(ok([], { meta: missing }));
      const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
      await expect(
        client.router.fetchEvents({ ...params, venues: [...params.venues] }),
      ).rejects.toMatchObject({ code: 'EVENT_SEARCH_PROFILE_IGNORED' });
    },
  );
  it('compares acknowledgements against the sent keyword despite caller mutation during fetch', async () => {
    const mutable: FetchEventsParams = { ...params, venues: [...params.venues] };
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: string[] = [];
    const client = new Predictefy({
      apiKey: 'pk_test_catalog',
      fetch: async (input) => {
        requests.push(String(input));
        await pending;
        return ok([], { meta, page: { nextCursor: null } });
      },
    });
    const result = client.router.fetchEvents(mutable);
    mutable.query = 'other';
    release();
    expect((await result).meta?.query).toBe('bitcoin');
    expect(parseUrl(requests[0]!).params.get('query')).toBe(' BITCOIN ');
  });
  it('refuses stale query/semantic revisions and retained cursors', async () => {
    for (const extra of [
      { meta: { ...meta, query: 'other' } },
      { meta: { ...meta, searchSynonymsRevision: 'future' } },
      { meta, page: { nextCursor: 'old' } },
    ]) {
      const { fn } = fakeFetch(ok([], extra));
      const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
      await expect(
        client.router.fetchEvents({ ...params, venues: [...params.venues] }),
      ).rejects.toMatchObject({ code: 'EVENT_SEARCH_PROFILE_IGNORED' });
    }
  });
  it('normalizes multiple keyword whitespace from the frozen sent query for acknowledgement', async () => {
    const mutable: FetchEventsParams = {
      ...params,
      venues: [...params.venues],
      query: '  TRUMP  election\tresult ',
    };
    const { fn, calls } = fakeFetch(ok([], { meta: { ...meta, query: 'trump election result' } }));
    const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
    expect((await client.router.fetchEvents(mutable)).meta?.query).toBe('trump election result');
    expect(parseUrl(calls[0]!.url).params.get('query')).toBe('  TRUMP  election\tresult ');
  });
  it('retains actual unavailable values and undated representative on a one-row page', async () => {
    const event = {
      markets: [{ marketId: 'native', resolutionDate: null }],
      catalogSummary: {
        scope: 'eligible-members-v1',
        membershipComplete: true,
        representativeMarketId: 'native',
        volume24hUsd: { value: null, knownMembers: 0 },
      },
    };
    const { fn } = fakeFetch(ok([event], { meta }));
    const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
    expect((await client.router.fetchEvents({ ...params, venues: [...params.venues] }))[0]).toEqual(
      event,
    );
  });
});

describe('explicit native event topic profile', () => {
  const meta = {
    topicProfile: 'event-native-topic-v1',
    topic: 'iran',
    topicCorpus: 'member-native-category-tags-v1',
    topicMatch: 'ascii-case-whitespace-whole-field-v1',
    aggregateScope: 'eligible-members-v1',
    aggregatePolicy: 'all-known-compatible-units-v1',
    representativePolicy: 'full-group-price-volume-liquidity-v1',
    sort: 'volume',
    sortDir: 'desc',
    undated: 'include',
    pagination: 'mutable-offset',
    closeAfter: '2026-10-27T00:00:00.000Z',
  };
  const params: FetchEventsParams = {
    topicProfile: 'event-native-topic-v1',
    topic: 'iran',
    venues: ['polymarket', 'kalshi'],
    closeAfter: '2026-10-27',
  };
  const envelope = { meta, page: { nextCursor: null, total: 0 }, nextCursor: null };
  it.each(['fetchEvents', 'fetchEventsPaginated'] as const)(
    '%s serializes topic controls and requires acknowledged empty pages',
    async (method) => {
      const { fn, calls } = fakeFetch(ok([], envelope));
      const client = new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn });
      const page = await client.router[method](params);
      expect(page.meta).toEqual(meta);
      expect(page.nextCursor).toBeUndefined();
      expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
        topicProfile: 'event-native-topic-v1',
        topic: 'iran',
        venues: 'polymarket,kalshi',
        closeAfter: '2026-10-27',
        undated: 'include',
      });
    },
  );
  it.each(Object.keys(meta).filter((k) => k !== 'closeAfter'))(
    'rejects missing %s even with no events',
    async (key) => {
      const missing = { ...meta } as Record<string, unknown>;
      delete missing[key];
      const { fn } = fakeFetch(ok([], { ...envelope, meta: missing }));
      await expect(
        new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn }).router.fetchEvents(params),
      ).rejects.toMatchObject({ code: 'EVENT_TOPIC_PROFILE_IGNORED' });
    },
  );
  it.each([
    { meta: { ...meta, topic: 'geopolitics' } },
    { meta: { ...meta, topicProfile: 'event-native-topic-v2' } },
    { meta: { ...meta, topicMatch: 'substring' } },
    { page: { total: 0 } },
    { page: { nextCursor: 'old', total: 0 } },
    { page: { nextCursor: null, total: -1 } },
    { page: { nextCursor: null, total: 1.5 } },
    { page: { nextCursor: null } },
    { nextCursor: 'old' },
    { nextCursor: undefined },
  ])('rejects wrong acknowledgement or inexact pagination %p', async (extra) => {
    const { fn } = fakeFetch(ok([], { ...envelope, ...extra }));
    await expect(
      new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn }).router.fetchEvents(params),
    ).rejects.toMatchObject({ code: 'EVENT_TOPIC_PROFILE_IGNORED' });
  });
  it('checks the frozen sent topic when caller mutates params during fetch', async () => {
    const mutable: FetchEventsParams = { ...params };
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = new Predictefy({
      apiKey: 'pk_test_catalog',
      fetch: async () => {
        await pending;
        return ok([], envelope);
      },
    });
    const result = client.router.fetchEvents(mutable);
    mutable.topic = 'geopolitics';
    release();
    expect((await result).meta?.topic).toBe('iran');
  });
  it('retains null aggregate evidence and rejects incomplete or incorrectly represented groups', async () => {
    const event = {
      markets: [{ marketId: 'native', resolutionDate: null }],
      catalogSummary: {
        scope: 'eligible-members-v1',
        membershipComplete: true,
        representativeMarketId: 'native',
        volume24hUsd: { value: null, knownMembers: 0 },
      },
    };
    const { fn } = fakeFetch(ok([event], { ...envelope, page: { nextCursor: null, total: 1 } }));
    expect(
      (
        await new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn }).router.fetchEvents(params)
      )[0],
    ).toEqual(event);
    for (const change of [
      { membershipComplete: false },
      { representativeMarketId: 'other' },
      { scope: 'projected-members' },
    ]) {
      const { fn } = fakeFetch(
        ok([{ ...event, catalogSummary: { ...event.catalogSummary, ...change } }], {
          ...envelope,
          page: { nextCursor: null, total: 1 },
        }),
      );
      await expect(
        new Predictefy({ apiKey: 'pk_test_catalog', fetch: fn }).router.fetchEvents(params),
      ).rejects.toMatchObject({ code: 'EVENT_TOPIC_PROFILE_IGNORED' });
    }
  });
});
