import {
  Interface,
  MaxUint256,
  TypedDataEncoder,
  ZeroAddress,
  ZeroHash,
  getAddress,
  recoverAddress,
} from 'ethers';
import { asRecord } from '../account/normalize-shared.js';
import { predictfunVenueId } from '../account/registry.js';
import { NetworkError, ValidationError } from '../errors.js';
import { buildQuery } from './shared.js';

export type Protocol = 'LEGACY' | 'PREDICT';
export type Prevention = 'CANCEL_MAKER' | 'CANCEL_TAKER' | 'CANCEL_BOTH';
export const EXCHANGE = '0x00000000009b45227835cf7dFfe6385d4EE937CC';
const GATEWAY = '0x00000000002617C0f2EFfe3a27B1C482f9c41090';
const MIGRATOR = '0x0000000000De75f7289c96C33009A79015e24fe1';
const approvalAbi = new Interface([
  'function approve(address,uint256)',
  'function setApprovalForAll(address,bool)',
]);
const UNIT = 10n ** 18n;

function check(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'predict.fun ' + message,
      retryable: false,
      exchange: predictfunVenueId,
    });
}

function evidence(condition: unknown, field: string): asserts condition {
  if (!condition)
    throw new NetworkError({
      status: 0,
      code: 'VENUE_INVALID_RESPONSE',
      message: 'predict.fun returned invalid ' + field,
      retryable: false,
      exchange: predictfunVenueId,
    });
}

function uint(value: unknown): value is string {
  return (
    typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) <= MaxUint256
  );
}

export function validOrderId(value: unknown): value is string {
  return uint(value) && BigInt(value) < 1n << 64n;
}

/** Recognize a Predict v2 order ID by its 64-bit size (> Number.MAX_SAFE_INTEGER). */
export function isPredictOrderId(value: unknown): value is string {
  return validOrderId(value) && BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER);
}

export type ApprovalAction = 'buy' | 'sell' | 'split' | 'merge' | 'convert' | 'redeem';
export function predictApproval(usdt: string, action: ApprovalAction, allowance = 0n) {
  check(
    typeof allowance === 'bigint' && allowance >= 0n && allowance <= MaxUint256,
    'invalid USDT allowance',
  );
  if (action === 'sell' || action === 'merge' || action === 'convert' || action === 'redeem')
    return null;
  check(action === 'buy' || action === 'split', 'invalid approval action');
  if (allowance === MaxUint256) return null;
  return {
    chainId: 56,
    to: usdt,
    data: approvalAbi.encodeFunctionData('approve', [
      action === 'buy' ? EXCHANGE : GATEWAY,
      MaxUint256,
    ]),
  };
}

export function migrationApproval(legacyConditionalTokens: string) {
  check(
    typeof legacyConditionalTokens === 'string' &&
      /^0x[0-9a-fA-F]{40}$/.test(legacyConditionalTokens) &&
      legacyConditionalTokens !== ZeroAddress,
    'invalid legacy conditional tokens contract',
  );
  return {
    chainId: 56,
    to: getAddress(legacyConditionalTokens),
    data: approvalAbi.encodeFunctionData('setApprovalForAll', [MIGRATOR, true]),
  };
}

export type VenueRead = (path: string) => Promise<unknown>;

// Category and market snapshots must be read together on every order. The market id survives migration.
export async function readMarket(marketId: number, get: VenueRead) {
  check(Number.isSafeInteger(marketId) && marketId > 0, 'invalid market ID');
  const envelope = asRecord(await get('/v1/markets/' + marketId));
  const market = asRecord(envelope?.data);
  evidence(
    envelope?.success === true &&
      market &&
      (market.id === marketId || market.id === String(marketId)),
    'market id',
  );
  const slug = market.categorySlug;
  if (slug === undefined) {
    // Older market responses predate categories and contain only CTF tokens.
    evidence(
      market.protocol === undefined &&
        (!Array.isArray(market.outcomes) ||
          !market.outcomes.some((o) => asRecord(o)?.positionId != null)),
      'category slug',
    );
    return { market, protocol: 'LEGACY' as const };
  }
  evidence(
    typeof slug === 'string' &&
      slug.trim() === slug &&
      slug.length > 0 &&
      slug !== '.' &&
      slug !== '..',
    'category slug',
  );
  const category = asRecord(await get('/v1/categories/' + encodeURIComponent(slug)));
  const data = asRecord(category?.data);
  evidence(
    category?.success === true &&
      data &&
      (data.slug === undefined || data.slug === slug) &&
      (data.protocol === 'LEGACY' || data.protocol === 'PREDICT'),
    'category protocol',
  );
  return { market, protocol: data.protocol };
}

