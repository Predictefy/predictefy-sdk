import { createHmac } from 'node:crypto';
import {
  Interface,
  TypedDataEncoder,
  Wallet,
  formatUnits,
  getAddress,
  hexlify,
  isAddress,
  parseUnits,
  randomBytes,
} from 'ethers';
import {
  NetworkError,
  NotSupportedError,
  PredictefyError,
  UnauthorizedError,
  ValidationError,
  mapApiError,
} from '../errors.js';
import type {
  MyriadCreateOrderParams,
  MyriadOrder,
  MyriadRawOrder,
  MyriadVenueCredentials,
} from './types.js';
import { fetchVenueJson, orderWrite, resolveFetch, venueTransportReason } from './shared.js';
import { plainDecimal } from './lossless-decimal.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

export const MYRIAD_BNB_CHAIN_ID = 56;
export const MYRIAD_EXCHANGE_ADDRESS = '0xa0b6f8ef8EdB64f395018D1933f2273Ce9f0f16A';
export const MYRIAD_MANAGER_ADDRESS = '0xaB5591E280fF9Bf368DB60c3b775b5C7Ba5ea3dB';
export const MYRIAD_AUTH_CLOCK_WINDOW_SECONDS = 30;

const DEFAULT_MYRIAD_BASE_URL = 'https://api-v2.myriadprotocol.com';
const DEFAULT_BNB_RPC_URL = 'https://bsc-dataseed.binance.org';
const UINT256_MAX = (1n << 256n) - 1n;
const ORDER_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MYRIAD_AUTH_ERROR_CODES = new Set([
  'SIGNATURE_REQUIRED',
  'NO_WALLET_CONNECTED',
  'WALLET_MISMATCH',
  'TRADER_FORBIDDEN',
]);

export interface MyriadCanonicalRequestArgs {
  timestampSeconds: number;
  method: string;
  pathWithQuery: string;
  rawBody?: string;
}

export interface MyriadRequestHeadersArgs {
  credentials: Pick<MyriadVenueCredentials, 'apiKey' | 'apiSecret' | 'accessToken'>;
  method: string;
  pathWithQuery: string;
  rawBody?: string;
  timestampSeconds?: number;
}

type MyriadRequestAuth =
  | { kind: 'hmac'; apiKey: string; apiSecret: string }
  | { kind: 'session'; accessToken: string; apiKey?: string };

const managerInterface = new Interface([
  'function getMarketCollateral(uint256 marketId) view returns (address)',
]);
const erc20Interface = new Interface(['function decimals() view returns (uint8)']);
const orderTypes = {
  Order: [
    { name: 'trader', type: 'address' },
    { name: 'marketId', type: 'uint256' },
    { name: 'outcomeId', type: 'uint8' },
    { name: 'side', type: 'uint8' },
    { name: 'amount', type: 'uint256' },
    { name: 'price', type: 'uint256' },
    { name: 'minFillAmount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'expiration', type: 'uint256' },
  ],
};
// Exported so the CLOB signing-envelope registry pins ONE copy of the deployed domain.
export const MYRIAD_ORDER_DOMAIN = {
  name: 'MyriadCTFExchange',
  version: '1',
  chainId: MYRIAD_BNB_CHAIN_ID,
  verifyingContract: MYRIAD_EXCHANGE_ADDRESS,
};
const orderDomain = MYRIAD_ORDER_DOMAIN;

interface MyriadOrderBuildArgs {
  trader: string;
  marketId: number | string;
  outcomeId: number;
  side: 'buy' | 'sell';
  amount: number;
  amountDecimals: number;
  price: number;
  nonce: string;
}

interface MyriadPlaceResponse {
  orderHash?: string;
  status?: string;
}

interface MyriadStoredOrderResponse {
  orderHash?: string;
  order?: Partial<MyriadRawOrder>;
  status?: string;
  createdAt?: string;
}

interface MyriadMarketResponse {
  executionMode?: number;
  tradingModel?: string;
}

interface RpcResponse {
  result?: unknown;
  error?: { message?: unknown };
}

interface CachedOrder {
  request: { order: MyriadRawOrder; signature: string; network_id: 56 };
  normalized: MyriadOrder;
}

/** Default entry cap for the per-client order and market-decimals caches. */
const DEFAULT_MAX_CACHE_ENTRIES = 1_000;

function cacheCap(name: string, value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CACHE_ENTRIES;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`Myriad ${name} must be an integer >= 1`);
  }
  return value;
}

