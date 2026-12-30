import {
  SigningKey,
  TypedDataEncoder,
  Wallet,
  computeAddress,
  formatUnits,
  getAddress,
  keccak256,
  parseUnits,
  recoverAddress,
} from 'ethers';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import { validId } from '../direct-transport/wal-state.js';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  receipt as directReceipt,
  record as directRecord,
} from '../direct-transport/adapters/shared.js';
import { NetworkError, NotSupportedError, PredictefyError, ValidationError } from '../errors.js';
import {
  SXBET_DEFAULT_ODDS_LADDER_STEP,
  SXBET_DEPRECATED_EXPIRY,
  SXBET_MAINNET_CHAIN_ID,
  SXBET_ODDS_SCALE,
  SXBET_TESTNET_CHAIN_ID,
  checkOddsLadderValid,
  generateSxbetCancelSalt,
  generateSxbetSalt,
  signSxbetCancelAll,
  signSxbetCancelEvent,
  signSxbetCancelOrders,
  signSxbetFill,
  signSxbetOrder,
  type SxbetRawOrder,
} from './sxbet-signing.js';
import {
  SXBET_V3_ORDER_TYPES,
  generateSxbetV3Salt,
  signSxbetV3Order,
  type SxbetTimeInForce,
  type SxbetV3Domain,
  type SxbetV3RawOrder,
} from './sxbet-signing-v3.js';
import {
  assertBaseUnits,
  assertKnownSxbetBaseToken,
  assertSxbetAddress,
  assertSxbetSessionId,
  parseSxbetTokenAmount,
  resolvePermitDeadline,
  SXBET_EXPECTED_DECIMALS,
  SXBET_KNOWN_BASE_TOKENS,
  selectSxbetSpendable,
  SXBET_PERMIT_TYPES,
  type SxbetPendingProxyDeposits,
  type SxbetProxyBalance,
  type SxbetProxyBalanceRow,
  type SxbetProxyDeployment,
  type SxbetProxyDeposit,
  type SxbetProxyDepositPermit,
  type SxbetProxyDepositPermitParams,
  type SxbetProxyDepositStatus,
  type SxbetProxyWallet,
} from './sxbet-proxy.js';
import { sxbetSdkConfig, type SxbetApiVersion, type SxbetSdkConfig } from './sxbet-version.js';
import type { SxbetCreateOrderParams, SxbetOrder, SxbetVenueCredentials } from './types.js';
import { EVM_ADDRESS_RE, fetchVenueJson, orderWrite, resolveFetch } from './shared.js';
import { plainDecimal, subtractDecimal } from './lossless-decimal.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

const DEFAULT_SXBET_BASE_URL = 'https://api.sx.bet';
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT_RE = /^\d+$/;
const SIGNED_INT_RE = /^-?\d+$/;
const SXBET_SIGNATURE_65_RE = /^0x[0-9a-fA-F]{130}$/;
const UINT256_MAX = (1n << 256n) - 1n;
const SXBET_V3_ORDER_ENCODER = TypedDataEncoder.from(SXBET_V3_ORDER_TYPES);
type SxbetCancelBucket = 'cancelled' | 'notCancelled' | 'unconfirmed';
const SXBET_V3_CANCEL_BUCKETS: readonly SxbetCancelBucket[] = [
  'cancelled',
  'notCancelled',
  'unconfirmed',
];
const BASE_TOKEN_DECIMALS = 6;
const MAX_MAKER_MARKETS = 3;
const MAX_IN_FLIGHT_FILLS = 10;
// Runaway guard for the V3 mass-cancel drain loop; see drainMassCancel.
const MAX_MASS_CANCEL_BATCHES = 20;
// The migration guide states the V3 EIP-712 domain version is "1" (V2 used "1.0").
const SXBET_V3_DOMAIN_VERSION = '1';
// V2 defaulted apiExpiry to one hour; V3's signed expiry keeps that posture for resting
// orders, bounds takers tightly, and rejects anything beyond two years as a units mistake.
const V3_DEFAULT_GTC_TTL_SECONDS = 60 * 60;
const V3_TAKER_TTL_SECONDS = 60;
const V3_MAX_TTL_SECONDS = 2 * 365 * 24 * 60 * 60;

interface SxbetResponse<T> {
  status?: string;
  data?: T;
  errorCode?: string;
}

interface SxbetMetadataResponse {
  executorAddress?: unknown;
  EIP712FillHasher?: unknown;
  domainVersion?: unknown;
  oddsLadderStepSize?: unknown;
  makerOrderMinimums?: unknown;
  takerMinimums?: unknown;
  addresses?: unknown;
}

interface SxbetMetadata {
  executorAddress: string;
  eip712FillHasher: string;
  domainVersion: string;
  oddsLadderStepSize: bigint;
  baseToken: string;
  makerMinimum: bigint;
  takerMinimum: bigint;
}

/** GET /metadata/obv3 — the venue now serves the complete signing domain. */
interface SxbetMetadataV3 {
  domain: SxbetV3Domain;
  baseToken: string;
  /** Preferred permit spender when the venue publishes it; older metadata may omit it. */
  transferToProxyExecutorAddress?: string;
  /**
   * `activeAsset.decimals`, read rather than assumed. Every supported base token is
   * six-decimal USDC and loadMetadataV3 fails closed on anything else: a served value we
   * silently ignored would mis-scale both permit amounts and reported balances, and
   * over-reporting a balance is the direction that is not fail-safe.
   */
  decimals: number;
  oddsLadderStepSize: bigint;
  /** `orderSizeMinimumBaseUnits` — the floor for `totalBetSize` on EVERY order. */
  orderMinimum: bigint;
  /**
   * `minRestingOrderSizeBaseUnits` — NOT an order floor. It is the venue-side dust rule: a
   * partial-fill remainder below it is discarded and the order closes `FILLED`. Parsed and
   * validated so malformed metadata still fails closed, but never checked against an order.
   */
  restingMinimum: bigint;
}

interface SxbetNewOrdersResponse {
  orders?: unknown;
  statuses?: unknown;
  inserted?: unknown;
}

interface SxbetFillResponse {
  fillHash?: unknown;
  isPartialFill?: unknown;
  totalFilled?: unknown;
  averageOdds?: unknown;
}

export interface SxbetPendingFill extends SxbetOrder {
  /** Acceptance is only PENDING; it is not an on-chain settlement claim. */
  tradeStatus: 'PENDING';
  isPartialFill: boolean;
  totalFilled: string;
  averageOdds: string;
}

export interface SxbetPendingCancelFill {
  fillHash: string;
  pendingFillAmount: string;
}

export interface SxbetCancelledOrder {
  orderHash: string;
  status?: string;
  pendingFillAmount?: string;
  pendingFills: SxbetPendingCancelFill[];
  settled: boolean;
}

export interface SxbetNotCancelledOrder {
  orderHash: string;
  reason: string;
}

export interface SxbetCancelResult {
  cancelledCount: number;
  orders: SxbetCancelledOrder[];
  notCancelled: SxbetNotCancelledOrder[];
  settled: boolean;
  /**
   * V3 mass-cancel routes only. `true` means open orders remain beyond this batch and the
   * route must be called again — the venue's own instruction is "Loop until false".
   * `cancelAllOrders`/`cancelOrdersByEvent` already loop internally; this is surfaced so a
   * caller that hits the bounded ceiling can see the work is unfinished.
   */
  hasMore?: boolean;
}

/** Actionable first-use failure for wallets without a registered sx.bet account. */
export class SxbetKycRequiredError extends ValidationError {}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange: 'SX Bet',
  });
}

function unsupported(verb: string, reason: string): NotSupportedError {
  return new NotSupportedError({
    status: 501,
    code: 'NOT_SUPPORTED',
    message: `SX Bet ${verb} is not supported: ${reason}`,
    retryable: false,
    exchange: 'SX Bet',
  });
}

function venueMessage(code: string): string {
  switch (code) {
    case 'INSUFFICIENT_KYC':
      return 'SX Bet wallet needs a registered sx.bet account before it can fill orders; register this wallet at sx.bet and retry';
    case 'INSUFFICIENT_BALANCE':
      return 'SX Bet rejected the order because the maker token balance is insufficient';
    case 'INVALID_MARKET':
      return 'SX Bet rejected the order because the market is invalid';
    case 'ORDERS_ALREADY_EXIST':
      return 'SX Bet rejected the order because it already exists';
    case 'TOO_MANY_DIFFERENT_MARKETS':
      return `SX Bet accepts at most ${MAX_MAKER_MARKETS} distinct markets per order post`;
    case 'META_TX_RATE_LIMIT_REACHED':
      return `SX Bet permits at most ${MAX_IN_FLIGHT_FILLS} concurrent in-flight fills`;
    // V3 proxy-wallet funding vocabulary. Each names the corrective action, because every
    // one of these is recoverable only by changing the request and re-signing.
    case 'PROXY_NOT_DEPLOYED':
      return 'SX Bet V3 trading requires a deployed proxy wallet; call deployProxyWallet first';
    case 'ERC20_PERMIT_BAD_SPENDER':
      return 'SX Bet rejected the permit spender; it is a signed field, so a correct spender must be re-signed';
    case 'ERC20_PERMIT_SIGNATURE_MISMATCH':
      return 'SX Bet accepted the permit deadline, spender and token but could not recover the signature; check the nonce, token name and chainId in the signing domain';
    case 'TRANSFER_ALREADY_SUBMITTED':
      return 'SX Bet has already recorded this permit; one permit funds at most once, so sign a new one with the next nonce';
    case 'TRANSFER_NOT_FOUND':
      return 'SX Bet does not recognise this deposit sessionId for the authenticated account';
    case 'OWNER_MISMATCH':
      return 'SX Bet permit owner must be the authenticated account';
    default:
      return `SX Bet rejected the request with ${code}`;
  }
}

/** The default salt is random, so repeating an order call after a lost answer signs a second one. */
const RECONCILE_ORDERS = 'check your SX Bet orders and trades';

function venueError(code: string): ValidationError {
  const ErrorType = code === 'INSUFFICIENT_KYC' ? SxbetKycRequiredError : ValidationError;
  return new ErrorType({
    status: 400,
    code,
    message: venueMessage(code),
    retryable: false,
    exchange: 'SX Bet',
  });
}

const IGNORE_REJECTION = (): void => {};
/** A rejected value thrown by a hostile getter is suppressed this many levels deep, no more. */
const MAX_SUPPRESS_DEPTH = 2;

/**
 * Attaches a no-op rejection handler to a native promise whose `constructor` or
 * `[Symbol.species]` is hostile, so `then` cannot throw before the handler is attached.
 * `constructor` (or, when it cannot be shadowed, the constructor's species) is shadowed
 * BEFORE `then` runs, so a hostile getter is not invoked by `then`. Every descriptor it
 * changes is restored in `finally`.
 */
function attachIgnoredRejectionThroughHostileSpecies(
  promise: Promise<unknown>,
  depth: number,
): boolean {
  const restores: Array<() => void> = [];
  // An undefined species makes `then` fall back to the default Promise constructor.
  const shadowSpecies = (ctor: unknown): void => {
    if ((typeof ctor !== 'object' && typeof ctor !== 'function') || ctor === null) return;
    if (ctor === Promise) return;
    const species = Reflect.getOwnPropertyDescriptor(ctor, Symbol.species);
    if (species !== undefined && !species.configurable) return;
    if (Reflect.defineProperty(ctor, Symbol.species, { value: undefined, configurable: true })) {
      restores.push(() =>
        species === undefined
          ? void Reflect.deleteProperty(ctor, Symbol.species)
          : void Reflect.defineProperty(ctor, Symbol.species, species),
      );
    }
  };
  const shadowOwnOrProtoConstructor = (target: object): boolean => {
    const desc = Reflect.getOwnPropertyDescriptor(target, 'constructor');
    if (desc === undefined || desc.configurable) {
      if (Reflect.defineProperty(target, 'constructor', { value: undefined, configurable: true })) {
        restores.push(() =>
          desc === undefined
            ? void Reflect.deleteProperty(target, 'constructor')
            : void Reflect.defineProperty(target, 'constructor', desc),
        );
        return true;
      }
      return false;
    }
    if (desc.writable) {
      if (Reflect.set(target, 'constructor', undefined)) {
        restores.push(() => void Reflect.set(target, 'constructor', desc.value));
        return true;
      }
    }
    return false;
  };
  try {
    const own = Reflect.getOwnPropertyDescriptor(promise, 'constructor');
    let shadowed = shadowOwnOrProtoConstructor(promise);
    if (!shadowed && own === undefined) {
      // Non-extensible promise with an inherited constructor: walk the prototype chain.
      // Prefer shadowing an extensible intermediate prototype or the holder itself so an
      // inherited throwing constructor getter (including a non-configurable ancestor getter
      // or a tampered Promise.prototype getter) is bypassed and restored cleanly.
      let holder = Reflect.getPrototypeOf(promise);
      let extensibleIntermediate: object | null = null;
      const visited = new Set<object>([promise]);
      let hops = 0;
      let foundConstructor = false;
      while (holder && holder !== Object.prototype && !visited.has(holder) && hops < 32) {
        visited.add(holder);
        hops += 1;
        const holderDesc = Reflect.getOwnPropertyDescriptor(holder, 'constructor');
        if (holderDesc !== undefined) {
          foundConstructor = true;
          const isNormalPromiseProto =
            holder === Promise.prototype && 'value' in holderDesc && holderDesc.value === Promise;
          if (!isNormalPromiseProto) {
            shadowed =
              (extensibleIntermediate !== null &&
                shadowOwnOrProtoConstructor(extensibleIntermediate)) ||
              shadowOwnOrProtoConstructor(holder);
          }
          break;
        }
        if (
          extensibleIntermediate === null &&
          holder !== Promise.prototype &&
          Reflect.isExtensible(holder)
        ) {
          extensibleIntermediate = holder;
        }
        holder = Reflect.getPrototypeOf(holder);
      }
      // Only when the walk stopped at a cycle or the hop limit before finding a constructor,
      // shadow the nearest extensible intermediate prototype so Promise.prototype.then never
      // traverses deeper prototypes or a cyclic chain.
      if (
        !foundConstructor &&
        !shadowed &&
        extensibleIntermediate !== null &&
        holder !== null &&
        holder !== Object.prototype
      ) {
        shadowed = shadowOwnOrProtoConstructor(extensibleIntermediate);
      }
    }
    if (!shadowed) {
      // Locked own constructor, or non-configurable inherited constructor: shadow its species.
      shadowSpecies(
        own !== undefined && 'value' in own
          ? own.value
          : (promise as { constructor?: unknown }).constructor,
      );
    }
    Promise.prototype.then.call(promise, undefined, IGNORE_REJECTION);
    return true;
  } catch (innerErr) {
    // A hostile getter may throw a second rejected promise; it must not go unhandled.
    suppressRejectedValue(innerErr, depth + 1);
    return false;
  } finally {
    for (const restore of restores.reverse()) {
      try {
        restore();
      } catch {
        // A descriptor that cannot be restored must not escape cleanup.
      }
    }
  }
}

/**
 * Marks a value's rejection as handled without awaiting it. Safe on hostile native promises
 * (throwing `constructor`, `[Symbol.species]`, or spoofed `[Symbol.toStringTag]`) and on
 * throwing thenables; never throws.
 */
