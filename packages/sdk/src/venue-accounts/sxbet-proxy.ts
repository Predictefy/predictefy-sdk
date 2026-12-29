/**
 * SX Bet V3 proxy-wallet funding.
 *
 * V3 makes trading proxy-only: bets are placed, collateralised and paid out through a
 * CREATE2-deterministic contract the account owns, and `POST /orders-v3` answers
 * `PROXY_NOT_DEPLOYED` until it exists. The V2 "enable betting" step — an EIP-2612 permit
 * approving the `TokenTransferProxy` via `POST /orders/approve` — is gone entirely; the
 * successor permit approves a *transfer-to-proxy executor* instead, and moves real USDC
 * from the EOA into the proxy rather than merely granting an allowance.
 *
 * Custody posture is unchanged and deliberate: every signature is produced in the caller's
 * process from the caller's key, Predictefy's SERVERS never see that key or hold the funds
 * (the SDK does hold the caller-supplied key, in the caller's own process), and no server route
 * is involved. `maker` stays the EOA — the proxy holds the money, it never signs.
 *
 * Sources, all retrieved 2026-08-17:
 *   docs.sx.bet/developers/accounts
 *   docs.sx.bet/developers/funding
 *   docs.sx.bet/developers/balances-and-ledger
 *   docs.sx.bet/api-reference/{post-user-deploy-proxy,get-user-proxy,
 *     post-user-transfer-to-proxy,get-user-transfer-to-proxy-status,
 *     get-user-transfer-to-proxy-pending,get-user-balance-v3}
 */
import { parseUnits, type TypedDataField } from 'ethers';
import { ValidationError } from '../errors.js';
import { EVM_ADDRESS_RE } from './shared.js';
import { isSxbetUint256, SXBET_MAX_UNIX_SECONDS } from './sxbet-signing.js';

/**
 * The venue refuses a permit that expires in under an hour ("a permit expiring in
 * fifty-nine minutes is refused even though it is valid ERC-20"). Refuse locally so a
 * doomed permit is never signed, and never burns the one-shot digest.
 */
export const SXBET_PERMIT_MIN_TTL_SECONDS = 60 * 60;

/** The venue's own worked example signs six hours out. Used when no deadline is given. */
export const SXBET_PERMIT_DEFAULT_TTL_SECONDS = 6 * 60 * 60;

/**
 * Added to the venue floor before a caller deadline is accepted. The venue documents the
 * one-hour minimum but not whether it compares inclusively, and a permit signed exactly at
 * the floor is already under it by the time the venue evaluates it.
 */
export const SXBET_PERMIT_SAFETY_MARGIN_SECONDS = 60;

/** Local alias; the guard below reads better than an inline Number.MAX_SAFE_INTEGER. */
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * Known active-asset tokens per chain, from docs.sx.bet/api-reference/references.
 *
 * The permit's `verifyingContract` is the token, and we sign whatever `activeAsset.baseToken`
 * the venue serves — so an unpinned token is a blind-signing primitive exactly like an
 * unpinned order domain would be. The order path already pins its escrow and domain version;
 * this closes the same gap on the funding side while still supporting both hosts. Keyed by
 * chain so a testnet rehearsal cannot be handed a mainnet token or vice versa.
 * Precedent: the Rain base-token allowlist in `rain.ts`.
 *
 * **V3 only.** A legacy V2 capture shows a second base token on chain 4162 (WSX, 18 decimals),
 * so neither this single-token pin nor the `decimals === 6` gate is safe to reuse on any V2
 * path. Both are assertions about the V3 active asset, not about SX Network generally.
 */
export const SXBET_KNOWN_BASE_TOKENS: Readonly<Record<number, string>> = {
  // Mainnet (SX Network).
  4162: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B',
  // Toronto testnet.
  79479957: '0x1BC6326EA6aF2aB8E4b6Bc83418044B1923b2956',
};

/** The venue serves `activeAsset.decimals`; every supported base token is six-decimal USDC. */
export const SXBET_EXPECTED_DECIMALS = 6;

/**
 * Refuse to sign a permit against a token we have not vetted for this chain. Fails closed on
 * an unknown chain too — a chain with no known token is exactly the case where we cannot
 * judge whether the served address is legitimate.
 */
