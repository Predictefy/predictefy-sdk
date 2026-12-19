// Evidence-bound owner-account normalizers. Unknown venue semantics stay null and raw is retained.
import { describe, expect, it } from '@jest/globals';
import {
  normalizeGeminiFills,
  normalizeGeminiOpenOrders,
  normalizeGeminiPositions,
  normalizeGeminiSettledPositions,
} from '../src/account/normalize-gemini.js';
import {
  normalizeKalshiBalance,
  normalizeKalshiFills,
  normalizeKalshiOpenOrders,
  normalizeKalshiPositions,
} from '../src/account/normalize-kalshi.js';
import {
  normalizeSmarketsBalance,
  normalizeSmarketsFills,
  normalizeSmarketsOpenOrders,
} from '../src/account/normalize-smarkets.js';

import {
  normalizeLimitlessFills,
  normalizeLimitlessOpenOrders,
} from '../src/account/normalize-limitless.js';
import { normalizeOpinionOrder, normalizeOpinionOrders } from '../src/account/normalize-opinion.js';
import {
  normalizePolymarketBalances,
  normalizePolymarketPositions,
} from '../src/account/normalize-polymarket.js';
import { normalizePredictfunOrder } from '../src/account/normalize-predictfun.js';

describe('Gemini owner-account normalizers', () => {
  const metadata = { eventTicker: 'FEDJAN26' };

  it('maps active orders and aggregate order fills without inventing fill facts', () => {
    const order = {
      orderId: 12345678901,
      status: 'open',
      symbol: 'GEMI-FEDJAN26-DN25',
      side: 'buy',
      outcome: 'yes',
      orderType: 'limit',
      quantity: '100',
      filledQuantity: '25',
      remainingQuantity: '75',
      price: '0.65',
      avgExecutionPrice: '0.64',
      createdAt: '2025-12-15T10:30:00.000Z',
      updatedAt: '2025-12-15T11:00:00.000Z',
      contractMetadata: metadata,
    };

    expect(normalizeGeminiOpenOrders({ orders: [order] }, 'owner')).toEqual([
      expect.objectContaining({
        venue: 'gemini',
        accountId: 'owner',
        orderId: '12345678901',
        marketId: 'gemi-GEMI-FEDJAN26-DN25',
        canonicalMarketId: 'gemini:gemi-GEMI-FEDJAN26-DN25',
        outcomeId: 'GEMI:FEDJAN26:GEMI-FEDJAN26-DN25:yes',
        side: 'buy',
        orderType: 'limit',
        limitPrice: 0.65,
        originalSize: 100,
        filledSize: 25,
        remainingSize: 75,
        status: 'open',
        createdAt: '2025-12-15T10:30:00.000Z',
        updatedAt: '2025-12-15T11:00:00.000Z',
        raw: order,
      }),
    ]);
    expect(normalizeGeminiFills({ orders: [order] }, 'owner')).toEqual([
      expect.objectContaining({
        fillId: null,
        orderId: '12345678901',
        price: 0.64,
        size: 25,
        fee: null,
        filledAt: null,
        txHash: null,
        raw: order,
      }),
    ]);
  });

  it('maps current and settled positions while preserving their distinct status', () => {
    const current = {
      symbol: 'GEMI-FEDJAN26-DN25',
      instrumentId: 1001,
      totalQuantity: '125',
      quantityOnHold: '10',
      avgPrice: '0.63',
      outcome: 'yes',
      contractMetadata: metadata,
      prices: { bestBid: '0.61', bestAsk: '0.63', lastTradePrice: '0.62' },
      resolutionSide: null,
      isLive: true,
      realizedPl: '1.25',
      marketValue: '76.25',
      unrealizedPnl: '2.50',
    };
    const settled = {
      accountId: 9,
      instrumentId: 1001,
      instrumentSymbol: 'GEMI-FEDJAN26-DN25',
      position: '-5',
      positionQuantity: '5',
      outcome: 'no',
      payout: '5.00',
      resolutionSide: 'no',
      settledAt: '2026-02-01T00:00:00.000Z',
      contractMetadata: metadata,
      costBasis: '3.00',
      realizedPnl: '0.25',
      netProfit: '2.25',
    };

    expect(normalizeGeminiPositions({ positions: [current] }, 'owner')).toEqual([
      expect.objectContaining({
        positionId: '1001',
        marketId: 'gemi-GEMI-FEDJAN26-DN25',
        outcomeId: 'GEMI:FEDJAN26:GEMI-FEDJAN26-DN25:yes',
        side: 'yes',
        size: 125,
        avgEntryPrice: 0.63,
        markPrice: null,
        unrealizedPnl: 2.5,
        realizedPnl: 1.25,
        status: 'open',
        asOf: null,
        raw: current,
      }),
    ]);
    expect(normalizeGeminiSettledPositions({ positions: [settled] }, 'owner')).toEqual([
      expect.objectContaining({
        positionId: '1001',
        outcomeId: 'GEMI:FEDJAN26:GEMI-FEDJAN26-DN25:no',
        side: 'no',
        size: 5,
        avgEntryPrice: null,
        markPrice: null,
        unrealizedPnl: null,
        realizedPnl: 2.25,
        status: 'resolved',
        asOf: '2026-02-01T00:00:00.000Z',
        raw: settled,
      }),
    ]);
  });
});