function suppressRejectedValue(value: unknown, depth = 0): void {
  if (depth >= MAX_SUPPRESS_DEPTH) return;
  if (typeof value !== 'object' && typeof value !== 'function') return;
  if (value === null) return;
  try {
    if (attachIgnoredRejectionThroughHostileSpecies(value as Promise<unknown>, depth)) {
      return;
    }
    if (typeof (value as { then?: unknown }).then === 'function') {
      Promise.resolve(value).then(undefined, IGNORE_REJECTION);
    }
  } catch (err) {
    // A hostile thenable must never escape cleanup.
    suppressRejectedValue(err, depth + 1);
  }
}

/** Fire-and-forget cancel of an unread response body; never awaited, never throws. */
function cancelResponseBody(response: Response): void {
  try {
    const body = response.body;
    const cancel = body?.cancel;
    if (typeof cancel === 'function') suppressRejectedValue(cancel.call(body));
  } catch (err) {
    suppressRejectedValue(err);
  }
}

function invalidResponse(message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'INVALID_RESPONSE',
    message,
    retryable: false,
    exchange: 'SX Bet',
  });
}

function amountUnits(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw validation('SX Bet order amount must be greater than 0');
  }
  try {
    const units = parseUnits(plainDecimal(amount), BASE_TOKEN_DECIMALS);
    if (units <= 0n) throw validation("SX Bet order amount is below the token's minimum unit");
    return units;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw validation(`SX Bet order amount has more than ${BASE_TOKEN_DECIMALS} decimal places`);
  }
}

function probabilityUnits(price: number): bigint {
  if (!Number.isFinite(price) || price <= 0 || price >= 1) {
    throw validation('SX Bet price must be between 0 and 1 exclusive');
  }
  try {
    return parseUnits(plainDecimal(price), 20);
  } catch {
    throw validation('SX Bet price has more than 20 decimal places');
  }
}

function sameAsciiIgnoreCase(left: string, right: string): boolean {
  if (left === right) return true;
  const len = left.length;
  if (len !== right.length) return false;
  for (let i = 0; i < len; i++) {
    const a = left.charCodeAt(i);
    const b = right.charCodeAt(i);
    if (a === b) continue;
    const aLower = a >= 65 && a <= 90 ? a + 32 : a;
    const bLower = b >= 65 && b <= 90 ? b + 32 : b;
    if (aLower !== bLower) return false;
  }
  return true;
}

function regionEqualsIgnoreCaseAscii(source: string, len: number, target: string): boolean {
  if (len !== target.length) return false;
  for (let i = 0; i < len; i++) {
    const a = source.charCodeAt(i);
    const b = target.charCodeAt(i);
    if (a === b) continue;
    const aLower = a >= 65 && a <= 90 ? a + 32 : a;
    const bLower = b >= 65 && b <= 90 ? b + 32 : b;
    if (aLower !== bLower) return false;
  }
  return true;
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return 0;
}

function writeHex32(hex: string, target: Uint8Array, offset: number): void {
  for (let i = 0; i < 32; i++) {
    target[offset + i] =
      (hexNibble(hex.charCodeAt(2 + i * 2)) << 4) | hexNibble(hex.charCodeAt(3 + i * 2));
  }
}

function toLowerAsciiIfNeeded(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 65 && c <= 90) return value.toLowerCase();
  }
  return value;
}

function uintString(value: string, label: string): string {
  if (!UINT_RE.test(value)) throw validation(`${label} must be an unsigned decimal integer`);
  const parsed = BigInt(value);
  if (parsed > UINT256_MAX) throw validation(`${label} exceeds uint256`);
  return parsed.toString();
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function tokenValue(values: unknown, token: string): string | null {
  const map = record(values);
  if (!map) return null;
  const direct = map[token];
  if (typeof direct === 'string' && UINT_RE.test(direct)) return direct;
  for (const key in map) {
    if (!Object.hasOwn(map, key)) continue;
    if (sameAsciiIgnoreCase(key, token)) {
      const val = map[key];
      return typeof val === 'string' && UINT_RE.test(val) ? val : null;
    }
  }
  return null;
}

function configuredChainId(baseUrl: string): number {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.toronto.sx.bet'
      ? SXBET_TESTNET_CHAIN_ID
      : SXBET_MAINNET_CHAIN_ID;
  } catch {
    return SXBET_MAINNET_CHAIN_ID;
  }
}

/**
 * Map the documented `outcome.state` enum onto the normalized order status.
 * RESTED / PARTIAL_FILL_RESTED leave liquidity on the book; PARTIAL_FILL_DONE discarded its
 * remainder; TIMEOUT means the venue reported no outcome before the wait deadline, which is
 * genuinely unknown rather than a failure. Source: docs.sx.bet/api-reference/post-orders-v3.
 */
function v3OrderStatus(state: string | null, timeInForce: SxbetTimeInForce): SxbetOrder['status'] {
  switch (state) {
    case 'FULLY_FILLED':
      return 'filled';
    case 'RESTED':
    case 'PARTIAL_FILL_RESTED':
      return 'open';
    case 'PARTIAL_FILL_DONE':
    case 'CANCELLED':
      // The remainder was discarded or the order never rested; `filled` carries what landed.
      return 'canceled';
    case 'TIMEOUT':
      return 'pending';
    default:
      // No outcome block: the submission was accepted but nothing is known yet.
      return timeInForce === 'GTC' ? 'open' : 'pending';
  }
}

function parseMarketCore(
  marketId: string,
  outcomeId: string,
  side: 'buy' | 'sell',
): {
  marketHash: string;
  isBettingOutcomeOne: boolean;
} {
  const marketHash = marketId.startsWith('sxbet:') ? marketId.slice(6) : marketId;
  if (!HASH_RE.test(marketHash)) {
    throw validation('SX Bet marketId must be sxbet:{marketHash} or a bare bytes32 marketHash');
  }
  const hashPos = outcomeId.indexOf('#');
  const suffixCode = hashPos === -1 ? -1 : outcomeId.charCodeAt(hashPos + 1);
  if (
    hashPos !== marketHash.length ||
    outcomeId.length !== hashPos + 2 ||
    (suffixCode !== 48 && suffixCode !== 49) ||
    !regionEqualsIgnoreCaseAscii(outcomeId, hashPos, marketHash)
  ) {
    throw validation('SX Bet outcomeId must be {marketHash}#0 or {marketHash}#1');
  }
  const outcomeOne = suffixCode === 48;
  // Selling one outcome has the same protocol direction as betting its opposite.
  return {
    marketHash,
    isBettingOutcomeOne: side === 'buy' ? outcomeOne : !outcomeOne,
  };
}

function parseMarket(params: SxbetCreateOrderParams): {
  marketHash: string;
  isBettingOutcomeOne: boolean;
} {
  return parseMarketCore(params.marketId, params.outcomeId, params.side);
}

function checkedHash(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HASH_RE.test(value)) {
    throw invalidResponse(`SX Bet ${label} response was not a bytes32 hash`);
  }
  return value;
}

/** Client-side signer and venue-direct REST client for SX Bet. */
export class SxbetAccountClient {
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: SxbetVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  private readonly clock: () => number;
  private readonly chainId: number;
  #wallet?: Wallet;
  private metadataPromise?: Promise<SxbetMetadata>;
  private metadataV3Promise?: Promise<SxbetMetadataV3>;
  private inFlightFills = 0;
  private readonly config: SxbetSdkConfig;

  constructor(
    opts: {
      credentials?: SxbetVenueCredentials;
      fetchImpl?: typeof fetch;
      baseUrl?: string;
      clock?: () => number;
      /** Pin an API generation; defaults to the SXBET_API_VERSION switch. */
      apiVersion?: SxbetApiVersion;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
    } = {},
  ) {
    this.volume = new VenueVolumeSink('sxbet', opts);
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    // Explicit option wins; otherwise honour SXBET_API_BASE_URL exactly as the venues and
    // live packages do, so one env var moves a rehearsal to testnet everywhere at once.
    // Without this, a runbook that only sets the env var would place REAL mainnet orders.
    this.#baseUrl = (
      opts.baseUrl ??
      process.env.SXBET_API_BASE_URL ??
      DEFAULT_SXBET_BASE_URL
    ).replace(/\/+$/, '');
    this.clock = opts.clock ?? Date.now;
    this.chainId = configuredChainId(this.#baseUrl);
    this.config = sxbetSdkConfig(opts.apiVersion);
  }

  /**
   * Build, sign, and submit a maker limit or taker fill directly to SX Bet.
   * Fills return PENDING honestly. Track final SUCCESS/FAILED through the
   * `recent_trades:global` WebSocket or by polling `GET /trades?bettor=...`.
   *
   * **Both tracking paths are V2 ONLY, and V2 dies 2026-08-25 10:00 ET.**
   * `GET /trades?bettor=` has no public V3 successor — V3 states outright that there is no
   * public per-user trade query — and the V3 tape (`recent_trades_v3:global`) publishes no
   * `bettor`, so neither route attributes a fill to a wallet once the cutover lands. Nothing
   * here is silently repointed at a successor that does not exist; submit behavior is
   * unchanged, only the follow-up read disappears. Under V3, reconcile from your own
   * submit responses and the keyed proxy path instead.
   */
  async createOrder(params: SxbetCreateOrderParams): Promise<SxbetOrder | SxbetPendingFill> {
    const order = await this.submitCreateOrder(params);
    // 2026-12-02: one placed observation after the venue accepts; never changes this result.
    const hashPos = order.outcomeId.indexOf('#');
    this.volume.placed({
      instrumentId: order.marketId,
      // The venue outcome id is `{marketHash}#{0|1}`, and `#` is not a valid wire id character.
      outcomeId: hashPos === -1 ? null : order.outcomeId.slice(hashPos + 1),
      orderId: order.id,
      quantity: sdkVolumeAmount(order.amount, 'base-token'),
      limitPrice: order.type === 'limit' ? sdkVolumeAmount(order.price, 'probability') : null,
      side: order.side,
      orderType: order.type,
    });
    return order;
  }

  private async submitCreateOrder(
    params: SxbetCreateOrderParams,
  ): Promise<SxbetOrder | SxbetPendingFill> {
    // TypeScript exposes one order; guard untyped callers before a venue batch can be attempted.
    if (Array.isArray(params)) {
      const markets = new Set(
        (params as unknown[]).map((item) => String(record(item)?.marketId ?? '')),
      );
      if (markets.size > MAX_MAKER_MARKETS) throw venueError('TOO_MANY_DIFFERENT_MARKETS');
      throw validation('SX Bet createOrder accepts exactly one order');
    }
    if (!params || typeof params.marketId !== 'string' || typeof params.outcomeId !== 'string') {
      throw validation('SX Bet requires a valid marketId and outcomeId');
    }
    if (params.side !== 'buy' && params.side !== 'sell') {
      throw validation('SX Bet order side must be buy or sell');
    }
    if (params.type !== 'market' && params.type !== 'limit') {
      throw validation('SX Bet order type must be market or limit');
    }
    const market = parseMarket(params);
    const amount = amountUnits(params.amount);
    const requested = probabilityUnits(params.price);
    // A sell bets on the opposite outcome. Complement in atoms to preserve the exact limit.
    const price = params.side === 'sell' ? SXBET_ODDS_SCALE - requested : requested;
    this.requireWallet();
    if (this.config.version === 'v3') {
      // V3 collapses maker-post and taker-fill into one endpoint; timeInForce decides.
      return this.placeV3Order(params, market, amount, price);
    }
    if (params.type === 'market') {
      if (
        !Number.isInteger(params.slippage ?? 0) ||
        (params.slippage ?? 0) < 0 ||
        (params.slippage ?? 0) > 100
      ) {
        throw validation(
          'SX Bet oddsSlippage must be an integer between 0 and 100 for the weighted average',
        );
      }
      return this.withFillSlot(() => this.fillOrder(params, market, amount, price));
    }
    return this.placeMakerOrder(params, market, amount, price);
  }

  /** Cancel one order, preserving pending-fill and partial-cancellation details. */
  async cancelOrder(orderId: string): Promise<SxbetCancelResult> {
    return this.cancelOrders([orderId]);
  }

  /** Cancel a native order batch; a 2xx response is not treated as zero-fill finality. */
  async cancelOrders(orderIds: string[]): Promise<SxbetCancelResult> {
    if (orderIds.length === 0) throw validation('SX Bet cancel requires at least one orderHash');
    for (const orderId of orderIds) {
      if (!HASH_RE.test(orderId)) throw validation('SX Bet orderId must be an order hash');
    }
    if (this.config.version === 'v3') {
      // V3: no signature, no salt, no timestamp — DELETE with the key, body is ids.
      return this.cancelRequest(this.config.paths.cancelOrders, {
        orders: orderIds.map((orderId) => ({ orderId })),
      });
    }
    const privateKey = this.requirePrivateKey();
    await this.metadata();
    const timestamp = this.timestampSeconds();
    const salt = generateSxbetCancelSalt();
    const signed = await signSxbetCancelOrders(privateKey, {
      orderHashes: orderIds,
      timestamp,
      chainId: this.chainId,
      salt,
    });
    return this.cancelRequest('/orders/cancel/v2', {
      orderHashes: orderIds,
      signature: signed.signature,
      salt,
      maker: signed.maker,
      timestamp,
    });
  }

  async cancelOrdersByEvent(sportXeventId: string): Promise<SxbetCancelResult> {
    if (!sportXeventId.trim()) throw validation('SX Bet sportXeventId is required');
    if (this.config.version === 'v3') {
      // eventId is a QUERY parameter in V3, and the request carries no body.
      return this.drainMassCancel(
        `${this.config.paths.cancelEvent}?eventId=${encodeURIComponent(sportXeventId)}`,
      );
    }
    const privateKey = this.requirePrivateKey();
    await this.metadata();
    const timestamp = this.timestampSeconds();
    const salt = generateSxbetCancelSalt();
    const signed = await signSxbetCancelEvent(privateKey, {
      sportXeventId,
      timestamp,
      chainId: this.chainId,
      salt,
    });
    return this.cancelRequest('/orders/cancel/event', {
      sportXeventId,
      signature: signed.signature,
      salt,
      maker: signed.maker,
      timestamp,
    });
  }

  async cancelAllOrders(): Promise<SxbetCancelResult> {
    if (this.config.version === 'v3') {
      return this.drainMassCancel(this.config.paths.cancelAll);
    }
    const privateKey = this.requirePrivateKey();
    await this.metadata();
    const timestamp = this.timestampSeconds();
    const salt = generateSxbetCancelSalt();
    const signed = await signSxbetCancelAll(privateKey, {
      timestamp,
      chainId: this.chainId,
      salt,
    });
    return this.cancelRequest('/orders/cancel/all', {
      signature: signed.signature,
      salt,
      maker: signed.maker,
      timestamp,
    });
  }