export function resolvePosition(
  market: Record<string, unknown>,
  tokenId: string | undefined,
  side?: 'YES' | 'NO',
) {
  evidence(Array.isArray(market.outcomes) && market.outcomes.length > 0, 'outcomes');
  const requestedIndex = side === 'YES' ? 1 : side === 'NO' ? 2 : undefined;
  const positions = new Set<string>();
  const indexes = new Set<number>();
  let selected: string | undefined;
  for (const raw of market.outcomes) {
    const outcome = asRecord(raw);
    const position = outcome?.positionId;
    const index = outcome?.indexSet;
    evidence(
      outcome &&
        uint(position) &&
        position !== '0' &&
        !positions.has(position) &&
        (index === 1 || index === 2) &&
        !indexes.has(index),
      'position mapping',
    );
    positions.add(position);
    indexes.add(index);
    if (
      tokenId === undefined
        ? index === requestedIndex
        : outcome.onChainId === tokenId || position === tokenId
    ) {
      check(
        !selected && (requestedIndex === undefined || index === requestedIndex),
        'ambiguous or mismatched position',
      );
      selected = position;
    }
  }
  check(selected, 'order does not match this market');
  return selected;
}

export interface FeeQuery {
  positionId: string;
  side: 'BID' | 'ASK';
  price: string;
  shares: string;
  timeInForce: 'GTD' | 'IOC' | 'FOK';
  isPostOnly?: boolean;
}

export async function estimateFee(get: VenueRead, query: FeeQuery) {
  check(asRecord(query), 'invalid fee query');
  const { positionId, side, price, shares, timeInForce, isPostOnly } = query;
  check(
    uint(positionId) &&
      positionId !== '0' &&
      (side === 'BID' || side === 'ASK') &&
      uint(price) &&
      BigInt(price) > 0n &&
      BigInt(price) < UNIT &&
      uint(shares) &&
      shares !== '0' &&
      (timeInForce === 'GTD' || timeInForce === 'IOC' || timeInForce === 'FOK') &&
      (isPostOnly === undefined || (timeInForce === 'GTD' && typeof isPostOnly === 'boolean')),
    'invalid fee query',
  );
  const path =
    '/v2/orders/fee-estimate?' +
    buildQuery({ positionId, side, price, shares, timeInForce, isPostOnly });
  const envelope = asRecord(await get(path));
  const fee = asRecord(envelope?.data);
  evidence(
    envelope?.success === true &&
      fee &&
      uint(fee.requiredCollateral) &&
      uint(fee.maxFee) &&
      uint(fee.collateral) &&
      BigInt(fee.collateral) === (BigInt(price) * BigInt(shares)) / UNIT &&
      (side === 'BID'
        ? BigInt(fee.requiredCollateral) === BigInt(fee.collateral) + BigInt(fee.maxFee)
        : fee.requiredCollateral === '0' && fee.maxFee === '0'),
    'fee estimate',
  );
  return {
    ...fee,
    collateral: fee.collateral,
    maxFee: fee.maxFee,
    requiredCollateral: fee.requiredCollateral,
  };
}

const domain = {
  name: 'predict.fun Exchange',
  version: '1',
  chainId: 56,
  verifyingContract: EXCHANGE,
};
const types = {
  Order: [
    { name: 'salt', type: 'uint256' },
    { name: 'maker', type: 'address' },
    { name: 'positionId', type: 'uint256' },
    { name: 'makerAmount', type: 'uint256' },
    { name: 'takerAmount', type: 'uint256' },
    { name: 'side', type: 'uint8' },
    { name: 'expiration', type: 'uint256' },
    { name: 'builder', type: 'bytes32' },
  ],
};

interface PredictTerms {
  maker: string;
  positionId: string;
  salt: string;
  makerAmount: string;
  takerAmount: string;
  isBuy: boolean;
  expiration: number;
  price: string;
  timeInForce: 'GTD' | 'IOC' | 'FOK';
  isPostOnly?: boolean;
  slippageBps?: number;
  valueBid?: boolean;
  selfTradePrevention?: Prevention;
  builder?: string;
}