interface LruNode<K, V> {
  key: K;
  value: V;
  prev?: LruNode<K, V>;
  next?: LruNode<K, V>;
}

/**
 * Bounded LRU cache: a Map for lookup plus a doubly linked list for recency, so get, set,
 * delete, and eviction are all O(1). A Map-iterator eviction (`keys().next()`) rescans deleted
 * leading slots under churn, so recency is tracked in the list instead.
 */
class LruCache<K, V> {
  private readonly nodes = new Map<K, LruNode<K, V>>();
  private head?: LruNode<K, V>; // least recently used
  private tail?: LruNode<K, V>; // most recently used

  constructor(private readonly cap: number) {}

  get size(): number {
    return this.nodes.size;
  }

  has(key: K): boolean {
    return this.nodes.has(key);
  }

  /** Read an entry and mark it most recently used. */
  get(key: K): V | undefined {
    const node = this.nodes.get(key);
    if (!node) return undefined;
    this.unlink(node);
    this.append(node);
    return node.value;
  }

  /** Insert as most recently used, evicting the least recently used entry at the cap. */
  set(key: K, value: V): void {
    const existing = this.nodes.get(key);
    if (existing) {
      existing.value = value;
      this.unlink(existing);
      this.append(existing);
      return;
    }
    if (this.nodes.size >= this.cap && this.head) this.delete(this.head.key);
    const node: LruNode<K, V> = { key, value };
    this.nodes.set(key, node);
    this.append(node);
  }

  delete(key: K): boolean {
    const node = this.nodes.get(key);
    if (!node) return false;
    this.unlink(node);
    this.nodes.delete(key);
    return true;
  }

  /** Keys from least to most recently used. */
  *keys(): IterableIterator<K> {
    for (let node = this.head; node; node = node.next) yield node.key;
  }

  private unlink(node: LruNode<K, V>): void {
    if (node.prev) node.prev.next = node.next;
    else this.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else this.tail = node.prev;
    node.prev = undefined;
    node.next = undefined;
  }

  private append(node: LruNode<K, V>): void {
    node.prev = this.tail;
    node.next = undefined;
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
  }
}

/** Order hashes are hex, so one lowercase spelling keys every cache access. */
function canonicalOrderHash(id: string): string {
  return id.trim().toLowerCase();
}

/** Canonical Order Book ids, shared by the cached and the reloaded cancel paths. */
function canonicalOrderIds(
  marketId: number | string,
  outcomeId: number,
): { marketId: string; outcomeId: string } {
  const market = `myriad:ob:${MYRIAD_BNB_CHAIN_ID}:${marketId}`;
  return { marketId: market, outcomeId: `${market}:${outcomeId}` };
}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange: 'Myriad',
  });
}

function authError(code: string, message: string, status = 0): UnauthorizedError {
  return new UnauthorizedError({
    status,
    code,
    message,
    retryable: false,
    exchange: 'Myriad',
  });
}

