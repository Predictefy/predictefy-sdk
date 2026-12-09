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