  /** Register or refresh the API-key-only heartbeat dead-man switch. */
  async armHeartbeat(intervalSeconds: number): Promise<unknown> {
    if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0) {
      throw validation('SX Bet heartbeat intervalSeconds must be a positive integer');
    }
    if (this.config.version === 'v3') {
      // V3 renames the field and drops `requestor`; the timer keys off the API key.
      if (intervalSeconds > 3600) {
        throw validation('SX Bet V3 heartbeat timeoutSeconds must be between 0 and 3600');
      }
      return this.request(this.config.paths.heartbeat, {
        method: 'POST',
        headers: this.heartbeatHeaders(),
        body: JSON.stringify({ timeoutSeconds: intervalSeconds }),
      });
    }
    return this.request(this.config.paths.heartbeat, {
      method: 'POST',
      headers: this.heartbeatHeaders(),
      body: JSON.stringify({ interval: intervalSeconds }),
    });
  }

  /** Disable the API-key-only heartbeat without changing trading credentials. */
  async disarmHeartbeat(): Promise<unknown> {
    if (this.config.version === 'v3') {
      // V2's /heartbeat/cancel has no V3 successor: timeoutSeconds 0 clears the timer.
      return this.request(this.config.paths.heartbeatCancel, {
        method: 'POST',
        headers: this.heartbeatHeaders(),
        body: JSON.stringify({ timeoutSeconds: 0 }),
      });
    }
    return this.request(this.config.paths.heartbeatCancel, {
      method: 'POST',
      headers: this.heartbeatHeaders(),
      body: JSON.stringify({}),
    });
  }

  async buildOrder(_params: SxbetCreateOrderParams): Promise<never> {
    throw unsupported('buildOrder', 'createOrder signs and submits atomically in-process');
  }

  async submitOrder(_built: unknown): Promise<never> {
    throw unsupported('submitOrder', 'detached signed artifacts are intentionally not exposed');
  }

  async fetchOrder(_orderId: string): Promise<never> {
    throw unsupported('fetchOrder', 'this client exposes venue-direct trading writes only');
  }

  async fetchOpenOrders(_marketId?: string): Promise<never> {
    throw unsupported('fetchOpenOrders', 'this client exposes venue-direct trading writes only');
  }

  async fetchClosedOrders(): Promise<never> {
    throw unsupported('fetchClosedOrders', 'this client exposes venue-direct trading writes only');
  }

  async fetchAllOrders(): Promise<never> {
    throw unsupported('fetchAllOrders', 'this client exposes venue-direct trading writes only');
  }

  async fetchMyTrades(): Promise<never> {
    throw unsupported('fetchMyTrades', 'this client exposes venue-direct trading writes only');
  }

  async fetchPositions(): Promise<never> {
    throw unsupported('fetchPositions', 'this client exposes venue-direct trading writes only');
  }

  async fetchBalance(): Promise<never> {
    throw unsupported(
      'fetchBalance',
      this.config.version === 'v3'
        ? 'use fetchProxyBalance: V3 balances live in the proxy wallet, one row per (token, escrow)'
        : 'the venue REST contract does not expose spendable balance truth',
    );
  }

  // ---------------------------------------------------------------------------
  // V3 proxy-wallet funding. Client-side only: the caller's key signs the permit
  // in-process, Predictefy never holds funds or keys, and no server route exists.
  // ---------------------------------------------------------------------------

  /**
   * `GET /user/proxy`. The address is CREATE2-deterministic and is returned whether or not
   * the contract exists, so `deployed` — not the presence of an address — is the readiness
   * signal. Trading fails closed with `PROXY_NOT_DEPLOYED` until it is true.
   */
  async fetchProxyWallet(): Promise<SxbetProxyWallet> {
    this.requireV3('fetchProxyWallet');
    const data = record(
      await this.request<unknown>('/user/proxy', {
        method: 'GET',
        headers: this.keyedHeaders(),
      }),
    );
    const safe = data?.multisigSafeAddress;
    return {
      address: assertSxbetAddress(data?.obv3ProxyWalletAddress, 'proxy wallet address'),
      deployed: data?.deployed === true,
      multisigSafeAddress: typeof safe === 'string' && EVM_ADDRESS_RE.test(safe) ? safe : null,
    };
  }

  /**
   * `POST /user/deploy-proxy`. Asynchronous and idempotent: a repeat call on a live proxy
   * returns the same deterministic address with a null `sessionId`. `PENDING` means
   * enqueued, so poll `fetchProxyWallet` until `deployed` is true before trading.
   */
  async deployProxyWallet(): Promise<SxbetProxyDeployment> {
    this.requireV3('deployProxyWallet');
    const data = record(
      await this.request<unknown>('/user/deploy-proxy', {
        method: 'POST',
        headers: this.keyedHeaders(),
      }),
    );
    const status = data?.status;
    if (status !== 'PENDING' && status !== 'SUCCESS') {
      throw invalidResponse('SX Bet deploy-proxy returned an unknown deployment status');
    }
    const sessionId = data?.sessionId;
    return {
      sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
      status,
      address: assertSxbetAddress(data?.proxyWalletAddress, 'proxy wallet address'),
    };
  }

  /**
   * `GET /user/balance-v3`. Balances are per `(token, escrow)` pair and belong to the PROXY,
   * not the EOA — which is why the V2 chain-read balance path stops seeing trading capital
   * under V3. `spendable` follows the venue's own formula: available plus the SIGNED pending
   * delta. An empty array is a normal 200 for an account that has never been funded.
   */
  async fetchProxyBalance(): Promise<SxbetProxyBalance> {
    this.requireV3('fetchProxyBalance');
    const metadata = await this.metadataV3();
    const data = record(
      await this.request<unknown>('/user/balance-v3', {
        method: 'GET',
        headers: this.keyedHeaders(),
      }),
    );
    const raw = data?.balances;
    if (!Array.isArray(raw)) {
      throw invalidResponse('SX Bet balance-v3 did not return a balances array');
    }
    const rows = raw.map((entry) => this.parseBalanceRow(entry));
    const { spendable, escrowed } = selectSxbetSpendable(rows, metadata.baseToken);
    return {
      rows,
      tokenAddress: metadata.baseToken,
      // Served, not assumed — loadMetadataV3 already refused anything but six.
      decimals: metadata.decimals,
      spendable,
      escrowed,
    };
  }

  /**
   * Build the unsigned EIP-2612 permit that funds the proxy. Nothing is signed or sent —
   * hand the typed data to any wallet (MetaMask, a hardware signer) and submit the result
   * through `submitProxyDeposit`. Use `depositToProxy` to do both with the configured key.
   *
   * `tokenName`, `tokenVersion` and `nonce` are caller-supplied because this SDK holds no
   * RPC connection: read them from `name()` and `nonces(owner)` on the active-asset token.
   * The token address and chainId come from `GET /metadata/obv3`, so the permit follows
   * whichever host the client is pointed at instead of hardcoding a network.
   */
  async buildProxyDepositPermit(
    params: SxbetProxyDepositPermitParams,
  ): Promise<SxbetProxyDepositPermit> {
    this.requireV3('buildProxyDepositPermit');
    const metadata = await this.metadataV3();
    // The permit's verifyingContract IS this token, so signing against whatever address the
    // venue happens to serve would be blind signing — the same gap the order path already
    // closes by pinning its escrow and domain version. Pinned per chain so both hosts work.
    const baseToken = assertKnownSxbetBaseToken(metadata.baseToken, metadata.domain.chainId);
    const owner = params.owner
      ? assertSxbetAddress(params.owner, 'permit owner')
      : this.requireWallet().address;
    // Mainnet began publishing the executor on 2026-08-22. Prefer that venue-owned value;
    // older/environment-specific metadata keeps the explicit caller fallback fail-closed.
    const spender = assertSxbetAddress(
      metadata.transferToProxyExecutorAddress ?? params.spender,
      'permit spender',
    );
    const value = parseSxbetTokenAmount(params.amount, metadata.decimals, 'permit amount');
    const nonce = uintString(String(params.nonce), 'SX Bet permit nonce');
    const deadline = resolvePermitDeadline(params.deadline, Math.floor(this.clock() / 1000));
    if (!params.tokenName) throw validation('SX Bet permit tokenName is required');
    if (!params.tokenVersion) throw validation('SX Bet permit tokenVersion is required');
    // Funding a proxy that is not yours is a documented 200 that strands the money, so the
    // caller has to say so twice before we will even build the payload.
    if (params.proxyAddress !== undefined && params.confirmExternalProxy !== true) {
      throw validation(
        'SX Bet proxyAddress funds a proxy the venue does not verify as yours; pass confirmExternalProxy: true to accept that risk',
      );
    }
    const proxyAddress = params.proxyAddress
      ? assertSxbetAddress(params.proxyAddress, 'proxyAddress')
      : undefined;
    return {
      typedData: {
        domain: {
          name: params.tokenName,
          version: params.tokenVersion,
          chainId: metadata.domain.chainId,
          verifyingContract: baseToken,
        },
        types: SXBET_PERMIT_TYPES,
        primaryType: 'Permit',
        message: { owner, spender, value, nonce, deadline },
      },
      submission: {
        method: 'POST',
        path: '/user/transfer-to-proxy',
        body: {
          owner,
          spender,
          tokenAddress: baseToken,
          value,
          deadline,
          signature: '<caller-signed>',
          ...(proxyAddress ? { proxyAddress } : {}),
        },
      },
    };
  }

  /**
   * `POST /user/transfer-to-proxy` with a permit signed elsewhere. A 200 means RECORDED,
   * never settled — the returned `settled: false` says so in the type. The venue's echoed
   * `proxyAddress` is verified against an explicitly requested one, which is the documented
   * single chance to catch a stale destination before the money moves.
   */
  async submitProxyDeposit(
    permit: SxbetProxyDepositPermit,
    signature: string,
  ): Promise<SxbetProxyDeposit> {
    this.requireV3('submitProxyDeposit');
    if (!SXBET_SIGNATURE_65_RE.test(signature)) {
      throw validation('SX Bet permit signature must be a 65-byte hex string');
    }
    // This entry point relays a permit built anywhere — by hand, by an older SDK, by another
    // process — so nothing about its shape is guaranteed by our own types. Read every field
    // defensively: a malformed permit must fail as a typed ValidationError, not as a
    // TypeError thrown from inside a pin helper.
    const permitChainId = Number(record(record(permit?.typedData)?.domain)?.chainId);
    const permitToken = assertSxbetAddress(
      record(record(permit?.submission)?.body)?.tokenAddress,
      'permit tokenAddress',
    );
    if (!Number.isSafeInteger(permitChainId) || permitChainId <= 0) {
      throw validation('SX Bet permit typedData.domain.chainId must be a positive integer');
    }
    // The permit declares its own chain, so pinning against that alone is self-referential:
    // a self-consistent mainnet permit would relay through a testnet-configured client. The
    // signature still commits to mainnet and the venue would reject it, but checking against
    // the client's own host restores the cross-host intent on this path too.
    if (permitChainId !== this.chainId) {
      throw validation(
        `SX Bet permit is for chainId ${permitChainId} but this client is configured for ${this.chainId} (${this.#baseUrl})`,
      );
    }
    // Re-assert the token pin: the token is what the signature's verifyingContract commits to.
    assertKnownSxbetBaseToken(permitToken, permitChainId);
    const body = { ...permit.submission.body, signature };
    const data = record(
      await this.request<unknown>(permit.submission.path, {
        method: 'POST',
        headers: this.keyedHeaders(),
        body: JSON.stringify(body),
      }),
    );
    const proxyAddress = assertSxbetAddress(data?.proxyAddress, 'deposit proxyAddress');
    const requested = permit.submission.body.proxyAddress;
    if (requested && !sameAsciiIgnoreCase(requested, proxyAddress)) {
      throw invalidResponse(
        `SX Bet routed the deposit to ${proxyAddress}, not the requested ${requested}`,
      );
    }
    // The echoed value is checked for the same reason as the destination: the permit is
    // already signed by now, so a venue echo that disagrees with what we authorised means
    // the recorded deposit is not the one the caller approved. Raise instead of returning
    // a receipt whose amount nobody verified.
    const value = assertBaseUnits(String(data?.value ?? ''), 'deposit value');
    if (value !== permit.submission.body.value) {
      throw invalidResponse(
        `SX Bet recorded a deposit of ${value}, not the signed ${permit.submission.body.value}`,
      );
    }
    return {
      sessionId: assertSxbetSessionId(String(data?.sessionId ?? '')),
      proxyAddress,
      value,
      settled: false,
    };
  }

  /**
   * Sign the funding permit with the configured key and submit it, mirroring how
   * `createOrder` signs and submits atomically. The key never leaves this process.
   */
  async depositToProxy(params: SxbetProxyDepositPermitParams): Promise<SxbetProxyDeposit> {
    this.requireV3('depositToProxy');
    const wallet = this.requireWallet();
    const permit = await this.buildProxyDepositPermit({ ...params, owner: wallet.address });
    const signature = await wallet.signTypedData(
      permit.typedData.domain,
      SXBET_PERMIT_TYPES,
      permit.typedData.message,
    );
    return this.submitProxyDeposit(permit, signature);
  }

  /**
   * `GET /user/transfer-to-proxy/status`. The only authority on one deposit's outcome —
   * poll until SUCCESS or FAILED, then confirm the money with `fetchProxyBalance`.
   */
  async fetchProxyDepositStatus(sessionId: string): Promise<SxbetProxyDepositStatus> {
    this.requireV3('fetchProxyDepositStatus');
    const id = assertSxbetSessionId(sessionId);
    const data = record(
      await this.request<unknown>(
        `/user/transfer-to-proxy/status?sessionId=${encodeURIComponent(id)}`,
        { method: 'GET', headers: this.keyedHeaders() },
      ),
    );
    const status = data?.status;
    if (status !== 'PENDING' && status !== 'SUCCESS' && status !== 'FAILED') {
      throw invalidResponse('SX Bet deposit status returned an unknown state');
    }
    return { sessionId: id, status };
  }

  /**
   * `GET /user/transfer-to-proxy/pending`. Open deposits only. The venue is explicit that
   * an empty list is NOT proof the last deposit succeeded — it clears on failure too — so
   * `empty` is surfaced as its own field rather than inferred from `sessionIds.length`.
   */
  async fetchPendingProxyDeposits(): Promise<SxbetPendingProxyDeposits> {
    this.requireV3('fetchPendingProxyDeposits');
    const data = record(
      await this.request<unknown>('/user/transfer-to-proxy/pending', {
        method: 'GET',
        headers: this.keyedHeaders(),
      }),
    );
    const raw = data?.sessionIds;
    if (!Array.isArray(raw)) {
      throw invalidResponse('SX Bet pending deposits did not return a sessionIds array');
    }
    const sessionIds = raw.map((id) => assertSxbetSessionId(String(id)));
    return { sessionIds, empty: sessionIds.length === 0 };
  }

  /**
   * No withdrawal exists in the V3 REST contract — the whole documented surface is the
   * sx.bet UI (or the Arbitrum native bridge for large amounts), and the Safe attached to
   * the proxy authorises it. Refused rather than emulated: moving funds out on a guess is
   * the one mistake this path must never make.
   */
  async withdrawFromProxy(): Promise<never> {
    throw unsupported(
      'withdrawFromProxy',
      'the venue publishes no withdrawal endpoint; withdrawals and proxy-to-proxy transfers are Safe-authorised through the sx.bet app',
    );
  }

  /** Every proxy route is V3-only; V2 has no proxy model at all. */
  private requireV3(verb: string): void {
    if (this.config.version !== 'v3') {
      throw unsupported(
        verb,
        'proxy wallets exist only in SX Bet V3; set SXBET_API_VERSION=v3 or pass apiVersion',
      );
    }
  }

  /** Authenticated non-trading routes. V3 keys every /user route. */
  private keyedHeaders(): Record<string, string> {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      [this.config.apiKeyHeader]: this.requireApiKey(),
    };
  }

  private parseBalanceRow(entry: unknown): SxbetProxyBalanceRow {
    const row = record(entry);
    const signed = (value: unknown, label: string): string => {
      if (typeof value !== 'string' || !SIGNED_INT_RE.test(value)) {
        throw invalidResponse(`SX Bet balance row ${label} is not a base-unit integer`);
      }
      return value;
    };
    return {
      userAddress: assertSxbetAddress(row?.userAddress, 'balance userAddress'),
      wallet: assertSxbetAddress(row?.wallet, 'balance wallet'),
      tokenAddress: assertSxbetAddress(row?.tokenAddress, 'balance tokenAddress'),
      escrowAddress: assertSxbetAddress(row?.escrowAddress, 'balance escrowAddress'),
      availableAmount: signed(row?.availableAmount, 'availableAmount'),
      pendingAvailableAmount: signed(row?.pendingAvailableAmount, 'pendingAvailableAmount'),
      escrowedAmount: signed(row?.escrowedAmount, 'escrowedAmount'),
      pendingEscrowAmount: signed(row?.pendingEscrowAmount, 'pendingEscrowAmount'),
    };
  }

  /**
   * V3 order placement: one signed EIP-712 order to POST /orders-v3. `timeInForce`
   * replaces the V2 endpoint split — GTC rests (the old maker post), IOC executes
   * immediately and cancels the remainder (the old taker fill). `waitForOutcome`
   * keeps the synchronous behaviour this client's contract already promises.
   *
   * The V2 slippage vocabulary is gone: `percentageOdds` IS the worst acceptable
   * price, so a caller-supplied slippage is refused rather than silently dropped.
   */
  /**
   * Resolve the SIGNED expiry, which in V3 is the only tamper-proof bound on an order.
   *
   * Two hazards this closes. First, V2 defaulted `apiExpiry` to one hour; defaulting V3 to
   * `0` would silently convert every existing caller's order into a never-expiring one at
   * cutover. Second, `timeInForce` rides UNSIGNED on the wire, so a body-level IOC→GTC flip
   * against a valid signature turns an intended immediate order into a standing offer — and
   * `expiry: 0` would make that offer permanent. The signed expiry is the only thing that
   * still binds in that scenario, so a non-GTC order is never allowed to be unbounded.
   *
   * `0` (never) stays reachable, but only explicitly and only for GTC.
   */
  private resolveV3Expiry(requested: number | undefined, timeInForce: SxbetTimeInForce): number {
    const now = Math.floor(this.clock() / 1000);
    if (requested === undefined) {
      // Default: match V2's one-hour posture for resting orders; bound takers tightly.
      return timeInForce === 'GTC' ? now + V3_DEFAULT_GTC_TTL_SECONDS : now + V3_TAKER_TTL_SECONDS;
    }
    if (!Number.isSafeInteger(requested) || requested < 0) {
      throw validation('SX Bet apiExpiry must be a non-negative Unix timestamp in seconds');
    }
    if (requested === 0) {
      if (timeInForce !== 'GTC') {
        throw validation(
          `SX Bet ${timeInForce} orders may not use expiry 0: timeInForce is not signed, so an unbounded expiry would leave a permanent standing offer if it is altered in transit`,
        );
      }
      return 0;
    }
    // Sanity band. A seconds/milliseconds mix-up lands ~1000x in the future, and an expiry
    // already in the past is a dead order rather than an intent.
    if (requested <= now) {
      throw validation('SX Bet apiExpiry is in the past; the order would expire immediately');
    }
    if (requested > now + V3_MAX_TTL_SECONDS) {
      throw validation(
        'SX Bet apiExpiry is further than two years out; it looks like milliseconds rather than seconds',
      );
    }
    return requested;
  }

  private async placeV3Order(
    params: SxbetCreateOrderParams,
    market: { marketHash: string; isBettingOutcomeOne: boolean },
    amount: bigint,
    percentageOdds: bigint,
  ): Promise<SxbetOrder> {
    if (params.slippage !== undefined) {
      throw validation(
        'SX Bet V3 removed oddsSlippage: percentageOdds is the worst price you will accept',
      );
    }
    const metadata = await this.metadataV3();
    const timeInForce: SxbetTimeInForce = params.type === 'market' ? 'IOC' : 'GTC';
    // Only resting orders are ladder-constrained, matching the V2 rule.
    if (
      timeInForce === 'GTC' &&
      !checkOddsLadderValid(percentageOdds, metadata.oddsLadderStepSize)
    ) {
      throw validation('SX Bet maker price is off the odds ladder configured by metadata');
    }
    // `orderSizeMinimumBaseUnits` is the floor for EVERY order, whatever its time-in-force:
    // docs.sx.bet/api-reference/references §"B. Runtime values" defines it as "the floor for
    // `totalBetSize`" and defines `minRestingOrderSizeBaseUnits` as a venue-side dust floor —
    // "a partial-fill remainder below this is discarded and the order closes FILLED". The
    // remainder rule is applied by the venue after matching, so it is never a floor we check.
    // This corrects an earlier reading that let a GTC between the two values through; it
    // would have been venue-rejected. See PROVENANCE.md open question 2.
    if (amount < metadata.orderMinimum) {
      throw validation(
        'SX Bet order amount is below orderSizeMinimum, the metadata floor for every order',
      );
    }
    const wallet = this.requireWallet();
    // V2's dummy 2209006800 constant plus unsigned apiExpiry become ONE signed TTL.
    const expiry = this.resolveV3Expiry(params.apiExpiry, timeInForce);
    const order: SxbetV3RawOrder = {
      marketHash: market.marketHash,
      baseToken: metadata.baseToken,
      totalBetSize: amount.toString(),
      percentageOdds: percentageOdds.toString(),
      salt: params.salt ?? generateSxbetV3Salt(),
      expiry,
      maker: wallet.address,
      isMakerBettingOutcomeOne: market.isBettingOutcomeOne,
    };
    const signed = await signSxbetV3Order(this.requirePrivateKey(), order, metadata.domain);
    const write = this.request<unknown>(this.config.paths.createOrder, {
      method: 'POST',
      headers: this.tradingHeaders(),
      body: JSON.stringify({
        // timeInForce is required on the wire but is NOT one of the eight signed
        // fields, so it is attached here rather than to the struct that was signed.
        orders: [{ ...order, timeInForce, orderSignature: signed.orderSignature }],
        waitForOutcome: true,
      }),
    });
    const data = await orderWrite(write, RECONCILE_ORDERS);
    const rows = record(data)?.orders;
    const row = record(Array.isArray(rows) ? rows[0] : undefined);
    // Check the venue's own rejection FIRST: a FAILED submission may omit or malform the
    // orderId, and hash-validating first would bury the actionable reason under
    // INVALID_RESPONSE. Top-level status is accept/reject, independent of any fill outcome.
    if (row?.status === 'FAILED') {
      throw venueError(typeof row.reason === 'string' ? row.reason : 'ORDER_FAILED');
    }
    const orderId = checkedHash(row?.orderId, 'orderId');
    const outcome = record(row?.outcome);
    const state = typeof outcome?.state === 'string' ? outcome.state : null;
    // timeInForce is NOT signed, so the only proof the venue honoured it is the outcome it
    // reports back. An IOC/FOK can never rest (the docs: "IOC/FOK orders skip ACTIVE"), so a
    // RESTED result means our unsigned intent was not applied — surface that loudly instead
    // of handing back a "market order" that is actually a standing offer.
    if (timeInForce !== 'GTC' && (state === 'RESTED' || state === 'PARTIAL_FILL_RESTED')) {
      throw invalidResponse(
        `SX Bet accepted a ${timeInForce} order but reported ${state}: the order is resting, not immediate`,
      );
    }
    const fillAmount = typeof outcome?.fillAmount === 'string' ? outcome.fillAmount : null;
    const filled =
      fillAmount && UINT_RE.test(fillAmount)
        ? Number(formatUnits(fillAmount, BASE_TOKEN_DECIMALS))
        : 0;
    return {
      id: orderId,
      marketId: params.marketId,
      outcomeId: params.outcomeId,
      side: params.side,
      type: params.type === 'market' ? 'market' : 'limit',
      price: params.price,
      amount: params.amount,
      // Mapped from the documented outcome enum. These are ENGINE outcomes, not on-chain
      // finality; the bet is only irreversible once it reaches LOCKED on the account channel.
      status: v3OrderStatus(state, timeInForce),
      filled,
      remaining: Math.max(subtractDecimal(params.amount, filled), 0),
      timestamp: this.clock(),
      txHash: null,
      chain: 'sx-network',
    };
  }

  private async placeMakerOrder(
    params: SxbetCreateOrderParams,
    market: { marketHash: string; isBettingOutcomeOne: boolean },
    amount: bigint,
    percentageOdds: bigint,
  ): Promise<SxbetOrder> {
    const metadata = await this.metadata();
    // Maker odds alone use the network-configured ladder; taker floors deliberately do not.
    if (!checkOddsLadderValid(percentageOdds, metadata.oddsLadderStepSize)) {
      throw validation('SX Bet maker price is off the odds ladder configured by metadata');
    }
    if (amount < metadata.makerMinimum) {
      throw validation('SX Bet maker amount is below the metadata minimum for the base token');
    }
    const wallet = this.requireWallet();
    const apiExpiry = params.apiExpiry ?? this.timestampSeconds() + 60 * 60;
    if (!Number.isSafeInteger(apiExpiry) || apiExpiry <= 0) {
      throw validation('SX Bet apiExpiry must be a positive Unix timestamp in seconds');
    }
    const order: SxbetRawOrder = {
      marketHash: market.marketHash,
      maker: wallet.address,
      baseToken: metadata.baseToken,
      totalBetSize: amount.toString(),
      percentageOdds: percentageOdds.toString(),
      // The deprecated field is fixed; apiExpiry carries the actual lifetime.
      expiry: SXBET_DEPRECATED_EXPIRY,
      apiExpiry,
      executor: metadata.executorAddress,
      salt: uintString(params.salt ?? generateSxbetSalt(), 'SX Bet order salt'),
      isMakerBettingOutcomeOne: market.isBettingOutcomeOne,
    };
    const signed = await signSxbetOrder(this.requirePrivateKey(), order);
    const write = this.request<SxbetNewOrdersResponse>('/orders/new', {
      method: 'POST',
      headers: this.tradingHeaders(),
      // The public order shape is singular, enforcing one metadata-selected token per post.
      body: JSON.stringify({ orders: [{ ...order, signature: signed.signature }] }),
    });
    const data = await orderWrite(write, RECONCILE_ORDERS);
    const rawOrders = Array.isArray(data?.orders) ? data.orders : null;
    const responseHash = checkedHash(rawOrders?.[0], 'orderHash');
    if (!sameAsciiIgnoreCase(responseHash, signed.orderHash)) {
      throw invalidResponse(
        'SX Bet order response hash does not match the locally signed order digest',
      );
    }
    const statuses = record(data?.statuses);
    let statusValue: unknown = statuses?.[signed.orderHash];
    if (statusValue === undefined && statuses) {
      for (const hash in statuses) {
        if (!Object.hasOwn(statuses, hash)) continue;
        if (sameAsciiIgnoreCase(hash, signed.orderHash)) {
          statusValue = statuses[hash];
          break;
        }
      }
    }
    if (typeof statusValue !== 'string') {
      throw invalidResponse('SX Bet order response did not contain a per-order status');
    }
    // HTTP success is only transport success; the per-order map is venue truth.
    if (statusValue !== 'OK') throw venueError(statusValue);
    return {
      id: responseHash,
      marketId: params.marketId,
      outcomeId: params.outcomeId,
      side: params.side,
      type: 'limit',
      price: params.price,
      amount: params.amount,
      status: 'open',
      filled: 0,
      remaining: params.amount,
      timestamp: this.clock(),
      txHash: null,
      chain: 'sx-network',
    };
  }

  private async fillOrder(
    params: SxbetCreateOrderParams,
    market: { marketHash: string; isBettingOutcomeOne: boolean },
    amount: bigint,
    desiredOdds: bigint,
  ): Promise<SxbetPendingFill> {
    const metadata = await this.metadata();
    if (amount < metadata.takerMinimum) {
      throw validation('SX Bet taker amount is below the metadata minimum for the base token');
    }
    const fillSalt = uintString(params.salt ?? generateSxbetSalt(), 'SX Bet fill salt');
    const signed = await signSxbetFill(this.requirePrivateKey(), {
      marketHash: market.marketHash,
      baseToken: metadata.baseToken,
      stakeWei: amount.toString(),
      desiredOdds: desiredOdds.toString(),
      oddsSlippage: params.slippage ?? 0,
      isTakerBettingOutcomeOne: market.isBettingOutcomeOne,
      fillSalt,
      chainId: this.chainId,
      eip712FillHasher: metadata.eip712FillHasher,
      domainVersion: metadata.domainVersion,
    });
    const write = this.request<SxbetFillResponse>('/orders/fill/v2', {
      method: 'POST',
      headers: this.tradingHeaders(),
      body: JSON.stringify({
        market: market.marketHash,
        baseToken: metadata.baseToken,
        isTakerBettingOutcomeOne: market.isBettingOutcomeOne,
        stakeWei: amount.toString(),
        // desiredOdds is a floor over the weighted-average blend, never an exact match.
        desiredOdds: desiredOdds.toString(),
        oddsSlippage: params.slippage ?? 0,
        fillSalt,
        taker: signed.taker,
        takerSig: signed.signature,
      }),
    });
    const data = await orderWrite(write, RECONCILE_ORDERS);
    const fillHash = checkedHash(data?.fillHash, 'fillHash');
    if (
      typeof data?.isPartialFill !== 'boolean' ||
      typeof data.totalFilled !== 'string' ||
      !UINT_RE.test(data.totalFilled) ||
      typeof data.averageOdds !== 'string' ||
      !UINT_RE.test(data.averageOdds)
    ) {
      throw invalidResponse('SX Bet fill response did not contain the documented fill fields');
    }
    return {
      id: fillHash,
      marketId: params.marketId,
      outcomeId: params.outcomeId,
      side: params.side,
      type: 'market',
      price: params.price,
      amount: params.amount,
      // Match acceptance is not on-chain finality, so normalized filled stays zero.
      status: 'pending',
      tradeStatus: 'PENDING',
      filled: 0,
      remaining: params.amount,
      timestamp: this.clock(),
      txHash: null,
      chain: 'sx-network',
      isPartialFill: data.isPartialFill,
      totalFilled: data.totalFilled,
      averageOdds: data.averageOdds,
    };
  }

  /**
   * Both V3 mass-cancel routes are batched: they answer `hasMore: true` while open orders
   * remain, and the venue's instruction is "call again. Loop until false". A single call
   * therefore leaves orders live, which is why this drains rather than returning the first
   * batch. The ceiling is a runaway guard, not a correctness limit — `/orders-v3/all` is
   * rate-limited to 60/60s and `/orders-v3/event` to 120/60s, so an unbounded loop against a
   * stuck `hasMore` would burn the budget. If the ceiling is hit, `hasMore` stays true in the
   * result so the caller can see the work is unfinished.
   */
  private async drainMassCancel(path: string): Promise<SxbetCancelResult> {
    const orders: SxbetCancelledOrder[] = [];
    let hasMore = false;
    for (let batch = 0; batch < MAX_MASS_CANCEL_BATCHES; batch++) {
      const page = await this.cancelRequest(path, undefined, 'submitted');
      // An explicit loop: spreading a venue-sized array onto the call stack throws RangeError.
      for (const order of page.orders) orders.push(order);
      hasMore = page.hasMore === true;
      if (!hasMore) break;
    }
    return {
      cancelledCount: orders.length,
      orders,
      notCancelled: [],
      // Submission is never removal on these routes; confirm with GET /orders-v3.
      settled: false,
      hasMore,
    };
  }

  private async cancelRequest(
    path: string,
    body: Record<string, unknown> | undefined,
    shape: 'by-id' | 'submitted' = 'by-id',
  ): Promise<SxbetCancelResult> {
    const result = await this.sendCancelRequest(path, body, shape);
    // 2026-12-02: report each order the venue named as cancelled. Mass-cancel routes only report
    // what was SUBMITTED ("submission is never removal"), so those orders are not reported.
    if (shape === 'by-id') {
      for (const order of result.orders) {
        this.volume.state({
          orderId: order.orderHash,
          orderState: 'cancelled',
          instrumentId: null,
          outcomeId: null,
        });
      }
    }
    return result;
  }

  private async sendCancelRequest(
    path: string,
    body: Record<string, unknown> | undefined,
    // V3 returns two different bodies: by-id reports per-order outcomes, while the two
    // mass-cancel routes report only what was SUBMITTED plus a hasMore pagination flag.
    shape: 'by-id' | 'submitted' = 'by-id',
  ): Promise<SxbetCancelResult> {
    const v3 = this.config.version === 'v3';
    const data = await this.request<unknown>(path, {
      // V3 cancels are DELETEs authorized by the API key alone.
      method: v3 ? 'DELETE' : 'POST',
      headers: this.tradingHeaders(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (v3) return this.parseV3CancelResult(data, shape);
    const result = record(data);
    if (
      !result ||
      !Number.isSafeInteger(result.cancelledCount) ||
      Number(result.cancelledCount) < 0
    ) {
      throw invalidResponse('SX Bet cancel response did not contain a valid cancelledCount');
    }
    const rawOrders = result.orders === undefined ? [] : result.orders;
    const rawNotCancelled = result.notCancelled === undefined ? [] : result.notCancelled;
    if (!Array.isArray(rawOrders) || !Array.isArray(rawNotCancelled)) {
      throw invalidResponse('SX Bet cancel response contained invalid order arrays');
    }
    const orders = new Array<SxbetCancelledOrder>(rawOrders.length);
    let allOrdersSettled = rawOrders.length > 0;
    for (let i = 0; i < rawOrders.length; i++) {
      const order = record(rawOrders[i]);
      const orderHash = checkedHash(order?.orderHash, 'cancel orderHash');
      const rawPending = order?.pendingFills === undefined ? [] : order.pendingFills;
      if (!Array.isArray(rawPending)) {
        throw invalidResponse('SX Bet cancel response contained invalid pendingFills');
      }
      const pendingFills = new Array<SxbetPendingCancelFill>(rawPending.length);
      let allPendingZero = true;
      for (let j = 0; j < rawPending.length; j++) {
        const item = record(rawPending[j]);
        const fillHash = checkedHash(item?.fillHash, 'pending fillHash');
        if (typeof item?.pendingFillAmount !== 'string' || !UINT_RE.test(item.pendingFillAmount)) {
          throw invalidResponse('SX Bet cancel response contained an invalid pendingFillAmount');
        }
        if (item.pendingFillAmount !== '0') allPendingZero = false;
        pendingFills[j] = { fillHash, pendingFillAmount: item.pendingFillAmount };
      }
      const status = typeof order?.status === 'string' ? order.status : undefined;
      const pendingFillAmount =
        typeof order?.pendingFillAmount === 'string' ? order.pendingFillAmount : undefined;
      // Cancel finality needs INACTIVE, zero aggregate pending, and no non-zero pending fill.
      const settled = status === 'INACTIVE' && pendingFillAmount === '0' && allPendingZero;
      if (!settled) allOrdersSettled = false;
      orders[i] = {
        orderHash,
        ...(status ? { status } : {}),
        ...(pendingFillAmount ? { pendingFillAmount } : {}),
        pendingFills,
        settled,
      };
    }
    const notCancelled = new Array<SxbetNotCancelledOrder>(rawNotCancelled.length);
    for (let i = 0; i < rawNotCancelled.length; i++) {
      const item = record(rawNotCancelled[i]);
      const orderHash = checkedHash(item?.orderHash, 'notCancelled orderHash');
      if (typeof item?.reason !== 'string') {
        throw invalidResponse('SX Bet cancel response contained an invalid notCancelled reason');
      }
      notCancelled[i] = { orderHash, reason: item.reason };
    }
    return {
      cancelledCount: Number(result.cancelledCount),
      orders,
      notCancelled,
      settled: allOrdersSettled && notCancelled.length === 0,
    };
  }

  /**
   * V3 cancel responses come in TWO shapes, and conflating them silently loses orders.
   *
   * `DELETE /orders-v3` (by id) is synchronous and reports a per-order outcome in three
   * buckets. The venue documents `cancelled` as "The matching engine confirmed the order is
   * off the book. A settled outcome." — so, and only here, a cancelled row is genuinely
   * settled. `unconfirmed` is explicitly NOT a failure ("the cancel may still land"), but it
   * is also not confirmation, so its presence keeps the result unsettled.
   *
   * `DELETE /orders-v3/event` and `/orders-v3/all` are ASYNCHRONOUS and return
   * `{cancelledSubmitted, hasMore}` instead. The venue is blunt about it: "a 200 means
   * submitted, not cancelled … your orders are still on the book when the response arrives",
   * and `cancelledSubmitted` is "not confirmation that it is off the book". Those rows are
   * therefore never settled, and `hasMore` means orders remain beyond this batch.
   *
   * Source: docs.sx.bet/api-reference/delete-orders-v3{,-event,-all}, retrieved 2026-08-16.
   */
  private parseV3CancelResult(data: unknown, shape: 'by-id' | 'submitted'): SxbetCancelResult {
    const result = record(data);
    if (!result) throw invalidResponse('SX Bet cancel response was not an object');

    if (shape === 'submitted') {
      if (result.hasMore !== undefined && typeof result.hasMore !== 'boolean') {
        throw invalidResponse('SX Bet cancel response contained an invalid hasMore flag');
      }
      const rawSubmitted = result.cancelledSubmitted;
      let orders: SxbetCancelledOrder[];
      if (rawSubmitted === undefined) {
        orders = [];
      } else {
        if (!Array.isArray(rawSubmitted)) {
          throw invalidResponse(
            'SX Bet cancel response contained an invalid cancelledSubmitted array',
          );
        }
        orders = new Array<SxbetCancelledOrder>(rawSubmitted.length);
        for (let i = 0; i < rawSubmitted.length; i++) {
          const row = record(rawSubmitted[i]);
          if (!row) {
            throw invalidResponse(
              'SX Bet cancel response contained an invalid cancelledSubmitted row',
            );
          }
          orders[i] = {
            orderHash: checkedHash(row.orderId, 'cancel orderId'),
            pendingFills: [],
            settled: false,
          };
        }
      }
      return {
        cancelledCount: orders.length,
        orders,
        notCancelled: [],
        // Submission is not removal, so this route can never report a settled outcome.
        settled: false,
        hasMore: result.hasMore === true,
      };
    }

    const rawCancelled = result.cancelled;
    let orders: SxbetCancelledOrder[];
    if (rawCancelled === undefined) {
      orders = [];
    } else {
      if (!Array.isArray(rawCancelled)) {
        throw invalidResponse('SX Bet cancel response contained an invalid cancelled array');
      }
      orders = new Array<SxbetCancelledOrder>(rawCancelled.length);
      for (let i = 0; i < rawCancelled.length; i++) {
        const row = record(rawCancelled[i]);
        if (!row) {
          throw invalidResponse('SX Bet cancel response contained an invalid cancelled row');
        }
        orders[i] = {
          orderHash: checkedHash(row.orderId, 'cancel orderId'),
          status: 'INACTIVE',
          pendingFills: [],
          settled: true,
        };
      }
    }

    const rawNotCancelled = result.notCancelled;
    let refused: SxbetNotCancelledOrder[];
    if (rawNotCancelled === undefined) {
      refused = [];
    } else {
      if (!Array.isArray(rawNotCancelled)) {
        throw invalidResponse('SX Bet cancel response contained an invalid notCancelled array');
      }
      refused = new Array<SxbetNotCancelledOrder>(rawNotCancelled.length);
      for (let i = 0; i < rawNotCancelled.length; i++) {
        const row = record(rawNotCancelled[i]);
        if (!row) {
          throw invalidResponse('SX Bet cancel response contained an invalid notCancelled row');
        }
        if (typeof row.reason !== 'string') {
          throw invalidResponse('SX Bet cancel response contained an invalid notCancelled reason');
        }
        refused[i] = {
          orderHash: checkedHash(row.orderId, 'notCancelled orderId'),
          reason: row.reason,
        };
      }
    }

    const rawUnconfirmed = result.unconfirmed;
    let unconfirmedCount = 0;
    if (rawUnconfirmed !== undefined) {
      if (!Array.isArray(rawUnconfirmed)) {
        throw invalidResponse('SX Bet cancel response contained an invalid unconfirmed array');
      }
      for (let i = 0; i < rawUnconfirmed.length; i++) {
        if (!record(rawUnconfirmed[i])) {
          throw invalidResponse('SX Bet cancel response contained an invalid unconfirmed row');
        }
      }
      unconfirmedCount = rawUnconfirmed.length;
    }

    return {
      cancelledCount: orders.length,
      orders,
      notCancelled: refused,
      settled: orders.length > 0 && refused.length === 0 && unconfirmedCount === 0,
    };
  }

  private metadataV3(): Promise<SxbetMetadataV3> {
    if (!this.metadataV3Promise) {
      this.metadataV3Promise = this.loadMetadataV3().catch((error) => {
        this.metadataV3Promise = undefined;
        throw error;
      });
    }
    return this.metadataV3Promise;
  }

  /** Read the served EIP-712 domain and order limits. Trading fails closed without them. */
  private async loadMetadataV3(): Promise<SxbetMetadataV3> {
    // Documented as a public route, so read it keylessly: the ladder and limits stay
    // readable without credentials, and the cancel-everything key is not over-exposed.
    const data = await this.request<unknown>(this.config.paths.metadata, {
      method: 'GET',
      headers: this.publicHeaders(),
    });
    const body = record(data);
    const domain = record(body?.domain);
    const asset = record(body?.activeAsset);
    const limits = record(body?.limits);
    const baseToken = asset?.baseToken;
    const verifyingContract = domain?.verifyingContract;
    const domainName = domain?.name;
    const domainVersion = domain?.version;
    const domainChainId = Number(domain?.chainId);
    const stepNumber = Number(body?.oddsLadderStepSize);
    const orderMinimum = limits?.orderSizeMinimumBaseUnits;
    const restingMinimum = limits?.minRestingOrderSizeBaseUnits;
    const escrowAddress = asset?.escrowAddress;
    const transferToProxyExecutorAddress = body?.transferToProxyExecutorAddress;
    if (
      typeof baseToken !== 'string' ||
      !EVM_ADDRESS_RE.test(baseToken) ||
      typeof verifyingContract !== 'string' ||
      !EVM_ADDRESS_RE.test(verifyingContract) ||
      typeof domainName !== 'string' ||
      !domainName ||
      typeof domainVersion !== 'string' ||
      !domainVersion ||
      !Number.isSafeInteger(domainChainId) ||
      !Number.isSafeInteger(stepNumber) ||
      stepNumber <= 0 ||
      stepNumber > 1000 ||
      typeof orderMinimum !== 'string' ||
      !UINT_RE.test(orderMinimum) ||
      typeof restingMinimum !== 'string' ||
      !UINT_RE.test(restingMinimum)
    ) {
      throw invalidResponse('SX Bet metadata omitted a required V3 trading field');
    }
    if (
      transferToProxyExecutorAddress !== undefined &&
      (typeof transferToProxyExecutorAddress !== 'string' ||
        !EVM_ADDRESS_RE.test(transferToProxyExecutorAddress))
    ) {
      throw invalidResponse(
        'SX Bet metadata transferToProxyExecutorAddress is not a valid EVM address',
      );
    }
    // The served domain must match the host this client is pointed at.
    if (domainChainId !== this.chainId) {
      throw validation(
        `SX Bet metadata does not match configured chainId ${this.chainId} for ${this.#baseUrl}`,
      );
    }
    // Pin the rest of the domain too. We sign whatever domain the venue serves, so an
    // unpinned domain is a blind-signing primitive: a swapped verifyingContract would
    // produce a valid signature authorizing a contract we never vetted. The migration guide
    // states the version is "1", and the escrow contract IS the verifying contract
    // (confirmed by the captured testnet metadata, where both are 0x007D30a8…).
    if (domainVersion !== SXBET_V3_DOMAIN_VERSION) {
      throw validation(
        `SX Bet V3 signing domain version must be "${SXBET_V3_DOMAIN_VERSION}", got "${domainVersion}"`,
      );
    }
    if (
      typeof escrowAddress !== 'string' ||
      !sameAsciiIgnoreCase(escrowAddress, verifyingContract)
    ) {
      throw validation(
        'SX Bet V3 signing domain verifyingContract does not match activeAsset.escrowAddress',
      );
    }
    // Read the served decimals instead of assuming six. Both the permit amount and the
    // reported balance scale by it, and a silently-ignored change would over-report a
    // balance — the direction that is not fail-safe — so an unexpected value fails closed.
    const decimals = Number(asset?.decimals);
    if (decimals !== SXBET_EXPECTED_DECIMALS) {
      throw validation(
        `SX Bet activeAsset.decimals is ${String(asset?.decimals)}; this path supports only ${SXBET_EXPECTED_DECIMALS}-decimal base tokens`,
      );
    }
    return {
      domain: {
        name: domainName,
        version: domainVersion,
        chainId: domainChainId,
        verifyingContract,
      },
      baseToken,
      ...(typeof transferToProxyExecutorAddress === 'string'
        ? { transferToProxyExecutorAddress }
        : {}),
      decimals,
      oddsLadderStepSize: BigInt(stepNumber),
      orderMinimum: BigInt(orderMinimum),
      restingMinimum: BigInt(restingMinimum),
    };
  }

  private async withFillSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.inFlightFills >= MAX_IN_FLIGHT_FILLS) {
      // Reject locally instead of inviting the venue's META_TX_RATE_LIMIT_REACHED response.
      throw venueError('META_TX_RATE_LIMIT_REACHED');
    }
    this.inFlightFills += 1;
    try {
      return await run();
    } finally {
      this.inFlightFills -= 1;
    }
  }

  private metadata(): Promise<SxbetMetadata> {
    if (!this.metadataPromise) {
      // Cache the promise too, so concurrent fills share one public metadata request.
      this.metadataPromise = this.loadMetadata().catch((error) => {
        this.metadataPromise = undefined;
        throw error;
      });
    }
    return this.metadataPromise;
  }

  private async loadMetadata(): Promise<SxbetMetadata> {
    const data = await this.request<SxbetMetadataResponse>(this.config.paths.metadata, {
      method: 'GET',
      headers: this.tradingHeaders(),
    });
    const addresses = record(data?.addresses);
    const network = record(addresses?.[String(this.chainId)]);
    const baseToken = network?.USDC;
    // Metadata has no top-level chainId; the matching addresses key is the assertion.
    if (typeof baseToken !== 'string' || !EVM_ADDRESS_RE.test(baseToken)) {
      throw validation(
        `SX Bet metadata does not match configured chainId ${this.chainId} for ${this.#baseUrl}`,
      );
    }
    const executorAddress = data?.executorAddress;
    const eip712FillHasher = data?.EIP712FillHasher;
    const domainVersion = data?.domainVersion;
    const stepNumber = Number(data?.oddsLadderStepSize);
    const makerMinimum = tokenValue(data?.makerOrderMinimums, baseToken);
    const takerMinimum = tokenValue(data?.takerMinimums, baseToken);
    if (
      typeof executorAddress !== 'string' ||
      !EVM_ADDRESS_RE.test(executorAddress) ||
      typeof eip712FillHasher !== 'string' ||
      !EVM_ADDRESS_RE.test(eip712FillHasher) ||
      typeof domainVersion !== 'string' ||
      !domainVersion ||
      !Number.isSafeInteger(stepNumber) ||
      stepNumber <= 0 ||
      stepNumber > 1000 ||
      makerMinimum === null ||
      takerMinimum === null
    ) {
      throw invalidResponse('SX Bet metadata omitted a required network trading field');
    }
    return {
      executorAddress,
      eip712FillHasher,
      domainVersion,
      oddsLadderStepSize: BigInt(stepNumber),
      baseToken,
      makerMinimum: BigInt(makerMinimum),
      takerMinimum: BigInt(takerMinimum),
    };
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const errorAwareFetch: typeof fetch = async (input, requestInit) => {
      const response = await this.fetchImpl(input, requestInit);
      if (response.ok) return response;
      try {
        const failure = (await response.clone().json()) as SxbetResponse<unknown>;
        if (failure.status === 'failure' && typeof failure.errorCode === 'string') {
          // The original body is dropped for the synthetic one, so release its tee branch.
          cancelResponseBody(response);
          // shared.ts expects the SDK error envelope; adapt SX's flat errorCode shape.
          return new Response(
            JSON.stringify({
              error: { code: failure.errorCode, message: venueMessage(failure.errorCode) },
            }),
            {
              status: response.status,
              statusText: response.statusText,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
      } catch (err) {
        // Let the shared network funnel report the original non-JSON response.
        suppressRejectedValue(err);
      }
      return response;
    };
    let body: SxbetResponse<T>;
    try {
      body = await fetchVenueJson<SxbetResponse<T>>(
        errorAwareFetch,
        `${this.#baseUrl}${path}`,
        // Never forward SX Bet API keys or signed bodies across an origin redirect.
        { ...init, redirect: 'error' },
      );
    } catch (error) {
      if (error instanceof PredictefyError && error.code === 'INSUFFICIENT_KYC') {
        throw venueError('INSUFFICIENT_KYC');
      }
      throw error;
    }
    if (!body || typeof body !== 'object') {
      throw invalidResponse(`SX Bet ${path} returned a non-object response`);
    }
    if (body.status !== 'success') {
      if (typeof body.errorCode === 'string') throw venueError(body.errorCode);
      throw invalidResponse(`SX Bet ${path} did not return status success`);
    }
    return body.data as T;
  }

  /** Headers for routes the venue documents as public. Never carries the API key. */
  private publicHeaders(): Record<string, string> {
    return { accept: 'application/json', 'content-type': 'application/json' };
  }

  private tradingHeaders(): Record<string, string> {
    // V2 trading is signature-authorized and keyless; never leak the heartbeat key there.
    if (!this.config.apiKeyRequiredForTrading) {
      return { accept: 'application/json', 'content-type': 'application/json' };
    }
    // V3 changed the contract: every authenticated route needs the key, order
    // placement included. A keyless V3 caller cannot trade at all.
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      [this.config.apiKeyHeader]: this.requireApiKey(),
    };
  }

  private heartbeatHeaders(): Record<string, string> {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      [this.config.apiKeyHeader]: this.requireApiKey(),
    };
  }

  private requireApiKey(): string {
    if (!this.#credentials?.apiKey) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message:
          this.config.version === 'v3'
            ? 'SX Bet V3 requires an apiKey on every authenticated request, order placement included'
            : 'SX Bet apiKey is required only for heartbeat verbs',
        retryable: false,
        exchange: 'SX Bet',
      });
    }
    return this.#credentials.apiKey;
  }

  private requirePrivateKey(): string {
    this.requireWallet();
    return this.#credentials!.privateKey;
  }

  private requireWallet(): Wallet {
    if (this.#wallet) return this.#wallet;
    if (!this.#credentials?.privateKey) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'SX Bet privateKey is required for client-side trading',
        retryable: false,
        exchange: 'SX Bet',
      });
    }
    try {
      this.#wallet = new Wallet(this.#credentials.privateKey);
      return this.#wallet;
    } catch {
      throw validation('SX Bet privateKey is invalid');
    }
  }

  private timestampSeconds(): number {
    const timestamp = Math.floor(this.clock() / 1000);
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
      throw validation('SX Bet clock returned an invalid Unix timestamp');
    }
    return timestamp;
  }
}