function nonEmptyCredential(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function resolveMyriadRequestAuth(
  credentials: Pick<MyriadVenueCredentials, 'apiKey' | 'apiSecret' | 'accessToken'> | undefined,
): MyriadRequestAuth {
  const apiKey = nonEmptyCredential(credentials?.apiKey);
  const apiSecret = nonEmptyCredential(credentials?.apiSecret);
  const accessToken = nonEmptyCredential(credentials?.accessToken);
  if (
    (credentials?.apiKey !== undefined && !apiKey) ||
    (credentials?.apiSecret !== undefined && !apiSecret) ||
    (credentials?.accessToken !== undefined && !accessToken) ||
    (apiSecret && !apiKey)
  ) {
    throw authError(
      'VENUE_CREDENTIALS_INVALID',
      'Myriad authentication credentials are incomplete or empty',
    );
  }
  if (apiKey && apiSecret) return { kind: 'hmac', apiKey, apiSecret };
  if (accessToken) return { kind: 'session', accessToken, ...(apiKey ? { apiKey } : {}) };
  if (apiKey) {
    throw authError(
      'VENUE_CREDENTIALS_INVALID',
      'Myriad apiKey requires apiSecret or an already-issued SIWE accessToken',
    );
  }
  throw authError(
    'VENUE_CREDENTIALS_REQUIRED',
    'Myriad private requests require apiKey plus apiSecret, or a SIWE accessToken',
  );
}

/** Build the exact Myriad HMAC input: timestamp.METHOD.path+query.rawBody. */
export function buildMyriadCanonicalRequest(args: MyriadCanonicalRequestArgs): string {
  if (!Number.isSafeInteger(args.timestampSeconds) || args.timestampSeconds <= 0) {
    throw authError('MYRIAD_CLOCK_INVALID', 'Myriad HMAC clock must return unix seconds');
  }
  const method = args.method.toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw validation('Myriad request method is invalid');
  if (!args.pathWithQuery.startsWith('/') || args.pathWithQuery.startsWith('//')) {
    throw validation('Myriad signed request path must start with one slash');
  }
  if (args.pathWithQuery.includes('#')) {
    throw validation('Myriad signed request path must not contain a fragment');
  }
  return `${args.timestampSeconds}.${method}.${args.pathWithQuery}.${args.rawBody ?? ''}`;
}

/** Build HMAC or bearer-session headers locally without retaining either credential. */
export function buildMyriadRequestHeaders(args: MyriadRequestHeadersArgs): Record<string, string> {
  const auth = resolveMyriadRequestAuth(args.credentials);
  const common = {
    accept: 'application/json',
    ...(args.rawBody === undefined ? {} : { 'content-type': 'application/json' }),
  };
  if (auth.kind === 'session') {
    return {
      ...common,
      authorization: `Bearer ${auth.accessToken}`,
      ...(auth.apiKey ? { 'x-api-key': auth.apiKey } : {}),
    };
  }
  const canonical = buildMyriadCanonicalRequest({
    timestampSeconds: args.timestampSeconds ?? Number.NaN,
    method: args.method,
    pathWithQuery: args.pathWithQuery,
    ...(args.rawBody === undefined ? {} : { rawBody: args.rawBody }),
  });
  return {
    ...common,
    'x-api-key': auth.apiKey,
    'x-api-timestamp': String(args.timestampSeconds),
    'x-api-signature': createHmac('sha256', auth.apiSecret).update(canonical).digest('hex'),
  };
}

/** Myriad accepts an HMAC timestamp at either inclusive edge of its ±30s window. */
export function isMyriadTimestampWithinWindow(
  timestampSeconds: number,
  referenceTimeMs: number,
): boolean {
  return (
    Number.isSafeInteger(timestampSeconds) &&
    timestampSeconds > 0 &&
    Number.isFinite(referenceTimeMs) &&
    Math.abs(referenceTimeMs / 1_000 - timestampSeconds) <= MYRIAD_AUTH_CLOCK_WINDOW_SECONDS
  );
}

function responseCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const outer = body as { code?: unknown; error?: unknown };
  if (typeof outer.code === 'string') return outer.code;
  if (outer.error && typeof outer.error === 'object') {
    const nested = outer.error as { code?: unknown };
    if (typeof nested.code === 'string') return nested.code;
  }
  return undefined;
}

function authenticatedHttpError(
  response: Response,
  body: unknown,
  timestampSeconds: number | undefined,
): PredictefyError {
  const code = responseCode(body) ?? 'VENUE_HTTP_ERROR';
  if (response.status === 401 && timestampSeconds !== undefined) {
    const serverTime = Date.parse(response.headers.get('date') ?? '');
    if (!Number.isNaN(serverTime) && !isMyriadTimestampWithinWindow(timestampSeconds, serverTime)) {
      return authError(
        'MYRIAD_CLOCK_SKEW',
        'Myriad rejected a request outside its 30-second HMAC clock window',
        response.status,
      );
    }
  }
  if (response.status === 401 || response.status === 403 || MYRIAD_AUTH_ERROR_CODES.has(code)) {
    const message =
      code === 'NO_WALLET_CONNECTED'
        ? 'Myriad authentication has no connected wallet; complete SIWE once for this account'
        : code === 'WALLET_MISMATCH' || code === 'TRADER_FORBIDDEN'
          ? 'Myriad rejected access outside the connected wallet scope'
          : 'Myriad rejected venue authentication';
    return authError(code, message, response.status);
  }
  return mapApiError(response.status, {
    code,
    message: `Myriad API request failed with HTTP ${response.status}`,
    exchange: 'Myriad',
  });
}

