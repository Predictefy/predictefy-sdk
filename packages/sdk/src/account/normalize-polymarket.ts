import type { AccountBalance, AccountPosition } from '../venue-accounts/types.js';
import type { AccountBalanceRow, AccountPositionRow } from './types.js';

/** Add the unified owner label without changing Polymarket's public value semantics. */
export function normalizePolymarketBalances(
  rows: AccountBalance[],
  accountId: string,
): AccountBalanceRow[] {
  return rows.map((row) => ({
    venue: 'polymarket',
    accountId,
    currency: row.currency,
    kind: row.kind ?? 'other',
    total: row.total,
    available: row.available,
    locked: row.locked,
    asOf: null,
    ...(row.raw === undefined ? {} : { raw: row.raw }),
  }));
}

/** Normalize the direct client's public positions into the venue-neutral account shape. */
export function normalizePolymarketPositions(
  rows: AccountPosition[],
  accountId: string,
): AccountPositionRow[] {
  return rows.map((row) => {
    const outcome = row.outcomeLabel?.toLowerCase();
    return {
      venue: 'polymarket',
      accountId,
      positionId: row.outcomeId || null,
      marketId: row.marketId,
      canonicalMarketId: row.marketId ? `polymarket:${row.marketId}` : null,
      outcomeId: row.outcomeId || null,
      side: outcome === 'yes' ? 'yes' : outcome === 'no' ? 'no' : null,
      size: row.size,
      avgEntryPrice: row.entryPrice ?? null,
      markPrice: row.currentPrice ?? null,
      unrealizedPnl: row.unrealizedPnl ?? null,
      realizedPnl: row.realizedPnl ?? null,
      status: 'open',
      asOf: null,
      ...(row.raw === undefined ? {} : { raw: row.raw }),
    };
  });
}
