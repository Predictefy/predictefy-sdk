import { createHash } from 'node:crypto';
import { formatUnits } from 'ethers';
import type {
  AccountBalanceRow,
  AccountFillRow,
  AccountOpenOrderRow,
  AccountPositionRow,
} from '../account/types.js';
import {
  BSC_CHAIN_ID,
  BSC_USD1_ADDRESS,
  BSC_USDT_ADDRESS,
  type OldestFirstLruCache,
  epochOrIsoToIso,
  fetchBscErc20Balances,
  invalidVenuePayload,
  isPlainObject,
  nonEmptyId,
  nonNegNumber,
  parsePageLimit,
  parsePageNumber,
  probabilityNumber,
  requireChecksumAddress,
  walletValidation,
} from './bsc-wallet-reads.js';
import { buildQuery, finiteNumber } from './shared.js';

const UINT_STR_RE = /^\d+$/;
const MAX_OB_PRICE = 10n ** 18n;
const MAX_FILL_PAGES = 100;
const MAX_TRACKED_FILL_TXS = 1_000;

interface ObFillCursor {
  total?: number;
  boundary?: string;
  counts: Map<string, number>;
  /** True when the page was read without its predecessor, so its IDs use the page namespace. */
  cold?: boolean;
}

/** Cursor before and after one page. Stored cursors are never mutated, so a retry replays them. */
export interface ObFillPaginationState {
  readonly entry: Readonly<ObFillCursor>;
  readonly exit: Readonly<ObFillCursor>;
}

function denseArray(value: unknown, exchange: string, label: string): unknown[] {
  if (!Array.isArray(value)) throw invalidVenuePayload(exchange, `${label} must be an array`);
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i))
      throw invalidVenuePayload(exchange, `${label} must not be sparse`);
  }
  return value;
}

function unwrapDataList(raw: unknown, exchange: string, label: string): unknown[] {
  if (Array.isArray(raw)) return denseArray(raw, exchange, label);
  if (isPlainObject(raw) && Array.isArray(raw.data)) return denseArray(raw.data, exchange, label);
  throw invalidVenuePayload(exchange, `${label} response omitted data array`);
}

function parseObMarketFilter(marketId: string, exchange: string, venue: string): string {
  const trimmed = marketId.trim();
  const prefix = `${venue}:`;
  const raw = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  if (UINT_STR_RE.test(raw)) return raw;
  const parts = raw.split(':');
  if (
    parts.length === 3 &&
    parts[0] === 'ob' &&
    parts[1] === String(BSC_CHAIN_ID) &&
    UINT_STR_RE.test(parts[2] ?? '')
  ) {
    return parts[2]!;
  }
  if (parts.length === 2 && parts[0] === String(BSC_CHAIN_ID) && UINT_STR_RE.test(parts[1] ?? '')) {
    return parts[1]!;
  }
  throw walletValidation(exchange, 'marketId must be a valid BSC Order Book market identifier');
}

export async function fetchObBscBalances(args: {
  venue: string;
  exchange: string;
  accountId: string;
  clock: () => number;
  assertChain: () => Promise<void>;
  ethCall: (to: string, data: string) => Promise<string>;
}): Promise<AccountBalanceRow[]> {
  return fetchBscErc20Balances({
    venue: args.venue,
    exchange: args.exchange,
    accountId: requireChecksumAddress(args.accountId, args.exchange),
    tokens: [
      { currency: 'USDT', address: BSC_USDT_ADDRESS, decimals: 18 },
      { currency: 'USD1', address: BSC_USD1_ADDRESS, decimals: 18 },
    ],
    asOf: new Date(args.clock()).toISOString(),
    assertChain: args.assertChain,
    ethCall: args.ethCall,
  });
}