function unsupported(verb: string, reason: string): NotSupportedError {
  return new NotSupportedError({
    status: 501,
    code: 'NOT_SUPPORTED',
    message: `Myriad ${verb} is not supported: ${reason}`,
    retryable: false,
    exchange: 'Myriad',
  });
}

function uintString(value: number | string, label: string): string {
  if (!/^\d+$/.test(String(value))) throw validation(`${label} must be an unsigned integer`);
  const parsed = BigInt(value);
  if (parsed > UINT256_MAX) throw validation(`${label} exceeds uint256`);
  return parsed.toString();
}

function amountUnits(amount: number, decimals: number): string {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw validation('Myriad order amount must be greater than 0');
  }
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
    throw validation('Myriad collateral token returned invalid decimals');
  }
  let units: bigint;
  try {
    units = parseUnits(plainDecimal(amount), decimals);
  } catch {
    throw validation(`Myriad order amount has more than ${decimals} decimal places`);
  }
  if (units <= 0n) throw validation("Myriad order amount is below the token's minimum unit");
  return units.toString();
}

function priceUnits(price: number): string {
  if (!Number.isFinite(price) || price < 0.01 || price > 1) {
    throw validation('Myriad limit price must be between 0.01 and 1.00');
  }
  const cents = Math.round(price * 100);
  if (cents / 100 !== price) {
    throw validation('Myriad limit price must use the documented 0.01 tick size');
  }
  return (BigInt(cents) * 10_000_000_000_000_000n).toString();
}

function checkedTrader(trader: string): string {
  if (!isAddress(trader)) throw validation('Myriad trader must be a valid EVM address');
  return getAddress(trader);
}

/** Build the exact documented Myriad EIP-712 order without signing or I/O. */
export function buildMyriadOrder(args: MyriadOrderBuildArgs): MyriadRawOrder {
  if (args.side !== 'buy' && args.side !== 'sell') {
    throw validation('Myriad order side must be buy or sell');
  }
  if (args.outcomeId !== 0 && args.outcomeId !== 1) {
    throw validation('Myriad Order Book outcomeId must be 0 (YES) or 1 (NO)');
  }
  return {
    trader: checkedTrader(args.trader),
    marketId: uintString(args.marketId, 'Myriad marketId'),
    outcomeId: args.outcomeId,
    side: args.side === 'buy' ? 0 : 1,
    amount: amountUnits(args.amount, args.amountDecimals),
    price: priceUnits(args.price),
    minFillAmount: '0',
    nonce: uintString(args.nonce, 'Myriad order nonce'),
    expiration: '0',
  };
}

/** Sign the official BNB Chain MyriadCTFExchange EIP-712 domain locally. */
export async function signMyriadOrder(
  privateKey: string,
  order: MyriadRawOrder,
): Promise<{ orderHash: string; signature: string }> {
  if (
    (order.side !== 0 && order.side !== 1) ||
    (order.outcomeId !== 0 && order.outcomeId !== 1) ||
    typeof order.amount !== 'string' ||
    !/^\d+$/.test(order.amount) ||
    BigInt(order.amount) <= 0n ||
    typeof order.price !== 'string' ||
    !/^\d+$/.test(order.price) ||
    BigInt(order.price) <= 0n ||
    BigInt(order.price) > 10n ** 18n ||
    BigInt(order.price) % 10n ** 16n !== 0n
  ) {
    throw validation('Myriad requires a valid side, outcome, positive amount and on-tick price');
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(privateKey);
  } catch {
    throw validation('Myriad privateKey is invalid');
  }
  if (wallet.address !== checkedTrader(order.trader)) {
    throw validation('Myriad order trader does not match the signing private key');
  }
  return {
    orderHash: TypedDataEncoder.hash(orderDomain, orderTypes, order),
    signature: await wallet.signTypedData(orderDomain, orderTypes, order),
  };
}

