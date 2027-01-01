import type { AccountBalanceRow, AccountFillRow, AccountPositionRow } from '../account/types.js';
import {
  BSC_USD1_ADDRESS,
  BSC_USDT_ADDRESS,
  epochOrIsoToIso,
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
import { finiteNumber } from './shared.js';

export interface WalletPagedReadOptions {
  page?: number;
  limit?: number;
  apiKey?: string;
}

export interface WalletBalanceReadOptions {
  walletAddress?: string;
  chainId?: string | number;
  apiKey?: string;
}

const KNOWN_QUOTE_SYMBOLS: ReadonlyMap<string, string> = new Map([
  [BSC_USDT_ADDRESS.toLowerCase(), 'USDT'],
  [BSC_USD1_ADDRESS.toLowerCase(), 'USD1'],
]);

function mergeWalletBalanceOptions(
  exchange: string,
  walletOrOpts?: string | WalletBalanceReadOptions,
  maybeOpts?: WalletBalanceReadOptions,
): WalletBalanceReadOptions {
  if (maybeOpts !== undefined && !isPlainObject(maybeOpts)) {
    throw walletValidation(exchange, 'balance read options must be an object');
  }
  const second: WalletBalanceReadOptions = maybeOpts ?? {};
  if (typeof walletOrOpts === 'string') {
    return { ...second, walletAddress: walletOrOpts };
  }
  if (walletOrOpts !== undefined && !isPlainObject(walletOrOpts)) {
    throw walletValidation(exchange, 'walletAddress or options must be a string or object');
  }
  const first: WalletBalanceReadOptions = walletOrOpts ?? {};
  return {
    walletAddress: second.walletAddress !== undefined ? second.walletAddress : first.walletAddress,
    chainId: second.chainId !== undefined ? second.chainId : first.chainId,
    apiKey: second.apiKey !== undefined ? second.apiKey : first.apiKey,
  };
}

function denseArray(value: unknown, exchange: string, label: string): unknown[] {
  if (!Array.isArray(value)) throw invalidVenuePayload(exchange, `${label} must be an array`);
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i))
      throw invalidVenuePayload(exchange, `${label} must not be sparse`);
  }
  return value;
}

export async function fetchOpenApiBalances(args: {
  venue: string;
  exchange: string;
  chainId: string | number;
  clock: () => number;
  getEnvelope: (
    path: string,
    params: Record<string, unknown>,
    apiKey?: string,
  ) => Promise<Record<string, unknown>>;
  walletOrOpts?: string | WalletBalanceReadOptions;
  maybeOpts?: WalletBalanceReadOptions;
}): Promise<AccountBalanceRow[]> {
  const opts = mergeWalletBalanceOptions(args.exchange, args.walletOrOpts, args.maybeOpts);
  const wallet =
    opts.walletAddress !== undefined
      ? requireChecksumAddress(opts.walletAddress, args.exchange)
      : undefined;
  const result = await args.getEnvelope(
    '/user/balance',
    {
      chainId: opts.chainId ?? args.chainId,
      ...(wallet ? { walletAddress: wallet } : {}),
    },
    opts.apiKey,
  );
  const balances = denseArray(result.balances, args.exchange, 'balance list');
  const accountId =
    (typeof result.multiSignAddress === 'string' && result.multiSignAddress.trim()) ||
    (typeof result.walletAddress === 'string' && result.walletAddress.trim()) ||
    wallet ||
    'owner';
  const asOf = new Date(args.clock()).toISOString();
  return balances.map((entry): AccountBalanceRow => {
    if (!isPlainObject(entry)) {
      throw invalidVenuePayload(args.exchange, 'balance row is malformed');
    }
    const available = nonNegNumber(entry.availableBalance ?? entry.available);
    const locked = nonNegNumber(entry.frozenBalance ?? entry.locked ?? 0);
    const total = nonNegNumber(
      entry.totalBalance ?? (available !== null && locked !== null ? available + locked : null),
    );
    if (available === null || locked === null || total === null) {
      throw invalidVenuePayload(args.exchange, 'balance row omitted valid numeric amounts');
    }
    const quoteToken = typeof entry.quoteToken === 'string' ? entry.quoteToken.trim() : '';
    const currency =
      (typeof entry.currency === 'string' && entry.currency.trim()) ||
      KNOWN_QUOTE_SYMBOLS.get(quoteToken.toLowerCase()) ||
      quoteToken ||
      'USDT';
    return {
      venue: args.venue,
      accountId,
      currency,
      kind: 'collateral',
      total,
      available,
      locked,
      asOf,
      raw: entry,
    };
  });
}

