import type { AccountFillRow, AccountOpenOrderRow, AccountPositionRow } from './types.js';
import {
  asRecord,
  decimalField,
  identifier,
  lowerStringField,
  timestampField,
  recordArray,
  stringField,
} from './normalize-shared.js';

const USDC_DECIMALS = 6;

function scaledValue(value: unknown, scale: number | null = 10 ** USDC_DECIMALS): number | null {
  const parsed = decimalField({ value }, 'value');
  return parsed === null || scale === null ? null : parsed / scale;
}

/** CLOB amounts use the market's token decimals. Malformed decimals leave the unit unknown. */
function collateralScale(raw: Record<string, unknown>): number | null {
  const decimals = asRecord(asRecord(raw.market)?.collateralToken)?.decimals ?? USDC_DECIMALS;
  return typeof decimals === 'number' &&
    Number.isInteger(decimals) &&
    decimals >= 0 &&
    decimals <= 36
    ? 10 ** decimals
    : null;
}

/** A share pays at most 1, so a price outside [0, 1] is unusable. */
function sharePrice(price: number | null): number | null {
  return price !== null && price >= 0 && price <= 1 ? price : null;
}

/**
 * `fillPrice` is an integer in token decimals. A value written with a decimal point or a fraction
 * is already a price, so "1.0" is 1 and "1.5" is out of range; neither is scaled down.
 */
function fillPrice(details: Record<string, unknown>, scale: number | null): number | null {
  const value = details.fillPrice;
  const raw = decimalField(details, 'fillPrice');
  const isPrice =
    raw !== null && (!Number.isInteger(raw) || (typeof value === 'string' && value.includes('.')));
  return sharePrice(isPrice ? raw : scaledValue(raw, scale));
}

function marketId(raw: Record<string, unknown>): string | null {
  const market = asRecord(raw.market);
  return (
    stringField(raw, 'marketId') ??
    stringField(raw, 'marketSlug') ??
    stringField(raw, 'slug') ??
    (market
      ? (stringField(market, 'slug') ??
        identifier(market.conditionId) ??
        identifier(market.condition_id) ??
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
  return Array.isArray(ids) ? identifier(ids[index]) : null;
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
  if (typeof slug !== 'string' || !slug.trim()) return [];
  return recordArray(raw, 'orders').flatMap((order) => {
    const orderId = identifier(order.id);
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
        filledAt: timestampField(trade, 'blockTimestamp'),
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
  const scale = collateralScale(raw);
  return (['yes', 'no'] as const).flatMap((side, index) => {
    const details = asRecord(positions[side]);
    // Zero is zero in any unit, so check it before scaling: an unknown scale makes the size null.
    if (!details || balances[side] == null || decimalField(balances, side) === 0) return [];
    // A balance that is present but unreadable is still a holding, so its size is unknown.
    const size = scaledValue(balances[side], scale);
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
        avgEntryPrice: fillPrice(details, scale),
        markPrice: null,
        unrealizedPnl: scaledValue(details.unrealizedPnl, scale),
        realizedPnl: scaledValue(details.realisedPnl ?? details.realizedPnl, scale),
        status: positionStatus(raw),
        asOf: null,
        raw: { ...raw, selectedOutcome: side },
      },
    ];
  });
}

/**
 * AMM rows are already in shares and USDC ("331.403109"), although the venue docs describe token
 * base units: the live cost divided by `outcomeTokenAmount` equals `averageFillPrice`. This matches
 * the hosted reader in packages/venues/src/limitless/accounts.ts.
 */
function normalizeDirectPosition(
  raw: Record<string, unknown>,
  accountId: string,
): AccountPositionRow[] {
  const id = marketId(raw);
  const selected = outcome(raw);
  if (!id || !selected) return [];
  const tokenId = positionTokenId(raw, selected.index);
  const amount = decimalField(raw, 'outcomeTokenAmount');
  const size = amount !== null && amount >= 0 ? amount : null;
  return [
    {
      venue: 'limitless',
      accountId,
      positionId: tokenId,
      marketId: id,
      canonicalMarketId: `limitless:${id}`,
      outcomeId: tokenId ?? selected.side,
      side: selected.side,
      size,
      // A price without its size cannot be tied to a holding.
      avgEntryPrice: size === null ? null : sharePrice(decimalField(raw, 'averageFillPrice')),
      markPrice: null,
      unrealizedPnl: decimalField(raw, 'unrealizedPnl'),
      realizedPnl: decimalField(raw, 'realisedPnl') ?? decimalField(raw, 'realizedPnl'),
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