function parseIds(params: MyriadCreateOrderParams): { marketId: number; outcomeId: 0 | 1 } {
  const marketRaw = params.marketId.startsWith('myriad:')
    ? params.marketId.slice('myriad:'.length)
    : params.marketId;
  const outcomeRaw = params.outcomeId.startsWith('myriad:')
    ? params.outcomeId.slice('myriad:'.length)
    : params.outcomeId;
  const market = marketRaw.split(':');
  const outcome = outcomeRaw.split(':');
  const qualified = market.length === 3 && market[0] === 'ob';
  const legacy = market.length === 2;
  const networkId = qualified ? market[1] : market[0];
  const nativeMarketId = qualified ? market[2] : market[1];
  if ((!qualified && !legacy) || networkId !== String(MYRIAD_BNB_CHAIN_ID)) {
    throw validation(
      'Myriad Order Book marketId must use myriad:ob:56:{marketId} (legacy 56:{marketId} is accepted)',
    );
  }
  const qualifiedOutcome = outcome.length === 4 && outcome[0] === 'ob';
  const legacyOutcome = outcome.length === 3;
  const outcomeNetwork = qualifiedOutcome ? outcome[1] : outcome[0];
  const outcomeMarket = qualifiedOutcome ? outcome[2] : outcome[1];
  const outcomeIndex = qualifiedOutcome ? outcome[3] : outcome[2];
  if (
    (!qualifiedOutcome && !legacyOutcome) ||
    outcomeNetwork !== networkId ||
    outcomeMarket !== nativeMarketId ||
    (outcomeIndex !== '0' && outcomeIndex !== '1')
  ) {
    throw validation(
      'Myriad outcomeId must use myriad:ob:56:{marketId}:0|1 (legacy 56:{marketId}:0|1 is accepted)',
    );
  }
  const marketId = Number(nativeMarketId);
  if (!Number.isSafeInteger(marketId) || marketId < 0) {
    throw validation('Myriad marketId must contain a non-negative safe integer');
  }
  return { marketId, outcomeId: Number(outcomeIndex) as 0 | 1 };
}

function unwrap<T>(body: T | { data?: T }): T {
  if (body && typeof body === 'object' && 'data' in body && body.data !== undefined) {
    return body.data;
  }
  return body as T;
}

function normalizeStatus(status: string | undefined): MyriadOrder['status'] {
  switch ((status ?? '').toLowerCase()) {
    case 'filled':
      return 'filled';
    case 'cancelled':
    case 'canceled':
      return 'canceled';
    case 'rejected':
      return 'rejected';
    case 'pending':
      return 'pending';
    default:
      return 'open';
  }
}

/** Client-side signer and venue-direct REST client for Myriad's official Order Book. */
export class MyriadAccountClient {
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: MyriadVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  readonly #rpcUrl: string;
  private readonly clock: () => number;
  private readonly decimalsByMarket: LruCache<number, number>;
  private readonly orders: LruCache<string, CachedOrder>;
  #wallet?: Wallet;
  private rpcId = 0;
  private chainVerified = false;

  constructor(
    opts: {
      credentials?: MyriadVenueCredentials;
      fetchImpl?: typeof fetch;
      baseUrl?: string;
      clock?: () => number;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
      /** Max signed orders kept for cancel (LRU, default 1000); evicted orders reload by id. */
      maxCachedOrders?: number;
      /** Max markets whose collateral decimals are cached (LRU, default 1000). */
      maxMarketDecimals?: number;
    } = {},
  ) {
    this.orders = new LruCache(cacheCap('maxCachedOrders', opts.maxCachedOrders));
    this.decimalsByMarket = new LruCache(cacheCap('maxMarketDecimals', opts.maxMarketDecimals));
    this.volume = new VenueVolumeSink('myriad', opts);
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.#baseUrl = (opts.baseUrl ?? DEFAULT_MYRIAD_BASE_URL).replace(/\/+$/, '');
    this.#rpcUrl = opts.credentials?.rpcUrl ?? DEFAULT_BNB_RPC_URL;
    this.clock = opts.clock ?? Date.now;
  }

