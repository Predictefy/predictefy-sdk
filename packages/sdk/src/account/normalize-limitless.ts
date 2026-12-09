import type { AccountFillRow, AccountOpenOrderRow, AccountPositionRow } from './types.js';
import {
  asRecord,
  decimalField,
  lowerStringField,
  recordArray,
  stringField,
} from './normalize-shared.js';

const TOKEN_SCALE = 1_000_000;

function stringValue(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

function scaledValue(value: unknown): number | null {
  const record = { value };
  const parsed = decimalField(record, 'value');
  return parsed === null ? null : parsed / TOKEN_SCALE;
}

function marketId(raw: Record<string, unknown>): string | null {
  const market = asRecord(raw.market);
  return (
    stringField(raw, 'marketId') ??
    stringField(raw, 'marketSlug') ??
    stringField(raw, 'slug') ??
    (market
      ? (stringField(market, 'slug') ??
        stringValue(market.conditionId) ??
        stringValue(market.condition_id) ??
        stringField(market, 'address'))
      : null)
  );
}

function outcome(raw: Record<string, unknown>): { index: 0 | 1; side: 'yes' | 'no' } | null {
  return raw.outcomeIndex === 0
    ? { index: 0, side: 'yes' }
    : raw.outcomeIndex === 1
      ? { index: 1, side: 'no' }
      : null;
}

function positionTokenId(raw: Record<string, unknown>, index: number): string | null {
  const market = asRecord(raw.market);
  const ids = market?.position_ids;
  return Array.isArray(ids) ? stringValue(ids[index]) : null;
}

function positionStatus(raw: Record<string, unknown>): AccountPositionRow['status'] {
  const market = asRecord(raw.market);
  const status = market ? lowerStringField(market, 'status') : null;
  if (status === 'resolved') return 'resolved';
  return status ? 'open' : 'unknown';
}

/** Normalize documented per-market owner orders without inventing fill or timestamp fields. */
export function normalizeLimitlessOpenOrders(
  raw: Record<string, unknown>,
  accountId: string,
  slug: string,
): AccountOpenOrderRow[] {
  return recordArray(raw, 'orders').flatMap((order) => {
    const orderId = stringValue(order.id);
    if (!orderId) return [];
    const side = lowerStringField(order, 'side');
    return [
      {
        venue: 'limitless',
        accountId,
        orderId,
        marketId: slug,
        canonicalMarketId: `limitless:${slug}`,
        // The endpoint omits the outcome token id and fill accounting.
        outcomeId: null,
        side: side === 'buy' || side === 'sell' ? side : null,
        orderType: null,
        limitPrice: decimalField(order, 'price'),
        originalSize: decimalField(order, 'quantity'),
        filledSize: null,
        remainingSize: null,
        status: lowerStringField(order, 'status') ?? 'unknown',
        createdAt: null,
        updatedAt: null,
        raw: order,
      },
    ];
  });
}

/** Normalize the unpaginated Limitless portfolio trade list. */
export function normalizeLimitlessFills(raw: unknown[], accountId: string): AccountFillRow[] {
  return raw.flatMap((value) => {
    const trade = asRecord(value);
    if (!trade) return [];
    const id = marketId(trade);
    const selected = outcome(trade);
    if (!id || !selected) return [];
    const strategy = lowerStringField(trade, 'strategy');
    return [
      {
        venue: 'limitless',
        accountId,
        // The documented response has no fill or order identifier.
        fillId: null,
        orderId: null,
        marketId: id,
        canonicalMarketId: `limitless:${id}`,
        outcomeId: selected.side,
        side: strategy === 'buy' ? 'buy' : strategy === 'sell' ? 'sell' : null,
        price: decimalField(trade, 'outcomeTokenPrice'),
        size: scaledValue(trade.outcomeTokenAmount),
        fee: null,
        filledAt: stringField(trade, 'blockTimestamp'),
        txHash: stringField(trade, 'transactionHash'),
        raw: trade,
      },
    ];
  });
}

function normalizeClobPosition(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow[] {
  const id = marketId(raw);
  const positions = asRecord(raw.positions);
  const balances = asRecord(raw.tokensBalance);
  if (!id || !positions || !balances) return [];
  return (['yes', 'no'] as const).flatMap((side, index) => {
    const details = asRecord(positions[side]);
    const size = scaledValue(balances[side]);
    if (!details || size === null || size === 0) return [];
    const tokenId = positionTokenId(raw, index);
    return [
      {
        venue: 'limitless',
        accountId,
        positionId: tokenId,
        marketId: id,
        canonicalMarketId: `limitless:${id}`,
        outcomeId: tokenId ?? side,
        side,
        size,
        avgEntryPrice: scaledValue(details.fillPrice),
        markPrice: null,
        unrealizedPnl: scaledValue(details.unrealizedPnl),
        realizedPnl: scaledValue(details.realisedPnl ?? details.realizedPnl),
        status: positionStatus(raw),
        asOf: null,
        raw: { ...raw, selectedOutcome: side },
      },
    ];
  });
}

function normalizeDirectPosition(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow[] {
  const id = marketId(raw);
  const selected = outcome(raw);
  if (!id || !selected) return [];
  const tokenId = positionTokenId(raw, selected.index);
  return [
    {
      venue: 'limitless',
      accountId,
      positionId: tokenId,
      marketId: id,
      canonicalMarketId: `limitless:${id}`,
      outcomeId: tokenId ?? selected.side,
      side: selected.side,
      size: scaledValue(raw.outcomeTokenAmount),
      avgEntryPrice: null,
      markPrice: null,
      unrealizedPnl: null,
      realizedPnl: null,
      status: positionStatus(raw),
      asOf: null,
      raw,
    },
  ];
}

/** Flatten AMM, CLOB, and grouped portfolio entries to the neutral SDK position shape. */
export function normalizeLimitlessPositions(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow[] {
  return ['amm', 'clob', 'group'].flatMap((key) =>
    recordArray(raw, key).flatMap((position) =>
      asRecord(position.positions) && asRecord(position.tokensBalance)
        ? normalizeClobPosition(position, accountId)
        : normalizeDirectPosition(position, accountId),
    ),
  );
}