// --- Wave 3 Direct zero-hop adapter ---

const SXBET_V3_DOMAIN_NAME = 'OBv3 Escrow';
const SXBET_V3_MAINNET_ESCROW = '0x890482680C3a0116aBB003B17e7D694D13a6c1eB';
const SXBET_V3_ORDERS_PATH = '/orders-v3';
const SXBET_V3_API_KEY_HEADER = 'x-sx-api-key';
const SXBET_API_KEY_RE = /^[!-~]{1,256}$/;
const SXBET_PRIVATE_KEY_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const SXBET_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const SXBET_SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SXBET_SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
// TIMEOUT leaves the order in flight. DirectSession must retain the reservation until reconciliation.
const SXBET_V3_CONFIRMED_OUTCOME_STATES = new Set([
  'FULLY_FILLED',
  'RESTED',
  'PARTIAL_FILL_RESTED',
  'PARTIAL_FILL_DONE',
  'CANCELLED',
]);
// SX Bet documents SUBMITTED only: https://docs.sx.bet/api-reference/post-orders-v3
const SXBET_V3_ACCEPTED_ROW_STATUSES = new Set(['SUBMITTED', 'OK', 'SUCCESS', 'ACCEPTED']);
const SXBET_V3_CONFIRMED_CANCEL_ENTRY_STATUSES = new Set([
  'CANCELLED',
  'CANCELED',
  'INACTIVE',
  'OK',
  'SUCCESS',
]);
const SXBET_V3_FAILED_CANCEL_STATUSES = new Set([
  'FAILED',
  'FAILURE',
  'ERROR',
  'REJECTED',
  'NOT_CANCELLED',
  'NOT_CANCELED',
  'UNCONFIRMED',
  'PENDING',
  'CANCEL_PENDING',
  'ACTIVE',
  'OPEN',
]);
const SXBET_V3_DOMAIN_ALLOWED_KEYS = new Set(['name', 'version', 'chainId', 'verifyingContract']);

