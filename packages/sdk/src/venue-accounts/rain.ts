import {
  Interface,
  Wallet,
  getAddress,
  isAddress,
  keccak256,
  parseUnits,
  toQuantity,
} from 'ethers';
import { NetworkError, NotSupportedError, PredictefyError, ValidationError } from '../errors.js';
import type {
  RainCreateOrderParams,
  RainMarketProtection,
  RainOptionSide,
  RainOrder,
  RainVenueCredentials,
} from './types.js';
import { markOrderUnknown, orderWrite, resolveFetch, venueTransportReason } from './shared.js';
import { plainDecimal } from './lossless-decimal.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

export const RAIN_ARBITRUM_CHAIN_ID = 42161;
export const RAIN_ARBITRUM_USDT = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9';
export const RAIN_ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';

export type RainGeneration = 'v1' | 'v2';
export const DEFAULT_RAIN_V1_API_URL = 'https://prod-api.rain.one';
export const DEFAULT_RAIN_API_URL = 'https://prod2-api.rain.one';
export function resolveRainApiUrl(generation: RainGeneration = 'v2'): string {
  const configured = typeof process !== 'undefined' ? process.env.RAIN_API_URL : undefined;
  const defaultUrl = generation === 'v1' ? DEFAULT_RAIN_V1_API_URL : DEFAULT_RAIN_API_URL;
  return (configured || defaultUrl).replace(/\/+$/, '');
}
const DEFAULT_ARBITRUM_RPC_URL = 'https://arb1.arbitrum.io/rpc';
const RAIN_APPROVAL_CAP_UNITS = 10n ** 18n; // 10^12 whole tokens at 6 decimals.
const RECEIPT_ATTEMPTS = 120;
const RECEIPT_POLL_MS = 500;
const BPS_SCALE = 10_000n;
/** 10000 bps would floor the minimum at zero, which is exactly what protection must prevent. */
const RAIN_MAX_SLIPPAGE_BPS = 9_999;

// Rain V2's trading surface, from the Solidity verified on Sourcify for chain 42161 — byte-identical
// to the interface the hosted path encodes. Every
// V2 write threads Rain's YES/NO `optionSide`, and both market forms carry a slippage floor and an
// absolute deadline. The shorter forms this SDK used to encode omit `optionSide` entirely, which is
// coherent with Rain V1 (flat options, no side axis) and cannot match a V2 diamond's selectors.
const TRADE_ABI = [
  'function enterOption(uint256 option,uint8 optionSide,uint256 amount,uint256 minSharesOut,uint256 deadline)',
  'function sellOption(uint256 option,uint8 optionSide,uint256 amount,uint256 minAmountOut,uint256 deadline)',
  'function placeBuyOrder(uint256 option,uint8 optionSide,uint256 price,uint256 amount,bool postOnly) returns (uint256 orderID)',
  'function placeSellOrder(uint256 option,uint8 optionSide,uint256 price,uint256 shares,bool postOnly) returns (uint256 orderID)',
  'function cancelBuyOrders(uint256 option,uint8[] optionSide,uint256[] price,uint256[] orderID)',
  'function cancelSellOrders(uint256 option,uint8[] optionSide,uint256[] price,uint256[] orderID)',
  'function baseToken() view returns (address)',
  'function baseTokenDecimals() view returns (uint256)',
  // The event topic distinguishes V2's extra YES/NO word from legacy five-field receipts.
  // Arbitrum mainnet tx 0x38d24aef0bfb13cdc35aa99aaf2da0487862050a8f558b8b475936665d604443
  // on 0x769949c6b3ecb459e6ef3d001b1e728855cebd7a confirms the V2 PlaceBuyOrder layout
  // (orderOption, optionSide, orderPrice, orderAmount, orderID, indexed maker).
  // orderAmount matches calldata word 3 exactly: 1,000,000 base-token atoms.
  'event PlaceBuyOrder(uint256 orderOption,uint8 optionSide,uint256 orderPrice,uint256 orderAmount,uint256 orderID,address indexed maker)',
  'event PlaceSellOrder(uint256 orderOption,uint8 optionSide,uint256 orderPrice,uint256 orderAmount,uint256 orderID,address indexed maker)',
  'event PlaceBuyOrder(uint256 orderOption,uint256 orderPrice,uint256 orderAmount,uint256 orderID,address indexed maker)',
  'event PlaceSellOrder(uint256 orderOption,uint256 orderPrice,uint256 orderAmount,uint256 orderID,address indexed maker)',
] as const;
const ERC20_ABI = [
  'function allowance(address owner,address spender) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
] as const;
const tradeInterface = new Interface(TRADE_ABI);
const erc20Interface = new Interface(ERC20_ABI);
const BASE_TOKEN_CALLDATA = tradeInterface.encodeFunctionData('baseToken');
const BASE_TOKEN_DECIMALS_CALLDATA = tradeInterface.encodeFunctionData('baseTokenDecimals');
const RAIN_ARBITRUM_CHAIN_ID_BIGINT = BigInt(RAIN_ARBITRUM_CHAIN_ID);
const RAIN_SUPPORTED_BASE_TOKENS = new Set([
  getAddress(RAIN_ARBITRUM_USDT),
  getAddress(RAIN_ARBITRUM_USDC),
]);
const RAIN_BUY_TOPIC_V2 = tradeInterface
  .getEvent('PlaceBuyOrder(uint256,uint8,uint256,uint256,uint256,address)')!
  .topicHash.toLowerCase();