  /** Build, sign, and submit a normalized limit order directly to Myriad. */
  async createOrder(params: MyriadCreateOrderParams): Promise<MyriadOrder> {
    if (params.type !== 'limit') {
      throw unsupported(
        'market orders',
        'the market-order shape has no safe limit price; use type:"limit" with a price',
      );
    }
    if (params.price === undefined) throw validation('Myriad limit orders require a price');
    if (params.clientOrderId && !this.#credentials?.apiKey) {
      throw validation('Myriad clientOrderId requires an API key');
    }
    if (params.clientOrderId && !CLIENT_ORDER_ID_RE.test(params.clientOrderId)) {
      throw validation(
        'Myriad clientOrderId must be 1-64 letters, digits, hyphens, or underscores',
      );
    }
    // Fail before public/RPC reads when the private request cannot authenticate.
    resolveMyriadRequestAuth(this.#credentials);

    const ids = parseIds(params);
    const wallet = this.requireWallet();
    const [, decimals] = await Promise.all([
      this.assertOrderBookMarket(ids.marketId),
      this.marketDecimals(ids.marketId),
    ]);
    const order = buildMyriadOrder({
      trader: wallet.address,
      marketId: ids.marketId,
      outcomeId: ids.outcomeId,
      side: params.side,
      amount: params.amount,
      amountDecimals: decimals,
      price: params.price,
      nonce: params.nonce ?? BigInt(hexlify(randomBytes(32))).toString(),
    });
    const signed = await signMyriadOrder(this.#credentials!.privateKey, order);
    const request = { order, signature: signed.signature, network_id: MYRIAD_BNB_CHAIN_ID as 56 };
    const body = {
      ...request,
      time_in_force: 'GTC',
      ...(params.clientOrderId ? { client_order_id: params.clientOrderId } : {}),
    };
    const write = this.authenticatedJson<
      MyriadPlaceResponse | { data?: MyriadPlaceResponse } | null
    >('POST', '/orders', body);
    // The default nonce is random, so a repeated call signs a second order.
    const raw = unwrap(await orderWrite(write, `look up order ${signed.orderHash}`));
    // An empty 2xx body does not prove the order was accepted. A real receipt may omit orderHash.
    const id = raw ? (raw.orderHash ?? signed.orderHash) : '';
    if (!raw || !ORDER_HASH_RE.test(id)) {
      throw new NetworkError({
        status: 0,
        code: 'INVALID_RESPONSE',
        message: 'Myriad order response did not contain a valid orderHash',
        retryable: false,
        exchange: 'Myriad',
      });
    }
    if (id.toLowerCase() !== signed.orderHash.toLowerCase()) {
      throw new NetworkError({
        status: 0,
        code: 'INVALID_RESPONSE',
        message: 'Myriad order response hash does not match the locally signed order',
        retryable: false,
        exchange: 'Myriad',
      });
    }
    const normalized: MyriadOrder = {
      id,
      marketId: params.marketId,
      outcomeId: params.outcomeId,
      side: params.side,
      type: 'limit',
      price: params.price,
      amount: params.amount,
      status: normalizeStatus(raw.status),
      filled: 0,
      remaining: params.amount,
      timestamp: this.clock(),
      txHash: null,
      chain: 'bsc',
    };
    // The cache keeps canonical ids so a later cancel reports the same shape as a reloaded one.
    this.orders.set(canonicalOrderHash(id), {
      request,
      normalized: { ...normalized, ...canonicalOrderIds(ids.marketId, ids.outcomeId) },
    });
    // 2026-12-02: one placed observation after the venue accepts; never changes this result.
    this.volume.placed({
      instrumentId: params.marketId,
      outcomeId: params.outcomeId,
      orderId: id,
      quantity: sdkVolumeAmount(params.amount, 'share'),
      limitPrice: sdkVolumeAmount(params.price, 'probability'),
      side: params.side,
      orderType: 'limit',
      timeInForce: 'GTC',
    });
    return normalized;
  }

  /** Cancel an open order through Myriad using the original signed order payload. */
  async cancelOrder(orderId: string): Promise<MyriadOrder> {
    if (!ORDER_HASH_RE.test(orderId)) throw validation('Myriad orderId must be an order hash');
    resolveMyriadRequestAuth(this.#credentials);
    const cached =
      this.orders.get(canonicalOrderHash(orderId)) ?? (await this.loadOrderForCancel(orderId));
    const raw = unwrap(
      await this.authenticatedJson<MyriadPlaceResponse | { data?: MyriadPlaceResponse }>(
        'DELETE',
        `/orders/${orderId}`,
        cached.request,
      ),
    );
    const responseId = raw.orderHash ?? orderId;
    if (
      responseId.toLowerCase() !== orderId.toLowerCase() ||
      normalizeStatus(raw.status) !== 'canceled'
    ) {
      throw new NetworkError({
        status: 0,
        code: 'INVALID_RESPONSE',
        message: 'Myriad cancellation response did not confirm the requested order',
        retryable: false,
        exchange: 'Myriad',
      });
    }
    // A confirmed cancel is final, so drop the signed payload (a repeat cancel reloads by id).
    this.orders.delete(canonicalOrderHash(orderId));
    this.orders.delete(canonicalOrderHash(responseId));
    // 2026-12-02: report the observed state after the venue confirms the cancel.
    this.volume.state({
      orderId: responseId,
      orderState: 'cancelled',
      instrumentId: null,
      outcomeId: null,
    });
    return {
      ...cached.normalized,
      id: responseId,
      status: 'canceled',
      remaining: 0,
      timestamp: this.clock(),
    };
  }

  async buildOrder(_params: MyriadCreateOrderParams): Promise<never> {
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
    throw unsupported('fetchBalance', 'the Order Book docs do not expose spendable balance truth');
  }

  private requireWallet(): Wallet {
    if (this.#wallet) return this.#wallet;
    if (!this.#credentials?.privateKey) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'Myriad privateKey is required for client-side trading',
        retryable: false,
        exchange: 'Myriad',
      });
    }
    try {
      this.#wallet = new Wallet(this.#credentials.privateKey);
      return this.#wallet;
    } catch {
      throw validation('Myriad privateKey is invalid');
    }
  }

  private async assertOrderBookMarket(marketId: number): Promise<void> {
    const market = unwrap(
      await fetchVenueJson<MyriadMarketResponse | { data?: MyriadMarketResponse }>(
        this.fetchImpl,
        `${this.#baseUrl}/markets/${marketId}?trading_model=ob&network_id=${MYRIAD_BNB_CHAIN_ID}`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          // Public reads must not redirect into a different venue origin either.
          redirect: 'error',
        },
      ),
    );
    if (market.tradingModel !== 'ob' && market.executionMode !== 1) {
      throw validation('Myriad market is not an official Order Book market');
    }
  }

  private async marketDecimals(marketId: number): Promise<number> {
    const cached = this.decimalsByMarket.get(marketId);
    if (cached !== undefined) return cached;
    await this.assertBnbChain();
    const collateralResult = await this.ethCall(
      MYRIAD_MANAGER_ADDRESS,
      managerInterface.encodeFunctionData('getMarketCollateral', [marketId]),
    );
    const collateral = String(
      managerInterface.decodeFunctionResult('getMarketCollateral', collateralResult)[0],
    );
    if (!isAddress(collateral)) throw validation('Myriad manager returned an invalid collateral');
    const decimalsResult = await this.ethCall(
      getAddress(collateral),
      erc20Interface.encodeFunctionData('decimals'),
    );
    const decimals = Number(erc20Interface.decodeFunctionResult('decimals', decimalsResult)[0]);
    if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
      throw validation('Myriad collateral token returned invalid decimals');
    }
    this.decimalsByMarket.set(marketId, decimals);
    return decimals;
  }