export interface SxbetNativeSignOutput {
  digestHex: string;
  signatureHex: string;
}

export interface SxbetNativeSigner {
  readonly closed?: boolean;
  readonly address: string;
  signOrder(
    order: Record<string, unknown>,
    domain?: Record<string, unknown> | null,
  ): SxbetNativeSignOutput;
  close(): void;
}

interface SxbetNativeAddonSurface {
  ABI_VERSION: number;
  RECORD_LEN: number;
  SxbetSigner?: new (secretKey: Uint8Array) => SxbetNativeSigner;
}

export interface SxbetDirectAdapterOptions {
  apiKey: string;
  /** 32-byte hex private key (with or without `0x`). Required unless a borrowed `signer` instance is passed. */
  privateKey?: string;
  /** Optional expected maker EOA address. Verified against the signer address. */
  maker?: string;
  /** Defaults to `https://api.sx.bet`. Loopback HTTP is permitted for local tests. */
  origin?: string;
  /**
   * Native signer injection:
   * - instance: borrowed for the lifetime of the adapter (not closed on `adapter.close()`).
   * - false: force pure-JS ethers EIP-712 fallback even when `@predictefy/exec-core-node` is installed.
   * - undefined: auto-detect native `SxbetSigner` from `@predictefy/exec-core-node`, falling back
   *   to pure-JS ethers EIP-712 signing when absent.
   */
  signer?: SxbetNativeSigner | false;
  /** EIP-712 signing domain. Defaults to mainnet OBv3 Escrow v1 on mainnet origin. */
  domain?: SxbetV3Domain;
  /** Active base token address. Defaults to the pinned USDC token for the chain. */
  baseToken?: string;
  /** Default odds ladder step size (1..1000). Overridden per order by `spec.extra.oddsLadderStepSize`. */
  oddsLadderStepSize?: number | bigint;
  /** Order time-in-force. Defaults to `GTC`. */
  timeInForce?: SxbetTimeInForce;
  /** Signed order TTL in seconds (positive integer up to 2 years). Defaults to 3600 (GTC) or 60 (IOC/FOK). */
  expirySeconds?: number;
  /** Clock override returning Unix milliseconds. Defaults to `Date.now`. */
  nowMs?: () => number;
  /** Optional salt formatter/generator receiving the WAL salt and returning a bytes32 hex string. */
  saltFn?: (walSalt: number) => string;
}

