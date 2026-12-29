import {
  Wallet,
  getBytes,
  hexlify,
  randomBytes,
  solidityPackedKeccak256,
  verifyMessage,
  verifyTypedData,
  ZeroAddress,
  ZeroHash,
  type TypedDataField,
} from 'ethers';
import { ValidationError } from '../errors.js';
import { EVM_ADDRESS_RE } from './shared.js';

export const SXBET_MAINNET_CHAIN_ID = 4162;
export const SXBET_TESTNET_CHAIN_ID = 79479957;
export const SXBET_ODDS_SCALE = 10n ** 20n;
/** Venue-deprecated field. Every maker order must carry exactly this value. */
export const SXBET_DEPRECATED_EXPIRY = 2209006800;
/** Default ladder step; the live value comes from GET /metadata.oddsLadderStepSize. */
export const SXBET_DEFAULT_ODDS_LADDER_STEP = 125n;

export interface SxbetRawOrder {
  marketHash: string;
  maker: string;
  baseToken: string;
  totalBetSize: string;
  percentageOdds: string;
  expiry: number;
  apiExpiry: number;
  executor: string;
  salt: string;
  isMakerBettingOutcomeOne: boolean;
}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange: 'SX Bet',
  });
}

/** A signed amount must fit uint256. The digit cap keeps a huge string away from BigInt. */
export function isSxbetUint256(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,78}$/.test(value) && BigInt(value) < 2n ** 256n;
}

/** Unix seconds only reach this value in the year 5138, so anything above is milliseconds. */
export const SXBET_MAX_UNIX_SECONDS = 100_000_000_000;

/**
 * ethers silently drops an absent domain field from the digest, so an unset chainId would yield
 * a signature that is not bound to any chain. Refuse it before signing.
 */
export function assertSxbetChainId(chainId: unknown): void {
  if (!Number.isSafeInteger(chainId) || (chainId as number) <= 0) {
    throw validation('SX Bet signing requires a positive integer chainId');
  }
}

/** Require every domain field an SX Bet order signature must be bound to. */
export function assertSxbetOrderDomain(domain: {
  name: unknown;
  version: unknown;
  chainId: unknown;
  verifyingContract: unknown;
}): void {
  assertSxbetChainId(domain.chainId);
  const { name, version, verifyingContract } = domain;
  if (typeof name !== 'string' || !name || typeof version !== 'string' || !version) {
    throw validation('SX Bet signing requires a domain name and version');
  }
  if (typeof verifyingContract !== 'string' || !EVM_ADDRESS_RE.test(verifyingContract)) {
    throw validation('SX Bet signing requires a verifyingContract address');
  }
}

export function assertSxbetBet(amount: string, odds: string, outcomeOne: boolean): void {
  if (
    !isSxbetUint256(amount) ||
    BigInt(amount) <= 0n ||
    !isSxbetUint256(odds) ||
    BigInt(odds) <= 0n ||
    BigInt(odds) >= SXBET_ODDS_SCALE ||
    typeof outcomeOne !== 'boolean'
  ) {
    throw validation(
      'SX Bet requires a positive stake, odds inside (0, 10^20) and a boolean outcome',
    );
  }
}

/** Random uint256 transported as a DECIMAL string (orders and fills). */
export function generateSxbetSalt(): string {
  return BigInt(hexlify(randomBytes(32))).toString();
}
/** Random bytes32 hex — the CANCEL domain salt uses this form instead. */
export function generateSxbetCancelSalt(): string {
  return hexlify(randomBytes(32));
}

export function oddsLadderStep(stepSize: bigint): bigint {
  if (stepSize <= 0n) throw validation('SX Bet odds ladder step size must be positive');
  return 10n ** 15n * stepSize;
}
export function checkOddsLadderValid(odds: bigint, stepSize: bigint): boolean {
  return odds % oddsLadderStep(stepSize) === 0n;
}
export function roundDownOddsToNearestStep(odds: bigint, stepSize: bigint): bigint {
  const step = oddsLadderStep(stepSize);
  return (odds / step) * step;
}
/** Taker implied odds are the complement of the OPPOSITE outcome's maker odds. */
export function makerOddsToTakerOdds(makerOdds: bigint): bigint {
  if (makerOdds <= 0n || makerOdds >= SXBET_ODDS_SCALE) {
    throw validation('SX Bet percentageOdds must be between 0 and 10^20 exclusive');
  }
  return SXBET_ODDS_SCALE - makerOdds;
}