describe('Kalshi owner-account normalizers', () => {
  it('converts integer cents exactly once and keeps portfolio value raw-only', () => {
    const raw = { balance: 199, portfolio_value: 12_345, updated_ts: 1_700_000_000 };

    expect(normalizeKalshiBalance(raw, 'owner')).toEqual([
      {
        venue: 'kalshi',
        accountId: 'owner',
        currency: 'USD',
        kind: 'cash',
        total: 1.99,
        available: 1.99,
        locked: null,
        asOf: null,
        raw,
      },
    ]);
  });

  it('maps market and event position evidence without inventing side or event size', () => {
    const market = {
      ticker: 'KXTEST-YES',
      position_fp: '-3.00',
      realized_pnl_dollars: '1.2500',
      last_updated_ts: '2026-07-14T00:00:00Z',
    };
    const event = {
      event_ticker: 'KXTEST',
      total_cost_shares_fp: '10.00',
      realized_pnl_dollars: '0.5000',
    };

    expect(
      normalizeKalshiPositions({ market_positions: [market], event_positions: [event] }, 'owner'),
    ).toEqual([
      expect.objectContaining({
        marketId: 'KXTEST-YES',
        canonicalMarketId: 'kalshi:KXTEST-YES',
        side: null,
        size: -3,
        realizedPnl: 1.25,
        asOf: '2026-07-14T00:00:00Z',
        raw: market,
      }),
      expect.objectContaining({
        marketId: 'KXTEST',
        canonicalMarketId: null,
        side: null,
        size: null,
        realizedPnl: 0.5,
        raw: event,
      }),
    ]);
  });

  it('maps evidenced order and fill fields while preserving venue-native status', () => {
    const order = {
      order_id: 'order-1',
      ticker: 'KXTEST-YES',
      action: 'buy',
      side: 'yes',
      status: 'RESTING',
      yes_price: 43,
      initial_count_fp: '3.00',
      fill_count_fp: '1.00',
      remaining_count_fp: '2.00',
      created_time: '2026-07-14T01:00:00Z',
      last_update_time: '2026-07-14T01:01:00Z',
    };
    const fill = {
      fill_id: 'fill-1',
      order_id: 'order-1',
      market_ticker: 'KXTEST-YES',
      action: 'buy',
      side: 'yes',
      yes_price: 37,
      count_fp: '2.00',
      fee_cost: '0.0200',
      created_time: '2026-07-14T01:02:00Z',
    };

    expect(normalizeKalshiOpenOrders({ orders: [order] }, 'owner')).toEqual([
      expect.objectContaining({
        orderId: 'order-1',
        marketId: 'KXTEST-YES',
        outcomeId: 'yes',
        side: 'buy',
        limitPrice: 0.43,
        originalSize: 3,
        filledSize: 1,
        remainingSize: 2,
        status: 'resting',
        raw: order,
      }),
    ]);
    expect(normalizeKalshiFills({ fills: [fill] }, 'owner')).toEqual([
      expect.objectContaining({
        fillId: 'fill-1',
        orderId: 'order-1',
        marketId: 'KXTEST-YES',
        outcomeId: 'yes',
        side: 'buy',
        price: 0.37,
        size: 2,
        fee: null,
        filledAt: '2026-07-14T01:02:00Z',
        raw: fill,
      }),
    ]);
  });
});