function directSxbetOrigin(raw = DEFAULT_SXBET_BASE_URL): string {
  directCheck(typeof raw === 'string');
  const url = new URL(raw);
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  directCheck(url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
  directCheck(raw === url.origin || raw === url.origin + '/');
  return url.origin;
}

function directSxbetDomain(
  raw: SxbetV3Domain | undefined,
  chainId: number,
): Readonly<SxbetV3Domain> {
  if (raw === undefined) {
    directCheck(chainId === SXBET_MAINNET_CHAIN_ID);
    return Object.freeze({
      name: SXBET_V3_DOMAIN_NAME,
      version: SXBET_V3_DOMAIN_VERSION,
      chainId: SXBET_MAINNET_CHAIN_ID,
      verifyingContract: SXBET_V3_MAINNET_ESCROW,
    });
  }
  directCheck(directRecord(raw));
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!SXBET_V3_DOMAIN_ALLOWED_KEYS.has(key)) {
      directCheck(Reflect.get(raw, key) === undefined);
    }
  }
  const { name, version, chainId: domainChainId, verifyingContract } = raw;
  directCheck(
    name === SXBET_V3_DOMAIN_NAME &&
      version === SXBET_V3_DOMAIN_VERSION &&
      Number.isSafeInteger(domainChainId) &&
      domainChainId > 0 &&
      domainChainId === chainId &&
      typeof verifyingContract === 'string' &&
      EVM_ADDRESS_RE.test(verifyingContract),
  );
  return Object.freeze({
    name,
    version,
    chainId: domainChainId,
    verifyingContract: getAddress(verifyingContract),
  });
}

function directSxbetBaseToken(raw: string | undefined, chainId: number): string {
  const known = SXBET_KNOWN_BASE_TOKENS[chainId];
  if (raw === undefined) {
    directCheck(typeof known === 'string' && EVM_ADDRESS_RE.test(known));
    return getAddress(known);
  }
  directCheck(typeof raw === 'string' && EVM_ADDRESS_RE.test(raw));
  const checksummed = getAddress(raw);
  if (known !== undefined) {
    directCheck(sameAsciiIgnoreCase(checksummed, known));
  }
  return checksummed;
}

function directSxbetLadderStep(raw: unknown): bigint {
  if (typeof raw === 'bigint') {
    directCheck(raw > 0n && raw <= 1000n);
    return raw;
  }
  if (typeof raw === 'number') {
    directCheck(Number.isSafeInteger(raw) && raw > 0 && raw <= 1000);
    return BigInt(raw);
  }
  if (typeof raw === 'string' && UINT_RE.test(raw)) {
    const parsed = BigInt(raw);
    directCheck(parsed > 0n && parsed <= 1000n);
    return parsed;
  }
  throw Error('Invalid venue data');
}

function assertCanonicalSxbetSignature(signatureHex: string): string {
  directCheck(typeof signatureHex === 'string' && SXBET_SIGNATURE_65_RE.test(signatureHex));
  const lower = toLowerAsciiIfNeeded(signatureHex);
  const v = (hexNibble(lower.charCodeAt(130)) << 4) | hexNibble(lower.charCodeAt(131));
  directCheck(v === 27 || v === 28);
  const r = BigInt(lower.slice(0, 66));
  const s = BigInt('0x' + lower.slice(66, 130));
  directCheck(r >= 1n && r < SXBET_SECP256K1_N && s >= 1n && s <= SXBET_SECP256K1_HALF_N);
  return lower;
}

function parseSxbetMarketRef(
  marketId: string,
  outcomeId: string,
  side: 'buy' | 'sell',
): { marketHash: string; isMakerBettingOutcomeOne: boolean } {
  const parsed = parseMarketCore(marketId, outcomeId, side);
  return {
    marketHash: toLowerAsciiIfNeeded(parsed.marketHash),
    isMakerBettingOutcomeOne: parsed.isBettingOutcomeOne,
  };
}

function parseSxbetDirectPriceUnits(value: unknown): bigint {
  directCheck(typeof value === 'string' && value.length <= 64 && SXBET_DECIMAL_RE.test(value));
  const units = parseUnits(value, 20);
  directCheck(units > 0n && units < SXBET_ODDS_SCALE);
  return units;
}

function parseSxbetOutcomeFillPrice(
  outcome: Record<string, unknown>,
  side: 'buy' | 'sell' | undefined,
  requestedProbUnits: bigint | undefined,
): number {
  // The venue documents blendedOdds: the odds that this order paid for its own side.
  const rawOdds = outcome.blendedOdds ?? outcome.averageOdds;
  const hasAverageOdds = rawOdds !== undefined;
  directCheck(outcome.blendedOdds === undefined || outcome.averageOdds === undefined);
  const hasAvgExecPrice = outcome.avgExecutionPrice !== undefined;
  const hasFillPrice = outcome.fillPrice !== undefined;
  const count = Number(hasAverageOdds) + Number(hasAvgExecPrice) + Number(hasFillPrice);
  // Fail closed when fill price is missing or reported across multiple contradictory fields.
  directCheck(count === 1);

  let execProbUnits: bigint;
  if (hasAverageOdds) {
    directCheck(typeof rawOdds === 'string' && UINT_RE.test(rawOdds));
    const oddsUnits = BigInt(rawOdds);
    directCheck(oddsUnits > 0n && oddsUnits < SXBET_ODDS_SCALE);
    execProbUnits = side === 'sell' ? SXBET_ODDS_SCALE - oddsUnits : oddsUnits;
  } else {
    // SX Bet V3 defines odds in signed maker-odds space (complemented on sells), whereas
    // decimal avgExecutionPrice/fillPrice fields carry no documented side convention.
    // Fail closed on sell fills instead of risking an uncomplemented or double-complemented price.
    directCheck(side !== 'sell');
    const raw = hasAvgExecPrice ? outcome.avgExecutionPrice : outcome.fillPrice;
    execProbUnits = parseSxbetDirectPriceUnits(raw);
  }
  directCheck(execProbUnits > 0n && execProbUnits < SXBET_ODDS_SCALE);
  if (requestedProbUnits !== undefined && side !== undefined) {
    directCheck(
      side === 'buy' ? execProbUnits <= requestedProbUnits : execProbUnits >= requestedProbUnits,
    );
  }
  const price = Number(formatUnits(execProbUnits, 20));
  directCheck(Number.isFinite(price) && price > 0 && price < 1);
  return price;
}

interface SxbetExpectedOrderIdentity {
  clientOrderId?: string;
  marketHash?: string;
  isMakerBettingOutcomeOne?: boolean;
  baseTokenLower: string;
  makerAddress: string;
  amountUnits?: bigint;
  signedOddsUnits?: bigint;
  expectedOrderIdLower?: string;
  allowOrderHash: boolean;
}

