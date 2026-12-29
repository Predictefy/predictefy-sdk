import { subtractDecimal } from '../venue-accounts/lossless-decimal.js';
import type { PredictfunOrderData } from '../venue-accounts/predictfun.js';
import { validOrderId, type Protocol } from '../venue-accounts/predictfun-protocol.js';
import type { AccountFillRow, AccountOpenOrderRow } from './types.js';
import {
  asRecord,
  identifier,
  lowerStringField,
  stringField,
  timestampField,
} from './normalize-shared.js';

// A uint256 has at most 78 decimal digits. Bound parsing before allocating a BigInt.
function amountText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 78 &&
    /^\d+$/.test(value) &&
    BigInt(value) < 1n << 256n
  );
}

/** Predict.fun order amounts use the venue's 18-decimal CTF units. */
function fixed18(value: unknown): number | null {
  if (!amountText(value)) return null;
  const padded = value.padStart(19, '0');
  const whole = padded.slice(0, -18);
  const fraction = padded.slice(-18).replace(/0+$/, '');
  const parsed = Number(fraction ? `${whole}.${fraction}` : whole);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitPrice(order: Record<string, unknown> | null, side: 'buy' | 'sell' | null) {
  if (!order || !side) return null;
  const maker = order.makerAmount;
  const taker = order.takerAmount;
  if (!amountText(maker) || !amountText(taker)) return null;
  const numerator = BigInt(side === 'buy' ? maker : taker);
  const denominator = BigInt(side === 'buy' ? taker : maker);
  if (numerator === 0n || denominator === 0n) return null;
  const precision = 1_000_000_000_000_000n;
  const rounded = (numerator * precision + denominator / 2n) / denominator;
  return Number(rounded) / Number(precision);
}

/** Normalize one owner order while preserving the complete venue row as evidence. */
export function normalizePredictfunOrder(
  raw: PredictfunOrderData,
  accountId = 'owner',
): AccountOpenOrderRow | null {
  if (!asRecord(raw)) return null;
  const predict =
    raw.positionId !== undefined ||
    raw.timeInForce !== undefined ||
    (raw.order === undefined && (raw.price !== undefined || raw.orderId !== undefined));
  const orderId =
    predict && raw.orderId !== undefined ? stringField(raw, 'orderId') : stringField(raw, 'id');
  const marketId = identifier(raw.marketId);
  if (!orderId || !marketId) return null;

  if (predict) {
    if (raw.id !== undefined && raw.id !== orderId) return null;
    if (!validOrderId(orderId) || !amountText(raw.positionId) || raw.positionId === '0')
      return null;
    const limit = raw.timeInForce === 'GTD';
    if (
      raw.timeInForce !== undefined &&
      !limit &&
      raw.timeInForce !== 'IOC' &&
      raw.timeInForce !== 'FOK'
    )
      return null;
    return {
      venue: 'predictfun',
      accountId,
      orderId,
      marketId,
      canonicalMarketId: 'predictfun:' + marketId,
      outcomeId: raw.positionId,
      side: raw.side === 'BID' ? 'buy' : raw.side === 'ASK' ? 'sell' : null,
      orderType: raw.timeInForce === undefined ? null : limit ? 'limit' : 'market',
      limitPrice: limit || raw.timeInForce === undefined ? fixed18(raw.price) : null,
      originalSize: fixed18(raw.amount),
      filledSize: fixed18(raw.amountFilled),
      remainingSize: fixed18(raw.amountRemaining),
      status: lowerStringField(raw, 'status') ?? 'unknown',
      createdAt: timestampField(raw, 'createdAt'),
      updatedAt: timestampField(raw, 'updatedAt'),
      raw,
    };
  }
  const order = asRecord(raw.order);
  const rawSide = order?.side;
  const side = rawSide === 0 ? 'buy' : rawSide === 1 ? 'sell' : null;
  const strategy = lowerStringField(raw, 'strategy');
  const originalSize = fixed18(raw.amount);
  const filledSize = fixed18(raw.amountFilled);

  return {
    venue: 'predictfun',
    accountId,
    orderId,
    marketId,
    canonicalMarketId: `predictfun:${marketId}`,
    outcomeId: order ? stringField(order, 'tokenId') : null,
    side,
    orderType: strategy === 'limit' ? 'limit' : strategy === 'market' ? 'market' : null,
    limitPrice: strategy === 'limit' ? limitPrice(order, side) : null,
    originalSize,
    filledSize,
    remainingSize:
      originalSize !== null && filledSize !== null
        ? subtractDecimal(originalSize, filledSize)
        : null,
    status: lowerStringField(raw, 'status') ?? 'unknown',
    // The documented owner-order response exposes no creation/update timestamps.
    createdAt: null,
    updatedAt: null,
    raw,
  };
}

export interface PredictfunActivity {
  protocol: Protocol;
  eventId: string;
  name: string;
  createdAt: string;
  fill: AccountFillRow | null;
  raw: Record<string, unknown>;
}

const onChainEvents = new Set([
  'MATCH_SUCCESS',
  'CANCEL_ONCHAIN',
  'SPLIT',
  'MERGE',
  'YES_SET_SPLIT',
  'YES_SET_MERGE',
  'NO_SET_SPLIT',
  'NO_SET_MERGE',
  'CONVERT',
  'REDEEM',
]);

export function normalizePredictfunActivity(
  value: unknown,
  protocol: Protocol,
  occurrences?: Map<string, number>,
): PredictfunActivity | null | undefined {
  const raw = asRecord(value);
  if (!raw || (protocol !== 'PREDICT' && protocol !== 'LEGACY')) return null;
  const name = stringField(raw, 'name');
  const createdAt = timestampField(raw, 'createdAt');
  const predict = protocol === 'PREDICT';
  // Unknown non-fill events are skippable. Null still signals a malformed known event.
  if (predict && name && !onChainEvents.has(name)) return undefined;
  if (!name || !createdAt) return null;
  const marketId = identifier(predict ? raw.marketId : asRecord(raw.market)?.id);
  const outcomeId = predict ? raw.positionId : asRecord(raw.outcome)?.onChainId;
  const order = asRecord(raw.order);
  const orderId = stringField(raw, 'orderId');
  const txHash = stringField(raw, 'transactionHash');
  const sizeWei = predict ? raw.amount : raw.amountFilled;
  const priceWei = predict ? raw.price : raw.priceExecuted;
  const feeWei = predict ? raw.fee : asRecord(order?.fee)?.amount;
  if (predict && (name === 'MATCH_SUCCESS' || name === 'CANCEL_ONCHAIN') && !validOrderId(orderId))
    return null;
  const discriminator = [raw.logIndex, raw.eventIndex, raw.id, raw.eventId, raw.fillId].map(
    identifier,
  );
  let eventId = JSON.stringify([
    protocol,
    name,
    createdAt,
    txHash,
    marketId,
    outcomeId,
    orderId,
    raw.orderHash,
    ...discriminator,
    order?.quoteType,
    order?.amount,
    order?.price,
    sizeWei,
    priceWei,
    feeWei,
    raw.collateralAmount,
  ]);
  // Preserve the multiplicity of identical legs even across pages when the venue
  // supplies no unique index. Count per fingerprint so unrelated events do not shift ids.
  if (name === 'MATCH_SUCCESS' && occurrences && !discriminator.some(Boolean)) {
    const ordinal = occurrences.get(eventId) ?? 0;
    occurrences.set(eventId, ordinal + 1);
    eventId = JSON.stringify([eventId, ordinal]);
  }
  const event = { protocol, eventId, name, createdAt, raw };
  if (name !== 'MATCH_SUCCESS') return { ...event, fill: null };
  const size = fixed18(sizeWei);
  const price = fixed18(priceWei);
  const fee = fixed18(feeWei);
  if (
    !marketId ||
    !txHash ||
    !amountText(outcomeId) ||
    outcomeId === '0' ||
    !size ||
    !price ||
    price > 1 ||
    (predict && fee === null)
  )
    return null;
  // Predict activity has no side. The order's owner feed is the source for BID/ASK.
  const side = predict
    ? null
    : order?.quoteType === 'Bid'
      ? 'buy'
      : order?.quoteType === 'Ask'
        ? 'sell'
        : null;
  return {
    ...event,
    fill: {
      venue: 'predictfun',
      accountId: 'owner',
      fillId: eventId,
      orderId,
      marketId,
      canonicalMarketId: 'predictfun:' + marketId,
      outcomeId,
      side,
      price,
      size,
      fee,
      filledAt: createdAt,
      txHash,
      raw,
    },
  };
}