export async function fetchObPositions(args: {
  venue: string;
  exchange: string;
  accountId: string;
  page?: number;
  limit?: number;
  clock: () => number;
  getJson: (pathWithQuery: string) => Promise<unknown>;
}): Promise<AccountPositionRow[]> {
  const trader = requireChecksumAddress(args.accountId, args.exchange);
  const page = parsePageNumber(args.page, args.exchange, 1);
  const limit = parsePageLimit(args.limit, args.exchange, 100, 100);
  const query = buildQuery({ page, limit, status: 'all', trading_model: 'all' });
  const raw = await args.getJson(`/users/${encodeURIComponent(trader)}/portfolio?${query}`);
  const asOf = new Date(args.clock()).toISOString();
  return unwrapDataList(raw, args.exchange, 'portfolio').map((entry): AccountPositionRow => {
    if (!isPlainObject(entry))
      throw invalidVenuePayload(args.exchange, 'position row is malformed');
    const nativeMarketId = nonEmptyId(entry.marketId);
    if (!nativeMarketId) throw invalidVenuePayload(args.exchange, 'position row omitted marketId');
    const networkId = nonEmptyId(entry.networkId);
    const model = entry.tradingModel === 'ob' || entry.executionMode === 1 ? 'ob' : 'amm';
    const marketId = networkId ? `${model}:${networkId}:${nativeMarketId}` : nativeMarketId;
    const statusText = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : '';
    return {
      venue: args.venue,
      accountId: trader,
      positionId: null,
      marketId,
      canonicalMarketId: `${args.venue}:${marketId}`,
      outcomeId: nonEmptyId(entry.outcomeId),
      side: null,
      size: nonNegNumber(entry.shares),
      avgEntryPrice: probabilityNumber(entry.avgPrice) ?? probabilityNumber(entry.price),
      markPrice: null,
      unrealizedPnl: finiteNumber(entry.profit),
      realizedPnl: null,
      status:
        statusText === 'claimed' || statusText === 'resolved'
          ? 'resolved'
          : statusText
            ? 'open'
            : 'unknown',
      asOf,
      raw: entry,
    };
  });
}

export async function fetchObOpenOrders(args: {
  venue: string;
  exchange: string;
  accountId: string;
  marketId?: string;
  page?: number;
  limit?: number;
  getJson: (pathWithQuery: string) => Promise<unknown>;
  cachedDecimals: (marketId: number) => number | undefined;
}): Promise<AccountOpenOrderRow[]> {
  const trader = requireChecksumAddress(args.accountId, args.exchange);
  const page = parsePageNumber(args.page, args.exchange, 1);
  const limit = parsePageLimit(args.limit, args.exchange, 100, 100);
  const marketFilter =
    args.marketId !== undefined
      ? parseObMarketFilter(args.marketId, args.exchange, args.venue)
      : undefined;
  const query = buildQuery({
    trader,
    status: 'open',
    network_id: BSC_CHAIN_ID,
    ...(marketFilter !== undefined ? { market_id: marketFilter } : {}),
    sort: 'created_at',
    order: 'desc',
    page,
    limit,
  });
  const raw = await args.getJson(`/orders?${query}`);
  return unwrapDataList(raw, args.exchange, 'orders').map((entry): AccountOpenOrderRow => {
    if (!isPlainObject(entry) || !isPlainObject(entry.order)) {
      throw invalidVenuePayload(args.exchange, 'order row is malformed');
    }
    const order = entry.order;
    const orderId = nonEmptyId(entry.orderHash);
    const nativeMarketId = nonEmptyId(order.marketId);
    const outcomeId = nonEmptyId(order.outcomeId);
    if (
      !orderId ||
      !nativeMarketId ||
      !outcomeId ||
      entry.status !== 'open' ||
      typeof order.trader !== 'string' ||
      order.trader.toLowerCase() !== trader.toLowerCase() ||
      (order.side !== 0 && order.side !== 1) ||
      (entry.networkId != null && String(entry.networkId) !== String(BSC_CHAIN_ID))
    ) {
      throw invalidVenuePayload(args.exchange, 'order row failed trader or shape validation');
    }
    if (
      typeof order.amount !== 'string' ||
      !UINT_STR_RE.test(order.amount) ||
      typeof order.price !== 'string' ||
      !UINT_STR_RE.test(order.price)
    ) {
      throw invalidVenuePayload(args.exchange, 'order amount or price is malformed');
    }
    const filledStr = entry.filledAmount === undefined ? '0' : entry.filledAmount;
    if (typeof filledStr !== 'string' || !UINT_STR_RE.test(filledStr)) {
      throw invalidVenuePayload(args.exchange, 'order filledAmount is malformed');
    }
    const amountBig = BigInt(order.amount);
    const filledBig = BigInt(filledStr);
    const priceBig = BigInt(order.price);
    if (filledBig > amountBig || priceBig > MAX_OB_PRICE) {
      throw invalidVenuePayload(args.exchange, 'order fill or price is out of bounds');
    }
    const tokenObj = isPlainObject(entry.token) ? entry.token : null;
    const inlineDec =
      typeof tokenObj?.decimals === 'number' &&
      Number.isSafeInteger(tokenObj.decimals) &&
      tokenObj.decimals >= 0 &&
      tokenObj.decimals <= 36
        ? tokenObj.decimals
        : undefined;
    const decimals = inlineDec ?? args.cachedDecimals(Number(nativeMarketId));
    const marketKey = `ob:${BSC_CHAIN_ID}:${nativeMarketId}`;
    return {
      venue: args.venue,
      accountId: trader,
      orderId,
      marketId: marketKey,
      canonicalMarketId: `${args.venue}:${marketKey}`,
      outcomeId,
      side: order.side === 0 ? 'buy' : 'sell',
      orderType: 'limit',
      limitPrice: Number(formatUnits(priceBig, 18)),
      originalSize: decimals !== undefined ? Number(formatUnits(amountBig, decimals)) : null,
      filledSize: decimals !== undefined ? Number(formatUnits(filledBig, decimals)) : null,
      remainingSize:
        decimals !== undefined ? Number(formatUnits(amountBig - filledBig, decimals)) : null,
      status: 'open',
      createdAt: epochOrIsoToIso(entry.createdAt),
      updatedAt: epochOrIsoToIso(entry.updatedAt),
      raw: entry,
    };
  });
}

function fillFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 22);
}

function eventFingerprint(event: unknown): string | undefined {
  if (!isPlainObject(event)) return undefined;
  return fillFingerprint(
    JSON.stringify(
      Object.keys(event)
        .sort()
        .map((key) => [key, event[key]]),
    ),
  );
}

function statedHasNext(raw: unknown): boolean {
  return isPlainObject(raw) && isPlainObject(raw.pagination) && raw.pagination.hasNext === true;
}

function statedTotal(raw: unknown): number | undefined {
  const total =
    isPlainObject(raw) && isPlainObject(raw.pagination) ? raw.pagination.total : undefined;
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

function unseenEvents(
  raw: unknown,
  state: ObFillCursor,
  exchange: string,
): { rawCount: number; unseen: unknown[] } {
  const events = unwrapDataList(raw, exchange, 'events');
  const total = statedTotal(raw);
  let overlap = 0;
  if (state.total !== undefined && total !== undefined) {
    // New events shift every action, including claims. Carry growth beyond this page forward.
    overlap = Math.min(events.length, Math.max(0, total - state.total));
    state.total = Math.min(total, state.total + overlap);
  } else {
    // Without both totals, only treat an exact repeat at the page boundary as overlap.
    if (state.boundary && state.boundary === eventFingerprint(events[0])) overlap = 1;
    state.total = total;
  }
  if (events.length > 0) {
    state.boundary = eventFingerprint(events[events.length - 1]);
  }
  return { rawCount: events.length, unseen: events.slice(overlap) };
}

function nextFillId(
  txHash: string,
  entry: Record<string, unknown>,
  counts: Map<string, number>,
  unseededPage?: number,
): string {
  const key = fillFingerprint(txHash);
  const occurrence = (counts.get(key) ?? 0) + 1;
  // Refresh insertion order so the bounded map retains the most recent transactions.
  counts.delete(key);
  counts.set(key, occurrence);
  if (counts.size > MAX_TRACKED_FILL_TXS) {
    const oldest = counts.keys().next().value;
    if (oldest !== undefined) counts.delete(oldest);
  }
  if (occurrence === 1 && unseededPage === undefined) return txHash;
  const fields = [
    entry.networkId,
    entry.marketId,
    entry.outcomeId,
    entry.action,
    entry.shares,
    entry.value,
    entry.timestamp,
    entry.blockNumber,
  ];
  const suffix = fillFingerprint(JSON.stringify(fields));
  return unseededPage !== undefined
    ? `${txHash}:${suffix}:p${unseededPage}:${occurrence}`
    : `${txHash}:${suffix}:${occurrence}`;
}

function appendFillPageRows(
  rows: AccountFillRow[],
  unseen: unknown[],
  args: { venue: string; exchange: string; trader: string },
  counts: Map<string, number>,
  unseededPage?: number,
): void {
  for (const entry of unseen) {
    if (!isPlainObject(entry)) throw invalidVenuePayload(args.exchange, 'event row is malformed');
    const action = typeof entry.action === 'string' ? entry.action.trim().toLowerCase() : '';
    if (action && action !== 'buy' && action !== 'sell') continue;
    const nativeMarketId = nonEmptyId(entry.marketId);
    const txHash = typeof entry.txId === 'string' && entry.txId.trim() ? entry.txId.trim() : '';
    if (!nativeMarketId || !txHash || (action !== 'buy' && action !== 'sell')) {
      throw invalidVenuePayload(args.exchange, 'fill row omitted required fields');
    }
    const networkId = nonEmptyId(entry.networkId);
    const model = entry.tradingModel === 'ob' || entry.executionMode === 1 ? 'ob' : 'amm';
    const marketId = networkId ? `${model}:${networkId}:${nativeMarketId}` : nativeMarketId;
    rows.push({
      venue: args.venue,
      accountId: args.trader,
      fillId: nextFillId(txHash, entry, counts, unseededPage),
      orderId: null,
      marketId,
      canonicalMarketId: `${args.venue}:${marketId}`,
      outcomeId: nonEmptyId(entry.outcomeId),
      side: action,
      price: probabilityNumber(entry.price),
      size: nonNegNumber(entry.shares),
      fee: null,
      filledAt: epochOrIsoToIso(entry.timestamp),
      txHash,
      raw: entry,
    });
  }
}

/** Pick the starting cursor for one explicitly requested page. */
function fillPageEntry(
  page: number,
  own: ObFillPaginationState | undefined,
  previous: ObFillPaginationState | undefined,
): Readonly<ObFillCursor> {
  if (page === 1) return { counts: new Map() };
  // Prefer the predecessor exit whenever available so pagination shifts are detected and never
  // double-counted, even if this page was previously read cold. Fall back to this page's cached
  // entry only when retrying without a predecessor (cold retry or predecessor eviction).
  return previous?.exit ?? own?.entry ?? { counts: new Map(), cold: true };
}

export async function fetchObFills(args: {
  venue: string;
  exchange: string;
  accountId: string;
  page?: number;
  limit?: number;
  maxPages?: number;
  paginationCache?: OldestFirstLruCache<string, ObFillPaginationState>;
  getJson: (pathWithQuery: string) => Promise<unknown>;
}): Promise<AccountFillRow[]> {
  const trader = requireChecksumAddress(args.accountId, args.exchange);
  const explicitPage = args.page !== undefined;
  const startPage = parsePageNumber(args.page, args.exchange, 1);
  const limit = parsePageLimit(args.limit, args.exchange, 100, 100);
  const maxPages = args.maxPages ?? MAX_FILL_PAGES;
  const rows: AccountFillRow[] = [];

  if (explicitPage) {
    const pageKey = (page: number): string => `${trader}:${limit}:${page}`;
    const entry = fillPageEntry(
      startPage,
      args.paginationCache?.get(pageKey(startPage)),
      args.paginationCache?.get(pageKey(startPage - 1)),
    );
    const exit: ObFillCursor = {
      total: entry.total,
      boundary: entry.boundary,
      counts: new Map(entry.counts),
    };
    const query = buildQuery({ page: startPage, limit, trading_model: 'all' });
    const raw = await args.getJson(`/users/${encodeURIComponent(trader)}/events?${query}`);
    const { unseen } = unseenEvents(raw, exit, args.exchange);
    appendFillPageRows(
      rows,
      unseen,
      { venue: args.venue, exchange: args.exchange, trader },
      exit.counts,
      entry.cold ? startPage : undefined,
    );
    args.paginationCache?.set(pageKey(startPage), { entry, exit });
    return rows;
  }

  const state: ObFillCursor = { counts: new Map() };
  for (let page = 1; page <= maxPages; page += 1) {
    const query = buildQuery({ page, limit, trading_model: 'all' });
    const raw = await args.getJson(`/users/${encodeURIComponent(trader)}/events?${query}`);
    const { rawCount, unseen } = unseenEvents(raw, state, args.exchange);
    appendFillPageRows(
      rows,
      unseen,
      { venue: args.venue, exchange: args.exchange, trader },
      state.counts,
    );
    if (!statedHasNext(raw) || rawCount === 0) return rows;
  }
  throw invalidVenuePayload(args.exchange, 'events list exceeded maximum page safety bound');
}