describe('Smarkets owner-account normalizers', () => {
  it('emits evidenced cash and spendable rows with response currency passthrough', () => {
    const account = {
      account_id: 'sm-account',
      balance: '150.00',
      available_balance: '100.00',
      exposure: '-50.00',
      currency: 'EUR',
    };

    expect(normalizeSmarketsBalance({ account }, 'owner')).toEqual([
      expect.objectContaining({
        currency: 'EUR',
        kind: 'cash',
        total: 150,
        available: null,
        raw: account,
      }),
      expect.objectContaining({
        currency: 'EUR',
        kind: 'available_to_trade',
        total: 100,
        available: 100,
        raw: account,
      }),
    ]);
  });

  it('converts percentage-basis-point prices and documented quantity units', () => {
    const order = {
      id: '1518455672861',
      market_id: '128939',
      contract_id: '123456',
      side: 'buy',
      state: 'partial',
      type: 'good_til_halted',
      price: 5123,
      quantity: 30_000,
      quantity_filled: 10_000,
      quantity_unfilled: 20_000,
      created_datetime: '2026-07-14T02:00:00Z',
      last_modified_datetime: '2026-07-14T02:01:00Z',
    };
    const fill = {
      seq: 44,
      subseq: 2,
      source: 'order.execute.confirm',
      order_id: '1518455672861',
      market_id: '128939',
      contract_id: '123456',
      side: 'sell',
      price: 5000,
      quantity_user_currency: 10_000,
      commission: '0.02',
      timestamp: '2026-07-14T02:02:00Z',
    };

    expect(normalizeSmarketsOpenOrders({ orders: [order] }, 'owner')).toEqual([
      expect.objectContaining({
        orderId: '1518455672861',
        marketId: '128939',
        outcomeId: '123456',
        side: 'back',
        limitPrice: 0.5123,
        originalSize: 3,
        filledSize: 1,
        remainingSize: 2,
        status: 'partial',
        raw: order,
      }),
    ]);
    expect(normalizeSmarketsFills({ account_activity: [fill] }, 'owner')).toEqual([
      expect.objectContaining({
        fillId: '44:2',
        orderId: '1518455672861',
        marketId: '128939',
        outcomeId: '123456',
        side: 'sell',
        price: 0.5,
        size: 1,
        fee: 0.02,
        filledAt: '2026-07-14T02:02:00Z',
        raw: fill,
      }),
    ]);
  });
});

describe('account wire boundaries', () => {
  it('keeps zero and signed PnL but drops non-finite amounts, blank ids and malformed rows', () => {
    const balances = JSON.parse(
      '[null,{"currency":" "},{"currency":"USD","total":1e999,"available":0,"locked":"3"}]',
    );
    expect(normalizePolymarketBalances(balances, 'owner')).toEqual([
      expect.objectContaining({ total: null, available: 0, locked: null }),
    ]);
    const positions = JSON.parse(
      '[null,{"marketId":" "},{"marketId":"m","outcomeId":" ","outcomeLabel":4,"size":1e999,"entryPrice":-1e999,"currentPrice":false,"realizedPnl":-2,"unrealizedPnl":1e999}]',
    );
    positions.length = 5;
    expect(normalizePolymarketPositions(positions, 'owner')).toEqual([
      expect.objectContaining({
        positionId: null,
        outcomeId: null,
        side: null,
        size: null,
        avgEntryPrice: null,
        markPrice: null,
        realizedPnl: -2,
        unrealizedPnl: null,
      }),
    ]);
  });

  it('checks arithmetic results and bounds integer strings before conversion', () => {
    expect(
      normalizeOpinionOrder({
        orderId: 'o',
        marketId: 1,
        orderShares: '1.7e308',
        filledShares: '-1.7e308',
        createdAt: 0.5,
        status: NaN,
      }),
    ).toMatchObject({ remainingSize: null, createdAt: null, status: 'unknown' });
    const huge = '9'.repeat(400);
    const order = {
      id: 'o',
      marketId: 1,
      strategy: 'limit',
      amount: huge,
      order: { side: 0, makerAmount: huge, takerAmount: '1' },
    };
    expect(normalizePredictfunOrder(order)).toMatchObject({ limitPrice: null, originalSize: null });
    expect(normalizePredictfunOrder({ ...order, marketId: ' ' })).toBeNull();
    expect(normalizeOpinionOrders(JSON.parse('[null,{"orderId":"o","marketId":" "}]'))).toEqual([]);
    expect(normalizeGeminiOpenOrders({ orders: [{ orderId: ' ', symbol: 'm' }] }, 'owner')).toEqual(
      [],
    );
    expect(normalizeLimitlessOpenOrders({ orders: [{ id: ' ' }] }, 'owner', 'm')).toEqual([]);
    expect(normalizeKalshiBalance({ balance: Number.MAX_VALUE }, 'owner')).toEqual([]);
  });

  it('preserves real timestamps with offsets and rejects impossible instants', () => {
    const good = '2024-02-29T23:59:59.123456+01:30';
    const bad = '2026-02-29T10:00:00Z';
    expect(
      normalizeGeminiOpenOrders(
        { orders: [{ symbol: 'm', orderId: 1, createdAt: bad, updatedAt: good }] },
        'owner',
      )[0],
    ).toMatchObject({ createdAt: null, updatedAt: good });
    expect(
      normalizeKalshiFills({ fills: [{ ticker: 'm', created_time: 'NaN' }] }, 'owner')[0]?.filledAt,
    ).toBeNull();
    expect(
      normalizeLimitlessFills(
        [{ marketId: 'm', outcomeIndex: 0, blockTimestamp: '0001-01-01T00:00:00+01:00' }],
        'owner',
      )[0]?.filledAt,
    ).toBeNull();
    expect(
      normalizeSmarketsOpenOrders(
        {
          orders: [
            {
              id: 'o',
              market_id: 'm',
              price: Number.MAX_VALUE,
              created_datetime: '2026-01-01T24:00:00Z',
            },
          ],
        },
        'owner',
      )[0],
    ).toMatchObject({ createdAt: null, limitPrice: null });
  });
});