export async function fetchOpenApiPositions(args: {
  venue: string;
  exchange: string;
  maxPages: number;
  clock: () => number;
  getEnvelope: (
    path: string,
    params: Record<string, unknown>,
    apiKey?: string,
  ) => Promise<Record<string, unknown>>;
  walletAddress: string;
  opts?: WalletPagedReadOptions;
}): Promise<AccountPositionRow[]> {
  const wallet = requireChecksumAddress(args.walletAddress, args.exchange);
  const explicitPage = args.opts?.page !== undefined;
  const startPage = parsePageNumber(args.opts?.page, args.exchange, 1);
  const limit = parsePageLimit(args.opts?.limit, args.exchange, 20, 20);
  const asOf = new Date(args.clock()).toISOString();
  const rows: AccountPositionRow[] = [];
  for (let page = startPage; page <= args.maxPages; page += 1) {
    const result = await args.getEnvelope(
      `/positions/user/${wallet}`,
      { page, limit },
      args.opts?.apiKey,
    );
    const total = result.total;
    if (total === 0 && result.list === null) return rows;
    const list = denseArray(result.list, args.exchange, 'positions list');
    if (
      total !== undefined &&
      (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)
    ) {
      throw invalidVenuePayload(args.exchange, 'positions total must be a non-negative integer');
    }
    for (const entry of list) {
      if (!isPlainObject(entry)) {
        throw invalidVenuePayload(args.exchange, 'position row is malformed');
      }
      const marketId = nonEmptyId(entry.marketId);
      if (!marketId) throw invalidVenuePayload(args.exchange, 'position row omitted marketId');
      const outcome = typeof entry.outcome === 'string' ? entry.outcome.trim().toLowerCase() : '';
      rows.push({
        venue: args.venue,
        accountId: wallet,
        positionId: nonEmptyId(entry.positionId),
        marketId,
        canonicalMarketId: `${args.venue}:${marketId}`,
        outcomeId: nonEmptyId(entry.tokenId) ?? nonEmptyId(entry.outcome),
        side: outcome === 'yes' ? 'yes' : outcome === 'no' ? 'no' : null,
        size: nonNegNumber(entry.sharesOwned ?? entry.shares),
        avgEntryPrice: probabilityNumber(entry.avgEntryPrice),
        markPrice: probabilityNumber(entry.markPrice ?? entry.currentPrice),
        unrealizedPnl: finiteNumber(entry.unrealizedPnl),
        realizedPnl: finiteNumber(entry.realizedPnl),
        status: 'open',
        asOf,
        raw: entry,
      });
    }
    if (
      explicitPage ||
      list.length < limit ||
      (typeof total === 'number' && rows.length >= total)
    ) {
      return rows;
    }
  }
  throw invalidVenuePayload(args.exchange, 'positions list exceeded maximum page safety bound');
}

export async function fetchOpenApiFills(args: {
  venue: string;
  exchange: string;
  maxPages: number;
  getEnvelope: (
    path: string,
    params: Record<string, unknown>,
    apiKey?: string,
  ) => Promise<Record<string, unknown>>;
  walletAddress: string;
  opts?: WalletPagedReadOptions;
}): Promise<AccountFillRow[]> {
  const wallet = requireChecksumAddress(args.walletAddress, args.exchange);
  const explicitPage = args.opts?.page !== undefined;
  const startPage = parsePageNumber(args.opts?.page, args.exchange, 1);
  const limit = parsePageLimit(args.opts?.limit, args.exchange, 20, 20);
  const rows: AccountFillRow[] = [];
  for (let page = startPage; page <= args.maxPages; page += 1) {
    const result = await args.getEnvelope(
      `/trade/user/${wallet}`,
      { page, limit },
      args.opts?.apiKey,
    );
    const total = result.total;
    if (total === 0 && result.list === null) return rows;
    const list = denseArray(result.list, args.exchange, 'trades list');
    if (
      total !== undefined &&
      (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)
    ) {
      throw invalidVenuePayload(args.exchange, 'trades total must be a non-negative integer');
    }
    for (const entry of list) {
      if (!isPlainObject(entry)) {
        throw invalidVenuePayload(args.exchange, 'trade row is malformed');
      }
      const marketId = nonEmptyId(entry.marketId);
      if (!marketId) throw invalidVenuePayload(args.exchange, 'trade row omitted marketId');
      const sideText = typeof entry.side === 'string' ? entry.side.trim().toLowerCase() : '';
      const txHash =
        typeof entry.txHash === 'string' && entry.txHash.trim() ? entry.txHash.trim() : null;
      const fillId =
        nonEmptyId(entry.tradeId) ??
        nonEmptyId(entry.tradeNo) ??
        (txHash ? `${txHash}:${rows.length}` : null);
      rows.push({
        venue: args.venue,
        accountId: wallet,
        fillId,
        orderId: nonEmptyId(entry.orderId),
        marketId,
        canonicalMarketId: `${args.venue}:${marketId}`,
        outcomeId: nonEmptyId(entry.tokenId) ?? nonEmptyId(entry.outcome),
        side: sideText === 'buy' || sideText === 'sell' ? sideText : null,
        price: probabilityNumber(entry.price),
        size: nonNegNumber(entry.shares),
        fee: finiteNumber(entry.fee),
        filledAt: epochOrIsoToIso(entry.createdAt),
        txHash,
        raw: entry,
      });
    }
    if (
      explicitPage ||
      list.length < limit ||
      (typeof total === 'number' && rows.length >= total)
    ) {
      return rows;
    }
  }
  throw invalidVenuePayload(args.exchange, 'trades list exceeded maximum page safety bound');
}