/**
 * Hash a maker order EXACTLY as the venue does.
 * NOTE the packed order differs from the JSON field order: salt precedes maker.
 * Source: sxdocs/post-new-order.md, sxdocs/posting-orders.md.
 */
export function hashSxbetOrder(order: SxbetRawOrder): string {
  return solidityPackedKeccak256(
    [
      'bytes32',
      'address',
      'uint256',
      'uint256',
      'uint256',
      'uint256',
      'address',
      'address',
      'bool',
    ],
    [
      order.marketHash,
      order.baseToken,
      order.totalBetSize,
      order.percentageOdds,
      order.expiry,
      order.salt,
      order.maker,
      order.executor,
      order.isMakerBettingOutcomeOne,
    ],
  );
}

/** Maker orders use EIP-191 personal_sign over the RAW digest bytes — never signTypedData. */
export async function signSxbetOrder(
  privateKey: string,
  order: SxbetRawOrder,
): Promise<{ orderHash: string; signature: string }> {
  assertSxbetBet(order.totalBetSize, order.percentageOdds, order.isMakerBettingOutcomeOne);
  if (order.expiry !== SXBET_DEPRECATED_EXPIRY) {
    throw validation(`SX Bet order expiry must be the constant ${SXBET_DEPRECATED_EXPIRY}`);
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(privateKey);
  } catch {
    throw validation('SX Bet privateKey is invalid');
  }
  const orderHash = hashSxbetOrder(order);
  const signature = await wallet.signMessage(getBytes(orderHash));
  // Invariant: never emit a signature that does not recover to the declared maker.
  if (verifyMessage(getBytes(orderHash), signature).toLowerCase() !== order.maker.toLowerCase()) {
    throw validation('SX Bet order signature does not recover to the declared maker');
  }
  return { orderHash, signature };
}

const FILL_TYPES: Record<string, TypedDataField[]> = {
  Details: [
    { name: 'action', type: 'string' },
    { name: 'market', type: 'string' },
    { name: 'betting', type: 'string' },
    { name: 'stake', type: 'string' },
    { name: 'worstOdds', type: 'string' },
    { name: 'worstReturning', type: 'string' },
    { name: 'fills', type: 'FillObject' },
  ],
  FillObject: [
    { name: 'stakeWei', type: 'string' },
    { name: 'marketHash', type: 'string' },
    { name: 'baseToken', type: 'string' },
    { name: 'desiredOdds', type: 'string' },
    { name: 'oddsSlippage', type: 'uint256' },
    { name: 'isTakerBettingOutcomeOne', type: 'bool' },
    { name: 'fillSalt', type: 'uint256' },
    { name: 'beneficiary', type: 'address' },
    { name: 'beneficiaryType', type: 'uint8' },
    { name: 'cashOutTarget', type: 'bytes32' },
  ],
};

export interface SxbetFillArgs {
  marketHash: string;
  baseToken: string;
  stakeWei: string;
  desiredOdds: string;
  oddsSlippage: number;
  isTakerBettingOutcomeOne: boolean;
  fillSalt: string;
}

/**
 * The five "N/A" display strings are INSIDE the signed digest — not decorative.
 * beneficiary/beneficiaryType/cashOutTarget are signature-only (absent from the POST
 * body) and must be exactly ZeroAddress / 0 / ZeroHash or verification fails.
 */
export function buildSxbetFillMessage(args: SxbetFillArgs) {
  return {
    action: 'N/A',
    market: args.marketHash,
    betting: 'N/A',
    stake: 'N/A',
    worstOdds: 'N/A',
    worstReturning: 'N/A',
    fills: {
      stakeWei: args.stakeWei,
      marketHash: args.marketHash,
      baseToken: args.baseToken,
      desiredOdds: args.desiredOdds,
      oddsSlippage: args.oddsSlippage,
      isTakerBettingOutcomeOne: args.isTakerBettingOutcomeOne,
      fillSalt: args.fillSalt,
      beneficiary: ZeroAddress,
      beneficiaryType: 0,
      cashOutTarget: ZeroHash,
    },
  } as const;
}