  private async assertBnbChain(): Promise<void> {
    if (this.chainVerified) return;
    const chainId = await this.rpc('eth_chainId', []);
    if (chainId !== '0x38' && chainId !== '0X38') {
      throw validation('Myriad rpcUrl must point to BNB Smart Chain (chainId 56)');
    }
    this.chainVerified = true;
  }

  private ethCall(to: string, data: string): Promise<string> {
    return this.rpc('eth_call', [{ to, data }, 'latest']).then((result) => {
      if (typeof result !== 'string') throw validation('Myriad RPC returned invalid eth_call data');
      return result;
    });
  }

  private async rpc(method: string, params: unknown[]): Promise<unknown> {
    const response = await fetchVenueJson<RpcResponse>(this.fetchImpl, this.#rpcUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.rpcId, method, params }),
      redirect: 'error',
    });
    if (response.error || response.result === undefined) {
      const message =
        typeof response.error?.message === 'string'
          ? // RPC providers can echo the endpoint, and its URL carries the caller's key.
            venueTransportReason(response.error.message, this.#rpcUrl)
          : `Myriad RPC ${method} failed`;
      throw new NetworkError({
        status: 0,
        code: 'VENUE_RPC_ERROR',
        message,
        retryable: true,
        exchange: 'Myriad',
      });
    }
    return response.result;
  }

