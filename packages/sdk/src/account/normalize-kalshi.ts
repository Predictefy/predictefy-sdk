import type {
  AccountBalanceRow,
  AccountFillRow,
  AccountOpenOrderRow,
  AccountPositionRow,
} from './types.js';
import {
  centsField,
  decimalField,
  lowerStringField,
  timestampField,
  recordArray,
  stringField,
} from './normalize-shared.js';

function canonicalMarketId(ticker: string): string {
  return `kalshi:${ticker}`;
}

function outcome(raw: Record<string, unknown>): 'yes' | 'no' | null {
  const value = lowerStringField(raw, 'side');
  return value === 'yes' || value === 'no' ? value : null;
}

function tradeSide(raw: Record<string, unknown>): 'buy' | 'sell' | null {
  const value = lowerStringField(raw, 'action');
  return value === 'buy' || value === 'sell' ? value : null;
}

// The integer-cent and whole-contract fields are deprecated and rounded, so each one is only a
// fallback for its exact fixed-point field.
function outcomePrice(raw: Record<string, unknown>): number | null {
  const selected = outcome(raw);
  if (!selected) return null;
  return decimalField(raw, `${selected}_price_dollars`) ?? centsField(raw, `${selected}_price`);
}

function realizedPnl(raw: Record<string, unknown>): number | null {
  return decimalField(raw, 'realized_pnl_dollars') ?? centsField(raw, 'realized_pnl');
}

/** Normalize Kalshi's required integer-cent cash balance; portfolio value stays raw-only. */
export function normalizeKalshiBalance(
  raw: Record<string, unknown>,
  accountId: string,
): AccountBalanceRow[] {
  const balance = centsField(raw, 'balance');
  if (balance === null) return [];
  return [
    {
      venue: 'kalshi',
      accountId,
      currency: 'USD',
      kind: 'cash',
      total: balance,
      available: balance,
      locked: null,
      // updated_ts is documented only as a Unix timestamp, without a pinned unit.
      asOf: null,
      raw,
    },
  ];
}

function normalizeMarketPosition(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow | null {
  const ticker = stringField(raw, 'ticker');
  if (!ticker) return null;
  return {
    venue: 'kalshi',
    accountId,
    positionId: null,
    marketId: ticker,
    canonicalMarketId: canonicalMarketId(ticker),
    outcomeId: null,
    // The supplied evidence does not define signed position as YES versus NO.
    side: null,
    size: decimalField(raw, 'position_fp') ?? decimalField(raw, 'position'),
    avgEntryPrice: null,
    markPrice: null,
    unrealizedPnl: null,
    realizedPnl: realizedPnl(raw),
    status: 'unknown',
    asOf: timestampField(raw, 'last_updated_ts'),
    raw,
  };
}

function normalizeEventPosition(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow | null {
  const eventTicker = stringField(raw, 'event_ticker');
  if (!eventTicker) return null;
  return {
    venue: 'kalshi',
    accountId,
    positionId: null,
    // AccountPositionRow requires an identifier; this remains explicitly non-canonical.
    marketId: eventTicker,
    canonicalMarketId: null,
    outcomeId: null,
    side: null,
    // total_cost_shares_fp is not documented as a current signed position.
    size: null,
    avgEntryPrice: null,
    markPrice: null,
    unrealizedPnl: null,
    realizedPnl: realizedPnl(raw),
    status: 'unknown',
    asOf: null,
    raw,
  };
}

/** Normalize both evidenced position arrays without inferring YES/NO semantics. */
export function normalizeKalshiPositions(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow[] {
  return [
    ...recordArray(raw, 'market_positions').map((row) => normalizeMarketPosition(row, accountId)),
    ...recordArray(raw, 'event_positions').map((row) => normalizeEventPosition(row, accountId)),
  ].flatMap((row) => (row ? [row] : []));
}

/** Normalize Kalshi resting orders, preserving unknown venue fields in raw. */
export function normalizeKalshiOpenOrders(
  raw: Record<string, unknown>,
  accountId: string,
): AccountOpenOrderRow[] {
  return recordArray(raw, 'orders').flatMap((order) => {
    const orderId = stringField(order, 'order_id');
    const ticker = stringField(order, 'ticker');
    if (!orderId || !ticker) return [];
    const nativeStatus = lowerStringField(order, 'status');
    const nativeType = lowerStringField(order, 'type');
    return [
      {
        venue: 'kalshi',
        accountId,
        orderId,
        marketId: ticker,
        canonicalMarketId: canonicalMarketId(ticker),
        outcomeId: outcome(order),
        side: tradeSide(order),
        orderType: nativeType === 'limit' ? 'limit' : nativeType === 'market' ? 'market' : null,
        limitPrice: outcomePrice(order),
        originalSize: decimalField(order, 'initial_count_fp'),
        filledSize: decimalField(order, 'fill_count_fp'),
        remainingSize: decimalField(order, 'remaining_count_fp'),
        status: nativeStatus ?? 'unknown',
        createdAt: timestampField(order, 'created_time'),
        updatedAt: timestampField(order, 'last_update_time'),
        raw: order,
      },
    ];
  });
}

/** Normalize Kalshi fills using only documented identifiers, count, money, and timestamps. */
export function normalizeKalshiFills(
  raw: Record<string, unknown>,
  accountId: string,
): AccountFillRow[] {
  return recordArray(raw, 'fills').flatMap((fill) => {
    const ticker = stringField(fill, 'market_ticker') ?? stringField(fill, 'ticker');
    if (!ticker) return [];
    return [
      {
        venue: 'kalshi',
        accountId,
        fillId: stringField(fill, 'fill_id'),
        orderId: stringField(fill, 'order_id'),
        marketId: ticker,
        canonicalMarketId: canonicalMarketId(ticker),
        outcomeId: outcome(fill),
        side: tradeSide(fill),
        price: outcomePrice(fill),
        size: decimalField(fill, 'count_fp'),
        // The rendered scrape names fee_cost but does not pin its monetary unit.
        fee: null,
        filledAt: timestampField(fill, 'created_time'),
        txHash: null,
        raw: fill,
      },
    ];
  });
}
