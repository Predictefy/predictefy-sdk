import type { AccountBalanceRow, AccountFillRow, AccountPositionRow } from '../account/types.js';
import {
  isPmusRecord,
  parsePmusIntent,
  parsePmusIsoOrMs,
  parsePmusOptionalLimit,
  parsePmusOptionalText,
  pmusAmountValue,
  pmusBadResponse,
  type PmusReadTransport,
  type PolymarketUsFillsOptions,
  type PolymarketUsPositionsOptions,
  type PolymarketUsReadOptions,
} from './pmus-order-reads.js';
import { buildQuery, finiteNumber } from './shared.js';

export async function fetchPmusBalances(
  transport: PmusReadTransport,
  opts?: PolymarketUsReadOptions,
): Promise<AccountBalanceRow[]> {
  const { credentials } = transport.resolveCredentials(opts?.credentials);
  const raw = await transport.request('GET', '/v1/account/balances', credentials);
  if (!isPmusRecord(raw)) {
    throw pmusBadResponse(transport.exchange, `${transport.label} balances response is malformed`);
  }
  const entries: unknown[] = Array.isArray(raw.balances)
    ? raw.balances
    : raw.currentBalance !== undefined || raw.buyingPower !== undefined
      ? [raw]
      : [];
  if (!Array.isArray(raw.balances) && entries.length === 0) {
    throw pmusBadResponse(
      transport.exchange,
      `${transport.label} balances response omitted balances`,
    );
  }
  const asOf = new Date(transport.clock()).toISOString();
  const rows: AccountBalanceRow[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (!Object.hasOwn(entries, i)) {
      throw pmusBadResponse(transport.exchange, `${transport.label} balances response is sparse`);
    }
    const entry = entries[i];
    if (!isPmusRecord(entry)) {
      throw pmusBadResponse(transport.exchange, `${transport.label} balance row is malformed`);
    }
    const total = pmusAmountValue(entry.currentBalance ?? entry.totalBalance ?? entry.balance);
    const available = pmusAmountValue(
      entry.buyingPower ?? entry.availableBalance ?? entry.currentBalance,
    );
    const lockedExplicit =
      entry.lockedBalance !== undefined || entry.pendingWithdrawals !== undefined
        ? pmusAmountValue(entry.lockedBalance ?? entry.pendingWithdrawals)
        : null;
    if (total === null || total < 0 || available === null || available < 0) {
      throw pmusBadResponse(
        transport.exchange,
        `${transport.label} balance row has invalid amounts`,
      );
    }
    const locked =
      lockedExplicit !== null
        ? lockedExplicit
        : Math.max(0, Number((total - available).toFixed(8)));
    if (locked < 0) {
      throw pmusBadResponse(
        transport.exchange,
        `${transport.label} balance row has negative locked`,
      );
    }
    const currency =
      typeof entry.currency === 'string' && entry.currency.trim() ? entry.currency.trim() : 'USD';
    rows.push({
      venue: transport.venue,
      accountId: 'owner',
      currency,
      kind: 'cash',
      total,
      available,
      locked,
      asOf,
      raw: entry,
    });
  }
  return rows;
}

export async function fetchPmusPositions(
  transport: PmusReadTransport,
  opts?: PolymarketUsPositionsOptions,
): Promise<AccountPositionRow[]> {
  const market = parsePmusOptionalText(
    transport.exchange,
    opts?.marketId,
    'marketId',
    transport.label,
  );
  const limit = parsePmusOptionalLimit(transport.exchange, opts?.limit, transport.label);
  const cursor = parsePmusOptionalText(transport.exchange, opts?.cursor, 'cursor', transport.label);
  const { credentials } = transport.resolveCredentials(opts?.credentials);
  const query = buildQuery({ market, limit, cursor });
  const raw = await transport.request(
    'GET',
    `/v1/portfolio/positions${query ? `?${query}` : ''}`,
    credentials,
  );
  if (!isPmusRecord(raw) || raw.positions === undefined || raw.positions === null) {
    throw pmusBadResponse(
      transport.exchange,
      `${transport.label} positions response omitted positions`,
    );
  }
  const positionEntries: Array<[string | undefined, unknown]> = [];
  if (Array.isArray(raw.positions)) {
    for (let i = 0; i < raw.positions.length; i += 1) {
      if (!Object.hasOwn(raw.positions, i)) {
        throw pmusBadResponse(
          transport.exchange,
          `${transport.label} positions response is sparse`,
        );
      }
      positionEntries.push([undefined, raw.positions[i]]);
    }
  } else if (isPmusRecord(raw.positions)) {
    for (const [slugKey, value] of Object.entries(raw.positions))
      positionEntries.push([slugKey, value]);
  } else {
    throw pmusBadResponse(
      transport.exchange,
      `${transport.label} positions field has invalid shape`,
    );
  }
  const asOf = new Date(transport.clock()).toISOString();
  return positionEntries.map(([slugKey, value]): AccountPositionRow => {
    if (!isPmusRecord(value)) {
      throw pmusBadResponse(transport.exchange, `${transport.label} position row is malformed`);
    }
    const slug =
      (typeof value.marketSlug === 'string' && value.marketSlug.trim()) ||
      (typeof value.slug === 'string' && value.slug.trim()) ||
      (slugKey && slugKey.trim()) ||
      '';
    const netRaw = finiteNumber(value.netPosition ?? value.size ?? value.quantity);
    if (!slug || netRaw === null) {
      throw pmusBadResponse(
        transport.exchange,
        `${transport.label} position row omitted required fields`,
      );
    }
    const size = Math.abs(netRaw);
    const explicitSide = typeof value.side === 'string' ? value.side.toLowerCase() : '';
    const side: 'long' | 'short' | null =
      explicitSide === 'long' || explicitSide === 'short'
        ? explicitSide
        : netRaw > 0
          ? 'long'
          : netRaw < 0
            ? 'short'
            : null;
    const cost = pmusAmountValue(value.cost);
    const cashValue = pmusAmountValue(value.cashValue);
    const avgEntryRaw =
      pmusAmountValue(value.avgEntryPrice ?? value.avgPrice) ??
      (cost !== null && size > 0 ? Number((Math.abs(cost) / size).toFixed(6)) : null);
    const markRaw =
      pmusAmountValue(value.markPrice ?? value.currentPrice) ??
      (cashValue !== null && size > 0 ? Number((Math.abs(cashValue) / size).toFixed(6)) : null);
    return {
      venue: transport.venue,
      accountId: 'owner',
      positionId: typeof value.id === 'string' && value.id.trim() ? value.id.trim() : null,
      marketId: slug,
      canonicalMarketId: `${transport.venue}:${slug}`,
      outcomeId: side ? `${slug}:${side}` : null,
      side,
      size,
      avgEntryPrice:
        avgEntryRaw !== null && avgEntryRaw >= 0 && avgEntryRaw <= 1 ? avgEntryRaw : null,
      markPrice: markRaw !== null && markRaw >= 0 && markRaw <= 1 ? markRaw : null,
      unrealizedPnl: pmusAmountValue(value.unrealizedPnl),
      realizedPnl: pmusAmountValue(value.realized ?? value.realizedPnl),
      status: size > 0 ? 'open' : value.expired === true ? 'resolved' : 'unknown',
      asOf,
      raw: value,
    };
  });
}