const RAIN_BUY_TOPIC_V1 = tradeInterface
  .getEvent('PlaceBuyOrder(uint256,uint256,uint256,uint256,address)')!
  .topicHash.toLowerCase();
const RAIN_SELL_TOPIC_V2 = tradeInterface
  .getEvent('PlaceSellOrder(uint256,uint8,uint256,uint256,uint256,address)')!
  .topicHash.toLowerCase();
const RAIN_SELL_TOPIC_V1 = tradeInterface
  .getEvent('PlaceSellOrder(uint256,uint256,uint256,uint256,address)')!
  .topicHash.toLowerCase();
const RAIN_GEN_PREFIX_RE = /^v[12]:/;
const RAIN_MARKET_ID_RE = /^rain:(?:v[12]:)?([a-zA-Z0-9_-]+)$/;
const HEX_PREFIX_RE = /^0x/i;
const UINT_RE = /^\d+$/;

export interface RainRawTransaction {
  to: string;
  data: string;
  value: bigint;
}

export interface RainSignableTransaction extends RainRawTransaction {
  nonce: number;
  gasPrice: bigint;
  gasLimit: bigint;
}

interface RainOrderBuildParamsBase {
  contractAddress: string;
  /** Rain's 1-indexed on-chain option id (the outcome id's choice index). */
  choiceIndex: number;
  /** Order direction. This is NOT Rain's YES/NO option side. */
  side: 'buy' | 'sell';
  /** Base-token units when buying; share units when selling. */
  amount: number;
  decimals: number;
  /** Rain's YES/NO axis. Every V2 write takes it, and it is never inferred from `side`. */
  optionSide: RainOptionSide;
}

/** Market builds carry mandatory protection, so an unprotected one cannot be expressed. */
export interface RainMarketOrderBuildParams extends RainOrderBuildParamsBase {
  type: 'market';
  protection: RainMarketProtection;
}

/**
 * Limit builds need no slippage floor — the resting limit price is itself the protection — but
 * Rain V2 still requires `optionSide`, and `postOnly` selects maker-only placement.
 */
export interface RainLimitOrderBuildParams extends RainOrderBuildParamsBase {
  type: 'limit';
  price?: number;
  /** Maker-only placement. Defaults to false: an ordinary limit order that may cross. */
  postOnly?: boolean;
}

export type RainOrderBuildParams = RainMarketOrderBuildParams | RainLimitOrderBuildParams;

interface RainMarketContext {
  contractAddress: string;
  baseToken: string;
  decimals: number;
}

export interface RainCancelBuildParams {
  contractAddress: string;
  side: 'buy' | 'sell';
  choiceIndex: number;
  /** Required: V2 cancel keys the resting order by YES/NO side as well as option and price. */
  optionSide: RainOptionSide;
  price1e18: bigint;
  rainOrderId: bigint;
}

interface RainOrderRef extends RainCancelBuildParams {
  txHash: string;
}

interface RpcReceipt {
  status?: string;
  logs?: Array<{ address: string; data: string; topics: string[] }>;
}

function validation(message: string, code = 'BAD_REQUEST'): ValidationError {
  return new ValidationError({
    status: 400,
    code,
    message,
    retryable: false,
    exchange: 'Rain',
  });
}

function notSupported(message: string): NotSupportedError {
  return new NotSupportedError({
    status: 501,
    code: 'NOT_SUPPORTED',
    message,
    retryable: false,
    exchange: 'Rain',
  });
}