function assertSxbetEchoedOrderIdentity(
  target: Record<string, unknown>,
  expected: SxbetExpectedOrderIdentity,
): void {
  if (target.clientOrderId !== undefined) {
    directCheck(typeof target.clientOrderId === 'string' && validId(target.clientOrderId));
    if (expected.clientOrderId !== undefined) {
      directCheck(target.clientOrderId === expected.clientOrderId);
    }
  }
  if (target.marketHash !== undefined) {
    directCheck(typeof target.marketHash === 'string' && HASH_RE.test(target.marketHash));
    if (expected.marketHash !== undefined) {
      directCheck(sameAsciiIgnoreCase(target.marketHash, expected.marketHash));
    }
  }
  if (target.maker !== undefined) {
    if (target.maker !== expected.makerAddress) {
      directCheck(typeof target.maker === 'string' && EVM_ADDRESS_RE.test(target.maker));
      directCheck(getAddress(target.maker) === expected.makerAddress);
    }
  }
  if (target.totalBetSize !== undefined) {
    directCheck(typeof target.totalBetSize === 'string' && UINT_RE.test(target.totalBetSize));
    if (expected.amountUnits !== undefined) {
      directCheck(BigInt(target.totalBetSize) === expected.amountUnits);
    }
  }
  if (target.percentageOdds !== undefined) {
    directCheck(typeof target.percentageOdds === 'string' && UINT_RE.test(target.percentageOdds));
    if (expected.signedOddsUnits !== undefined) {
      directCheck(BigInt(target.percentageOdds) === expected.signedOddsUnits);
    }
  }
  if (target.isMakerBettingOutcomeOne !== undefined) {
    directCheck(typeof target.isMakerBettingOutcomeOne === 'boolean');
    if (expected.isMakerBettingOutcomeOne !== undefined) {
      directCheck(target.isMakerBettingOutcomeOne === expected.isMakerBettingOutcomeOne);
    }
  }
  if (target.baseToken !== undefined) {
    directCheck(typeof target.baseToken === 'string' && EVM_ADDRESS_RE.test(target.baseToken));
    directCheck(sameAsciiIgnoreCase(target.baseToken, expected.baseTokenLower));
  }
  if (expected.allowOrderHash) {
    if (target.orderHash !== undefined) {
      directCheck(typeof target.orderHash === 'string' && HASH_RE.test(target.orderHash));
      if (expected.expectedOrderIdLower !== undefined) {
        directCheck(sameAsciiIgnoreCase(target.orderHash, expected.expectedOrderIdLower));
      }
    }
    if (target.orderId !== undefined) {
      directCheck(typeof target.orderId === 'string' && HASH_RE.test(target.orderId));
      if (expected.expectedOrderIdLower !== undefined) {
        directCheck(sameAsciiIgnoreCase(target.orderId, expected.expectedOrderIdLower));
      }
    }
  } else {
    directCheck(target.orderId == null || target.orderId === '');
    directCheck(target.orderHash == null || target.orderHash === '');
  }
}

function assertSxbetNestedOrderIdentity(
  container: Record<string, unknown>,
  expected: SxbetExpectedOrderIdentity,
): void {
  assertSxbetEchoedOrderIdentity(container, expected);
  if (container.order !== undefined && container.order !== null) {
    directCheck(directRecord(container.order));
    assertSxbetEchoedOrderIdentity(container.order, expected);
  }
}

function hasCancelErrorIndicator(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && value !== false;
}

function assertNoCancelErrorFields(
  obj: Record<string, unknown>,
  options: { strictSuccess: boolean },
): void {
  if (options.strictSuccess) {
    directCheck(
      obj.errorCode === undefined &&
        obj.error === undefined &&
        obj.errorMessage === undefined &&
        obj.reason === undefined,
    );
  } else {
    directCheck(
      !hasCancelErrorIndicator(obj.error) &&
        !hasCancelErrorIndicator(obj.errorCode) &&
        !hasCancelErrorIndicator(obj.errorMessage) &&
        !hasCancelErrorIndicator(obj.reason),
    );
  }
  if (obj.success !== undefined) directCheck(obj.success === true);
  if (obj.ok !== undefined) directCheck(obj.ok === true);
  if (obj.cancelled !== undefined && !Array.isArray(obj.cancelled)) {
    directCheck(obj.cancelled === true);
  }
}

function parseSxbetDirectOrderReceipt(
  body: Record<string, unknown>,
  timeInForce: SxbetTimeInForce,
  makerAddress: string,
  baseTokenLower: string,
  order?: Readonly<DirectOrder>,
): OrderResult {
  const status = body.status;
  directCheck(status === 'success' || status === 'failure');

  let expectedClientOrderId: string | undefined;
  let expectedMarketHash: string | undefined;
  let expectedIsMakerBettingOutcomeOne: boolean | undefined;
  let expectedSide: 'buy' | 'sell' | undefined;
  let expectedAmountUnits: bigint | undefined;
  let expectedReqProbUnits: bigint | undefined;
  let expectedSignedOddsUnits: bigint | undefined;
  if (order !== undefined) {
    directCheck(
      directRecord(order) &&
        validId(order.id) &&
        validId(order.marketId) &&
        validId(order.outcomeId) &&
        (order.side === 'buy' || order.side === 'sell'),
    );
    expectedClientOrderId = order.id;
    expectedSide = order.side;
    const marketRef = parseSxbetMarketRef(order.marketId, order.outcomeId, order.side);
    expectedMarketHash = marketRef.marketHash;
    expectedIsMakerBettingOutcomeOne = marketRef.isMakerBettingOutcomeOne;
    expectedAmountUnits = amountUnits(order.size);
    expectedReqProbUnits = probabilityUnits(order.price);
    expectedSignedOddsUnits =
      order.side === 'sell' ? SXBET_ODDS_SCALE - expectedReqProbUnits : expectedReqProbUnits;
  }

  const makeIdentity = (
    allowOrderHash: boolean,
    expectedOrderIdLower?: string,
  ): SxbetExpectedOrderIdentity => ({
    clientOrderId: expectedClientOrderId,
    marketHash: expectedMarketHash,
    isMakerBettingOutcomeOne: expectedIsMakerBettingOutcomeOne,
    baseTokenLower,
    makerAddress,
    amountUnits: expectedAmountUnits,
    signedOddsUnits: expectedSignedOddsUnits,
    expectedOrderIdLower,
    allowOrderHash,
  });

  if (status === 'failure') {
    const rejectIdentity = makeIdentity(false);
    const hasErrorCode = typeof body.errorCode === 'string' && body.errorCode.length > 0;
    const hasError = typeof body.error === 'string' && body.error.length > 0;
    if (body.errorCode !== undefined) directCheck(hasErrorCode);
    if (body.error !== undefined) directCheck(hasError);
    directCheck(hasErrorCode || hasError);
    assertSxbetNestedOrderIdentity(body, rejectIdentity);
    if (body.data !== undefined && body.data !== null) {
      directCheck(directRecord(body.data));
      assertSxbetNestedOrderIdentity(body.data, rejectIdentity);
      const rawOrders = body.data.orders;
      if (rawOrders !== undefined) {
        directCheck(Array.isArray(rawOrders) && rawOrders.length <= 1);
        if (rawOrders.length === 1) {
          const row = rawOrders[0];
          directCheck(directRecord(row));
          directCheck(row.status === undefined || row.status === 'FAILED');
          directCheck(row.outcome == null);
          assertSxbetNestedOrderIdentity(row, rejectIdentity);
        }
      }
    }
    return { accepted: false };
  }

  directCheck(body.errorCode === undefined && body.error === undefined);
  const data = body.data;
  directCheck(directRecord(data) && Array.isArray(data.orders) && data.orders.length === 1);
  const row = data.orders[0];
  directCheck(directRecord(row));

  if (row.status === 'FAILED') {
    const rejectIdentity = makeIdentity(false);
    directCheck(row.outcome == null);
    if (row.reason !== undefined) {
      directCheck(typeof row.reason === 'string' && row.reason.length > 0);
    }
    if (row.errorCode !== undefined) {
      directCheck(typeof row.errorCode === 'string' && row.errorCode.length > 0);
    }
    if (row.error !== undefined) {
      directCheck(typeof row.error === 'string' && row.error.length > 0);
    }
    // DUPLICATE means that an order with this id was already submitted, so it can be live.
    directCheck(
      row.failureReason === undefined ||
        (typeof row.failureReason === 'string' && row.failureReason !== 'DUPLICATE'),
    );
    assertSxbetNestedOrderIdentity(body, rejectIdentity);
    assertSxbetNestedOrderIdentity(data, rejectIdentity);
    // The venue sends its commandId and the signed order's hash with a failed order too. An id in
    // any other form can belong to a live order.
    const { orderId: failedId, ...failedRow } = row;
    if (typeof row.commandId === 'string' && row.commandId.length > 0) {
      directCheck(typeof failedId === 'string' && HASH_RE.test(failedId));
      assertSxbetNestedOrderIdentity(failedRow, rejectIdentity);
    } else {
      assertSxbetNestedOrderIdentity(row, rejectIdentity);
    }
    return { accepted: false };
  }

  directCheck(
    row.error === undefined &&
      row.errorCode === undefined &&
      row.reason === undefined &&
      row.success !== false &&
      row.ok !== false &&
      (row.status === undefined ||
        (typeof row.status === 'string' && SXBET_V3_ACCEPTED_ROW_STATUSES.has(row.status))),
  );

  const orderId = row.orderId;
  directCheck(typeof orderId === 'string' && HASH_RE.test(orderId));
  const acceptedIdentity = makeIdentity(true, toLowerAsciiIfNeeded(orderId));
  assertSxbetNestedOrderIdentity(body, acceptedIdentity);
  assertSxbetNestedOrderIdentity(data, acceptedIdentity);
  assertSxbetNestedOrderIdentity(row, acceptedIdentity);

  if (row.outcome === undefined) {
    return { accepted: true, venueOrderId: orderId };
  }
  const outcome = row.outcome;
  directCheck(directRecord(outcome));
  assertSxbetNestedOrderIdentity(outcome, acceptedIdentity);
  const state = outcome.state;
  directCheck(typeof state === 'string' && SXBET_V3_CONFIRMED_OUTCOME_STATES.has(state));
  if (timeInForce !== 'GTC' && (state === 'RESTED' || state === 'PARTIAL_FILL_RESTED')) {
    throw Error('Invalid venue response');
  }
  // FOK is all-or-nothing: a partial-fill terminal state contradicts the submitted TIF.
  if (timeInForce === 'FOK' && state === 'PARTIAL_FILL_DONE') {
    throw Error('Invalid venue response');
  }

  let fillUnits = 0n;
  if (outcome.fillAmount !== undefined) {
    directCheck(typeof outcome.fillAmount === 'string' && UINT_RE.test(outcome.fillAmount));
    fillUnits = BigInt(outcome.fillAmount);
  }
  if (
    state === 'FULLY_FILLED' ||
    state === 'PARTIAL_FILL_RESTED' ||
    state === 'PARTIAL_FILL_DONE'
  ) {
    directCheck(fillUnits > 0n);
  } else if (state === 'RESTED' || state === 'CANCELLED') {
    directCheck(fillUnits === 0n);
  }
  if (expectedAmountUnits !== undefined) {
    directCheck(fillUnits <= expectedAmountUnits);
    if (timeInForce === 'FOK' && fillUnits > 0n && fillUnits < expectedAmountUnits) {
      throw Error('Invalid venue response');
    }
    if (state === 'FULLY_FILLED') directCheck(fillUnits === expectedAmountUnits);
    if (state === 'PARTIAL_FILL_RESTED' || state === 'PARTIAL_FILL_DONE') {
      directCheck(fillUnits < expectedAmountUnits);
    }
  }

  if (fillUnits === 0n) {
    directCheck(
      outcome.blendedOdds == null &&
        outcome.averageOdds == null &&
        outcome.avgExecutionPrice == null &&
        outcome.fillPrice == null,
    );
    return { accepted: state !== 'CANCELLED', venueOrderId: orderId };
  }

  const fillSize = Number(formatUnits(fillUnits, BASE_TOKEN_DECIMALS));
  directCheck(Number.isFinite(fillSize) && fillSize > 0 && fillSize <= Number.MAX_SAFE_INTEGER);
  const fillPrice = parseSxbetOutcomeFillPrice(outcome, expectedSide, expectedReqProbUnits);
  const fillId = outcome.fillHash === undefined ? orderId : outcome.fillHash;
  directCheck(typeof fillId === 'string' && HASH_RE.test(fillId));

  return {
    accepted: true,
    venueOrderId: orderId,
    fills: [{ fillId, size: fillSize, price: fillPrice }],
  };
}

function parseSxbetDirectCancelReceipt(
  body: Record<string, unknown>,
  venueOrderId?: string,
): boolean {
  const status = body.status;
  directCheck(status === 'success' || status === 'failure');
  let expectedOrderId: string | undefined;
  if (venueOrderId !== undefined) {
    directCheck(typeof venueOrderId === 'string' && HASH_RE.test(venueOrderId));
    expectedOrderId = toLowerAsciiIfNeeded(venueOrderId);
  }

  if (status === 'failure') {
    const hasErrorCode = typeof body.errorCode === 'string' && body.errorCode.length > 0;
    const hasError = typeof body.error === 'string' && body.error.length > 0;
    if (body.errorCode !== undefined) directCheck(hasErrorCode);
    if (body.error !== undefined) directCheck(hasError);
    directCheck(hasErrorCode || hasError);
    if (body.data !== undefined && body.data !== null) {
      directCheck(directRecord(body.data));
      directCheck(
        body.data.cancelled === undefined ||
          (Array.isArray(body.data.cancelled) && body.data.cancelled.length === 0),
      );
    }
    return false;
  }

  assertNoCancelErrorFields(body, { strictSuccess: true });
  const data = body.data;
  directCheck(directRecord(data));
  assertNoCancelErrorFields(data, { strictSuccess: false });
  if (data.status !== undefined && data.status !== null) {
    directCheck(typeof data.status === 'string');
    const normalized = data.status.trim().toUpperCase();
    directCheck(normalized.length > 0 && !SXBET_V3_FAILED_CANCEL_STATUSES.has(normalized));
  }
  let sawBucket = false;
  let totalSeen = 0;
  let firstKey: string | undefined;
  let firstBucket: SxbetCancelBucket | undefined;
  let seen: Map<string, SxbetCancelBucket> | undefined;
  let hasCancelled = false;
  let hasNotCancelled = false;
  let hasUnconfirmed = false;
  for (let b = 0; b < SXBET_V3_CANCEL_BUCKETS.length; b++) {
    const bucket = SXBET_V3_CANCEL_BUCKETS[b]!;
    const raw = data[bucket];
    if (raw === undefined) continue;
    directCheck(Array.isArray(raw));
    sawBucket = true;
    for (let i = 0; i < raw.length; i++) {
      const entry = raw[i];
      directCheck(directRecord(entry));
      directCheck(typeof entry.orderId === 'string' && HASH_RE.test(entry.orderId));
      const key = toLowerAsciiIfNeeded(entry.orderId);
      if (totalSeen === 0) {
        firstKey = key;
        firstBucket = bucket;
      } else if (seen === undefined) {
        directCheck(key !== firstKey);
        seen = new Map<string, SxbetCancelBucket>([
          [firstKey!, firstBucket!],
          [key, bucket],
        ]);
      } else {
        directCheck(!seen.has(key));
        seen.set(key, bucket);
      }
      totalSeen++;
      if (bucket === 'cancelled') {
        hasCancelled = true;
        assertNoCancelErrorFields(entry, { strictSuccess: false });
        if (entry.status !== undefined && entry.status !== null) {
          directCheck(
            typeof entry.status === 'string' &&
              SXBET_V3_CONFIRMED_CANCEL_ENTRY_STATUSES.has(entry.status.trim().toUpperCase()),
          );
        }
      } else if (bucket === 'notCancelled') {
        hasNotCancelled = true;
        directCheck(typeof entry.reason === 'string' && entry.reason.length > 0);
      } else {
        hasUnconfirmed = true;
      }
      if (entry.commandId !== undefined) {
        directCheck(typeof entry.commandId === 'string' && entry.commandId.length > 0);
      }
    }
  }
  directCheck(sawBucket);

  if (expectedOrderId !== undefined) {
    const outcome =
      seen !== undefined
        ? seen.get(expectedOrderId)
        : firstKey === expectedOrderId
          ? firstBucket
          : undefined;
    // An unconfirmed cancel can still land, so it is unknown, not refused.
    directCheck(outcome !== undefined && outcome !== 'unconfirmed');
    return outcome === 'cancelled';
  }
  directCheck(totalSeen > 0);
  if (hasCancelled && !hasNotCancelled && !hasUnconfirmed) return true;
  if (hasNotCancelled && !hasCancelled && !hasUnconfirmed) return false;
  throw Error('Invalid venue response');
}