export async function fetchPmusFills(
  transport: PmusReadTransport,
  opts?: PolymarketUsFillsOptions,
): Promise<AccountFillRow[]> {
  const marketSlug = parsePmusOptionalText(
    transport.exchange,
    opts?.marketId,
    'marketId',
    transport.label,
  );
  const limit = parsePmusOptionalLimit(transport.exchange, opts?.limit, transport.label);
  const cursor = parsePmusOptionalText(transport.exchange, opts?.cursor, 'cursor', transport.label);
  const { credentials } = transport.resolveCredentials(opts?.credentials);
  const query = buildQuery({ types: 'ACTIVITY_TYPE_TRADE', marketSlug, limit, cursor });
  const raw = await transport.request('GET', `/v1/portfolio/activities?${query}`, credentials);
  if (!isPmusRecord(raw) || !Array.isArray(raw.activities)) {
    throw pmusBadResponse(
      transport.exchange,
      `${transport.label} activities omitted activities list`,
    );
  }
  const rows: AccountFillRow[] = [];
  for (let i = 0; i < raw.activities.length; i += 1) {
    if (!Object.hasOwn(raw.activities, i)) {
      throw pmusBadResponse(transport.exchange, `${transport.label} activities response is sparse`);
    }
    const activity = raw.activities[i];
    if (!isPmusRecord(activity)) {
      throw pmusBadResponse(transport.exchange, `${transport.label} activity row is malformed`);
    }
    if (activity.type !== undefined && activity.type !== 'ACTIVITY_TYPE_TRADE') continue;
    const trade = isPmusRecord(activity.trade) ? activity.trade : activity;
    const slug =
      typeof trade.marketSlug === 'string' && trade.marketSlug.trim()
        ? trade.marketSlug.trim()
        : '';
    const size = finiteNumber(trade.qty ?? trade.quantity ?? trade.shares);
    const rawPrice = pmusAmountValue(trade.price);
    if (!slug || size === null || size <= 0) {
      throw pmusBadResponse(transport.exchange, `${transport.label} trade activity omitted fields`);
    }
    const intent = parsePmusIntent(trade.intent);
    const isShort = intent === 'ORDER_INTENT_BUY_SHORT' || intent === 'ORDER_INTENT_SELL_SHORT';
    const sideStr = typeof trade.side === 'string' ? trade.side.toLowerCase() : '';
    const side: 'buy' | 'sell' | null = intent
      ? intent === 'ORDER_INTENT_BUY_LONG' || intent === 'ORDER_INTENT_BUY_SHORT'
        ? 'buy'
        : 'sell'
      : sideStr === 'buy' || sideStr === 'sell'
        ? sideStr
        : null;
    if (rawPrice !== null && (rawPrice < 0 || rawPrice > 1)) {
      throw pmusBadResponse(
        transport.exchange,
        `${transport.label} trade activity price out of bounds`,
      );
    }
    const price =
      rawPrice === null ? null : isShort ? Number((1 - rawPrice).toFixed(15)) : rawPrice;
    const tsMs = parsePmusIsoOrMs(trade.createTime ?? trade.timestamp ?? activity.createTime, 0);
    rows.push({
      venue: transport.venue,
      accountId: 'owner',
      fillId:
        (typeof trade.id === 'string' && trade.id.trim()) ||
        (typeof activity.id === 'string' && activity.id.trim()) ||
        null,
      orderId:
        typeof trade.orderId === 'string' && trade.orderId.trim() ? trade.orderId.trim() : null,
      marketId: slug,
      canonicalMarketId: `${transport.venue}:${slug}`,
      outcomeId: intent ? `${slug}:${isShort ? 'short' : 'long'}` : null,
      side,
      price,
      size,
      fee: pmusAmountValue(trade.fee),
      filledAt: tsMs > 0 ? new Date(tsMs).toISOString() : null,
      txHash: null,
      raw: activity,
    });
  }
  return rows;
}
