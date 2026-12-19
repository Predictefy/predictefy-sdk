import { finiteNumberOrNull } from './normalize-shared.js';
import type { AccountBalance, AccountPosition } from '../venue-accounts/types.js';
import type { AccountBalanceRow, AccountPositionRow } from './types.js';

/** Add the unified owner label without changing Polymarket's public value semantics. */
export function normalizePolymarketBalances(
  rows: AccountBalance[],
  accountId: string,
): AccountBalanceRow[] {
  const valid = rows.filter((row) => typeof row?.currency === 'string' && row.currency.trim());
  return valid.map((row) => ({
    venue: 'polymarket',
    accountId,
    currency: row.currency,
    kind: row.kind ?? 'other',
    total: finiteNumberOrNull(row.total),
    available: finiteNumberOrNull(row.available),
    locked: finiteNumberOrNull(row.locked),
    asOf: null,
    ...(row.raw === undefined ? {} : { raw: row.raw }),
  }));
}

/** Normalize the direct client's public positions into the venue-neutral account shape. */
export function normalizePolymarketPositions(
  rows: AccountPosition[],
  accountId: string,
): AccountPositionRow[] {
  const valid = rows.filter((row) => typeof row?.marketId === 'string' && row.marketId.trim());
  return valid.map((row) => {
    const outcomeId =
      typeof row.outcomeId === 'string' && row.outcomeId.trim() ? row.outcomeId : null;
    const outcome = typeof row.outcomeLabel === 'string' ? row.outcomeLabel.toLowerCase() : null;
    return {
      venue: 'polymarket',
      accountId,
      positionId: outcomeId,
      marketId: row.marketId,
      canonicalMarketId: row.marketId ? `polymarket:${row.marketId}` : null,
      outcomeId,
      side: outcome === 'yes' ? 'yes' : outcome === 'no' ? 'no' : null,
      size: finiteNumberOrNull(row.size),
      avgEntryPrice: finiteNumberOrNull(row.entryPrice),
      markPrice: finiteNumberOrNull(row.currentPrice),
      unrealizedPnl: finiteNumberOrNull(row.unrealizedPnl),
      realizedPnl: finiteNumberOrNull(row.realizedPnl),
      status: 'open',
      asOf: null,
      ...(row.raw === undefined ? {} : { raw: row.raw }),
    };
  });
}
