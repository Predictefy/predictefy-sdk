/**
 * SX Bet V3 order signing.
 *
 * V3 replaces BOTH V2 schemes — the maker's EIP-191 `personal_sign` over a packed
 * keccak digest, and the taker's EIP-712 `EIP712FillHasher` domain — with ONE EIP-712
 * signature over an eight-field `Order` struct. Differences that matter for fund safety:
 *
 *  - `salt` comes BEFORE `expiry` (V2's packed digest had expiry before salt);
 *  - `executor` is gone entirely;
 *  - `expiry` is a real unix-seconds TTL inside the signature (0 = never), replacing
 *    V2's dummy constant 2209006800 plus a separate unsigned `apiExpiry`;
 *  - the complete domain is served by GET /metadata/obv3 — never reconstructed here;
 *  - the wire field is `orderSignature`, not `signature`.
 *
 * Sources, cross-checked and in agreement:
 *   docs.sx.bet/api-reference/eip712-order-signing
 *   docs.sx.bet/developers/migrate-to-v3
 * Both retrieved 2026-08-16.
 */
import { Wallet, hexlify, randomBytes, verifyTypedData, type TypedDataField } from 'ethers';
import { assertSxbetBet, assertSxbetOrderDomain, SXBET_MAX_UNIX_SECONDS } from './sxbet-signing.js';
import { ValidationError } from '../errors.js';

/** Rests on the book; IOC/FOK execute immediately and never rest. */
export type SxbetTimeInForce = 'GTC' | 'IOC' | 'FOK';

export interface SxbetV3Domain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}

/** The signed struct, field-for-field and in signing order. */
export interface SxbetV3RawOrder {
  marketHash: string;
  baseToken: string;
  totalBetSize: string;
  percentageOdds: string;
  salt: string;
  /** Unix seconds; 0 means never. Signed, so changing a TTL means re-signing. */
  expiry: number;
  maker: string;
  isMakerBettingOutcomeOne: boolean;
}

/** Field order is consensus-critical: salt precedes expiry, and executor is absent. */
export const SXBET_V3_ORDER_TYPES: Record<string, TypedDataField[]> = {
  Order: [
    { name: 'marketHash', type: 'bytes32' },
    { name: 'baseToken', type: 'address' },
    { name: 'totalBetSize', type: 'uint256' },
    { name: 'percentageOdds', type: 'uint256' },
    { name: 'salt', type: 'uint256' },
    { name: 'expiry', type: 'uint256' },
    { name: 'maker', type: 'address' },
    { name: 'isMakerBettingOutcomeOne', type: 'bool' },
  ],
};

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange: 'SX Bet',
  });
}

/** V3 salts are random bytes32 hex, carried into a uint256 field. */
export function generateSxbetV3Salt(): string {
  return hexlify(randomBytes(32));
}

/**
 * Sign one V3 order. The signature is verified back to the declared maker before it
 * is returned — an order that does not recover to its own maker is never emitted.
 */
export async function signSxbetV3Order(
  privateKey: string,
  order: SxbetV3RawOrder,
  domain: SxbetV3Domain,
): Promise<{ orderSignature: string; maker: string }> {
  assertSxbetBet(order.totalBetSize, order.percentageOdds, order.isMakerBettingOutcomeOne);
  assertSxbetOrderDomain(domain);
  if (
    !Number.isSafeInteger(order.expiry) ||
    order.expiry < 0 ||
    order.expiry >= SXBET_MAX_UNIX_SECONDS
  ) {
    throw validation('SX Bet V3 order expiry must be a non-negative Unix timestamp in seconds');
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(privateKey);
  } catch {
    throw validation('SX Bet privateKey is invalid');
  }
  if (wallet.address.toLowerCase() !== order.maker.toLowerCase()) {
    throw validation('SX Bet V3 order maker must be the signing wallet address');
  }
  const orderSignature = await wallet.signTypedData(domain, SXBET_V3_ORDER_TYPES, order);
  if (
    verifyTypedData(domain, SXBET_V3_ORDER_TYPES, order, orderSignature).toLowerCase() !==
    order.maker.toLowerCase()
  ) {
    throw validation('SX Bet V3 order signature does not recover to the declared maker');
  }
  return { orderSignature, maker: wallet.address };
}