export function assertKnownSxbetBaseToken(baseToken: string, chainId: number): string {
  const expected = SXBET_KNOWN_BASE_TOKENS[chainId];
  if (!expected) {
    throw validation(
      `SX Bet has no known base token for chainId ${chainId}; refusing to sign a permit against an unvetted token`,
    );
  }
  if (expected.toLowerCase() !== baseToken.toLowerCase()) {
    throw validation(
      `SX Bet metadata served base token ${baseToken} for chainId ${chainId}, which does not match the known token ${expected}`,
    );
  }
  return baseToken;
}

/** EIP-2612. The verifying contract is the TOKEN, not the escrow and not the proxy. */
export const SXBET_PERMIT_TYPES: Record<string, TypedDataField[]> = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

/** `GET /user/proxy`. The address is CREATE2-deterministic, so it exists before deployment. */
export interface SxbetProxyWallet {
  address: string;
  /** False means the contract is not on chain yet — trading still fails closed. */
  deployed: boolean;
  /** The Safe governing withdrawals, internal transfers, and signer management. */
  multisigSafeAddress: string | null;
}

/** `POST /user/deploy-proxy`. Asynchronous: `PENDING` means enqueued, not on chain. */
export interface SxbetProxyDeployment {
  /** Null when nothing was enqueued — i.e. the proxy already existed. */
  sessionId: string | null;
  status: 'PENDING' | 'SUCCESS';
  address: string;
}

/** One `(token, escrow)` row from `GET /user/balance-v3`. All amounts are base units. */
export interface SxbetProxyBalanceRow {
  userAddress: string;
  /** The proxy the balance belongs to. */
  wallet: string;
  tokenAddress: string;
  escrowAddress: string;
  availableAmount: string;
  /** Signed delta on `availableAmount` for an unsettled movement. */
  pendingAvailableAmount: string;
  escrowedAmount: string;
  /** Signed delta on `escrowedAmount` for an unsettled movement. */
  pendingEscrowAmount: string;
}

export interface SxbetProxyBalance {
  rows: SxbetProxyBalanceRow[];
  /** The active-asset token these totals are denominated in. */
  tokenAddress: string;
  decimals: number;
  /**
   * `availableAmount + pendingAvailableAmount` for the active asset, in base units.
   * The pending delta is signed, so an in-flight withdrawal reduces it. Absent row = "0".
   */
  spendable: string;
  /** Locked behind open bets — "at risk", not spendable. */
  escrowed: string;
}

/** Unsigned EIP-2612 permit plus the exact body that carries it. Nothing here is signed. */
export interface SxbetProxyDepositPermit {
  typedData: {
    domain: { name: string; version: string; chainId: number; verifyingContract: string };
    types: Record<string, TypedDataField[]>;
    primaryType: 'Permit';
    message: {
      owner: string;
      spender: string;
      value: string;
      nonce: string;
      deadline: string;
    };
  };
  submission: {
    method: 'POST';
    path: '/user/transfer-to-proxy';
    body: {
      owner: string;
      spender: string;
      tokenAddress: string;
      value: string;
      deadline: string;
      signature: '<caller-signed>';
      proxyAddress?: string;
    };
  };
}

/** `POST /user/transfer-to-proxy`. A 200 is RECORDED, never settled. */
export interface SxbetProxyDeposit {
  /**
   * The permit EIP-712 digest, hex WITHOUT the `0x` prefix. It is also why one permit can
   * only ever fund once: a resubmit answers `TRANSFER_ALREADY_SUBMITTED`.
   */
  sessionId: string;
  /**
   * The destination the venue resolved. It is compared against the request only when the
   * caller named a `proxyAddress` explicitly; for a default deposit there is nothing to
   * compare it to, so treat it as the venue's report and check it yourself if it matters.
   */
  proxyAddress: string;
  value: string;
  /** Never `true` here. Poll `fetchProxyDepositStatus` until SUCCESS or FAILED. */
  settled: false;
}

export interface SxbetProxyDepositStatus {
  sessionId: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
}

