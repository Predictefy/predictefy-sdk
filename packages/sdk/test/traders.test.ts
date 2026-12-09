// Trader Intelligence SDK verbs — mocked reads transport only.
import { describe, expect, it } from '@jest/globals';
import { NotSupportedError, Predictefy } from '../src/index.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: 'pk_test', fetch: fn });
}

const trade = {
  venue: 'polymarket',
  marketId: 'm/1',
  outcomeId: 'yes',
  tradeId: 't1',
  ts: '2026-07-12T00:00:00.000Z',
  wallet: '0xabc',
  side: 'buy',
  price: 0.62,
  amount: 10,
  usdSize: 6.2,
} as const;

describe('venue trader lookups', () => {
  it('fetchTraderTrades serializes marketId, limit, and cursor', async () => {
    const { fn, calls } = fakeFetch(ok([trade], { nextCursor: 'next' }));
    const rows = await client(fn).polymarket.fetchTraderTrades('m/1', {
      limit: 25,
      cursor: 'cur/1',
    });

    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/traders/polymarket/markets/m%2F1/trades');
    expect(Object.fromEntries(params)).toEqual({ limit: '25', cursor: 'cur/1' });
    expect(rows[0]).toEqual(trade);
    expect(rows.nextCursor).toBe('next');
  });

  it('fetchHolders serializes its limit', async () => {
    const holder = { wallet: '0xabc', outcomeId: 'yes', shares: 20, usdValue: 12.4 };
    const { fn, calls } = fakeFetch(ok([holder]));
    const rows = await client(fn).limitless.fetchHolders('market-1', { limit: 10 });

    expect(parseUrl(calls[0]!.url).path).toBe('/v1/traders/limitless/markets/market-1/holders');
    expect(parseUrl(calls[0]!.url).params.get('limit')).toBe('10');
    expect(rows[0]).toEqual(holder);
  });

  it('fetchLeaderboard serializes ranking filters', async () => {
    const row = {
      venue: 'hyperliquid',
      wallet: '0xabc',
      rank: 1,
      profitUsd: 500,
      volumeUsd: 2_000,
      window: 'week',
    };
    const { fn, calls } = fakeFetch(ok([row]));
    const rows = await client(fn).hyperliquid.fetchLeaderboard({
      by: 'profit',
      window: 'week',
      limit: 5,
    });

    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/traders/hyperliquid/leaderboard');
    expect(Object.fromEntries(params)).toEqual({ by: 'profit', window: 'week', limit: '5' });
    expect(rows[0]).toEqual(row);
  });

  it('fetchLeaderboard accepts the OpenAPI defaults with no params', async () => {
    const { fn, calls } = fakeFetch(ok([]));

    await client(fn).hyperliquid.fetchLeaderboard();

    expect(parseUrl(calls[0]!.url).path).toBe('/v1/traders/hyperliquid/leaderboard');
    expect(new URL(calls[0]!.url).search).toBe('');
  });

  it('fetchWalletProfile preserves scoreVersion and factors', async () => {
    const profile = {
      venue: 'polymarket',
      wallet: '0xabc',
      score: 70,
      scoreVersion: 'w1',
      factors: { trackRecord: 63, experience: 82, scale: 73, discipline: 55 },
      category: 'whale',
      stats: {
        walletAgeDays: 10,
        marketsTraded: 3,
        totalVolumeUsd: 13_500,
        winRate: 0.61,
        realizedPnlUsd: 415.43,
        firstSeen: '2026-07-01T00:00:00.000Z',
        lastSeen: '2026-07-12T00:00:00.000Z',
        depositFirstAt: null,
      },
      asOf: '2026-07-12T00:00:00.000Z',
      provenance: { source: 'predictefy-store' },
    };
    const { fn, calls } = fakeFetch(ok(profile));
    const result = await client(fn).polymarket.fetchWalletProfile('0x/a');

    expect(parseUrl(calls[0]!.url).path).toBe('/v1/traders/polymarket/wallets/0x%2Fa');
    expect(result.scoreVersion).toBe('w1');
    expect(result.factors?.trackRecord).toBe(63);
  });
});

describe('cross-venue trader lookups', () => {
  it('fetchSmartMoney serializes every filter and preserves score fields', async () => {
    const scored = {
      ...trade,
      tradeScore: 88,
      tradeFactors: { size: 91, timing: 84 },
      scoreVersion: 'w1',
      walletScoreAtTrade: 76,
      categoryAtTrade: 'whale',
    };
    const { fn, calls } = fakeFetch(ok([scored], { nextCursor: 'feed-next' }));
    const rows = await client(fn).fetchSmartMoney({
      venue: 'polymarket',
      minScore: 75,
      market: 'm1',
      wallet: '0xabc',
      category: 'whale',
      window: 'month',
      limit: 20,
      cursor: 'feed-cur',
    });

    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/traders/smart-money');
    expect(Object.fromEntries(params)).toEqual({
      venue: 'polymarket',
      minScore: '75',
      market: 'm1',
      wallet: '0xabc',
      category: 'whale',
      window: 'month',
      limit: '20',
      cursor: 'feed-cur',
    });
    expect(rows[0]!.scoreVersion).toBe('w1');
    expect(rows[0]!.tradeFactors.timing).toBe(84);
    expect(rows.nextCursor).toBe('feed-next');
  });

  it('fetchTopTraders pins by=score and serializes window/limit', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).fetchTopTraders({ by: 'score', window: 'all', limit: 10 });

    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/traders/leaderboard');
    expect(Object.fromEntries(params)).toEqual({ by: 'score', window: 'all', limit: '10' });
  });

  it('fetchTopTraders accepts the OpenAPI defaults with no params', async () => {
    const { fn, calls } = fakeFetch(ok([]));

    await client(fn).fetchTopTraders();

    expect(parseUrl(calls[0]!.url).path).toBe('/v1/traders/leaderboard');
    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({ by: 'score' });
  });

  it('maps TRADERS_UNSUPPORTED to the standard NotSupportedError', async () => {
    const { fn } = fakeFetch(
      apiError(400, 'TRADERS_UNSUPPORTED', 'market holders are unsupported for sxbet'),
    );

    await expect(client(fn).sxbet.fetchHolders('m1')).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'TRADERS_UNSUPPORTED',
      retryable: false,
    });
  });
});