export async function signSxbetFill(
  privateKey: string,
  args: SxbetFillArgs & { chainId: number; eip712FillHasher: string; domainVersion: string },
): Promise<{
  domain: Record<string, unknown>;
  message: unknown;
  signature: string;
  taker: string;
}> {
  assertSxbetBet(args.stakeWei, args.desiredOdds, args.isTakerBettingOutcomeOne);
  if (!Number.isInteger(args.oddsSlippage) || args.oddsSlippage < 0 || args.oddsSlippage > 100) {
    throw validation('SX Bet oddsSlippage must be an integer between 0 and 100');
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(privateKey);
  } catch {
    throw validation('SX Bet privateKey is invalid');
  }
  const domain = {
    name: 'SX Bet',
    version: args.domainVersion,
    chainId: args.chainId,
    verifyingContract: args.eip712FillHasher,
  };
  assertSxbetOrderDomain(domain);
  const message = buildSxbetFillMessage(args);
  const signature = await wallet.signTypedData(domain, FILL_TYPES, message);
  if (
    verifyTypedData(domain, FILL_TYPES, message, signature).toLowerCase() !==
    wallet.address.toLowerCase()
  ) {
    throw validation('SX Bet fill signature does not recover to the taker');
  }
  return { domain, message, signature, taker: wallet.address };
}

// --- Cancel: three endpoints, three domains. salt lives in the DOMAIN as bytes32 hex,
// --- and there is NO verifyingContract. Do NOT use sxdocs/eip712-signing.md (stale).
const CANCEL_TYPES = {
  orders: {
    Details: [
      { name: 'orderHashes', type: 'string[]' },
      { name: 'timestamp', type: 'uint256' },
    ],
  },
  event: {
    Details: [
      { name: 'sportXeventId', type: 'string' },
      { name: 'timestamp', type: 'uint256' },
    ],
  },
  all: { Details: [{ name: 'timestamp', type: 'uint256' }] },
} satisfies Record<string, Record<string, TypedDataField[]>>;

const CANCEL_DOMAIN_NAMES = {
  orders: 'CancelOrderV2SportX',
  event: 'CancelOrderEventsSportX',
  all: 'CancelAllOrdersSportX',
} as const;

async function signCancel(
  privateKey: string,
  kind: keyof typeof CANCEL_TYPES,
  chainId: number,
  salt: string,
  message: Record<string, unknown> & { timestamp: number },
) {
  assertSxbetChainId(chainId);
  if (typeof salt !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(salt)) {
    throw validation('SX Bet cancel salt must be a 32-byte hex string');
  }
  if (!Number.isSafeInteger(message.timestamp) || message.timestamp <= 0) {
    throw validation('SX Bet cancel timestamp must be a positive integer');
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(privateKey);
  } catch {
    throw validation('SX Bet privateKey is invalid');
  }
  const domain = { name: CANCEL_DOMAIN_NAMES[kind], version: '1.0', chainId, salt };
  const types = CANCEL_TYPES[kind];
  const signature = await wallet.signTypedData(domain, types, message);
  if (
    verifyTypedData(domain, types, message, signature).toLowerCase() !==
    wallet.address.toLowerCase()
  ) {
    throw validation('SX Bet cancel signature does not recover to the maker');
  }
  return { domain, message, signature, maker: wallet.address };
}

export function signSxbetCancelOrders(
  privateKey: string,
  a: { orderHashes: string[]; timestamp: number; chainId: number; salt: string },
) {
  if (a.orderHashes.length === 0) throw validation('SX Bet cancel requires at least one orderHash');
  return signCancel(privateKey, 'orders', a.chainId, a.salt, {
    orderHashes: a.orderHashes,
    timestamp: a.timestamp,
  });
}
export function signSxbetCancelEvent(
  privateKey: string,
  a: { sportXeventId: string; timestamp: number; chainId: number; salt: string },
) {
  return signCancel(privateKey, 'event', a.chainId, a.salt, {
    sportXeventId: a.sportXeventId,
    timestamp: a.timestamp,
  });
}
export function signSxbetCancelAll(
  privateKey: string,
  a: { timestamp: number; chainId: number; salt: string },
) {
  return signCancel(privateKey, 'all', a.chainId, a.salt, { timestamp: a.timestamp });
}