/**
 * `GET /user/transfer-to-proxy/pending`.
 *
 * The venue is explicit that an empty list is NOT a success signal — it clears on failure
 * too — so the emptiness is named rather than left for a caller to misread.
 */
export interface SxbetPendingProxyDeposits {
  sessionIds: string[];
  /** True when nothing is open. Says nothing about whether the last deposit succeeded. */
  empty: boolean;
}

export interface SxbetProxyDepositPermitParams {
  /** Human decimal token amount, e.g. "500" or 500 for 500 USDC. */
  amount: string | number;
  /**
   * Fallback transfer-to-proxy executor for metadata bodies that omit the published
   * `transferToProxyExecutorAddress`. The published value is authoritative when present.
   * A wrong fallback costs a re-sign with `ERC20_PERMIT_BAD_SPENDER`.
   */
  spender?: string;
  /** Read from `nonces(owner)` on the active-asset token contract. */
  nonce: string | number;
  /** Read from `name()` on the token contract — the EIP-2612 domain name. */
  tokenName: string;
  /** EIP-2612 domain version. "1" for SX Network USDC (proven 2026-07-27 via DOMAIN_SEPARATOR). */
  tokenVersion: string;
  /** Unix seconds. Defaults to six hours out; the venue floor is one hour. */
  deadline?: string | number;
  /** Defaults to the signing wallet. Supplying a different owner is a 401 OWNER_MISMATCH. */
  owner?: string;
  /**
   * Fund a proxy other than your own. The venue checks only that it is deployed and owned —
   * NOT that it is yours — so a stale value silently funds a proxy you cannot bet from and
   * still returns 200. Requires `confirmExternalProxy` so it can never be a typo.
   */
  proxyAddress?: string;
  confirmExternalProxy?: boolean;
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

/** Session ids are the permit digest: 64 hex chars, no `0x`. */
export function assertSxbetSessionId(sessionId: string): string {
  if (typeof sessionId !== 'string' || !/^[0-9a-fA-F]{64}$/.test(sessionId)) {
    throw validation(
      'SX Bet deposit sessionId must be the 64-character permit digest without a 0x prefix',
    );
  }
  return sessionId;
}

export function assertSxbetAddress(value: unknown, label: string): string {
  if (typeof value !== 'string' || !EVM_ADDRESS_RE.test(value)) {
    throw validation(`SX Bet ${label} must be a 42-character hex address`);
  }
  return value;
}

/** Base-unit integer strings only; the venue rejects decimals and signs the exact digits. */
export function assertBaseUnits(value: unknown, label: string): string {
  if (!isSxbetUint256(value) || BigInt(value) <= 0n) {
    throw validation(`SX Bet ${label} must be a positive base-unit integer string`);
  }
  return value;
}

/**
 * Human decimal token amount to base units. Strings are converted digit-for-digit — a
 * funding amount must never round-trip through a float, where 64-bit precision would
 * silently alter what the permit authorises.
 *
 * A `number` is only accepted while it is exactly representable: past 2^53 `String(amount)`
 * already prints a rounded value, so the digits we would sign are not the digits the caller
 * wrote. Those callers are told to pass a string rather than served a silent approximation.
 */
export function parseSxbetTokenAmount(
  amount: string | number,
  decimals: number,
  label: string,
): string {
  if (typeof amount === 'number' && !(Number.isFinite(amount) && Math.abs(amount) <= MAX_SAFE)) {
    throw validation(
      `SX Bet ${label} is not exactly representable as a number; pass it as a string`,
    );
  }
  const text = typeof amount === 'number' ? String(amount) : String(amount ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw validation(`SX Bet ${label} must be a positive decimal amount`);
  }
  // A double keeps 15 significant digits. Past that, a fraction may already have been rounded.
  if (
    typeof amount === 'number' &&
    !Number.isInteger(amount) &&
    text.replace('.', '').replace(/^0+/, '').length > 15
  ) {
    throw validation(
      `SX Bet ${label} is not exactly representable as a number; pass it as a string`,
    );
  }
  let units: bigint;
  try {
    units = parseUnits(text, decimals);
  } catch {
    throw validation(`SX Bet ${label} has more than ${decimals} decimal places`);
  }
  if (units <= 0n) throw validation(`SX Bet ${label} must be greater than 0`);
  if (!isSxbetUint256(units.toString())) throw validation(`SX Bet ${label} is too large`);
  return units.toString();
}

/**
 * Resolve and bound the permit deadline. The venue's floor is one hour, so a caller value
 * inside that window is refused here rather than signed and rejected upstream — a permit
 * digest can only be submitted once, so burning one on a known-bad deadline is avoidable.
 *
 * Both branches validate the clock. A defaulted deadline is derived FROM `nowSeconds`, so an
 * unchecked clock would sign a garbage deadline without any caller input being wrong.
 */
export function resolvePermitDeadline(
  requested: string | number | undefined,
  nowSeconds: number,
): string {
  // Same guard the order path applies in timestampSeconds(); a bad clock fails closed here
  // rather than producing a deadline nobody can explain later.
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) {
    throw validation('SX Bet clock returned an invalid Unix timestamp');
  }
  if (requested === undefined) {
    return String(nowSeconds + SXBET_PERMIT_DEFAULT_TTL_SECONDS);
  }
  const text = typeof requested === 'number' ? String(Math.trunc(requested)) : String(requested);
  if (!/^\d+$/.test(text)) {
    throw validation('SX Bet permit deadline must be Unix seconds as a positive integer');
  }
  const deadline = Number(text);
  if (!Number.isSafeInteger(deadline)) {
    throw validation('SX Bet permit deadline is out of range for Unix seconds');
  }
  // A millisecond value would sign a permit that stays valid for tens of thousands of years.
  if (deadline >= SXBET_MAX_UNIX_SECONDS) {
    throw validation('SX Bet permit deadline must be Unix seconds, not milliseconds');
  }
  // Require the floor PLUS a margin. The venue documents a one-hour minimum but not whether
  // the comparison is inclusive, and a floor-exact permit has already slipped under the floor
  // by the time it is signed, submitted, and evaluated upstream. The margin costs nothing —
  // the venue's own example signs six hours out — and removes a whole class of edge rejection.
  if (deadline - nowSeconds < SXBET_PERMIT_MIN_TTL_SECONDS + SXBET_PERMIT_SAFETY_MARGIN_SECONDS) {
    throw validation(
      `SX Bet requires a permit deadline at least ${
        SXBET_PERMIT_MIN_TTL_SECONDS + SXBET_PERMIT_SAFETY_MARGIN_SECONDS
      } seconds in the future (the venue floor is ${SXBET_PERMIT_MIN_TTL_SECONDS}s plus a submission margin)`,
    );
  }
  return text;
}