/**
 * Zero-hop SX Bet V3 adapter for DirectSession. Uses native `SxbetSigner` from
 * `@predictefy/exec-core-node` when available, with pure-JS ethers EIP-712 fallback when absent.
 * Holds zero `#pending` state across transport errors.
 */
export class SxbetDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'sxbet';
  readonly origin: string;
  readonly #chainId: number;
  readonly #domain: Readonly<SxbetV3Domain>;
  readonly #domainSeparatorPrefix: Uint8Array;
  readonly #baseToken: string;
  readonly #baseTokenLower: string;
  readonly #oddsLadderStepSize: bigint;
  readonly #timeInForce: SxbetTimeInForce;
  readonly #expirySeconds: number;
  readonly #now: () => number;
  readonly #saltFn?: (walSalt: number) => string;
  readonly #maker: string;
  #apiKey: string;
  #key?: Buffer;
  #signingKey?: SigningKey;
  #native?: SxbetNativeSigner;
  #lastMinOrderSizeStr?: string;
  #lastMinOrderSizeUnits?: bigint;
  #lastTickSizeStr?: string;
  #lastTickSizeUnits?: bigint;
  #owned = false;
  #closed = false;

  constructor(options: SxbetDirectAdapterOptions) {
    try {
      directCheck(directRecord(options));
      const {
        apiKey,
        privateKey,
        maker,
        signer,
        domain,
        baseToken,
        oddsLadderStepSize = SXBET_DEFAULT_ODDS_LADDER_STEP,
        timeInForce = 'GTC',
        expirySeconds,
        nowMs = Date.now,
        saltFn,
      } = options;
      this.origin = directSxbetOrigin(options.origin);
      this.#chainId = configuredChainId(this.origin);
      this.#domain = directSxbetDomain(domain, this.#chainId);
      const domainHash = TypedDataEncoder.hashDomain(this.#domain);
      const prefix = new Uint8Array(34);
      prefix[0] = 0x19;
      prefix[1] = 0x01;
      writeHex32(domainHash, prefix, 2);
      this.#domainSeparatorPrefix = prefix;
      this.#baseToken = directSxbetBaseToken(baseToken, this.#chainId);
      this.#baseTokenLower = this.#baseToken.toLowerCase();
      this.#oddsLadderStepSize = directSxbetLadderStep(oddsLadderStepSize);
      directCheck(timeInForce === 'GTC' || timeInForce === 'IOC' || timeInForce === 'FOK');
      this.#timeInForce = timeInForce;
      const defaultTtl = timeInForce === 'GTC' ? V3_DEFAULT_GTC_TTL_SECONDS : V3_TAKER_TTL_SECONDS;
      const ttl = expirySeconds ?? defaultTtl;
      directCheck(Number.isSafeInteger(ttl) && ttl > 0 && ttl <= V3_MAX_TTL_SECONDS);
      this.#expirySeconds = ttl;
      directCheck(typeof nowMs === 'function');
      this.#now = nowMs;
      if (saltFn !== undefined) {
        directCheck(typeof saltFn === 'function');
        this.#saltFn = saltFn;
      }
      directCheck(typeof apiKey === 'string' && SXBET_API_KEY_RE.test(apiKey));
      this.#apiKey = apiKey;

      if (signer !== undefined && signer !== false) {
        directCheck(
          directRecord(signer) &&
            signer.closed !== true &&
            typeof signer.signOrder === 'function' &&
            typeof signer.address === 'string' &&
            EVM_ADDRESS_RE.test(signer.address),
        );
        this.#maker = getAddress(signer.address);
        this.#native = signer;
      } else {
        directCheck(typeof privateKey === 'string' && SXBET_PRIVATE_KEY_RE.test(privateKey));
        const keyBuf = Buffer.alloc(32);
        directCheck(keyBuf.write(privateKey.slice(-64), 'hex') === 32);
        this.#key = keyBuf;
        const signingKey = new SigningKey(keyBuf);
        this.#maker = getAddress(computeAddress(signingKey));
        if (signer !== false) {
          const addon = directNativeAddon() as SxbetNativeAddonSurface | undefined;
          if (typeof addon?.SxbetSigner === 'function') {
            const native = new addon.SxbetSigner(keyBuf);
            this.#native = native;
            this.#owned = true;
            directCheck(
              typeof native.address === 'string' &&
                EVM_ADDRESS_RE.test(native.address) &&
                getAddress(native.address) === this.#maker,
            );
            this.#key.fill(0);
            this.#key = undefined;
          } else {
            this.#signingKey = signingKey;
          }
        } else {
          this.#signingKey = signingKey;
        }
      }

      if (maker !== undefined) {
        directCheck(typeof maker === 'string' && EVM_ADDRESS_RE.test(maker));
        directCheck(getAddress(maker) === this.#maker);
      }
    } catch {
      this.close();
      throw Error('Invalid SX Bet credentials or options');
    }
  }

  #headers(): Record<string, string> {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      [SXBET_V3_API_KEY_HEADER]: this.#apiKey,
    };
  }

  #signOrderDigest(rawOrder: SxbetV3RawOrder): string {
    const structHash = SXBET_V3_ORDER_ENCODER.hash(rawOrder);
    const digestInput = new Uint8Array(66);
    digestInput.set(this.#domainSeparatorPrefix, 0);
    writeHex32(structHash, digestInput, 34);
    const expectedDigest = keccak256(digestInput);
    let signature: string;
    if (this.#native) {
      if (this.#closed || this.#native.closed === true) throw Error('SX Bet adapter closed');
      const out = this.#native.signOrder(
        { ...rawOrder },
        {
          name: this.#domain.name,
          version: this.#domain.version,
          chainId: this.#domain.chainId,
          verifyingContract: this.#domain.verifyingContract,
        },
      );
      if (this.#closed) throw Error('SX Bet adapter closed');
      directCheck(
        directRecord(out) &&
          typeof out.digestHex === 'string' &&
          HASH_RE.test(out.digestHex) &&
          sameAsciiIgnoreCase(out.digestHex, expectedDigest),
      );
      signature = assertCanonicalSxbetSignature(out.signatureHex);
    } else {
      if (this.#closed || !this.#signingKey) throw Error('SX Bet adapter closed');
      signature = assertCanonicalSxbetSignature(this.#signingKey.sign(expectedDigest).serialized);
      if (this.#closed) throw Error('SX Bet adapter closed');
    }
    directCheck(recoverAddress(expectedDigest, signature) === this.#maker);
    return signature;
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('SX Bet adapter closed');
    try {
      directCheck(directRecord(order) && directRecord(spec));
      const id = order.id;
      const marketId = order.marketId;
      const outcomeId = order.outcomeId;
      const side = order.side;
      const price = order.price;
      const size = order.size;
      const specVersion = spec.version;
      const specVenue = spec.venue;
      const specMarketId = spec.marketId;
      const specOutcomeId = spec.outcomeId;
      directCheck(
        validId(id) &&
          validId(marketId) &&
          validId(outcomeId) &&
          (side === 'buy' || side === 'sell') &&
          Number.isSafeInteger(salt) &&
          salt >= 0 &&
          specVersion === 1 &&
          specVenue === 'sxbet' &&
          specMarketId === marketId &&
          specOutcomeId === outcomeId &&
          typeof price === 'number' &&
          Number.isFinite(price) &&
          price > 0 &&
          price < 1 &&
          typeof size === 'number' &&
          Number.isFinite(size) &&
          size > 0,
      );
      const minOrderSize = spec.minOrderSize;
      let minUnits: bigint;
      if (
        typeof minOrderSize === 'string' &&
        minOrderSize === this.#lastMinOrderSizeStr &&
        this.#lastMinOrderSizeUnits !== undefined
      ) {
        minUnits = this.#lastMinOrderSizeUnits;
      } else {
        directCheck(typeof minOrderSize === 'string' && SXBET_DECIMAL_RE.test(minOrderSize));
        minUnits = parseUnits(minOrderSize, BASE_TOKEN_DECIMALS);
        directCheck(minUnits > 0n);
        this.#lastMinOrderSizeStr = minOrderSize;
        this.#lastMinOrderSizeUnits = minUnits;
      }
      const tickSize = spec.tickSize;
      let tickUnits: bigint;
      if (
        typeof tickSize === 'string' &&
        tickSize === this.#lastTickSizeStr &&
        this.#lastTickSizeUnits !== undefined
      ) {
        tickUnits = this.#lastTickSizeUnits;
      } else {
        directCheck(typeof tickSize === 'string' && SXBET_DECIMAL_RE.test(tickSize));
        tickUnits = parseUnits(tickSize, 20);
        directCheck(tickUnits > 0n);
        this.#lastTickSizeStr = tickSize;
        this.#lastTickSizeUnits = tickUnits;
      }
      const exchangeContract = spec.exchangeContract;
      if (exchangeContract !== null && exchangeContract !== this.#domain.verifyingContract) {
        directCheck(
          typeof exchangeContract === 'string' &&
            EVM_ADDRESS_RE.test(exchangeContract) &&
            getAddress(exchangeContract) === this.#domain.verifyingContract,
        );
      }
      const specExtra = spec.extra;
      const specBaseToken = specExtra?.baseToken;
      if (specBaseToken !== undefined && specBaseToken !== this.#baseToken) {
        directCheck(
          typeof specBaseToken === 'string' &&
            EVM_ADDRESS_RE.test(specBaseToken) &&
            getAddress(specBaseToken) === this.#baseToken,
        );
      }
      const specOddsLadderStepSize = specExtra?.oddsLadderStepSize;
      const ladderStep =
        specOddsLadderStepSize !== undefined
          ? directSxbetLadderStep(specOddsLadderStepSize)
          : this.#oddsLadderStepSize;

      const market = parseSxbetMarketRef(marketId, outcomeId, side);
      const amount = amountUnits(size);
      directCheck(amount >= minUnits);
      const requested = probabilityUnits(price);
      directCheck(requested % tickUnits === 0n);
      const percentageOdds = side === 'sell' ? SXBET_ODDS_SCALE - requested : requested;
      directCheck(percentageOdds > 0n && percentageOdds < SXBET_ODDS_SCALE);
      if (this.#timeInForce === 'GTC') {
        directCheck(checkOddsLadderValid(percentageOdds, ladderStep));
      }

      const nowMs = this.#now();
      directCheck(Number.isSafeInteger(nowMs) && nowMs > 0);
      const nowSeconds = Math.floor(nowMs / 1000);
      const expiry = nowSeconds + this.#expirySeconds;
      directCheck(Number.isSafeInteger(nowSeconds) && nowSeconds > 0);
      directCheck(Number.isSafeInteger(expiry) && expiry > nowSeconds);

      const saltRaw = this.#saltFn
        ? this.#saltFn(salt)
        : '0x' + BigInt(salt).toString(16).padStart(64, '0');
      directCheck(typeof saltRaw === 'string' && HASH_RE.test(saltRaw));

      if (this.#closed) throw Error('SX Bet adapter closed');

      const rawOrder: SxbetV3RawOrder = {
        marketHash: market.marketHash,
        baseToken: this.#baseToken,
        totalBetSize: amount.toString(),
        percentageOdds: percentageOdds.toString(),
        salt: toLowerAsciiIfNeeded(saltRaw),
        expiry,
        maker: this.#maker,
        isMakerBettingOutcomeOne: market.isMakerBettingOutcomeOne,
      };
      const orderSignature = this.#signOrderDigest(rawOrder);
      if (this.#closed) throw Error('SX Bet adapter closed');

      return {
        method: 'POST' as const,
        path: SXBET_V3_ORDERS_PATH,
        headers: this.#headers(),
        body: JSON.stringify({
          orders: [
            {
              ...rawOrder,
              timeInForce: this.#timeInForce,
              orderSignature,
            },
          ],
          waitForOutcome: true,
        }),
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'SX Bet adapter closed') throw error;
      throw Error('SX Bet order signing failed');
    }
  }

  /**
   * Parse an SX Bet V3 placement receipt using solely the per-request `order` pass-through
   * (zero `#pending` state). Fails closed on malformed JSON, non-2xx responses, contradictory
   * error/status fields, and missing fill prices or quantities.
   */
  parseOrder(response: VenueResponse, order?: Readonly<DirectOrder>): OrderResult {
    const body = directReceipt(response);
    try {
      return parseSxbetDirectOrderReceipt(
        body,
        this.#timeInForce,
        this.#maker,
        this.#baseTokenLower,
        order,
      );
    } catch {
      throw Error('Invalid venue response');
    }
  }

  signCancel(venueOrderId: string) {
    if (this.#closed) throw Error('SX Bet adapter closed');
    try {
      directCheck(typeof venueOrderId === 'string' && HASH_RE.test(venueOrderId));
      if (this.#closed) throw Error('SX Bet adapter closed');
      return {
        method: 'DELETE' as const,
        path: SXBET_V3_ORDERS_PATH,
        headers: this.#headers(),
        body: JSON.stringify({ orders: [{ orderId: venueOrderId }] }),
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'SX Bet adapter closed') throw error;
      throw Error('SX Bet cancel signing failed');
    }
  }

  /**
   * Parse an SX Bet V3 cancel receipt. Fails closed on malformed JSON, non-2xx responses,
   * contradictory bucket/error fields, missing `reason` on `notCancelled`, and missing/duplicate
   * entries for `venueOrderId`.
   */
  parseCancel(response: VenueResponse, venueOrderId?: string): boolean {
    const body = directReceipt(response);
    try {
      return parseSxbetDirectCancelReceipt(body, venueOrderId);
    } catch {
      throw Error('Invalid venue response');
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#apiKey = '';
    this.#key?.fill(0);
    this.#key = undefined;
    this.#signingKey = undefined;
    this.#lastMinOrderSizeStr = undefined;
    this.#lastMinOrderSizeUnits = undefined;
    this.#lastTickSizeStr = undefined;
    this.#lastTickSizeUnits = undefined;
    const signer = this.#native;
    this.#native = undefined;
    const owned = this.#owned;
    this.#owned = false;
    try {
      if (owned) signer?.close();
    } catch {
      throw Error('SX Bet signer close failed');
    }
  }
}
