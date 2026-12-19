import type { AccountBalanceRow, AccountFillRow, AccountOpenOrderRow } from './types.js';
import {
  asRecord,
  decimalField,
  lowerStringField,
  timestampField,
  recordArray,
  stringField,
} from './normalize-shared.js';

const BASIS_POINT_SCALE = 10_000;
const QUANTITY_SCALE = 10_000;

function scaledInteger(raw: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value / QUANTITY_SCALE;
  }
  return null;
}

/** Normalize the two distinct Smarkets account balance concepts. */
export function normalizeSmarketsBalance(
  raw: Record<string, unknown>,
  accountId: string,
): AccountBalanceRow[] {
  const account = asRecord(raw.account);
  if (!account) return [];
  const currency = stringField(account, 'currency');
  if (!currency) return [];
  const balance = decimalField(account, 'balance');
  const available = decimalField(account, 'available_balance');
  const rows: AccountBalanceRow[] = [];
  if (balance !== null) {
    rows.push({
      venue: 'smarkets',
      accountId,
      currency,
      kind: 'cash',
      total: balance,
      available: null,
      locked: null,
      asOf: null,
      raw: account,
    });
  }
  if (available !== null) {
    rows.push({
      venue: 'smarkets',
      accountId,
      currency,
      kind: 'available_to_trade',
      total: available,
      available,
      locked: null,
      asOf: null,
      raw: account,
    });
  }
  return rows;
}

function smarketsOrderType(raw: Record<string, unknown>): 'limit' | 'market' | null {
  const value = lowerStringField(raw, 'type');
  if (value === 'immediate_or_cancel' || value === 'over_the_counter') return 'market';
  if (value === 'good_til_cancelled' || value === 'good_til_halted' || value === 'keep_in_play') {
    return 'limit';
  }
  return null;
}

/** Smarkets prices are percentage basis points: 5000 represents 0.5 probability. */
export function normalizeSmarketsOpenOrders(
  raw: Record<string, unknown>,
  accountId: string,
): AccountOpenOrderRow[] {
  return recordArray(raw, 'orders').flatMap((order) => {
    const orderId = stringField(order, 'id');
    const marketId = stringField(order, 'market_id');
    if (!orderId || !marketId) return [];
    const rawSide = lowerStringField(order, 'side');
    const price = order.price;
    return [
      {
        venue: 'smarkets',
        accountId,
        orderId,
        marketId,
        canonicalMarketId: null,
        outcomeId: stringField(order, 'contract_id'),
        side: rawSide === 'buy' ? 'back' : rawSide === 'sell' ? 'lay' : null,
        orderType: smarketsOrderType(order),
        limitPrice:
          typeof price === 'number' && Number.isSafeInteger(price)
            ? price / BASIS_POINT_SCALE
            : null,
        originalSize: scaledInteger(order, 'quantity_user_currency', 'quantity'),
        filledSize: scaledInteger(order, 'quantity_filled_user_currency', 'quantity_filled'),
        remainingSize: scaledInteger(order, 'quantity_unfilled_user_currency', 'quantity_unfilled'),
        status: lowerStringField(order, 'state') ?? 'unknown',
        createdAt: timestampField(order, 'created_datetime'),
        updatedAt: timestampField(order, 'last_modified_datetime'),
        raw: order,
      },
    ];
  });
}

/** Normalize confirmed order executions from the account statement as fills. */
export function normalizeSmarketsFills(
  raw: Record<string, unknown>,
  accountId: string,
): AccountFillRow[] {
  return recordArray(raw, 'account_activity').flatMap((activity) => {
    if (stringField(activity, 'source') !== 'order.execute.confirm') return [];
    const marketId = stringField(activity, 'market_id');
    if (!marketId) return [];
    const seq = activity.seq;
    const subseq = activity.subseq;
    const rawSide = lowerStringField(activity, 'side');
    const price = activity.price;
    return [
      {
        venue: 'smarkets',
        accountId,
        fillId:
          typeof seq === 'number' &&
          Number.isSafeInteger(seq) &&
          typeof subseq === 'number' &&
          Number.isSafeInteger(subseq)
            ? `${seq}:${subseq}`
            : null,
        orderId: stringField(activity, 'order_id'),
        marketId,
        canonicalMarketId: null,
        outcomeId: stringField(activity, 'contract_id'),
        side: rawSide === 'buy' || rawSide === 'sell' ? rawSide : null,
        price:
          typeof price === 'number' && Number.isSafeInteger(price)
            ? price / BASIS_POINT_SCALE
            : null,
        size: scaledInteger(activity, 'quantity_user_currency', 'quantity'),
        fee: decimalField(activity, 'commission'),
        filledAt: timestampField(activity, 'timestamp'),
        txHash: null,
        raw: activity,
      },
    ];
  });
}
