// Limitless owner reads use caller-supplied scoped HMAC credentials venue-direct only.
import { createHmac } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import {
  NotSupportedError,
  Predictefy,
  buildLimitlessRequestHeaders,
  createVenueAccountsClient,
} from '../src/index.js';
import { normalizeLimitlessOpenOrders } from '../src/account/normalize-limitless.js';

const API = 'https://api.limitless.exchange';
const READS = 'https://reads.example.test';
const SLUG = 'btc-up';
const TOKEN_ID = '123456789';
const TOKEN_ID_NO = '987654321';
const TOKEN_SECRET = Buffer.from('limitless-scoped-secret').toString('base64');
const NOW = Date.parse('2026-07-18T04:05:06.000Z');
const TIMESTAMP = '2026-07-18T04:05:06.000Z';

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function expectedSignature(path: string, timestamp = TIMESTAMP): string {
  return createHmac('sha256', Buffer.from(TOKEN_SECRET, 'base64'))
    .update(`${timestamp}\nGET\n${path}\n`)
    .digest('base64');
}

describe('Limitless scoped-token owner reads', () => {
  it('builds the exact documented HMAC headers and canonical GET message', () => {
    expect(
      buildLimitlessRequestHeaders({
        credentials: { scopedApiKey: TOKEN_ID, scopedApiSecret: TOKEN_SECRET },
        method: 'get',
        path: `/markets/${SLUG}/user-orders?statuses=LIVE`,
        clock: () => NOW,
      }),
    ).toEqual({
      'lmts-api-key': TOKEN_ID,
      'lmts-timestamp': TIMESTAMP,
      'lmts-signature': expectedSignature(`/markets/${SLUG}/user-orders?statuses=LIVE`),
    });
  });

  it('requires a market slug for REST owner orders without making a request', async () => {
    const fetchImpl = jest.fn<typeof fetch>();
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: {
        limitless: { scopedApiKey: TOKEN_ID, scopedApiSecret: TOKEN_SECRET },
      },
    });

    await expect(accounts.limitless.fetchOpenOrders()).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
      message: 'Limitless exposes owner orders per-market only; pass a market slug',
    });
    await expect(accounts.limitless.fetchAllOrders()).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
      message: 'Limitless exposes owner orders per-market only; pass a market slug',
    });
    await expect(accounts.limitless.fetchClosedOrders()).rejects.toBeInstanceOf(NotSupportedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('normalizes only the owner-order fields that the per-market response documents', () => {
    const order = {
      id: 'order-1',
      side: 'BUY',
      price: '0.45',
      quantity: '2.5',
      status: 'LIVE',
    };

    expect(normalizeLimitlessOpenOrders({ orders: [order] }, 'owner', SLUG)).toEqual([
      expect.objectContaining({
        venue: 'limitless',
        accountId: 'owner',
        orderId: 'order-1',
        marketId: SLUG,
        canonicalMarketId: `limitless:${SLUG}`,
        outcomeId: null,
        side: 'buy',
        orderType: null,
        limitPrice: 0.45,
        originalSize: 2.5,
        filledSize: null,
        remainingSize: null,
        status: 'live',
        createdAt: null,
        updatedAt: null,
        raw: order,
      }),
    ]);
  });

  it('signs per-market orders and portfolio reads, normalizes them, and stays on Limitless', async () => {
    const order = { id: 'order-1', side: 'BUY', price: '0.45', quantity: '2.5', status: 'LIVE' };
    const trade = {
      blockTimestamp: '2026-07-18T04:00:00.000Z',
      market: { conditionId: 'condition-1', slug: SLUG, title: 'BTC up?' },
      outcomeIndex: 0,
      outcomeTokenAmounts: ['1250000', '0'],
      outcomeTokenNetCost: '562500',
      transactionHash: '0xabc123',
      collateralAmount: '562500',
      outcomeTokenAmount: '1250000',
      outcomeTokenPrice: '0.45',
      strategy: 'Buy',
    };
    const position = {
      market: {
        slug: SLUG,
        condition_id: 'condition-1',
        position_ids: [TOKEN_ID, TOKEN_ID_NO],
        status: 'FUNDED',
      },
      positions: {
        yes: {
          cost: '1000000',
          fillPrice: '400000',
          realisedPnl: '200000',
          unrealizedPnl: '300000',
          marketValue: '1300000',
        },
        no: {
          cost: '0',
          fillPrice: '0',
          realisedPnl: '0',
          unrealizedPnl: '0',
          marketValue: '0',
        },
      },
      tokensBalance: { yes: '2500000', no: '0' },
      orders: {},
      latestTrade: {},
      rewards: {},
    };
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: new Headers(init?.headers) });
      if (url.startsWith(`${API}/markets/${SLUG}/user-orders`)) return json({ orders: [order] });
      if (url === `${API}/portfolio/trades`) return json([trade]);
      if (url === `${API}/portfolio/positions`) {
        return json({
          rewards: {},
          points: 0,
          accumulativePoints: 0,
          amm: [],
          clob: [position],
          group: [],
        });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const options = {
      apiKey: 'pk_test',
      baseUrl: READS,
      fetch: fetchImpl,
      venueFetch: fetchImpl,
      venueCredentials: {
        limitless: { scopedApiKey: TOKEN_ID, scopedApiSecret: TOKEN_SECRET },
      },
    } as const;
    const sdk = new Predictefy(options);

    const normalizedOrder = expect.objectContaining({
      venue: 'limitless',
      accountId: 'owner',
      orderId: 'order-1',
      marketId: SLUG,
      side: 'buy',
      limitPrice: 0.45,
      originalSize: 2.5,
      status: 'live',
    });
    await expect(sdk.accounts.limitless.fetchOpenOrders(SLUG)).resolves.toEqual([normalizedOrder]);
    await expect(sdk.accounts.limitless.fetchClosedOrders(SLUG)).resolves.toEqual([
      normalizedOrder,
    ]);
    await expect(sdk.accounts.limitless.fetchAllOrders(SLUG)).resolves.toEqual([normalizedOrder]);
    const fills = await sdk.account.fetchFills({ venue: 'limitless', accountId: 'owner' });
    const positions = await sdk.account.fetchPositions({ venue: 'limitless', accountId: 'owner' });

    expect(fills.rows).toEqual([
      expect.objectContaining({
        venue: 'limitless',
        accountId: 'owner',
        fillId: null,
        orderId: null,
        marketId: SLUG,
        canonicalMarketId: `limitless:${SLUG}`,
        outcomeId: 'yes',
        side: 'buy',
        price: 0.45,
        size: 1.25,
        fee: null,
        filledAt: trade.blockTimestamp,
        txHash: trade.transactionHash,
      }),
    ]);
    expect(positions.rows).toEqual([
      expect.objectContaining({
        venue: 'limitless',
        accountId: 'owner',
        positionId: TOKEN_ID,
        marketId: SLUG,
        canonicalMarketId: `limitless:${SLUG}`,
        outcomeId: TOKEN_ID,
        side: 'yes',
        size: 2.5,
        avgEntryPrice: 0.4,
        markPrice: null,
        unrealizedPnl: 0.3,
        realizedPnl: 0.2,
        status: 'open',
        asOf: null,
      }),
    ]);
    expect(fills.meta?.provenance).toEqual({
      source: 'venue_api',
      visibility: 'owner',
      derived: false,
    });

    expect(calls.map(({ url }) => new URL(url).pathname + new URL(url).search)).toEqual([
      `/markets/${SLUG}/user-orders`,
      `/markets/${SLUG}/user-orders?statuses=MATCHED&statuses=CANCELED&statuses=UNMATCHED`,
      `/markets/${SLUG}/user-orders?statuses=LIVE&statuses=MATCHED&statuses=CANCELED&statuses=UNMATCHED`,
      '/portfolio/trades',
      '/portfolio/positions',
    ]);
    for (const call of calls) {
      const url = new URL(call.url);
      expect(url.origin).toBe(API);
      expect(call.headers.get('lmts-api-key')).toBe(TOKEN_ID);
      const timestamp = call.headers.get('lmts-timestamp');
      expect(timestamp).toEqual(expect.any(String));
      expect(call.headers.get('lmts-signature')).toBe(
        expectedSignature(url.pathname + url.search, timestamp!),
      );
      expect(call.headers.get('x-api-key')).toBeNull();
    }
    expect(calls.some(({ url }) => url.startsWith(READS))).toBe(false);
  });
});