function checkedAddress(value: string, label: string): string {
  if (typeof value !== 'string') throw validation(`${label} must be a valid EVM address`);
  try {
    return getAddress(value);
  } catch {
    throw validation(`${label} must be a valid EVM address`);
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

function normalizeRainId(id: string): string {
  if (typeof id !== 'string') throw validation('Rain IDs must be strings');
  return RAIN_GEN_PREFIX_RE.test(id) ? `rain:${id}` : id;
}

function positiveUnits(value: number, decimals: number, label: string): bigint {
  if (!Number.isFinite(value) || value <= 0) throw validation(`${label} must be greater than 0`);
  let units: bigint;
  try {
    units = parseUnits(plainDecimal(value), decimals);
  } catch {
    throw validation(`${label} has more than ${decimals} decimal places`);
  }
  if (units <= 0n) throw validation(`${label} is below the token's minimum unit`);
  return units;
}

function priceUnits(price: number | undefined): bigint {
  if (price == null || !Number.isFinite(price) || price <= 0 || price >= 1) {
    throw validation('Rain limit orders require a price satisfying 0 < price < 1');
  }
  return positiveUnits(price, 18, 'Rain limit price');
}

function slippageRequired(message: string): ValidationError {
  return validation(message, 'RAIN_SLIPPAGE_REQUIRED');
}

/** Rain option ids are 1-indexed on-chain; option 0 is not a real outcome. */
function marketOption(choiceIndex: number): bigint {
  if (!Number.isSafeInteger(choiceIndex) || choiceIndex < 1) {
    throw validation('Rain option must be a positive 1-indexed integer', 'RAIN_INVALID_OPTION');
  }
  return BigInt(choiceIndex);
}

/** Never inferred from `side`: buy/sell is the order direction, YES/NO is a separate axis. */
function marketOptionSide(optionSide: RainOptionSide | undefined): RainOptionSide {
  if (optionSide !== 1 && optionSide !== 2) {
    throw validation(
      'optionSide must be explicitly set to 1 (YES) or 2 (NO); the verified source reverts on 0',
      'RAIN_INVALID_SIDE',
    );
  }
  return optionSide;
}

/** An absolute Unix-seconds timestamp — a duration or an already-expired one is refused. */
function marketDeadline(deadline: number | undefined): bigint {
  if (deadline === undefined || !Number.isSafeInteger(deadline) || deadline <= 0) {
    throw validation(
      'Rain market orders require deadline as an absolute Unix-seconds integer',
      'RAIN_INVALID_DEADLINE',
    );
  }
  if (deadline <= Math.floor(Date.now() / 1000)) {
    throw validation(
      'Rain market deadline must be in the future; a past deadline reverts on-chain',
      'RAIN_INVALID_DEADLINE',
    );
  }
  return BigInt(deadline);
}

/** postOnly is an execution preference, not a safety property, so it defaults to a plain order. */
function limitPostOnly(postOnly: boolean | undefined): boolean {
  if (postOnly === undefined) return false;
  if (typeof postOnly !== 'boolean') throw validation('Rain postOnly must be a boolean');
  return postOnly;
}

/**
 * Derive the mandatory output floor from exactly one caller-supplied form. Every path out of
 * this function is either a positive floor or a typed refusal — there is no zero-floor path,
 * because a zero minimum is what disables Rain's on-chain slippage check entirely. The unit
 * follows the direction: share atoms for a market buy, base-token atoms for a market sell.
 */
function marketMinOut(protection: Partial<RainMarketProtection>): bigint {
  const { minOut, quotedOut, slippageBps } = protection;
  if (minOut !== undefined && (quotedOut !== undefined || slippageBps !== undefined)) {
    throw slippageRequired(
      'Rain protection takes either minOut or quotedOut with slippageBps, never both',
    );
  }
  if (minOut !== undefined) {
    if (typeof minOut !== 'bigint' || minOut <= 0n) {
      throw slippageRequired('minOut must be a positive bigint of output atoms');
    }
    return minOut;
  }
  if (typeof quotedOut !== 'bigint' || quotedOut <= 0n) {
    throw slippageRequired(
      'Rain market orders require minOut, or quotedOut with slippageBps, as a floor',
    );
  }
  if (!Number.isInteger(slippageBps) || slippageBps! < 1 || slippageBps! > RAIN_MAX_SLIPPAGE_BPS) {
    throw slippageRequired(
      'slippageBps must be explicitly set to 1..9999; zero disables protection',
    );
  }
  const floor = (quotedOut * (BPS_SCALE - BigInt(slippageBps!))) / BPS_SCALE;
  if (floor <= 0n) {
    throw slippageRequired(
      'the supplied Rain quote and slippageBps cannot produce a nonzero floor',
    );
  }
  return floor;
}

function validateOrderDirection(params: RainOrderBuildParams | RainCreateOrderParams): void {
  if (params.side !== 'buy' && params.side !== 'sell') {
    throw validation('Rain order side must be buy or sell');
  }
  if (params.type !== 'market' && params.type !== 'limit') {
    throw validation('Rain order type must be market or limit');
  }
}

function buildRainOrderTransactionInternal(
  params: RainOrderBuildParams,
  prevalidatedTo?: string,
): { tx: RainRawTransaction; amount: bigint; price1e18: bigint } {
  validateOrderDirection(params);
  const to = prevalidatedTo ?? checkedAddress(params.contractAddress, 'Rain market contract');
  const option = marketOption(params.choiceIndex);
  const optionSide = marketOptionSide(params.optionSide);
  const amount = positiveUnits(params.amount, params.decimals, 'Rain order amount');
  if (params.type === 'market') {
    // Protection is validated BEFORE encoding, so the only market calldata this function can
    // ever return carries a positive floor and a future deadline. `?? {}` keeps the refusal
    // typed for JavaScript callers who omit the field the TypeScript union already requires.
    const protection: Partial<RainMarketProtection> = params.protection ?? {};
    // enterOption swaps base-token in for shares; sellOption swaps shares back out for
    // base-token proceeds. Both take the same protected 5-argument shape.
    const method = params.side === 'buy' ? 'enterOption' : 'sellOption';
    return {
      tx: {
        to,
        data: tradeInterface.encodeFunctionData(method, [
          option,
          optionSide,
          amount,
          marketMinOut(protection),
          marketDeadline(protection.deadline),
        ]),
        value: 0n,
      },
      amount,
      price1e18: 0n,
    };
  }
  const price1e18 = priceUnits(params.price);
  const method = params.side === 'buy' ? 'placeBuyOrder' : 'placeSellOrder';
  // Same ABI position and type in both directions, but placeBuyOrder's fourth argument is
  // base-token `amount` while placeSellOrder's is `shares`. `amount` already carries the
  // caller's direction-appropriate unit.
  return {
    tx: {
      to,
      data: tradeInterface.encodeFunctionData(method, [
        option,
        optionSide,
        price1e18,
        amount,
        limitPostOnly(params.postOnly),
      ]),
      value: 0n,
    },
    amount,
    price1e18,
  };
}

/** Encode Rain V2's verified market/limit calldata without importing the venue SDK. */
export function buildRainOrderTransaction(params: RainOrderBuildParams): RainRawTransaction {
  return buildRainOrderTransactionInternal(params).tx;
}

/** Rain buys require an ERC-20 allowance for the market contract. */
export function buildRainApprovalTransaction(
  tokenAddress: string,
  marketContract: string,
  amount: bigint,
): RainRawTransaction {
  const to = checkedAddress(tokenAddress, 'Rain base token');
  const spender = checkedAddress(marketContract, 'Rain market contract');
  if (amount <= 0n || amount > RAIN_APPROVAL_CAP_UNITS) {
    throw validation('Rain approval amount must be finite and at most 10^12 whole tokens');
  }
  return {
    to,
    data: erc20Interface.encodeFunctionData('approve', [spender, amount]),
    value: 0n,
  };
}

/**
 * Encode cancellation for a resting Rain order whose on-chain order ID is known. V2's shape is
 * one SCALAR option plus three arrays indexed in parallel — not the three-array form (including
 * an option array) this SDK used to encode.
 */
export function buildRainCancelTransaction(ref: RainCancelBuildParams): RainRawTransaction {
  if (ref.side !== 'buy' && ref.side !== 'sell') {
    throw validation('Rain order side must be buy or sell');
  }
  if (ref.rainOrderId <= 0n) throw validation('Rain cancellation requires an on-chain order ID');
  const method = ref.side === 'buy' ? 'cancelBuyOrders' : 'cancelSellOrders';
  return {
    to: checkedAddress(ref.contractAddress, 'Rain market contract'),
    data: tradeInterface.encodeFunctionData(method, [
      marketOption(ref.choiceIndex),
      [marketOptionSide(ref.optionSide)],
      [ref.price1e18],
      [ref.rainOrderId],
    ]),
    value: 0n,
  };
}

function signRainTransactionWithWallet(
  wallet: Wallet,
  tx: RainSignableTransaction,
): Promise<string> {
  return wallet.signTransaction({
    type: 0,
    chainId: RAIN_ARBITRUM_CHAIN_ID,
    nonce: tx.nonce,
    gasPrice: tx.gasPrice,
    gasLimit: tx.gasLimit,
    to: tx.to,
    data: tx.data,
    value: tx.value,
  });
}

/** Sign an Arbitrum legacy transaction locally with the user's EVM key. */
export function signRainTransaction(
  privateKey: string,
  tx: RainSignableTransaction,
): Promise<string> {
  return signRainTransactionWithWallet(new Wallet(privateKey), tx);
}

/**
 * Rain venue-direct trading client. Market resolution calls Rain directly; chain
 * reads and signed transaction broadcasts call only the user's configured RPC.
 */
export class RainAccountClient {
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: RainVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  readonly #apiUrlOverride?: string;
  readonly #rpcUrl: string;
  private readonly clock: () => number;
  private rpcId = 0;
  #wallet?: Wallet;

  constructor(
    opts: {
      credentials?: RainVenueCredentials;
      fetchImpl?: typeof fetch;
      apiUrl?: string;
      clock?: () => number;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
    } = {},
  ) {
    this.volume = new VenueVolumeSink('rain', opts);
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.#apiUrlOverride = opts.apiUrl?.replace(/\/+$/, '');
    this.#rpcUrl = opts.credentials?.rpcUrl ?? DEFAULT_ARBITRUM_RPC_URL;
    this.clock = opts.clock ?? Date.now;
  }

  /** Resolve, approve, locally sign, and broadcast a normalized Rain order. */
  async createOrder(params: RainCreateOrderParams): Promise<RainOrder> {
    validateOrderDirection(params);
    const { marketId, outcomeId, choiceIndex } = this.orderIds(params);
    const wallet = this.requireWallet();
    const market = await this.resolveMarket(marketId);
    await this.assertArbitrum();
    const {
      tx: raw,
      amount,
      price1e18,
    } = buildRainOrderTransactionInternal(
      params.type === 'market'
        ? {
            contractAddress: market.contractAddress,
            choiceIndex,
            side: params.side,
            type: 'market',
            amount: params.amount,
            decimals: market.decimals,
            optionSide: params.optionSide,
            protection: params.protection,
          }
        : {
            contractAddress: market.contractAddress,
            choiceIndex,
            side: params.side,
            type: 'limit',
            amount: params.amount,
            price: params.price,
            decimals: market.decimals,
            optionSide: params.optionSide,
            postOnly: params.postOnly,
          },
      market.contractAddress,
    );
    // Validate the full order before a buy can spend gas on an approval.
    if (params.side === 'buy') {
      await this.ensureApproval(wallet, market, amount);
    }
    const txHash = await this.send(wallet, raw, true);
    const receipt = await this.waitForOrderReceipt(txHash);
    const ref = {
      contractAddress: market.contractAddress,
      side: params.side,
      choiceIndex,
      optionSide: params.optionSide,
      price1e18,
      txHash,
    };
    const rainOrderId =
      params.type === 'limit'
        ? this.placementOrderId(receipt, ref, wallet.address, amount, params.postOnly)
        : 0n;
    const id = this.encodeOrderId({ ...ref, rainOrderId });
    const marketOrder = params.type === 'market';
    // 2026-12-02: Rain's own order id is too long for the wire id, so the placement transaction
    // hash is the order reference. The cancel path reports the same hash.
    this.volume.placed({
      instrumentId: marketId,
      outcomeId,
      orderId: txHash,
      // Buys spend base tokens; sells spend shares.
      quantity: sdkVolumeAmount(params.amount, params.side === 'buy' ? 'base-token' : 'share'),
      limitPrice: params.type === 'limit' ? sdkVolumeAmount(params.price, 'probability') : null,
      side: params.side,
      orderType: params.type,
    });
    return {
      id,
      marketId,
      outcomeId,
      side: params.side,
      type: params.type,
      // Market orders are AMM swaps with no caller-chosen price to echo back.
      price: params.type === 'limit' ? params.price : undefined,
      amount: params.amount,
      status: marketOrder ? 'filled' : 'open',
      filled: marketOrder ? params.amount : 0,
      remaining: marketOrder ? 0 : params.amount,
      timestamp: this.clock(),
      txHash,
      chain: 'arbitrum',
    };
  }

  /** Cancel a confirmed resting limit order using the order ID returned by createOrder. */
  async cancelOrder(orderId: string): Promise<RainOrder> {
    const ref = this.decodeOrderId(orderId);
    if (ref.rainOrderId === 0n) {
      throw notSupported('Rain market orders are atomic and cannot be canceled');
    }
    const wallet = this.requireWallet();
    await this.assertArbitrum();
    const txHash = await this.send(
      wallet,
      buildRainCancelTransaction({
        contractAddress: ref.contractAddress,
        side: ref.side,
        choiceIndex: ref.choiceIndex,
        optionSide: ref.optionSide,
        price1e18: ref.price1e18,
        rainOrderId: ref.rainOrderId,
      }),
    );
    await this.waitForReceipt(txHash);
    // 2026-12-02: report the observed state after the cancel transaction confirms.
    this.volume.state({
      orderId: ref.txHash,
      orderState: 'cancelled',
      instrumentId: null,
      outcomeId: null,
    });
    return {
      id: orderId,
      marketId: 'rain:unknown',
      outcomeId: `rain:unknown:${ref.choiceIndex}`,
      side: ref.side,
      type: 'limit',
      price: Number(ref.price1e18) / 1e18,
      amount: 0,
      status: 'canceled',
      filled: 0,
      remaining: 0,
      timestamp: this.clock(),
      txHash,
      chain: 'arbitrum',
    };
  }

  private requireWallet(): Wallet {
    if (this.#wallet) return this.#wallet;
    if (!this.#credentials?.privateKey) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'Rain privateKey is required for client-side trading',
        retryable: false,
        exchange: 'Rain',
      });
    }
    try {
      this.#wallet = new Wallet(this.#credentials.privateKey);
      return this.#wallet;
    } catch {
      throw validation('Rain privateKey is invalid');
    }
  }

  private orderIds(params: RainCreateOrderParams) {
    // Exchange reads omit the venue prefix. Each ID can come from either SDK surface.
    const marketId = normalizeRainId(params.marketId);
    const outcomeId = normalizeRainId(params.outcomeId);
    const nativeId = RAIN_MARKET_ID_RE.exec(marketId)?.[1];
    if (!nativeId || (HEX_PREFIX_RE.test(nativeId) && !isAddress(nativeId))) {
      throw validation(`Invalid Rain marketId "${params.marketId}"; expected rain:{marketId}`);
    }
    const separator = outcomeId.lastIndexOf(':');
    if (outcomeId.slice(0, separator) !== marketId) {
      throw validation(
        `Invalid Rain outcomeId "${params.outcomeId}"; expected rain:{marketId}:{choiceIndex}`,
      );
    }
    const choice = outcomeId.slice(separator + 1);
    const choiceIndex = Number(choice);
    if (!UINT_RE.test(choice) || !Number.isSafeInteger(choiceIndex)) {
      throw validation(`Invalid Rain choice index in outcomeId "${params.outcomeId}"`);
    }
    marketOption(choiceIndex);
    return { marketId, outcomeId, choiceIndex };
  }

  private async resolveMarket(marketId: string): Promise<RainMarketContext> {
    const parts = marketId.split(':');
    const generation: RainGeneration =
      parts.length === 3 && (parts[1] === 'v1' || parts[1] === 'v2') ? parts[1] : 'v2';
    // Rain V1 and V2 coexist as separate live universes with no overlap and DIFFERENT execution
    // selectors (docs/catalog-coverage.md, docs/venue-capabilities.md). Only V2's interface is
    // source-verified, so a V1 pool fails closed here rather than being handed V2 calldata its
    // diamond cannot route.
    if (generation === 'v1') {
      throw notSupported(
        `Rain market ${marketId} is generation v1, whose execution selectors differ from the ` +
          'source-verified v2 interface this client encodes. Client-side trading supports v2 only.',
      );
    }
    const nativeId = parts.length === 3 ? parts[2] : parts[1];
    if (!nativeId) throw validation(`Invalid Rain marketId "${marketId}"`);
    const apiUrl = this.#apiUrlOverride ?? resolveRainApiUrl(generation);
    const response = await this.venueJson(`${apiUrl}/pools/pool/${encodeURIComponent(nativeId)}`);
    const root = this.record(response);
    if (!root) throw validation(`Rain market ${marketId} returned a malformed response`);
    const data = this.record(root.data) ?? root;
    const details = this.record(data.details) ?? data;
    const rawAddress = details.contractAddress;
    if (typeof rawAddress !== 'string') {
      throw validation(`Could not resolve contract address for Rain market ${marketId}`);
    }
    const contractAddress = checkedAddress(rawAddress, 'Rain market contract');
    const [baseTokenRaw, decimalsRaw] = await Promise.all([
      this.ethCall(contractAddress, BASE_TOKEN_CALLDATA),
      this.ethCall(contractAddress, BASE_TOKEN_DECIMALS_CALLDATA),
    ]);
    const baseToken = checkedAddress(
      String(tradeInterface.decodeFunctionResult('baseToken', baseTokenRaw)[0]),
      'Rain base token',
    );
    if (!RAIN_SUPPORTED_BASE_TOKENS.has(baseToken)) {
      throw notSupported(
        `Rain market base token ${baseToken} is unsupported; only Arbitrum USDT and USDC are supported`,
      );
    }
    const rawDecimals = BigInt(
      String(tradeInterface.decodeFunctionResult('baseTokenDecimals', decimalsRaw)[0]),
    );
    return { contractAddress, baseToken, decimals: this.normalizeDecimals(rawDecimals) };
  }

  private normalizeDecimals(raw: bigint): number {
    if (raw > 0n && raw <= 36n) return Number(raw);
    let scale = raw;
    let decimals = 0;
    while (scale > 1n && scale % 10n === 0n) {
      scale /= 10n;
      decimals += 1;
    }
    if (scale !== 1n || decimals > 36) {
      throw validation(`Unsupported Rain baseTokenDecimals value ${raw}`);
    }
    return decimals;
  }

  private async ensureApproval(
    wallet: Wallet,
    market: RainMarketContext,
    needed: bigint,
  ): Promise<void> {
    const data = erc20Interface.encodeFunctionData('allowance', [
      wallet.address,
      market.contractAddress,
    ]);
    const encoded = await this.ethCall(market.baseToken, data);
    const allowance = BigInt(String(erc20Interface.decodeFunctionResult('allowance', encoded)[0]));
    if (allowance >= needed) return;
    const hash = await this.send(
      wallet,
      buildRainApprovalTransaction(market.baseToken, market.contractAddress, needed),
    );
    await this.waitForReceipt(hash);
  }

  private async assertArbitrum(): Promise<void> {
    const chainId = BigInt(await this.rpc<string>('eth_chainId', []));
    if (chainId !== RAIN_ARBITRUM_CHAIN_ID_BIGINT) {
      throw validation(
        `Rain RPC is connected to chainId ${chainId}; expected Arbitrum ${RAIN_ARBITRUM_CHAIN_ID}`,
      );
    }
  }

  private async ethCall(to: string, data: string): Promise<string> {
    return this.rpc<string>('eth_call', [{ to, data }, 'latest']);
  }

  /** `isOrder` marks the broadcast that must not be repeated blindly. An approval or a cancel
   *  can be sent again safely. */
  private async send(wallet: Wallet, raw: RainRawTransaction, isOrder = false): Promise<string> {
    const nonceHex = await this.rpc<string>('eth_getTransactionCount', [wallet.address, 'pending']);
    const gasPriceHex = await this.rpc<string>('eth_gasPrice', []);
    const estimate = await this.rpc<string>('eth_estimateGas', [
      {
        from: wallet.address,
        to: raw.to,
        data: raw.data,
        value: toQuantity(raw.value),
      },
    ]);
    const nonce = Number(BigInt(nonceHex));
    if (!Number.isSafeInteger(nonce)) throw validation('Rain account nonce exceeds safe range');
    const signed = await signRainTransactionWithWallet(wallet, {
      ...raw,
      nonce,
      // Leave room for Arbitrum fee and gas changes between estimation and inclusion.
      gasPrice: (BigInt(gasPriceHex) * 125n + 99n) / 100n,
      gasLimit: (BigInt(estimate) * 120n + 99n) / 100n,
    });
    const localHash = keccak256(signed);
    const broadcast = this.rpc<string>('eth_sendRawTransaction', [signed]);
    const rpcHash = await (isOrder
      ? orderWrite(broadcast, `check transaction ${localHash} on Arbitrum`)
      : broadcast);
    if (!sameAsciiIgnoreCase(rpcHash, localHash)) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_TRANSACTION_HASH_MISMATCH',
        message:
          'Rain RPC returned a transaction hash that does not match the locally signed bytes',
        retryable: false,
        exchange: 'Rain',
      });
    }
    return localHash;
  }

  private async waitForReceipt(txHash: string): Promise<RpcReceipt> {
    for (let attempt = 0; attempt < RECEIPT_ATTEMPTS; attempt += 1) {
      const receipt = await this.rpc<RpcReceipt | null>('eth_getTransactionReceipt', [txHash]);
      if (receipt) {
        if (receipt.status == null || BigInt(receipt.status) !== 1n) {
          throw new PredictefyError({
            status: 0,
            code: 'VENUE_TRANSACTION_REVERTED',
            message: `Rain transaction ${txHash} reverted on Arbitrum`,
            retryable: false,
            exchange: 'Rain',
          });
        }
        return receipt;
      }
      await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_MS));
    }
    throw new NetworkError({
      status: 0,
      code: 'VENUE_TRANSACTION_TIMEOUT',
      message: `Timed out waiting for Rain transaction ${txHash}`,
      retryable: true,
      exchange: 'Rain',
    });
  }

  /** The order is already broadcast, and a repeated call takes the next nonce and places a second
   *  one. So every failed read, a 429 included, names the transaction and refuses a retry. Only a
   *  revert is final: that order was not placed. */
  private async waitForOrderReceipt(txHash: string): Promise<RpcReceipt> {
    try {
      return await this.waitForReceipt(txHash);
    } catch (error) {
      if (error instanceof PredictefyError && error.code !== 'VENUE_TRANSACTION_REVERTED') {
        markOrderUnknown(error, `check transaction ${txHash} on Arbitrum`);
      }
      throw error;
    }
  }

  private placementOrderId(
    receipt: RpcReceipt,
    ref: Omit<RainOrderRef, 'rainOrderId'>,
    maker: string,
    amount: bigint,
    postOnly = false,
  ): bigint {
    const eventName = ref.side === 'buy' ? 'PlaceBuyOrder' : 'PlaceSellOrder';
    const topicV2 = ref.side === 'buy' ? RAIN_BUY_TOPIC_V2 : RAIN_SELL_TOPIC_V2;
    const topicV1 = ref.side === 'buy' ? RAIN_BUY_TOPIC_V1 : RAIN_SELL_TOPIC_V1;
    const expectedOption = BigInt(ref.choiceIndex);
    const logs = receipt.logs ?? [];
    for (let i = 0; i < logs.length; i++) {
      const log = logs[i]!;
      if (!sameAsciiIgnoreCase(log.address, ref.contractAddress)) continue;
      const topic0 = log.topics[0];
      if (
        !topic0 ||
        (!sameAsciiIgnoreCase(topic0, topicV2) && !sameAsciiIgnoreCase(topic0, topicV1))
      ) {
        continue;
      }
      try {
        const parsed = tradeInterface.parseLog({ data: log.data, topics: log.topics });
        if (parsed?.name !== eventName) continue;
        const args = parsed.args;
        // V1 omits optionSide. A V2 receipt must confirm the requested cancellation key.
        const optionSide = Number(args.optionSide ?? ref.optionSide);
        if (
          args.maker !== maker ||
          args.orderOption !== expectedOption ||
          optionSide !== ref.optionSide ||
          args.orderPrice !== ref.price1e18 ||
          args.orderID <= 0n
        )
          continue;
        // A crossing order can leave a zero remainder on the book.
        if (args.orderAmount > amount) continue;
        if (postOnly && args.orderAmount !== amount) continue;
        return args.orderID;
      } catch {
        // Ignore unrelated logs from the market transaction.
      }
    }
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_ORDER_ID_MISSING',
      message:
        `No matching Rain ${eventName} event in confirmed transaction ${ref.txHash}. ` +
        'The order may have been placed. Check the transaction before placing another order.',
      retryable: false,
      exchange: 'Rain',
    });
  }

  /** Carries optionSide, because a V2 cancel cannot be encoded without it. */
  private encodeOrderId(ref: RainOrderRef): string {
    return `rain:${ref.contractAddress}:${ref.side}:${ref.choiceIndex}:${ref.optionSide}:${ref.price1e18}:${ref.rainOrderId}:${ref.txHash}`;
  }

  private decodeOrderId(orderId: string): RainOrderRef {
    const parts = orderId.split(':');
    // A 7-part id predates optionSide. It is refused rather than defaulted: guessing YES/NO
    // would cancel against the wrong side of the book. Nothing real is stranded, because the
    // placement that would have minted such an id used calldata no V2 diamond accepts.
    if (parts.length === 7 && parts[0] === 'rain') {
      throw validation(
        `Rain order id "${orderId}" predates optionSide and cannot be canceled; it names no YES/NO side`,
        'RAIN_INVALID_SIDE',
      );
    }
    if (parts.length !== 8 || parts[0] !== 'rain') {
      throw validation(
        `Invalid Rain order id "${orderId}"; expected rain:{contract}:{side}:{option}:{optionSide}:{price}:{orderId}:{txHash}`,
      );
    }
    const side = parts[2];
    const choiceIndex = Number(parts[3]);
    if (side !== 'buy' && side !== 'sell') throw validation('Invalid Rain order side');
    if (!Number.isSafeInteger(choiceIndex) || choiceIndex < 0) {
      throw validation('Invalid Rain order choice index');
    }
    const optionSide = marketOptionSide(Number(parts[4]) as RainOptionSide);
    try {
      return {
        contractAddress: checkedAddress(parts[1] ?? '', 'Rain market contract'),
        side,
        choiceIndex,
        optionSide,
        price1e18: BigInt(parts[5] ?? ''),
        rainOrderId: BigInt(parts[6] ?? ''),
        txHash: parts[7] ?? '',
      };
    } catch (error) {
      if (error instanceof PredictefyError) throw error;
      throw validation('Invalid numeric field in Rain order id');
    }
  }

  private record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }

  private async cancelUnreadBody(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // A cleanup failure must never replace the HTTP error.
    }
  }

  private async venueJson(url: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
      });
    } catch (error) {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_NETWORK_ERROR',
        message: `Rain venue request failed: ${venueTransportReason(error, url)}`,
        retryable: true,
        exchange: 'Rain',
      });
    }
    if (!response.ok) {
      // Start cleanup without waiting for the stream to finish canceling.
      void this.cancelUnreadBody(response);
      throw new PredictefyError({
        status: response.status,
        code: 'VENUE_HTTP_ERROR',
        message: `Rain venue request failed with HTTP ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
        exchange: 'Rain',
      });
    }
    try {
      return (await response.json()) as unknown;
    } catch (error) {
      // An interrupted body read is a retryable transport failure, not a bad payload. The name
      // check also matches a SyntaxError raised in another realm (fetch internals, Jest vm).
      if ((error as { name?: unknown } | null)?.name !== 'SyntaxError') throw error;
      throw new NetworkError({
        status: 0,
        code: 'VENUE_INVALID_RESPONSE',
        message: 'Rain venue response was not valid JSON',
        retryable: false,
        exchange: 'Rain',
      });
    }
  }

  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const id = ++this.rpcId;
    let response: Response;
    try {
      response = await this.fetchImpl(this.#rpcUrl, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'error',
      });
    } catch (error) {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_RPC_NETWORK_ERROR',
        message: `Rain RPC ${method} failed: ${venueTransportReason(error, this.#rpcUrl)}`,
        retryable: true,
        exchange: 'Rain',
      });
    }
    let payload: unknown;
    let unread = 'the response had no result';
    try {
      payload = await response.json();
    } catch (error) {
      unread = venueTransportReason(error, this.#rpcUrl);
    }
    const body = this.record(payload);
    const rpcError = this.record(body?.error);
    if (response.ok && !rpcError && body?.result === undefined) {
      // A 2xx without an answer (cut off, timed out or empty) is a lost answer, not a refusal.
      throw new NetworkError({
        status: 0,
        code: 'VENUE_RPC_NETWORK_ERROR',
        message: `Rain RPC ${method} gave no usable answer: ${unread}`,
        retryable: true,
        exchange: 'Rain',
      });
    }
    if (!response.ok || rpcError) {
      const detail =
        typeof rpcError?.message === 'string'
          ? // RPC providers can echo the endpoint, and its URL carries the caller's key.
            venueTransportReason(rpcError.message, this.#rpcUrl)
          : `HTTP ${response.status}`;
      throw new PredictefyError({
        status: response.status,
        code: 'VENUE_RPC_ERROR',
        message: `Rain RPC ${method} failed: ${detail}`,
        retryable: response.status === 429 || response.status >= 500,
        exchange: 'Rain',
      });
    }
    return body?.result as T;
  }
}