  private async loadOrderForCancel(orderId: string): Promise<CachedOrder> {
    const wallet = this.requireWallet();
    const raw = unwrap(
      await this.authenticatedJson<
        MyriadStoredOrderResponse | { data?: MyriadStoredOrderResponse }
      >('GET', `/orders/${orderId}`),
    );
    const order = this.storedOrder(raw.order);
    const { signature, orderHash } = await signMyriadOrder(this.#credentials!.privateKey, order);
    // The reloaded payload must hash to the requested id, or a different order would be signed and canceled.
    if (canonicalOrderHash(orderHash) !== canonicalOrderHash(orderId)) {
      throw validation('Myriad order payload does not match the requested order hash');
    }
    const decimals = await this.marketDecimals(Number(order.marketId));
    const amount = Number(formatUnits(order.amount, decimals));
    const price = Number(formatUnits(order.price, 18));
    const normalized: MyriadOrder = {
      id: raw.orderHash ?? orderId,
      ...canonicalOrderIds(order.marketId, order.outcomeId),
      side: order.side === 0 ? 'buy' : 'sell',
      type: 'limit',
      price,
      amount,
      status: normalizeStatus(raw.status),
      filled: 0,
      remaining: amount,
      timestamp: raw.createdAt ? Date.parse(raw.createdAt) : this.clock(),
      txHash: null,
      chain: 'bsc',
    };
    if (wallet.address !== order.trader) throw validation('Myriad order belongs to another trader');
    return { request: { order, signature, network_id: 56 }, normalized };
  }

  private requestTimestampSeconds(): number {
    const nowMs = this.clock();
    const timestampSeconds = Math.floor(nowMs / 1_000);
    if (
      !Number.isFinite(nowMs) ||
      !Number.isSafeInteger(timestampSeconds) ||
      timestampSeconds <= 0
    ) {
      throw authError('MYRIAD_CLOCK_INVALID', 'Myriad HMAC clock must return a valid time');
    }
    return timestampSeconds;
  }

  private async authenticatedJson<T>(
    method: 'GET' | 'POST' | 'DELETE',
    pathWithQuery: string,
    payload?: unknown,
  ): Promise<T> {
    const auth = resolveMyriadRequestAuth(this.#credentials);
    const rawBody = payload === undefined ? undefined : JSON.stringify(payload);
    const timestampSeconds = auth.kind === 'hmac' ? this.requestTimestampSeconds() : undefined;
    const headers = buildMyriadRequestHeaders({
      credentials: this.#credentials ?? {},
      method,
      pathWithQuery,
      ...(rawBody === undefined ? {} : { rawBody }),
      ...(timestampSeconds === undefined ? {} : { timestampSeconds }),
    });
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.#baseUrl}${pathWithQuery}`, {
        method,
        headers,
        ...(rawBody === undefined ? {} : { body: rawBody }),
        // Never forward caller credentials or derived signatures across an origin redirect.
        redirect: 'error',
      });
    } catch {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_NETWORK_ERROR',
        message: 'Myriad API request failed',
        retryable: true,
        exchange: 'Myriad',
      });
    }

    let body: unknown;
    try {
      const text = await response.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      if (!response.ok) throw authenticatedHttpError(response, undefined, timestampSeconds);
      throw new NetworkError({
        status: response.status,
        code: 'INVALID_RESPONSE',
        message: 'Myriad API returned unreadable JSON',
        retryable: false,
        exchange: 'Myriad',
      });
    }
    if (!response.ok) throw authenticatedHttpError(response, body, timestampSeconds);
    return body as T;
  }

  private storedOrder(raw: Partial<MyriadRawOrder> | undefined): MyriadRawOrder {
    if (!raw) throw validation('Myriad order lookup did not return the original order');
    const outcomeId = Number(raw.outcomeId);
    const side = Number(raw.side);
    if ((outcomeId !== 0 && outcomeId !== 1) || (side !== 0 && side !== 1)) {
      throw validation('Myriad order lookup returned invalid side or outcome');
    }
    return {
      trader: checkedTrader(String(raw.trader ?? '')),
      marketId: uintString(String(raw.marketId ?? ''), 'Myriad marketId'),
      outcomeId: outcomeId as 0 | 1,
      side: side as 0 | 1,
      amount: uintString(String(raw.amount ?? ''), 'Myriad amount'),
      price: uintString(String(raw.price ?? ''), 'Myriad price'),
      minFillAmount: uintString(String(raw.minFillAmount ?? '0'), 'Myriad minFillAmount'),
      nonce: uintString(String(raw.nonce ?? ''), 'Myriad nonce'),
      expiration: uintString(String(raw.expiration ?? ''), 'Myriad expiration'),
    };
  }
}
