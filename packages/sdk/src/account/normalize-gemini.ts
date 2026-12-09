import type { AccountFillRow, AccountOpenOrderRow, AccountPositionRow } from './types.js';
import {
  asRecord,
  decimalField,
  lowerStringField,
  recordArray,
  stringField,
} from './normalize-shared.js';

function identifier(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  if (typeof value === 'string' && value.length > 0) return value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}

function marketId(symbol: string): string {
  return `gemi-${symbol}`;
}

function canonicalMarketId(symbol: string): string {
  return `gemini:${marketId(symbol)}`;
}

function outcomeId(raw: Record<string, unknown>, symbol: string): string | null {
  const metadata = asRecord(raw.contractMetadata);
  const eventTicker = metadata ? stringField(metadata, 'eventTicker') : null;
  const outcome = lowerStringField(raw, 'outcome');
  return eventTicker && (outcome === 'yes' || outcome === 'no')
    ? `GEMI:${eventTicker}:${symbol}:${outcome}`
    : null;
}

function positionSide(raw: Record<string, unknown>): 'yes' | 'no' | null {
  const outcome = lowerStringField(raw, 'outcome');
  return outcome === 'yes' || outcome === 'no' ? outcome : null;
}

/** Normalize Gemini active-order rows while retaining all venue-native fields. */
export function normalizeGeminiOpenOrders(
  raw: Record<string, unknown>,
  accountId: string,
): AccountOpenOrderRow[] {
  return recordArray(raw, 'orders').flatMap((order) => {
    const orderId = identifier(order, 'orderId');
    const symbol = stringField(order, 'symbol');
    if (!orderId || !symbol) return [];
    const side = lowerStringField(order, 'side');
    const type = lowerStringField(order, 'orderType');
    return [
      {
        venue: 'gemini',
        accountId,
        orderId,
        marketId: marketId(symbol),
        canonicalMarketId: canonicalMarketId(symbol),
        outcomeId: outcomeId(order, symbol),
        side: side === 'buy' || side === 'sell' ? side : null,
        orderType: type === 'limit' ? 'limit' : type === 'stop-limit' ? 'other' : null,
        limitPrice: decimalField(order, 'price'),
        originalSize: decimalField(order, 'quantity'),
        filledSize: decimalField(order, 'filledQuantity'),
        remainingSize: decimalField(order, 'remainingQuantity'),
        status: lowerStringField(order, 'status') ?? 'unknown',
        createdAt: stringField(order, 'createdAt'),
        updatedAt: stringField(order, 'updatedAt'),
        raw: order,
      },
    ];
  });
}

/** Normalize aggregate fill facts from order history; Gemini exposes no fill-level REST read. */
export function normalizeGeminiFills(
  raw: Record<string, unknown>,
  accountId: string,
): AccountFillRow[] {
  return recordArray(raw, 'orders').flatMap((order) => {
    const symbol = stringField(order, 'symbol');
    const filled = decimalField(order, 'filledQuantity');
    if (!symbol || filled === null || filled <= 0) return [];
    const side = lowerStringField(order, 'side');
    return [
      {
        venue: 'gemini',
        accountId,
        // Order history aggregates fills, so a fill identifier and exact fill time are unavailable.
        fillId: null,
        orderId: identifier(order, 'orderId'),
        marketId: marketId(symbol),
        canonicalMarketId: canonicalMarketId(symbol),
        outcomeId: outcomeId(order, symbol),
        side: side === 'buy' || side === 'sell' ? side : null,
        price: decimalField(order, 'avgExecutionPrice'),
        size: filled,
        fee: null,
        filledAt: null,
        txHash: null,
        raw: order,
      },
    ];
  });
}

/** Normalize current Gemini positions without manufacturing a mark price from display quotes. */
export function normalizeGeminiPositions(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow[] {
  return recordArray(raw, 'positions').flatMap((position) => {
    const symbol = stringField(position, 'symbol');
    if (!symbol) return [];
    const resolved = stringField(position, 'resolutionSide') !== null;
    return [
      {
        venue: 'gemini',
        accountId,
        positionId: identifier(position, 'instrumentId'),
        marketId: marketId(symbol),
        canonicalMarketId: canonicalMarketId(symbol),
        outcomeId: outcomeId(position, symbol),
        side: positionSide(position),
        size: decimalField(position, 'totalQuantity'),
        avgEntryPrice: decimalField(position, 'avgPrice'),
        markPrice: null,
        unrealizedPnl: decimalField(position, 'unrealizedPnl'),
        realizedPnl: decimalField(position, 'realizedPl'),
        status: resolved ? 'resolved' : position.isLive === true ? 'open' : 'unknown',
        asOf: null,
        raw: position,
      },
    ];
  });
}

/** Normalize the separate settled-position response for direct Gemini consumers. */
export function normalizeGeminiSettledPositions(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow[] {
  return recordArray(raw, 'positions').flatMap((position) => {
    const symbol = stringField(position, 'instrumentSymbol');
    if (!symbol) return [];
    return [
      {
        venue: 'gemini',
        accountId,
        positionId: identifier(position, 'instrumentId'),
        marketId: marketId(symbol),
        canonicalMarketId: canonicalMarketId(symbol),
        outcomeId: outcomeId(position, symbol),
        side: positionSide(position),
        size: decimalField(position, 'positionQuantity'),
        avgEntryPrice: null,
        markPrice: null,
        unrealizedPnl: null,
        // netProfit includes settlement payout; realizedPnl alone covers only prior sells.
        realizedPnl: decimalField(position, 'netProfit'),
        status: 'resolved',
        asOf: stringField(position, 'settledAt'),
        raw: position,
      },
    ];
  });
}