export function preparePredictOrder(
  terms: PredictTerms,
  market: Record<string, unknown>,
  now: number,
) {
  const {
    maker,
    positionId,
    makerAmount,
    takerAmount,
    isBuy,
    expiration,
    price,
    timeInForce,
    builder = ZeroHash,
    selfTradePrevention = 'CANCEL_MAKER',
  } = terms;
  const limit = timeInForce === 'GTD';
  check(limit || timeInForce === 'IOC' || timeInForce === 'FOK', 'invalid time in force');
  check(limit || !terms.isPostOnly, 'post-only requires GTD');
  check(typeof builder === 'string' && /^0x[0-9a-fA-F]{64}$/.test(builder), 'invalid builder');
  check(
    selfTradePrevention === 'CANCEL_MAKER' ||
      selfTradePrevention === 'CANCEL_TAKER' ||
      selfTradePrevention === 'CANCEL_BOTH',
    'invalid self-trade prevention',
  );
  check(
    Number.isSafeInteger(expiration) && expiration >= now + 120 && expiration <= now + 30 * 86400,
    'expiration outside 2 minutes to 30 days',
  );
  check(
    uint(price) &&
      BigInt(price) > 0n &&
      BigInt(price) < UNIT &&
      uint(makerAmount) &&
      uint(takerAmount) &&
      makerAmount !== '0' &&
      takerAmount !== '0' &&
      uint(terms.salt) &&
      BigInt(terms.salt) < 2n ** 63n,
    'invalid amounts',
  );
  const shares = isBuy ? takerAmount : makerAmount;
  const collateral = BigInt(isBuy ? makerAmount : takerAmount);
  const product = BigInt(price) * BigInt(shares);
  check(
    isBuy ? collateral >= UNIT : BigInt(shares) >= (limit ? UNIT : UNIT / 100n),
    'order below minimum',
  );
  if (limit) {
    const precision = market.decimalPrecision;
    evidence(
      typeof precision === 'number' &&
        Number.isInteger(precision) &&
        precision >= 0 &&
        precision <= 18,
      'market precision',
    );
    check(BigInt(price) % 10n ** BigInt(18 - precision) === 0n, 'price exceeds market precision');
    check(
      isBuy ? product === collateral * UNIT : product / UNIT === collateral,
      'limit amounts mismatch',
    );
  } else {
    check(
      isBuy
        ? collateral * UNIT * 100n >= product * 99n
        : collateral * UNIT * 100n <= product * 101n,
      'taking amounts mismatch',
    );
  }
  check(
    market.tradingStatus === undefined ||
      market.tradingStatus === 'OPEN' ||
      (market.tradingStatus === 'MATCHING_NOT_ENABLED' && limit && terms.isPostOnly),
    'market does not accept this order',
  );
  const message = {
    salt: terms.salt,
    maker,
    positionId,
    makerAmount,
    takerAmount,
    side: isBuy ? 0 : 1,
    expiration,
    builder,
  };
  const hash = TypedDataEncoder.hash(domain, types, message);
  const slippageBps = terms.slippageBps ?? 0;
  check(
    Number.isSafeInteger(slippageBps) && slippageBps >= 0 && slippageBps <= 10000,
    'invalid slippage',
  );
  const isMinAmountOut = isBuy && terms.valueBid === true && slippageBps > 0;
  const settings = limit
    ? { isPostOnly: terms.isPostOnly ?? false }
    : { slippageBps, isMinAmountOut };
  const controls = { price, timeInForce, selfTradePrevention, ...settings };

  return {
    hash,
    salt: message.salt,
    controls,
    typedData: {
      domain: { ...domain },
      types: { Order: types.Order.map((field) => ({ ...field })) },
      primaryType: 'Order',
      message: { ...message },
    },
    async requiredCollateral(get: VenueRead, available?: string) {
      if (!isBuy) return '0';
      const fee = await estimateFee(get, {
        positionId,
        side: 'BID',
        price,
        // A value bid signs the minimum output, but fees use shares before slippage.
        shares: isMinAmountOut ? String((collateral * UNIT) / BigInt(price)) : shares,
        timeInForce,
        isPostOnly: limit ? (terms.isPostOnly ?? false) : undefined,
      });
      // A taking bid may have signed headroom for slippage above the quoted spend.
      const required = BigInt(fee.requiredCollateral) + (collateral - BigInt(fee.collateral));
      check(
        available === undefined || (uint(available) && BigInt(available) >= required),
        'insufficient available USDT including fees',
      );
      return required.toString();
    },
    payload(signature: string) {
      check(
        typeof signature === 'string' &&
          /^0x[0-9a-fA-F]{130}$/.test(signature) &&
          recoverAddress(hash, signature) === maker,
        'invalid Predict signature',
      );
      return {
        order: {
          ...message,
          builder: builder.toLowerCase() === ZeroHash ? null : builder,
          signature,
          hash,
        },
        ...controls,
      };
    },
  };
}

export function predictReceipt(raw: unknown, hash: string) {
  const response = asRecord(raw);
  const data = asRecord(response?.data);
  evidence(
    response?.success === true &&
      response.error == null &&
      data &&
      validOrderId(data.orderId) &&
      typeof data.orderHash === 'string' &&
      data.orderHash.toLowerCase() === hash.toLowerCase(),
    'Predict order receipt',
  );
  return data.orderId;
}

export function removal(id: string) {
  check(typeof id === 'string', 'invalid order id');
  if (/^0x[0-9a-fA-F]{64}$/.test(id))
    return { path: '/v2/orders/remove-by-hash', body: { hashes: [id.toLowerCase()] } };
  check(validOrderId(id), 'invalid order id');
  return { path: '/v2/orders/remove', body: { ids: [id] } };
}

const outcomes = ['removed', 'pending', 'noop', 'rejected'] as const;
export function removalResult(raw: unknown, id: string) {
  const response = asRecord(raw);
  evidence(
    response &&
      (response.success === undefined || response.success === true) &&
      response.error == null,
    'removal response',
  );
  let result: (typeof outcomes)[number] | undefined;
  for (const status of outcomes) {
    const list = response[status];
    if (list === undefined) continue;
    evidence(Array.isArray(list), 'removal list');
    for (const entry of list) {
      evidence(
        id.startsWith('0x')
          ? typeof entry === 'string' && /^0x[0-9a-fA-F]{64}$/.test(entry)
          : validOrderId(entry),
        'removal id',
      );
      if (entry.toLowerCase() !== id.toLowerCase()) continue;
      evidence(!result, 'duplicate removal id');
      result = status;
    }
  }
  evidence(result, 'removal result');
  return result;
}