/** Base-unit amounts off the wire. Signed: pending deltas are legitimately negative. */
function signedUnits(value: string, label: string): bigint {
  if (!/^-?\d+$/.test(value)) {
    throw validation(`SX Bet balance ${label} is not a base-unit integer`);
  }
  return BigInt(value);
}

/**
 * Sum the spendable balance for one token exactly as the venue documents it:
 * `availableAmount + pendingAvailableAmount`, where the pending delta is SIGNED.
 *
 * `spendable` can legitimately be **negative**: a pending withdrawal larger than the settled
 * available balance is a real venue state, and reporting it as a negative is more honest than
 * clamping to zero, which would hide an account that cannot currently fund an order.
 */
export function selectSxbetSpendable(
  rows: SxbetProxyBalanceRow[],
  tokenAddress: string,
): { spendable: string; escrowed: string } {
  const matching = rows.filter(
    (row) => row.tokenAddress.toLowerCase() === tokenAddress.toLowerCase(),
  );
  let spendable = 0n;
  let escrowed = 0n;
  for (const row of matching) {
    // Parsed through the SDK taxonomy so malformed venue digits raise a typed
    // ValidationError rather than a raw BigInt SyntaxError from deep in a sum.
    spendable += signedUnits(row.availableAmount, 'availableAmount');
    spendable += signedUnits(row.pendingAvailableAmount, 'pendingAvailableAmount');
    escrowed += signedUnits(row.escrowedAmount, 'escrowedAmount');
    escrowed += signedUnits(row.pendingEscrowAmount, 'pendingEscrowAmount');
  }
  return { spendable: spendable.toString(), escrowed: escrowed.toString() };
}
